import crypto from "crypto";
import fs from "fs";
import path from "path";

import { Network, getNetworkConfig } from "@config/stellar";
import metrics from "@middleware/metrics";
import {
  ALLOW_CACHE_FALLBACK,
  getCache,
  getCacheStatus,
  invalidateContractCache,
  isCacheFallbackEnabled,
} from "@services/cache";
import { decodeXdr, type XdrType } from "@services/decoder";
import {
  estimateFee,
  estimateFeeDetailed,
  type FeeEstimateOptions,
} from "@services/feeEstimator";
import {
  footprintDiff,
  formatDiffAsMarkdown,
  type FootprintInput,
} from "@services/footprintDiff";
import { calculateFootprintStats } from "@services/footprintExtractor";
import { getNetworkStatus } from "@services/networkStatus";
import { buildRestoreTransaction } from "@services/restorer";
import { fetchContractTtl, getRpcStats } from "@services/rpcClient";
import {
  simulateTransaction,
  simulateDryRun as analyzeDryRun,
  simulateDependentBatch,
  type DependentTx,
} from "@services/simulator";
import { validateXdr } from "@services/validator";
import {
  createJob,
  deliverWebhook,
  failJob,
  getJob,
  InvalidWebhookUrlError,
  retryDeadLetter,
} from "@services/webhook";
import * as StellarSdk from "@stellar/stellar-sdk";
import { AppError } from "@utils/AppError";
import { rpcCircuitBreaker } from "@utils/circuitBreaker";
import { validateXdrInput } from "@utils/validateXdrInput";
import { Request, Response, NextFunction } from "express";
import * as YAML from "yaml";

import { version } from "../../package.json";
import { env } from "../config/env";
import {
  NETWORKS,
  DEFAULT_NETWORK,
  ERROR_MESSAGES,
  HTTP_STATUS,
  BATCH_MAX_SIZE,
  ErrorCode,
  getErrorCodeByMessage,
} from "../constants";
import { ResponseEnvelope } from "../types";
import {
  CostBreakdownQuerySchema,
  DecodeQuerySchema,
  SimulateHistoryQuerySchema,
  NetworkStatusQuerySchema,
  SimulateBatchStreamQuerySchema,
  FootprintDiffQuerySchema,
  DecodeBatchBodySchema,
  ContractTtlParamsSchema,
  ContractTtlQuerySchema,
  validateQuery,
  validateBody,
} from "./schemas";

export function supportedNetworks(_req: Request, res: Response): void {
  const networks: string[] = [];
  if (process.env.TESTNET_RPC_URL) networks.push("testnet");
  if (process.env.MAINNET_RPC_URL) networks.push("mainnet");
  if (process.env.FUTURENET_RPC_URL) networks.push("futurenet");
  res.status(HTTP_STATUS.OK).json({ success: true, networks });
}

export function health(_req: Request, res: Response): void {
  res.status(HTTP_STATUS.OK).json({
    status: "ok",
    uptime: process.uptime(),
    version,
    timestamp: new Date().toISOString(),
  });
}

export function liveness(_req: Request, res: Response): void {
  res.status(HTTP_STATUS.OK).json({
    status: "ok",
    uptime: process.uptime(),
    version,
    timestamp: new Date().toISOString(),
  });
}

export async function readiness(
  _req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const checks: Record<string, { status: string; details?: unknown }> = {};

    // Check Redis/Cache
    let cacheFallbackEnabled = isCacheFallbackEnabled
      ? isCacheFallbackEnabled()
      : ALLOW_CACHE_FALLBACK;
    try {
      const cache = getCache();
      const status = getCacheStatus?.() ?? {
        backend: cache.backend,
        redis: "disabled" as const,
        fallbackEnabled: cacheFallbackEnabled,
      };
      cacheFallbackEnabled = isCacheFallbackEnabled
        ? isCacheFallbackEnabled()
        : status.fallbackEnabled;

      const testKey = "__health_check__";
      const testValue = Date.now().toString();
      await cache.set(testKey, testValue, 5000);
      const retrieved = await cache.get<string>(testKey);
      await cache.delete(testKey);

      const cacheHealthy = retrieved === testValue;

      checks.cache = {
        status: cacheHealthy
          ? "healthy"
          : cacheFallbackEnabled
            ? "degraded"
            : "unhealthy",
        details: {
          backend: cache.backend,
          redisStatus: status.redis,
          fallbackEnabled: status.fallbackEnabled,
        },
      };
    } catch (err) {
      cacheDegraded = true;
      checks.cache = {
        status: cacheFallbackEnabled ? "degraded" : "unhealthy",
        details: {
          error: (err as Error).message,
          fallbackEnabled: cacheFallbackEnabled,
        },
      };
    }

    // Check RPC Circuit Breaker
    const cbState = rpcCircuitBreaker.getState();
    checks.rpcCircuitBreaker = {
      status: cbState.state === "open" ? "unhealthy" : "healthy",
      details: cbState,
    };

    // Determine overall health. A degraded cache is tolerated when fallback
    // is enabled so the service can keep serving traffic.
    const allHealthy = Object.values(checks).every(
      (check) =>
        check.status === "healthy" ||
        (check.status === "degraded" && cacheFallbackEnabled),
    );
    const anyDegraded = Object.values(checks).some(
      (check) => check.status === "degraded",
    );
    const anyDegraded =
      cacheDegraded && checks.rpcCircuitBreaker.status === "healthy";

    if (allHealthy) {
      res.status(HTTP_STATUS.OK).json({
        status: "ready",
        checks,
        timestamp: new Date().toISOString(),
      });
    } else if (anyDegraded) {
      // Cache is degraded but RPC is healthy — service is functional via fallback
      res.status(HTTP_STATUS.OK).json({
        status: "degraded",
        checks,
        timestamp: new Date().toISOString(),
      });
    } else {
      res.status(HTTP_STATUS.SERVICE_UNAVAILABLE).json({
        status: "not ready",
        checks,
        timestamp: new Date().toISOString(),
      });
    }
  } catch (err) {
    next(err);
  }
}

