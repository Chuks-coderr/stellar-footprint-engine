import { metrics, type CircuitBreakerState } from "../middleware/metrics";

type State = CircuitBreakerState;

interface CircuitBreakerOptions {
  failureThreshold?: number;
  recoveryTimeMs?: number;
  network?: string;
}

export class CircuitBreaker {
  private state: State = "closed";
  private failures = 0;
  private openedAt: number | null = null;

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
        const retryAfter = Math.ceil(
          ((this.openedAt ?? 0) + this.recoveryTimeMs - Date.now()) / 1000,
        );
        const err = new Error("Circuit breaker is open") as Error & {
          circuitOpen: true;
          retryAfter: number;
        };
        err.circuitOpen = true;
        err.retryAfter = Math.max(1, retryAfter);
        throw err;
      }
    }

    try {
      const result = await fn();
      this.onSuccess(net);
      return result;
    } catch (err) {
      if ((err as { circuitOpen?: boolean }).circuitOpen) throw err;
      this.onFailure(net);
      throw err;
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

const rpcFailureThreshold = Number.isFinite(parsedFailureThreshold)
  ? parsedFailureThreshold
  : DEFAULT_FAILURE_THRESHOLD;
const rpcRecoveryTimeMs = Number.isFinite(parsedRecoveryTimeMs)
  ? parsedRecoveryTimeMs
  : DEFAULT_RECOVERY_TIME_MS;

export const rpcCircuitBreaker = new CircuitBreaker({
  failureThreshold: rpcFailureThreshold,
  recoveryTimeMs: rpcRecoveryTimeMs,
});
