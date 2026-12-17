import { AsyncLocalStorage } from "node:async_hooks";

import {
  context,
  propagation,
  ROOT_CONTEXT,
  trace,
  type Context,
} from "@opentelemetry/api";
import { core } from "@opentelemetry/sdk-node";
import * as StellarSdk from "@stellar/stellar-sdk";
import express from "express";
import request from "supertest";

import { clearRpcPool } from "../../config/stellar";
import { errorHandler } from "../../middleware/errorHandler";
import { getCache } from "../../services/cache";
import { simulateTransaction } from "../../services/simulator";
import {
  contractDataKey,
  footprintTransaction,
  sacFootprint,
  TEST_ACCOUNT,
} from "../fixtures/footprints";
import { startMockRpcServer, MockRpcServerInstance } from "../mocks/rpcServer";

/**
 * Integration tests for simulateTransaction using mock RPC server
 * Tests real SDK behavior without network access
 */
describe("simulateTransaction Integration Tests", () => {
  let mockRpc: MockRpcServerInstance;

  beforeAll(async () => {
    mockRpc = await startMockRpcServer();
  });

  afterAll(async () => {
    await mockRpc.stop();
  });

  beforeEach(() => {
    // Reset to default success response before each test
    mockRpc.configure({ responseType: "success" });
    // Override RPC URL via environment variable and allow HTTP for local mock
    process.env.TESTNET_RPC_URL = mockRpc.url;
    process.env.ALLOW_HTTP = "true";
    clearRpcPool();
  });

  /**
   * Helper to create a minimal valid Soroban transaction XDR
   * This creates a real transaction that the SDK can parse
   */
  function createMinimalSorobanTxXdr(): string {
    const sourceKeypair = StellarSdk.Keypair.random();
    const account = new StellarSdk.Account(sourceKeypair.publicKey(), "0");

    const contract = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
    const operation = StellarSdk.Operation.invokeHostFunction({
      func: StellarSdk.xdr.HostFunction.hostFunctionTypeInvokeContract(
        new StellarSdk.xdr.InvokeContractArgs({
          contractAddress:
            StellarSdk.Address.fromString(contract).toScAddress(),
          functionName: Buffer.from("test"),
          args: [],
        }),
      ),
      auth: [],
    });

    const tx = new StellarSdk.TransactionBuilder(account, {
      fee: "100",
      networkPassphrase: StellarSdk.Networks.TESTNET,
      v1: true,
    })
      .addOperation(operation)
      .setTimeout(30)
      .build();

    return tx.toXDR();
  }

  describe("Success Scenarios", () => {
    it.each([
      StellarSdk.Asset.native(),
      new StellarSdk.Asset("USDC", TEST_ACCOUNT),
    ])(
      "exposes %s SAC metadata from the simulated footprint",
      async (asset) => {
        const data = sacFootprint(asset);
        mockRpc.configure({ transactionData: data.build().toXDR("base64") });
        const tx = footprintTransaction(1, data);
        const result = await simulateTransaction(tx.toXDR(), "testnet");
        const assetInfo = asset.isNative()
          ? { code: "XLM" }
          : { code: "USDC", issuer: TEST_ACCOUNT };
        expect(result.contractType).toBe("sac");
        expect(result.isSAC).toBe(true);
        expect(result.assetInfo).toEqual(assetInfo);
        expect(result.footprintStats).toMatchObject({ isSAC: true, assetInfo });
        mockRpc.configure({
          transactionData: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        });
      },
    );

    it.each([2, 5, 10])(
      "matches the complete RPC footprint for %i deduplicated keys",
      async (count) => {
        const keys = Array.from({ length: count }, (_, i) =>
          contractDataKey(i + 1),
        );
        const shared = contractDataKey(42);
        const data = new StellarSdk.SorobanDataBuilder()
          .setReadOnly([...keys].reverse().concat([shared, keys[0]]))
          .setReadWrite([shared, shared]);
        mockRpc.configure({ transactionData: data.build().toXDR("base64") });
        const tx = footprintTransaction(1, data);
        const result = await simulateTransaction(tx.toXDR(), "testnet");
        expect(result.success).toBe(true);
        expect(result.rawFootprint).toEqual({
          readOnly: data
            .build()
            .resources.footprint.readOnly.map((key) => key.toXDR("base64")),
          readWrite: [shared.toXDR("base64"), shared.toXDR("base64")],
        });
        expect(result.footprint?.readOnly.map((key) => key.xdr)).toEqual(
          [...keys].reverse().map((key) => key.toXDR("base64")),
        );
        expect(result.footprint?.readWrite.map((key) => key.xdr)).toEqual([
          shared.toXDR("base64"),
        ]);
        expect(result.optimized).toBe(true);
        mockRpc.configure({
          transactionData: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        });
      },
    );

    it("should simulate transaction successfully with mock RPC", async () => {
      mockRpc.configure({ responseType: "success" });
      const xdr = createMinimalSorobanTxXdr();

      const result = await simulateTransaction(xdr, "testnet");

      expect(result.success).toBe(true);
      expect(result.footprint).toBeDefined();
      expect(result.footprint?.readOnly).toBeDefined();
      expect(result.footprint?.readWrite).toBeDefined();
      expect(result.cost).toBeDefined();
      expect(result.cost?.cpuInsns).toBeDefined();
      expect(result.cost?.memBytes).toBeDefined();
    });

    it("should return footprint with parsed entries", async () => {
      mockRpc.configure({ responseType: "success" });
      const xdr = createMinimalSorobanTxXdr();

      const result = await simulateTransaction(xdr, "testnet");

      expect(result.success).toBe(true);
      expect(Array.isArray(result.footprint?.readOnly)).toBe(true);
      expect(Array.isArray(result.footprint?.readWrite)).toBe(true);
    });

    it("should include raw response in result", async () => {
      mockRpc.configure({ responseType: "success" });
      const xdr = createMinimalSorobanTxXdr();

      const result = await simulateTransaction(xdr, "testnet");

      expect(result.raw).toBeDefined();
      expect(result.raw?.transactionData).toBeDefined();
    });

    it("should handle custom ledger sequence", async () => {
      mockRpc.configure({ responseType: "success", ledgerSequence: 5000 });
      const xdr = createMinimalSorobanTxXdr();

      const result = await simulateTransaction(xdr, "testnet", undefined, 5000);

      expect(result.success).toBe(true);
      expect(result.raw?.latestLedger).toBe(5000);
    });
  });

  describe("Error Scenarios", () => {
    it("should handle simulation error response", async () => {
      mockRpc.configure({
        responseType: "error",
        simulationError: "contract panic: assertion failed",
      });
      const xdr = createMinimalSorobanTxXdr();

      const result = await simulateTransaction(xdr, "testnet");

      expect(result.success).toBe(false);
      expect(result.error).toBe("contract panic: assertion failed");
      expect(result.raw).toBeDefined();
    });

    it("should handle restore response", async () => {
      mockRpc.configure({ responseType: "restore" });
      const xdr = createMinimalSorobanTxXdr();

      const result = await simulateTransaction(xdr, "testnet");

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/restoration/i);
      expect(result.raw).toBeDefined();
    });

    it("should handle generic simulation error", async () => {
      mockRpc.configure({
        responseType: "error",
        simulationError: "Transaction simulation failed",
      });
      const xdr = createMinimalSorobanTxXdr();

      const result = await simulateTransaction(xdr, "testnet");

      expect(result.success).toBe(false);
      expect(result.error).toBeDefined();
    });
  });

  describe("Configuration Changes", () => {
    it("should respect response type changes between calls", async () => {
      const xdr = createMinimalSorobanTxXdr();

      // First call - success
      mockRpc.configure({ responseType: "success" });
      let result = await simulateTransaction(xdr, "testnet");
      expect(result.success).toBe(true);

      // Second call - error
      await getCache().flush();
      mockRpc.configure({
        responseType: "error",
        simulationError: "test error",
      });
      result = await simulateTransaction(xdr, "testnet");
      expect(result.success).toBe(false);
      expect(result.error).toBe("test error");

      // Third call - restore
      await getCache().flush();
      mockRpc.configure({ responseType: "restore" });
      result = await simulateTransaction(xdr, "testnet");
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/restoration/i);
    });

    it("should update ledger sequence dynamically", async () => {
      const xdr = createMinimalSorobanTxXdr();

      mockRpc.configure({ ledgerSequence: 1000 });
      let result = await simulateTransaction(xdr, "testnet");
      expect(result.raw?.latestLedger).toBe(1000);

      await getCache().flush();
      mockRpc.configure({ ledgerSequence: 2000 });
      result = await simulateTransaction(xdr, "testnet");
      expect(result.raw?.latestLedger).toBe(2000);
    });
  });

  describe("Network Isolation", () => {
    it("should not require actual network access", async () => {
      // This test verifies that the mock server handles requests
      // without making real network calls
      const xdr = createMinimalSorobanTxXdr();
      mockRpc.configure({ responseType: "success" });

      const result = await simulateTransaction(xdr, "testnet");

      expect(result.success).toBe(true);
      // If this passes, we know the mock server responded
      expect(result.raw).toBeDefined();
    });

    it("should handle multiple concurrent simulations", async () => {
      mockRpc.configure({ responseType: "success" });
      const xdr = createMinimalSorobanTxXdr();

      // Run multiple simulations concurrently
      const results = await Promise.all([
        simulateTransaction(xdr, "testnet"),
        simulateTransaction(xdr, "testnet"),
        simulateTransaction(xdr, "testnet"),
      ]);

      // All should succeed
      results.forEach((result) => {
        expect(result.success).toBe(true);
        expect(result.footprint).toBeDefined();
      });
    });
  });

  describe("Edge Cases", () => {
    it("should handle empty transaction data gracefully", async () => {
      mockRpc.configure({ responseType: "success" });
      const xdr = createMinimalSorobanTxXdr();

      const result = await simulateTransaction(xdr, "testnet");

      // Should still return a valid result structure
      expect(result).toHaveProperty("success");
      expect(result).toHaveProperty("raw");
    });

    it("should preserve cost information from mock response", async () => {
      mockRpc.configure({ responseType: "success" });
      const xdr = createMinimalSorobanTxXdr();

      const result = await simulateTransaction(xdr, "testnet");

      expect(result.cost?.cpuInsns).toBeDefined();
      expect(result.cost?.memBytes).toBeDefined();
    });
  });

  /**
   * Exercises the production transport end to end: the JSON-RPC request must
   * leave through the provider's HTTP client (not the SDK shortcut) so that
   * cancellation reaches the wire.
   */
  describe("RPC transport", () => {
    const RAW_SUCCESS = {
      transactionData: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      minResourceFee: "100000",
      cost: { cpuInsns: "100000", memBytes: "100000" },
      events: [],
      latestLedger: 1000,
    };

    let transport: import("http").Server;
    let transportUrl: string;
    let delayMs = 0;
    let received: Array<{
      headers: Record<string, unknown>;
      body?: { id?: number; method?: string; params?: unknown };
    }>;
    let abortedEarly = 0;

    // Minimal tracer provider so `injectTraceHeaders` has a real span context
    // to serialise; the OpenTelemetry SDK itself is not initialised in tests.
    const spanContext = {
      traceId: "0af7651916cd43dd8448eb211c80319c",
      spanId: "b7ad6b7169203331",
      traceFlags: 1,
    };

    beforeAll(async () => {
      // Without the OTel SDK the API falls back to a no-op context manager, so
      // register a real one to exercise the propagation path.
      const storage = new AsyncLocalStorage<Context>();
      context.setGlobalContextManager({
        active: () => storage.getStore() ?? ROOT_CONTEXT,
        with: (
          ctx: Context,
          fn: (...args: unknown[]) => unknown,
          thisArg?: unknown,
          ...args: unknown[]
        ) => storage.run(ctx, () => fn.apply(thisArg, args)),
        bind: (_ctx: Context, target: unknown) => target,
        enable: () => undefined,
        disable: () => undefined,
      } as never);

      const fakeSpan = {
        spanContext: () => spanContext,
        isRecording: () => true,
        setAttribute: () => fakeSpan,
        setAttributes: () => fakeSpan,
        addEvent: () => fakeSpan,
        addLink: () => fakeSpan,
        addLinks: () => fakeSpan,
        setStatus: () => fakeSpan,
        updateName: () => fakeSpan,
        recordException: () => undefined,
        end: () => undefined,
      };
      const fakeTracer = {
        startSpan: () => fakeSpan,
        startActiveSpan: (...args: unknown[]) => {
          const fn = args[args.length - 1] as (span: unknown) => unknown;
          return context.with(
            trace.setSpan(context.active(), fakeSpan as never),
            () => fn(fakeSpan),
          );
        },
      };
      trace.setGlobalTracerProvider({
        getTracer: () => fakeTracer,
      } as never);
      propagation.setGlobalPropagator(
        new core.W3CTraceContextPropagator() as never,
      );

      const app = express();
      app.use(express.json({ limit: "10mb" }));
      app.post("/", (req, res) => {
        received.push({ headers: req.headers, body: req.body });
        res.on("close", () => {
          if (!res.writableEnded) abortedEarly += 1;
        });
        setTimeout(() => {
          res.json({
            jsonrpc: "2.0",
            id: req.body?.id ?? 1,
            result: RAW_SUCCESS,
          });
        }, delayMs);
      });

      transport = app.listen(0);
      await new Promise<void>((resolve) =>
        transport.once("listening", () => resolve()),
      );
      const address = transport.address();
      if (typeof address === "string" || address === null) {
        throw new Error("Failed to bind mock transport");
      }
      transportUrl = `http://127.0.0.1:${address.port}`;
    });

    afterAll(async () => {
      await new Promise<void>((resolve) => transport.close(() => resolve()));
    });

    beforeEach(async () => {
      received = [];
      abortedEarly = 0;
      delayMs = 0;
      await getCache().flush();
      process.env.TESTNET_RPC_URL = transportUrl;
      process.env.ALLOW_HTTP = "true";
      clearRpcPool();
    });

    it("sends simulateTransaction over the RPC HTTP client", async () => {
      const xdr = createMinimalSorobanTxXdr();

      const result = await simulateTransaction(xdr, "testnet");

      const simulations = received.filter(
        (entry) => entry.body?.method === "simulateTransaction",
      );

      expect(result.success).toBe(true);
      expect(simulations).toHaveLength(1);
      expect(simulations[0].body).toMatchObject({
        jsonrpc: "2.0",
        params: { transaction: xdr },
      });
      expect(simulations[0].headers["content-type"]).toContain(
        "application/json",
      );
    });

    it("sends trace context and configured provider headers on the wire", async () => {
      process.env.STELLAR_RPC_HEADERS = JSON.stringify({
        "x-api-key": "provider-key",
      });
      try {
        const xdr = createMinimalSorobanTxXdr();

        await simulateTransaction(xdr, "testnet");

        const simulation = received.find(
          (entry) => entry.body?.method === "simulateTransaction",
        );
        expect(simulation?.headers.traceparent).toBe(
          "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
        );
        expect(simulation?.headers["x-api-key"]).toBe("provider-key");
      } finally {
        delete process.env.STELLAR_RPC_HEADERS;
      }
    });

    it("cancels the in-flight RPC request when the caller aborts", async () => {
      delayMs = 5_000;
      const xdr = createMinimalSorobanTxXdr();
      const controller = new AbortController();
      const startedAt = Date.now();

      const pending = simulateTransaction(
        xdr,
        "testnet",
        controller.signal,
      ).catch((error: Error) => error);
      setTimeout(() => controller.abort(), 50);

      const outcome = await pending;

      expect(outcome).toMatchObject({ name: "AbortError" });
      expect(Date.now() - startedAt).toBeLessThan(2_000);
      expect(
        received.filter(
          (entry) => entry.body?.method === "simulateTransaction",
        ),
      ).toHaveLength(1);
      // Give the socket a tick to report the client-side close.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(abortedEarly).toBeGreaterThan(0);
    });
  });
});

