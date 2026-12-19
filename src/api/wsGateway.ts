/**
 * Issue #25 — WebSocket Gateway for Live Network Status & Simulation Streams
 * Issues #296–#299 — security and robustness hardening.
 *
 * Attaches a WebSocket server on path `/ws` to the existing HTTP server.
 *
 * Authentication (#296): WebSocket upgrades bypass Express middleware, so the
 * gateway installs its own `server.on("upgrade")` handler. Upgrades whose URL
 * path is not `/ws` are destroyed. For `/ws` requests the handler applies the
 * same rules as the HTTP edge: the IP blocklist/allowlist from
 * src/middleware/ipFilter.ts (403 on violation) and API-key auth from
 * src/middleware/apiKeyAuth.ts (401 when API_KEYS is configured). Tokens are
 * accepted from the `Authorization: Bearer <key>` header, the `X-API-Key`
 * header, a `token`/`api_key` query-string parameter, or a
 * `Sec-WebSocket-Protocol` subprotocol entry. When no API keys are configured
 * the gateway keeps its historical open behavior.
 *
 * Message protocol (JSON):
 *   Client → Server:
 *     { action: 'subscribe',  channel: 'network_status' }
 *     { action: 'unsubscribe', channel: 'network_status' }
 *     { action: 'simulate',   xdr: string, network?: string, id?: string | number }
 *
 *   Server → Client:
 *     { type: 'subscribed',       channel }
 *     { type: 'unsubscribed',     channel }
 *     { type: 'simulation_result', ...result, id? }
 *     { type: 'simulation_error',  code: string, error: string, id? }
 *     { type: 'network_status',    network, ...status }
 *     { type: 'error',             message: string, code?: string, id? }
 *
 * The `simulate` subscription channel was removed (#297): simulation frames
 * are one-shot requests and are rate limited per connection, so only the
 * `network_status` channel can be subscribed to.
 *
 * Payload limits (#296): frames larger than 256 KiB are rejected by the `ws`
 * server (close code 1009), and each connection has a token-bucket limiter
 * (capacity 5, refill 1 token/second) for `simulate` frames plus a cap of 5
 * concurrent in-flight simulations per socket (#297).
 *
 * Correlation (#298): an optional client-supplied `id` (string or number) is
 * echoed on simulation_result, simulation_error, and error frames.
 *
 * Heartbeat: server pings every 30 s; sockets that do not pong in time are
 * terminated.
 *
 * NOTE: This module requires the `ws` package at runtime.  It degrades
 * gracefully (logs a warning and skips WS setup) when `ws` is not installed,
 * which allows the HTTP server to start normally in environments that have not
 * yet added the dependency.
 */

import http from "http";
import type { Duplex } from "stream";

import { Network, isValidNetwork } from "../config/stellar";
import {
  DEFAULT_NETWORK,
  ERROR_MESSAGES,
  HTTP_STATUS,
  getErrorCodeByMessage,
} from "../constants";
import {
  resolveConfiguredKeys,
  verifyApiKeyToken,
} from "../middleware/apiKeyAuth";
import { isIpAllowed, isIpBlocked } from "../middleware/ipFilter";
import metrics from "../middleware/metrics";
import { onLedgerClose, NetworkStatusResult } from "../services/networkStatus";
import { simulateTransaction } from "../services/simulator";
import { logger } from "../utils/logger";
import { validateXdrInput } from "../utils/validateXdrInput";

// ---------------------------------------------------------------------------
// Minimal type stubs so TypeScript compiles without the `ws` package installed
// ---------------------------------------------------------------------------

interface WsLike {
  isAlive?: boolean;
  subscriptions?: Set<string>;
  abortController?: AbortController;
  inFlightSimulations?: number;
  simulateTokens?: number;
  simulateTokensUpdatedAt?: number;
  on(event: string, listener: (...args: unknown[]) => void): void;
  ping(): void;
  terminate(): void;
  close(code?: number, reason?: string): void;
  send(data: string): void;
  readyState: number;
}

