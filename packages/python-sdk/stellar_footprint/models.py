"""
Pydantic data models for the Stellar Footprint Engine Python SDK.

These models mirror the TypeScript interfaces defined in src/types.ts and
src/services/simulator.ts so that callers receive fully-typed objects rather
than raw dictionaries.
"""

from __future__ import annotations

from enum import Enum
from typing import Any, Dict, List, Literal, Optional, Union

from pydantic import BaseModel, Field


# ──────────────────────────────────────────────────────────────────────────────
# Enumerations
# ──────────────────────────────────────────────────────────────────────────────


class Network(str, Enum):
    """Stellar network identifiers accepted by the service."""

    TESTNET = "testnet"
    MAINNET = "mainnet"
    FUTURENET = "futurenet"


class StorageCategory(str, Enum):
    CONTRACT_CODE = "contractCode"
    CONTRACT_INSTANCE = "contractInstance"
    PERSISTENT_DATA = "persistentData"
    TEMPORARY_DATA = "temporaryData"


class ContractType(str, Enum):
    TOKEN = "token"
    SAC = "sac"
    UNKNOWN = "unknown"


class XdrType(str, Enum):
    """Supported XDR types for the ``/api/v1/decode`` endpoint."""

    TRANSACTION = "transaction"
    OPERATION = "operation"
    LEDGER_KEY = "ledger_key"
    AUTH_ENTRY = "auth_entry"


# ──────────────────────────────────────────────────────────────────────────────
# Sub-models
# ──────────────────────────────────────────────────────────────────────────────


class AssetInfo(BaseModel):
    """Stellar classic asset information surfaced for SAC contracts."""

    code: str
    issuer: Optional[str] = None


class TtlInfo(BaseModel):
    """Time-to-live information for a ledger entry."""

    live_until_ledger: Optional[int] = Field(None, alias="liveUntilLedger")
    expires_in_ledgers: Optional[int] = Field(None, alias="expiresInLedgers")
    requires_extension: Optional[bool] = Field(None, alias="requiresExtension")
    requires_restore: Optional[bool] = Field(None, alias="requiresRestore")

    model_config = {"populate_by_name": True}


class TtlExtensionRecommendation(BaseModel):
    """Suggested TTL extension for entries approaching expiry."""

    extend_to: int = Field(..., alias="extendTo")
    entries: List[str]
    restore_first: bool = Field(..., alias="restoreFirst")

    model_config = {"populate_by_name": True}


class StorageStats(BaseModel):
    count: int
    estimated_size_bytes: int = Field(..., alias="estimatedSizeBytes")
    read_only: List[str] = Field(..., alias="readOnly")
    read_write: List[str] = Field(..., alias="readWrite")

    model_config = {"populate_by_name": True}


class FootprintBreakdown(BaseModel):
    contract_code: Optional[StorageStats] = Field(None, alias="contractCode")
    contract_instance: Optional[StorageStats] = Field(None, alias="contractInstance")
    persistent_data: Optional[StorageStats] = Field(None, alias="persistentData")
    temporary_data: Optional[StorageStats] = Field(None, alias="temporaryData")

    model_config = {"populate_by_name": True}


class FootprintStats(BaseModel):
    read_only_count: int = Field(..., alias="readOnlyCount")
    read_write_count: int = Field(..., alias="readWriteCount")
    total_entries: int = Field(..., alias="totalEntries")
    read_only_size_bytes: int = Field(..., alias="readOnlySizeBytes")
    read_write_size_bytes: int = Field(..., alias="readWriteSizeBytes")
    estimated_size_bytes: int = Field(..., alias="estimatedSizeBytes")
    is_sac: bool = Field(..., alias="isSAC")
    asset_info: Optional[AssetInfo] = Field(None, alias="assetInfo")
    breakdown: Optional[FootprintBreakdown] = None

    model_config = {"populate_by_name": True}