export async function simulate(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const { xdr, network, webhookUrl, ledgerSequence, dryRun } = req.body as {
    xdr?: string;
    network?: Network;
    webhookUrl?: string;
    ledgerSequence?: number;
    dryRun?: boolean;
  };

  // Validate dryRun query parameter if provided
  if (
    req.query.dryRun !== undefined &&
    req.query.dryRun !== "true" &&
    req.query.dryRun !== "false"
  ) {
    return next(
      new AppError(
        "Invalid dryRun parameter: must be 'true' or 'false'",
        HTTP_STATUS.BAD_REQUEST,
        ErrorCode.INVALID_QUERY_PARAMETERS,
      ),
    );
  }

  // Check for dryRun flag in query params or body
  const isDryRun = req.query.dryRun === "true" || dryRun === true;

  if (isDryRun) {
    // Route to dry-run logic
    return simulateDryRun(req, res, next);
  }

  const xdrCheck = validateXdrInput(xdr);
  if (!xdrCheck.valid) {
    return next(
      new AppError(xdrCheck.error!, HTTP_STATUS.BAD_REQUEST, xdrCheck.code),
    );
  }

  const xdrValue = xdr!;

  if (
    network &&
    network !== NETWORKS.MAINNET &&
    network !== NETWORKS.TESTNET &&
    network !== NETWORKS.FUTURENET
  ) {
    return next(
      new AppError(ERROR_MESSAGES.INVALID_NETWORK, HTTP_STATUS.BAD_REQUEST),
    );
  }

  if (ledgerSequence !== undefined) {
    if (!Number.isInteger(ledgerSequence) || ledgerSequence <= 0) {
      return next(
        new AppError(
          ERROR_MESSAGES.INVALID_LEDGER_SEQUENCE,
          HTTP_STATUS.BAD_REQUEST,
        ),
      );
    }
  }

  const net: Network = (network as Network) || DEFAULT_NETWORK;

  // maxLedgerAge from query param or Cache-Control: max-age-ledgers=N
  let maxLedgerAge: number | undefined;
  const maxLedgerAgeQuery = (req.query.maxLedgerAge as string) || "";
  if (maxLedgerAgeQuery !== "") {
    const parsed = parseInt(maxLedgerAgeQuery, 10);
    if (!isNaN(parsed) && parsed > 0) maxLedgerAge = parsed;
  }
  if (maxLedgerAge === undefined) {
    const cacheControl = (req.headers["cache-control"] as string) || "";
    const match = cacheControl.match(/max-age-ledgers=(\d+)/);
    if (match) {
      const parsed = parseInt(match[1], 10);
      if (!isNaN(parsed) && parsed > 0) maxLedgerAge = parsed;
    }
  }

  if (webhookUrl !== undefined) {
    if (typeof webhookUrl !== "string") {
      return next(
        new AppError(
          "Webhook URL must be a valid HTTPS URL",
          HTTP_STATUS.BAD_REQUEST,
        ),
      );
    }

    let jobId: string;
    try {
      jobId = createJob(webhookUrl);
    } catch (err: unknown) {
      const message =
        err instanceof InvalidWebhookUrlError
          ? err.message
          : "Webhook URL must be a valid HTTPS URL";
      return next(new AppError(message, HTTP_STATUS.BAD_REQUEST));
    }

    metrics.incrementActiveSimulations();
    const start = Date.now();
    try {
      metrics.recordXdrBytes(Buffer.from(xdrValue, "base64").length);
    } catch {
      // ignore — never block the request for a metrics failure
    }

    void simulateTransaction(
      xdrValue,
      net,
      undefined,
      ledgerSequence,
      ...(maxLedgerAge !== undefined ? ([maxLedgerAge] as const) : []),
    )
      .then((result) => {
        const duration = (Date.now() - start) / 1000;
        metrics.recordSimulation(net, result.success);
        metrics.recordSimulationDuration(net, duration);
        return deliverWebhook(jobId, result);
      })
      .catch(() => {
        metrics.recordSimulation(net, false);
        failJob(jobId);
      })
      .finally(() => {
        metrics.decrementActiveSimulations();
      });

    res.status(HTTP_STATUS.ACCEPTED).json({
      accepted: true,
      jobId,
      status: "pending",
    });
    return;
  }

  metrics.incrementActiveSimulations();
  const start = Date.now();

  // Record XDR payload size (decoded byte length)
  try {
    metrics.recordXdrBytes(Buffer.from(xdrValue, "base64").length);
  } catch {
    // ignore — never block the request for a metrics failure
  }

  try {
    const result = await simulateTransaction(
      xdrValue,
      net,
      res.locals.abortSignal,
      ledgerSequence,
      ...(maxLedgerAge !== undefined ? ([maxLedgerAge] as const) : []),
    );
    const duration = (Date.now() - start) / 1000;
    metrics.recordSimulation(net, result.success);
    metrics.recordSimulationDuration(net, duration);

    const resultWithCode = result.success
      ? result
      : {
          ...result,
          code:
            result.code ??
            getErrorCodeByMessage(
              result.error ?? ERROR_MESSAGES.UNEXPECTED_ERROR,
              HTTP_STATUS.UNPROCESSABLE_ENTITY,
            ),
        };

    res.setHeader("X-Cache", result.cacheHit ? "HIT" : "MISS");
    res.setHeader("X-Simulation-Mode", "live");
    res
      .status(
        resultWithCode.success
          ? HTTP_STATUS.OK
          : HTTP_STATUS.UNPROCESSABLE_ENTITY,
      )
      .json(resultWithCode);
  } catch (err: unknown) {
    const message =
      err instanceof Error ? err.message : ERROR_MESSAGES.UNEXPECTED_ERROR;
    metrics.recordSimulation(net, false);
    next(new AppError(message, HTTP_STATUS.INTERNAL_SERVER_ERROR));
  } finally {
    metrics.decrementActiveSimulations();
  }
}