interface WsServerLike {
  on(event: "connection", listener: (ws: WsLike) => void): void;
  emit(event: "connection", ws: WsLike): void;
  clients: Set<WsLike>;
  handleUpgrade(
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
    callback: (ws: WsLike) => void,
  ): void;
  close(): void;
}

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------
const HEARTBEAT_INTERVAL_MS = 30_000;
const MAX_PAYLOAD_BYTES = 256 * 1024;
const SIMULATE_BUCKET_CAPACITY = 5;
const SIMULATE_BUCKET_REFILL_PER_SECOND = 1;
const MAX_CONCURRENT_SIMULATIONS = 5;

// ---------------------------------------------------------------------------
// Gateway singleton
// ---------------------------------------------------------------------------

let wss: WsServerLike | null = null;
let heartbeatTimer: NodeJS.Timeout | null = null;
let removeLedgerCloseListener: (() => void) | null = null;
let removeUpgradeListener: (() => void) | null = null;

function sendJson(ws: WsLike, payload: unknown): void {
  try {
    if (ws.readyState === 1 /* OPEN */) {
      ws.send(JSON.stringify(payload));
    }
  } catch (err) {
    logger.warn({ err }, "wsGateway: failed to send message");
  }
}

/** Correlation-id fragment echoed back on request-scoped replies (#298). */
function idFrame(id: string | number | undefined): Record<string, unknown> {
  return id === undefined ? {} : { id };
}

// ---------------------------------------------------------------------------
// Per-connection token bucket for simulate frames (#296)
// ---------------------------------------------------------------------------

function consumeSimulateToken(ws: WsLike): boolean {
  const now = Date.now();
  const updatedAt = ws.simulateTokensUpdatedAt ?? now;
  const elapsedSeconds = Math.max(0, now - updatedAt) / 1000;
  const refilled =
    (ws.simulateTokens ?? SIMULATE_BUCKET_CAPACITY) +
    elapsedSeconds * SIMULATE_BUCKET_REFILL_PER_SECOND;

  ws.simulateTokensUpdatedAt = now;
  ws.simulateTokens = Math.min(SIMULATE_BUCKET_CAPACITY, refilled);

  if (ws.simulateTokens < 1) {
    return false;
  }

  ws.simulateTokens -= 1;
  return true;
}