class FootprintEntry(BaseModel):
    """A single ledger key in a transaction footprint."""

    xdr: str
    type: Optional[str] = None
    contract_id: Optional[str] = Field(None, alias="contractId")
    account_id: Optional[str] = Field(None, alias="accountId")
    durability: Optional[str] = None
    storage_type: Optional[str] = Field(None, alias="storageType")
    key_hash: Optional[str] = Field(None, alias="keyHash")
    is_sac: Optional[bool] = Field(None, alias="isSAC")
    asset_info: Optional[AssetInfo] = Field(None, alias="assetInfo")
    ttl_info: Optional[TtlInfo] = Field(None, alias="ttlInfo")

    model_config = {"populate_by_name": True}


class FootprintInput(BaseModel):
    """Raw footprint ledger key arrays."""

    read_only: List[str] = Field(default_factory=list, alias="readOnly")
    read_write: List[str] = Field(default_factory=list, alias="readWrite")

    model_config = {"populate_by_name": True}


class Footprint(BaseModel):
    read_only: List[FootprintEntry] = Field(default_factory=list, alias="readOnly")
    read_write: List[FootprintEntry] = Field(default_factory=list, alias="readWrite")
    breakdown: Optional[FootprintBreakdown] = None

    model_config = {"populate_by_name": True}


class InterfaceEstimation(BaseModel):
    """Heuristic interface classification for a contract invocation."""

    name: str
    basis: str


class ContractInvocation(BaseModel):
    contract_id: str = Field(..., alias="contractId")
    is_contract_creation: Optional[bool] = Field(None, alias="isContractCreation")
    function_name: str = Field(..., alias="functionName")
    args: List[str]
    arg_types: Optional[List[str]] = Field(None, alias="argTypes")
    interface_estimation: Optional[InterfaceEstimation] = Field(
        None, alias="interfaceEstimation"
    )

    model_config = {"populate_by_name": True}


class AuthorizationInvocation(BaseModel):
    """Recursive Soroban authorization invocation tree."""

    type: str
    invocation: Optional[ContractInvocation] = None
    authorization_level: str = Field(..., alias="authorizationLevel")
    sub_invocations: List[AuthorizationInvocation] = Field(
        default_factory=list, alias="subInvocations"
    )

    model_config = {"populate_by_name": True}


class AuthEntry(BaseModel):
    contract_id: str = Field(..., alias="contractId")
    function_name: str = Field(..., alias="functionName")
    xdr: str
    authorizer: Optional[str] = None
    credentials_type: Optional[str] = Field(None, alias="credentialsType")
    invocation_tree: Optional[AuthorizationInvocation] = Field(
        None, alias="invocationTree"
    )

    model_config = {"populate_by_name": True}


class SignerWeight(BaseModel):
    """Signer public key and weight from an account entry."""

    public_key: str = Field(..., alias="publicKey")
    weight: Optional[int] = None

    model_config = {"populate_by_name": True}


class SignerThresholdReport(BaseModel):
    """Per-authorization-tree signer weight and threshold comparison."""

    invocation_xdr: str = Field(..., alias="invocationXdr")
    account_id: str = Field(..., alias="accountId")
    authorization_level: str = Field(..., alias="authorizationLevel")
    signers: List[SignerWeight] = Field(default_factory=list)
    threshold_required: Optional[int] = Field(None, alias="thresholdRequired")
    total_weight: Optional[int] = Field(None, alias="totalWeight")
    is_sufficient: Optional[bool] = Field(None, alias="isSufficient")

    model_config = {"populate_by_name": True}


class ContractEvent(BaseModel):
    type: str
    contract_id: str = Field(..., alias="contractId")
    topics: List[str]
    data: str

    model_config = {"populate_by_name": True}


class SimulationCost(BaseModel):
    cpu_insns: str = Field(..., alias="cpuInsns")
    mem_bytes: str = Field(..., alias="memBytes")
    ttl_extension: Optional[TtlExtensionRecommendation] = Field(None, alias="ttlExtension")

    model_config = {"populate_by_name": True}


class SacContract(BaseModel):
    contract_id: str = Field(..., alias="contractId")
    is_sac: bool = Field(True, alias="isSAC")
    asset_info: Optional[AssetInfo] = Field(None, alias="assetInfo")

    model_config = {"populate_by_name": True}


