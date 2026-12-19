import { Request, Response, NextFunction } from "express";

import { ErrorCode } from "../constants";

const DEFAULT_TIMEOUT_MS = 30000;
const parsedTimeout = Number(process.env.SIMULATE_TIMEOUT_MS);
export const TIMEOUT_MS =
  Number.isFinite(parsedTimeout) && parsedTimeout > 0
    ? parsedTimeout
    : DEFAULT_TIMEOUT_MS;

// SSE (streaming) routes must not be subject to the global request timeout
// because they legitimately run longer than SIMULATE_TIMEOUT_MS. Any route
// whose response type is text/event-stream is exempt.
const SSE_PATH_RE = /\/simulate\/batch\/stream/;

export function timeoutMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  // Exempt SSE batch-stream endpoint from the global 30 s abort
  if (SSE_PATH_RE.test(req.path)) {
    return next();
  }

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
