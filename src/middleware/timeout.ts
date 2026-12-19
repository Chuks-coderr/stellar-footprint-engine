import { Request, Response, NextFunction } from "express";

import { ErrorCode } from "../constants";

const DEFAULT_TIMEOUT_MS = 30000;
const parsedTimeout = Number(process.env.SIMULATE_TIMEOUT_MS);
export const TIMEOUT_MS =
  Number.isFinite(parsedTimeout) && parsedTimeout > 0
    ? parsedTimeout
    : DEFAULT_TIMEOUT_MS;

export function timeoutMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const controller = new AbortController();
  res.locals.abortSignal = controller.signal;

  const timer = setTimeout(() => {
    controller.abort();
    if (!res.headersSent) {
      res.set("Retry-After", String(Math.ceil(TIMEOUT_MS / 1000)));
      res.status(504).json({
        success: false,
        error: "Request timed out",
        code: ErrorCode.REQUEST_TIMEOUT,
      });
    }
  }, TIMEOUT_MS);

  res.on("finish", () => clearTimeout(timer));
  res.on("close", () => {
    clearTimeout(timer);
    if (!res.writableEnded) {
      controller.abort();
    }
  });
  next();
}
