import * as StellarSdk from "@stellar/stellar-sdk";

import { getRpcHeaders, getRpcServer, Network } from "../config/stellar";
import {
  ErrorCode,
  RPC_DIAGNOSTIC_EVENT_TRUNCATION_LIMIT,
  RPC_MAX_PAYLOAD_BYTES,
  RPC_PAYLOAD_WARN_BYTES,
} from "../constants";
import metrics from "../middleware/metrics";
import { injectTraceHeaders } from "../tracing";
import { createAbortError, isAbortError } from "../utils/abortError";
import { logger } from "../utils/logger";
import {
  isTransientError,
  parseRetryAfterMs,
  RETRYABLE_HTTP_STATUSES,
  RPC_MAX_RETRIES,
} from "../utils/retry";

// ---------------------------------------------------------------------------
// Adaptive Request Hedging — configurable delay (ms) before firing a backup
// ---------------------------------------------------------------------------
export const HEDGE_DELAY_MS = parseInt(process.env.HEDGE_DELAY_MS ?? "600", 10);

// ---------------------------------------------------------------------------
// #40 — RPC pool stats tracking
// ---------------------------------------------------------------------------

export type CircuitStatus = "CLOSED" | "OPEN" | "HALF_OPEN";

export interface RpcEndpointStats {
  network: string;
  url: string;
  requests: number;
  errors: number;
  avgLatencyMs: number;
  circuitStatus: CircuitStatus;
  failureRate: number;
}

interface StatsEntry {
  requests: number;
  errors: number;
  totalLatencyMs: number;
  circuitStatus: CircuitStatus;
}

const rpcStats = new Map<string, StatsEntry>();

// ---------------------------------------------------------------------------
// #61 — Dynamic RPC endpoint pool with latency-weighted round-robin
// ---------------------------------------------------------------------------

/** Number of recent latency samples kept per endpoint for the moving average. */
const LATENCY_WINDOW = 10;

/** Latency assumed for an endpoint that has no samples yet (ms). */
const DEFAULT_LATENCY_MS = 100;

/** Multiplier applied to an endpoint's effective latency after a penalty. */
const PENALTY_MULTIPLIER = 4;

/** How long (ms) a penalty remains in effect before decaying. */
const PENALTY_TTL_MS = 30_000;

interface EndpointState {
  network: string;
  url: string;
  /** Rolling window of the most recent request latencies (ms). */
  latencies: number[];
  /** Timestamp until which the endpoint is penalized (0 = not penalized). */
  penalizedUntil: number;
  /** Weighted round-robin accumulator. */
  currentWeight: number;
}

const endpointPool = new Map<string, EndpointState>();

function endpointKey(network: string, url: string): string {
  return `${network}::${url}`;
}

function isDebugEnabled(): boolean {
  const flag = process.env.RPC_DEBUG ?? process.env.DEBUG;
  return flag === "1" || flag === "true";
}

function debugLog(message: string): void {
  if (isDebugEnabled()) {
    // eslint-disable-next-line no-console
    console.log(`[rpc-pool] ${message}`);
  }
}

/**
 * Parse a comma-separated list of RPC URLs into a trimmed, de-duplicated array.
 */
export function parseRpcUrls(
  raw: string | string[] | undefined | null,
): string[] {
  if (!raw) return [];
  const parts = Array.isArray(raw) ? raw : raw.split(",");
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const part of parts) {
    const url = part.trim();
    if (url && !seen.has(url)) {
      seen.add(url);
      urls.push(url);
    }
  }
  return urls;
}

/**
 * Resolve the configured RPC URLs for a network. Supports comma-separated
 * values in the per-network env var (e.g. `TESTNET_RPC_URL`) as well as the
 * generic `STELLAR_RPC_URL` fallback.
 */
