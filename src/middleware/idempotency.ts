import { createHash } from "crypto";

import { Request, Response, NextFunction } from "express";

import { getCache, redisClient } from "../services/cache";

const IDEMPOTENCY_TTL_MS = 5 * 60 * 1000;
const LOCK_TTL_MS = 30_000;
const IDEMPOTENCY_KEY_REGEX = /^[A-Za-z0-9_.:-]{1,128}$/;

/**
 * In-process fallback map of active idempotency keys -> request fingerprint
 * when Redis is not the active cache backend.
 */
const inProgress = new Map<string, string>();

function normalizeClientId(ip: string | undefined): string {
  return (ip || "unknown").replace(/[^a-zA-Z0-9.:_-]/g, "_");
}

function hashBody(body: unknown): string {
  const serialized =
    body === undefined ? "" : (JSON.stringify(body) ?? "");
  return createHash("sha256").update(serialized, "utf8").digest("hex");
}

export function idempotencyMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const rawKey = req.headers["idempotency-key"];
  if (req.method !== "POST" || rawKey === undefined || rawKey === "") {
    next();
    return;
  }

  if (typeof rawKey !== "string" || !IDEMPOTENCY_KEY_REGEX.test(rawKey)) {
    res.status(400).json({ error: "Invalid Idempotency-Key header" });
    return;
  }

  const clientId = normalizeClientId(req.ip);
  const reqPath = `${req.baseUrl ?? ""}${req.path ?? ""}`;
  const bodyHash = hashBody(req.body);
  const requestFingerprint = `${req.method}:${reqPath}:${bodyHash}`;

  const cacheKey = `idempotency:${clientId}|${req.method}|${rawKey}`;
  const lockKey = `idempotency:lock:${clientId}|${req.method}|${rawKey}`;

  (async () => {
    const cache = getCache();
    const cached = await cache.get<{
      status?: number;
      body?: unknown;
      fingerprint?: string;
    }>(cacheKey);

    if (cached) {
      if (cached.fingerprint && cached.fingerprint !== requestFingerprint) {
        res.status(422).json({
          error:
            "Idempotency-Key already used with a different request path or payload",
        });
        return;
      }
      res.setHeader("Idempotency-Replayed", "true");
      res.status(cached.status ?? 200).json(cached.body);
      return;
    }

    let usingRedisLock = false;
    if (cache.backend === "redis") {
      try {
        const acquired = await redisClient.set(
          lockKey,
          requestFingerprint,
          "PX",
          LOCK_TTL_MS,
          "NX",
        );
        if (acquired === null) {
          const holderFingerprint = await redisClient.get(lockKey);
          if (holderFingerprint && holderFingerprint !== requestFingerprint) {
            res.status(422).json({
              error:
                "Idempotency-Key already used with a different request path or payload",
            });
            return;
          }
          res.status(409).json({ error: "Request in progress" });
          return;
        }
        usingRedisLock = true;
      } catch {
        usingRedisLock = false;
      }
    }

    if (!usingRedisLock) {
      const activeFingerprint = inProgress.get(cacheKey);
      if (activeFingerprint !== undefined) {
        if (activeFingerprint !== requestFingerprint) {
          res.status(422).json({
            error:
              "Idempotency-Key already used with a different request path or payload",
          });
          return;
        }
        res.status(409).json({ error: "Request in progress" });
        return;
      }
      inProgress.set(cacheKey, requestFingerprint);
    }

    let released = false;
    const releaseLock = () => {
      if (released) return;
      released = true;
      if (usingRedisLock) {
        void redisClient.del(lockKey).catch(() => undefined);
      } else {
        inProgress.delete(cacheKey);
      }
    };

    if (typeof res.on === "function") {
      res.on("finish", releaseLock);
      res.on("close", releaseLock);
    }

    const originalJson = res.json.bind(res);
    res.json = (body: unknown) => {
      const status = res.statusCode;
      if (status >= 200 && status < 300) {
        void cache.set(
          cacheKey,
          { status, body, fingerprint: requestFingerprint },
          IDEMPOTENCY_TTL_MS,
        );
      }
      releaseLock();
      return originalJson(body);
    };

    next();
  })().catch(() => next());
}
