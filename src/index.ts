// dotenv must be configured before any other imports that read process.env
// eslint-disable-next-line import-x/order
import dotenv from "dotenv";
dotenv.config();

// Initialize OpenTelemetry before Express and other instrumented modules load
// eslint-disable-next-line import-x/order
import { initTracing, shutdownTracing } from "./tracing";
initTracing();

const _startupBegin = process.hrtime.bigint();

import crypto from "crypto";
import path from "path";
import zlib from "zlib";

import compression from "compression";
import cors from "cors";
import express from "express";
import type { Request, Response, NextFunction } from "express";
import helmet from "helmet";

import routes from "./api/routes";
import { attachWsGateway } from "./api/wsGateway";
import { env } from "./config/env";
import { apiKeyAuth } from "./middleware/apiKeyAuth";
import { bruteForceMiddleware } from "./middleware/bruteForce";
import { contentTypeMiddleware } from "./middleware/contentType";
import { closeCounterStore } from "./middleware/counterStore";
import { errorHandler } from "./middleware/errorHandler";
import { httpCacheMiddleware } from "./middleware/httpCache";
import { ipFilterMiddleware } from "./middleware/ipFilter";
import { metricsMiddleware, metrics } from "./middleware/metrics";
import { requestIdMiddleware } from "./middleware/requestId";
import { requestLogger } from "./middleware/requestLogger";
import { responseTimeMiddleware } from "./middleware/responseTime";
import { timeoutMiddleware } from "./middleware/timeout";
import { closeCache, getCache, getCacheHealth } from "./services/cache";
import { logger } from "./utils/logger";

const app = express();
const PORT = parseInt(process.env.PORT || "3000", 10);
const COMPRESSION_THRESHOLD = parseInt(
  process.env.COMPRESSION_THRESHOLD || "1024",
  10,
);

const CORS_MAX_AGE_SECONDS = 86400;

/**
 * Convert an approved wildcard pattern (e.g. `*.stellar.org`) into an exact
 * host regex. Only a single leading `*.` label is supported so that patterns
 * cannot be abused to match arbitrary hosts (e.g. `*.stellar.org.evil.com`).
 */
function wildcardToRegex(pattern: string): RegExp | null {
  const trimmed = pattern.trim().toLowerCase();
  if (!trimmed.startsWith("*.")) return null;
  const suffix = trimmed.slice(2);
  if (!suffix || suffix.includes("*")) return null;
  const escaped = suffix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Match `https://<subdomain>.<suffix>` with an optional port and no path.
  return new RegExp(`^https?:\\/\\/([a-z0-9-]+\\.)+${escaped}(:\\d+)?$`, "i");
}

function buildCorsOptions(): cors.CorsOptions {
  const allowedOrigins = env.CORS_ALLOWED_ORIGINS;
  const allowCredentials = env.CORS_ALLOW_CREDENTIALS;
  const allowAuthorizationHeader = env.CORS_ALLOW_AUTHORIZATION_HEADER;

  const exactOrigins = new Set<string>();
  const wildcardPatterns: RegExp[] = [];

  for (const entry of allowedOrigins) {
    const normalized = entry.trim().toLowerCase();
    if (!normalized) continue;
    if (normalized === "*") {
      // Wildcard `*` is unsafe when credentials or authorization headers are
      // permitted; ignore it in that case rather than silently allowing all.
      if (allowCredentials || allowAuthorizationHeader) continue;
      exactOrigins.add("*");
      continue;
    }
    const regex = wildcardToRegex(normalized);
    if (regex) {
      wildcardPatterns.push(regex);
    } else {
      exactOrigins.add(normalized.replace(/\/$/, ""));
    }
  }

  const allowAll = exactOrigins.has("*");

  const originValidator: cors.CorsOptions["origin"] = (
    requestOrigin,
    callback,
  ) => {
    // Requests without an Origin header (same-origin, curl, server-to-server)
    // are not subject to CORS and are allowed through.
    if (!requestOrigin) {
      callback(null, true);
      return;
    }

    if (allowAll) {
      callback(null, true);
      return;
    }

    const normalized = requestOrigin.trim().toLowerCase().replace(/\/$/, "");

    if (exactOrigins.has(normalized)) {
      callback(null, true);
      return;
    }

    if (wildcardPatterns.some((regex) => regex.test(normalized))) {
      callback(null, true);
      return;
    }

    callback(null, false);
  };

  return {
    origin: originValidator,
    credentials: allowCredentials,
    maxAge: CORS_MAX_AGE_SECONDS,
    allowedHeaders: allowAuthorizationHeader
      ? [
          "Content-Type",
          "Authorization",
          "X-API-Key",
          "X-Admin-Key",
          "X-Request-Id",
          "If-None-Match",
          "Cache-Control",
          "Accept-Language",
        ]
      : [
          "Content-Type",
          "X-API-Key",
          "X-Admin-Key",
          "X-Request-Id",
          "If-None-Match",
          "Cache-Control",
          "Accept-Language",
        ],
    exposedHeaders: [
      "X-Cache",
      "X-Simulation-Mode",
      "X-Request-Id",
      "ETag",
      "Retry-After",
      "RateLimit-Limit",
      "RateLimit-Remaining",
      "RateLimit-Reset",
    ],
    optionsSuccessStatus: 204,
  };
}

