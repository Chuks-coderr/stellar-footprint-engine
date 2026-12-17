import type { Server } from "node:http";

import * as StellarSdk from "@stellar/stellar-sdk";
import express from "express";

import { ErrorCode } from "../../constants";
import { getCache } from "../../services/cache";
import { getRpcStats, resetRpcPool } from "../../services/rpcClient";
import { simulateTransaction } from "../../services/simulator";

const RAW_SUCCESS = {
  transactionData: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
  minResourceFee: "100000",
  cost: { cpuInsns: "100000", memBytes: "100000" },
  events: [],
  latestLedger: 1000,
};

interface MockProvider {
  url: string;
  methods: string[];
  close: () => Promise<void>;
}

type SimulateHandler = (res: express.Response) => void;

async function startProvider(handler: SimulateHandler): Promise<MockProvider> {
  const app = express();
  app.use(express.json({ limit: "5mb" }));

  const methods: string[] = [];
  app.post("/", (req, res) => {
    const method = String(req.body?.method ?? "unknown");
    methods.push(method);

    if (method !== "simulateTransaction") {
      res.json({
        jsonrpc: "2.0",
        id: req.body?.id ?? 1,
        result: { sequence: 1000, baseFee: "100" },
      });
      return;
    }
    handler(res);
  });

  const server: Server = app.listen(0);
  await new Promise<void>((resolve) =>
    server.once("listening", () => resolve()),
  );
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Failed to bind mock RPC provider");
  }

  return {
    url: `http://127.0.0.1:${address.port}`,
    methods,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function createTxXdr(): string {
  const source = StellarSdk.Keypair.random().publicKey();
  const account = new StellarSdk.Account(source, "1");
  return new StellarSdk.TransactionBuilder(account, {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase: StellarSdk.Networks.TESTNET,
  })
    .addOperation(
      StellarSdk.Operation.invokeHostFunction({
        func: StellarSdk.xdr.HostFunction.hostFunctionTypeInvokeContract(
          new StellarSdk.xdr.InvokeContractArgs({
            contractAddress: StellarSdk.Address.contract(
              Buffer.alloc(32, 7),
            ).toScAddress(),
            functionName: Buffer.from("hello"),
            args: [],
          }),
        ),
        auth: [],
      }),
    )
    .setTimeout(30)
    .build()
    .toXDR();
}

describe("Soroban RPC provider failover", () => {
  const providers: MockProvider[] = [];
  const originalEnv = {
    url: process.env.TESTNET_RPC_URL,
    allowHttp: process.env.ALLOW_HTTP,
  };

  async function startProviderPair(
    primaryHandler: SimulateHandler,
  ): Promise<{ primary: MockProvider; secondary: MockProvider }> {
    const primary = await startProvider(primaryHandler);
    const secondary = await startProvider((res) =>
      res.json({ jsonrpc: "2.0", id: 1, result: RAW_SUCCESS }),
    );
    providers.push(primary, secondary);
    process.env.TESTNET_RPC_URL = `${primary.url},${secondary.url}`;
    process.env.ALLOW_HTTP = "true";
    resetRpcPool();
    return { primary, secondary };
  }

  beforeEach(async () => {
    await getCache().flush();
    resetRpcPool();
  });

  afterEach(async () => {
    await Promise.all(providers.splice(0).map((provider) => provider.close()));
  });

  afterAll(() => {
    if (originalEnv.url === undefined) delete process.env.TESTNET_RPC_URL;
    else process.env.TESTNET_RPC_URL = originalEnv.url;
    if (originalEnv.allowHttp === undefined) delete process.env.ALLOW_HTTP;
    else process.env.ALLOW_HTTP = originalEnv.allowHttp;
    resetRpcPool();
  });

  it.each([
    [429, "rate limited"],
    [503, "service unavailable"],
  ])(
    "fails over to the secondary provider when the primary returns HTTP %i",
    async (status) => {
      const { primary, secondary } = await startProviderPair((res) =>
        res.status(status).json({ error: "unavailable" }),
      );

      const result = await simulateTransaction(createTxXdr(), "testnet");

      expect(result.success).toBe(true);
      expect(primary.methods).toContain("simulateTransaction");
      expect(secondary.methods).toContain("simulateTransaction");

      const stats = getRpcStats().find((entry) => entry.network === "testnet");
      expect(stats?.requests).toBeGreaterThanOrEqual(2);
      expect(stats?.errors).toBeGreaterThanOrEqual(1);
    },
  );

  it("fails over when the primary provider is unreachable", async () => {
    const unreachable = await startProvider(() => undefined);
    await unreachable.close();

    const secondary = await startProvider((res) =>
      res.json({ jsonrpc: "2.0", id: 1, result: RAW_SUCCESS }),
    );
    providers.push(secondary);

    process.env.TESTNET_RPC_URL = `${unreachable.url},${secondary.url}`;
    process.env.ALLOW_HTTP = "true";
    resetRpcPool();

    const result = await simulateTransaction(createTxXdr(), "testnet");

    expect(result.success).toBe(true);
    expect(secondary.methods).toContain("simulateTransaction");
  });

  it("rejects a response that exceeds the payload limit", async () => {
    const oversizedError = "x".repeat(11 * 1024 * 1024);
    const provider = await startProvider((res) =>
      res.json({
        jsonrpc: "2.0",
        id: 1,
        result: {
          id: "1",
          latestLedger: 1000,
          events: [],
          error: oversizedError,
        },
      }),
    );
    providers.push(provider);
    process.env.TESTNET_RPC_URL = provider.url;
    process.env.ALLOW_HTTP = "true";
    resetRpcPool();

    await expect(
      simulateTransaction(createTxXdr(), "testnet"),
    ).rejects.toMatchObject({ code: ErrorCode.RPC_PAYLOAD_TOO_LARGE });
  });
});