function handleMessage(ws: WsLike, raw: string): void {
  try {
    const parsed: unknown = JSON.parse(raw);

    // Crash-proof parsing (#298): reject null, primitives and arrays instead
    // of letting property access on them throw inside the message listener.
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      Array.isArray(parsed)
    ) {
      sendJson(ws, { type: "error", message: "Message must be a JSON object" });
      return;
    }

    const msg = parsed as Record<string, unknown>;

    const rawId = msg.id;
    const id =
      typeof rawId === "string" || typeof rawId === "number"
        ? rawId
        : undefined;

    const action = typeof msg.action === "string" ? msg.action : undefined;

    switch (action) {
      case "subscribe": {
        const channel = msg.channel as string | undefined;
        if (channel !== "network_status") {
          sendJson(ws, {
            type: "error",
            message: "Unknown channel. Valid channels: network_status",
            ...idFrame(id),
          });
          return;
        }
        ws.subscriptions?.add(channel);
        sendJson(ws, { type: "subscribed", channel });
        break;
      }

      case "unsubscribe": {
        const channel = msg.channel as string | undefined;
        if (channel !== "network_status") {
          sendJson(ws, {
            type: "error",
            message: "Unknown channel. Valid channels: network_status",
            ...idFrame(id),
          });
          return;
        }
        ws.subscriptions?.delete(channel);
        sendJson(ws, { type: "unsubscribed", channel });
        break;
      }

      case "simulate": {
        // Rate limit first so malformed or flooding clients are throttled
        // regardless of payload validity (#296).
        if (!consumeSimulateToken(ws)) {
          sendJson(ws, {
            type: "error",
            code: "rate_limited",
            message: "Simulate rate limit exceeded",
            ...idFrame(id),
          });
          return;
        }

        const xdrCheck = validateXdrInput(msg.xdr);
        if (!xdrCheck.valid) {
          sendJson(ws, {
            type: "simulation_error",
            code: "invalid_xdr",
            error: xdrCheck.error ?? ERROR_MESSAGES.MISSING_XDR,
            ...idFrame(id),
          });
          return;
        }

        const networkRaw = msg.network;
        let network: Network = DEFAULT_NETWORK;
        if (networkRaw !== undefined) {
          if (!isValidNetwork(networkRaw)) {
            sendJson(ws, {
              type: "simulation_error",
              code: "invalid_network",
              error: ERROR_MESSAGES.INVALID_NETWORK,
              ...idFrame(id),
            });
            return;
          }
          network = networkRaw;
        }

        if ((ws.inFlightSimulations ?? 0) >= MAX_CONCURRENT_SIMULATIONS) {
          sendJson(ws, {
            type: "simulation_error",
            code: "concurrency_limit",
            error: "Too many concurrent simulations",
            ...idFrame(id),
          });
          return;
        }

        const xdr = msg.xdr as string;
        const signal = ws.abortController?.signal;

        ws.inFlightSimulations = (ws.inFlightSimulations ?? 0) + 1;
        metrics.incrementActiveSimulations();
        metrics.recordXdrBytes(Buffer.byteLength(xdr, "utf8"));

        const startedAt = Date.now();
        const recordOutcome = (success: boolean): void => {
          metrics.recordSimulation(network, success);
          metrics.recordSimulationDuration(
            network,
            (Date.now() - startedAt) / 1000,
          );
        };

        simulateTransaction(xdr, network, signal)
          .then((result) => {
            const success =
              (result as { success?: boolean } | null)?.success !== false;
            recordOutcome(success);
            // Discard results that resolved after the socket went away (#297).
            if (signal?.aborted) return;
            sendJson(ws, {
              type: "simulation_result",
              ...idFrame(id),
              ...result,
            });
          })
          .catch((err: unknown) => {
            recordOutcome(false);
            if (signal?.aborted) return;
            const message =
              err instanceof Error
                ? err.message
                : ERROR_MESSAGES.UNEXPECTED_ERROR;
            sendJson(ws, {
              type: "simulation_error",
              code: getErrorCodeByMessage(
                message,
                HTTP_STATUS.INTERNAL_SERVER_ERROR,
              ),
              error: message,
              ...idFrame(id),
            });
          })
          .finally(() => {
            ws.inFlightSimulations = Math.max(
              0,
              (ws.inFlightSimulations ?? 1) - 1,
            );
            metrics.decrementActiveSimulations();
          });
        break;
      }

      default:
        sendJson(ws, {
          type: "error",
          message: `Unknown action: ${String(action)}`,
          ...idFrame(id),
        });
    }
  } catch (err) {
    // Defensive catch-all (#298): no TypeError thrown while handling a frame
    // may escape the message listener.
    logger.warn({ err }, "wsGateway: error while handling message");
    sendJson(ws, { type: "error", message: "Failed to handle message" });
  }
}

// ---------------------------------------------------------------------------
// Upgrade authentication (#296)
// ---------------------------------------------------------------------------

function extractWsAuthToken(
  req: http.IncomingMessage,
  query: URLSearchParams,
): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string") {
    const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    if (match) {
      return match[1];
    }
  }

    case "simulate": {
      const xdr = msg.xdr as string | undefined;
      const network = (msg.network as Network | undefined) || DEFAULT_NETWORK;
      const id = msg.id;

      if (!xdr) {
        sendJson(ws, {
          type: "simulation_error",
          ...(id !== undefined ? { id } : {}),
          error: "Missing required field: xdr",
        });
        return;
      }
    }
  }

      simulateTransaction(xdr, network)
        .then((result) => {
          sendJson(ws, {
            type: "simulation_result",
            ...(id !== undefined ? { id } : {}),
            ...result,
          });
        })
        .catch((err: unknown) => {
          sendJson(ws, {
            type: "simulation_error",
            ...(id !== undefined ? { id } : {}),
            error: err instanceof Error ? err.message : "Simulation failed",
          });
        });
      break;
    }
  }

  server.handleUpgrade(req, socket, head, (ws) => {
    server.emit("connection", ws);
  });
}