/**
 * Integration tests for request body payload size limits.
 * Verifies that batch endpoints enforce a 2MB JSON limit and non-batch
 * endpoints enforce a 250kb limit, returning a standard 413 error envelope.
 */
describe("Request Body Payload Size Limits", () => {
  const BATCH_LIMIT = "2mb";
  const STANDARD_LIMIT = "250kb";

  function buildApp(): express.Express {
    const app = express();
    const batchJson = express.json({ limit: BATCH_LIMIT });
    const standardJson = express.json({ limit: STANDARD_LIMIT });

    app.post("/simulate/batch", batchJson, (_req, res) => {
      res.status(200).json({ success: true });
    });
    app.post("/simulate", standardJson, (_req, res) => {
      res.status(200).json({ success: true });
    });

    app.use(errorHandler);
    return app;
  }

  /**
   * Builds a JSON string of approximately the requested byte size.
   */
  function buildPayload(sizeBytes: number): string {
    const prefix = '{"transactions":["';
    const suffix = '"]}';
    const fillerLength = Math.max(0, sizeBytes - prefix.length - suffix.length);
    return `${prefix}${"a".repeat(fillerLength)}${suffix}`;
  }

  it("rejects batch payloads exceeding the 2MB limit with 413", async () => {
    const app = buildApp();
    const oversized = buildPayload(2 * 1024 * 1024 + 1024);

    const response = await request(app)
      .post("/simulate/batch")
      .set("Content-Type", "application/json")
      .send(oversized);

    expect(response.status).toBe(413);
    expect(response.body).toMatchObject({
      success: false,
      code: expect.any(String),
      error: expect.any(String),
    });
  });

  it("accepts batch payloads under the 2MB limit", async () => {
    const app = buildApp();
    const underLimit = buildPayload(1024 * 1024);

    const response = await request(app)
      .post("/simulate/batch")
      .set("Content-Type", "application/json")
      .send(underLimit);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true });
  });

  it("rejects non-batch payloads exceeding the 250kb limit with 413", async () => {
    const app = buildApp();
    const oversized = buildPayload(250 * 1024 + 1024);

    const response = await request(app)
      .post("/simulate")
      .set("Content-Type", "application/json")
      .send(oversized);

    expect(response.status).toBe(413);
    expect(response.body).toMatchObject({
      success: false,
      code: expect.any(String),
      error: expect.any(String),
    });
  });

  it("accepts non-batch payloads under the 250kb limit", async () => {
    const app = buildApp();
    const underLimit = buildPayload(100 * 1024);

    const response = await request(app)
      .post("/simulate")
      .set("Content-Type", "application/json")
      .send(underLimit);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true });
  });
});
