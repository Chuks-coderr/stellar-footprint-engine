import { Request, Response, NextFunction } from "express";

export function responseTimeMiddleware(
  _req: Request,
  res: Response,
  next: NextFunction,
): void {
  const startTime = process.hrtime.bigint();
  let recorded = false;

  const originalWriteHead = res.writeHead;
  res.writeHead = function (
    this: Response,
    statusCode: number,
    ...args: unknown[]
  ): Response {
    if (!recorded) {
      recorded = true;
      const elapsedNs = process.hrtime.bigint() - startTime;
      const durationMs = Number(elapsedNs) / 1_000_000;
      res.locals["responseTime"] = durationMs;
      if (!res.headersSent) {
        res.setHeader("X-Response-Time", `${durationMs.toFixed(2)}ms`);
      }
    }
    return (originalWriteHead as (...a: unknown[]) => Response).apply(this, [
      statusCode,
      ...args,
    ]);
  } as Response["writeHead"];

  next();
}
