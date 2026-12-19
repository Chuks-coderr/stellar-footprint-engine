import { Network, getNetworkConfig, getRpcServer } from "@config/stellar";
import * as StellarSdk from "@stellar/stellar-sdk";

import { calculateFootprintStats } from "./footprintExtractor";
import {
  parseFootprint,
  parseContractInvocation,
  hasContractCreationInstance,
  detectTokenContract,
  mergeFootprints,
  detectSacContracts,
  type FootprintEntry,
  type ContractType,
  type LedgerKeyCache,
} from "./footprintParser";
import { env } from "../config/env";
// import { calculateResourceFee } from "./feeEstimator"; // unused
import {
  ERROR_MESSAGES,
  ErrorCode,
  isSorobanOperation,
  SIMULATION_CACHE_TTL_MS,
  TTL_WARNING_THRESHOLD_LEDGERS,
  TTL_EXTENSION_SAFETY_LEDGERS,
} from "../constants";
import metrics from "../middleware/metrics";
import { buildCacheKey, getCache } from "../services/cache";
import { getLatestLedger } from "../services/networkStatus";
import { withSpan } from "../tracing";
import { getRpcUrls, hedgedSimulate, simulateViaRpc } from "./rpcClient";
import {
  AssetInfo,
  FootprintBreakdown,
  FootprintStats,
  SacContract,
  AuthEntry,
  ContractEvent,
  ContractInvocation,
  TtlInfo,
  TtlExtensionRecommendation,
  DryRunResult,
  AuthorizationInvocation,
  AuthorizationLevel,
  SignerThresholdReport,
} from "../types";
import { isAbortError } from "../utils/abortError";
import { rpcCircuitBreaker } from "../utils/circuitBreaker";
import { isTransientError, RPC_MAX_RETRIES, withRetry } from "../utils/retry";
import {
  sanitizeRpcError,
  type SanitizedRpcError,
} from "../utils/rpcErrorSanitizer";
import { singleflight } from "../utils/singleflight";

/** Maximum ledger drift before a cached simulation is treated as stale. */
const MAX_LEDGER_DRIFT = parseInt(process.env.MAX_LEDGER_DRIFT ?? "1", 10) || 1;

/** Match TTL records by ledger key hash, never by RPC response position. */
function isTtlKey(key: StellarSdk.xdr.LedgerKey): boolean {
  return (
    key.type === "contractCode" ||
    (key.type === "contractData" &&
      (key.contractData.durability.name === "persistent" ||
        key.contractData.durability.name === "temporary"))
  );
}

/** Temporary entries are deleted permanently on expiry and cannot be restored. */
function isRestorableKey(key: StellarSdk.xdr.LedgerKey): boolean {
  return !(
    key.type === "contractData" &&
    key.contractData.durability.name === "temporary"
  );
}

function decodeLedgerKey(
  raw: string,
  keyCache?: LedgerKeyCache,
): StellarSdk.xdr.LedgerKey {
  const cached = keyCache?.get(raw);
  if (cached) return cached;
  return StellarSdk.xdr.LedgerKey.fromXDR(raw, "base64");
}

async function fetchTtlInfo(
  server: StellarSdk.rpc.Server,
  footprintEntries: string[],
  response: StellarSdk.rpc.Api.SimulateTransactionSuccessResponse,
  network: Network,
  keyCache?: LedgerKeyCache,
): Promise<Record<string, TtlInfo>> {
  const keys = [...new Set(footprintEntries)].map((value) =>
    decodeLedgerKey(value, keyCache),
  );
  const touched = new Set(footprintEntries);
  const ttlMap: Record<string, TtlInfo> = {};
  const restorable = new Map(
    keys.map((key) => [key.toXDR("base64"), isRestorableKey(key)]),
  );
  const byHash = new Map(
    keys
      .filter(isTtlKey)
      .map((key) => [
        Buffer.from(StellarSdk.hash(key.toXDR())).toString("hex"),
        key.toXDR("base64"),
      ]),
  );
  const record = (key: string, liveUntilLedger: number) => {
    const expiresInLedgers = liveUntilLedger - response.latestLedger;
    ttlMap[key] = {
      liveUntilLedger,
      expiresInLedgers,
      requiresExtension: expiresInLedgers < TTL_EXTENSION_SAFETY_LEDGERS,
      requiresRestore: expiresInLedgers < 0 && (restorable.get(key) ?? true),
    };
  };
  for (const change of response.stateChanges ?? []) {
    const data = (change.before ?? change.after)?.data;
    if (data?.type === "ttl") {
      const ttl = data.ttl;
      const key = byHash.get(
        Buffer.from(ttl.keyHash.toBytes()).toString("hex"),
      );
      if (key) record(key, ttl.liveUntilLedgerSeq);
    }
  }
  const missing = keys.filter(
    (key) => isTtlKey(key) && !ttlMap[key.toXDR("base64")],
  );
  try {
    for (let offset = 0; offset < missing.length; offset += 200) {
      const lookup = await rpcCircuitBreaker
        .get(network)
        .call(() =>
          server.getLedgerEntries(...missing.slice(offset, offset + 200)),
        );
      for (const entry of lookup.entries) {
        const key = entry.key.toXDR("base64");
        if (touched.has(key) && entry.liveUntilLedgerSeq !== undefined)
          record(key, entry.liveUntilLedgerSeq);
      }
    }
  } catch {
    metrics.recordRpcError(network, "fetch_ttl_failure");
  }
  if (StellarSdk.rpc.Api.isSimulationRestore(response)) {
    const restored =
      response.restorePreamble.transactionData.build().resources.footprint;
    for (const key of [...restored.readOnly, ...restored.readWrite]) {
      const value = key.toXDR("base64");
      if (isTtlKey(key) && touched.has(value)) {
        ttlMap[value] = {
          ...(ttlMap[value] ?? {
            liveUntilLedger: null,
            expiresInLedgers: null,
          }),
          requiresRestore: restorable.get(value) ?? true,
          requiresExtension: true,
        };
      }
    }
  }
  for (const key of keys.filter(isTtlKey)) {
    const encoded = key.toXDR("base64");
    ttlMap[encoded] ??= { liveUntilLedger: null, expiresInLedgers: null };
  }
  return ttlMap;
}

