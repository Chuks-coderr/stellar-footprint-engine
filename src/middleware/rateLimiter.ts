import type { NextFunction, Request, Response } from "express";

import metrics from "./metrics";
import { ErrorCode } from "../constants";
import { logger } from "../utils/logger";

/**
 * Token Bucket rate limiter.
 *
 * Each client (keyed by IP by default) owns a bucket with a maximum capacity
 * (burst allowance) and a steady refill rate. Tokens are refilled
 * continuously based on elapsed time, so bursts up to `capacity` are allowed
 * while the long-term rate is bounded by `refillRatePerSec`.
 *
 * State is kept in Redis and updated atomically via a Lua script. If Redis is
 * unavailable, the limiter transparently falls back to an in-memory bucket.
 */

export interface TokenBucketStore {
  consume(
    key: string,
    config: TokenBucketConfig,
    nowMs: number,
    cost?: number,
  ): Promise<TokenBucketResult> | TokenBucketResult;
}

export interface InMemoryTokenBucketStoreOptions {
  maxEntries?: number;
}

const DEFAULT_MAX_BUCKET_ENTRIES = 10_000;

export class InMemoryTokenBucketStore implements TokenBucketStore {
  private readonly buckets = new Map<string, MemoryBucket>();
  private readonly maxEntries: number;

  constructor(options: InMemoryTokenBucketStoreOptions = {}) {
    this.maxEntries =
      typeof options.maxEntries === "number" &&
      Number.isFinite(options.maxEntries) &&
      options.maxEntries > 0
        ? Math.floor(options.maxEntries)
        : envInt("RATE_LIMIT_MAX_ENTRIES", DEFAULT_MAX_BUCKET_ENTRIES);
  }

  get size(): number {
    return this.buckets.size;
  }

  clear(): void {
    this.buckets.clear();
  }

