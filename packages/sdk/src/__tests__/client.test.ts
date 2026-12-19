import { StellarFootprintClient } from "../client";
import type { DependentTx } from "../types";

const BASE_URL = "http://localhost:3000/api/v1";

function mockFetch(status: number, body: unknown) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof globalThis.fetch;

  return { fetchImpl, calls };
}

describe("StellarFootprintClient REST endpoints (#336)", () => {
  it("validate posts XDR and unwraps envelope", async () => {
    const { fetchImpl, calls } = mockFetch(200, {
      success: true,
      data: { valid: true, errors: [], warnings: [], network: "testnet" },
    });
    const client = new StellarFootprintClient({
      baseURL: BASE_URL,
      fetch: fetchImpl,
    });

    const res = await client.validate("AAAA", { network: "testnet" });
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].url).toBe(`${BASE_URL}/validate`);
    expect(JSON.parse(calls[0].init.body as string)).toEqual({
      xdr: "AAAA",
      network: "testnet",
    });
    expect(res.valid).toBe(true);
    expect(res.network).toBe("testnet");
  });

  it("restore posts XDR and unwraps envelope", async () => {
    const { fetchImpl, calls } = mockFetch(200, {
      success: true,
      data: { needsRestore: true, restoreXdr: "RESTORE_XDR", fee: "1000" },
    });
    const client = new StellarFootprintClient({
      baseURL: BASE_URL,
      fetch: fetchImpl,
    });

    const res = await client.restore("AAAA", { network: "mainnet" });
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].url).toBe(`${BASE_URL}/restore`);
    expect(JSON.parse(calls[0].init.body as string)).toEqual({
      xdr: "AAAA",
      network: "mainnet",
    });
    expect(res.needsRestore).toBe(true);
    expect(res.restoreXdr).toBe("RESTORE_XDR");
  });

  it("simulateDryRun posts XDR and parses DryRunResult", async () => {
    const { fetchImpl, calls } = mockFetch(200, {
      dryRun: true,
      network: "testnet",
      sourceAccount: "GABC",
      sequence: "1",
      operationCount: 1,
      operations: [{ type: "invokeHostFunction", source: null }],
    });
    const client = new StellarFootprintClient({
      baseURL: BASE_URL,
      fetch: fetchImpl,
    });

    const res = await client.simulateDryRun("AAAA", { network: "testnet" });
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].url).toBe(`${BASE_URL}/simulate/dry-run`);
    expect(res.dryRun).toBe(true);
    expect(res.operationCount).toBe(1);
  });

  it("getContractTtl fetches GET /contract/:contractId/ttl with network query", async () => {
    const contractId =
      "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";
    const { fetchImpl, calls } = mockFetch(200, {
      success: true,
      data: {
        contractId,
        network: "testnet",
        liveUntilLedger: 500000,
        remainingLedgers: 1000,
        estimatedExpirationDate: "2026-12-20T00:00:00.000Z",
        currentLedger: 499000,
      },
    });
    const client = new StellarFootprintClient({
      baseURL: BASE_URL,
      fetch: fetchImpl,
    });

    const res = await client.getContractTtl(contractId, {
      network: "testnet",
    });
    expect(calls[0].init.method).toBe("GET");
    expect(calls[0].url).toBe(
      `${BASE_URL}/contract/${contractId}/ttl?network=testnet`,
    );
    expect(res.liveUntilLedger).toBe(500000);
  });

  it("decodeBatch posts items to /decode/batch", async () => {
    const { fetchImpl, calls } = mockFetch(200, {
      success: true,
      results: [{ id: "1", success: true, decoded: { fee: 100 } }],
    });
    const client = new StellarFootprintClient({
      baseURL: BASE_URL,
      fetch: fetchImpl,
    });

    const res = await client.decodeBatch([
      { id: "1", xdr: "AAAA", type: "transaction" },
    ]);
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].url).toBe(`${BASE_URL}/decode/batch`);
    expect(JSON.parse(calls[0].init.body as string)).toEqual({
      items: [{ id: "1", xdr: "AAAA", type: "transaction" }],
    });
    expect(res.results).toHaveLength(1);
  });

  it("getNetworkStatus fetches GET /network/status with network query", async () => {
    const { fetchImpl, calls } = mockFetch(200, {
      success: true,
      data: {
        ledger: 12345,
        baseFee: "100",
        networkPassphrase: "Test SDF Network ; September 2015",
        rpcLatencyMs: 42,
      },
    });
    const client = new StellarFootprintClient({
      baseURL: BASE_URL,
      fetch: fetchImpl,
    });

    const res = await client.getNetworkStatus("testnet");
    expect(calls[0].init.method).toBe("GET");
    expect(calls[0].url).toBe(`${BASE_URL}/network/status?network=testnet`);
    expect("ledger" in res && res.ledger).toBe(12345);
  });

  it("getSupportedNetworks fetches GET /simulate/supported-networks", async () => {
    const { fetchImpl, calls } = mockFetch(200, {
      success: true,
      networks: ["testnet", "mainnet"],
    });
    const client = new StellarFootprintClient({
      baseURL: BASE_URL,
      fetch: fetchImpl,
    });

    const res = await client.getSupportedNetworks();
    expect(calls[0].init.method).toBe("GET");
    expect(calls[0].url).toBe(`${BASE_URL}/simulate/supported-networks`);
    expect(res.networks).toEqual(["testnet", "mainnet"]);
  });

  it("getSimulateHistory fetches GET /simulate/history with query params", async () => {
    const { fetchImpl, calls } = mockFetch(200, {
      page: 1,
      limit: 10,
      total: 1,
      hasMore: false,
      data: [
        {
          timestamp: "2026-12-19T00:00:00.000Z",
          network: "testnet",
          success: true,
          readOnlyCount: 1,
          readWriteCount: 2,
        },
      ],
    });
    const client = new StellarFootprintClient({
      baseURL: BASE_URL,
      fetch: fetchImpl,
    });

    const res = await client.getSimulateHistory({
      limit: 10,
      offset: 0,
      status: "success",
    });
    expect(calls[0].init.method).toBe("GET");
    expect(calls[0].url).toBe(
      `${BASE_URL}/simulate/history?limit=10&offset=0&status=success`,
    );
    expect(res.total).toBe(1);
  });

  it("getCostBreakdown fetches GET /simulate/cost-breakdown", async () => {
    const { fetchImpl, calls } = mockFetch(200, {
      baseFee: "100",
      resourceFee: "4900",
      totalFee: "5000",
      feeInXLM: "0.0005000",
    });
    const client = new StellarFootprintClient({
      baseURL: BASE_URL,
      fetch: fetchImpl,
    });

    const res = await client.getCostBreakdown("1000000", "204800", {
      network: "testnet",
    });
    expect(calls[0].init.method).toBe("GET");
    expect(calls[0].url).toBe(
      `${BASE_URL}/simulate/cost-breakdown?cpuInsns=1000000&memBytes=204800&network=testnet`,
    );
    expect(res.totalFee).toBe("5000");
  });

  it("healthLive and healthReady hit Kubernetes health probe paths", async () => {
    const { fetchImpl: liveFetch, calls: liveCalls } = mockFetch(200, {
      status: "ok",
      uptime: 10,
      version: "1.0.0",
      timestamp: "2026-12-19T00:00:00.000Z",
    });
    const liveClient = new StellarFootprintClient({
      baseURL: BASE_URL,
      fetch: liveFetch,
    });
    const live = await liveClient.healthLive();
    expect(liveCalls[0].init.method).toBe("GET");
    expect(liveCalls[0].url).toBe(`${BASE_URL}/health/live`);
    expect(live.status).toBe("ok");

    const { fetchImpl: readyFetch, calls: readyCalls } = mockFetch(200, {
      status: "ready",
      checks: { cache: { status: "healthy" } },
      timestamp: "2026-12-19T00:00:00.000Z",
    });
    const readyClient = new StellarFootprintClient({
      baseURL: BASE_URL,
      fetch: readyFetch,
    });
    const ready = await readyClient.healthReady();
    expect(readyCalls[0].init.method).toBe("GET");
    expect(readyCalls[0].url).toBe(`${BASE_URL}/health/ready`);
    expect(ready.status).toBe("ready");
  });

  it("simulateBatchDag posts DependentTx[] to /simulate/batch/dag", async () => {
    const { fetchImpl, calls } = mockFetch(200, {
      success: true,
      data: {
        success: true,
        results: [{ index: 0, tier: 0, success: true }],
        executionTrace: [{ tier: 0, indices: [0] }],
      },
    });
    const client = new StellarFootprintClient({
      baseURL: BASE_URL,
      fetch: fetchImpl,
    });

    const txs: DependentTx[] = [{ xdr: "AAAA" }, { xdr: "BBBB", dependsOn: [0] }];
    const res = await client.simulateBatchDag(txs, { network: "testnet" });
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].url).toBe(`${BASE_URL}/simulate/batch/dag`);
    expect(JSON.parse(calls[0].init.body as string)).toEqual({
      transactions: txs,
      network: "testnet",
    });
    expect(res.executionTrace).toEqual([{ tier: 0, indices: [0] }]);
  });

  it("covers remaining non-streaming REST endpoints (rpcStatus, jobs, cache, rpc, openapi)", async () => {
    const { fetchImpl, calls } = mockFetch(200, { success: true });
    const client = new StellarFootprintClient({
      baseURL: BASE_URL,
      fetch: fetchImpl,
    });

    await client.health();
    await client.getRpcStatus();
    await client.getSimulationJob("job-1");
    await client.retrySimulationJob("job-1");
    await client.invalidateCache();
    await client.invalidateContractCache("C123");
    await client.rpcGateway({ jsonrpc: "2.0", id: 1, method: "getHealth" });
    await client.getOpenApiSpec();

    expect(calls.map((c) => [c.init.method, c.url])).toEqual([
      ["GET", `${BASE_URL}/health`],
      ["GET", `${BASE_URL}/rpc/status`],
      ["GET", `${BASE_URL}/simulate/jobs/job-1`],
      ["POST", `${BASE_URL}/simulate/jobs/job-1/retry`],
      ["DELETE", `${BASE_URL}/cache`],
      ["DELETE", `${BASE_URL}/cache/contract/C123`],
      ["POST", `${BASE_URL}/rpc`],
      ["GET", `${BASE_URL}/openapi.json`],
    ]);
  });
});