function buildTtlWarnings(ttl: Record<string, TtlInfo>): string[] {
  return Object.entries(ttl)
    .filter(
      ([, info]) =>
        info.requiresRestore ||
        (info.expiresInLedgers !== null &&
          info.expiresInLedgers < TTL_WARNING_THRESHOLD_LEDGERS),
    )
    .map(([key, info]) =>
      info.requiresRestore
        ? `Footprint entry ${key} is archived; restore it before extending its TTL.`
        : `Footprint entry ${key} expires in ${info.expiresInLedgers} ledgers; extend its TTL to at least ${TTL_WARNING_THRESHOLD_LEDGERS} ledgers.`,
    );
}

function recommendTtlExtension(
  ttl: Record<string, TtlInfo>,
): TtlExtensionRecommendation | undefined {
  const entries = Object.keys(ttl).filter(
    (key) =>
      ttl[key].requiresRestore ||
      (ttl[key].expiresInLedgers !== null &&
        ttl[key].expiresInLedgers < TTL_WARNING_THRESHOLD_LEDGERS),
  );
  if (!entries.length) return undefined;
  return {
    extendTo: Math.max(
      TTL_WARNING_THRESHOLD_LEDGERS,
      TTL_EXTENSION_SAFETY_LEDGERS,
    ),
    entries,
    restoreFirst: entries.some((key) => ttl[key].requiresRestore),
  };
}

function buildLedgerSequenceWarning(
  ledgerSequence: number | undefined,
  latestLedger: number | undefined,
): string | undefined {
  if (ledgerSequence === undefined) return undefined;
  if (latestLedger === undefined) {
    return `ledgerSequence ${ledgerSequence} cannot be enforced: Soroban RPC simulates against the latest ledger.`;
  }
  return `ledgerSequence ${ledgerSequence} cannot be enforced: Soroban RPC simulated against latest ledger ${latestLedger}.`;
}

/**
 * Extract authorization entries from simulation response
 */
function _extractAuthEntries(
  auth: StellarSdk.xdr.SorobanAuthorizationEntry[],
): AuthEntry[] {
  return auth.map((entry) => {
    return {
      contractId: "",
      functionName: "",
      xdr: entry.toXDR("base64"),
    };
  });
}

/**
 * Extract contract events from simulation response
 */
function _extractEvents(
  response: StellarSdk.rpc.Api.SimulateTransactionResponse,
): ContractEvent[] {
  const events =
    (response.events as unknown as StellarSdk.xdr.DiagnosticEvent[]) ?? [];

  return events.map((event: unknown) => {
    const e = event as {
      type?: () => { name?: string };
      contractId?: () => Buffer;
    };
    return {
      type: e.type?.()?.name || "unknown",
      contractId: e.contractId?.()?.toString("hex") || "",
      topics: [],
      data: "",
    };
  });
}

/**
 * Extract required signers from auth entries.
 */

/**
 * Result of a transaction simulation
 */
export interface SimulateResult {
  success: boolean;
  simulatedAt?: string;
  upgradedFromV0?: boolean;
  footprint?: {
    readOnly: FootprintEntry[];
    readWrite: FootprintEntry[];
    breakdown?: FootprintBreakdown;
  };
  contracts?: string[];
  contractType?: ContractType;
  isSAC?: boolean;
  assetInfo?: AssetInfo;
  sacContracts?: SacContract[];
  ttl?: Record<string, TtlInfo>;
  ttlWarnings?: string[];
  optimized?: boolean;
  rawFootprint?: {
    readOnly: string[];
    readWrite: string[];
  };
  footprintStats?: FootprintStats;
  invocation?: ContractInvocation;
  authEntries?: AuthEntry[];
  events?: ContractEvent[];
  cost?: {
    cpuInsns: string;
    memBytes: string;
    ttlExtension?: TtlExtensionRecommendation;
  };
  resourceFee?: string;
  error?: string;
  code?: ErrorCode;
  contractId?: string;
  raw?: StellarSdk.rpc.Api.SimulateTransactionResponse;
  requiredSigners?: string[];
  threshold?: number;
  signerThresholdReports?: SignerThresholdReport[];
  operations?: SimulateResult[];
  feeBump?: boolean;
  diagnosticEvents?: string[];
  cacheHit?: boolean;
  type?: string;
  warnings?: string[];
  /** The ledger sequence at which this result was simulated (for ledger-drift invalidation). */
  cachedAtLedger?: number;
  // Resource limit exceeded fields
  remediation?: string;
  resourceExceeded?: "cpu_instructions" | "memory_bytes" | "footprint_entries";
}

/**
 * Common processing for a single simulation result
 */
