import crypto from "crypto";

import { Request, Response, NextFunction } from "express";

function isPublicCacheable(req: Request): boolean {
  const method = (req.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    return false;
  }

  const headers = req.headers ?? {};
  if (
    headers["authorization"] ||
    headers["x-api-key"] ||
    headers["x-admin-key"]
  ) {
    return false;
  }

  const path = req.path ?? "";
  if (
    path === "/health" ||
    path.startsWith("/health/") ||
    path.startsWith("/api/v1/health")
  ) {
    return false;
  }

  return true;
}

function stripWeakPrefix(etag: string): string {
  return etag.startsWith("W/") ? etag.slice(2) : etag;
}

function matchesIfNoneMatch(
  header: string | string[] | undefined,
  etag: string,
): boolean {
  if (!header) {
    return false;
  }

  const raw = Array.isArray(header) ? header.join(",") : header;
  const trimmed = raw.trim();
  if (!trimmed) {
    return false;
  }

  if (trimmed === "*") {
    return true;
  }

  const normalizedTarget = stripWeakPrefix(etag);
  const candidates = trimmed.split(",");

  for (const candidate of candidates) {
    const token = candidate.trim();
    if (!token) continue;
    if (token === "*" || stripWeakPrefix(token) === normalizedTarget) {
      return true;
    }
  }

  return false;
}

function createJsonCacheMiddleware(maxAgeSeconds: number) {
  return function cacheMiddleware(
    req: Request,
    res: Response,
    next: NextFunction,
  ): void {
    const originalJson = res.json.bind(res);

    res.json = function (body: unknown): Response {
      if (res.statusCode !== 200) {
        return originalJson(body);
      }

      if (!isPublicCacheable(req)) {
        res.setHeader("Cache-Control", "private, no-store");
        return originalJson(body);
      }

      if (body === undefined) {
        return originalJson(body);
      }

      const payload = JSON.stringify(body);
      if (payload === undefined) {
        return originalJson(body);
      }

      const etag = `"${crypto.createHash("sha256").update(payload).digest("hex")}"`;

      res.setHeader("ETag", etag);
      res.setHeader("Cache-Control", `public, max-age=${maxAgeSeconds}`);

      if (matchesIfNoneMatch(req.headers["if-none-match"], etag)) {
        res.removeHeader("Content-Type");
        res.removeHeader("Content-Length");
        res.status(304).end();
        return res;
      }

      if (typeof res.send === "function") {
        if (!res.getHeader?.("Content-Type")) {
          res.setHeader("Content-Type", "application/json; charset=utf-8");
        }
        return res.send(payload);
      }

      return originalJson(body);
    };

    next();
  };
}

/**
 * #341 — HTTP caching headers middleware for successful simulation responses.
 *
 * - Sets ETag (SHA-256 of response body) and Cache-Control: public, max-age=60
 *   on 200 responses for unauthenticated GET/HEAD requests (excluding /health).
 * - Sets Cache-Control: private, no-store on other 200 responses.
 * - Returns 304 Not Modified when If-None-Match matches per RFC 9110.
 */
export const httpCacheMiddleware = createJsonCacheMiddleware(60);

/**
 * #39 — Static cache middleware for slow-changing endpoints such as
 * GET /openapi.json and GET /simulate/supported-networks.
 *
 * - Sets ETag (SHA-256 of response body) and Cache-Control: public, max-age=3600
 *   on 200 responses for unauthenticated GET/HEAD requests.
 * - Returns 304 Not Modified when If-None-Match matches per RFC 9110.
 */
export const staticCacheMiddleware = createJsonCacheMiddleware(3600);
