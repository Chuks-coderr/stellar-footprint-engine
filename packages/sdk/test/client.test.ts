import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { StellarFootprintClient, StellarFootprintError } from "../src/index";

interface MockCall {
  url: string;
  init?: RequestInit;
}

function createMockFetch(
  handler: (url: string, init?: RequestInit, callIndex?: number) => Response | Promise<Response>,
) {
  const calls: MockCall[] = [];
  const fetchMock: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    const idx = calls.length;
    calls.push({ url, init });
    return handler(url, init, idx);
  };
  return { fetchMock, calls };
}

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      ...headers,
    },
  });
}

describe("StellarFootprintClient", () => {
  it("normalizes baseURL and forwards apiKey header", async () => {
    const { fetchMock, calls } = createMockFetch(() =>
      jsonResponse({ success: true, cost: { cpuInsns: "100", memBytes: "50" } }),
    );

    const client = new StellarFootprintClient({
      baseURL: "http://localhost:4000",
      apiKey: "test-key",
      fetch: fetchMock,
    });

    const res = await client.simulate("AAAA");
    assert.equal(res.success, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "http://localhost:4000/api/v1/simulate");
    const headers = calls[0].init?.headers as Record<string, string>;
    assert.equal(headers["X-API-Key"], "test-key");
  });

  it("simulate sends dryRun in body and maxLedgerAge as query param", async () => {
    const { fetchMock, calls } = createMockFetch(() =>
      jsonResponse({ success: true, type: "dry-run" }),
    );

    const client = new StellarFootprintClient({
      baseURL: "http://localhost:3000/api/v1",
      fetch: fetchMock,
    });

    await client.simulate("AAAA", { dryRun: true, maxLedgerAge: 5 });

    assert.equal(calls.length, 1);
    assert.equal(
      calls[0].url,
      "http://localhost:3000/api/v1/simulate?maxLedgerAge=5",
    );
    const body = JSON.parse(calls[0].init?.body as string);
    assert.deepEqual(body, { xdr: "AAAA", dryRun: true });
  });

  it("simulateBatch sends transactions array", async () => {
    const { fetchMock, calls } = createMockFetch(() =>
      jsonResponse({ results: [{ index: 0, success: true }] }),
    );

    const client = new StellarFootprintClient({ fetch: fetchMock });
    const res = await client.simulateBatch(["XDR1"], { network: "testnet" });

    assert.equal(res.results.length, 1);
    const body = JSON.parse(calls[0].init?.body as string);
    assert.deepEqual(body, {
      transactions: [{ xdr: "XDR1" }],
      network: "testnet",
    });
  });

  it("estimateFee supports xdr + options", async () => {
    const { fetchMock, calls } = createMockFetch(() =>
      jsonResponse({
        baseFee: "100",
        resourceFee: "400",
        totalFee: "500",
        feeInXLM: "0.0000500",
      }),
    );

    const client = new StellarFootprintClient({ fetch: fetchMock });
    const fee = await client.estimateFee("AAAA", { network: "mainnet" });

    assert.equal(fee.totalFee, "500");
    assert.equal(calls[0].url, "http://localhost:3000/api/v1/estimate-fee");
  });

  it("decode sends GET with query params", async () => {
    const { fetchMock, calls } = createMockFetch(() =>
      jsonResponse({ type: "transaction", fee: 100 }),
    );

    const client = new StellarFootprintClient({ fetch: fetchMock });
    await client.decode("AAAA", "transaction");

    assert.equal(
      calls[0].url,
      "http://localhost:3000/api/v1/decode?xdr=AAAA&type=transaction",
    );
  });

  it("diffFootprints accepts raw FootprintInput objects", async () => {
    const { fetchMock, calls } = createMockFetch(() =>
      jsonResponse({
        data: {
          added: { readOnly: [], readWrite: [] },
          removed: { readOnly: [], readWrite: [] },
          moved: { toReadOnly: [], toReadWrite: [] },
          unchanged: { readOnly: [], readWrite: [] },
        },
      }),
    );

    const client = new StellarFootprintClient({ fetch: fetchMock });
    const diff = await client.diffFootprints(
      { readOnly: ["A"], readWrite: [] },
      { readOnly: ["B"], readWrite: [] },
      { format: "markdown" },
    );

    assert.ok(diff.added);
    assert.equal(
      calls[0].url,
      "http://localhost:3000/api/v1/footprint/diff?format=markdown",
    );
  });

  it("throws StellarFootprintError on 4xx API errors without retrying", async () => {
    const { fetchMock, calls } = createMockFetch(() =>
      jsonResponse({ error: "Invalid XDR", code: "INVALID_XDR" }, 400),
    );

    const client = new StellarFootprintClient({
      fetch: fetchMock,
      retries: 2,
      retryDelayMs: 1,
    });

    await assert.rejects(
      () => client.simulate("BAD"),
      (err: unknown) => {
        assert.ok(err instanceof StellarFootprintError);
        assert.equal(err.status, 400);
        assert.equal(err.code, "INVALID_XDR");
        assert.equal(err.message, "Invalid XDR");
        return true;
      },
    );
    assert.equal(calls.length, 1);
  });

  it("retries on 5xx and succeeds", async () => {
    const { fetchMock, calls } = createMockFetch((_url, _init, idx) => {
      if (idx === 0) {
        return jsonResponse({ error: "Temporary failure" }, 503);
      }
      return jsonResponse({ success: true });
    });

    const client = new StellarFootprintClient({
      fetch: fetchMock,
      retries: 1,
      retryDelayMs: 1,
    });

    const res = await client.simulate("AAAA");
    assert.equal(res.success, true);
    assert.equal(calls.length, 2);
  });

  it("caches ETag, sends If-None-Match, and returns cached data on 304", async () => {
    const etag = '"sha256-test-etag"';
    const payload = {
      success: true,
      cost: { cpuInsns: "1000", memBytes: "2048" },
    };

    const { fetchMock, calls } = createMockFetch((_url, _init, idx) => {
      if (idx === 0) {
        return jsonResponse(payload, 200, { ETag: etag });
      }
      return new Response(null, { status: 304, headers: { ETag: etag } });
    });

    const client = new StellarFootprintClient({ fetch: fetchMock });

    const first = await client.simulate("AAAA", { network: "testnet" });
    const second = await client.simulate("AAAA", { network: "testnet" });

    assert.equal(calls.length, 2);
    const secondHeaders = calls[1].init?.headers as Record<string, string>;
    assert.equal(secondHeaders["If-None-Match"], etag);
    assert.deepEqual(second, first);
    assert.equal(second.cost?.cpuInsns, "1000");
  });

  it("throws StellarFootprintError on 304 when etagCache is disabled", async () => {
    const { fetchMock } = createMockFetch(
      () => new Response(null, { status: 304 }),
    );

    const client = new StellarFootprintClient({
      fetch: fetchMock,
      etagCache: false,
    });

    await assert.rejects(
      () => client.simulate("AAAA"),
      (err: unknown) => {
        assert.ok(err instanceof StellarFootprintError);
        assert.equal(err.status, 304);
        return true;
      },
    );
  });
});