async function _processSimulationResult(
  server: StellarSdk.rpc.Server,
  transactionData: StellarSdk.xdr.SorobanTransactionData,
  cost: { cpuInsns: string; memBytes: string } | undefined,
  response: StellarSdk.rpc.Api.SimulateTransactionSuccessResponse,
  tx: StellarSdk.Transaction,
  network: Network = "testnet",
): Promise<Partial<SimulateResult>> {
  const footprintXdr = transactionData.resources.footprint;
  const keyCache = new Map<string, StellarSdk.xdr.LedgerKey>();
  for (const key of [...footprintXdr.readOnly, ...footprintXdr.readWrite]) {
    keyCache.set(key.toXDR("base64"), key);
  }
  const rawFootprint = {
    readOnly: footprintXdr.readOnly.map((e) => e.toXDR("base64")),
    readWrite: footprintXdr.readWrite.map((e) => e.toXDR("base64")),
  };

  const merged = await withSpan("footprint.optimize", () =>
    mergeFootprints([rawFootprint]),
  );
  const { networkPassphrase } = getNetworkConfig(network);
  const initial = await withSpan("xdr.parseFootprint", () =>
    parseFootprint(merged, networkPassphrase, [], keyCache),
  );
  const sacContracts = await detectSacContracts(
    [...initial.readOnly, ...initial.readWrite],
    server,
    networkPassphrase,
    keyCache,
  );
  const parsed = await withSpan("xdr.parseFootprint", () =>
    parseFootprint(merged, networkPassphrase, sacContracts, keyCache),
  );
  const optimized =
    merged.readOnly.length + merged.readWrite.length <
    rawFootprint.readOnly.length + rawFootprint.readWrite.length;

  const allXdrEntries = [...rawFootprint.readOnly, ...rawFootprint.readWrite];
  const contracts = parsed.contracts;

  const [ttl, contractType, accounts] = await Promise.all([
    fetchTtlInfo(server, allXdrEntries, response, network, keyCache),
    parsed.isSAC
      ? Promise.resolve<ContractType>("sac")
      : contracts.length > 0
        ? detectTokenContract(contracts[0], server, networkPassphrase)
        : Promise.resolve<ContractType>("unknown"),
    fetchTouchedAccounts(server, allXdrEntries, response, network, keyCache),
  ]);

  const auth = simulationAuth(response, tx);
  const authorization = extractRequiredSigners(auth, invocationSource(tx));
  const signerThresholdReports = buildThresholdReports(
    auth,
    tx,
    accounts,
    networkPassphrase,
    response.latestLedger,
  );
  const invocationOp = tx.operations.find(
    (op) => op.type === "invokeHostFunction",
  );
  const invocation =
    invocationOp?.type === "invokeHostFunction"
      ? invocationOp.func.type === "hostFunctionTypeInvokeContract"
        ? describeInvocation(invocationOp.func.invokeContract)
        : parseContractInvocation(invocationOp.func, networkPassphrase)
      : undefined;

  if (
    invocation?.isContractCreation &&
    !hasContractCreationInstance(invocation, rawFootprint.readWrite)
  ) {
    return {
      success: false,
      error:
        "Contract creation simulation is missing the writable contract instance key.",
      code: ErrorCode.SIMULATION_DATA_MISSING,
      invocation,
      raw: response,
    };
  }

  const footprintStats = calculateFootprintStats(
    merged.readOnly,
    merged.readWrite,
    parsed,
    keyCache,
  );

  return {
    success: true,
    footprint: {
      readOnly: parsed.readOnly.map((entry) => ({
        ...entry,
        ttlInfo: ttl[entry.xdr],
      })),
      readWrite: parsed.readWrite.map((entry) => ({
        ...entry,
        ttlInfo: ttl[entry.xdr],
      })),
      breakdown: parsed.breakdown,
    },
    invocation,
    contractId: invocation?.isContractCreation
      ? invocation.contractId
      : undefined,
    contracts,
    contractType,
    isSAC: parsed.isSAC,
    assetInfo: parsed.assetInfo,
    sacContracts: parsed.sacContracts,
    ttl,
    optimized,
    rawFootprint,
    footprintStats,
    cost: {
      cpuInsns: cost?.cpuInsns ?? "0",
      memBytes: cost?.memBytes ?? "0",
    },
    ...authorization,
    signerThresholdReports,
  };
}

/**
 * Simulate a Soroban transaction and extract its footprint
 */
