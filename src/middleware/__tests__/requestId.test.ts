import { Request, Response, NextFunction } from "express";

import { REQUEST_ID_HEADER, requestIdMiddleware } from "../requestId";

const UUID_V4_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function makeReqRes(headerValue?: string | string[]) {
  const headers: Record<string, string | string[] | undefined> = {};
  if (headerValue !== undefined) {
    headers["x-request-id"] = headerValue;
  }

  const req = { headers } as unknown as Request;
  const res = {
    locals: {},
    setHeader: jest.fn(),
  } as unknown as Response;
  const next: NextFunction = jest.fn();

  return { req, res, next };
}

describe("requestIdMiddleware (#324)", () => {
  it("preserves a valid inbound X-Request-ID", () => {
    const { req, res, next } = makeReqRes("req_123.abc-XYZ");

    requestIdMiddleware(req, res, next);

    expect(res.locals.requestId).toBe("req_123.abc-XYZ");
    expect(res.setHeader).toHaveBeenCalledWith(
      REQUEST_ID_HEADER,
      "req_123.abc-XYZ",
    );
    expect(next).toHaveBeenCalled();
  });

  it("replaces oversized (>128 chars) X-Request-ID with a fresh UUIDv4", () => {
    const { req, res, next } = makeReqRes("a".repeat(129));

    requestIdMiddleware(req, res, next);

    expect(res.locals.requestId).toMatch(UUID_V4_REGEX);
    expect(res.setHeader).toHaveBeenCalledWith(
      REQUEST_ID_HEADER,
      res.locals.requestId,
    );
    expect(next).toHaveBeenCalled();
  });

  it("replaces invalid-charset X-Request-ID with a fresh UUIDv4", () => {
    const { req, res, next } = makeReqRes("bad\nid with spaces!");

    requestIdMiddleware(req, res, next);

    expect(res.locals.requestId).toMatch(UUID_V4_REGEX);
    expect(next).toHaveBeenCalled();
  });

  it("replaces duplicate array X-Request-ID headers with a fresh UUIDv4", () => {
    const { req, res, next } = makeReqRes(["req-1", "req-2"]);

    requestIdMiddleware(req, res, next);

    expect(res.locals.requestId).toMatch(UUID_V4_REGEX);
    expect(next).toHaveBeenCalled();
  });
});
