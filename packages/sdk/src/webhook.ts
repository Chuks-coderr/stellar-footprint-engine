import { createHmac, timingSafeEqual } from "node:crypto";

export const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300;

/**
 * Verify a `t=<unix_seconds>,v1=<hex_hmac>` webhook signature header
 * using timing-safe HMAC-SHA256 comparison.
 */
export function verifyWebhookSignature(
  payload: string | Buffer,
  header: string,
  secret: string,
  toleranceSeconds: number = DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
): boolean {
  if (!header || !secret) {
    return false;
  }

  let timestampStr: string | undefined;
  let sigHex: string | undefined;

  for (const part of header.split(",")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key === "t") {
      timestampStr = val;
    } else if (key === "v1") {
      sigHex = val;
    }
  }

  if (!timestampStr || !sigHex) {
    return false;
  }

  const timestamp = Number(timestampStr);
  if (!Number.isFinite(timestamp)) {
    return false;
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    return false;
  }

  const payloadStr =
    typeof payload === "string" ? payload : payload.toString("utf8");
  const expectedHex = createHmac("sha256", secret)
    .update(`${timestamp}.${payloadStr}`)
    .digest("hex");

  const sigBuf = Buffer.from(sigHex, "utf8");
  const expBuf = Buffer.from(expectedHex, "utf8");
  if (sigBuf.length !== expBuf.length) {
    return false;
  }

  return timingSafeEqual(sigBuf, expBuf);
}
