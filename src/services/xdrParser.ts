import * as StellarSdk from "@stellar/stellar-sdk";

import { HTTP_STATUS } from "../constants";
import { AppError } from "../utils/AppError";
import { validateXdrStructure } from "../utils/validateXdrInput";

/**
 * Parse XDR string into a Transaction object.
 * Wraps any SDK/XDR decoding failure in a typed 400 AppError so malformed
 * payloads never leak internal stack traces or crash the process.
 */
export function parseXdr(
  xdr: string,
  networkPassphrase: string,
): StellarSdk.Transaction | StellarSdk.FeeBumpTransaction {
  if (!xdr || typeof xdr !== "string") {
    throw new AppError("Invalid transaction XDR", HTTP_STATUS.BAD_REQUEST);
  }
  try {
    const parsed = StellarSdk.TransactionBuilder.fromXDR(
      xdr,
      networkPassphrase,
    );
    const structureCheck = validateXdrStructure(parsed);
    if (!structureCheck.valid) {
      throw new AppError(
        structureCheck.error ?? "XDR structure exceeds limits",
        HTTP_STATUS.BAD_REQUEST,
        structureCheck.code,
      );
    }
    return parsed;
  } catch (err) {
    if (err instanceof AppError) {
      throw err;
    }
    throw new AppError("Invalid transaction XDR", HTTP_STATUS.BAD_REQUEST);
  }
}

/** Preserve unsupported XDR in the caller rather than guessing a future union arm. */
export function parseLedgerKey(
  raw: string,
): StellarSdk.xdr.LedgerKey | undefined {
  if (!raw || typeof raw !== "string") {
    return undefined;
  }
  try {
    const key = StellarSdk.xdr.LedgerKey.fromXDR(raw, "base64");
    const structureCheck = validateXdrStructure(key);
    if (!structureCheck.valid) {
      return undefined;
    }
    return key;
  } catch {
    return undefined;
  }
}
