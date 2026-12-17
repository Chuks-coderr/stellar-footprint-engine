import { createAbortError } from "./abortError";
import metrics from "../middleware/metrics";

interface PendingCall<T> {
  promise: Promise<T>;
  /** Aborted only when every coalesced waiter has gone away. */
  controller: AbortController;
  waiters: number;
  timer?: ReturnType<typeof setTimeout>;
}

/** Safety timeout applied to a shared call; `0` disables it. */
const DEFAULT_TIMEOUT_MS = 30_000;

function singleflightTimeoutMs(): number {
  const raw = process.env.SINGLEFLIGHT_TIMEOUT_MS;
  if (raw === undefined || raw === "") return DEFAULT_TIMEOUT_MS;
  const parsed = parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_TIMEOUT_MS;
}

/**
 * Callers share a result object, so hand each of them its own shallow copy to
 * keep per-caller annotations from leaking into the other callers' results.
 */
function snapshot<T>(value: T): T {
  if (Array.isArray(value)) return [...value] as T;
  if (value !== null && typeof value === "object") {
    return { ...(value as Record<string, unknown>) } as T;
  }
  return value;
}

/**
 * Singleflight promise coalescing (#48, #242).
 *
 * Ensures that concurrent callers with the same key share a single in-flight
 * call. Each caller keeps its own abort lifecycle: aborting a caller's signal
 * rejects only that caller, and the shared call is aborted only once every
 * coalesced caller has aborted (or the safety timeout expires).
 */
export class Singleflight {
  private readonly pending = new Map<string, PendingCall<unknown>>();

  async do<T>(
    key: string,
    fn: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) throw createAbortError();

    const existing = this.pending.get(key) as PendingCall<T> | undefined;
    const active = existing ?? this.start(key, fn);
    if (existing) {
      metrics.recordSingleflightCoalesced();
    }
    active.waiters += 1;
    metrics.recordSingleflightPending(this.pending.size);

    return new Promise<T>((resolve, reject) => {
      let settled = false;

      const onAbort = () => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        active.waiters -= 1;
        if (active.waiters <= 0) {
          if (this.pending.get(key) === (active as PendingCall<unknown>)) {
            this.pending.delete(key);
          }
          if (!active.controller.signal.aborted) {
            active.controller.abort(
              createAbortError("All coalesced callers aborted"),
            );
          }
          metrics.recordSingleflightPending(this.pending.size);
        }
        reject(createAbortError());
      };

      const settle = (callback: () => void) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        active.waiters -= 1;
        callback();
      };

      signal?.addEventListener("abort", onAbort, { once: true });
      active.promise.then(
        (value) => settle(() => resolve(snapshot(value))),
        (error) => settle(() => reject(error)),
      );
    });
  }

  private start<T>(
    key: string,
    fn: (signal: AbortSignal) => Promise<T>,
  ): PendingCall<T> {
    const controller = new AbortController();
    const entry: PendingCall<T> = {
      controller,
      waiters: 0,
      promise: undefined as unknown as Promise<T>,
    };

    const timeoutMs = singleflightTimeoutMs();
    if (timeoutMs > 0) {
      entry.timer = setTimeout(() => {
        controller.abort(
          createAbortError(
            `Singleflight call for "${key}" timed out after ${timeoutMs}ms`,
          ),
        );
      }, timeoutMs);
      entry.timer.unref?.();
    }

    this.pending.set(key, entry as PendingCall<unknown>);

    entry.promise = (async () => {
      try {
        return await fn(controller.signal);
      } finally {
        if (entry.timer) clearTimeout(entry.timer);
        if (this.pending.get(key) === (entry as PendingCall<unknown>)) {
          this.pending.delete(key);
        }
        metrics.recordSingleflightPending(this.pending.size);
      }
    })();

    // Every waiter may abort before the shared call settles; keep that
    // rejection from surfacing as an unhandled promise rejection.
    void entry.promise.catch(() => undefined);

    metrics.recordSingleflightPending(this.pending.size);
    return entry;
  }

  getPendingCount(): number {
    return this.pending.size;
  }

  hasPending(key: string): boolean {
    return this.pending.has(key);
  }
}

export const singleflight = new Singleflight();
