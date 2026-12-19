import { createHmac } from "crypto";

import {
  StellarFootprintClient,
  StellarFootprintError,
  verifyWebhookSignature,
} from "../../packages/sdk/src";

function makeHeaders(map: Record<string, string> = {}): Headers {
  return new Headers(map);
}

describe("TypeScript SDK — StellarFootprintClient (#353 & #355)", () => {
  it("parses RFC 7807 application/problem+json errors with detail, title, requestId, and retryAfter", async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: false,
      status: 503,
      headers: makeHeaders({
        "content-type": "application/problem+json; charset=utf-8",
        "x-request-id": "req-hdr-1",
        "retry-after": "3",
      }),
      json: async () => ({
        type: "https://docs.stellarfootprint.org/errors/CIRCUIT_OPEN",
        title: "Circuit Breaker Open",
        status: 503,
        detail: "RPC circuit breaker is open",
        code: "CIRCUIT_OPEN",
        requestId: "req-body-1",
      }),
      text: async () => "",
    });

    const client = new StellarFootprintClient({
      baseURL: "http://localhost:3000",
      retries: 0,
      fetch: fetchMock as unknown as typeof fetch,
    });

    await expect(client.simulate("AAAA")).rejects.toMatchObject({
      name: "StellarFootprintError",
      message: "RPC circuit breaker is open",
      status: 503,
      code: "CIRCUIT_OPEN",
      requestId: "req-body-1",
      retryAfter: 3,
    });
  });

  it("honors Retry-After header on 429/503 with jitter and retries", async () => {
    const setTimeoutSpy = jest.spyOn(global, "setTimeout");
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        headers: makeHeaders({
          "content-type": "application/json",
          "retry-after": "1",
        }),
        json: async () => ({ error: "Rate limited" }),
        text: async () => "",
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: makeHeaders({ "content-type": "application/json" }),
        json: async () => ({ success: true, resourceFee: "100" }),
        text: async () => "",
      });

    const client = new StellarFootprintClient({
      baseURL: "http://localhost:3000",
      retries: 1,
      retryDelayMs: 10,
      fetch: fetchMock as unknown as typeof fetch,
    });

    const res = await client.simulate("AAAA");
    expect(res.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const retrySleepCall = setTimeoutSpy.mock.calls.find(
      ([, delay]) => typeof delay === "number" && delay >= 1000 && delay <= 1250,
    );
    expect(retrySleepCall).toBeDefined();
    setTimeoutSpy.mockRestore();
  });

  it("times out stalled body reads after headers resolve", async () => {
    const fetchMock = jest.fn().mockImplementation(
      (_url: string, init: RequestInit) =>
        Promise.resolve({
          ok: true,
          status: 200,
          headers: makeHeaders({ "content-type": "application/json" }),
          json: () =>
            new Promise((_resolve, reject) => {
              init.signal?.addEventListener("abort", () => {
                const err = new Error("Aborted");
                err.name = "AbortError";
                reject(err);
              });
            }),
          text: async () => "",
        }),
    );

    const client = new StellarFootprintClient({
      baseURL: "http://localhost:3000",
      timeout: 30,
      retries: 0,
      fetch: fetchMock as unknown as typeof fetch,
    });

    await expect(client.decode("AAAA")).rejects.toMatchObject({
      code: "REQUEST_TIMEOUT",
    });
  });

  it("cancels immediately on AbortSignal without retrying", async () => {
    const controller = new AbortController();
    const fetchMock = jest.fn().mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
          setTimeout(() => controller.abort(), 10);
        }),
    );

    const client = new StellarFootprintClient({
      baseURL: "http://localhost:3000",
      retries: 2,
      retryDelayMs: 5,
      fetch: fetchMock as unknown as typeof fetch,
    });

    await expect(
      client.simulate("AAAA", { signal: controller.signal }),
    ).rejects.toMatchObject({
      code: "ABORTED",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("sends explicit Idempotency-Key and auto-generates one for POST retries", async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        headers: makeHeaders({ "content-type": "application/json" }),
        json: async () => ({ error: "Temporary failure" }),
        text: async () => "",
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: makeHeaders({ "content-type": "application/json" }),
        json: async () => ({ success: true }),
        text: async () => "",
      });

    const client = new StellarFootprintClient({
      baseURL: "http://localhost:3000",
      retries: 1,
      retryDelayMs: 1,
      fetch: fetchMock as unknown as typeof fetch,
    });

    await client.simulate("AAAA");
    const firstKey = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    const secondKey = (fetchMock.mock.calls[1][1] as RequestInit).headers as Record<string, string>;
    expect(firstKey["Idempotency-Key"]).toBeTruthy();
    expect(firstKey["Idempotency-Key"]).toBe(secondKey["Idempotency-Key"]);

    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: makeHeaders({ "content-type": "application/json" }),
      json: async () => ({ success: true }),
      text: async () => "",
    });
    await client.simulate("AAAA", { idempotencyKey: "custom-idem-1" });
    const explicitHeaders = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    expect(explicitHeaders["Idempotency-Key"]).toBe("custom-idem-1");
  });

  it("throws non-retryable INVALID_RESPONSE on malformed JSON SyntaxError", async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: makeHeaders({ "content-type": "application/json" }),
      json: async () => {
        throw new SyntaxError("Unexpected token < in JSON");
      },
      text: async () => "<html>",
    });

    const client = new StellarFootprintClient({
      baseURL: "http://localhost:3000",
      retries: 2,
      fetch: fetchMock as unknown as typeof fetch,
    });

    await expect(client.decode("AAAA")).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
      status: 200,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("preserves custom config.fetch this binding", async () => {
    const adapter = {
      marker: "bound-ok",
      async fetchImpl(this: { marker: string }) {
        return {
          ok: true,
          status: 200,
          headers: makeHeaders({ "content-type": "application/json" }),
          json: async () => ({ success: true, type: "transaction", decoded: { marker: this.marker } }),
          text: async () => "",
        } as unknown as Response;
      },
    };

    const client = new StellarFootprintClient({
      baseURL: "http://localhost:3000",
      fetch: adapter.fetchImpl.bind(adapter) as typeof fetch,
    });

    const res = await client.decode("AAAA");
    expect((res.decoded as { marker: string }).marker).toBe("bound-ok");
  });

  it("supports adminKey, Bearer, X-Request-Id, Accept-Language, and webhook/admin endpoints", async () => {
    const fetchMock = jest.fn().mockImplementation(async (url: string) => {
      if (url.endsWith("/simulate/jobs/job-1")) {
        return {
          ok: true,
          status: 200,
          headers: makeHeaders({ "content-type": "application/json" }),
          json: async () => ({
            success: true,
            data: {
              jobId: "job-1",
              webhookUrl: "https://example.com/hook",
              status: "delivered",
              deliveryStatus: "delivered",
              createdAt: "2026-01-01T00:00:00.000Z",
              attempts: 1,
              maxRetries: 3,
            },
          }),
          text: async () => "",
        };
      }
      if (url.endsWith("/simulate/jobs/job-1/retry")) {
        return {
          ok: true,
          status: 200,
          headers: makeHeaders({ "content-type": "application/json" }),
          json: async () => ({
            success: true,
            data: {
              jobId: "job-1",
              status: "pending",
              deliveryStatus: "pending",
              message: "Webhook redelivery scheduled",
            },
          }),
          text: async () => "",
        };
      }
      if (url.endsWith("/cache")) {
        return {
          ok: true,
          status: 200,
          headers: makeHeaders({ "content-type": "application/json" }),
          json: async () => ({ message: "Cache invalidated", backend: "memory" }),
          text: async () => "",
        };
      }
      if (url.endsWith("/cache/contract/C123")) {
        return {
          ok: true,
          status: 200,
          headers: makeHeaders({ "content-type": "application/json" }),
          json: async () => ({ success: true, purgedKeysCount: 5 }),
          text: async () => "",
        };
      }
      return {
        ok: true,
        status: 200,
        headers: makeHeaders({ "content-type": "application/json" }),
        json: async () => ({
          success: true,
          data: [
            {
              network: "testnet",
              url: "https://soroban-testnet.stellar.org",
              requests: 3,
              errors: 0,
              circuitStatus: "CLOSED",
            },
          ],
        }),
        text: async () => "",
      };
    });

    const client = new StellarFootprintClient({
      baseURL: "http://localhost:3000",
      adminKey: "admin-secret",
      requestId: "req-default",
      locale: "es",
      fetch: fetchMock as unknown as typeof fetch,
    });

    const job = await client.getSimulationJob("job-1", { requestId: "req-1" });
    expect(job.jobId).toBe("job-1");
    const jobHeaders = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    expect(jobHeaders["X-Request-Id"]).toBe("req-1");
    expect(jobHeaders["Accept-Language"]).toBe("es");

    const retried = await client.retrySimulationJob("job-1");
    expect(retried.status).toBe("pending");

    const flushed = await client.invalidateCache();
    expect(flushed.backend).toBe("memory");
    const flushHeaders = (fetchMock.mock.calls[2][1] as RequestInit).headers as Record<string, string>;
    expect(flushHeaders["X-Admin-Key"]).toBe("admin-secret");
    expect(flushHeaders["Authorization"]).toBe("Bearer admin-secret");

    const purged = await client.invalidateContractCache("C123");
    expect(purged.purgedKeysCount).toBe(5);

    const rpc = await client.getRpcStatus();
    expect(rpc[0].circuitStatus).toBe("CLOSED");
  });

  it("verifies webhook signatures (valid, invalid, malformed, expired)", () => {
    const secret = "whsec_secret";
    const payload = JSON.stringify({ jobId: "job-1", status: "delivered" });
    const now = Math.floor(Date.now() / 1000);
    const validSig = createHmac("sha256", secret)
      .update(`${now}.${payload}`)
      .digest("hex");

    expect(verifyWebhookSignature(payload, `t=${now},v1=${validSig}`, secret)).toBe(true);
    expect(
      verifyWebhookSignature(payload, `t=${now},v1=${"0".repeat(64)}`, secret),
    ).toBe(false);
    expect(verifyWebhookSignature(payload, "invalid-header", secret)).toBe(false);

    const oldTs = now - 600;
    const oldSig = createHmac("sha256", secret)
      .update(`${oldTs}.${payload}`)
      .digest("hex");
    expect(
      verifyWebhookSignature(payload, `t=${oldTs},v1=${oldSig}`, secret, 300),
    ).toBe(false);
  });
});