// Ensure caches key on Origin so responses are not shared across origins.
app.use((req, res, next) => {
  const existing = res.getHeader("Vary");
  const varyValues = new Set(
    (Array.isArray(existing) ? existing : existing ? [String(existing)] : [])
      .flatMap((v) => String(v).split(","))
      .map((v) => v.trim())
      .filter(Boolean),
  );
  varyValues.add("Origin");
  res.setHeader("Vary", Array.from(varyValues).join(", "));
  next();
});

app.use(cors(buildCorsOptions()));
app.use(
  helmet({
    contentSecurityPolicy: {
      // OWASP API Security: APIs typically should not serve executable
      // content to browsers. Keep a very restrictive CSP suitable for
      // a JSON API while permitting same-origin connections for tooling
      // (e.g. Swagger UI in non-production). The chosen directives:
      // - default-src 'none' : deny everything by default
      // - base-uri 'none'    : prevent base tag attacks
      // - object-src 'none'  : disallow plugins
      // - frame-ancestors 'none' : prevent clickjacking / framing
      // - form-action 'none' : disallow form submissions
      // - script-src 'self'  : only allow scripts from same origin (needed for dev docs)
      // - style-src 'self'   : only allow styles from same origin
      // - img-src 'none'     : disallow images
      // - connect-src 'self' : allow fetch/XHR to same origin
      // These choices align with OWASP guidance to minimise browser-executable
      // surface for API responses while keeping developer tooling functional.
      directives: {
        defaultSrc: ["'none'"],
        baseUri: ["'none'"],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        formAction: ["'none'"],
        // Allow same-origin scripts/styles/connects to support Swagger UI during
        // development. In production the UI is not enabled and these remain safe.
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        imgSrc: ["'none'"],
        connectSrc: ["'self'"],
      },
    },
    referrerPolicy: { policy: "no-referrer" },
  }),
);
app.use((_req, res, next) => {
  res.setHeader(
    "Permissions-Policy",
    "accelerometer=(),ambient-light-sensor=(),autoplay=(),battery=(),camera=(),cross-origin-isolated=(),display-capture=(),document-domain=(),encrypted-media=(),execution-while-not-rendered=(),execution-while-out-of-viewport=(),fullscreen=(),geolocation=(),gyroscope=(),keyboard-map=(),magnetometer=(),microphone=(),midi=(),navigation-override=(),payment=(),picture-in-picture=(),publickey-credentials-get=(),screen-wake-lock=(),sync-xhr=(),usb=(),web-share=(),xr-spatial-tracking=()",
  );
  next();
});
/**
 * Custom Brotli compression middleware (#38).
 * Runs BEFORE the gzip middleware. When the client sends Accept-Encoding: br
 * and the response body exceeds COMPRESSION_THRESHOLD, the response is
 * Brotli-compressed. Otherwise falls through to the gzip middleware.
 * Health endpoints bypass compression entirely.
 */
function brotliMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  // Skip health endpoints
  if (req.path.startsWith("/api/v1/health")) {
    next();
    return;
  }

  const acceptEncoding = (req.headers["accept-encoding"] as string) ?? "";
  if (!acceptEncoding.includes("br")) {
    next();
    return;
  }

  const originalWrite = res.write.bind(res) as typeof res.write;
  const originalEnd = res.end.bind(res) as typeof res.end;

  const chunks: Buffer[] = [];
  let headersSent = false;

  const finalize = (body: Buffer) => {
    if (body.length < COMPRESSION_THRESHOLD) {
      // Below threshold — send uncompressed
      originalWrite(body);
      originalEnd();
      return;
    }

    const brotli = zlib.createBrotliCompress();
    const compressed: Buffer[] = [];

    brotli.on("data", (chunk: Buffer) => compressed.push(chunk));
    brotli.on("end", () => {
      if (res.headersSent) {
        originalWrite(body);
        originalEnd();
        return;
      }
      const result = Buffer.concat(compressed);
      res.setHeader("Content-Encoding", "br");
      res.removeHeader("Content-Length");
      originalWrite(result);
      originalEnd();
    });
    brotli.on("error", () => {
      // Fallback: send uncompressed on error
      originalWrite(body);
      originalEnd();
    });

    brotli.end(body);
  };

  // Intercept write
  res.write = function (
    chunk: unknown,
    encodingOrCallback?: BufferEncoding | ((err?: Error | null) => void),
    callback?: (err?: Error | null) => void,
  ): boolean {
    if (!headersSent) {
      headersSent = true;
    }
    const buf =
      chunk instanceof Buffer
        ? chunk
        : Buffer.from(
            chunk as string,
            typeof encodingOrCallback === "string"
              ? encodingOrCallback
              : "utf8",
          );
    chunks.push(buf);
    if (typeof encodingOrCallback === "function") {
      encodingOrCallback();
    } else if (typeof callback === "function") {
      callback();
    }
    return true;
  } as typeof res.write;

  // Intercept end
  res.end = function (
    chunk?: unknown,
    encodingOrCallback?: BufferEncoding | (() => void),
    callback?: () => void,
  ): Response {
    if (chunk !== undefined && chunk !== null) {
      const buf =
        chunk instanceof Buffer
          ? chunk
          : Buffer.from(
              chunk as string,
              typeof encodingOrCallback === "string"
                ? encodingOrCallback
                : "utf8",
            );
      chunks.push(buf);
    }
    if (typeof encodingOrCallback === "function") {
      encodingOrCallback();
    } else if (typeof callback === "function") {
      callback();
    }
    finalize(Buffer.concat(chunks));
    return res;
  } as typeof res.end;

  next();
}

app.use(brotliMiddleware);
const gzipCompression = compression({ threshold: COMPRESSION_THRESHOLD });
app.use((req, res, next) => {
  const acceptEncoding = (req.headers["accept-encoding"] as string) ?? "";
  if (acceptEncoding.includes("br") && !req.path.startsWith("/api/v1/health")) {
    next();
    return;
  }
  gzipCompression(req, res, next);
});

// Route-specific body parsers: batch endpoints accept larger payloads (2MB)
// while all other routes are capped at 250kb to prevent memory-based DoS.
// The batch parser must be registered before the general parser so the larger
// limit only applies to batch endpoints.
const BATCH_BODY_LIMIT = "2mb";
const DEFAULT_BODY_LIMIT = "250kb";

const captureRawBody = (
  req: Request,
  _res: Response,
  buf: Buffer,
): void => {
  (req as Request & { rawBody?: Buffer }).rawBody = buf;
};

const batchJsonParser = express.json({
  limit: BATCH_BODY_LIMIT,
  verify: captureRawBody,
});
const defaultJsonParser = express.json({
  limit: DEFAULT_BODY_LIMIT,
  verify: captureRawBody,
});

const BATCH_ROUTE_PATTERN = /^\/api\/v1\/(simulate\/batch|batch)(\/|$)/i;

app.use(contentTypeMiddleware);

app.use((req, res, next) => {
  if (BATCH_ROUTE_PATTERN.test(req.path)) {
    batchJsonParser(req, res, next);
    return;
  }
  defaultJsonParser(req, res, next);
});
app.use(responseTimeMiddleware);
app.use(ipFilterMiddleware);
app.use(requestIdMiddleware);
app.use(requestLogger);
app.use(metricsMiddleware);
app.use(timeoutMiddleware);
app.use(bruteForceMiddleware);
app.use(httpCacheMiddleware);

