import { Router, Request, Response, NextFunction } from "express";

import { ErrorCode, HTTP_STATUS } from "../constants";
import {
  simulateRateLimiter,
  decodeRateLimiter,
  feeRateLimiter,
} from "../middleware/rateLimiter";
import {
  simulateRateLimiter,
  decodeRateLimiter,
  feeRateLimiter,
  retryRateLimiter,
  requireScope,
} from "../middleware/rateLimiter";
import {
  health,
  liveness,
  readiness,
  simulate,
  simulateBatch,
  simulateBatchStream,
  getSimulationJob,
  retrySimulationJob,
  footprintDiffController,
  validate,
  networkStatus,
  decode,
  restore,
  invalidateCache,
  invalidateContractCacheController,
  estimateFeeController,
  costBreakdownController,
  openApiSpec,
  supportedNetworks,
  simulateDryRun,
  getSimulateHistory,
  rpcGateway,
  rpcStatus,
  contractTtl,
  decodeBatch,
  simulateDependentBatchController,
} from "./controllers";
import { requireScope } from "../middleware/apiKeyAuth";
import { staticCacheMiddleware } from "../middleware/httpCache";
import {
  simulateRateLimiter,
  decodeRateLimiter,
  feeRateLimiter,
} from "../middleware/rateLimiter";

const router = Router();

/**
 * Scope-based authorization guard.
 *
 * API keys can carry an optional comma-separated scope list in
 * API_KEY_SCOPES (format: "key1:scope1,scope2;key2:scope3").
 * When API_KEYS is unset (auth disabled), every scope is allowed.
 * When API_KEYS is set but API_KEY_SCOPES is not, every valid key
 * inherits all scopes (backward-compatible).
 *
 * Usage: router.post("/route", requireScope("simulate:batch"), handler)
 */
function requireScope(scope: string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const rawKeys = process.env.API_KEYS;
    // Auth disabled — all scopes pass
    if (!rawKeys || rawKeys.trim() === "") {
      return next();
    }

    const rawScopes = process.env.API_KEY_SCOPES;
    // No scope config — every authenticated key has all scopes
    if (!rawScopes || rawScopes.trim() === "") {
      return next();
    }

    // Extract the presented key (same logic as apiKeyAuth)
    const authHeader = req.headers["authorization"];
    let token: string | null = null;
    if (typeof authHeader === "string") {
      const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
      if (match) token = match[1];
    }
    if (!token) {
      const headerKey = req.headers["x-api-key"];
      if (typeof headerKey === "string" && headerKey.trim() !== "") {
        token = headerKey.trim();
      }
    }

    if (!token) {
      res.status(HTTP_STATUS.FORBIDDEN).json({
        success: false,
        error: "Forbidden: missing API key",
        code: ErrorCode.FORBIDDEN,
      });
      return;
    }

    // Parse "key:scope1,scope2" pairs
    // Format: "key1:scopeA,scopeB;key2:scopeC"
    const scopeMap = new Map<string, Set<string>>();
    for (const entry of rawScopes.split(";")) {
      const colonIdx = entry.indexOf(":");
      if (colonIdx === -1) continue;
      const k = entry.slice(0, colonIdx).trim();
      const scopes = entry
        .slice(colonIdx + 1)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      scopeMap.set(k, new Set(scopes));
    }

    const allowedScopes = scopeMap.get(token);
    if (!allowedScopes || !allowedScopes.has(scope)) {
      res.status(HTTP_STATUS.FORBIDDEN).json({
        success: false,
        error: `Forbidden: API key lacks required scope '${scope}'`,
        code: ErrorCode.FORBIDDEN,
      });
      return;
    }

    next();
  };
}

// GET /health — liveness check for load balancers and uptime monitors (deprecated, use /health/live)
router.get("/health", health);

// GET /health/live — liveness check (process is running)
router.get("/health/live", liveness);

// GET /health/ready — readiness check (Redis and RPC circuit breaker are healthy)
router.get("/health/ready", readiness);

// GET /simulate/supported-networks — returns list of networks with configured RPC URLs
router.get(
  "/simulate/supported-networks",
  staticCacheMiddleware,
  supportedNetworks,
);

// POST /simulate — accepts { xdr, network } and returns footprint + cost
router.post("/simulate", simulateRateLimiter, simulate);

// POST /simulate/dry-run — parse XDR locally, return metadata without calling RPC
router.post("/simulate/dry-run", simulateDryRun);

// GET /simulate/history — return last N simulation results for the caller's IP
router.get("/simulate/history", getSimulateHistory);

// GET /simulate/jobs/:jobId — inspect async webhook simulation delivery status
router.get("/simulate/jobs/:jobId", getSimulationJob);

// POST /simulate/jobs/:jobId/retry — manually redeliver a dead-lettered webhook
router.post("/simulate/jobs/:jobId/retry", retrySimulationJob);

// POST /simulate/batch/dag — dependency-graph-aware batch simulation with topological execution
router.post("/simulate/batch/dag", simulateDependentBatchController);

// POST /simulate/batch — accepts { transactions: [{ xdr }], network } and returns array of results
router.post("/simulate/batch", requireScope("simulate:batch"), simulateBatch);

// GET /simulate/batch/stream — SSE endpoint for real-time batch simulation status
router.get(
  "/simulate/batch/stream",
  requireScope("simulate:batch"),
  simulateBatchStream,
);

// GET /simulate/cost-breakdown — accepts ?cpuInsns=&memBytes=&network= and returns detailed cost breakdown
router.get("/simulate/cost-breakdown", costBreakdownController);

// GET /network/status — returns current network information
router.get("/network/status", networkStatus);

// GET /rpc/status — returns live RPC pool stats and circuit breaker state (#40)
router.get("/rpc/status", rpcStatus);

// POST /footprint/diff — compares two footprints and returns differences
router.post("/footprint/diff", footprintDiffController);

// POST /validate — validates transaction XDR without simulating
router.post("/validate", validate);

// GET /decode — accepts ?xdr=&type= and returns human-readable JSON of the XDR
router.get("/decode", decodeRateLimiter, decode);

// POST /decode/batch — decode multiple XDR items in one request
router.post("/decode/batch", decodeRateLimiter, decodeBatch);

// POST /restore — returns a restoration transaction if the transaction requires it
router.post("/restore", restore);

// POST /estimate-fee — accepts { cpuInsns, memBytes, network } and returns fee breakdown
router.post("/estimate-fee", feeRateLimiter, estimateFeeController);

// DELETE /cache — flush all cache entries (Redis or in-memory)
router.delete("/cache", requireScope("admin:cache"), invalidateCache);

// DELETE /cache/contract/:contractId — invalidate cache entries for a specific contract
router.delete(
  "/cache/contract/:contractId",
  requireScope("admin:cache"),
  invalidateContractCacheController,
);

// POST /rpc — JSON-RPC 2.0 gateway
router.post("/rpc", rpcGateway);

// GET /openapi.json — serve raw OpenAPI spec as JSON
router.get("/openapi.json", staticCacheMiddleware, openApiSpec);

// GET /contract/:contractId/ttl — get contract TTL information
router.get("/contract/:contractId/ttl", contractTtl);

// POST /decode/batch — decode multiple XDR strings in a single request
router.post("/decode/batch", decodeRateLimiter, decodeBatch);

export default router;