export async function simulateTransaction(
  xdr: string,
  network: Network = "testnet",
  signal?: AbortSignal,
  ledgerSequence?: number,
  maxLedgerAge?: number,
): Promise<SimulateResult> {
  const cache = getCache();
  const cacheKey = buildCacheKey({ xdr, network, ledgerSequence });

  const cached = await withSpan(
    "cache.get",
    () => cache.get<SimulateResult>(cacheKey),
    { "cache.key": cacheKey, "cache.backend": cache.backend },
  );
  const cacheTier = cache.backend === "memory" ? "memory" : "redis";
  if (cached) {
    const effectiveMaxLedgerAge = maxLedgerAge ?? MAX_LEDGER_DRIFT;
    let currentLedger: number | undefined;
    try {
      currentLedger = await getLatestLedger(network);
    } catch {
      metrics.recordCacheHit("simulation", cacheTier);
      return { ...cached, cacheHit: true };
    }
    if (
      cached.cachedAtLedger !== undefined &&
      currentLedger - cached.cachedAtLedger > effectiveMaxLedgerAge
    ) {
      await cache.delete(cacheKey);
      metrics.recordCacheMiss("simulation", cacheTier);
    } else {
      metrics.recordCacheHit("simulation", cacheTier);
      return { ...cached, cacheHit: true };
    }
  } else {
    metrics.recordCacheMiss("simulation", cacheTier);
  }

  const result = await singleflight.do<SimulateResult>(
    cacheKey,
    async (sharedSignal) => {
      // getNetworkConfig and getRpcServer are called inside the try block so that
      // synchronous throws (e.g. missing RPC URL) are caught by the caller's
      // error handler rather than propagating as unhandled rejections.
      let server: StellarSdk.rpc.Server;
      let networkPassphrase: string;
      let tx: StellarSdk.Transaction | StellarSdk.FeeBumpTransaction;

      let upgradedFromV0 = false;

      try {
        ({ networkPassphrase } = getNetworkConfig(network));
        server = getRpcServer(network);
        tx = StellarSdk.TransactionBuilder.fromXDR(xdr, networkPassphrase);
      } catch (err) {
        throw err;
      }

      // Upgrade v0 envelopes to v1 before simulation
      if (
        !(tx instanceof StellarSdk.FeeBumpTransaction) &&
        tx.toEnvelope().type === "envelopeTypeTxV0"
      ) {
        tx = StellarSdk.TransactionBuilder.cloneFrom(
          tx as StellarSdk.Transaction,
        ).build();
        upgradedFromV0 = true;
      }

      if (tx instanceof StellarSdk.FeeBumpTransaction) {
        const innerTx = tx.innerTransaction;
        const innerXdr = innerTx.toXDR();
        const inner = await simulateTransaction(
          innerXdr,
          network,
          sharedSignal,
          ledgerSequence,
          maxLedgerAge,
        );
        const { cacheHit: _cacheHit, ...innerResult } = inner;
        return { ...innerResult, feeBump: true };
      }

      // Reject non-Soroban and multi-operation envelopes before hitting the RPC
      const operations = (tx as StellarSdk.Transaction).operations;
      const sorobanOps = operations.filter((op) => isSorobanOperation(op.type));
      if (sorobanOps.length === 0) {
        return {
          success: false,
          type: "invalid_transaction" as const,
          error: ERROR_MESSAGES.TRANSACTION_MISSING_SOROBAN_OPERATION,
          code: ErrorCode.TRANSACTION_MISSING_SOROBAN_OPERATION,
        };
      }
      if (operations.length !== 1 || sorobanOps.length !== 1) {
        return {
          success: false,
          type: "invalid_transaction" as const,
          error: `${ERROR_MESSAGES.INVALID_OPERATION_COUNT}; received ${operations.length} operation(s).`,
          code: ErrorCode.INVALID_OPERATION_COUNT,
        };
      }

      // Hedging only pays off with a second endpoint to speculate against.
      const poolUrls = getRpcUrls(network);
      const hedge = poolUrls.length > 1;
      const simulate = () =>
        withSpan(
          "rpc.simulateTransaction",
          () =>
            hedge
              ? hedgedSimulate(tx, network, {
                  signal: sharedSignal,
                  ledgerSequence,
                })
              : simulateViaRpc(tx, network, {
                  signal: sharedSignal,
                  ledgerSequence,
                }),
          { "stellar.network": network },
        );

      let response;
      try {
        response = await withRetry(
          () => rpcCircuitBreaker.call(simulate, network),
          `simulateTransaction:${network}`,
          // rpcClient already retries across the endpoint pool; a second retry
          // loop would multiply attempts against a degraded network.
          poolUrls.length > 0 ? 0 : RPC_MAX_RETRIES,
          { isRetryable: (err) => !isAbortError(err) && isTransientError(err) },
        );
      } catch (err) {
        metrics.recordRpcError(network, "simulate_transaction_failure");
        throw err;
      }

      if (StellarSdk.rpc.Api.isSimulationError(response)) {
        const sanitized: SanitizedRpcError = sanitizeRpcError(response.error);
        let errorCode = ErrorCode.RPC_SIMULATION_ERROR;
        if (sanitized.resourceExceeded) {
          errorCode = ErrorCode.RESOURCE_LIMIT_EXCEEDED;
        }
        return {
          success: false,
          type: "simulation_error" as const,
          error: sanitized.message,
          remediation: sanitized.remediation,
          resourceExceeded: sanitized.resourceExceeded,
          code: errorCode,
          raw: response,
        };
      }

      if (StellarSdk.rpc.Api.isSimulationRestore(response)) {
        const data = response.transactionData.build().resources.footprint;
        const restoreData =
          response.restorePreamble.transactionData.build().resources.footprint;
        const keys = [
          ...data.readOnly,
          ...data.readWrite,
          ...restoreData.readOnly,
          ...restoreData.readWrite,
        ];
        const ttl = await fetchTtlInfo(
          server,
          [...new Set(keys.map((key) => key.toXDR("base64")))],
          response,
          network,
        );
        const ttlWarnings = buildTtlWarnings(ttl);
        return {
          success: false,
          type: "restoration_required",
          error:
            "Transaction requires ledger entry restoration before simulation.",
          code: ErrorCode.SIMULATION_RESTORE_REQUIRED,
          ttl,
          ttlWarnings,
          warnings: ttlWarnings,
          cost: {
            cpuInsns: "0",
            memBytes: "0",
            ttlExtension: recommendTtlExtension(ttl),
          },
          raw: response,
        };
      }

      if (!response.transactionData) {
        return {
          success: false,
          error:
            "Simulation succeeded but transactionData is missing; cannot extract footprint.",
          code: ErrorCode.SIMULATION_DATA_MISSING,
          raw: response,
        };
      }
      const responseCost = (
        response as StellarSdk.rpc.Api.SimulateTransactionSuccessResponse & {
          cost?: { cpuInsns: string; memBytes: string };
        }
      ).cost;
      const processed = await _processSimulationResult(
        server,
        response.transactionData.build(),
        responseCost,
        response,
        tx,
        network,
      );
      if (processed.success === false) {
        return processed as SimulateResult;
      }
      const ttl = processed.ttl ?? {};
      const ttlWarnings = buildTtlWarnings(ttl);
      const ledgerWarning = buildLedgerSequenceWarning(
        ledgerSequence,
        response.latestLedger,
      );
      const ttlExtension = recommendTtlExtension(ttl);
      return {
        ...processed,
        success: true,
        cost: {
          cpuInsns: responseCost?.cpuInsns ?? "0",
          memBytes: responseCost?.memBytes ?? "0",
          ...(ttlExtension ? { ttlExtension } : {}),
        },
        ttlWarnings,
        warnings: [...ttlWarnings, ...(ledgerWarning ? [ledgerWarning] : [])],
        raw: response,
        upgradedFromV0: upgradedFromV0 || undefined,
        diagnosticEvents: (response.events ?? []).map((event) =>
          event.toXDR("base64"),
        ),
      };
    },
    signal,
  );

  // Only successful simulations are cacheable: a failure such as
  // SIMULATION_RESTORE_REQUIRED is tied to the ledger it was observed at and
  // would otherwise be replayed for the whole TTL after the entry is restored.
  if (!result.success) {
    return result;
  }

  let cachedAtLedger: number | undefined;
  try {
    cachedAtLedger = await getLatestLedger(network);
  } catch {
    // ignore — cache without ledger tag
  }

  const { cacheHit: _cacheHit, ...cacheable } = result;
  const entry =
    cachedAtLedger === undefined ? cacheable : { ...cacheable, cachedAtLedger };
  const cacheTtlMs = parseInt(process.env.CACHE_TTL_MS || "60000", 10);
  await withSpan("cache.set", () => cache.set(cacheKey, entry, cacheTtlMs), {
    "cache.key": cacheKey,
    "cache.backend": cache.backend,
  });

  return cachedAtLedger === undefined ? result : { ...result, cachedAtLedger };
}