export function getRpcUrls(network: Network): string[] {
  const perNetworkEnv: Record<string, string | undefined> = {
    testnet: process.env.TESTNET_RPC_URL,
    mainnet: process.env.MAINNET_RPC_URL,
    futurenet: process.env.FUTURENET_RPC_URL,
  };

  const candidates = [
    ...parseRpcUrls(perNetworkEnv[network]),
    ...parseRpcUrls(process.env.STELLAR_RPC_URL),
  ];

  const seen = new Set<string>();
  const result: string[] = [];
  for (const url of candidates) {
    if (!seen.has(url)) {
      seen.add(url);
      result.push(url);
    }
  }
  return result;
}

function getOrCreateEndpoint(network: string, url: string): EndpointState {
  const key = endpointKey(network, url);
  let state = endpointPool.get(key);
  if (!state) {
    state = {
      network,
      url,
      latencies: [],
      penalizedUntil: 0,
      currentWeight: 0,
    };
    endpointPool.set(key, state);
  }
  return state;
}

/**
 * Compute the effective latency used for weighting. Endpoints without samples
 * use a default; penalized endpoints get a multiplied latency so they receive
 * proportionally less traffic.
 */
function effectiveLatency(state: EndpointState, now: number): number {
  const base =
    state.latencies.length > 0
      ? state.latencies.reduce((a, b) => a + b, 0) / state.latencies.length
      : DEFAULT_LATENCY_MS;
  const penalized = state.penalizedUntil > now;
  return penalized ? base * PENALTY_MULTIPLIER : base;
}

/**
 * Select the next endpoint for a network using latency-weighted round-robin.
 * Returns `undefined` when no endpoints are configured.
 */
export function selectRpcEndpoint(
  network: Network,
  excludeUrl?: string,
): string | undefined {
  const allUrls = getRpcUrls(network);
  const urls = excludeUrl ? allUrls.filter((u) => u !== excludeUrl) : allUrls;
  if (urls.length === 0) return undefined;
  if (urls.length === 1) return urls[0];

  const now = Date.now();
  const states = urls.map((url) => getOrCreateEndpoint(network, url));

  // Penalized endpoints only take traffic when every provider is penalized;
  // a fresh endpoint's default latency must not make a failing one look better.
  const healthy = states.filter((state) => state.penalizedUntil <= now);
  const candidates = healthy.length > 0 ? healthy : states;

  // Weight is inversely proportional to effective latency.
  let totalWeight = 0;
  const weights = candidates.map((state) => {
    const weight = 1 / Math.max(effectiveLatency(state, now), 1);
    totalWeight += weight;
    return weight;
  });

  // Smooth weighted round-robin: add each weight to its accumulator and pick
  // the endpoint with the highest accumulator, then subtract the total.
  let selectedIndex = 0;
  let best = -Infinity;
  for (let i = 0; i < candidates.length; i++) {
    candidates[i].currentWeight += weights[i];
    if (candidates[i].currentWeight > best) {
      best = candidates[i].currentWeight;
      selectedIndex = i;
    }
  }
  candidates[selectedIndex].currentWeight -= totalWeight;

  const selected = candidates[selectedIndex];
  debugLog(
    `network=${network} selected=${sanitizeRpcUrl(selected.url)} ` +
      `avgLatency=${effectiveLatency(selected, now).toFixed(1)}ms ` +
      `penalized=${selected.penalizedUntil > now}`,
  );
  return selected.url;
}

/**
 * Record the outcome of a request against a specific endpoint, updating the
 * rolling latency window and applying penalties for failures/timeouts.
 */
export function recordEndpointResult(
  network: Network,
  url: string,
  latencyMs: number,
  failed: boolean,
  penaltyMs?: number,
): void {
  const state = getOrCreateEndpoint(network, url);
  state.latencies.push(latencyMs);
  if (state.latencies.length > LATENCY_WINDOW) {
    state.latencies.shift();
  }
  if (failed) {
    const duration = penaltyMs ?? PENALTY_TTL_MS;
    state.penalizedUntil = Date.now() + duration;
    debugLog(
      `network=${network} penalized=${sanitizeRpcUrl(url)} for ${duration}ms`,
    );
  }
}

/**
 * Reset the endpoint pool. Intended for tests.
 */
export function resetRpcPool(): void {
  endpointPool.clear();
}

// ---------------------------------------------------------------------------
// #65 — RPC response payload size limiter
// ---------------------------------------------------------------------------