export async function simulateBatch(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const { transactions, network } = req.body as {
    transactions?: { xdr: string; ledgerSequence?: number }[];
    network?: Network;
  };

  if (!Array.isArray(transactions) || transactions.length === 0) {
    return next(
      new AppError(
        "Missing required field: transactions (must be a non-empty array)",
        HTTP_STATUS.BAD_REQUEST,
      ),
    );
  }

  if (transactions.length > BATCH_MAX_SIZE) {
    return next(
      new AppError(
        `Batch size exceeds maximum of ${BATCH_MAX_SIZE} transactions`,
        HTTP_STATUS.BAD_REQUEST,
      ),
    );
  }

  if (
    network &&
    network !== NETWORKS.MAINNET &&
    network !== NETWORKS.TESTNET &&
    network !== NETWORKS.FUTURENET
  ) {
    return next(
      new AppError(ERROR_MESSAGES.INVALID_NETWORK, HTTP_STATUS.BAD_REQUEST),
    );
  }

  const net: Network = (network as Network) || DEFAULT_NETWORK;
  const concurrency = env.BATCH_CONCURRENCY;

  metrics.incrementActiveSimulations();

  try {
    const tasks = transactions.map(({ xdr, ledgerSequence }, index) => () => {
      if (!xdr) return Promise.reject(new Error(ERROR_MESSAGES.MISSING_XDR));
      return simulateTransaction(
        xdr as string,
        net,
        res.locals.abortSignal,
        ledgerSequence,
      ).then((result) => ({ index, ...result }));
    });

    const settled: PromiseSettledResult<{
      index: number;
      success: boolean;
      cacheHit?: boolean;
    }>[] = [];
    for (let i = 0; i < tasks.length; i += concurrency) {
      const chunk = tasks.slice(i, i + concurrency).map((t) => t());
      settled.push(...(await Promise.allSettled(chunk)));
    }

    const results = settled.map((outcome, index) => {
      if (outcome.status === "fulfilled") {
        const value = outcome.value as {
          index: number;
          success: boolean;
          [key: string]: unknown;
        };
        metrics.recordSimulation(net, value.success);
        return value;
      } else {
        metrics.recordSimulation(net, false);
        const message =
          outcome.reason instanceof Error
            ? outcome.reason.message
            : ERROR_MESSAGES.UNEXPECTED_ERROR;
        return {
          index,
          success: false,
          error: message,
          code: getErrorCodeByMessage(
            message,
            HTTP_STATUS.INTERNAL_SERVER_ERROR,
          ),
        };
      }
    });

    const anyHit = results.some((r) => "cacheHit" in r && r.cacheHit);
    const allHit = results.every((r) => "cacheHit" in r && r.cacheHit);
    res.setHeader("X-Cache", allHit ? "HIT" : anyHit ? "PARTIAL" : "MISS");
    res.status(HTTP_STATUS.OK).json({ results });
  } catch (err: unknown) {
    const message =
      err instanceof Error ? err.message : ERROR_MESSAGES.UNEXPECTED_ERROR;
    metrics.recordSimulation(net, false);
    next(new AppError(message, HTTP_STATUS.INTERNAL_SERVER_ERROR));
  } finally {
    metrics.decrementActiveSimulations();
  }
}

export async function networkStatus(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const validation = validateQuery(NetworkStatusQuerySchema, req.query);
  if (!validation.success) {
    return next(
      new AppError(
        validation.error,
        HTTP_STATUS.BAD_REQUEST,
        ErrorCode.INVALID_QUERY_PARAMETERS,
        validation.issues,
      ),
    );
  }

  const { network } = validation.data;

  if (network === "all") {
    try {
      const configured: Network[] = [];
      if (process.env.TESTNET_RPC_URL)
        configured.push(NETWORKS.TESTNET as Network);
      if (process.env.MAINNET_RPC_URL)
        configured.push(NETWORKS.MAINNET as Network);
      if (process.env.FUTURENET_RPC_URL)
        configured.push(NETWORKS.FUTURENET as Network);

      const entries = await Promise.all(
        configured.map(async (net) => {
          try {
            const status = await getNetworkStatus(net);
            return [net, status] as const;
          } catch (err) {
            return [
              net,
              {
                error:
                  err instanceof Error
                    ? err.message
                    : ERROR_MESSAGES.UNEXPECTED_ERROR,
              },
            ] as const;
          }
        }),
      );

      const data = Object.fromEntries(entries);
      res.status(HTTP_STATUS.OK).json({ success: true, data });
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : ERROR_MESSAGES.UNEXPECTED_ERROR;
      next(new AppError(message, HTTP_STATUS.INTERNAL_SERVER_ERROR));
    }
    return;
  }

  const net = network as Network;

  try {
    const status = await getNetworkStatus(net);
    const response: ResponseEnvelope = { success: true, data: status };
    res.status(HTTP_STATUS.OK).json(response);
  } catch (err: unknown) {
    if (err instanceof AppError) {
      next(err);
      return;
    }
    const message =
      err instanceof Error ? err.message : ERROR_MESSAGES.UNEXPECTED_ERROR;
    next(new AppError(message, HTTP_STATUS.INTERNAL_SERVER_ERROR));
  }
}