# ──────────────────────────────────────────────────────────────────────────────
# Primary result types
# ──────────────────────────────────────────────────────────────────────────────


class SimulationResult(BaseModel):
    """
    Full simulation result returned by ``POST /api/v1/simulate``.

    Every field is optional because the service may omit them on failure or
    when they are not relevant to the transaction type.
    """

    success: bool
    simulated_at: Optional[str] = Field(None, alias="simulatedAt")
    upgraded_from_v0: Optional[bool] = Field(None, alias="upgradedFromV0")
    footprint: Optional[Footprint] = None
    contracts: Optional[List[str]] = None
    contract_type: Optional[ContractType] = Field(None, alias="contractType")
    is_sac: Optional[bool] = Field(None, alias="isSAC")
    asset_info: Optional[AssetInfo] = Field(None, alias="assetInfo")
    sac_contracts: Optional[List[SacContract]] = Field(None, alias="sacContracts")
    ttl: Optional[Dict[str, TtlInfo]] = None
    ttl_warnings: Optional[List[str]] = Field(None, alias="ttlWarnings")
    optimized: Optional[bool] = None
    raw_footprint: Optional[FootprintInput] = Field(None, alias="rawFootprint")
    footprint_stats: Optional[FootprintStats] = Field(None, alias="footprintStats")
    invocation: Optional[ContractInvocation] = None
    auth_entries: Optional[List[AuthEntry]] = Field(None, alias="authEntries")
    events: Optional[List[ContractEvent]] = None
    cost: Optional[SimulationCost] = None
    resource_fee: Optional[str] = Field(None, alias="resourceFee")
    error: Optional[str] = None
    code: Optional[str] = None
    contract_id: Optional[str] = Field(None, alias="contractId")
    required_signers: Optional[List[str]] = Field(None, alias="requiredSigners")
    threshold: Optional[int] = None
    signer_threshold_reports: Optional[List[SignerThresholdReport]] = Field(
        None, alias="signerThresholdReports"
    )
    operations: Optional[List[SimulationResult]] = None
    fee_bump: Optional[bool] = Field(None, alias="feeBump")
    diagnostic_events: Optional[List[str]] = Field(None, alias="diagnosticEvents")
    cache_hit: Optional[bool] = Field(None, alias="cacheHit")
    type: Optional[str] = None
    warnings: Optional[List[str]] = None
    accepted: Optional[bool] = None
    job_id: Optional[str] = Field(None, alias="jobId")
    status: Optional[str] = None

    model_config = {"populate_by_name": True}


class FeeBreakdownDetail(BaseModel):
    base_fee: str = Field(..., alias="baseFee")
    write_fee: str = Field(..., alias="writeFee")
    refundable_fee: str = Field(..., alias="refundableFee")
    other_resource_fee: str = Field(..., alias="otherResourceFee")

    model_config = {"populate_by_name": True}


class FeeEstimate(BaseModel):
    """
    Fee estimate returned by ``POST /api/v1/estimate-fee``.
    """

    base_fee: str = Field(..., alias="baseFee")
    resource_fee: str = Field(..., alias="resourceFee")
    total_fee: str = Field(..., alias="totalFee")
    fee_in_xlm: str = Field(..., alias="feeInXLM")
    operation_type: Optional[str] = Field(None, alias="operationType")
    breakdown: Optional[FeeBreakdownDetail] = None

    model_config = {"populate_by_name": True}


class CostBreakdownDetail(BaseModel):
    """Itemized resource fee breakdown returned by ``/api/v1/simulate/cost-breakdown``."""

    cpu_fee: str = Field(..., alias="cpuFee")
    memory_fee: str = Field(..., alias="memoryFee")
    read_fee: str = Field(..., alias="readFee")
    overhead_fee: str = Field(..., alias="overheadFee")

    model_config = {"populate_by_name": True}


