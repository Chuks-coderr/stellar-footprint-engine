"""
Unit tests for AsyncStellarFootprintClient.

All HTTP calls are intercepted with respx so no live service is required.
pytest-asyncio's auto mode is configured in pyproject.toml so coroutine tests
run without additional decorators.
"""

import json

import httpx
import pytest
import respx

from stellar_footprint import (
    AsyncStellarFootprintClient,
    CacheInvalidationResult,
    ContractCacheInvalidationResult,
    FootprintInput,
    Network,
    RetrySimulationJobResult,
    RpcEndpointStatus,
    SimulationJob,
)
from stellar_footprint.exceptions import ServiceError, StellarFootprintError
from stellar_footprint.models import FeeEstimate, FootprintDiff, SimulationResult


BASE = "http://localhost:3000"

SIMULATE_RESPONSE = {
    "success": True,
    "simulatedAt": "2026-11-21T14:00:00.000Z",
    "footprint": {
        "readOnly": [{"xdr": "AAAA", "type": "ContractCode", "contractId": "abc123"}],
        "readWrite": [{"xdr": "BBBB", "type": "ContractData", "contractId": "abc123"}],
    },
    "rawFootprint": {
        "readOnly": ["AAAA"],
        "readWrite": ["BBBB"],
    },
    "footprintStats": {
        "readOnlyCount": 1,
        "readWriteCount": 1,
        "totalEntries": 2,
        "readOnlySizeBytes": 44,
        "readWriteSizeBytes": 44,
        "estimatedSizeBytes": 88,
        "isSAC": False,
    },
    "cost": {"cpuInsns": "1000000", "memBytes": "204800"},
    "resourceFee": "5000",
    "contracts": ["abc123"],
}

FEE_RESPONSE = {
    "baseFee": "100",
    "resourceFee": "4900",
    "totalFee": "5000",
    "feeInXLM": "0.0005000",
    "breakdown": {
        "baseFee": "100",
        "writeFee": "2000",
        "refundableFee": "1000",
        "otherResourceFee": "1900",
    },
}

DETAILED_FEE_BREAKDOWN_RESPONSE = {
    "baseFee": "100",
    "resourceFee": "4900",
    "inclusionFee": "100",
    "totalStroops": "5000",
    "totalXlm": "0.0005000",
    "breakdown": {
        "cpuFee": "2500",
        "memoryFee": "1200",
        "readFee": "700",
        "overheadFee": "500",
    },
}

DIFF_RESPONSE = {
    "success": True,
    "data": {
        "added": {"readOnly": ["CCCC"], "readWrite": []},
        "removed": {"readOnly": [], "readWrite": []},
        "unchanged": {"readOnly": ["AAAA"], "readWrite": ["BBBB"]},
    },
}

JOB_RESPONSE = {
    "success": True,
    "data": {
        "jobId": "job-async-1",
        "webhookUrl": "https://example.com/webhook",
        "status": "dead_letter",
        "deliveryStatus": "dead_letter",
        "createdAt": "2026-11-21T14:00:00.000Z",
        "attempts": 3,
        "maxRetries": 3,
    },
}

RETRY_JOB_RESPONSE = {
    "success": True,
    "data": {
        "jobId": "job-async-1",
        "status": "pending",
        "deliveryStatus": "pending",
        "message": "Webhook redelivery scheduled",
    },
}

RPC_STATUS_RESPONSE = {
    "success": True,
    "data": [
        {
            "network": "testnet",
            "url": "https://soroban-testnet.stellar.org",
            "requests": 10,
            "errors": 0,
            "circuitStatus": "CLOSED",
        }
    ],
}


@respx.mock
async def test_async_simulate_returns_simulation_result():
    route = respx.post(f"{BASE}/api/v1/simulate").mock(
        return_value=httpx.Response(200, json=SIMULATE_RESPONSE)
    )

    async with AsyncStellarFootprintClient(base_url=BASE) as client:
        result = await client.simulate(xdr="AAABBB", network=Network.TESTNET)

    assert route.called
    assert json.loads(route.calls[0].request.content) == {
        "xdr": "AAABBB",
        "network": "testnet",
    }
    assert isinstance(result, SimulationResult)
    assert result.success is True
    assert result.cost is not None
    assert result.cost.cpu_insns == "1000000"
    assert result.footprint_stats is not None
    assert result.footprint_stats.total_entries == 2


@respx.mock
async def test_async_simulate_raises_service_error():
    respx.post(f"{BASE}/api/v1/simulate").mock(
        return_value=httpx.Response(400, json={"success": False, "error": "Bad XDR"})
    )

    async with AsyncStellarFootprintClient(base_url=BASE) as client:
        with pytest.raises(ServiceError) as exc_info:
            await client.simulate(xdr="BAD")

    assert "Bad XDR" in str(exc_info.value)


@respx.mock
async def test_async_simulate_raises_on_connection_error():
    respx.post(f"{BASE}/api/v1/simulate").mock(
        side_effect=httpx.ConnectError("refused")
    )

    async with AsyncStellarFootprintClient(base_url=BASE, retries=0) as client:
        with pytest.raises(StellarFootprintError):
            await client.simulate(xdr="AAABBB")