  sweepExpired(nowMs: number = Date.now()): number {
    let removed = 0;
    for (const [key, bucket] of this.buckets.entries()) {
      if (nowMs >= bucket.expiresAt) {
        this.buckets.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  consume(
    key: string,
    config: TokenBucketConfig,
    nowMs: number,
    cost = 1,
  ): TokenBucketResult {
    const { capacity, refillRatePerSec } = config;
    const ttlMs = ttlMsFor(config);
    let bucket = this.buckets.get(key);

    if (bucket && nowMs >= bucket.expiresAt) {
      this.buckets.delete(key);
      bucket = undefined;
    }

    if (!bucket) {
      if (this.buckets.size >= this.maxEntries) {
        this.sweepExpired(nowMs);
        while (this.buckets.size >= this.maxEntries) {
          const oldestKey = this.buckets.keys().next().value;
          if (oldestKey === undefined) break;
          this.buckets.delete(oldestKey);
        }
      }
      bucket = { tokens: capacity, lastMs: nowMs, expiresAt: nowMs + ttlMs };
    } else {
      const elapsedSec = Math.max(0, (nowMs - bucket.lastMs) / 1000);
      bucket.tokens = Math.min(
        capacity,
        bucket.tokens + elapsedSec * refillRatePerSec,
      );
      bucket.lastMs = nowMs;
      bucket.expiresAt = nowMs + ttlMs;
      // Refresh LRU order.
      this.buckets.delete(key);
    }

    let allowed = false;
    if (bucket.tokens >= cost) {
      bucket.tokens -= cost;
      allowed = true;
    }

    return buildResult(allowed, bucket.tokens, config, nowMs, cost);
  }
}

export interface TokenBucketConfig {
  /** Maximum number of tokens (max burst). */
  capacity: number;
  /** Tokens added per second. */
  refillRatePerSec: number;
  /** Optional key prefix to namespace buckets per tier. */
  keyPrefix?: string;
  /** Optional custom store (e.g. InMemoryTokenBucketStore for tests). */
  store?: TokenBucketStore;
}

export type TokenBucketOptions = TokenBucketConfig;

export interface TokenBucketResult {
  allowed: boolean;
  /** Remaining tokens after this request (floored). */
  remaining: number;
  /** Bucket capacity. */
  limit: number;
  /** Epoch seconds when the bucket will be full again. */
  resetAt: number;
  /** Seconds until at least one token is available (0 when allowed). */
  retryAfter: number;
}

interface RedisLike {
  eval(
    script: string,
    numKeys: number,
    ...args: (string | number)[]
  ): Promise<unknown>;
}

// ---------------------------------------------------------------------------
// Redis client resolution
// ---------------------------------------------------------------------------

let cachedRedis: RedisLike | null | undefined;
let fallbackWarned = false;

function resolveRedis(): RedisLike | null {
  if (cachedRedis !== undefined) {
    return cachedRedis;
  }
  try {
    const candidate = getRedisClient();
    cachedRedis =
      candidate && typeof candidate.eval === "function"
        ? (candidate as unknown as RedisLike)
        : null;
  } catch {
    cachedRedis = null;
  }
  return cachedRedis ?? null;
}

function warnFallbackOnce(reason: string): void {
  if (fallbackWarned) {
    return;
  }
  fallbackWarned = true;
  logger.warn(
    `Rate limiter falling back to in-memory token buckets (${reason}). ` +
      "Distributed rate limiting across replicas is disabled.",
  );
}

/** Test hook: override the resolved Redis client (pass null to force fallback). */
export function __setRedisClientForTests(client: RedisLike | null): void {
  cachedRedis = client;
  fallbackWarned = false;
}

// ---------------------------------------------------------------------------
// Lua script: atomic refill + consume
// ---------------------------------------------------------------------------

const TOKEN_BUCKET_LUA = `
local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local refillRate = tonumber(ARGV[2])
local cost = tonumber(ARGV[3])
local ttlMs = tonumber(ARGV[4])

local time = redis.call('TIME')
local nowMs = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)

local data = redis.call('HMGET', key, 'tokens', 'timestamp')
local tokens = tonumber(data[1])
local lastMs = tonumber(data[2])
local keyExists = (tokens ~= nil and lastMs ~= nil)

if not keyExists then
  tokens = capacity
  lastMs = nowMs
end

local elapsedMs = nowMs - lastMs
if elapsedMs < 0 then
  elapsedMs = 0
end

tokens = tokens + (elapsedMs / 1000.0) * refillRate
if tokens > capacity then
  tokens = capacity
end

local allowed = 0
if tokens >= cost then
  tokens = tokens - cost
  allowed = 1
end

if allowed == 1 or not keyExists then
  redis.call('HSET', key, 'tokens', tokens, 'timestamp', nowMs)
  redis.call('PEXPIRE', key, ttlMs)
end

return { allowed, tostring(tokens), nowMs }
`;

// ---------------------------------------------------------------------------
// In-memory fallback
// ---------------------------------------------------------------------------

interface MemoryBucket {
  tokens: number;
  lastMs: number;
  expiresAt: number;
}

const memoryBuckets = new InMemoryTokenBucketStore();

/** Test hook: clear in-memory buckets. */
export function __resetMemoryBucketsForTests(): void {
  memoryBuckets.clear();
}

function consumeMemory(
  key: string,
  config: TokenBucketConfig,
  nowMs: number,
  cost: number,
): TokenBucketResult {
  const { capacity, refillRatePerSec } = config;
  let bucket = memoryBuckets.get(key);
  if (!bucket) {
    bucket = { tokens: capacity, lastMs: nowMs };
    memoryBuckets.set(key, bucket);
  }

  const elapsedMs = Math.max(0, nowMs - bucket.lastMs);
  bucket.tokens = Math.min(
    capacity,
    bucket.tokens + (elapsedMs / 1000) * refillRatePerSec,
  );
  bucket.lastMs = nowMs;

  let allowed = false;
  if (bucket.tokens >= cost) {
    bucket.tokens -= cost;
    allowed = true;
  }

  return buildResult(allowed, bucket.tokens, config, nowMs, cost);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function buildResult(
  allowed: boolean,
  tokens: number,
  config: TokenBucketConfig,
  nowMs: number,
  cost = 1,
): TokenBucketResult {
  const { capacity, refillRatePerSec } = config;
  const remaining = Math.max(0, Math.floor(tokens));

  // Time until the bucket is full again.
  const missing = Math.max(0, capacity - tokens);
  const secondsToFull =
    refillRatePerSec > 0
      ? missing / refillRatePerSec
      : Number.POSITIVE_INFINITY;
  const resetAt = Number.isFinite(secondsToFull)
    ? Math.ceil(nowMs / 1000 + secondsToFull)
    : Math.ceil(nowMs / 1000);

  let retryAfter = 0;
  if (!allowed) {
    const missingForCost = Math.max(0, cost - tokens);
    retryAfter =
      refillRatePerSec > 0
        ? Math.max(1, Math.ceil(missingForCost / refillRatePerSec))
        : 1;
  }

  return { allowed, remaining, limit: capacity, resetAt, retryAfter };
}

function bucketKey(config: TokenBucketConfig, req: Request): string {
  const prefix = config.keyPrefix ?? "ratelimit:tb";
  const ip =
    (req.ip && req.ip.length > 0 && req.ip) ||
    req.socket?.remoteAddress ||
    "unknown";
  return `${prefix}:${ip}`;
}

function ttlMsFor(config: TokenBucketConfig): number {
  // Keep state long enough for a full refill from empty.
  const refillMs =
    config.refillRatePerSec > 0
      ? (config.capacity / config.refillRatePerSec) * 1000
      : 60_000;
  return Math.max(60_000, Math.ceil(refillMs) + 60_000);
}

/**
 * Consume a token from the bucket identified by `key`.
 * Uses Redis when available, otherwise the in-memory fallback.
 */
export async function consumeToken(
  key: string,
  config: TokenBucketConfig,
  cost = 1,
  nowMs: number = Date.now(),
): Promise<TokenBucketResult> {
  const redis = resolveRedis();
  if (redis) {
    try {
      const raw = await redis.eval(
        TOKEN_BUCKET_LUA,
        1,
        key,
        config.capacity,
        config.refillRatePerSec,
        cost,
        ttlMsFor(config),
      );
      if (Array.isArray(raw) && raw.length >= 2) {
        const allowed = Number(raw[0]) === 1;
        const tokens = Number(raw[1]);
        const authoritativeNowMs =
          raw.length >= 3 && Number.isFinite(Number(raw[2]))
            ? Number(raw[2])
            : nowMs;
        return buildResult(allowed, tokens, config, authoritativeNowMs, cost);
      }
    } catch (err) {
      logger.warn(
        { err, key },
        "Rate limiter Redis error — falling back to in-memory",
      );
      metrics.recordRateLimiterFallback?.();
    }
  } else {
    warnFallbackOnce("no Redis client configured");
    rateLimiterFallbackTotal.inc({ reason: "no_redis_client" });
  }
  return consumeMemory(key, config, nowMs, cost);
}

function setHeaders(res: Response, result: TokenBucketResult): void {
  res.setHeader("X-RateLimit-Limit", String(result.limit));
  res.setHeader("X-RateLimit-Remaining", String(result.remaining));
  res.setHeader("X-RateLimit-Reset", String(result.resetAt));
}

function sendRateLimited(res: Response, result: TokenBucketResult): void {
  const retryAfter = result.retryAfter > 0 ? result.retryAfter : 1;
  res.setHeader("Retry-After", String(retryAfter));
  res.status(429).json({
    success: false,
    error: "Too Many Requests",
    code: ErrorCode.RATE_LIMIT_EXCEEDED,
    message: `Rate limit exceeded. Try again in ${retryAfter} seconds.`,
    retryAfter,
  });
}

/**
 * Create an Express middleware enforcing a token bucket for the given tier.
 */
export function createTokenBucketLimiter(config: TokenBucketConfig) {
  return async function tokenBucketLimiter(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const key = bucketKey(config, req);
    let result: TokenBucketResult;
    try {
      if (config.store) {
        try {
          result = await config.store.consume(key, config, Date.now());
        } catch (err) {
          logger.warn(
            { err, key },
            "Rate limiter store error — falling back to in-memory",
          );
          metrics.recordRateLimiterFallback?.();
          result = consumeMemory(key, config, Date.now(), 1);
        }
      } else {
        result = await consumeToken(key, config);
      }
    } catch (err) {
      // Never block traffic due to limiter failures.
      logger.warn(
        { err, key },
        "Rate limiter unexpected error — allowing request",
      );
      metrics.recordRateLimiterFallback?.();
      next();
      return;
    }

    setHeaders(res, result);

    if (!result.allowed) {
      sendRateLimited(res, result);
      return;
    }

    next();
  };
}

// ---------------------------------------------------------------------------
// Tier configuration
// ---------------------------------------------------------------------------

function envInt(name: string, fallback: number): number {
  const parsed = parseInt(process.env[name] || "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function envFloat(name: string, fallback: number): number {
  const parsed = parseFloat(process.env[name] || "");
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const DEFAULT_CAPACITY = envInt("RATE_LIMIT_CAPACITY", 60);
const DEFAULT_REFILL_RATE = envFloat("RATE_LIMIT_REFILL_RATE_PER_SEC", 1);

export const simulateRateLimiter = createTokenBucketLimiter({
  capacity: envInt("RATE_LIMIT_SIMULATE_CAPACITY", DEFAULT_CAPACITY),
  refillRatePerSec: envFloat(
    "RATE_LIMIT_SIMULATE_REFILL_RATE_PER_SEC",
    DEFAULT_REFILL_RATE,
  ),
  keyPrefix: "ratelimit:tb:simulate",
});

export const decodeRateLimiter = createTokenBucketLimiter({
  capacity: envInt("RATE_LIMIT_DECODE_CAPACITY", DEFAULT_CAPACITY),
  refillRatePerSec: envFloat(
    "RATE_LIMIT_DECODE_REFILL_RATE_PER_SEC",
    DEFAULT_REFILL_RATE,
  ),
  keyPrefix: "ratelimit:tb:decode",
});

export const feeRateLimiter = createTokenBucketLimiter({
  capacity: envInt("RATE_LIMIT_FEE_CAPACITY", DEFAULT_CAPACITY),
  refillRatePerSec: envFloat(
    "RATE_LIMIT_FEE_REFILL_RATE_PER_SEC",
    DEFAULT_REFILL_RATE,
  ),
  keyPrefix: "ratelimit:tb:fee",
});

// Issue #292 — rate limiter for the webhook job retry route (10 retries per minute per IP)
const RETRY_RATE_LIMIT_MAX = 10;

export const retryRateLimiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  max: RETRY_RATE_LIMIT_MAX,
  standardHeaders: true,
  legacyHeaders: true,
  handler: (_req, res) => {
    const retryAfter = Math.ceil(RATE_LIMIT_WINDOW_MS / 1000);
    res.setHeader("Retry-After", retryAfter);
    res.status(429).json({
      success: false,
      error: "Too Many Requests",
      code: ErrorCode.RATE_LIMIT_EXCEEDED,
      message: `Rate limit exceeded. Try again in ${retryAfter} seconds.`,
      retryAfter,
    });
  },
});

/**
 * requireScope — middleware that checks for a required API scope header.
 * Expects `X-Api-Scope` to contain the given scope value.
 * Sends 403 Forbidden if the header is absent or does not match.
 */
export function requireScope(scope: string) {
  return (_req: Request, res: Response, next: NextFunction): void => {
    const header = _req.headers["x-api-scope"];
    if (!header || header !== scope) {
      res.status(403).json({
        success: false,
        error: "Forbidden",
        message: `Required API scope '${scope}' is missing or invalid.`,
      });
      return;
    }
    next();
  };
}
