"""
Shared internal helpers for synchronous and asynchronous SDK clients.
"""

from __future__ import annotations

import os
import random
import time
from datetime import timezone
from email.utils import parsedate_to_datetime
from typing import Any, Dict, List, Optional, Union

import httpx

from .exceptions import ServiceError, StellarFootprintError
from .models import Footprint, FootprintEntry, Network, XdrType


DEFAULT_BASE_URL = "http://localhost:3000"
DEFAULT_RETRIES = 2
DEFAULT_RETRY_DELAY = 0.25


def normalize_base_url(base_url: Optional[str] = None) -> str:
    """
    Resolve and normalize the service base URL.

    Falls back to ``SFE_BASE_URL`` or ``http://localhost:3000``, strips any
    trailing slashes, and removes an optional ``/api/v1`` suffix so that SDK
    endpoint paths never double-prefix ``/api/v1/api/v1/...``.
    """
    raw = base_url or os.environ.get("SFE_BASE_URL") or DEFAULT_BASE_URL
    normalized = raw.rstrip("/")
    if normalized.endswith("/api/v1"):
        normalized = normalized[: -len("/api/v1")].rstrip("/")
    return normalized


def build_headers(
    api_key: Optional[str] = None,
    idempotency_key: Optional[str] = None,
) -> Dict[str, str]:
    """Build default or per-request HTTP headers."""
    headers: Dict[str, str] = {"Content-Type": "application/json"}
    if api_key:
        headers["x-api-key"] = api_key
    if idempotency_key:
        headers["Idempotency-Key"] = idempotency_key
    return headers


def _serialize_footprint_keys(entries: List[Any]) -> List[str]:
    return [entry.xdr if isinstance(entry, FootprintEntry) else str(entry) for entry in entries]


def _serialize_footprint(
    footprint: Union[Footprint, Dict[str, Any]],
) -> Dict[str, List[str]]:
    if isinstance(footprint, Footprint):
        return {
            "readOnly": _serialize_footprint_keys(footprint.read_only),
            "readWrite": _serialize_footprint_keys(footprint.read_write),
        }
    read_only = (
        footprint["readOnly"]
        if "readOnly" in footprint
        else footprint.get("read_only", [])
    )
    read_write = (
        footprint["readWrite"]
        if "readWrite" in footprint
        else footprint.get("read_write", [])
    )
    return {
        "readOnly": _serialize_footprint_keys(list(read_only)),
        "readWrite": _serialize_footprint_keys(list(read_write)),
    }


def build_simulate_payload(xdr: str, network: Network) -> Dict[str, Any]:
    return {"xdr": xdr, "network": network.value}


def build_estimate_fee_payload(
    network: Network,
    cpu_insns: Optional[str] = None,
    mem_bytes: Optional[str] = None,
    operation_type: Optional[str] = None,
    footprint: Optional[Union[Footprint, Dict[str, Any]]] = None,
    xdr: Optional[str] = None,
    extend_to: Optional[int] = None,
) -> Dict[str, Any]:
    payload: Dict[str, Any] = {"network": network.value}
    if cpu_insns is not None:
        payload["cpuInsns"] = cpu_insns
    if mem_bytes is not None:
        payload["memBytes"] = mem_bytes
    if operation_type is not None:
        payload["operationType"] = operation_type
    if footprint is not None:
        payload["footprint"] = _serialize_footprint(footprint)
    if xdr is not None:
        payload["xdr"] = xdr
    if extend_to is not None:
        payload["extendTo"] = extend_to
    return payload


def build_cost_breakdown_params(
    cpu_insns: str,
    mem_bytes: str,
    network: Network,
) -> Dict[str, str]:
    return {
        "cpuInsns": cpu_insns,
        "memBytes": mem_bytes,
        "network": network.value,
    }


def build_decode_params(
    xdr: str,
    xdr_type: Union[XdrType, str] = XdrType.TRANSACTION,
) -> Dict[str, str]:
    type_value = xdr_type.value if isinstance(xdr_type, XdrType) else str(xdr_type)
    return {"xdr": xdr, "type": type_value}


def build_diff_payload(xdr1: str, xdr2: str, network: Network) -> Dict[str, Any]:
    return {"xdr1": xdr1, "xdr2": xdr2, "network": network.value}


def is_retryable_status(status_code: int) -> bool:
    """Return True for rate-limit (429) and 5xx server responses."""
    return status_code == 429 or 500 <= status_code < 600


def parse_retry_after(header_value: Optional[str]) -> Optional[float]:
    """
    Parse an HTTP ``Retry-After`` header into a non-negative delay in seconds.

    Supports both delta-seconds (integer or float) and HTTP-date formats.
    Returns ``None`` if the header is absent or unparseable.
    """
    if not header_value:
        return None
    stripped = header_value.strip()
    try:
        seconds = float(stripped)
        return max(0.0, seconds)
    except ValueError:
        pass

    try:
        dt = parsedate_to_datetime(stripped)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return max(0.0, dt.timestamp() - time.time())
    except (TypeError, ValueError, OverflowError):
        return None


def compute_retry_delay(
    attempt: int,
    retry_delay: float,
    response: Optional[httpx.Response] = None,
) -> float:
    """
    Compute the sleep duration before the next retry attempt.

    Honors ``Retry-After`` when present on a response; otherwise applies
    exponential backoff with jitter: ``retry_delay * 2**attempt * U[0.5, 1.0]``.
    """
    if response is not None:
        retry_after = parse_retry_after(response.headers.get("Retry-After"))
        if retry_after is not None:
            return retry_after

    if retry_delay <= 0:
        return 0.0

    base = retry_delay * (2**attempt)
    return base * (0.5 + 0.5 * random.random())


def unwrap_response(resp: httpx.Response) -> Any:
    """Parse JSON, raise ``ServiceError`` on HTTP >= 400, and unwrap ``data``."""
    try:
        body = resp.json()
    except Exception as exc:
        raise StellarFootprintError(
            f"Non-JSON response ({resp.status_code}): {resp.text[:200]}"
        ) from exc

    if resp.status_code >= 400:
        error_msg = (
            (
                body.get("error")
                or body.get("message")
                or f"HTTP {resp.status_code}"
            )
            if isinstance(body, dict)
            else f"HTTP {resp.status_code}"
        )
        raise ServiceError(error_msg, status_code=resp.status_code, body=body)

    if isinstance(body, dict) and "data" in body:
        if not body.get("success", True):
            raise ServiceError(
                body.get("error") or "Service returned success=false",
                status_code=resp.status_code,
                body=body,
            )
        return body["data"]

    return body