class DetailedFeeBreakdown(BaseModel):
    """
    Detailed fee breakdown returned by ``GET /api/v1/simulate/cost-breakdown``.
    """

    base_fee: str = Field(..., alias="baseFee")
    resource_fee: str = Field(..., alias="resourceFee")
    inclusion_fee: str = Field(..., alias="inclusionFee")
    total_stroops: str = Field(..., alias="totalStroops")
    total_xlm: str = Field(..., alias="totalXlm")
    breakdown: CostBreakdownDetail

    model_config = {"populate_by_name": True}


class DecodeResult(BaseModel):
    """Decoded XDR result returned by ``GET /api/v1/decode``."""

    success: bool
    type: XdrType
    decoded: Optional[Any] = None
    error: Optional[str] = None


class FootprintDiff(BaseModel):
    """
    Result of comparing two transaction footprints via
    ``POST /api/v1/footprint/diff``.
    """

    added: Optional[FootprintInput] = None
    removed: Optional[FootprintInput] = None
    unchanged: Optional[FootprintInput] = None


class SimulationJob(BaseModel):
    """Status of an async webhook simulation job."""

    job_id: str = Field(..., alias="jobId")
    webhook_url: str = Field(..., alias="webhookUrl")
    status: str
    delivery_status: str = Field(..., alias="deliveryStatus")
    created_at: str = Field(..., alias="createdAt")
    completed_at: Optional[str] = Field(None, alias="completedAt")
    attempts: int
    max_retries: int = Field(..., alias="maxRetries")
    error_message: Optional[str] = Field(None, alias="errorMessage")
    next_retry_at: Optional[str] = Field(None, alias="nextRetryAt")
    result: Optional[SimulationResult] = None

    model_config = {"populate_by_name": True}


class RetrySimulationJobResult(BaseModel):
    """Result of retrying a dead-lettered webhook simulation job."""

    job_id: str = Field(..., alias="jobId")
    status: str
    delivery_status: str = Field(..., alias="deliveryStatus")
    message: str

    model_config = {"populate_by_name": True}


class CacheInvalidationResult(BaseModel):
    """Result of flushing the entire cache via ``DELETE /api/v1/cache``."""

    message: str
    backend: str


class ContractCacheInvalidationResult(BaseModel):
    """Result of invalidating cache entries for a contract."""

    success: bool
    purged_keys_count: int = Field(..., alias="purgedKeysCount")

    model_config = {"populate_by_name": True}


class RpcEndpointStatus(BaseModel):
    """Live RPC endpoint pool stats and circuit breaker state."""

    network: str
    url: str
    requests: int
    errors: int
    total_latency_ms: Optional[int] = Field(None, alias="totalLatencyMs")
    avg_latency_ms: Optional[float] = Field(None, alias="avgLatencyMs")
    circuit_status: str = Field(..., alias="circuitStatus")

    model_config = {"populate_by_name": True}


class ServiceResponse(BaseModel):
    """
    Envelope wrapping all API responses:
    ``{ success: bool, data?: T, error?: string }``
    """

    success: bool
    data: Optional[Any] = None
    error: Optional[str] = None


AuthorizationInvocation.model_rebuild()
SimulationResult.model_rebuild()

# Re-export for convenience
__all__ = [
    "Network",
    "StorageCategory",
    "ContractType",
    "XdrType",
    "AssetInfo",
    "TtlInfo",
    "TtlExtensionRecommendation",
    "StorageStats",
    "FootprintBreakdown",
    "FootprintStats",
    "FootprintEntry",
    "FootprintInput",
    "Footprint",
    "InterfaceEstimation",
    "ContractInvocation",
    "AuthorizationInvocation",
    "AuthEntry",
    "SignerWeight",
    "SignerThresholdReport",
    "ContractEvent",
    "SimulationCost",
    "SacContract",
    "SimulationResult",
    "FeeBreakdownDetail",
    "FeeEstimate",
    "CostBreakdownDetail",
    "DetailedFeeBreakdown",
    "DecodeResult",
    "FootprintDiff",
    "SimulationJob",
    "RetrySimulationJobResult",
    "CacheInvalidationResult",
    "ContractCacheInvalidationResult",
    "RpcEndpointStatus",
    "ServiceResponse",
]
