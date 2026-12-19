"""
Asynchronous (asyncio) HTTP client for the Stellar Footprint Engine service.

Usage::

    import asyncio
    from stellar_footprint import AsyncStellarFootprintClient, Network

    async def main():
        async with AsyncStellarFootprintClient(
            base_url="http://localhost:3000",
            network=Network.TESTNET,
        ) as client:
            result = await client.simulate(xdr="AAA...")
            print(result.cost.cpu_insns)

    asyncio.run(main())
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
    Footprint,
    FootprintDiff,
    FootprintInput,
    Network,
    RetrySimulationJobResult,
    RpcEndpointStatus,
    SimulationJob,
    SimulationResult,
    XdrType,
)


class AsyncStellarFootprintClient:
    """
    Async-safe client backed by ``httpx.AsyncClient``.

    Use as an async context manager or call :meth:`aclose` explicitly.

    Parameters
    ----------
    base_url:
        Base URL of the running service.
        Defaults to ``SFE_BASE_URL`` env var or ``http://localhost:3000``.
    api_key:
        Value forwarded as the ``x-api-key`` header.
        Defaults to the ``SFE_API_KEY`` env var if set.
    network:
        Default network for requests that accept one (default: testnet).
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
        self._client = httpx.AsyncClient(
            base_url=self._base_url,
            timeout=timeout,
            headers=build_headers(self._api_key),
        )

    # ──────────────────────────────────────────────────────────────────────────
    # Async context manager
    # ──────────────────────────────────────────────────────────────────────────

    async def __aenter__(self) -> "AsyncStellarFootprintClient":
        return self

    async def __aexit__(self, *_: Any) -> None:
        await self.aclose()

    async def aclose(self) -> None:
        """Release the underlying connection pool."""
        await self._client.aclose()

    # ──────────────────────────────────────────────────────────────────────────
    # Public API
    # ──────────────────────────────────────────────────────────────────────────

    async def simulate(
        self,
        xdr: str,
        network: Optional[Network] = None,
        webhook_url: Optional[str] = None,
        ledger_sequence: Optional[int] = None,
        request_id: Optional[str] = None,
        locale: Optional[str] = None,
    ) -> SimulationResult:
        """
        Simulate a Soroban transaction XDR asynchronously.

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
        data = await self._post(
            "/api/v1/simulate",
            payload,
            headers=self._request_headers(request_id=request_id, locale=locale),
        )
        return SimulationResult.model_validate(data)

    async def simulate_batch_stream(
        self,
        xdrs: List[str],
        network: Optional[Network] = None,
    ) -> AsyncIterator[BatchStreamEvent]:
        """
        Stream batch simulation progress and results asynchronously via
        Server-Sent Events (``GET /api/v1/simulate/batch/stream``).
        """
        params: Dict[str, str] = {
            "xdrs": json.dumps(xdrs),
            "network": (network or self.network).value,
        }
        parser = SseFrameParser()
        try:
            async with self._client.stream(
                "GET",
                "/api/v1/simulate/batch/stream",
                params=params,
                headers={"Accept": "text/event-stream"},
            ) as resp:
                if resp.status_code >= 400:
                    await resp.aread()
                    self._unwrap(resp)
                async for chunk in resp.aiter_text():
                    for event in parser.feed(chunk):
                        yield event
                for event in parser.flush():
                    yield event
        except httpx.RequestError as exc:
            raise StellarFootprintError(f"HTTP request failed: {exc}") from exc

    async def estimate_fee(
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
        """
        payload: Dict[str, Any] = {
            "cpuInsns": cpu_insns,
            "memBytes": mem_bytes,
            "network": (network or self.network).value,
        }
        if operation_type:
            payload["operationType"] = operation_type
        data = await self._post(
            "/api/v1/estimate-fee",
            payload,
            headers=self._request_headers(request_id=request_id, locale=locale),
        )
        return FeeEstimate.model_validate(data)

    async def cost_breakdown(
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
        params = {"cpuInsns": cpu_insns, "memBytes": mem_bytes, "network": net}
        data = await self._get(
            "/api/v1/simulate/cost-breakdown",
            params,
            headers=self._request_headers(request_id=request_id, locale=locale),
        )
        return FeeEstimate.model_validate(data)

    async def decode(
        self,
        xdr: str,
        xdr_type: str = "transaction",
        request_id: Optional[str] = None,
        locale: Optional[str] = None,
    ) -> Dict[str, Any]:
        """
        Decode an XDR string to a typed :class:`~stellar_footprint.models.DecodeResult`.
        """
        params = {"xdr": xdr, "type": xdr_type}
        data = await self._get(
            "/api/v1/decode",
            params,
            headers=self._request_headers(request_id=request_id, locale=locale),
        )
        return cast(Dict[str, Any], data)

    async def diff(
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
        before_fp = await self._resolve_footprint_input(
            before, network=network, request_id=request_id, locale=locale
        )
        after_fp = await self._resolve_footprint_input(
            after, network=network, request_id=request_id, locale=locale
        )
        payload: Dict[str, Any] = {
            "before": before_fp,
            "after": after_fp,
        }
        data = await self._post(
            "/api/v1/footprint/diff",
            payload,
            headers=self._request_headers(request_id=request_id, locale=locale),
        )
        return FootprintDiff.model_validate(data)

    async def get_simulation_job(
        self,
        job_id: str,
        request_id: Optional[str] = None,
        locale: Optional[str] = None,
    ) -> SimulationJob:
        """Fetch the status of an async webhook simulation job."""
        data = await self._get(
            f"/api/v1/simulate/jobs/{job_id}",
            headers=self._request_headers(request_id=request_id, locale=locale),
        )
        return SimulationJob.model_validate(data)

    async def retry_simulation_job(
        self,
        job_id: str,
        request_id: Optional[str] = None,
        locale: Optional[str] = None,
    ) -> RetrySimulationJobResult:
        """Manually redeliver a dead-lettered webhook simulation job."""
        data = await self._post(
            f"/api/v1/simulate/jobs/{job_id}/retry",
            headers=self._request_headers(request_id=request_id, locale=locale),
        )
        return RetrySimulationJobResult.model_validate(data)

    async def invalidate_cache(
        self,
        request_id: Optional[str] = None,
        locale: Optional[str] = None,
    ) -> CacheInvalidationResult:
        """Flush all cache entries (admin endpoint)."""
        data = await self._delete(
            "/api/v1/cache",
            headers=self._request_headers(request_id=request_id, locale=locale),
        )
        return CacheInvalidationResult.model_validate(data)

    async def invalidate_contract_cache(
        self,
        contract_id: str,
        request_id: Optional[str] = None,
        locale: Optional[str] = None,
    ) -> ContractCacheInvalidationResult:
        """Invalidate cache entries for a specific contract ID (admin endpoint)."""
        data = await self._delete(
            f"/api/v1/cache/contract/{contract_id}",
            headers=self._request_headers(request_id=request_id, locale=locale),
        )
        return ContractCacheInvalidationResult.model_validate(data)

    async def get_rpc_status(
        self,
        request_id: Optional[str] = None,
        locale: Optional[str] = None,
    ) -> List[RpcEndpointStatus]:
        """Fetch live RPC pool statistics and circuit breaker states (admin endpoint)."""
        data = await self._get(
            "/api/v1/rpc/status",
            headers=self._request_headers(request_id=request_id, locale=locale),
        )
        if isinstance(data, list):
            return [RpcEndpointStatus.model_validate(item) for item in data]
        return []

    async def health(self) -> Dict[str, Any]:
        """Return the service health status."""
        try:
            resp = await self._client.get("/api/v1/health")
        except httpx.RequestError as exc:
            raise StellarFootprintError(f"HTTP request failed: {exc}") from exc
        resp.raise_for_status()
        return cast(Dict[str, Any], resp.json())

    async def health_live(self) -> HealthStatus:
        """Kubernetes liveness probe."""
        data = await self._get("/api/v1/health/live", {})
        return HealthStatus.model_validate(data)

    async def health_ready(self) -> ReadinessStatus:
        """Kubernetes readiness probe."""
        data = await self._get("/api/v1/health/ready", {})
        return ReadinessStatus.model_validate(data)

    async def rpc_status(self) -> Dict[str, Any]:
        """Get live RPC pool stats and circuit breaker state."""
        return await self._get("/api/v1/rpc/status", {})

    async def get_simulation_job(self, job_id: str) -> Dict[str, Any]:
        """Inspect an async webhook simulation job by ID."""
        return await self._get(f"/api/v1/simulate/jobs/{job_id}", {})

    async def retry_simulation_job(self, job_id: str) -> Dict[str, Any]:
        """Manually redeliver a dead-lettered webhook simulation job."""
        return await self._post(f"/api/v1/simulate/jobs/{job_id}/retry", {})

    async def invalidate_cache(self) -> Dict[str, Any]:
        """Flush all cache entries."""
        return await self._delete("/api/v1/cache")

    async def invalidate_contract_cache(self, contract_id: str) -> Dict[str, Any]:
        """Invalidate cache entries for a specific contract ID."""
        return await self._delete(f"/api/v1/cache/contract/{contract_id}")

    async def rpc_gateway(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """Send a JSON-RPC 2.0 request to the RPC gateway."""
        return await self._post("/api/v1/rpc", payload)

    async def openapi_spec(self) -> Dict[str, Any]:
        """Fetch the raw OpenAPI specification as JSON."""
        return await self._get("/api/v1/openapi.json", {})

    # ──────────────────────────────────────────────────────────────────────────
    # Internal helpers
    # ──────────────────────────────────────────────────────────────────────────

    async def _resolve_footprint_input(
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
        sim = await self.simulate(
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

    async def _post(self, path: str, payload: Dict[str, Any]) -> Any:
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
            resp = await self._client.post(path, json=payload, headers=req_headers)
        except httpx.RequestError as exc:
            raise StellarFootprintError(f"HTTP request failed: {exc}") from exc
        result = self._unwrap(resp, cached=cached)
        self._store_etag(cache_key, resp, result)
        return result

    async def _get(self, path: str, params: Dict[str, str]) -> Any:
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
            resp = await self._client.get(path, params=params, headers=req_headers)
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

    async def _resolve_footprint_input(
        self,
        value: Union[FootprintInput, Dict[str, List[str]], str],
        network: Optional[Network],
    ) -> Dict[str, List[str]]:
        if isinstance(value, FootprintInput):
            return value.model_dump(by_alias=True)
        if isinstance(value, dict):
            return value
        sim = await self.simulate(value, network=network)
        if sim.footprint is None:
            raise StellarFootprintError("Unable to extract footprint from transaction XDR")
        return {
            "readOnly": [e.xdr for e in sim.footprint.read_only],
            "readWrite": [e.xdr for e in sim.footprint.read_write],
        }

    async def _delete(self, path: str) -> Any:
        try:
            resp = await self._client.delete(path)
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
                await asyncio.sleep(compute_retry_delay(attempt, self._retry_delay))
                continue

            if is_retryable_status(resp.status_code) and attempt < self._retries:
                await asyncio.sleep(compute_retry_delay(attempt, self._retry_delay, resp))
                continue

            return unwrap_response(resp)

        raise StellarFootprintError("HTTP request failed after retries")