export async function footprintDiffController(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  if (!validateBody(FootprintDiffBodySchema, req, res)) return;

  const { before, after } = req.body;

  const queryValidation = validateQuery(FootprintDiffQuerySchema, req.query);
  if (!queryValidation.success) {
    return next(
      new AppError(
        queryValidation.error,
        HTTP_STATUS.BAD_REQUEST,
        ErrorCode.INVALID_QUERY_PARAMETERS,
        queryValidation.issues,
      ),
    );
  }

  const { format } = queryValidation.data;

  try {
    const diff = footprintDiff(before, after);
    if (format === "markdown") {
      res
        .status(HTTP_STATUS.OK)
        .type("text/markdown")
        .send(formatDiffAsMarkdown(diff));
      return;
    }
    const response: ResponseEnvelope = {
      success: true,
      data: diff,
    };
    res.status(HTTP_STATUS.OK).json(response);
  } catch (err: unknown) {
    if (err instanceof AppError) {
      next(err);
      return;
    }
    const message =
      err instanceof Error ? err.message : ERROR_MESSAGES.UNEXPECTED_ERROR;
    next(new AppError(message, HTTP_STATUS.INTERNAL_SERVER_ERROR));
  }
}

export async function validate(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const { xdr, network } = req.body as {
    xdr?: string;
    network?: string;
  };

  if (!xdr || typeof xdr !== "string" || xdr.trim() === "") {
    return next(
      new AppError(ERROR_MESSAGES.MISSING_XDR, HTTP_STATUS.BAD_REQUEST),
    );
  }

  if (
    network &&
    network !== NETWORKS.MAINNET &&
    network !== NETWORKS.TESTNET &&
    network !== NETWORKS.FUTURENET
  ) {
    return next(
      new AppError(ERROR_MESSAGES.INVALID_NETWORK, HTTP_STATUS.BAD_REQUEST),
    );
  }

  const net: Network = (network as Network) || DEFAULT_NETWORK;

  try {
    const result = validateXdr(xdr, net);
    const response: ResponseEnvelope = {
      success: true,
      data: {
        ...result,
        network: net,
      },
    };
    res.status(HTTP_STATUS.OK).json(response);
  } catch (err: unknown) {
    if (err instanceof AppError) {
      next(err);
      return;
    }
    const message =
      err instanceof Error ? err.message : ERROR_MESSAGES.UNEXPECTED_ERROR;
    next(new AppError(message, HTTP_STATUS.INTERNAL_SERVER_ERROR));
  }
}

export async function restore(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const { xdr, network } = req.body as { xdr?: string; network?: string };

  const xdrCheck = validateXdrInput(xdr);
  if (!xdrCheck.valid) {
    return next(
      new AppError(xdrCheck.error!, HTTP_STATUS.BAD_REQUEST, xdrCheck.code),
    );
  }

  if (
    network &&
    network !== NETWORKS.MAINNET &&
    network !== NETWORKS.TESTNET &&
    network !== NETWORKS.FUTURENET
  ) {
    return next(
      new AppError(ERROR_MESSAGES.INVALID_NETWORK, HTTP_STATUS.BAD_REQUEST),
    );
  }

  const net: Network = (network as Network) || DEFAULT_NETWORK;

  try {
    const result = await buildRestoreTransaction(xdr!, net);
    const response: ResponseEnvelope = { success: true, data: result };
    res.status(HTTP_STATUS.OK).json(response);
  } catch (err: unknown) {
    if (err instanceof AppError) {
      next(err);
      return;
    }
    const message =
      err instanceof Error ? err.message : ERROR_MESSAGES.UNEXPECTED_ERROR;
    next(new AppError(message, HTTP_STATUS.INTERNAL_SERVER_ERROR));
  }
}

export async function invalidateCache(
  _req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const cache = getCache();
    await cache.flush();
    res
      .status(HTTP_STATUS.OK)
      .json({ message: "Cache invalidated", backend: cache.backend });
  } catch (err: unknown) {
    if (err instanceof AppError) {
      next(err);
      return;
    }
    const message =
      err instanceof Error ? err.message : ERROR_MESSAGES.UNEXPECTED_ERROR;
    next(new AppError(message, HTTP_STATUS.INTERNAL_SERVER_ERROR));
  }
}

export async function invalidateContractCacheController(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const adminKey = process.env.ADMIN_API_KEY;
    if (adminKey) {
      const provided =
        (req.headers["x-admin-key"] as string | undefined) ??
        req.headers.authorization?.replace(/^Bearer\s+/i, "");
      if (!provided) {
        return next(
          new AppError(
            "Admin credentials required",
            HTTP_STATUS.UNAUTHORIZED,
            ErrorCode.UNAUTHORIZED,
          ),
        );
      }
      if (provided !== adminKey) {
        return next(
          new AppError(
            "Invalid admin credentials",
            HTTP_STATUS.FORBIDDEN,
            ErrorCode.FORBIDDEN,
          ),
        );
      }
    }

    const { contractId } = req.params as { contractId?: string };
    if (!contractId || contractId.trim() === "") {
      return next(
        new AppError(
          "Missing required parameter: contractId",
          HTTP_STATUS.BAD_REQUEST,
        ),
      );
    }

    if (!isValidContractId(contractId)) {
      return next(
        new AppError(
          "Invalid contract ID: must be a valid Stellar contract StrKey",
          HTTP_STATUS.BAD_REQUEST,
          ErrorCode.INVALID_CONTRACT_ID,
        ),
      );
    }

    const count = await invalidateContractCache(contractId);
    res.status(HTTP_STATUS.OK).json({
      success: true,
      purgedKeysCount: count,
    });
  } catch (err: unknown) {
    if (err instanceof AppError) {
      next(err);
      return;
    }
    const message =
      err instanceof Error ? err.message : ERROR_MESSAGES.UNEXPECTED_ERROR;
    next(new AppError(message, HTTP_STATUS.INTERNAL_SERVER_ERROR));
  }
}