export function simulateDryRun(
  xdr: string,
  network: Network = "testnet",
): DryRunResult {
  const networkPassphrase =
    network === "mainnet"
      ? StellarSdk.Networks.PUBLIC
      : network === "futurenet"
        ? StellarSdk.Networks.FUTURENET
        : StellarSdk.Networks.TESTNET;
  const parsed = StellarSdk.TransactionBuilder.fromXDR(xdr, networkPassphrase);
  const inner =
    parsed instanceof StellarSdk.FeeBumpTransaction
      ? parsed.innerTransaction
      : parsed;
  const operations = inner.operations.map((op) => ({
    type: op.type,
    source: op.source ?? null,
    invocation:
      op.type === "invokeHostFunction" && op.func
        ? op.func.type === "hostFunctionTypeInvokeContract"
          ? describeInvocation(op.func.invokeContract)
          : parseContractInvocation(op.func, networkPassphrase)
        : undefined,
    authEntries:
      op.type === "invokeHostFunction"
        ? _extractAuthEntries(op.auth ?? [])
        : undefined,
    requiredSigners:
      op.type === "invokeHostFunction"
        ? extractRequiredSigners(op.auth ?? [], op.source ?? inner.source)
            .requiredSigners
        : undefined,
  }));
  return {
    dryRun: true,
    network,
    sourceAccount: inner.source,
    sequence: inner.sequence,
    operationCount: operations.length,
    operations,
  };
}

/** ScVal maps retain their key types and wide integers never pass through Number. */
function formatScVal(value: StellarSdk.xdr.ScVal): string {
  switch (value.type) {
    case "scvVec":
      return `[${(value.vec ?? []).map(formatScVal).join(", ")}]`;
    case "scvMap":
      return `{${(value.map ?? []).map((entry) => `${formatScVal(entry.key)}: ${formatScVal(entry.val)}`).join(", ")}}`;
    case "scvAddress":
      return StellarSdk.Address.fromScAddress(value.address).toString();
    case "scvSymbol":
      return value.sym.toString();
    case "scvString":
      return JSON.stringify(value.str.toString());
    case "scvBytes":
      return `0x${Buffer.from(value.bytes.toBytes()).toString("hex")}`;
    default: {
      try {
        const native: unknown = StellarSdk.scValToNative(value);
        return typeof native === "bigint"
          ? native.toString()
          : JSON.stringify(native);
      } catch {
        return value.toXDR("base64");
      }
    }
  }
}

function describeInvocation(
  args: StellarSdk.xdr.InvokeContractArgs,
): ContractInvocation {
  const functionName = args.functionName.toString();
  const types = args.args.map((arg) => arg.type);
  const tokenSignatures: Record<string, string[]> = {
    transfer: ["scvAddress", "scvAddress", "scvI128"],
    balance: ["scvAddress"],
    approve: ["scvAddress", "scvAddress", "scvI128", "scvU32"],
    transfer_from: ["scvAddress", "scvAddress", "scvAddress", "scvI128"],
    allowance: ["scvAddress", "scvAddress"],
    burn: ["scvAddress", "scvI128"],
    burn_from: ["scvAddress", "scvAddress", "scvI128"],
  };
  const oracleSignatures: Record<string, string[]> = {
    lastprice: ["scvVec"],
    price: ["scvVec", "scvU64"],
    prices: ["scvVec", "scvU32"],
    resolution: [],
    base: [],
    assets: [],
  };
  const matches = (signature: string[] | undefined) =>
    signature !== undefined &&
    signature.length === types.length &&
    signature.every((type, index) => types[index] === type);
  const name = matches(tokenSignatures[functionName])
    ? "SEP-41"
    : matches(oracleSignatures[functionName])
      ? "SEP-40"
      : ["propose", "vote", "execute", "cancel", "queue"].includes(functionName)
        ? "DAO governance"
        : "unknown";
  return {
    contractId: StellarSdk.Address.fromScAddress(
      args.contractAddress,
    ).toString(),
    functionName,
    args: args.args.map(formatScVal),
    argTypes: types,
    interfaceEstimation: { name, basis: "function name and argument types" },
  };
}

