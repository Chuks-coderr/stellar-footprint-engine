const mockSpan = {
  recordException: jest.fn(),
  setStatus: jest.fn(),
  end: jest.fn(),
};

const mockTracer = {
  startActiveSpan: jest.fn(
    (
      _name: string,
      _opts: unknown,
      fn: (span: typeof mockSpan) => Promise<unknown>,
    ) => fn(mockSpan),
  ),
};

const mockTrace = {
  getTracer: jest.fn(() => mockTracer),
};

const mockPropagation = {
  inject: jest.fn((_ctx: unknown, headers: Record<string, string>) => {
    headers.traceparent = "00-abc-def-01";
  }),
};

const mockContext = {
  active: jest.fn(() => ({ active: true })),
};

const mockSdkInstance = {
  start: jest.fn(),
  shutdown: jest.fn().mockResolvedValue(undefined),
};

const MockNodeSDK = jest.fn(() => mockSdkInstance);
const MockOTLPTraceExporter = jest.fn(() => ({ exported: true }));
const mockGetNodeAutoInstrumentations = jest.fn(() => ["auto-inst"]);

jest.mock("@opentelemetry/api", () => ({
  context: mockContext,
  propagation: mockPropagation,
  SpanStatusCode: { ERROR: 2 },
  trace: mockTrace,
}));

jest.mock("@opentelemetry/sdk-node", () => ({
  NodeSDK: MockNodeSDK,
}));

jest.mock("@opentelemetry/exporter-trace-otlp-http", () => ({
  OTLPTraceExporter: MockOTLPTraceExporter,
}));

jest.mock("@opentelemetry/auto-instrumentations-node", () => ({
  getNodeAutoInstrumentations: mockGetNodeAutoInstrumentations,
}));

import {
  isTracingEnabled,
  initTracing,
  shutdownTracing,
  getTracer,
  withSpan,
  injectTraceHeaders,
} from "../tracing";

describe("tracing", () => {
  const originalEnv = process.env;

  beforeEach(async () => {
    jest.clearAllMocks();
    process.env = { ...originalEnv };
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    delete process.env.OTEL_SERVICE_NAME;
    await shutdownTracing();
  });

  afterAll(async () => {
    await shutdownTracing();
    process.env = originalEnv;
  });

  it("reports isTracingEnabled based on OTEL_EXPORTER_OTLP_ENDPOINT", () => {
    expect(isTracingEnabled()).toBe(false);
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://localhost:4318";
    expect(isTracingEnabled()).toBe(true);
  });

  it("returns null from initTracing when disabled", () => {
    expect(initTracing()).toBeNull();
    expect(MockNodeSDK).not.toHaveBeenCalled();
  });

  it("initializes NodeSDK once and shuts down cleanly", async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://localhost:4318";
    process.env.OTEL_SERVICE_NAME = "custom-service";

    const first = initTracing();
    const second = initTracing();

    expect(first).toBe(mockSdkInstance);
    expect(second).toBe(mockSdkInstance);
    expect(MockNodeSDK).toHaveBeenCalledTimes(1);
    expect(MockNodeSDK).toHaveBeenCalledWith(
      expect.objectContaining({
        serviceName: "custom-service",
        instrumentations: [["auto-inst"]],
      }),
    );
    expect(mockSdkInstance.start).toHaveBeenCalledTimes(1);

    await shutdownTracing();
    expect(mockSdkInstance.shutdown).toHaveBeenCalledTimes(1);

    // Subsequent shutdown is a no-op
    await shutdownTracing();
    expect(mockSdkInstance.shutdown).toHaveBeenCalledTimes(1);
  });

  it("falls back to default service name when OTEL_SERVICE_NAME is unset", () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://localhost:4318";
    initTracing();

    expect(MockNodeSDK).toHaveBeenCalledWith(
      expect.objectContaining({
        serviceName: "stellar-footprint-service",
      }),
    );
  });

  it("returns tracer from getTracer", () => {
    expect(getTracer()).toBe(mockTracer);
    expect(mockTrace.getTracer).toHaveBeenCalledWith(
      "stellar-footprint-service",
    );

    getTracer("custom-tracer");
    expect(mockTrace.getTracer).toHaveBeenCalledWith("custom-tracer");
  });

  it("executes fn inside an active span and ends span on success", async () => {
    const result = await withSpan(
      "test.op",
      async (span) => {
        expect(span).toBe(mockSpan);
        return "done";
      },
      { network: "testnet" },
    );

    expect(result).toBe("done");
    expect(mockTracer.startActiveSpan).toHaveBeenCalledWith(
      "test.op",
      { attributes: { network: "testnet" } },
      expect.any(Function),
    );
    expect(mockSpan.end).toHaveBeenCalledTimes(1);
    expect(mockSpan.recordException).not.toHaveBeenCalled();
  });

  it("records exception and sets error status when withSpan throws", async () => {
    const err = new Error("boom");
    await expect(
      withSpan("test.fail", async () => {
        throw err;
      }),
    ).rejects.toThrow("boom");

    expect(mockSpan.recordException).toHaveBeenCalledWith(err);
    expect(mockSpan.setStatus).toHaveBeenCalledWith({
      code: 2,
      message: "boom",
    });
    expect(mockSpan.end).toHaveBeenCalledTimes(1);

    jest.clearAllMocks();
    await expect(
      withSpan("test.fail-string", async () => {
        throw "string-error";
      }),
    ).rejects.toBe("string-error");

    expect(mockSpan.recordException).toHaveBeenCalledWith(expect.any(Error));
    expect(mockSpan.setStatus).toHaveBeenCalledWith({
      code: 2,
      message: "string-error",
    });
    expect(mockSpan.end).toHaveBeenCalledTimes(1);
  });

  it("injects trace headers via propagation.inject", () => {
    const headers = injectTraceHeaders({ "x-custom": "1" });
    expect(mockPropagation.inject).toHaveBeenCalled();
    expect(headers).toEqual({
      "x-custom": "1",
      traceparent: "00-abc-def-01",
    });

    const emptyHeaders = injectTraceHeaders();
    expect(emptyHeaders).toEqual({ traceparent: "00-abc-def-01" });
  });
});