/**
 * Validate a Stellar contract ID (StrKey, "C..." format).
 * Uses the Stellar SDK when available and falls back to a structural check.
 */
function isValidContractId(contractId: string): boolean {
  try {
    const StellarSdk = require("@stellar/stellar-sdk") as {
      StrKey?: { isValidContract: (value: string) => boolean };
    };
    if (StellarSdk?.StrKey?.isValidContract) {
      return StellarSdk.StrKey.isValidContract(contractId);
    }
  } catch {
    // fall through to structural validation
  }
  return /^C[A-Z2-7]{55}$/.test(contractId);
}

export async function estimateFeeController(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const {
    cpuInsns,
    memBytes,
    network,
    operationType,
    footprint,
    xdr,
    extendTo,
  } = req.body as {
    cpuInsns?: string;
    memBytes?: string;
    network?: Network;
  } & FeeEstimateOptions;

  if (
    operationType !== undefined &&
    !["invoke", "restore", "extend"].includes(operationType)
  ) {
    return next(
      new AppError(
        "operationType must be invoke, restore or extend",
        HTTP_STATUS.BAD_REQUEST,
      ),
    );
  }
  const maintenance = operationType === "restore" || operationType === "extend";
  if (!maintenance && (!cpuInsns || !memBytes)) {
    return next(
      new AppError(
        "Missing required fields: cpuInsns and memBytes",
        HTTP_STATUS.BAD_REQUEST,
      ),
    );
  }
  if (
    [cpuInsns, memBytes].some(
      (value) =>
        value !== undefined &&
        (typeof value !== "string" || !/^\d+$/.test(value)),
    )
  ) {
    return next(
      new AppError(
        "cpuInsns and memBytes must be non-negative integer strings",
        HTTP_STATUS.BAD_REQUEST,
      ),
    );
  }
  if (
    network &&
    ![NETWORKS.MAINNET, NETWORKS.TESTNET, NETWORKS.FUTURENET].includes(network)
  ) {
    return next(
      new AppError(ERROR_MESSAGES.INVALID_NETWORK, HTTP_STATUS.BAD_REQUEST),
    );
  }
  const net: Network = network || DEFAULT_NETWORK;
  if (maintenance && !xdr && !footprint) {
    return next(
      new AppError(
        "Restoration and extension estimates require xdr or footprint",
        HTTP_STATUS.BAD_REQUEST,
      ),
    );
  }
  if (
    extendTo !== undefined &&
    (!Number.isInteger(extendTo) || extendTo < 0 || extendTo > 0xffffffff)
  ) {
    return next(
      new AppError(
        "extendTo must be an unsigned 32-bit integer",
        HTTP_STATUS.BAD_REQUEST,
      ),
    );
  }
  if (operationType === "extend" && !xdr && extendTo === undefined) {
    return next(
      new AppError(
        "Extension estimates require extendTo",
        HTTP_STATUS.BAD_REQUEST,
      ),
    );
  }
  if (footprint) {
    try {
      if (
        !Array.isArray(footprint.readOnly) ||
        !Array.isArray(footprint.readWrite) ||
        [...footprint.readOnly, ...footprint.readWrite].some(
          (key) => typeof key !== "string",
        )
      )
        throw new Error("Invalid footprint");
      calculateFootprintStats(footprint.readOnly, footprint.readWrite);
      if (
        maintenance &&
        (operationType === "restore"
          ? footprint.readOnly.length > 0
          : footprint.readWrite.length > 0)
      ) {
        throw new Error(
          "Restoration requires only readWrite keys; extension requires only readOnly keys",
        );
      }
    } catch {
      return next(
        new AppError(
          "Invalid footprint for selected operation",
          HTTP_STATUS.BAD_REQUEST,
        ),
      );
    }
  }
  if (xdr !== undefined) {
    const check = validateXdrInput(xdr);
    if (!check.valid)
      return next(
        new AppError(
          check.error ?? "Invalid XDR",
          HTTP_STATUS.BAD_REQUEST,
          check.code,
        ),
      );
    if (maintenance) {
      try {
        const parsed = StellarSdk.TransactionBuilder.fromXDR(
          xdr,
          getNetworkConfig(net).networkPassphrase,
        );
        const inner =
          parsed instanceof StellarSdk.FeeBumpTransaction
            ? parsed.innerTransaction
            : parsed;
        const expected =
          operationType === "restore"
            ? "restoreFootprint"
            : "extendFootprintTtl";
        if (
          inner.operations.length !== 1 ||
          inner.operations[0].type !== expected
        )
          throw new Error("Mismatched operation");
      } catch {
        return next(
          new AppError(
            "XDR must contain exactly one operation matching operationType",
            HTTP_STATUS.BAD_REQUEST,
          ),
        );
      }
    }
  }
  try {
    const options: FeeEstimateOptions = {
      operationType,
      footprint,
      xdr,
      extendTo,
    };
    const result = await estimateFee(
      cpuInsns ?? "0",
      memBytes ?? "0",
      net,
      options,
    );
    res.status(HTTP_STATUS.OK).json(result);
  } catch (err: unknown) {
    if (err instanceof AppError) {
      next(err);
      return;
    }
    const message =
      err instanceof Error ? err.message : ERROR_MESSAGES.UNEXPECTED_ERROR;
    next(new AppError(message, HTTP_STATUS.INTERNAL_SERVER_ERROR));
  }
}

