import { StellarFootprintClient } from "../src/client";
import type {
  FeeEstimate,
  FootprintDiffResult,
  FootprintInput,
} from "../src/types";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
type Assert<T extends true> = T;

function makeResponse(
  body: unknown,
  init: { status?: number; contentType?: string } = {},
): Response {
  const status = init.status ?? 200;
  const contentType = init.contentType ?? "application/json";
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "content-type": contentType }),
    json: async () => JSON.parse(text),
    text: async () => text,
  } as unknown as Response;
}

describe("StellarFootprintClient diffFootprints overloads", () => {
  const fpA: FootprintInput = { readOnly: ["AAA"], readWrite: [] };
  const fpB: FootprintInput = { readOnly: ["AAA"], readWrite: ["BBB"] };

  it("returns FootprintDiffResult for default and json format", async () => {
    const expectedDiff: FootprintDiffResult = {
      added: { readOnly: [], readWrite: ["BBB"] },
      removed: { readOnly: [], readWrite: [] },
      unchanged: { readOnly: ["AAA"], readWrite: [] },
    };

    const fetchMock = jest.fn(async () =>
      makeResponse({ success: true, data: expectedDiff }),
    );
    const client = new StellarFootprintClient({
      baseURL: "http://localhost:3000/api/v1",
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    });

    const defaultCall = client.diffFootprints(fpA, fpB);
    const jsonCall = client.diffFootprints(fpA, fpB, { format: "json" });

    type _DefaultTypeCheck = Assert<
      Equal<typeof defaultCall, Promise<FootprintDiffResult>>
    >;
    type _JsonTypeCheck = Assert<
      Equal<typeof jsonCall, Promise<FootprintDiffResult>>
    >;

    const [resDefault, resJson] = await Promise.all([defaultCall, jsonCall]);
    expect(resDefault).toEqual(expectedDiff);
    expect(resJson).toEqual(expectedDiff);
  });

  it("returns string for markdown format", async () => {
    const markdown = "## Footprint Diff\n- Added: 1 readWrite";
    const fetchMock = jest.fn(async () =>
      makeResponse(markdown, { contentType: "text/markdown" }),
    );
    const client = new StellarFootprintClient({
      baseURL: "http://localhost:3000/api/v1",
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    });

    const mdCall = client.diffFootprints(fpA, fpB, { format: "markdown" });

    type _MdTypeCheck = Assert<Equal<typeof mdCall, Promise<string>>>;

    const result = await mdCall;
    expect(typeof result).toBe("string");
    expect(result).toBe(markdown);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost:3000/api/v1/footprint/diff?format=markdown",
      expect.objectContaining({ method: "POST" }),
    );
  });
});

describe("StellarFootprintClient estimateFee", () => {
  const sampleEstimate: FeeEstimate = {
    baseFee: "100",
    resourceFee: "4900",
    totalFee: "5000",
    feeInXLM: "0.0005000",
    operationType: "invoke",
  };

  it("simulates xdr first on invoke when cpuInsns/memBytes are omitted", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      calls.push({ url, body });

      if (url.endsWith("/simulate")) {
        return makeResponse({
          success: true,
          cost: { cpuInsns: "1200000", memBytes: "4096" },
        });
      }
      return makeResponse(sampleEstimate);
    });

    const client = new StellarFootprintClient({
      baseURL: "http://localhost:3000/api/v1",
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    });

    const result = await client.estimateFee("AAAA_TX_XDR", {
      network: "testnet",
    });

    expect(result).toEqual(sampleEstimate);
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe("http://localhost:3000/api/v1/simulate");
    expect(calls[1].url).toBe("http://localhost:3000/api/v1/estimate-fee");
    expect(calls[1].body).toMatchObject({
      xdr: "AAAA_TX_XDR",
      network: "testnet",
      cpuInsns: "1200000",
      memBytes: "4096",
    });
  });

  it("sends invoke directly when cpuInsns and memBytes are provided", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      calls.push({ url, body });
      return makeResponse(sampleEstimate);
    });

    const client = new StellarFootprintClient({
      baseURL: "http://localhost:3000/api/v1",
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    });

    await client.estimateFee({
      operationType: "invoke",
      cpuInsns: "500000",
      memBytes: "1024",
      network: "mainnet",
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://localhost:3000/api/v1/estimate-fee");
    expect(calls[0].body).toEqual({
      operationType: "invoke",
      cpuInsns: "500000",
      memBytes: "1024",
      network: "mainnet",
    });
  });

  it("supports restore and extend without simulating or requiring cpuInsns/memBytes", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      calls.push({ url, body });
      return makeResponse({ ...sampleEstimate, operationType: body.operationType });
    });

    const client = new StellarFootprintClient({
      baseURL: "http://localhost:3000/api/v1",
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    });

    await client.estimateFee("AAAA_RESTORE_XDR", { operationType: "restore" });
    await client.estimateFee({
      operationType: "extend",
      footprint: { readOnly: ["KEY1"], readWrite: [] },
      extendTo: 10000,
    });

    expect(calls).toHaveLength(2);
    expect(calls[0].body).toEqual({
      xdr: "AAAA_RESTORE_XDR",
      operationType: "restore",
    });
    expect(calls[1].body).toEqual({
      operationType: "extend",
      footprint: { readOnly: ["KEY1"], readWrite: [] },
      extendTo: 10000,
    });
  });
});
