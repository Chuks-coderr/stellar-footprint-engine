import { Request, Response, NextFunction } from "express";

import { getCounterStore } from "./counterStore";
import { ErrorCode } from "../constants";

function parsePositiveInt(
  value: string | undefined,
  fallback: number,
): number {
  if (!value) return fallback;
  const parsed = parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const DELAY_THRESHOLD = parsePositiveInt(
  process.env.BRUTE_FORCE_DELAY_THRESHOLD,
  10,
);
const BLOCK_THRESHOLD = parsePositiveInt(
  process.env.BRUTE_FORCE_BLOCK_THRESHOLD,
  20,
);
const WINDOW_MS = parsePositiveInt(process.env.BRUTE_FORCE_WINDOW_MS, 60000);
const DELAY_MS = parsePositiveInt(process.env.BRUTE_FORCE_DELAY_MS, 5000);
const BLOCK_MS = parsePositiveInt(process.env.BRUTE_FORCE_BLOCK_MS, 300000);

const TTL_MS = Math.max(WINDOW_MS, BLOCK_MS) + 5000;

export async function recordFailure(ip: string): Promise<void> {
  const store = getCounterStore();
  const now = Date.now();
  const record = await store.get(ip);

  if (!record || now - record.windowStart > WINDOW_MS) {
    await store.set(ip, { count: 1, windowStart: now }, TTL_MS);
    return;
  }

  record.count += 1;

  if (record.count >= BLOCK_THRESHOLD) {
    record.blockedUntil = now + BLOCK_MS;
  }

  await store.set(ip, record, TTL_MS);
}

export async function bruteForceMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const store = getCounterStore();
    const ip = req.ip || req.socket?.remoteAddress || "unknown";
    const now = Date.now();
    const record = await store.get(ip);

    if (!record || now - record.windowStart > WINDOW_MS) {
      return next();
    }

    if (record.blockedUntil && now < record.blockedUntil) {
      const retryAfter = Math.max(
        1,
        Math.ceil((record.blockedUntil - now) / 1000),
      );
      if (typeof res.setHeader === "function") {
        res.setHeader("Retry-After", String(retryAfter));
      }
      res.status(429).json({
        success: false,
        error: "Too many failed requests. Try again later.",
        code: ErrorCode.RATE_LIMIT_EXCEEDED,
        retryAfter,
      });
      return;
    }

    if (record.count >= DELAY_THRESHOLD) {
      let aborted = false;
      await new Promise<void>((resolve) => {
        const onClose = () => {
          aborted = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          if (typeof res.off === "function") {
            res.off("close", onClose);
          } else if (typeof res.removeListener === "function") {
            res.removeListener("close", onClose);
          }
          resolve();
        }, DELAY_MS);
        if (typeof res.on === "function") {
          res.on("close", onClose);
        }
      });
      if (aborted || res.writableEnded || res.destroyed) {
        return;
      }
    }

    next();
  } catch (err) {
    next(err);
  }
}
