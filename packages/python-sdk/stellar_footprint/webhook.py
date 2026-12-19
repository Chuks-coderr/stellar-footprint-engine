"""Webhook signature verification helpers for the Stellar Footprint Engine SDK."""

from __future__ import annotations

import hashlib
import hmac
import time
from typing import Optional, Union

DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300


def verify_webhook_signature(
    payload: Union[str, bytes],
    header: str,
    secret: str,
    tolerance_seconds: int = DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
) -> bool:
    """
    Verify a ``t=<unix_seconds>,v1=<hex_hmac>`` webhook signature header
    using timing-safe HMAC-SHA256 comparison.
    """
    if not header or not secret:
        return False

    timestamp_str: Optional[str] = None
    sig_hex: Optional[str] = None

    for part in header.split(","):
        if "=" not in part:
            continue
        key, val = part.split("=", 1)
        key = key.strip()
        val = val.strip()
        if key == "t":
            timestamp_str = val
        elif key == "v1":
            sig_hex = val

    if not timestamp_str or not sig_hex:
        return False

    try:
        timestamp = int(timestamp_str)
    except ValueError:
        return False

    now_seconds = int(time.time())
    if abs(now_seconds - timestamp) > tolerance_seconds:
        return False

    payload_str = (
        payload.decode("utf-8") if isinstance(payload, bytes) else payload
    )
    signed_payload = f"{timestamp}.{payload_str}".encode("utf-8")
    expected_hex = hmac.new(
        secret.encode("utf-8"),
        signed_payload,
        hashlib.sha256,
    ).hexdigest()

    return hmac.compare_digest(sig_hex, expected_hex)


verifyWebhookSignature = verify_webhook_signature
