/**
 * Build an `AbortError`-shaped error. `fetch` and `AbortSignal` consumers key
 * off `name`, so the plain `Error` subclass is not enough.
 */
export function createAbortError(message = "The operation was aborted"): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}