/**
 * Measure the serialised byte length of a value using a TextEncoder so that
 * multi-byte characters are counted correctly.
 */
function byteLength(value: unknown): number {
  const serialized = JSON.stringify(value, (_, v) =>
    typeof v === "bigint" ? v.toString() : v,
  );
  return serialized ? Buffer.byteLength(serialized, "utf8") : 0;
}

/**
 * Guard a simulate-transaction response against oversized payloads.
 *
 * - Rejects with ErrorCode.RPC_PAYLOAD_TOO_LARGE when the serialised response
 *   exceeds RPC_MAX_PAYLOAD_BYTES (default 10 MB).
 * - Truncates diagnostic events and emits a warning when the payload exceeds
 *   RPC_PAYLOAD_WARN_BYTES (default 2 MB) but stays under the hard limit.
 */
export function guardPayloadSize(
  response: StellarSdk.rpc.Api.SimulateTransactionResponse,
): StellarSdk.rpc.Api.SimulateTransactionResponse {
  const size = byteLength(response);

  if (size > RPC_MAX_PAYLOAD_BYTES) {
    const err = Object.assign(
      new Error(
        `RPC response payload too large: ${size} bytes exceeds the ${RPC_MAX_PAYLOAD_BYTES}-byte limit`,
      ),
      { code: ErrorCode.RPC_PAYLOAD_TOO_LARGE },
    );
    throw err;
  }

  if (size > RPC_PAYLOAD_WARN_BYTES) {
    logger.warn(
      { payloadBytes: size, warnThresholdBytes: RPC_PAYLOAD_WARN_BYTES },
      "RPC response payload exceeds warn threshold; truncating diagnostic events",
    );

    const events = (response as unknown as { events?: unknown[] }).events ?? [];
    if (events.length > RPC_DIAGNOSTIC_EVENT_TRUNCATION_LIMIT) {
      return {
        ...response,
        events: events.slice(0, RPC_DIAGNOSTIC_EVENT_TRUNCATION_LIMIT),
      } as StellarSdk.rpc.Api.SimulateTransactionResponse;
    }
  }

  return response;
}

/** Query parameter names whose values must never leave the process. */
const SENSITIVE_PARAM_PATTERN = /key|secret|token|auth|password/i;

/**
 * Redact credentials from a string that cannot be parsed as a URL.
 * Masks basic-auth userinfo and sensitive query parameter values so a
 * malformed URL never leaks an API key or password.
 */
