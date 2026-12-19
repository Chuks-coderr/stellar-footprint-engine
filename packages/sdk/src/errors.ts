export class StellarFootprintError extends Error {
  public readonly status?: number;
  public readonly code?: string;
  public readonly details?: unknown;
  public readonly requestId?: string;
  public readonly retryAfter?: number;

  constructor(
    message: string,
    options?: {
      status?: number;
      code?: string;
      details?: unknown;
      requestId?: string;
      retryAfter?: number;
      cause?: unknown;
    },
  ) {
    super(
      message,
      options?.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = "StellarFootprintError";
    this.status = options?.status;
    this.code = options?.code;
    this.details = options?.details;
    this.requestId = options?.requestId;
    this.retryAfter = options?.retryAfter;
    Object.setPrototypeOf(this, StellarFootprintError.prototype);
  }
}
