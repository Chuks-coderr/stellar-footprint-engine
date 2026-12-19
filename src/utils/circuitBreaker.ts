import { metrics, type CircuitBreakerState } from "../middleware/metrics";

type State = CircuitBreakerState;

export interface CircuitBreakerOptions {
  failureThreshold?: number;
  recoveryTimeMs?: number;
  network?: string;
}

export class CircuitBreaker {
  private state: State = "closed";
  private failures = 0;
  private openedAt: number | null = null;
  private halfOpenInFlight = false;

  private readonly failureThreshold: number;
  private readonly recoveryTimeMs: number;
  private readonly network: string;

  constructor(options: CircuitBreakerOptions = {}) {
    this.failureThreshold = options.failureThreshold ?? 5;
    this.recoveryTimeMs = options.recoveryTimeMs ?? 30_000;
    this.network = options.network ?? "default";
    metrics.recordCircuitBreakerState(this.network, this.state);
  }

  getState(): { state: State; failures: number; retryAfter?: number } {
    if (this.state === "open" && this.openedAt !== null) {
      const retryAfter = Math.ceil(
        (this.openedAt + this.recoveryTimeMs - Date.now()) / 1000,
      );
      return {
        state: "open",
        failures: this.failures,
        retryAfter: Math.max(0, retryAfter),
      };
    }
    return { state: this.state, failures: this.failures };
  }

  async call<T>(fn: () => Promise<T>, network?: string): Promise<T> {
    const net = network ?? this.network;

    if (this.state === "open") {
      if (Date.now() - (this.openedAt ?? 0) >= this.recoveryTimeMs) {
        this.setState("half-open", net);
      } else {
        throw this.createCircuitOpenError();
      }
    } else if (this.state === "half-open") {
      if (this.halfOpenInFlight) {
        throw this.createCircuitOpenError();
      }
      this.halfOpenInFlight = true;
      isHalfOpenProbe = true;
    }

    try {
      const result = await fn();
      this.onSuccess(net);
      return result;
    } catch (err) {
      if ((err as { circuitOpen?: boolean }).circuitOpen) throw err;
      this.onFailure(net);
      throw err;
    } finally {
      if (isHalfOpenProbe) {
        this.halfOpenInFlight = false;
      }
    }
  }

  private setState(nextState: State, network: string): void {
    this.state = nextState;
    metrics.recordCircuitBreakerState(network, nextState);
  }

  private onSuccess(network: string): void {
    this.failures = 0;
    this.openedAt = null;
    this.setState("closed", network);
  }

  private onFailure(network: string): void {
    this.failures += 1;
    if (this.state === "half-open" || this.failures >= this.failureThreshold) {
      this.openedAt = Date.now();
      this.setState("open", network);
    }
  }
}

const DEFAULT_FAILURE_THRESHOLD = 5;
const DEFAULT_RECOVERY_TIME_MS = 30_000;

const parsedFailureThreshold = parseInt(
  process.env.CB_FAILURE_THRESHOLD ?? String(DEFAULT_FAILURE_THRESHOLD),
  10,
);
const parsedRecoveryTimeMs = parseInt(
  process.env.CB_RECOVERY_MS ?? String(DEFAULT_RECOVERY_TIME_MS),
  10,
);

const rpcFailureThreshold =
  Number.isFinite(parsedFailureThreshold) && parsedFailureThreshold > 0
    ? parsedFailureThreshold
    : DEFAULT_FAILURE_THRESHOLD;
const rpcRecoveryTimeMs =
  Number.isFinite(parsedRecoveryTimeMs) && parsedRecoveryTimeMs > 0
    ? parsedRecoveryTimeMs
    : DEFAULT_RECOVERY_TIME_MS;

type CircuitState = ReturnType<CircuitBreaker["getState"]>;

const STATE_SEVERITY: Record<CircuitState["state"], number> = {
  closed: 0,
  "half-open": 1,
  open: 2,
};

/**
 * Registry of RPC circuit breakers scoped by network (or endpoint) key.
 * A degraded testnet/futurenet must never open the breaker for mainnet.
 */
export class RpcCircuitBreakerRegistry {
  private readonly breakers = new Map<string, CircuitBreaker>();

  /** Return the breaker for `key`, creating it on first use. */
  get(key: string): CircuitBreaker {
    let breaker = this.breakers.get(key);
    if (!breaker) {
      breaker = new CircuitBreaker({
        failureThreshold: rpcFailureThreshold,
        recoveryTimeMs: rpcRecoveryTimeMs,
      });
      this.breakers.set(key, breaker);
    }
    return breaker;
  }

  /** Most severe state across all scoped breakers, for readiness reporting. */
  getState(): CircuitState {
    let worst: CircuitState = { state: "closed", failures: 0 };
    for (const breaker of this.breakers.values()) {
      const state = breaker.getState();
      if (STATE_SEVERITY[state.state] > STATE_SEVERITY[worst.state]) {
        worst = state;
      }
    }
    return worst;
  }

  /** Discard all scoped breakers (used between test runs). */
  reset(): void {
    this.breakers.clear();
  }
}

export const rpcCircuitBreaker = new RpcCircuitBreakerRegistry();
