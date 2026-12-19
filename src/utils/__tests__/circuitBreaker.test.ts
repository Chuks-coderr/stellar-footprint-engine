import { CircuitBreaker } from "../circuitBreaker";
import { metrics } from "../../middleware/metrics";

jest.useFakeTimers();

describe("CircuitBreaker", () => {
  describe("initial state", () => {
    it("starts in closed state with zero failures", () => {
      const cb = new CircuitBreaker({ failureThreshold: 3 });
      expect(cb.getState()).toEqual({ state: "closed", failures: 0 });
    });
  });

  describe("closed → open", () => {
    it("opens after reaching failureThreshold failures", async () => {
      const cb = new CircuitBreaker({
        failureThreshold: 3,
        recoveryTimeMs: 1000,
      });
      const failing = () => Promise.reject(new Error("fail"));

      for (let i = 0; i < 3; i++) {
        await expect(cb.call(failing)).rejects.toThrow("fail");
      }

      expect(cb.getState().state).toBe("open");
    });

    it("stays closed below failureThreshold", async () => {
      const cb = new CircuitBreaker({ failureThreshold: 3 });
      const failing = () => Promise.reject(new Error("fail"));

      await expect(cb.call(failing)).rejects.toThrow("fail");
      await expect(cb.call(failing)).rejects.toThrow("fail");

      expect(cb.getState().state).toBe("closed");
      expect(cb.getState().failures).toBe(2);
    });

    it("rejects with circuitOpen error when open", async () => {
      const cb = new CircuitBreaker({
        failureThreshold: 2,
        recoveryTimeMs: 5000,
      });
      const failing = () => Promise.reject(new Error("fail"));

      await expect(cb.call(failing)).rejects.toThrow();
      await expect(cb.call(failing)).rejects.toThrow();

      const err = await cb.call(() => Promise.resolve("x")).catch((e) => e);
      expect(err.circuitOpen).toBe(true);
      expect(err.retryAfter).toBeGreaterThan(0);
    });
  });

  describe("open → half-open", () => {
    it("transitions to half-open after recoveryTimeMs elapses", async () => {
      const cb = new CircuitBreaker({
        failureThreshold: 1,
        recoveryTimeMs: 1000,
      });

      await expect(
        cb.call(() => Promise.reject(new Error("fail"))),
      ).rejects.toThrow();
      expect(cb.getState().state).toBe("open");

      jest.advanceTimersByTime(1001);

      // Next call should be attempted (half-open probe)
      await cb.call(() => Promise.resolve("ok"));
      expect(cb.getState().state).toBe("closed");
    });

    it("remains open before recoveryTimeMs elapses", async () => {
      const cb = new CircuitBreaker({
        failureThreshold: 1,
        recoveryTimeMs: 5000,
      });

      await expect(
        cb.call(() => Promise.reject(new Error("fail"))),
      ).rejects.toThrow();

      jest.advanceTimersByTime(4999);

      const err = await cb.call(() => Promise.resolve("x")).catch((e) => e);
      expect(err.circuitOpen).toBe(true);
    });
  });

  describe("half-open → closed", () => {
    it("closes on successful probe after recovery window", async () => {
      const cb = new CircuitBreaker({
        failureThreshold: 1,
        recoveryTimeMs: 500,
      });

      await expect(
        cb.call(() => Promise.reject(new Error("fail"))),
      ).rejects.toThrow();
      jest.advanceTimersByTime(501);

      await cb.call(() => Promise.resolve("ok"));

      const state = cb.getState();
      expect(state.state).toBe("closed");
      expect(state.failures).toBe(0);
    });
  });

  describe("half-open → open", () => {
    it("re-opens when probe fails during half-open", async () => {
      const cb = new CircuitBreaker({
        failureThreshold: 1,
        recoveryTimeMs: 500,
      });

      await expect(
        cb.call(() => Promise.reject(new Error("fail"))),
      ).rejects.toThrow();
      jest.advanceTimersByTime(501);

      await expect(
        cb.call(() => Promise.reject(new Error("probe fail"))),
      ).rejects.toThrow("probe fail");

      expect(cb.getState().state).toBe("open");
    });
  });

  describe("getState() retryAfter", () => {
    it("returns retryAfter in seconds when open", async () => {
      const cb = new CircuitBreaker({
        failureThreshold: 1,
        recoveryTimeMs: 10_000,
      });

      await expect(
        cb.call(() => Promise.reject(new Error("fail"))),
      ).rejects.toThrow();

      const state = cb.getState();
      expect(state.state).toBe("open");
      expect(typeof state.retryAfter).toBe("number");
      expect(state.retryAfter).toBeGreaterThan(0);
      expect(state.retryAfter).toBeLessThanOrEqual(10);
    });

    it("retryAfter decreases as time passes", async () => {
      const cb = new CircuitBreaker({
        failureThreshold: 1,
        recoveryTimeMs: 10_000,
      });

      await expect(
        cb.call(() => Promise.reject(new Error("fail"))),
      ).rejects.toThrow();

      const before = cb.getState().retryAfter!;
      jest.advanceTimersByTime(3000);
      const after = cb.getState().retryAfter!;

      expect(after).toBeLessThan(before);
    });

    it("retryAfter is 0 when recovery window has elapsed", async () => {
      const cb = new CircuitBreaker({
        failureThreshold: 1,
        recoveryTimeMs: 1000,
      });

      await expect(
        cb.call(() => Promise.reject(new Error("fail"))),
      ).rejects.toThrow();

      jest.advanceTimersByTime(1001);

      const state = cb.getState();
      expect(state.retryAfter).toBe(0);
    });

    it("does not include retryAfter when closed", () => {
      const cb = new CircuitBreaker();
      const state = cb.getState();
      expect(state.retryAfter).toBeUndefined();
    });
  });

  describe("success resets failures", () => {
    it("resets failure count after a successful call", async () => {
      const cb = new CircuitBreaker({ failureThreshold: 5 });

      await expect(
        cb.call(() => Promise.reject(new Error("fail"))),
      ).rejects.toThrow();
      await expect(
        cb.call(() => Promise.reject(new Error("fail"))),
      ).rejects.toThrow();

      await cb.call(() => Promise.resolve("ok"));

      expect(cb.getState().failures).toBe(0);
      expect(cb.getState().state).toBe("closed");
    });
  });

  describe("Prometheus rpc_circuit_breaker_state gauge", () => {
    const readGaugeValue = async (network: string): Promise<number | null> => {
      const text = await metrics.getMetrics();
      const match = text.match(
        new RegExp(`^rpc_circuit_breaker_state\\{network="${network}"\\}\\s+(\\d+)$`, "m"),
      );
      return match ? Number(match[1]) : null;
    };

    it("transitions gauge 0 -> 2 -> 1 -> 0 across closed, open, half-open, closed", async () => {
      const network = "testnet";
      const cb = new CircuitBreaker({
        failureThreshold: 1,
        recoveryTimeMs: 1000,
        network,
      });

      // Initial state: closed = 0
      expect(await readGaugeValue(network)).toBe(0);

      // Failure trips breaker to open = 2 (matches StellarRpcCircuitBreakerOpen alert expr == 2)
      await expect(
        cb.call(() => Promise.reject(new Error("rpc down")), network),
      ).rejects.toThrow("rpc down");
      expect(await readGaugeValue(network)).toBe(2);

      // After recovery window, probe transitions to half-open = 1 before resolving to closed = 0
      jest.advanceTimersByTime(1001);
      let stateDuringProbe: number | null = null;
      await cb.call(async () => {
        stateDuringProbe = await readGaugeValue(network);
        return "ok";
      }, network);

      expect(stateDuringProbe).toBe(1);
      expect(await readGaugeValue(network)).toBe(0);
    });
  });
});

