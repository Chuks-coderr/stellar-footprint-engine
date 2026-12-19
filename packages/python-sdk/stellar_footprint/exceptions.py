"""Custom exceptions for the Stellar Footprint Engine Python SDK."""

from __future__ import annotations

from typing import Any, Optional


class StellarFootprintError(Exception):
    """Base exception for all SDK errors."""


class ServiceError(StellarFootprintError):
    """
    Raised when the service returns an HTTP error or ``success: false``.

    Attributes
    ----------
    status_code: HTTP status code from the service response.
    body:        Parsed response body (may be ``None`` if parsing failed).
    code:        Machine-readable error code, if provided by the service.
    request_id:  Correlation request ID from body or ``X-Request-Id`` header.
    retry_after: Retry delay in seconds from ``Retry-After`` header or body.
    """

    def __init__(
        self,
        message: str,
        status_code: Optional[int] = None,
        body: Optional[Any] = None,
        code: Optional[str] = None,
        request_id: Optional[str] = None,
        retry_after: Optional[int] = None,
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.body = body
        self.code = code
        self.request_id = request_id
        self.retry_after = retry_after

    def __repr__(self) -> str:
        return (
            f"ServiceError(message={str(self)!r}, "
            f"status_code={self.status_code!r}, code={self.code!r})"
        )