const ADMIN_FUNCTIONS = new Set([
  "set_admin",
  "set_authority",
  "set_thresholds",
  "upgrade",
  "mint",
  "clawback",
]);

function describeAuthTree(
  node: StellarSdk.xdr.SorobanAuthorizedInvocation,
): AuthorizationInvocation {
  const fn = node.function;
  const invocation =
    fn.type === "sorobanAuthorizedFunctionTypeContractFn"
      ? describeInvocation(fn.contractFn)
      : undefined;
  const subInvocations = node.subInvocations.map(describeAuthTree);
  const authorizationLevel =
    !invocation ||
    ADMIN_FUNCTIONS.has(invocation.functionName) ||
    subInvocations.some((child) => child.authorizationLevel === "admin")
      ? "admin"
      : "payment";
  return { type: fn.type, invocation, authorizationLevel, subInvocations };
}

function addressCredentials(
  credentials: StellarSdk.xdr.SorobanCredentials,
): StellarSdk.xdr.SorobanAddressCredentials | undefined {
  switch (credentials.type) {
    case "sorobanCredentialsAddress":
      return credentials.address;
    case "sorobanCredentialsAddressV2":
      return credentials.addressV2;
    case "sorobanCredentialsAddressWithDelegates":
      return credentials.addressWithDelegates.addressCredentials;
    default:
      return undefined;
  }
}

function authorizer(
  entry: StellarSdk.xdr.SorobanAuthorizationEntry,
  source: string,
): string {
  const credentials = addressCredentials(entry.credentials);
  return credentials
    ? StellarSdk.Address.fromScAddress(credentials.address).toString()
    : source;
}

function extractRequiredSigners(
  auth: StellarSdk.xdr.SorobanAuthorizationEntry[],
  source: string,
): {
  requiredSigners: string[];
  threshold: number;
  authEntries: AuthEntry[];
} {
  const requiredSigners = new Set<string>();
  const authEntries: AuthEntry[] = [];
  const seen = new Set<string>();
  for (const entry of auth) {
    const encoded = entry.toXDR("base64");
    if (seen.has(encoded)) continue;
    seen.add(encoded);
    const address = authorizer(entry, source);
    requiredSigners.add(address);
    // Credentials authorize the entire tree. Addresses in arguments are values,
    // not additional signers (a transfer recipient need not authorize it).
    const invocationTree = describeAuthTree(entry.rootInvocation);
    authEntries.push({
      contractId: invocationTree.invocation?.contractId ?? "",
      functionName: invocationTree.invocation?.functionName ?? "",
      xdr: encoded,
      authorizer: address,
      credentialsType: entry.credentials.type,
      invocationTree,
    });
    if (entry.credentials.type === "sorobanCredentialsAddressWithDelegates") {
      const visit = (delegates: StellarSdk.xdr.SorobanDelegateSignature[]) => {
        for (const delegate of delegates) {
          requiredSigners.add(
            StellarSdk.Address.fromScAddress(delegate.address).toString(),
          );
          visit(delegate.nestedDelegates);
        }
      };
      visit(entry.credentials.addressWithDelegates.delegates);
    }
  }
  return {
    requiredSigners: [...requiredSigners],
    threshold: requiredSigners.size,
    authEntries,
  };
}

function invocationSource(tx: StellarSdk.Transaction): string {
  return (
    tx.operations.find((op) => op.type === "invokeHostFunction")?.source ??
    tx.source
  );
}

function simulationAuth(
  response: StellarSdk.rpc.Api.SimulateTransactionSuccessResponse,
  tx: StellarSdk.Transaction,
): StellarSdk.xdr.SorobanAuthorizationEntry[] {
  const existing = tx.operations.flatMap((op) =>
    op.type === "invokeHostFunction" ? (op.auth ?? []) : [],
  );
  const source = invocationSource(tx);
  const identity = (entry: StellarSdk.xdr.SorobanAuthorizationEntry) =>
    `${authorizer(entry, source)}:${entry.rootInvocation.toXDR("base64")}`;
  const fromEnvelope = new Map(
    existing.map((entry) => [identity(entry), entry]),
  );
  const rawAuth = response.result?.auth;
  const authList = Array.isArray(rawAuth)
    ? rawAuth
    : rawAuth
      ? [rawAuth]
      : existing;
  // Prefer supplied signatures only when they authorize the same simulated tree.
  return authList.map((entry) => fromEnvelope.get(identity(entry)) ?? entry);
}