describe("RpcCircuitBreakerRegistry", () => {
  const failing = () => Promise.reject(new Error("fail"));

  it("returns one breaker per key", () => {
    const registry = new RpcCircuitBreakerRegistry();

    expect(registry.get("mainnet")).toBe(registry.get("mainnet"));
    expect(registry.get("mainnet")).not.toBe(registry.get("testnet"));
  });

  it("does not let a tripped network open other networks", async () => {
    const registry = new RpcCircuitBreakerRegistry();
    const futurenet = registry.get("futurenet");

    for (let i = 0; i < 5; i++) {
      await expect(futurenet.call(failing)).rejects.toThrow("fail");
    }

    expect(futurenet.getState().state).toBe("open");
    expect(registry.get("mainnet").getState().state).toBe("closed");
    await expect(
      registry.get("mainnet").call(() => Promise.resolve("ok")),
    ).resolves.toBe("ok");
  });

  it("reports the most severe state across scoped breakers", async () => {
    const registry = new RpcCircuitBreakerRegistry();

    for (let i = 0; i < 5; i++) {
      await expect(registry.get("futurenet").call(failing)).rejects.toThrow();
    }
    await expect(registry.get("mainnet").call(failing)).rejects.toThrow();

    expect(registry.getState()).toMatchObject({ state: "open" });
  });

  it("reports a closed state when no breaker has failed", () => {
    const registry = new RpcCircuitBreakerRegistry();

    expect(registry.getState()).toEqual({ state: "closed", failures: 0 });
  });

  it("discards scoped breakers on reset", async () => {
    const registry = new RpcCircuitBreakerRegistry();
    for (let i = 0; i < 5; i++) {
      await expect(registry.get("futurenet").call(failing)).rejects.toThrow();
    }

    registry.reset();

    expect(registry.get("futurenet").getState().state).toBe("closed");
    expect(registry.getState().state).toBe("closed");
  });
});