export function decode(req: Request, res: Response, next: NextFunction): void {
  const validation = validateQuery(DecodeQuerySchema, req.query);
  if (!validation.success) {
    return next(
      new AppError(
        validation.error,
        HTTP_STATUS.BAD_REQUEST,
        ErrorCode.INVALID_QUERY_PARAMETERS,
        validation.issues,
      ),
    );
  }

  const { xdr, type = "transaction" } = validation.data;
  const normalizedXdr = xdr.replace(/ /g, "+");

  const xdrCheck = validateXdrInput(normalizedXdr);
  if (!xdrCheck.valid) {
    return next(new AppError(xdrCheck.error!, HTTP_STATUS.BAD_REQUEST));
  }

  const validTypes: XdrType[] = [
    "transaction",
    "operation",
    "ledger_key",
    "auth_entry",
  ];
  if (!validTypes.includes(type as XdrType)) {
    return next(
      new AppError(
        `Invalid type. Supported types: ${validTypes.join(", ")}`,
        HTTP_STATUS.BAD_REQUEST,
      ),
    );
  }

  const result = decodeXdr(normalizedXdr, type as XdrType);

  if (!result.success) {
    return next(
      new AppError(
        result.error ?? "Failed to decode XDR",
        HTTP_STATUS.BAD_REQUEST,
      ),
    );
  }

  res.status(HTTP_STATUS.OK).json(result);
}

export async function costBreakdownController(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const validation = validateQuery(CostBreakdownQuerySchema, req.query);
  if (!validation.success) {
    return next(
      new AppError(
        validation.error,
        HTTP_STATUS.BAD_REQUEST,
        ErrorCode.INVALID_QUERY_PARAMETERS,
        validation.issues,
      ),
    );
  }

  const { cpuInsns, memBytes, network } = validation.data;

  if (
    network &&
    network !== NETWORKS.MAINNET &&
    network !== NETWORKS.TESTNET &&
    network !== NETWORKS.FUTURENET
  ) {
    return next(
      new AppError(ERROR_MESSAGES.INVALID_NETWORK, HTTP_STATUS.BAD_REQUEST),
    );
  }

  const net: Network = (network as Network) || DEFAULT_NETWORK;

  try {
    const result = await estimateFeeDetailed(cpuInsns, memBytes, net);
    res.status(HTTP_STATUS.OK).json(result);
  } catch (err: unknown) {
    if (err instanceof AppError) {
      next(err);
      return;
    }
    const message =
      err instanceof Error ? err.message : ERROR_MESSAGES.UNEXPECTED_ERROR;
    next(new AppError(message, HTTP_STATUS.INTERNAL_SERVER_ERROR));
  }
}

// ---------------------------------------------------------------------------
// Issue #294 — Memoized OpenAPI spec: 0 fs reads after first load in production;
// re-read only when mtime changes in non-production environments.
// ---------------------------------------------------------------------------

let _openApiCache: { json: unknown; mtime: number } | null = null;
const _openApiSpecPath = path.join(__dirname, "..", "..", "openapi.yaml");

export function openApiSpec(_req: Request, res: Response): void {
  if (!fs.existsSync(_openApiSpecPath)) {
    res.status(404).json({
      success: false,
      error: "OpenAPI spec not found",
      code: ErrorCode.OPENAPI_SPEC_NOT_FOUND,
    });
    return;
  }

  if (env.NODE_ENV === "production") {
    // In production: cache forever after first load — no further fs reads.
    if (!_openApiCache) {
      const raw = fs.readFileSync(_openApiSpecPath, "utf8");
      _openApiCache = { json: YAML.parse(raw), mtime: 0 };
    }
  } else {
    // In non-production: invalidate when the file's mtime changes.
    const mtime = fs.statSync(_openApiSpecPath).mtimeMs;
    if (!_openApiCache || _openApiCache.mtime !== mtime) {
      const raw = fs.readFileSync(_openApiSpecPath, "utf8");
      _openApiCache = { json: YAML.parse(raw), mtime };
    }
  }

  res.json(_openApiCache.json);
}

// ---------------------------------------------------------------------------
// #333 — Dry-run: parse XDR locally, no RPC call
// ---------------------------------------------------------------------------

export function simulateDryRun(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const { xdr, network } = req.body as { xdr?: string; network?: string };

  const xdrCheck = validateXdrInput(xdr);
  if (!xdrCheck.valid) {
    return next(
      new AppError(xdrCheck.error!, HTTP_STATUS.BAD_REQUEST, xdrCheck.code),
    );
  }

  const net = (network as Network) || DEFAULT_NETWORK;
  if (![NETWORKS.TESTNET, NETWORKS.MAINNET, NETWORKS.FUTURENET].includes(net)) {
    return next(
      new AppError(ERROR_MESSAGES.INVALID_NETWORK, HTTP_STATUS.BAD_REQUEST),
    );
  }
  try {
    const result = analyzeDryRun(xdr!, net);
    res.setHeader("X-Simulation-Mode", "dry-run");
    res.status(HTTP_STATUS.OK).json(result);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Failed to parse XDR";
    next(new AppError(message, HTTP_STATUS.BAD_REQUEST));
  }
}

// ---------------------------------------------------------------------------
// #331 — Simulation history per IP (in-memory, last 100, with TTL)
// ---------------------------------------------------------------------------

export interface HistoryEntry {
  timestamp: string;
  network: string;
  success: boolean;
  readOnlyCount: number;
  readWriteCount: number;
}

const HISTORY_MAX = 100;
const HISTORY_TTL_MS = 24 * 60 * 60 * 1000; // 24 h

// ip -> array of entries (newest last)
const historyStore = new Map<
  string,
  { entry: HistoryEntry; expiresAt: number }[]
>();

export function recordHistory(ip: string, entry: HistoryEntry): void {
  let list = historyStore.get(ip) ?? [];
  // Evict expired
  const now = Date.now();
  list = list.filter((e) => e.expiresAt > now);
  list.push({ entry, expiresAt: now + HISTORY_TTL_MS });
  if (list.length > HISTORY_MAX) list.shift();
  historyStore.set(ip, list);
}