@respx.mock
async def test_async_estimate_fee():
    route = respx.post(f"{BASE}/api/v1/estimate-fee").mock(
        return_value=httpx.Response(200, json=FEE_RESPONSE)
    )

    async with AsyncStellarFootprintClient(base_url=BASE) as client:
        fee = await client.estimate_fee(cpu_insns="1000000", mem_bytes="204800")

    assert route.called
    assert json.loads(route.calls[0].request.content) == {
        "cpuInsns": "1000000",
        "memBytes": "204800",
        "network": "testnet",
    }
    assert isinstance(fee, FeeEstimate)
    assert fee.total_fee == "5000"


@respx.mock
async def test_async_estimate_fee_restore_and_extend():
    route = respx.post(f"{BASE}/api/v1/estimate-fee").mock(
        return_value=httpx.Response(200, json=FEE_RESPONSE)
    )

    async with AsyncStellarFootprintClient(base_url=BASE) as client:
        await client.estimate_fee(
            operation_type="restore",
            footprint={"readOnly": [], "readWrite": ["KEY1"]},
        )
        await client.estimate_fee(
            operation_type="extend",
            xdr="EXTEND_XDR",
            extend_to=600000,
        )

    restore_body = json.loads(route.calls[0].request.content)
    assert restore_body == {
        "network": "testnet",
        "operationType": "restore",
        "footprint": {"readOnly": [], "readWrite": ["KEY1"]},
    }

    extend_body = json.loads(route.calls[1].request.content)
    assert extend_body == {
        "network": "testnet",
        "operationType": "extend",
        "xdr": "EXTEND_XDR",
        "extendTo": 600000,
    }


@respx.mock
async def test_async_cost_breakdown():
    route = respx.get(f"{BASE}/api/v1/simulate/cost-breakdown").mock(
        return_value=httpx.Response(200, json=DETAILED_FEE_BREAKDOWN_RESPONSE)
    )

    async with AsyncStellarFootprintClient(base_url=BASE) as client:
        breakdown = await client.cost_breakdown(cpu_insns="1000000", mem_bytes="204800")

    assert isinstance(breakdown, DetailedFeeBreakdown)
    assert breakdown.total_stroops == "5000"
    assert breakdown.total_xlm == "0.0005000"
    assert breakdown.breakdown.cpu_fee == "2500"
    assert route.calls[0].request.url.params["cpuInsns"] == "1000000"


@respx.mock
async def test_async_decode_defaults_to_transaction():
    route = respx.get(f"{BASE}/api/v1/decode").mock(
        return_value=httpx.Response(200, json=DECODE_RESPONSE)
    )

    async with AsyncStellarFootprintClient(base_url=BASE) as client:
        decoded = await client.decode(xdr="AAABBB")

    assert isinstance(decoded, DecodeResult)
    assert decoded.success is True
    assert decoded.type == XdrType.TRANSACTION
    assert route.calls[0].request.url.params["type"] == "transaction"


@respx.mock
async def test_async_diff():
    route = respx.post(f"{BASE}/api/v1/footprint/diff").mock(
        return_value=httpx.Response(200, json=DIFF_RESPONSE)
    )

    before = FootprintInput(read_only=["AAAA"], read_write=["BBBB"])
    after = FootprintInput(read_only=["AAAA", "CCCC"], read_write=["BBBB"])

    async with AsyncStellarFootprintClient(base_url=BASE) as client:
        diff = await client.diff(before=before, after=after)

    assert route.called
    assert json.loads(route.calls[0].request.content) == {
        "before": {"readOnly": ["AAAA"], "readWrite": ["BBBB"]},
        "after": {"readOnly": ["AAAA", "CCCC"], "readWrite": ["BBBB"]},
    }
    assert isinstance(diff, FootprintDiff)
    assert diff.added is not None
    assert diff.added.read_only == ["CCCC"]


@respx.mock
async def test_async_api_key_and_correlation_headers_forwarded():
    route = respx.post(f"{BASE}/api/v1/simulate").mock(
        return_value=httpx.Response(200, json=SIMULATE_RESPONSE)
    )

    async with AsyncStellarFootprintClient(
        base_url=BASE,
        api_key="async-key",
        request_id="req-async",
        locale="en-US",
    ) as client:
        await client.simulate(xdr="AAABBB")

    assert route.called
    request = route.calls[0].request
    assert request.headers.get("x-api-key") == "async-key"


@respx.mock
async def test_async_etag_conditional_caching_returns_cached_on_304():
    etag = '"async-etag-1"'
    route = respx.post(f"{BASE}/api/v1/simulate").mock(
        side_effect=[
            httpx.Response(200, json=SIMULATE_RESPONSE, headers={"ETag": etag}),
            httpx.Response(304, headers={"ETag": etag}),
        ]
    )

    async with AsyncStellarFootprintClient(base_url=BASE) as client:
        first = await client.simulate(xdr="AAABBB", network=Network.TESTNET)
        second = await client.simulate(xdr="AAABBB", network=Network.TESTNET)

    assert route.call_count == 2
    assert route.calls[0].request.headers.get("if-none-match") is None
    assert route.calls[1].request.headers.get("if-none-match") == etag
    assert second.cost is not None
    assert second.cost.cpu_insns == first.cost.cpu_insns


@respx.mock
async def test_async_etag_304_without_cache_raises():
    respx.post(f"{BASE}/api/v1/simulate").mock(
        return_value=httpx.Response(304)
    )

    async with AsyncStellarFootprintClient(base_url=BASE, etag_cache=False) as client:
        with pytest.raises(StellarFootprintError, match="304"):
            await client.simulate(xdr="AAABBB")