// Interactive API Playground (Scalar UI) & Swagger UI — development only
if (process.env.NODE_ENV !== "production") {
  const YAML = require("yaml") as { parse: (s: string) => unknown };
  const fs = require("fs") as typeof import("fs");
  const specPath = path.join(__dirname, "..", "openapi.yaml");

  if (fs.existsSync(specPath)) {
    const spec = YAML.parse(fs.readFileSync(specPath, "utf8")) as Record<
      string,
      unknown
    >;

    let apiReference:
      | ((opts: Record<string, unknown>) => express.RequestHandler)
      | undefined;
    try {
      const scalarPkg = "@scalar/express-api-reference";
      ({ apiReference } = require(scalarPkg) as {
        apiReference: (opts: Record<string, unknown>) => express.RequestHandler;
      });
    } catch {
      apiReference = undefined;
    }

    if (apiReference) {
      // Relax CSP for the interactive API playground so Scalar assets and Testnet
      // "Try It" requests work in non-production environments.
      const docsCspMiddleware: express.RequestHandler = (_req, res, next) => {
        res.setHeader(
          "Content-Security-Policy",
          [
            "default-src 'self'",
            "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net",
            "style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://fonts.googleapis.com",
            "font-src 'self' data: https://fonts.gstatic.com https://cdn.jsdelivr.net",
            "img-src 'self' data: https:",
            "connect-src 'self' https://soroban-testnet.stellar.org https://horizon-testnet.stellar.org https://soroban-rpc.mainnet.stellar.gateway.fm",
          ].join("; "),
        );
        next();
      };

      const scalarHandler = apiReference({
        spec: { content: spec },
        theme: "purple",
        layout: "modern",
        showSidebar: true,
        defaultHttpClient: {
          targetKey: "js",
          clientKey: "fetch",
        },
        hiddenClients: [],
        authentication: {
          preferredSecurityScheme: "ApiKeyHeader",
          apiKey: {
            token: process.env.API_KEY || "testnet-demo-key",
          },
        },
        metaData: {
          title: "Stellar Footprint Service — Interactive API Playground",
        },
        customCss: `
        @media (max-width: 768px) {
          .scalar-api-reference { font-size: 14px; }
          .scalar-card, pre, code { max-width: 100%; overflow-x: auto; }
        }
      `,
      });

      app.use("/api/docs", docsCspMiddleware, scalarHandler);
      app.use("/api/reference", docsCspMiddleware, scalarHandler);
    }
  }
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

app.get("/metrics", async (req, res) => {
  const metricsAuthToken =
    process.env.METRICS_AUTH_TOKEN || process.env.ADMIN_API_KEY;

  if (metricsAuthToken) {
    const authHeader = req.headers.authorization ?? "";
    const prefix = "Bearer ";
    const provided = authHeader.startsWith(prefix)
      ? authHeader.slice(prefix.length)
      : "";
    if (!provided || !constantTimeEquals(provided, metricsAuthToken)) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
  }

  try {
    res.set("Content-Type", "text/plain");
    res.end(await metrics.getMetrics());
  } catch (error: unknown) {
    res.status(500).end(error instanceof Error ? error.message : String(error));
  }
});

app.use("/api/v1", apiKeyAuth, routes);

app.use("/api/*path", (req, res) => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const _p = ((req.params as any)["0"] ?? (req.params as any)["path"]) || "";
  res.redirect(
    308,
    `/api/v1/${_p}${req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : ""}`,
  );
});

app.use(errorHandler);

if (require.main === module) {
  const KEEP_ALIVE_TIMEOUT_MS = parseInt(
    process.env.KEEP_ALIVE_TIMEOUT_MS || "65000",
    10,
  );
  const HEADERS_TIMEOUT_MS = parseInt(
    process.env.HEADERS_TIMEOUT_MS || "66000",
    10,
  );

  const server = app.listen(PORT, () => {
    const coldStartMs = Number(process.hrtime.bigint() - _startupBegin) / 1e6;
    logger.info(
      {
        port: PORT,
        nodeVersion: process.version,
        environment: process.env.NODE_ENV || "development",
        coldStartMs: Math.round(coldStartMs),
      },
      "stellar-footprint-service started",
    );
    if (typeof process.send === "function") {
      process.send("ready");
    }
  });

  // Warm the cache in the background. Redis initialization must never block
  // server boot: if Redis is unreachable, the cache falls back to in-memory
  // storage (when ALLOW_CACHE_FALLBACK is enabled) and the server keeps
  // serving traffic. Errors are logged as warnings, never fatal.
  void (async () => {
    try {
      getCache();
      if (getCacheHealth().redis === "healthy") {
        logger.info("Cache initialized with Redis backend");
      } else {
        logger.warn(
          "Redis unavailable at startup; cache operating in fallback mode",
        );
      }
    } catch (err) {
      logger.warn(
        { err },
        "Cache initialization failed; continuing with fallback cache",
      );
    }
  })();

  // Attach WebSocket gateway on /ws (gracefully skipped if `ws` is not installed).
  const teardownWs = attachWsGateway(server);

  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = HEADERS_TIMEOUT_MS;

  let isShuttingDown = false;

  const shutdown = (signal: string) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    logger.info(`${signal} received, shutting down gracefully`);

    const forceExitTimer = setTimeout(() => {
      logger.warn("Forced exit after 10s shutdown timeout");
      process.exit(1);
    }, 10_000);
    forceExitTimer.unref();

    // Close live WebSocket connections before the HTTP server stops
    // listening (#299), so in-flight simulations are aborted promptly.
    try {
      teardownWs();
    } catch (wsErr) {
      logger.error({ err: wsErr }, "Error closing WebSocket gateway");
    }

    server.close(async (err) => {
      clearTimeout(forceExitTimer);
      if (err) {
        logger.error({ err }, "Error closing HTTP server");
      }

      try {
        await Promise.allSettled([closeCache(), closeCounterStore()]);
        logger.info("Redis connections closed, exiting");
      } catch (cleanupErr) {
        logger.error({ err: cleanupErr }, "Error during shutdown cleanup");
      }

      process.exit(err ? 1 : 0);
    });
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("unhandledRejection", (reason) => {
    logger.error({ reason }, "Unhandled rejection");
  });
}

export default app;
