import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";

import { createProgram, parseBatchFile } from "../index";

interface RecordedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: unknown;
}

function startMockServer(
  handler: (
    req: RecordedRequest,
    res: http.ServerResponse,
  ) => void,
): Promise<{
  baseUrl: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}> {
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: unknown = undefined;
      if (raw) {
        try {
          body = JSON.parse(raw);
        } catch {
          body = raw;
        }
      }
      const recorded: RecordedRequest = {
        method: req.method ?? "GET",
        url: req.url ?? "/",
        headers: req.headers,
        body,
      };
      requests.push(recorded);
      handler(recorded, res);
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        requests,
        close: () =>
          new Promise((resClose) => {
            server.close(() => resClose());
          }),
      });
    });
  });
}

describe("sfe CLI", () => {
  let logSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;
  let exitSpy: jest.SpyInstance;

  beforeEach(() => {
    logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    exitSpy = jest.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`EXIT:${code}`);
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("sfe validate sends POST /api/v1/validate with network and api-key", async () => {
    const srv = await startMockServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true, data: { valid: true, network: "mainnet" } }));
    });

    try {
      await createProgram().parseAsync([
        "node",
        "sfe",
        "validate",
        "AAAA",
        "--network",
        "mainnet",
        "--url",
        srv.baseUrl,
        "--api-key",
        "k123",
        "--json",
      ]);

      expect(srv.requests).toHaveLength(1);
      expect(srv.requests[0].method).toBe("POST");
      expect(srv.requests[0].url).toBe("/api/v1/validate");
      expect(srv.requests[0].headers["x-api-key"]).toBe("k123");
      expect(srv.requests[0].body).toEqual({ xdr: "AAAA", network: "mainnet" });
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('"valid": true'));
    } finally {
      await srv.close();
    }
  });

  it("sfe simulate --dry-run sends POST /api/v1/simulate/dry-run", async () => {
    const srv = await startMockServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true, type: "TransactionEnvelope" }));
    });

    try {
      await createProgram().parseAsync([
        "node",
        "sfe",
        "simulate",
        "AAAA",
        "--dry-run",
        "--url",
        srv.baseUrl,
        "--json",
      ]);

      expect(srv.requests[0].method).toBe("POST");
      expect(srv.requests[0].url).toBe("/api/v1/simulate/dry-run");
      expect(srv.requests[0].body).toEqual({ xdr: "AAAA", network: "testnet" });
    } finally {
      await srv.close();
    }
  });

  it("sfe restore sends POST /api/v1/restore", async () => {
    const srv = await startMockServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true, data: { restoreRequired: false } }));
    });

    try {
      await createProgram().parseAsync([
        "node",
        "sfe",
        "restore",
        "AAAA",
        "--url",
        srv.baseUrl,
        "--json",
      ]);

      expect(srv.requests[0].method).toBe("POST");
      expect(srv.requests[0].url).toBe("/api/v1/restore");
    } finally {
      await srv.close();
    }
  });

  it("sfe batch reads XDR list and DAG JSON, and streams SSE", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sfe-cli-"));
    const xdrFile = path.join(tmpDir, "txs.txt");
    const dagFile = path.join(tmpDir, "dag.json");
    fs.writeFileSync(xdrFile, "# comment\nXDR1\n\nXDR2\n", "utf8");
    fs.writeFileSync(
      dagFile,
      JSON.stringify({
        transactions: [
          { id: "a", xdr: "XDR1" },
          { id: "b", xdr: "XDR2", dependsOn: ["a"] },
        ],
      }),
      "utf8",
    );

    expect(parseBatchFile(xdrFile)).toEqual(["XDR1", "XDR2"]);

    const srv = await startMockServer((req, res) => {
      if (req.url.startsWith("/api/v1/simulate/batch/stream")) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`event: progress\ndata: ${JSON.stringify({ index: 0, total: 2, status: "simulating" })}\n\n`);
        res.write(`event: result\ndata: ${JSON.stringify({ index: 0, success: true })}\n\n`);
        res.write(`event: complete\ndata: ${JSON.stringify({ total: 2 })}\n\n`);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true, data: { results: [{ success: true }] } }));
    });

    try {
      await createProgram().parseAsync([
        "node",
        "sfe",
        "batch",
        xdrFile,
        "--url",
        srv.baseUrl,
        "--json",
      ]);
      expect(srv.requests[0].url).toBe("/api/v1/simulate/batch");
      expect(srv.requests[0].body).toEqual({
        transactions: [{ xdr: "XDR1" }, { xdr: "XDR2" }],
        network: "testnet",
      });

      await createProgram().parseAsync([
        "node",
        "sfe",
        "batch",
        dagFile,
        "--dag",
        "--url",
        srv.baseUrl,
        "--json",
      ]);
      expect(srv.requests[1].url).toBe("/api/v1/simulate/batch/dag");

      await createProgram().parseAsync([
        "node",
        "sfe",
        "batch",
        xdrFile,
        "--stream",
        "--url",
        srv.baseUrl,
        "--json",
      ]);
      expect(srv.requests[2].method).toBe("GET");
      expect(srv.requests[2].url).toContain("/api/v1/simulate/batch/stream?");
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('"event":"complete"'));
    } finally {
      await srv.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("sfe ttl, status, health, and cache flush hit expected endpoints", async () => {
    const srv = await startMockServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true, status: "healthy", data: { ok: true } }));
    });

    try {
      await createProgram().parseAsync([
        "node",
        "sfe",
        "ttl",
        "C123",
        "--network",
        "futurenet",
        "--url",
        srv.baseUrl,
        "--json",
      ]);
      expect(srv.requests[0].url).toBe("/api/v1/contract/C123/ttl?network=futurenet");

      await createProgram().parseAsync([
        "node",
        "sfe",
        "status",
        "--network",
        "all",
        "--url",
        srv.baseUrl,
        "--json",
      ]);
      expect(srv.requests[1].url).toBe("/api/v1/network/status?network=all");

      await createProgram().parseAsync([
        "node",
        "sfe",
        "health",
        "--url",
        srv.baseUrl,
        "--json",
      ]);
      expect(srv.requests[2].url).toBe("/api/v1/health/ready");

      await createProgram().parseAsync([
        "node",
        "sfe",
        "cache",
        "flush",
        "--contract",
        "C123",
        "--admin-key",
        "adm-secret",
        "--url",
        srv.baseUrl,
        "--json",
      ]);
      expect(srv.requests[3].method).toBe("DELETE");
      expect(srv.requests[3].url).toBe("/api/v1/cache/contract/C123");
      expect(srv.requests[3].headers["x-admin-key"]).toBe("adm-secret");
    } finally {
      await srv.close();
    }
  });

  it("exits non-zero on API errors", async () => {
    const srv = await startMockServer((_req, res) => {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: false, error: "Service unavailable" }));
    });

    try {
      await expect(
        createProgram().parseAsync([
          "node",
          "sfe",
          "health",
          "--url",
          srv.baseUrl,
          "--json",
        ]),
      ).rejects.toThrow("EXIT:1");

      expect(exitSpy).toHaveBeenCalledWith(1);
    } finally {
      await srv.close();
    }
  });
});
