import { createHash, timingSafeEqual } from "crypto";

import { Request, Response, NextFunction } from "express";

import { recordFailure } from "./bruteForce";
import { ErrorCode, HTTP_STATUS } from "../constants";
import { logger } from "../utils/logger";

export interface ScopedApiKey {
  key: string;
  scopes: string[];
}

interface CompiledApiKey extends ScopedApiKey {
  digest: Buffer;
}

declare global {
  namespace Express {
    interface Request {
      apiKeyScopes?: string[];
      apiKeyAuthDisabled?: boolean;
    }
  }
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function extractApiKey(req: Request): string | null {
  const authHeader = req.headers["authorization"];
  if (typeof authHeader === "string") {
    const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    if (match) {
      return match[1];
    }
  }

  const headerKey = req.headers["x-api-key"];
  if (typeof headerKey === "string" && headerKey.trim() !== "") {
    return headerKey.trim();
  }

  const adminKey = req.headers["x-admin-key"];
  if (typeof adminKey === "string" && adminKey.trim() !== "") {
    return adminKey.trim();
  }

  return null;
}

function isAdminKeyHeader(req: Request): boolean {
  const adminKey = req.headers["x-admin-key"];
  return typeof adminKey === "string" && adminKey.trim() !== "";
}

function getClientIp(req: Request): string {
  return req.ip || req.socket?.remoteAddress || "unknown";
}

function findMatchingKey(
  candidate: string,
  configuredKeys: CompiledApiKey[],
): CompiledApiKey | null {
  const candidateDigest = sha256(candidate);
  let matched: CompiledApiKey | null = null;

  for (const entry of configuredKeys) {
    if (timingSafeEqual(candidateDigest, entry.digest)) {
      matched = entry;
    }
  }

  return matched;
}

let cachedRawConfig: string | undefined;
let cachedRawKeys: string | undefined;
let cachedCompiledKeys: CompiledApiKey[] | null = null;

function parseConfiguredKeys(
  rawConfig: string | undefined,
  rawKeys: string | undefined,
): CompiledApiKey[] {
  if (rawConfig && rawConfig.trim() !== "") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawConfig);
    } catch (err) {
      throw new Error(
        `Invalid API_KEYS_CONFIG JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const entries: CompiledApiKey[] = [];

    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (
          item &&
          typeof item === "object" &&
          typeof (item as { key?: unknown }).key === "string"
        ) {
          const key = (item as { key: string }).key;
          const scopes = (item as { scopes?: unknown }).scopes;
          entries.push({
            key,
            scopes: Array.isArray(scopes)
              ? scopes.filter((s): s is string => typeof s === "string")
              : [],
            digest: sha256(key),
          });
        }
      }
    } else if (parsed && typeof parsed === "object") {
      for (const [key, scopes] of Object.entries(
        parsed as Record<string, unknown>,
      )) {
        entries.push({
          key,
          scopes: Array.isArray(scopes)
            ? scopes.filter((s): s is string => typeof s === "string")
            : [],
          digest: sha256(key),
        });
      }
    }

    if (entries.length === 0) {
      throw new Error(
        "Invalid API_KEYS_CONFIG: configuration must contain at least one API key",
      );
    }

    return entries;
  }

  if (!rawKeys || rawKeys.trim() === "") {
    return [];
  }

  return rawKeys
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean)
    .map((key) => ({ key, scopes: ["*"], digest: sha256(key) }));
}

function resolveCompiledKeys(): CompiledApiKey[] {
  const rawConfig = process.env.API_KEYS_CONFIG;
  const rawKeys = process.env.API_KEYS;

  if (
    cachedCompiledKeys !== null &&
    rawConfig === cachedRawConfig &&
    rawKeys === cachedRawKeys
  ) {
    return cachedCompiledKeys;
  }

  const compiled = parseConfiguredKeys(rawConfig, rawKeys);
  cachedRawConfig = rawConfig;
  cachedRawKeys = rawKeys;
  cachedCompiledKeys = compiled;
  return compiled;
}

/**
 * Resolve the configured scoped API keys.
 * Prefers API_KEYS_CONFIG (JSON map of key -> scopes array, or array of
 * { key, scopes } objects). Falls back to legacy comma-separated API_KEYS,
 * whose keys are granted the wildcard scope "*".
 * Throws if API_KEYS_CONFIG is non-empty but malformed or empty (fail closed).
 */
export function resolveConfiguredKeys(): ScopedApiKey[] {
  return resolveCompiledKeys();
}

/**
 * Verify a candidate API token against the configured keys.
 * Shared by the HTTP middleware and the WebSocket upgrade path (#296).
 * When no keys are configured auth is disabled and every token is accepted,
 * mirroring the middleware's open-access behavior.
 */
export function verifyApiKeyToken(token: string | null | undefined): boolean {
  const configuredKeys = resolveConfiguredKeys();

  if (configuredKeys.length === 0) {
    return true;
  }

  if (!token) {
    return false;
  }

  return findMatchingKey(token, configuredKeys) !== null;
}

/**
 * API key authentication middleware.
 * If API_KEYS env var is set (comma-separated), all /api/v1/* routes
 * require a valid `Authorization: Bearer <key>` or `X-API-Key: <key>` header.
 * Health and OpenAPI discovery routes are exempt.
 */
export function apiKeyAuth(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  let validKeys: CompiledApiKey[];
  try {
    validKeys = resolveCompiledKeys();
  } catch (err) {
    logger.error({ err }, "Failed to resolve API_KEYS_CONFIG — failing closed");
    res.status(HTTP_STATUS.SERVICE_UNAVAILABLE).json({
      success: false,
      error: "Service unavailable: invalid API key configuration",
      code: ErrorCode.INTERNAL_ERROR,
    });
    return;
  }

  // If no keys configured, auth is disabled — allow all requests
  if (validKeys.length === 0) {
    req.apiKeyAuthDisabled = true;
    return next();
  }

  // Health and public OpenAPI spec endpoints are exempt
  if (
    req.path === "/health" ||
    req.path.startsWith("/health/") ||
    req.path === "/openapi.json"
  ) {
    return next();
  }

  const token = extractApiKey(req);
  const matched = token ? findMatchingKey(token, validKeys) : null;

  if (!matched) {
    void recordFailure(getClientIp(req)).catch(() => {});
    res.setHeader("WWW-Authenticate", "Bearer");
    res.status(HTTP_STATUS.UNAUTHORIZED).json({
      success: false,
      error: "Unauthorized: missing or invalid API key",
      code: ErrorCode.UNAUTHORIZED,
    });
    return;
  }

  // Keys supplied via X-Admin-Key are always granted the admin scope
  req.apiKeyScopes = isAdminKeyHeader(req)
    ? Array.from(new Set([...matched.scopes, "admin"]))
    : matched.scopes;
  next();
}

/**
 * Middleware factory enforcing that the authenticated API key carries the
 * required scope. Must run after `apiKeyAuth`.
 * Returns 403 Forbidden with a descriptive envelope when the scope is missing.
 */
export function requireScope(scope: string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (req.apiKeyAuthDisabled) {
      return next();
    }

    const scopes = req.apiKeyScopes;

    // Fail closed if apiKeyAuth did not run or did not populate scopes
    if (!scopes) {
      res.setHeader("WWW-Authenticate", "Bearer");
      res.status(HTTP_STATUS.UNAUTHORIZED).json({
        success: false,
        error: "Unauthorized: authentication required",
        code: ErrorCode.UNAUTHORIZED,
      });
      return;
    }

    if (scopes.includes("*") || scopes.includes(scope)) {
      return next();
    }

    void recordFailure(getClientIp(req)).catch(() => {});
    res.status(HTTP_STATUS.FORBIDDEN).json({
      success: false,
      error: `Forbidden: API key lacks required scope '${scope}'`,
      code: ErrorCode.FORBIDDEN,
      requiredScope: scope,
    });
  };
}
