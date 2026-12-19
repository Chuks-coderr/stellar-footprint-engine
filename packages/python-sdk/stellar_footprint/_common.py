"""Shared HTTP request/response helpers for sync and async clients."""

from __future__ import annotations

from typing import Any, Dict, Optional, Tuple

import httpx

from .exceptions import ServiceError, StellarFootprintError
from .models import Network


def build_headers(api_key: Optional[str]) -> Dict[str, str]:
    """Build default headers without forcing Content-Type on bodyless requests."""
    headers: Dict[str, str] = {"Accept": "application/json"}
    if api_key:
        headers["x-api-key"] = api_key
    return headers


def build_simulate_request(
    xdr: str,
    network: Network,
    webhook_url: Optional[str] = None,
    ledger_sequence: Optional[int] = None,
    dry_run: Optional[bool] = None,
    max_ledger_age: Optional[int] = None,
) -> Tuple[Dict[str, Any], Optional[Dict[str, str]]]:
    """Build JSON body and query params for ``POST /api/v1/simulate``."""
    payload: Dict[str, Any] = {
        "xdr": xdr,
        "network": network.value,
    }
    if webhook_url is not None:
        payload["webhookUrl"] = webhook_url
    if ledger_sequence is not None:
        payload["ledgerSequence"] = ledger_sequence
    if dry_run is not None:
        payload["dryRun"] = dry_run

    params: Optional[Dict[str, str]] = None
    if max_ledger_age is not None:
        params = {"maxLedgerAge": str(max_ledger_age)}

    return payload, params


def _parse_retry_after(raw: Optional[str]) -> Optional[int]:
    if raw is None:
        return None
    stripped = raw.strip()
    if stripped.isdigit():
        return int(stripped)
    return None


def unwrap_response(resp: httpx.Response) -> Any:
    """Parse an HTTPX response, handling 304, markdown, RFC 7807, and envelopes."""
    if resp.status_code == 304:
        return None

    retry_after = _parse_retry_after(resp.headers.get("retry-after"))
    header_request_id = resp.headers.get("x-request-id")
    content_type = (resp.headers.get("content-type") or "").lower()

    if "text/markdown" in content_type and resp.status_code < 400:
        return resp.text

    if resp.status_code == 204 or not resp.content:
        if resp.status_code >= 400:
            raise ServiceError(
                f"HTTP {resp.status_code}",
                status_code=resp.status_code,
                body=None,
                request_id=header_request_id,
                retry_after=retry_after,
            )
        return None

    try:
        body = resp.json()
    except Exception as exc:
        raise StellarFootprintError(
            f"Non-JSON response ({resp.status_code}): {resp.text[:200]}"
        ) from exc

    code: Optional[str] = None
    request_id: Optional[str] = header_request_id
    if isinstance(body, dict):
        raw_code = body.get("code")
        if isinstance(raw_code, str):
            code = raw_code
        body_request_id = body.get("requestId") or body.get("request_id")
        if isinstance(body_request_id, str):
            request_id = body_request_id
        if retry_after is None and isinstance(body.get("retryAfter"), int):
            retry_after = body["retryAfter"]

    if resp.status_code >= 400:
        if isinstance(body, dict):
            error_msg = (
                body.get("detail")
                or body.get("error")
                or body.get("message")
                or body.get("title")
                or f"HTTP {resp.status_code}"
            )
        else:
            error_msg = f"HTTP {resp.status_code}"
        raise ServiceError(
            error_msg,
            status_code=resp.status_code,
            body=body,
            code=code,
            request_id=request_id,
            retry_after=retry_after,
        )

    if isinstance(body, dict) and "data" in body:
        if not body.get("success", True):
            raise ServiceError(
                body.get("error") or "Service returned success=false",
                status_code=resp.status_code,
                body=body,
                code=code,
                request_id=request_id,
                retry_after=retry_after,
            )
        return body["data"]

    return body