async function fetchTouchedAccounts(
  server: StellarSdk.rpc.Server,
  rawKeys: string[],
  response: StellarSdk.rpc.Api.SimulateTransactionSuccessResponse,
  network: Network,
  keyCache?: LedgerKeyCache,
): Promise<Map<string, StellarSdk.xdr.AccountEntry>> {
  const accounts = new Map<string, StellarSdk.xdr.AccountEntry>();
  const put = (data: StellarSdk.xdr.LedgerEntryData) => {
    if (data.type === "account")
      accounts.set(
        StellarSdk.StrKey.encodeEd25519PublicKey(
          data.account.accountId.ed25519.toBytes(),
        ),
        data.account,
      );
  };
  for (const change of response.stateChanges ?? []) {
    // Threshold changes produced by simulation must not authorize that same call.
    if (change.before) put(change.before.data);
  }
  const keys = [...new Set(rawKeys)]
    .map((key) => decodeLedgerKey(key, keyCache))
    .filter(
      (key) =>
        key.type === "account" &&
        !accounts.has(
          StellarSdk.StrKey.encodeEd25519PublicKey(
            key.account.accountId.ed25519.toBytes(),
          ),
        ),
    );
  try {
    for (let i = 0; i < keys.length; i += 200) {
      const entries = await rpcCircuitBreaker
        .get(network)
        .call(() => server.getLedgerEntries(...keys.slice(i, i + 200)));
      for (const entry of entries.entries) put(entry.val);
    }
  } catch {
    metrics.recordRpcError(network, "fetch_signer_weights_failure");
  }
  return accounts;
}

/** Standard account signatures are vec<map<public_key: bytes, signature: bytes>>. */
function suppliedSignatureKeys(
  signature: StellarSdk.xdr.ScVal,
  preimageHash: Buffer | null,
): string[] {
  if (signature.type !== "scvVec") return [];
  const keys = new Set<string>();
  for (const value of signature.vec ?? []) {
    if (value.type !== "scvMap") continue;
    const fields = new Map(
      (value.map ?? []).flatMap((field) =>
        field.key.type === "scvSymbol"
          ? [[field.key.sym.toString(), field.val] as const]
          : [],
      ),
    );
    const key = fields.get("public_key");
    const sig = fields.get("signature");
    if (
      !preimageHash ||
      key?.type !== "scvBytes" ||
      key.bytes.toBytes().length !== 32 ||
      sig?.type !== "scvBytes" ||
      sig.bytes.toBytes().length !== 64
    )
      continue;
    const publicKey = StellarSdk.StrKey.encodeEd25519PublicKey(
      key.bytes.toBytes(),
    );
    try {
      if (
        StellarSdk.Keypair.fromPublicKey(publicKey).verify(
          preimageHash,
          Buffer.from(sig.bytes.toBytes()),
        )
      )
        keys.add(publicKey);
    } catch {
      // Malformed public keys and forged signatures never count toward a threshold.
    }
  }
  return [...keys];
}

/** The signed payload binds the network, nonce, expiration ledger and invocation. */
function sorobanAuthPreimageHash(
  rootInvocation: StellarSdk.xdr.SorobanAuthorizedInvocation,
  nonce: bigint,
  signatureExpirationLedger: number,
  networkPassphrase: string,
): Buffer {
  const preimage =
    StellarSdk.xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
      new StellarSdk.xdr.HashIdPreimageSorobanAuthorization({
        networkId: StellarSdk.hash(Buffer.from(networkPassphrase)),
        nonce,
        signatureExpirationLedger,
        invocation: rootInvocation,
      }),
    );
  return Buffer.from(StellarSdk.hash(preimage.toXDR()));
}

function buildThresholdReports(
  auth: StellarSdk.xdr.SorobanAuthorizationEntry[],
  tx: StellarSdk.Transaction,
  accounts: Map<string, StellarSdk.xdr.AccountEntry>,
  networkPassphrase: string,
  latestLedger: number,
): SignerThresholdReport[] {
  const source = invocationSource(tx);
  const reports: SignerThresholdReport[] = [];
  const seen = new Set<string>();
  const report = (
    accountId: string,
    authorizationLevel: AuthorizationLevel,
    signature: StellarSdk.xdr.ScVal | undefined,
    invocationXdr: string,
    preimageHash: Buffer | null,
  ) => {
    const identity = `${accountId}:${invocationXdr}:${signature?.toXDR("base64") ?? "source"}`;
    if (seen.has(identity)) return;
    seen.add(identity);
    const account = accounts.get(accountId);
    const weights = new Map<string, number>();
    if (account) {
      weights.set(accountId, account.thresholds.toBytes()[0]);
      for (const signer of account.signers) {
        if (signer.key.type === "signerKeyTypeEd25519")
          weights.set(
            StellarSdk.StrKey.encodeEd25519PublicKey(
              signer.key.ed25519.toBytes(),
            ),
            signer.weight,
          );
      }
    }
    const keys = signature
      ? suppliedSignatureKeys(signature, preimageHash)
      : [...weights.keys()].filter((key) =>
          tx.signatures.some((sig) =>
            StellarSdk.Keypair.fromPublicKey(key).verify(
              tx.hash(),
              sig.signature.toBytes(),
            ),
          ),
        );
    const signers = keys.map((publicKey) => ({
      publicKey,
      weight: account ? (weights.get(publicKey) ?? 0) : null,
    }));
    const thresholdRequired = account
      ? account.thresholds.toBytes()[authorizationLevel === "admin" ? 3 : 2]
      : null;
    const totalWeight = account
      ? Math.min(
          255,
          signers.reduce((sum, signer) => sum + (signer.weight ?? 0), 0),
        )
      : null;
    reports.push({
      accountId,
      authorizationLevel,
      signers,
      thresholdRequired,
      totalWeight,
      isSufficient:
        thresholdRequired !== null && totalWeight !== null
          ? totalWeight >= thresholdRequired
          : null,
      invocationXdr,
    });
  };
  for (const entry of auth) {
    const tree = describeAuthTree(entry.rootInvocation);
    const invocationXdr = entry.rootInvocation.toXDR("base64");
    const credentials = addressCredentials(entry.credentials);
    // Expired signatures and wrong-network payloads are rejected before weighing.
    const preimageHash =
      credentials && credentials.signatureExpirationLedger >= latestLedger
        ? sorobanAuthPreimageHash(
            entry.rootInvocation,
            credentials.nonce,
            credentials.signatureExpirationLedger,
            networkPassphrase,
          )
        : null;
    report(
      authorizer(entry, source),
      tree.authorizationLevel,
      credentials?.signature,
      invocationXdr,
      preimageHash,
    );
    if (entry.credentials.type === "sorobanCredentialsAddressWithDelegates") {
      const visit = (delegates: StellarSdk.xdr.SorobanDelegateSignature[]) => {
        for (const delegate of delegates) {
          report(
            StellarSdk.Address.fromScAddress(delegate.address).toString(),
            tree.authorizationLevel,
            delegate.signature,
            invocationXdr,
            preimageHash,
          );
          visit(delegate.nestedDelegates);
        }
      };
      visit(entry.credentials.addressWithDelegates.delegates);
    }
  }
  return reports;
}

