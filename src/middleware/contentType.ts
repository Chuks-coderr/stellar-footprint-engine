import { Request, Response, NextFunction } from "express";

import { ErrorCode } from "../constants";

const METHODS_WITH_BODY = new Set(["POST", "PUT", "PATCH"]);

export function contentTypeMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (!METHODS_WITH_BODY.has(req.method.toUpperCase())) {
    next();
    return;
  }

  // Allow requests that explicitly declare an empty body.
  const contentLength = req.headers?.["content-length"];
  const transferEncoding = req.headers?.["transfer-encoding"];
  if (contentLength === "0" && !transferEncoding) {
    next();
    return;
  }

  const contentType = req.get("content-type");
  const mediaType = contentType
    ? contentType.split(";")[0].trim().toLowerCase()
    : "";

  if (mediaType !== "application/json") {
    res.status(415).json({
      success: false,
      error: "Content-Type must be application/json",
      code: ErrorCode.CONTENT_TYPE_INVALID,
      received: contentType || "none",
    });
    return;
  }

  next();
}
