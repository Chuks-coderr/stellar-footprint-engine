import { ErrorCode } from "../../constants";
import {
  enforceXdrLimits,
  MAX_XDR_DEPTH,
  MAX_XDR_NODES,
  validateXdrInput,
  validateXdrStructure,
} from "../validateXdrInput";

const VALID_XDR =
  "AAAAAgAAAACnDQTKOBdaOH0ynf6k7SpkytahlUjNsWgm4WEB8rmE1QAAAGQAAAAAAAAAZwAAAAEAAAAAAAAAAAAAAABp6joKAAAAAAAAAAEAAAAAAAAAGAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAFaGVsbG8AAAAAAAABAAAAAQAAAAAAAAAAAAAAAfK5hNUAAABAIbPVF4x6vSLx/J3T0SDhvTNtytA/BNO+qMJ74p/b3Y8xpBhR7xzy68FuEyffaF9fNXHEC+77WK+oOJpfon1tCg==";

// A TransactionEnvelopeV0 starts with a big-endian int32 value of 0.
// We build a minimal fake v0 XDR: 4 bytes of 0x00 followed by padding.
const V0_XDR = Buffer.alloc(32).toString("base64"); // all zeros → envelopeType = 0

describe("validateXdrInput", () => {
  it("returns valid for a well-formed base64 XDR string", () => {
    expect(validateXdrInput(VALID_XDR)).toEqual({ valid: true });
  });

  it("returns error when xdr is missing (undefined)", () => {
    const result = validateXdrInput(undefined);
    expect(result.valid).toBe(false);
    expect(result.code).toBe(ErrorCode.MISSING_XDR);
    expect(result.error).toMatch(/Missing required field: xdr/);
  });

  it("returns error when xdr is an empty string", () => {
    const result = validateXdrInput("");
    expect(result.valid).toBe(false);
    expect(result.code).toBe(ErrorCode.MISSING_XDR);
    expect(result.error).toMatch(/Missing required field: xdr/);
  });

  it("returns error when xdr is not a string", () => {
    const result = validateXdrInput(42);
    expect(result.valid).toBe(false);
    expect(result.code).toBe(ErrorCode.MISSING_XDR);
    expect(result.error).toMatch(/Missing required field: xdr/);
  });

  it("returns error when xdr contains non-base64 characters", () => {
    const result = validateXdrInput("not-valid-base64!!!");
    expect(result.valid).toBe(false);
    expect(result.code).toBe(ErrorCode.INVALID_XDR);
    expect(result.error).toMatch(/Invalid XDR: must be valid base64/);
  });

  it("returns error when xdr exceeds 100kb", () => {
    // MAX_BASE64_LENGTH = ceil(100*1024 * 4/3) + 4 = 136537
    // Use a string longer than that — all valid base64 chars — to trigger the
    // encoded-length guard before any decoding happens.
    const oversized = "A".repeat(136538);
    const result = validateXdrInput(oversized);
    expect(result.valid).toBe(false);
    expect(result.code).toBe(ErrorCode.PAYLOAD_TOO_LARGE);
    expect(result.error).toMatch(/XDR too large/);
  });

  it("accepts a 90KB decoded XDR and rejects a 101KB decoded XDR without double-decoding", () => {
    const buf90 = Buffer.alloc(90 * 1024);
    buf90.writeInt32BE(2, 0);
    const xdr90 = buf90.toString("base64");

    const fromSpy = jest.spyOn(Buffer, "from");
    const res90 = validateXdrInput(xdr90);
    expect(res90).toEqual({ valid: true });
    expect(fromSpy).toHaveBeenCalledTimes(1);
    fromSpy.mockRestore();

    const buf101 = Buffer.alloc(101 * 1024);
    buf101.writeInt32BE(2, 0);
    const xdr101 = buf101.toString("base64");

    const res101 = validateXdrInput(xdr101);
    expect(res101.valid).toBe(false);
    expect(res101.code).toBe(ErrorCode.PAYLOAD_TOO_LARGE);
  });

  // --- Issue #23: v0 envelope handling ---

  it("rejects a v0 envelope with UNSUPPORTED_ENVELOPE_TYPE code", () => {
    const result = validateXdrInput(V0_XDR);
    expect(result.valid).toBe(false);
    expect(result.code).toBe(ErrorCode.UNSUPPORTED_ENVELOPE_TYPE);
  });

  it("includes an actionable message telling the caller to upgrade to v1", () => {
    const result = validateXdrInput(V0_XDR);
    expect(result.error).toMatch(/TransactionEnvelopeV0/);
    expect(result.error).toMatch(/v1 envelope/i);
  });

  it("does not throw on v0 envelope input — returns a structured error instead", () => {
    expect(() => validateXdrInput(V0_XDR)).not.toThrow();
    const result = validateXdrInput(V0_XDR);
    expect(result.valid).toBe(false);
  });

  it("accepts a v1 envelope (envelopeTypeTx = 2) without rejecting it as v0", () => {
    // Build a minimal buffer whose first 4 bytes encode int32 = 2 (envelopeTypeTx).
    const buf = Buffer.alloc(32);
    buf.writeInt32BE(2, 0);
    const v1Xdr = buf.toString("base64");
    // The function should not reject it for the v0 reason (it may fail other
    // validations, but the error must NOT be UNSUPPORTED_ENVELOPE_TYPE).
    const result = validateXdrInput(v1Xdr);
    expect(result.code).not.toBe(ErrorCode.UNSUPPORTED_ENVELOPE_TYPE);
  });

  // --- Issue #78: recursive depth & node count limits ---

  it("rejects a deeply nested XDR payload exceeding MAX_XDR_DEPTH", () => {
    const deeplyNested = buildNestedXdr(MAX_XDR_DEPTH + 1);
    const result = validateXdrInput(deeplyNested);
    expect(result.valid).toBe(false);
    expect(result.code).toBe(ErrorCode.XDR_DEPTH_EXCEEDED);
    expect(result.error).toMatch(/depth/i);
  });

  it("rejects a bloated recursive XDR payload exceeding MAX_XDR_NODES", () => {
    const bloated = buildBloatedXdr(MAX_XDR_NODES + 1);
    const result = validateXdrInput(bloated);
    expect(result.valid).toBe(false);
    expect(result.code).toBe(ErrorCode.XDR_DEPTH_EXCEEDED);
    expect(result.error).toMatch(/node/i);
  });

  it("does not throw a stack overflow on deeply nested input", () => {
    const deeplyNested = buildNestedXdr(MAX_XDR_DEPTH * 10);
    expect(() => validateXdrInput(deeplyNested)).not.toThrow();
    const result = validateXdrInput(deeplyNested);
    expect(result.valid).toBe(false);
    expect(result.code).toBe(ErrorCode.XDR_DEPTH_EXCEEDED);
  });

  it("still accepts a valid payload within depth and node limits", () => {
    expect(validateXdrInput(VALID_XDR)).toEqual({ valid: true });
  });

  it("handles cyclic objects safely in enforceXdrLimits", () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    expect(() => enforceXdrLimits(cyclic)).not.toThrow();
    expect(validateXdrStructure(cyclic)).toEqual({ valid: true });
  });

  it("rejects deeply nested decoded structures in validateXdrStructure", () => {
    let nested: Record<string, unknown> = { leaf: true };
    for (let i = 0; i <= MAX_XDR_DEPTH; i++) {
      nested = { child: nested };
    }
    const result = validateXdrStructure(nested);
    expect(result.valid).toBe(false);
    expect(result.code).toBe(ErrorCode.XDR_DEPTH_EXCEEDED);
  });
});

// --- Helpers for crafting malicious XDR payloads ---

/**
 * Builds a base64 XDR string representing a deeply nested structure.
 * Each nesting level is encoded as a 4-byte int32 marker so the guard's
 * depth tracking is exercised during recursive decoding.
 */
function buildNestedXdr(depth: number): string {
  const buf = Buffer.alloc(4 + depth * 4);
  buf.writeInt32BE(2, 0); // envelopeTypeTx (v1) so we don't trip the v0 check
  for (let i = 0; i < depth; i++) {
    buf.writeInt32BE(1, 4 + i * 4); // nested marker per level
  }
  return buf.toString("base64");
}

/**
 * Builds a base64 XDR string representing a wide (bloated) structure with
 * the given number of total nodes, staying within the depth limit.
 */
function buildBloatedXdr(nodes: number): string {
  const buf = Buffer.alloc(4 + nodes * 4);
  buf.writeInt32BE(2, 0); // envelopeTypeTx (v1)
  for (let i = 0; i < nodes; i++) {
    buf.writeInt32BE(1, 4 + i * 4);
  }
  return buf.toString("base64");
}