// ---------------------------------------------------------------------------
// #36 — Batch Simulation Transaction Dependency Graph (DAG) Execution
// ---------------------------------------------------------------------------

export interface DependentTx {
  xdr: string;
  dependsOn?: number[]; // indices of transactions this one depends on
  ledgerSequence?: number;
}

export interface DependentBatchResult {
  success: boolean;
  results: Array<SimulateResult & { index: number; tier: number }>;
  executionTrace: Array<{ tier: number; indices: number[] }>;
  error?: string;
}

/** Run tasks with a bounded number in flight while preserving result order. */
async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  task: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.max(1, Math.min(limit, items.length)) },
    async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await task(items[index]);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

export async function simulateDependentBatch(
  transactions: DependentTx[],
  network: Network = "testnet",
  signal?: AbortSignal,
): Promise<DependentBatchResult> {
  if (transactions.length > env.BATCH_MAX_SIZE) {
    return {
      success: false,
      results: [],
      executionTrace: [],
      error: `Batch size exceeds maximum of ${env.BATCH_MAX_SIZE} transactions`,
    };
  }

  // 1. Validate all dependsOn indices are valid
  for (let i = 0; i < transactions.length; i++) {
    for (const dep of transactions[i].dependsOn ?? []) {
      if (dep < 0 || dep >= transactions.length || dep === i) {
        return {
          success: false,
          results: [],
          executionTrace: [],
          error: `Invalid dependency: transaction ${i} depends on out-of-range index ${dep}`,
        };
      }
    }
  }

  // 2. Topological sort — detect cycles using Kahn's algorithm
  const inDegree = new Array<number>(transactions.length).fill(0);
  const adj: number[][] = transactions.map(() => []);
  for (let i = 0; i < transactions.length; i++) {
    for (const dep of transactions[i].dependsOn ?? []) {
      adj[dep].push(i);
      inDegree[i]++;
    }
  }

  // Build tiers
  const tiers: number[][] = [];
  let queue = transactions.map((_, i) => i).filter((i) => inDegree[i] === 0);
  const processed = new Set<number>();

  while (queue.length > 0) {
    tiers.push([...queue]);
    const next: number[] = [];
    for (const node of queue) {
      processed.add(node);
      for (const neighbor of adj[node]) {
        inDegree[neighbor]--;
        if (inDegree[neighbor] === 0) next.push(neighbor);
      }
    }
    queue = next;
  }

  if (processed.size !== transactions.length) {
    // Cycle detected — find which indices are in the cycle
    const cycleNodes = transactions
      .map((_, i) => i)
      .filter((i) => !processed.has(i));
    return {
      success: false,
      results: [],
      executionTrace: [],
      error: `Circular dependency detected among transaction indices: ${cycleNodes.join(", ")}`,
    };
  }

  // 3. Execute tiers — independent within a tier (bounded concurrency), dependent tiers in sequence
  const results: Array<SimulateResult & { index: number; tier: number }> = [];
  const executionTrace: Array<{ tier: number; indices: number[] }> = [];
  const byIndex = new Map<
    number,
    SimulateResult & { index: number; tier: number }
  >();

  for (let tierIndex = 0; tierIndex < tiers.length; tierIndex++) {
    if (signal?.aborted) break;
    const tier = tiers[tierIndex];
    executionTrace.push({ tier: tierIndex, indices: tier });

    const tierResults = await runWithConcurrency(
      tier,
      env.BATCH_CONCURRENCY,
      async (txIndex) => {
        const failedDependency = (transactions[txIndex].dependsOn ?? []).find(
          (dep) => byIndex.get(dep)?.success !== true,
        );
        if (failedDependency !== undefined) {
          return {
            success: false,
            error: `Dependency transaction ${failedDependency} did not succeed`,
            code: ErrorCode.DEPENDENCY_FAILED,
            index: txIndex,
            tier: tierIndex,
          } as SimulateResult & { index: number; tier: number };
        }
        const { xdr, ledgerSequence } = transactions[txIndex];
        try {
          const result = await simulateTransaction(
            xdr,
            network,
            signal,
            ledgerSequence,
          );
          return { ...result, index: txIndex, tier: tierIndex };
        } catch (err) {
          return {
            success: false,
            error: err instanceof Error ? err.message : "Simulation failed",
            index: txIndex,
            tier: tierIndex,
          } as SimulateResult & { index: number; tier: number };
        }
      },
    );

    for (const result of tierResults) byIndex.set(result.index, result);
    results.push(...tierResults);
  }

  const aborted =
    signal?.aborted === true && results.length < transactions.length;
  return {
    success:
      !aborted &&
      results.length === transactions.length &&
      results.every((r) => r.success),
    results,
    executionTrace,
    ...(aborted ? { error: "Batch simulation aborted" } : {}),
  };
}