function resetSocketState(ws: WsLike): void {
  try {
    ws.subscriptions?.clear();
    ws.abortController?.abort();
    ws.inFlightSimulations = 0;
    ws.simulateTokens = SIMULATE_BUCKET_CAPACITY;
    ws.simulateTokensUpdatedAt = undefined;
  } catch (err) {
    logger.warn({ err }, "wsGateway: failed to reset socket state");
  }
}

/**
 * Attach the WebSocket gateway to an existing HTTP server.
 * Returns a teardown function that closes the WS server and clears timers.
 */
export function attachWsGateway(server: http.Server): () => void {
  // Dynamically require ws so the module can be loaded without it installed.
  let WsServer: new (opts: Record<string, unknown>) => WsServerLike;
  try {
    const wsModule = require("ws") as {
      Server: new (opts: Record<string, unknown>) => WsServerLike;
    };
    WsServer = wsModule.Server;
  } catch {
    logger.warn(
      "wsGateway: `ws` package not found — WebSocket gateway is disabled. " +
        'Add "ws" to dependencies to enable it.',
    );
    return () => void 0;
  }

  // noServer mode: upgrades are authenticated explicitly below (#296).
  // `path` is retained for observability of the intended mount point; `ws`
  // only performs its own upgrade handling when constructed with `server`.
  wss = new WsServer({
    noServer: true,
    path: "/ws",
    maxPayload: MAX_PAYLOAD_BYTES,
  });

  // Manual upgrade handler: apply IP filtering and API-key auth before the
  // handshake completes, because Express middleware never sees upgrades.
  const upgradeListener = (
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): void => {
    const current = wss;
    if (!current) {
      socket.destroy();
      return;
    }
    handleUpgrade(current, req, socket, head);
  };
  server.on("upgrade", upgradeListener);
  removeUpgradeListener = () => {
    server.removeListener("upgrade", upgradeListener);
  };

  // Ledger-close broadcaster: forward fresh status to all network_status subscribers.
  removeLedgerCloseListener = onLedgerClose(
    (network: Network, status: NetworkStatusResult) => {
      if (!wss) return;
      for (const client of wss.clients) {
        if (client.subscriptions?.has("network_status")) {
          sendJson(client, { type: "network_status", network, ...status });
        }
      }
    },
  );

  // Handle new connections.
  wss.on("connection", (ws: WsLike) => {
    ws.isAlive = true;
    ws.subscriptions = new Set();
    ws.abortController = new AbortController();
    ws.inFlightSimulations = 0;
    ws.simulateTokens = SIMULATE_BUCKET_CAPACITY;
    ws.simulateTokensUpdatedAt = Date.now();

    ws.on("pong", () => {
      ws.isAlive = true;
    });

    ws.on("message", (data: unknown) => {
      handleMessage(ws, String(data));
    });

    ws.on("close", () => {
      // Abort in-flight simulations so their results are discarded (#297).
      resetSocketState(ws);
    });

    ws.on("error", (err: unknown) => {
      logger.warn({ err }, "wsGateway: socket error");
    });
  });

  // Heartbeat: ping all clients every 30 s, terminate those that don't pong.
  heartbeatTimer = setInterval(() => {
    if (!wss) return;
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, HEARTBEAT_INTERVAL_MS);

  logger.info("wsGateway: WebSocket server attached on path /ws");

  return () => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (removeLedgerCloseListener) {
      removeLedgerCloseListener();
      removeLedgerCloseListener = null;
    }
    if (removeUpgradeListener) {
      removeUpgradeListener();
      removeUpgradeListener = null;
    }
    if (wss) {
      // Close live connections first (#299) and clear their per-socket state.
      for (const ws of wss.clients) {
        try {
          resetSocketState(ws);
          if (typeof ws.close === "function") {
            ws.close(1001, "Server shutting down");
          }
        } catch (err) {
          logger.warn({ err }, "wsGateway: failed to close client socket");
        }
      }
      wss.close();
      wss = null;
    }
  };
}
