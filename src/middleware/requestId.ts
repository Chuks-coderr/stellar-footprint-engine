import { Request, Response, NextFunction } from "express";
import { v4 as uuidv4 } from "uuid";

export const REQUEST_ID_HEADER = "X-Request-ID";
const VALID_REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

function extractValidRequestId(
  headerValue: string | string[] | undefined,
): string | undefined {
  if (typeof headerValue === "string") {
    return VALID_REQUEST_ID_PATTERN.test(headerValue)
      ? headerValue
      : undefined;
  }

  if (Array.isArray(headerValue) && headerValue.length === 1) {
    const first = headerValue[0];
    return typeof first === "string" && VALID_REQUEST_ID_PATTERN.test(first)
      ? first
      : undefined;
  }

  return undefined;
}

export function requestIdMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const rawHeader = req.headers[REQUEST_ID_HEADER.toLowerCase()];
  const requestId = extractValidRequestId(rawHeader) ?? uuidv4();

  res.locals.requestId = requestId;
  res.setHeader(REQUEST_ID_HEADER, requestId);

  next();
}