export function getSimulateHistory(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  try {
    const ip =
      (req.headers["x-forwarded-for"] as string)?.split(",")[0]?.trim() ||
      req.socket.remoteAddress ||
      "unknown";

    const validation = validateQuery(SimulateHistoryQuerySchema, req.query);
    if (!validation.success) {
      return next(
        new AppError(
          validation.error,
          HTTP_STATUS.BAD_REQUEST,
          ErrorCode.INVALID_QUERY_PARAMETERS,
          validation.issues,
        ),
      );
    }

    const { limit, offset, status } = validation.data;

    const now = Date.now();
    const raw = (historyStore.get(ip) ?? []).filter((e) => e.expiresAt > now);
    let entries = raw.map((e) => e.entry).reverse();
    if (status === "success") entries = entries.filter((e) => e.success);
    if (status === "failed") entries = entries.filter((e) => !e.success);

    const total = entries.length;
    const data = entries.slice(offset, offset + limit);
    const hasMore = offset + limit < total;
    const page = Math.floor(offset / limit) + 1;

    res.status(HTTP_STATUS.OK).json({ page, limit, total, hasMore, data });
  } catch (err: unknown) {
    if (err instanceof AppError) {
      next(err);
      return;
    }
    const message =
      err instanceof Error ? err.message : ERROR_MESSAGES.UNEXPECTED_ERROR;
    next(new AppError(message, HTTP_STATUS.INTERNAL_SERVER_ERROR));
  }
}

export async function rpcGateway(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const { jsonrpc, id, method, params } = req.body ?? {};
  if (jsonrpc !== "2.0" || id === undefined) {
    res.status(400).json({
      jsonrpc: "2.0",
      id: id ?? null,
      error: { code: -32600, message: "Invalid Request" },
    });
    return;
  }
  try {
    if (method === "simulateTransaction") {
      const [xdr, network] = params ?? [];
      const result = await simulateTransaction(xdr, network || "testnet");
      res.json({ jsonrpc: "2.0", id, result });
      return;
    }
    if (method === "estimateFee") {
      res.json({ jsonrpc: "2.0", id, result: {} });
      return;
    }
    if (method === "decodeXdr") {
      const [xdr, type] = params ?? [];
      const result = decodeXdr(xdr, (type as XdrType) || "transaction");
      res.json({ jsonrpc: "2.0", id, result });
      return;
    }
    res.status(400).json({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: "Method not found" },
    });
  } catch (err) {
    res.status(400).json({
      jsonrpc: "2.0",
      id,
      error: { code: -32602, message: (err as Error).message },
    });
  }
}
// ---------------------------------------------------------------------------
// Issue #24 — Server-Sent Events endpoint for real-time batch simulation status
// ---------------------------------------------------------------------------

const SSE_PING_INTERVAL_MS = 15_000;