function redactUnparseableUrl(url: string): string {
  return url
    .replace(/(\/\/|\s|^|,)([^\s/?#@,]+)@/g, "$1***:***@")
    .replace(
      /(^|[?&,\s])([^=&#\s,]*?(?:key|secret|token|auth|password)[^=&#\s,]*=)[^&#\s,]*/gi,
      "$1$2***",
    );
}

/** Sanitize a single RPC endpoint URL. */
function sanitizeSingleRpcUrl(url: string): string {
  try {
    const parsed = new URL(url);

    // Mask basic-auth credentials
    if (parsed.username || parsed.password) {
      parsed.username = "***";
      parsed.password = "***";
    }

    // Mask sensitive query params
    for (const [param] of Array.from(parsed.searchParams.entries())) {
      if (SENSITIVE_PARAM_PATTERN.test(param)) {
        parsed.searchParams.set(param, "***");
      }
    }

    // A non-special scheme (e.g. `u1:p1@host`) parses with the userinfo in the
    // path, so redact the serialized form as a final safety net.
    return redactUnparseableUrl(parsed.toString());
  } catch {
    return redactUnparseableUrl(url);
  }
}

/**
 * Sanitize a URL by masking credentials and sensitive query parameters.
 * - Masks basic-auth user:pass in the URL authority.
 * - Replaces query parameter values whose key contains "key", "secret",
 *   "token", "auth", or "password" (case-insensitive) with "***".
 * - Comma-separated endpoint lists are sanitized entry by entry, otherwise a
 *   later URL's credentials would be parsed as part of the first URL's path.
 */
export function sanitizeRpcUrl(url: string): string {
  const urls = parseRpcUrls(url);
  if (urls.length === 0) return redactUnparseableUrl(url);
  return urls.map(sanitizeSingleRpcUrl).join(", ");
}

/**
 * Record a completed RPC call for a given network.
 */
export function recordRpcCall(
  network: string,
  _url: string,
  latencyMs: number,
  failed: boolean,
): void {
  const existing = rpcStats.get(network) ?? {
    requests: 0,
    errors: 0,
    totalLatencyMs: 0,
    circuitStatus: "CLOSED" as CircuitStatus,
  };

  existing.requests += 1;
  if (failed) existing.errors += 1;
  existing.totalLatencyMs += latencyMs;

  rpcStats.set(network, existing);
}

/**
 * Update the circuit breaker status for a given network.
 */
export function setCircuitStatus(network: string, status: CircuitStatus): void {
  const existing = rpcStats.get(network) ?? {
    requests: 0,
    errors: 0,
    totalLatencyMs: 0,
    circuitStatus: "CLOSED" as CircuitStatus,
  };
  existing.circuitStatus = status;
  rpcStats.set(network, existing);
}

/**
 * Return stats for all networks that have a configured RPC URL.
 * Networks with no recorded calls get zeroed-out stats.
 */
export function getRpcStats(): RpcEndpointStats[] {
  const networkEnvMap: Record<string, string | undefined> = {
    testnet: process.env.TESTNET_RPC_URL,
    mainnet: process.env.MAINNET_RPC_URL,
    futurenet: process.env.FUTURENET_RPC_URL,
  };

  return Object.entries(networkEnvMap)
    .filter(([, envUrl]) => parseRpcUrls(envUrl).length > 0)
    .map(([network, envUrl]) => {
      const entry = rpcStats.get(network);
      const requests = entry?.requests ?? 0;
      const errors = entry?.errors ?? 0;
      const totalLatencyMs = entry?.totalLatencyMs ?? 0;
      const circuitStatus = entry?.circuitStatus ?? "CLOSED";

      return {
        network,
        url: parseRpcUrls(envUrl).map(sanitizeRpcUrl).join(", "),
        requests,
        errors,
        avgLatencyMs: requests > 0 ? totalLatencyMs / requests : 0,
        circuitStatus,
        failureRate: requests > 0 ? errors / requests : 0,
      };
    });
}

// ---------------------------------------------------------------------------
// #63 — Automatic provider failover on HTTP 429 and 5xx
// ---------------------------------------------------------------------------

/**
 * Extract the HTTP status code and Retry-After header value from an error
 * thrown by the Stellar SDK or a raw fetch response.
 */
function extractHttpInfo(err: unknown): {
  status: number | undefined;
  retryAfter: string | undefined;
} {
  if (!(err instanceof Error))
    return { status: undefined, retryAfter: undefined };

  const anyErr = err as {
    status?: number;
    response?: {
      status?: number;
      headers?: { get?: (h: string) => string | null };
    };
  };

  const status = anyErr.status ?? anyErr.response?.status;
  const retryAfter =
    anyErr.response?.headers?.get?.("retry-after") ??
    anyErr.response?.headers?.get?.("Retry-After") ??
    undefined;

  return { status, retryAfter: retryAfter ?? undefined };
}

/** Options shared by every Soroban `simulateTransaction` transport. */
export interface SimulateRpcOptions {
  /** Caller abort signal, forwarded to the underlying HTTP request. */
  signal?: AbortSignal;
  /**
   * Requested ledger. Soroban RPC always simulates against the latest ledger,
   * so this only feeds cache keys and warnings — it is never sent on the wire.
   */
  ledgerSequence?: number;
  /** Extra headers merged over `STELLAR_RPC_HEADERS` and the trace context. */
  headers?: Record<string, string>;
}

let rpcRequestId = 0;

interface JsonRpcEnvelope {
  result?: StellarSdk.rpc.Api.RawSimulateTransactionResponse;
  error?: { code: number; message: string };
}

interface CancelTokenLike {
  promise: Promise<void>;
  reason?: string;
  throwIfRequested: () => void;
}

/**
 * The SDK fetch client replaces `config.signal` with its own controller, so a
 * caller's `AbortSignal` only reaches the socket through a cancel token.
 */
function createCancelToken(signal?: AbortSignal): {
  token?: CancelTokenLike;
  dispose: () => void;
} {
  if (!signal) return { dispose: () => undefined };

  let cancel!: () => void;
  const token: CancelTokenLike = {
    promise: new Promise<void>((resolve) => {
      cancel = resolve;
    }),
    reason: undefined,
    throwIfRequested: () => {
      if (signal.aborted) throw createAbortError();
    },
  };

  const onAbort = () => {
    token.reason = "Request aborted";
    cancel();
  };

  if (signal.aborted) {
    onAbort();
  } else {
    signal.addEventListener("abort", onAbort, { once: true });
  }

  return {
    token,
    dispose: () => signal.removeEventListener("abort", onAbort),
  };
}

/**
 * Send `simulateTransaction` through the RPC server's HTTP client.
 *
 * The SDK's `Server.simulateTransaction` signature only accepts resource
 * leeway, so per-request `AbortSignal` and headers can never reach the wire
 * through it. Posting the JSON-RPC envelope directly keeps cancellation and
 * `traceparent`/`STELLAR_RPC_HEADERS` propagation intact.
 */
export async function postSimulateTransaction(
  server: StellarSdk.rpc.Server,
  tx: StellarSdk.Transaction | StellarSdk.FeeBumpTransaction,
  options: SimulateRpcOptions = {},
): Promise<StellarSdk.rpc.Api.SimulateTransactionResponse> {
  if (options.signal?.aborted) {
    throw createAbortError();
  }

  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
    ...getRpcHeaders(),
    ...injectTraceHeaders(),
    ...options.headers,
  };

  if (typeof server.httpClient?.post === "function") {
    const { token, dispose } = createCancelToken(options.signal);
    const requestConfig: {
      headers: Record<string, string>;
      cancelToken?: CancelTokenLike;
    } = { headers };
    if (token) requestConfig.cancelToken = token;

    let response;
    try {
      response = await server.httpClient.post<JsonRpcEnvelope>(
        server.serverURL.toString(),
        {
          jsonrpc: "2.0",
          id: ++rpcRequestId,
          method: "simulateTransaction",
          params: { transaction: tx.toXDR() },
        },
        requestConfig,
      );
    } catch (error) {
      throw options.signal?.aborted ? createAbortError() : error;
    } finally {
      dispose();
    }

    if (response.data?.error) {
      throw Object.assign(new Error(response.data.error.message), {
        code: response.data.error.code,
        rpcError: response.data.error,
      });
    }
    if (!response.data?.result) {
      throw new Error("Malformed Soroban RPC response: missing result");
    }
    return StellarSdk.rpc.parseRawSimulation(response.data.result);
  }

  // Servers without an HTTP client (custom transports, test doubles) can only
  // be driven through the SDK surface, which ignores signal and headers.
  return server.simulateTransaction(tx);
}

async function callSimulate(
  server: StellarSdk.rpc.Server,
  network: Network,
  url: string | undefined,
  tx: StellarSdk.Transaction | StellarSdk.FeeBumpTransaction,
  options: SimulateRpcOptions,
): Promise<StellarSdk.rpc.Api.SimulateTransactionResponse> {
  const startedAt = Date.now();
  try {
    const response = guardPayloadSize(
      await postSimulateTransaction(server, tx, options),
    );
    recordRpcCall(
      network,
      url ?? serverUrl(server),
      Date.now() - startedAt,
      false,
    );
    return response;
  } catch (error) {
    if (!isAbortError(error)) {
      recordRpcCall(
        network,
        url ?? serverUrl(server),
        Date.now() - startedAt,
        true,
      );
    }
    throw error;
  }
}

function serverUrl(server: StellarSdk.rpc.Server): string {
  return server.serverURL?.toString() ?? "";
}

/**
 * Simulate a transaction via RPC with automatic provider failover.
 *
 * On HTTP 429 or 5xx (502/503/504):
 *  1. Immediately back-off the failing host for the Retry-After duration
 *     (or 30 s if the header is absent).
 *  2. Re-route each retry attempt to the next available provider in the pool.
 *
 * Falls back to the default getRpcServer() when no pool URLs are configured.
 */
export async function simulateViaRpc(
  tx: StellarSdk.Transaction | StellarSdk.FeeBumpTransaction,
  network: Network,
  options: SimulateRpcOptions = {},
): Promise<StellarSdk.rpc.Api.SimulateTransactionResponse> {
  // No pool configured — use the default server without failover logic.
  if (getRpcUrls(network).length === 0) {
    return callSimulate(getRpcServer(network), network, undefined, tx, options);
  }

  let lastError: unknown;

  for (let attempt = 0; attempt <= RPC_MAX_RETRIES; attempt++) {
    const selectedUrl = selectRpcEndpoint(network);
    if (!selectedUrl) {
      return callSimulate(
        getRpcServer(network),
        network,
        undefined,
        tx,
        options,
      );
    }

    const server = getRpcServer(selectedUrl);
    const startedAt = Date.now();

    try {
      const response = await callSimulate(
        server,
        network,
        selectedUrl,
        tx,
        options,
      );
      recordEndpointResult(network, selectedUrl, Date.now() - startedAt, false);
      return response;
    } catch (error) {
      lastError = error;
      if (isAbortError(error)) throw error;

      const latency = Date.now() - startedAt;
      const { status, retryAfter } = extractHttpInfo(error);

      const isRateOrServerError =
        typeof status === "number" && RETRYABLE_HTTP_STATUSES.has(status);

      if (isRateOrServerError) {
        // Honour Retry-After when provided; default to 30 s.
        const penaltyMs = parseRetryAfterMs(retryAfter) ?? PENALTY_TTL_MS;
        recordEndpointResult(network, selectedUrl, latency, true, penaltyMs);

        logger.warn(
          {
            network,
            url: sanitizeRpcUrl(selectedUrl),
            status,
            penaltyMs,
            attempt: attempt + 1,
            maxRetries: RPC_MAX_RETRIES,
          },
          `RPC provider returned HTTP ${status}; backing off for ${penaltyMs}ms and failing over`,
        );

        if (attempt < RPC_MAX_RETRIES) {
          // Advance to the next attempt immediately — selectRpcEndpoint will
          // skip the penalized host automatically.
          continue;
        }
      } else {
        // No HTTP status means the provider never answered (DNS/TCP/TLS
        // failure), unless the RPC node itself returned a JSON-RPC error.
        const unreachable =
          status === undefined &&
          error instanceof Error &&
          !("rpcError" in error);
        const transient = unreachable || isTransientError(error);
        recordEndpointResult(network, selectedUrl, latency, transient);

        if (unreachable && attempt < RPC_MAX_RETRIES) {
          logger.warn(
            { network, url: sanitizeRpcUrl(selectedUrl), attempt: attempt + 1 },
            "RPC provider unreachable; failing over to the next endpoint",
          );
          continue;
        }
      }

      throw error;
    }
  }

  throw lastError;
}

// ---------------------------------------------------------------------------
// Adaptive Request Hedging (#hedging)
// ---------------------------------------------------------------------------

export interface HedgeOptions extends SimulateRpcOptions {
  /** Override the primary RPC URL (defaults to selectRpcEndpoint). */
  primaryUrl?: string;
  /** Override the secondary/backup RPC URL (defaults to selectRpcEndpoint). */
  secondaryUrl?: string;
  /** Override the hedge delay in ms (defaults to HEDGE_DELAY_MS env var or 600). */
  hedgeDelayMs?: number;
}

/**
 * Simulate a transaction with adaptive request hedging.
 *
 * Dispatches the request to the primary RPC node immediately.  If no response
 * arrives within `hedgeDelayMs` (default 600 ms) a speculative duplicate
 * ("hedged") request is sent to a secondary node.  Whichever resolves first is
 * returned; the slower one is cancelled via AbortController so it cannot leak
 * memory or cause unhandled rejections.
 *
 * Prometheus counters:
 *   rpc_hedged_requests_total{result="dispatched"} — hedge was fired.
 *   rpc_hedged_requests_total{result="won"}        — hedge resolved first.
 */
export async function hedgedSimulate(
  tx: StellarSdk.Transaction | StellarSdk.FeeBumpTransaction,
  network: Network,
  options: HedgeOptions = {},
): Promise<StellarSdk.rpc.Api.SimulateTransactionResponse> {
  const delayMs = options.hedgeDelayMs ?? HEDGE_DELAY_MS;
  if (options.signal?.aborted) throw createAbortError();

  const primaryUrl = options.primaryUrl ?? selectRpcEndpoint(network);
  const primaryAbort = new AbortController();
  const secondaryAbort = new AbortController();

  const onCallerAbort = () => {
    primaryAbort.abort(createAbortError());
    secondaryAbort.abort(createAbortError());
  };
  options.signal?.addEventListener("abort", onCallerAbort, { once: true });

  let hedgeTimerId: ReturnType<typeof setTimeout> | undefined;

  function runSimulate(
    url: string | undefined,
    signal: AbortSignal,
  ): Promise<StellarSdk.rpc.Api.SimulateTransactionResponse> {
    const startedAt = Date.now();
    const server = url ? getRpcServer(url) : getRpcServer(network);
    return callSimulate(server, network, url, tx, { ...options, signal }).then(
      (res) => {
        if (url) {
          recordEndpointResult(network, url, Date.now() - startedAt, false);
        }
        return res;
      },
      (err) => {
        if (url && !signal.aborted) {
          recordEndpointResult(network, url, Date.now() - startedAt, true);
        }
        throw err;
      },
    );
  }

  const primaryPromise = runSimulate(primaryUrl, primaryAbort.signal);

  const callerAborted = new Promise<never>((_, reject) => {
    options.signal?.addEventListener(
      "abort",
      () => reject(createAbortError()),
      {
        once: true,
      },
    );
  });

  const canHedge =
    options.secondaryUrl !== undefined
      ? options.secondaryUrl !== primaryUrl
      : new Set(getRpcUrls(network)).size >= 2;

  if (!canHedge) {
    try {
      return await Promise.race([primaryPromise, callerAborted]);
    } finally {
      options.signal?.removeEventListener("abort", onCallerAbort);
      primaryAbort.abort();
      secondaryAbort.abort();
    }
  }

  // The backup fires after the hedge delay, or as soon as the primary fails:
  // a provider that rejects immediately should not make the caller wait out
  // the delay before the secondary is tried.
  const hedgedPromise =
    new Promise<StellarSdk.rpc.Api.SimulateTransactionResponse>(
      (resolve, reject) => {
        let dispatched = false;
        const fire = () => {
          if (dispatched) return;
          dispatched = true;
          if (hedgeTimerId !== undefined) clearTimeout(hedgeTimerId);
          metrics.recordHedgedRequest("dispatched");

          const secondaryUrl =
            options.secondaryUrl ?? selectRpcEndpoint(network, primaryUrl);
          runSimulate(secondaryUrl, secondaryAbort.signal).then(
            resolve,
            reject,
          );
        };

        hedgeTimerId = setTimeout(fire, delayMs);
        primaryPromise.catch(() => fire());
      },
    );

  // A failed primary is not a failed simulation: the backup decides instead.
  let settled = false;
  const outcome = new Promise<StellarSdk.rpc.Api.SimulateTransactionResponse>(
    (resolve, reject) => {
      primaryPromise.then(
        (result) => {
          if (settled) return;
          settled = true;
          resolve(result);
        },
        () => undefined,
      );
      hedgedPromise.then(
        (result) => {
          if (settled) return;
          settled = true;
          primaryAbort.abort();
          metrics.recordHedgedRequest("won");
          resolve(result);
        },
        (error) => {
          if (settled) return;
          settled = true;
          reject(error);
        },
      );
    },
  );

  try {
    return await Promise.race([outcome, callerAborted]);
  } finally {
    if (hedgeTimerId !== undefined) clearTimeout(hedgeTimerId);
    options.signal?.removeEventListener("abort", onCallerAbort);
    primaryAbort.abort();
    secondaryAbort.abort();
  }
}

/**
 * Fetch TTL information for ledger entries
 */
export async function fetchTtlInfo(
  network: Network,
  footprintEntries: string[],
): Promise<
  Record<string, { liveUntilLedger: number; expiresInLedgers: number }>
> {
  if (footprintEntries.length === 0) {
    return {};
  }

  const selectedUrl = selectRpcEndpoint(network);
  const server = selectedUrl
    ? getRpcServer(selectedUrl)
    : getRpcServer(network);

  try {
    const keyToOriginalXdr = new Map<string, string>();
    const ledgerKeys = footprintEntries.map((xdr) => {
      const key = StellarSdk.xdr.LedgerKey.fromXDR(xdr, "base64");
      keyToOriginalXdr.set(key.toXDR("base64"), xdr);
      return key;
    });

    const ttlMap: Record<
      string,
      { liveUntilLedger: number; expiresInLedgers: number }
    > = {};
    const BATCH_SIZE = 200;

    for (let offset = 0; offset < ledgerKeys.length; offset += BATCH_SIZE) {
      const batch = ledgerKeys.slice(offset, offset + BATCH_SIZE);
      const startedAt = Date.now();
      const response = await server.getLedgerEntries(...batch);
      if (selectedUrl) {
        recordEndpointResult(
          network,
          selectedUrl,
          Date.now() - startedAt,
          false,
        );
      }
      const currentLedger = response.latestLedger ?? 0;

      if (response.entries) {
        for (const entry of response.entries) {
          if (!entry.liveUntilLedgerSeq || !entry.key) continue;
          const keyXdr = entry.key.toXDR("base64");
          const originalXdr = keyToOriginalXdr.get(keyXdr);
          if (!originalXdr) continue;

          const liveUntilLedger = Number(entry.liveUntilLedgerSeq);
          ttlMap[originalXdr] = {
            liveUntilLedger,
            expiresInLedgers: liveUntilLedger - currentLedger,
          };
        }
      }
    }

    return ttlMap;
  } catch {
    if (selectedUrl) {
      recordEndpointResult(network, selectedUrl, 0, true);
    }
    return {};
  }
}

/**
 * Fetch contract TTL information by contract ID
 */
export async function fetchContractTtl(
  network: Network,
  contractId: string,
): Promise<{
  liveUntilLedger: number;
  remainingLedgers: number;
  estimatedExpirationDate: string | null;
  currentLedger: number;
} | null> {
  const selectedUrl = selectRpcEndpoint(network);
  const server = selectedUrl
    ? new StellarSdk.rpc.Server(selectedUrl)
    : getRpcServer(network);

  try {
    // Create contract instance ledger key
    const contractInstanceKey = new StellarSdk.Contract(
      contractId,
    ).getFootprint();

    const startedAt = Date.now();
    const response = await server.getLedgerEntries(contractInstanceKey);
    if (selectedUrl) {
      recordEndpointResult(network, selectedUrl, Date.now() - startedAt, false);
    }

    const currentLedger = response.latestLedger ?? 0;

    if (response.entries && response.entries.length > 0) {
      const entry = response.entries[0];
      if (entry.liveUntilLedgerSeq) {
        const liveUntilLedger = Number(entry.liveUntilLedgerSeq);
        const remainingLedgers = liveUntilLedger - currentLedger;
        const estimatedExpirationDate = new Date(
          Date.now() + remainingLedgers * 5000, // 5 seconds per ledger
        ).toISOString();

        return {
          liveUntilLedger,
          remainingLedgers,
          estimatedExpirationDate,
          currentLedger,
        };
      }
    }

    return null;
  } catch (error) {
    if (selectedUrl) {
      recordEndpointResult(network, selectedUrl, 0, true);
    }
    // If contract not found, return null
    if (error instanceof Error && error.message.includes("not found")) {
      return null;
    }
    throw error;
  }
}
