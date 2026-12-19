/**
 * Custom application error with HTTP status code
 */
export class AppError extends Error {
  public statusCode: number;

  /**
   * Create a new AppError
   * @param message - Error message
   * @param statusCode - HTTP status code (400-599, defaults to 500)
   * @param code - Machine-readable error code
   */
  constructor(
    message: string,
    statusCode: number = 500,
    public code?: import("../constants").ErrorCode,
    public details?: unknown,
  ) {
    super(message);
    this.name = "AppError";
    this.statusCode =
      Number.isInteger(statusCode) && statusCode >= 400 && statusCode <= 599
        ? statusCode
        : 500;
    Object.setPrototypeOf(this, AppError.prototype);
  }
}
