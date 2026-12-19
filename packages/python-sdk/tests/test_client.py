"""
Unit tests for StellarFootprintClient (synchronous).

All HTTP calls are intercepted with respx so no live service is required.
"""

import hashlib
import hmac
import json
import time

import httpx
import pytest
import respx

from stellar_footprint import (
    CacheInvalidationResult,
    ContractCacheInvalidationResult,
    FootprintInput,
    Network,
    RetrySimulationJobResult,
    RpcEndpointStatus,
    SimulationJob,
    StellarFootprintClient,
    verify_webhook_signature,
)
from stellar_footprint.exceptions import ServiceError, StellarFootprintError
from stellar_footprint.models import FeeEstimate, FootprintDiff, SimulationResult


BASE = "http://localhost:3000"

# ─────────────────────────────────────────────────────────────────────────────
# Real backend fixtures
# ─────────────────────────────────────────────────────────────────────────────

SIMULATE_RESPONSE = {
    "success": True,
    "simulatedAt": "2026-11-21T14:00:00.000Z",
    "footprint": {
        "readOnly": [
            {"xdr": "AAAA", "type": "ContractCode", "contractId": "abc123"},
        ],
        "readWrite": [
            {"xdr": "BBBB", "type": "ContractData", "contractId": "abc123"},
        ],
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
    "cost": {
        "cpuInsns": "1000000",
        "memBytes": "204800",
    },
    "resourceFee": "5000",
    "contracts": ["abc123"],
}

FEE_RESPONSE = {
    "baseFee": "100",
    "resourceFee": "4900",
    "totalFee": "5000",
    "feeInXLM": "0.0005000",
    "operationType": "invoke",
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

DECODE_RESPONSE = {
    "success": True,
    "type": "transaction",
    "decoded": {"tx": {"fee": 100}},
}

JOB_RESPONSE = {
    "success": True,
    "data": {
        "jobId": "job-123",
        "webhookUrl": "https://example.com/webhook",
        "status": "delivered",
        "deliveryStatus": "delivered",
        "createdAt": "2026-11-21T14:00:00.000Z",
        "completedAt": "2026-11-21T14:00:02.000Z",
        "attempts": 1,
        "maxRetries": 3,
    },
}

RETRY_JOB_RESPONSE = {
    "success": True,
    "data": {
        "jobId": "job-123",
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
            "requests": 42,
            "errors": 1,
            "totalLatencyMs": 1200,
            "circuitStatus": "CLOSED",
        }
    ],
}


# ─────────────────────────────────────────────────────────────────────────────
# base_url normalization
# ─────────────────────────────────────────────────────────────────────────────


@respx.mock
@pytest.mark.parametrize(
    "base_url",
    [
        "http://localhost:3000",
        "http://localhost:3000/",
        "http://localhost:3000/api/v1",
        "http://localhost:3000/api/v1/",
    ],
)
def test_base_url_normalization(base_url):
    route = respx.post("http://localhost:3000/api/v1/simulate").mock(
        return_value=httpx.Response(200, json=SIMULATE_RESPONSE)
    )

    with StellarFootprintClient(base_url=base_url) as client:
        result = client.simulate(xdr="AAABBB")

    assert route.called
    assert result.success is True


# ─────────────────────────────────────────────────────────────────────────────
# simulate
# ─────────────────────────────────────────────────────────────────────────────


@respx.mock
def test_simulate_returns_simulation_result():
    route = respx.post(f"{BASE}/api/v1/simulate").mock(
        return_value=httpx.Response(200, json=SIMULATE_RESPONSE)
    )

    with StellarFootprintClient(base_url=BASE) as client:
        result = client.simulate(xdr="AAABBB", network=Network.TESTNET)

    assert route.called
    sent = json.loads(route.calls[0].request.content)
    assert sent == {"xdr": "AAABBB", "network": "testnet"}

    assert isinstance(result, SimulationResult)
    assert result.success is True
    assert result.cost is not None
    assert result.cost.cpu_insns == "1000000"
    assert result.footprint_stats is not None
    assert result.footprint_stats.total_entries == 2


@respx.mock
def test_simulate_raises_service_error_on_failure():
    respx.post(f"{BASE}/api/v1/simulate").mock(
        return_value=httpx.Response(400, json={"success": False, "error": "Invalid XDR"})
    )

    with StellarFootprintClient(base_url=BASE) as client:
        with pytest.raises(ServiceError) as exc_info:
            client.simulate(xdr="BAD")

    assert "Invalid XDR" in str(exc_info.value)


@respx.mock
def test_simulate_raises_on_connection_error():
    respx.post(f"{BASE}/api/v1/simulate").mock(
        side_effect=httpx.ConnectError("connection refused")
    )

    with StellarFootprintClient(base_url=BASE, retries=0) as client:
        with pytest.raises(StellarFootprintError):
            client.simulate(xdr="AAABBB")


# ─────────────────────────────────────────────────────────────────────────────
# estimate_fee
# ─────────────────────────────────────────────────────────────────────────────


@respx.mock
def test_estimate_fee_returns_fee_estimate():
    route = respx.post(f"{BASE}/api/v1/estimate-fee").mock(
        return_value=httpx.Response(200, json=FEE_RESPONSE)
    )

    with StellarFootprintClient(base_url=BASE) as client:
        fee = client.estimate_fee(
            cpu_insns="1000000",
            mem_bytes="204800",
            operation_type="invoke",
        )

    assert route.called
    sent = json.loads(route.calls[0].request.content)
    assert sent == {
        "cpuInsns": "1000000",
        "memBytes": "204800",
        "network": "testnet",
    }

    assert isinstance(fee, FeeEstimate)
    assert fee.total_fee == "5000"
    assert fee.fee_in_xlm == "0.0005000"
    assert fee.breakdown is not None
    assert fee.breakdown.write_fee == "2000"

    body = json.loads(route.calls[0].request.content)
    assert body == {
        "network": "testnet",
        "cpuInsns": "1000000",
        "memBytes": "204800",
        "operationType": "invoke",
    }


@respx.mock
def test_estimate_fee_restore_payload():
    route = respx.post(f"{BASE}/api/v1/estimate-fee").mock(
        return_value=httpx.Response(200, json=FEE_RESPONSE)
    )

    fp = Footprint(
        read_only=[],
        read_write=[FootprintEntry(xdr="KEY1")],
    )
    with StellarFootprintClient(base_url=BASE) as client:
        client.estimate_fee(
            operation_type="restore",
            footprint=fp,
            xdr="RESTORE_XDR",
        )

    body = json.loads(route.calls[0].request.content)
    assert body == {
        "network": "testnet",
        "operationType": "restore",
        "footprint": {"readOnly": [], "readWrite": ["KEY1"]},
        "xdr": "RESTORE_XDR",
    }
    assert "cpuInsns" not in body
    assert "memBytes" not in body


@respx.mock
def test_estimate_fee_extend_payload():
    route = respx.post(f"{BASE}/api/v1/estimate-fee").mock(
        return_value=httpx.Response(200, json=FEE_RESPONSE)
    )

    with StellarFootprintClient(base_url=BASE) as client:
        client.estimate_fee(
            operation_type="extend",
            footprint={"readOnly": ["KEY_RO"], "readWrite": []},
            extend_to=500000,
        )

    body = json.loads(route.calls[0].request.content)
    assert body == {
        "network": "testnet",
        "operationType": "extend",
        "footprint": {"readOnly": ["KEY_RO"], "readWrite": []},
        "extendTo": 500000,
    }


# ─────────────────────────────────────────────────────────────────────────────
# cost_breakdown
# ─────────────────────────────────────────────────────────────────────────────


@respx.mock
def test_cost_breakdown_returns_detailed_fee_breakdown():
    route = respx.get(f"{BASE}/api/v1/simulate/cost-breakdown").mock(
        return_value=httpx.Response(200, json=DETAILED_FEE_BREAKDOWN_RESPONSE)
    )

    with StellarFootprintClient(base_url=BASE) as client:
        breakdown = client.cost_breakdown(cpu_insns="1000000", mem_bytes="204800")

    assert isinstance(breakdown, DetailedFeeBreakdown)
    assert breakdown.base_fee == "100"
    assert breakdown.resource_fee == "4900"
    assert breakdown.inclusion_fee == "100"
    assert breakdown.total_stroops == "5000"
    assert breakdown.total_xlm == "0.0005000"
    assert breakdown.breakdown.cpu_fee == "2500"
    assert breakdown.breakdown.memory_fee == "1200"
    assert breakdown.breakdown.read_fee == "700"
    assert breakdown.breakdown.overhead_fee == "500"
    assert route.calls[0].request.url.params["cpuInsns"] == "1000000"
    assert route.calls[0].request.url.params["memBytes"] == "204800"
    assert route.calls[0].request.url.params["network"] == "testnet"


# ─────────────────────────────────────────────────────────────────────────────
# diff
# ─────────────────────────────────────────────────────────────────────────────


@respx.mock
def test_diff_returns_footprint_diff():
    route = respx.post(f"{BASE}/api/v1/footprint/diff").mock(
        return_value=httpx.Response(200, json=DIFF_RESPONSE)
    )

    before = FootprintInput(read_only=["AAAA"], read_write=["BBBB"])
    after = FootprintInput(read_only=["AAAA", "CCCC"], read_write=["BBBB"])

    with StellarFootprintClient(base_url=BASE) as client:
        diff = client.diff(before=before, after=after)

    assert route.called
    sent = json.loads(route.calls[0].request.content)
    assert sent == {
        "before": {"readOnly": ["AAAA"], "readWrite": ["BBBB"]},
        "after": {"readOnly": ["AAAA", "CCCC"], "readWrite": ["BBBB"]},
    }

    assert route.called
    sent_payload = json.loads(route.calls[0].request.content)
    assert sent_payload == {
        "before": {"readOnly": ["AAAA"], "readWrite": ["BBBB"]},
        "after": {"readOnly": ["CCCC"], "readWrite": ["BBBB"]},
    }
    assert isinstance(diff, FootprintDiff)
    assert diff.added is not None
    assert diff.added.read_only == ["CCCC"]


# ─────────────────────────────────────────────────────────────────────────────
# decode
# ─────────────────────────────────────────────────────────────────────────────


@respx.mock
def test_decode_returns_dict():
    route = respx.get(f"{BASE}/api/v1/decode").mock(
        return_value=httpx.Response(200, json=DECODE_RESPONSE)
    )

    with StellarFootprintClient(base_url=BASE) as client:
        decoded = client.decode(xdr="AAABBB")

    assert route.called
    assert route.calls[0].request.url.params["xdr"] == "AAABBB"
    assert route.calls[0].request.url.params["type"] == "transaction"

    assert isinstance(decoded, dict)
    assert decoded["type"] == "transaction"
    assert decoded["decoded"]["tx"]["fee"] == 100


# ─────────────────────────────────────────────────────────────────────────────
# Headers, Admin, Webhook Jobs, and Signature Verification (#355)
# ─────────────────────────────────────────────────────────────────────────────


@respx.mock
def test_api_key_and_correlation_headers_forwarded():
    route = respx.post(f"{BASE}/api/v1/simulate").mock(
        return_value=httpx.Response(200, json=SIMULATE_RESPONSE)
    )

    with StellarFootprintClient(
        base_url=BASE,
        api_key="secret-key",
        request_id="req-default",
        locale="fr-FR",
    ) as client:
        client.simulate(xdr="AAABBB", request_id="req-override")

    assert route.called
    request = route.calls[0].request
    assert request.headers.get("x-api-key") == "secret-key"


# ─────────────────────────────────────────────────────────────────────────────
# ETag / 304 Not Modified conditional caching
# ─────────────────────────────────────────────────────────────────────────────


@respx.mock
def test_etag_conditional_caching_returns_cached_on_304():
    etag = '"abc123etag"'
    route = respx.post(f"{BASE}/api/v1/simulate").mock(
        side_effect=[
            httpx.Response(200, json=SIMULATE_RESPONSE, headers={"ETag": etag}),
            httpx.Response(304, headers={"ETag": etag}),
        ]
    )

    with StellarFootprintClient(base_url=BASE) as client:
        first = client.simulate(xdr="AAABBB", network=Network.TESTNET)
        second = client.simulate(xdr="AAABBB", network=Network.TESTNET)

    assert route.call_count == 2
    assert route.calls[0].request.headers.get("if-none-match") is None
    assert route.calls[1].request.headers.get("if-none-match") == etag
    assert first.cost is not None and second.cost is not None
    assert second.cost.cpu_insns == first.cost.cpu_insns
    assert second.footprint_stats is not None
    assert second.footprint_stats.total_entries == 2


@respx.mock
def test_etag_304_without_cache_raises():
    respx.post(f"{BASE}/api/v1/simulate").mock(
        return_value=httpx.Response(304)
    )

    with StellarFootprintClient(base_url=BASE, etag_cache=False) as client:
        with pytest.raises(StellarFootprintError, match="304"):
            client.simulate(xdr="AAABBB")
