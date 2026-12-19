import { Request, Response, NextFunction } from "express";

import { logger } from "../utils/logger";

const isDebug = process.env.LOG_LEVEL === "debug";
const MAX_DEBUG_ARRAY_ITEMS = 5;
const MAX_DEBUG_STRING_LENGTH = 200;
const MAX_DEBUG_XDR_LENGTH = 50;

function sanitizeDebugValue(value: unknown, depth: number = 0): unknown {
  if (typeof value === "string") {
    if (value.length > MAX_DEBUG_STRING_LENGTH) {
      return `${value.slice(0, MAX_DEBUG_STRING_LENGTH)}...`;
    }
    return value;
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (depth >= 3) {
    return "[Truncated]";
  }
  if (Array.isArray(value)) {
    const sample = value
      .slice(0, MAX_DEBUG_ARRAY_ITEMS)
      .map((item) => sanitizeDebugValue(item, depth + 1));
    if (value.length > MAX_DEBUG_ARRAY_ITEMS) {
      return {
        totalCount: value.length,
        sample,
      };
    }
    return sample;
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k === "xdr" && typeof v === "string" && v.length > MAX_DEBUG_XDR_LENGTH) {
      out[k] = `${v.slice(0, MAX_DEBUG_XDR_LENGTH)}...`;
    } else {
      out[k] = sanitizeDebugValue(v, depth + 1);
    }
  }
  return out;
}

export function requestLogger(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const requestId = res.locals["requestId"] as string | undefined;

  /**
   * Stamp the child logger with request-scoped fields that satisfy ECS / Datadog
   * HTTP log format:
   *   - http.request.id  → correlates every log line within one request
   *   - http.request.method / url.path → standard HTTP dimensions
   *   - network.client.ip              → caller IP for security analysis
   */
  const reqLogger = logger.child({
    "http.request.id": requestId,
    "http.request.method": req.method,
    "url.path": req.path,
    "network.client.ip": req.ip,
  });

  res.locals["logger"] = reqLogger;

  if (isDebug && req.body && Object.keys(req.body as object).length > 0) {
    const logged = sanitizeDebugValue(req.body) as Record<string, unknown>;
    reqLogger.debug(logged, `${req.method} ${req.path}`);
  }

  let finished = false;

  res.on("finish", () => {
    finished = true;
    /**
     * ECS HTTP response fields:
     *   - http.response.status_code  → standard numeric status
     *   - event.duration             → response time in nanoseconds (ECS standard unit)
     *
     * res.locals.responseTime is set by the responseTimeMiddleware that runs
     * before requestLogger and stores elapsed milliseconds as a number.
     */
    const responseTimeMs = res.locals["responseTime"] as number | undefined;

    reqLogger.info(
      {
        "http.response.status_code": res.statusCode,
        ...(responseTimeMs !== undefined
          ? { "event.duration": Math.round(responseTimeMs * 1_000_000) }
          : {}),
      },
      `${req.method} ${req.path} ${res.statusCode}`,
    );
  });

  res.on("close", () => {
    if (finished) return;
    const responseTimeMs = res.locals["responseTime"] as number | undefined;

    reqLogger.warn(
      {
        "http.response.status_code": res.statusCode,
        aborted: true,
        ...(responseTimeMs !== undefined
          ? { "event.duration": Math.round(responseTimeMs * 1_000_000) }
          : {}),
      },
      `${req.method} ${req.path} aborted`,
    );
  });

  next();
}
