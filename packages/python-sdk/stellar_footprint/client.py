"""
Synchronous HTTP client for the Stellar Footprint Engine service.

Usage::

    from stellar_footprint import StellarFootprintClient, Network

    client = StellarFootprintClient(
        base_url="http://localhost:3000",
        api_key="your-api-key",   # optional
        network=Network.TESTNET,
    )

    result = client.simulate(xdr="AAA...")
    print(result.cost.cpu_insns)

    fee = client.estimate_fee(cpu_insns="1000000", mem_bytes="204800")
    print(fee.fee_in_xlm)
"""

from __future__ import annotations

import json
import os
from typing import Any, Dict, List, Optional, Union, cast

import httpx

from .exceptions import ServiceError, StellarFootprintError
from .models import (
    CacheInvalidationResult,
    ContractCacheInvalidationResult,
    FeeEstimate,
    FootprintDiff,
    FootprintInput,
    Network,
    RetrySimulationJobResult,
    RpcEndpointStatus,
    SimulationJob,
    SimulationResult,
    XdrType,
)


class StellarFootprintClient:
    """
    Thread-safe synchronous client.  A single ``httpx.Client`` is reused across
    calls; call :meth:`close` (or use the client as a context manager) when done.

    Parameters
    ----------
    base_url:
        Base URL of the running Stellar Footprint Engine service.
        Defaults to the ``SFE_BASE_URL`` environment variable or
        ``http://localhost:3000``.
    api_key:
        Value forwarded as the ``x-api-key`` request header.
        Defaults to the ``SFE_API_KEY`` environment variable if set.
    network:
        Default Stellar network for requests that accept a network parameter.
        Defaults to ``Network.TESTNET``.
    timeout:
        Per-request timeout in seconds (default 30).
    retries:
        Maximum number of retry attempts on transient failures (429, 5xx,
        network/connection errors). Defaults to ``2``.
    retry_delay:
        Base delay in seconds for exponential backoff (default ``0.25``).
    """

    def __init__(
        self,
        base_url: Optional[str] = None,
        api_key: Optional[str] = None,
        network: Network = Network.TESTNET,
        timeout: float = 30.0,
        etag_cache: bool = True,
    ) -> None:
        self._base_url = normalize_base_url(base_url)
        self._api_key = api_key or os.environ.get("SFE_API_KEY")
        self._admin_key = admin_key or os.environ.get("SFE_ADMIN_KEY")
        self._bearer_token = bearer_token
        self._request_id = request_id
        self._locale = locale
        self.network = network
        self._etag_cache: Optional[Dict[str, Dict[str, Any]]] = (
            {} if etag_cache else None
        )
        self._client = httpx.Client(
            base_url=self._base_url,
            timeout=timeout,
            headers=build_headers(self._api_key),
        )

    # ──────────────────────────────────────────────────────────────────────────
    # Context manager
    # ──────────────────────────────────────────────────────────────────────────

    def __enter__(self) -> "StellarFootprintClient":
        return self

    def __exit__(self, *_: Any) -> None:
        self.close()

    def close(self) -> None:
        """Release the underlying connection pool."""
        self._client.close()

    # ──────────────────────────────────────────────────────────────────────────
    # Public API
    # ──────────────────────────────────────────────────────────────────────────

    def simulate(
        self,
        xdr: str,
        network: Optional[Network] = None,
        webhook_url: Optional[str] = None,
        ledger_sequence: Optional[int] = None,
        request_id: Optional[str] = None,
        locale: Optional[str] = None,
    ) -> SimulationResult:
        """
        Simulate a Soroban transaction XDR.

        Parameters
        ----------
        xdr:             Base64-encoded Soroban transaction XDR envelope.
        network:         Network override (defaults to the client's ``network``).
        webhook_url:     Optional HTTPS webhook URL for async simulation delivery.
        ledger_sequence: Optional ledger sequence override.
        """
        payload: Dict[str, Any] = {
            "xdr": xdr,
            "network": (network or self.network).value,
        }
        if webhook_url is not None:
            payload["webhookUrl"] = webhook_url
        if ledger_sequence is not None:
            payload["ledgerSequence"] = ledger_sequence
        data = self._post(
            "/api/v1/simulate",
            payload,
            headers=self._request_headers(request_id=request_id, locale=locale),
        )
        return SimulationResult.model_validate(data)

    def simulate_batch_stream(
        self,
        xdrs: List[str],
        network: Optional[Network] = None,
    ) -> Iterator[BatchStreamEvent]:
        """
        Stream batch simulation progress and results via Server-Sent Events
        (``GET /api/v1/simulate/batch/stream``).
        """
        params: Dict[str, str] = {
            "xdrs": json.dumps(xdrs),
            "network": (network or self.network).value,
        }
        parser = SseFrameParser()
        try:
            with self._client.stream(
                "GET",
                "/api/v1/simulate/batch/stream",
                params=params,
                headers={"Accept": "text/event-stream"},
            ) as resp:
                if resp.status_code >= 400:
                    resp.read()
                    self._unwrap(resp)
                for chunk in resp.iter_text():
                    for event in parser.feed(chunk):
                        yield event
                for event in parser.flush():
                    yield event
        except httpx.RequestError as exc:
            raise StellarFootprintError(f"HTTP request failed: {exc}") from exc

    def estimate_fee(
        self,
        cpu_insns: Optional[str] = None,
        mem_bytes: Optional[str] = None,
        network: Optional[Network] = None,
        operation_type: Optional[str] = None,
        request_id: Optional[str] = None,
        locale: Optional[str] = None,
    ) -> FeeEstimate:
        """
        Request a fee estimate from the service.

        Parameters
        ----------
        cpu_insns:       CPU instruction count as a decimal string (required for ``"invoke"``).
        mem_bytes:       Memory byte count as a decimal string (required for ``"invoke"``).
        network:         Network override.
        operation_type:  ``"invoke"``, ``"restore"``, or ``"extend"``.
        footprint:       Footprint object or ``{"readOnly": [...], "readWrite": [...]}``
                         for ``"restore"`` / ``"extend"`` estimates.
        xdr:             Base64-encoded XDR for ``"restore"`` / ``"extend"`` estimates.
        extend_to:       Target ledger sequence for ``"extend"`` estimates.
        idempotency_key: Optional ``Idempotency-Key`` header value.
        """
        payload: Dict[str, Any] = {
            "cpuInsns": cpu_insns,
            "memBytes": mem_bytes,
            "network": (network or self.network).value,
        }
        if operation_type:
            payload["operationType"] = operation_type
        data = self._post(
            "/api/v1/estimate-fee",
            payload,
            headers=self._request_headers(request_id=request_id, locale=locale),
        )
        return FeeEstimate.model_validate(data)

    def cost_breakdown(
        self,
        cpu_insns: str,
        mem_bytes: str,
        network: Optional[Network] = None,
        request_id: Optional[str] = None,
        locale: Optional[str] = None,
    ) -> FeeEstimate:
        """
        Fetch the detailed fee/cost breakdown via the GET endpoint.
        """
        net = (network or self.network).value
        params = {
            "cpuInsns": cpu_insns,
            "memBytes": mem_bytes,
            "network": net,
        }
        data = self._get(
            "/api/v1/simulate/cost-breakdown",
            params,
            headers=self._request_headers(request_id=request_id, locale=locale),
        )
        return FeeEstimate.model_validate(data)

    def decode(
        self,
        xdr: str,
        xdr_type: str = "transaction",
        request_id: Optional[str] = None,
        locale: Optional[str] = None,
    ) -> Dict[str, Any]:
        """
        Decode an XDR string to a typed :class:`~stellar_footprint.models.DecodeResult`.

        Parameters
        ----------
        xdr:      Base64-encoded XDR string.
        xdr_type: XDR type hint (``"transaction"``, ``"operation"``, ``"ledger_key"``, ``"auth_entry"``).
        """
        params = {"xdr": xdr, "type": xdr_type}
        data = self._get(
            "/api/v1/decode",
            params,
            headers=self._request_headers(request_id=request_id, locale=locale),
        )
        return cast(Dict[str, Any], data)

    def diff(
        self,
        before: Union[str, FootprintInput, Dict[str, List[str]]],
        after: Union[str, FootprintInput, Dict[str, List[str]]],
        network: Optional[Network] = None,
        request_id: Optional[str] = None,
        locale: Optional[str] = None,
    ) -> FootprintDiff:
        """
        Compare two footprints (either ``FootprintInput``/dicts or transaction XDR strings).
        """
        before_fp = self._resolve_footprint_input(
            before, network=network, request_id=request_id, locale=locale
        )
        after_fp = self._resolve_footprint_input(
            after, network=network, request_id=request_id, locale=locale
        )
        payload: Dict[str, Any] = {
            "before": before_fp,
            "after": after_fp,
        }
        data = self._post(
            "/api/v1/footprint/diff",
            payload,
            headers=self._request_headers(request_id=request_id, locale=locale),
        )
        return FootprintDiff.model_validate(data)

    def get_simulation_job(
        self,
        job_id: str,
        request_id: Optional[str] = None,
        locale: Optional[str] = None,
    ) -> SimulationJob:
        """Fetch the status of an async webhook simulation job."""
        data = self._get(
            f"/api/v1/simulate/jobs/{job_id}",
            headers=self._request_headers(request_id=request_id, locale=locale),
        )
        return SimulationJob.model_validate(data)

    def retry_simulation_job(
        self,
        job_id: str,
        request_id: Optional[str] = None,
        locale: Optional[str] = None,
    ) -> RetrySimulationJobResult:
        """Manually redeliver a dead-lettered webhook simulation job."""
        data = self._post(
            f"/api/v1/simulate/jobs/{job_id}/retry",
            headers=self._request_headers(request_id=request_id, locale=locale),
        )
        return RetrySimulationJobResult.model_validate(data)

    def invalidate_cache(
        self,
        request_id: Optional[str] = None,
        locale: Optional[str] = None,
    ) -> CacheInvalidationResult:
        """Flush all cache entries (admin endpoint)."""
        data = self._delete(
            "/api/v1/cache",
            headers=self._request_headers(request_id=request_id, locale=locale),
        )
        return CacheInvalidationResult.model_validate(data)

    def invalidate_contract_cache(
        self,
        contract_id: str,
        request_id: Optional[str] = None,
        locale: Optional[str] = None,
    ) -> ContractCacheInvalidationResult:
        """Invalidate cache entries for a specific contract ID (admin endpoint)."""
        data = self._delete(
            f"/api/v1/cache/contract/{contract_id}",
            headers=self._request_headers(request_id=request_id, locale=locale),
        )
        return ContractCacheInvalidationResult.model_validate(data)

    def get_rpc_status(
        self,
        request_id: Optional[str] = None,
        locale: Optional[str] = None,
    ) -> List[RpcEndpointStatus]:
        """Fetch live RPC pool statistics and circuit breaker states (admin endpoint)."""
        data = self._get(
            "/api/v1/rpc/status",
            headers=self._request_headers(request_id=request_id, locale=locale),
        )
        if isinstance(data, list):
            return [RpcEndpointStatus.model_validate(item) for item in data]
        return []

    def health(self) -> Dict[str, Any]:
        """Return the service health status."""
        resp = self._client.get("/api/v1/health")
        resp.raise_for_status()
        return cast(Dict[str, Any], resp.json())

    def health_live(self) -> HealthStatus:
        """Kubernetes liveness probe."""
        data = self._get("/api/v1/health/live", {})
        return HealthStatus.model_validate(data)

    def health_ready(self) -> ReadinessStatus:
        """Kubernetes readiness probe."""
        data = self._get("/api/v1/health/ready", {})
        return ReadinessStatus.model_validate(data)

    def rpc_status(self) -> Dict[str, Any]:
        """Get live RPC pool stats and circuit breaker state."""
        return self._get("/api/v1/rpc/status", {})

    def get_simulation_job(self, job_id: str) -> Dict[str, Any]:
        """Inspect an async webhook simulation job by ID."""
        return self._get(f"/api/v1/simulate/jobs/{job_id}", {})

    def retry_simulation_job(self, job_id: str) -> Dict[str, Any]:
        """Manually redeliver a dead-lettered webhook simulation job."""
        return self._post(f"/api/v1/simulate/jobs/{job_id}/retry", {})

    def invalidate_cache(self) -> Dict[str, Any]:
        """Flush all cache entries."""
        return self._delete("/api/v1/cache")

    def invalidate_contract_cache(self, contract_id: str) -> Dict[str, Any]:
        """Invalidate cache entries for a specific contract ID."""
        return self._delete(f"/api/v1/cache/contract/{contract_id}")

    def rpc_gateway(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """Send a JSON-RPC 2.0 request to the RPC gateway."""
        return self._post("/api/v1/rpc", payload)

    def openapi_spec(self) -> Dict[str, Any]:
        """Fetch the raw OpenAPI specification as JSON."""
        return self._get("/api/v1/openapi.json", {})

    # ──────────────────────────────────────────────────────────────────────────
    # Internal helpers
    # ──────────────────────────────────────────────────────────────────────────

    def _resolve_footprint_input(
        self,
        value: Union[str, FootprintInput, Dict[str, List[str]]],
        network: Optional[Network] = None,
        request_id: Optional[str] = None,
        locale: Optional[str] = None,
    ) -> Dict[str, List[str]]:
        if isinstance(value, FootprintInput):
            return {"readOnly": value.read_only, "readWrite": value.read_write}
        if isinstance(value, dict):
            return {
                "readOnly": value.get("readOnly", value.get("read_only", [])),
                "readWrite": value.get("readWrite", value.get("read_write", [])),
            }
        sim = self.simulate(
            value, network=network, request_id=request_id, locale=locale
        )
        if sim.raw_footprint is not None:
            return {
                "readOnly": sim.raw_footprint.read_only,
                "readWrite": sim.raw_footprint.read_write,
            }
        if sim.footprint is not None:
            return {
                "readOnly": [e.xdr for e in sim.footprint.read_only],
                "readWrite": [e.xdr for e in sim.footprint.read_write],
            }
        raise StellarFootprintError(
            sim.error or "Unable to extract footprint from transaction XDR"
        )

    def _build_headers(self) -> Dict[str, str]:
        headers: Dict[str, str] = {"Content-Type": "application/json"}
        if self._api_key:
            headers["x-api-key"] = self._api_key
        if self._admin_key:
            headers["x-admin-key"] = self._admin_key
        bearer = self._bearer_token or self._admin_key
        if bearer:
            headers["authorization"] = f"Bearer {bearer}"
        if self._request_id:
            headers["x-request-id"] = self._request_id
        if self._locale:
            headers["accept-language"] = self._locale
        return headers

    def _post(self, path: str, payload: Dict[str, Any]) -> Any:
        cache_key = (
            f"POST:{path}:{json.dumps(payload, sort_keys=True)}"
            if self._etag_cache is not None
            else None
        )
        cached = (
            self._etag_cache.get(cache_key)
            if self._etag_cache is not None and cache_key is not None
            else None
        )
        req_headers = {"If-None-Match": cached["etag"]} if cached else None
        try:
            resp = self._client.post(path, json=payload, headers=req_headers)
        except httpx.RequestError as exc:
            raise StellarFootprintError(f"HTTP request failed: {exc}") from exc
        result = self._unwrap(resp, cached=cached)
        self._store_etag(cache_key, resp, result)
        return result

    def _get(self, path: str, params: Dict[str, str]) -> Any:
        cache_key = (
            f"GET:{path}:{json.dumps(params, sort_keys=True)}"
            if self._etag_cache is not None
            else None
        )
        cached = (
            self._etag_cache.get(cache_key)
            if self._etag_cache is not None and cache_key is not None
            else None
        )
        req_headers = {"If-None-Match": cached["etag"]} if cached else None
        try:
            resp = self._client.get(path, params=params, headers=req_headers)
        except httpx.RequestError as exc:
            raise StellarFootprintError(f"HTTP request failed: {exc}") from exc
        result = self._unwrap(resp, cached=cached)
        self._store_etag(cache_key, resp, result)
        return result

    def _store_etag(
        self,
        cache_key: Optional[str],
        resp: httpx.Response,
        result: Any,
    ) -> None:
        if self._etag_cache is None or cache_key is None:
            return
        if resp.status_code == 200:
            etag = resp.headers.get("etag")
            if etag:
                self._etag_cache[cache_key] = {"etag": etag, "data": result}

    def _resolve_footprint_input(
        self,
        value: Union[FootprintInput, Dict[str, List[str]], str],
        network: Optional[Network],
    ) -> Dict[str, List[str]]:
        if isinstance(value, FootprintInput):
            return value.model_dump(by_alias=True)
        if isinstance(value, dict):
            return value
        sim = self.simulate(value, network=network)
        if sim.footprint is None:
            raise StellarFootprintError("Unable to extract footprint from transaction XDR")
        return {
            "readOnly": [e.xdr for e in sim.footprint.read_only],
            "readWrite": [e.xdr for e in sim.footprint.read_write],
        }

    def _delete(self, path: str) -> Any:
        try:
            resp = self._client.delete(path)
        except httpx.RequestError as exc:
            raise StellarFootprintError(f"HTTP request failed: {exc}") from exc
        return self._unwrap(resp)

    @staticmethod
    def _unwrap(
        resp: httpx.Response,
        cached: Optional[Dict[str, Any]] = None,
    ) -> Any:
        if resp.status_code == 304:
            if cached is not None:
                return cached["data"]
            raise StellarFootprintError(
                "Received 304 Not Modified with no cached response"
            )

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
                    or body.get("detail")
                    or body.get("title")
                    or body.get("message")
                    or f"HTTP {resp.status_code}"
                )
                if isinstance(body, dict)
                else f"HTTP {resp.status_code}"
            )
            raise ServiceError(error_msg, status_code=resp.status_code, body=body)

        # Unwrap the ResponseEnvelope { success, data, error }
        if isinstance(body, dict) and "success" in body and "data" in body:
            if not body.get("success", True):
                raise ServiceError(
                    body.get("error") or "Service returned success=false",
                    status_code=resp.status_code,
                    body=body,
                )
            except httpx.RequestError as exc:
                if attempt >= self._retries:
                    raise StellarFootprintError(f"HTTP request failed: {exc}") from exc
                time.sleep(compute_retry_delay(attempt, self._retry_delay))
                continue

            if is_retryable_status(resp.status_code) and attempt < self._retries:
                time.sleep(compute_retry_delay(attempt, self._retry_delay, resp))
                continue

            return unwrap_response(resp)

        raise StellarFootprintError("HTTP request failed after retries")