export async function simulateBatchStream(
  req: Request,
  res: Response,
): Promise<void> {
  // Parse XDRs from query parameter: comma-separated string or JSON array.
  const validation = validateQuery(SimulateBatchStreamQuerySchema, req.query);
  if (!validation.success) {
    res.status(HTTP_STATUS.BAD_REQUEST).json({
      success: false,
      error: validation.error,
      code: ErrorCode.INVALID_QUERY_PARAMETERS,
    });
    return;
  }

  const { xdrs: rawXdrs, network } = validation.data;
  let xdrs: string[] = [];

  if (rawXdrs) {
    try {
      const parsed = JSON.parse(rawXdrs);
      if (Array.isArray(parsed)) {
        xdrs = parsed.map(String);
      } else {
        xdrs = rawXdrs
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
      }
    } catch {
      xdrs = rawXdrs
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }

  const net: Network = (network as Network) || DEFAULT_NETWORK;

  // Set SSE headers before writing any data.
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();

  const send = (event: string, data: unknown): void => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  // Keep-alive ping every 15 seconds.
  const pingInterval = setInterval(() => {
    res.write(": ping\n\n");
  }, SSE_PING_INTERVAL_MS);

  const cleanup = (): void => {
    clearInterval(pingInterval);
  };

  req.on("close", cleanup);

  const total = xdrs.length;

  if (total === 0) {
    send("complete", { total: 0, message: "No XDRs provided" });
    cleanup();
    res.end();
    return;
  }

  for (let index = 0; index < total; index++) {
    const xdr = xdrs[index];

    // Emit progress before simulating.
    send("progress", { index, total, status: "simulating" });

    try {
      const result = await simulateTransaction(
        xdr,
        net,
        res.locals.abortSignal,
      );

      send("result", {
        index,
        success: result.success,
        footprint: result.success ? result.footprint : null,
        cost: result.success ? result.cost : null,
        error: result.success ? undefined : result.error,
      });
    } catch (err: unknown) {
      send("result", {
        index,
        success: false,
        footprint: null,
        cost: null,
        error:
          err instanceof Error ? err.message : ERROR_MESSAGES.UNEXPECTED_ERROR,
      });
    }
  }

  send("complete", { total, message: "Batch simulation finished" });
  cleanup();
  res.end();
}

export function getSimulationJob(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const { jobId } = req.params as { jobId?: string };

  if (!jobId) {
    return next(new AppError("Webhook job not found", HTTP_STATUS.NOT_FOUND));
  }

  const job = getJob(jobId);
  if (!job) {
    return next(new AppError("Webhook job not found", HTTP_STATUS.NOT_FOUND));
  }

  // Redact query parameters and userinfo from webhookUrl before returning.
  let safeWebhookUrl: string = job.webhookUrl;
  try {
    const parsed = new URL(job.webhookUrl);
    // Remove credentials
    parsed.username = "";
    parsed.password = "";
    // Replace query string with a placeholder if present
    if (parsed.search) {
      parsed.search = "?[redacted]";
    }
    safeWebhookUrl = parsed.toString();
  } catch {
    // If URL parsing fails, omit the value entirely
    safeWebhookUrl = "[redacted]";
  }

  const response: ResponseEnvelope = {
    success: true,
    data: { ...job, webhookUrl: safeWebhookUrl },
  };
  res.status(HTTP_STATUS.OK).json(response);
}

// ---------------------------------------------------------------------------
// #40 — GET /rpc/status — Live RPC pool stats and circuit breaker state
// ---------------------------------------------------------------------------

export function rpcStatus(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  try {
    const adminKey = process.env.ADMIN_API_KEY;
    if (adminKey) {
      const provided =
        (req.headers["x-admin-key"] as string | undefined) ||
        (req.headers["authorization"] as string | undefined)?.replace(
          "Bearer ",
          "",
        );
      if (provided !== adminKey) {
        return next(new AppError("Unauthorized", HTTP_STATUS.UNAUTHORIZED));
      }
    }
    const stats = getRpcStats();
    res.status(HTTP_STATUS.OK).json({ success: true, data: stats });
  } catch (err: unknown) {
    if (err instanceof AppError) {
      next(err);
      return;
    }
    const message =
      err instanceof Error ? err.message : ERROR_MESSAGES.UNEXPECTED_ERROR;
    next(new AppError(message, HTTP_STATUS.INTERNAL_SERVER_ERROR));
  }
}

// ---------------------------------------------------------------------------
// POST /simulate/jobs/:jobId/retry — manually redeliver a dead-lettered webhook
// ---------------------------------------------------------------------------

export async function retrySimulationJob(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const { jobId } = req.params as { jobId?: string };

  if (!jobId) {
    return next(new AppError("Webhook job not found", HTTP_STATUS.NOT_FOUND));
  }

  const job = getJob(jobId);
  if (!job) {
    return next(new AppError("Webhook job not found", HTTP_STATUS.NOT_FOUND));
  }

  const retried = await retryDeadLetter(jobId);
  if (!retried) {
    return next(
      new AppError(
        "Only dead-lettered jobs can be retried",
        HTTP_STATUS.BAD_REQUEST,
      ),
    );
  }

  res.status(HTTP_STATUS.OK).json({
    success: true,
    data: {
      jobId,
      status: "pending",
      deliveryStatus: "pending",
      message: "Webhook redelivery scheduled",
    },
  });
}

export async function contractTtl(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const paramValidation = validateQuery(
    ContractTtlParamsSchema,
    req.params as Record<string, unknown>,
  );
  if (!paramValidation.success) {
    return next(
      new AppError(
        paramValidation.error,
        HTTP_STATUS.BAD_REQUEST,
        ErrorCode.INVALID_QUERY_PARAMETERS,
        paramValidation.issues,
      ),
    );
  }
  const queryValidation = validateQuery(ContractTtlQuerySchema, req.query);
  if (!queryValidation.success) {
    return next(
      new AppError(
        queryValidation.error,
        HTTP_STATUS.BAD_REQUEST,
        ErrorCode.INVALID_QUERY_PARAMETERS,
        queryValidation.issues,
      ),
    );
  }

  try {
    const ttl = await fetchContractTtl(
      queryValidation.data.network as Network,
      paramValidation.data.contractId,
    );
    if (!ttl) {
      return next(
        new AppError(
          "Contract not found",
          HTTP_STATUS.NOT_FOUND,
          ErrorCode.JOB_NOT_FOUND,
        ),
      );
    }
    res.status(HTTP_STATUS.OK).json({
      success: true,
      data: {
        contractId: paramValidation.data.contractId,
        network: queryValidation.data.network,
        ...ttl,
      },
    });
  } catch (err: unknown) {
    if (err instanceof AppError) {
      next(err);
      return;
    }
    const message =
      err instanceof Error ? err.message : ERROR_MESSAGES.UNEXPECTED_ERROR;
    next(new AppError(message, HTTP_STATUS.INTERNAL_SERVER_ERROR));
  }
}

export function decodeBatch(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const validation = validateBody(DecodeBatchBodySchema, req.body);
  if (!validation.success) {
    return next(
      new AppError(
        validation.error,
        HTTP_STATUS.BAD_REQUEST,
        ErrorCode.INVALID_QUERY_PARAMETERS,
        validation.issues,
      ),
    );
  }

  const results = validation.data.items.map((item) => {
    const decoded = decodeXdr(item.xdr, item.type as XdrType);
    if (!decoded.success) {
      return {
        ...(item.id !== undefined ? { id: item.id } : {}),
        success: false,
        error: decoded.error ?? "Failed to decode XDR",
      };
    }
    return {
      ...(item.id !== undefined ? { id: item.id } : {}),
      success: true,
      decoded: decoded.decoded ?? decoded,
    };
  });

  res.status(HTTP_STATUS.OK).json({ success: true, results });
}

export async function simulateDependentBatchController(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const { transactions, network } = (req.body ?? {}) as {
    transactions?: DependentTx[];
    network?: Network;
  };
  if (!Array.isArray(transactions) || transactions.length === 0) {
    return next(
      new AppError(
        "transactions must be a non-empty array",
        HTTP_STATUS.BAD_REQUEST,
      ),
    );
  }
  const net: Network = network ?? (DEFAULT_NETWORK as Network);
  try {
    const results = await simulateDependentBatch(transactions, net);
    res.status(HTTP_STATUS.OK).json({ success: true, data: { results } });
  } catch (err: unknown) {
    if (err instanceof AppError) {
      next(err);
      return;
    }
    const message =
      err instanceof Error ? err.message : ERROR_MESSAGES.UNEXPECTED_ERROR;
    next(new AppError(message, HTTP_STATUS.INTERNAL_SERVER_ERROR));
  }
}
