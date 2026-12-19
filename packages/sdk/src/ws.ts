import { StellarFootprintError } from "./errors";
import type {
  SimulateOptions,
  SimulateResult,
  WsChannel,
  WsClientConfig,
  WsConstructor,
  WsErrorMessage,
  WsLike,
  WsNetworkStatusMessage,
  WsServerMessage,
  WsSimulationErrorMessage,
  WsSimulationResultMessage,
  WsSubscribedMessage,
  WsUnsubscribedMessage,
} from "./types";

const DEFAULT_WS_URL = "ws://localhost:3000/ws";
const WS_OPEN = 1;

export type WsEventMap = {
  open: void;
  close: { code?: number; reason?: string };
  error: unknown;
  message: WsServerMessage;
  subscribed: WsSubscribedMessage;
  unsubscribed: WsUnsubscribedMessage;
  simulation_result: WsSimulationResultMessage;
  simulation_error: WsSimulationErrorMessage;
  network_status: WsNetworkStatusMessage;
  server_error: WsErrorMessage;
};

type EventKey = keyof WsEventMap;
type Listener<K extends EventKey> = (payload: WsEventMap[K]) => void;

interface PendingRequest<T> {
  resolve: (value: T) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function normalizeWsUrl(rawUrl?: string): string {
  const input = (rawUrl ?? DEFAULT_WS_URL).trim();
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    return input;
  }

  if (parsed.protocol === "http:") {
    parsed.protocol = "ws:";
  } else if (parsed.protocol === "https:") {
    parsed.protocol = "wss:";
  }

  if (
    parsed.pathname === "" ||
    parsed.pathname === "/" ||
    parsed.pathname === "/api/v1" ||
    parsed.pathname === "/api/v1/"
  ) {
    parsed.pathname = "/ws";
  }

  return parsed.toString();
}

export class StellarFootprintWsClient {
  private readonly url: string;
  private readonly headers: Record<string, string>;
  private readonly reconnectEnabled: boolean;
  private readonly maxReconnectAttempts: number;
  private readonly reconnectDelayMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly requestTimeoutMs: number;
  private readonly WsCtor: WsConstructor;

  private ws: WsLike | null = null;
  private connectPromise: Promise<void> | null = null;
  private closedByClient = false;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private requestSeq = 0;

  private readonly activeSubscriptions = new Set<WsChannel>();
  private readonly pendingSimulations = new Map<
    string,
    PendingRequest<SimulateResult>
  >();
  private readonly pendingOrder: string[] = [];
  private readonly pendingAcks = new Map<string, PendingRequest<void>[]>();
  private readonly listeners = new Map<EventKey, Set<Listener<never>>>();

  constructor(config: WsClientConfig = {}) {
    this.url = normalizeWsUrl(config.url);
    this.headers = {
      ...(config.headers ?? {}),
      ...(config.apiKey ? { "x-api-key": config.apiKey } : {}),
      ...(config.token ? { Authorization: `Bearer ${config.token}` } : {}),
    };
    this.reconnectEnabled = config.reconnect ?? true;
    this.maxReconnectAttempts = Math.max(0, config.maxReconnectAttempts ?? 5);
    this.reconnectDelayMs = Math.max(50, config.reconnectDelayMs ?? 500);
    this.heartbeatIntervalMs = Math.max(0, config.heartbeatIntervalMs ?? 0);
    this.requestTimeoutMs = Math.max(100, config.requestTimeoutMs ?? 30_000);

    const ctor =
      config.WebSocket ??
      (globalThis as unknown as { WebSocket?: WsConstructor }).WebSocket;
    if (typeof ctor !== "function") {
      throw new StellarFootprintError(
        "No WebSocket implementation available. Provide config.WebSocket or run in Node.js >= 22 / a modern browser.",
      );
    }
    this.WsCtor = ctor;
  }

  public get isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WS_OPEN;
  }

  public on<K extends EventKey>(event: K, listener: Listener<K>): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener as Listener<never>);
    return () => this.off(event, listener);
  }

  public off<K extends EventKey>(event: K, listener: Listener<K>): void {
    this.listeners.get(event)?.delete(listener as Listener<never>);
  }

  private emit<K extends EventKey>(event: K, payload: WsEventMap[K]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const listener of set) {
      (listener as Listener<K>)(payload);
    }
  }

  public async connect(): Promise<void> {
    if (this.isConnected) {
      return;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.closedByClient = false;
    this.connectPromise = new Promise<void>((resolve, reject) => {
      let settled = false;
      const hasHeaders = Object.keys(this.headers).length > 0;
      const socket = hasHeaders
        ? new this.WsCtor(this.url, { headers: this.headers })
        : new this.WsCtor(this.url);
      this.ws = socket;

      const onOpen = (): void => {
        this.reconnectAttempts = 0;
        this.startHeartbeat();
        this.emit("open", undefined);

        for (const channel of this.activeSubscriptions) {
          this.sendRaw({ action: "subscribe", channel });
        }

        if (!settled) {
          settled = true;
          this.connectPromise = null;
          resolve();
        }
      };

      const onMessage = (event: { data: unknown }): void => {
        this.handleRawMessage(String(event.data));
      };

      const onError = (err: unknown): void => {
        this.emit("error", err);
        if (!settled) {
          settled = true;
          this.connectPromise = null;
          reject(
            err instanceof Error
              ? err
              : new StellarFootprintError("WebSocket connection error"),
          );
        }
      };

      const onClose = (event: { code?: number; reason?: string }): void => {
        this.stopHeartbeat();
        this.ws = null;
        this.emit("close", event ?? {});

        if (!settled) {
          settled = true;
          this.connectPromise = null;
          reject(new StellarFootprintError("WebSocket closed before opening"));
        }

        if (!this.closedByClient && this.reconnectEnabled) {
          this.scheduleReconnect();
        } else {
          this.rejectAllPending(
            new StellarFootprintError("WebSocket connection closed"),
          );
        }
      };

      socket.onopen = onOpen;
      socket.onmessage = onMessage;
      socket.onerror = onError;
      socket.onclose = onClose;
    });

    return this.connectPromise;
  }

  public async subscribe(channel: WsChannel): Promise<void> {
    await this.connect();
    this.activeSubscriptions.add(channel);
    const ackPromise = this.awaitAck(`subscribed:${channel}`);
    this.sendRaw({ action: "subscribe", channel });
    return ackPromise;
  }

  public async unsubscribe(channel: WsChannel): Promise<void> {
    this.activeSubscriptions.delete(channel);
    if (!this.isConnected) {
      return;
    }
    const ackPromise = this.awaitAck(`unsubscribed:${channel}`);
    this.sendRaw({ action: "unsubscribe", channel });
    return ackPromise;
  }

  public async simulate(
    xdr: string,
    options: SimulateOptions = {},
  ): Promise<SimulateResult> {
    if (!xdr || typeof xdr !== "string") {
      throw new StellarFootprintError(
        "Transaction XDR must be a non-empty string",
      );
    }

    await this.connect();
    const id = `sfe-${++this.requestSeq}`;

    return new Promise<SimulateResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingSimulations.delete(id);
        this.removePendingOrder(id);
        reject(new StellarFootprintError("WebSocket simulation timed out"));
      }, this.requestTimeoutMs);

      this.pendingSimulations.set(id, { resolve, reject, timer });
      this.pendingOrder.push(id);

      this.sendRaw({
        action: "simulate",
        xdr,
        ...(options.network !== undefined ? { network: options.network } : {}),
        id,
      });
    });
  }

  public close(code?: number, reason?: string): void {
    this.closedByClient = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.stopHeartbeat();
    this.rejectAllPending(
      new StellarFootprintError("WebSocket closed by client"),
    );
    if (this.ws) {
      this.ws.close(code, reason);
      this.ws = null;
    }
    this.connectPromise = null;
  }

  private sendRaw(payload: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WS_OPEN) {
      throw new StellarFootprintError("WebSocket is not connected");
    }
    this.ws.send(JSON.stringify(payload));
  }

  private awaitAck(key: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const queue = this.pendingAcks.get(key);
        if (queue) {
          const idx = queue.findIndex((p) => p.timer === timer);
          if (idx !== -1) queue.splice(idx, 1);
          if (queue.length === 0) this.pendingAcks.delete(key);
        }
        reject(new StellarFootprintError(`Timed out waiting for ${key}`));
      }, this.requestTimeoutMs);

      const list = this.pendingAcks.get(key) ?? [];
      list.push({ resolve, reject, timer });
      this.pendingAcks.set(key, list);
    });
  }

  private resolveAck(key: string): void {
    const list = this.pendingAcks.get(key);
    if (!list || list.length === 0) return;
    const item = list.shift()!;
    clearTimeout(item.timer);
    if (list.length === 0) {
      this.pendingAcks.delete(key);
    }
    item.resolve();
  }

  private handleRawMessage(raw: string): void {
    let msg: WsServerMessage;
    try {
      msg = JSON.parse(raw) as WsServerMessage;
    } catch {
      this.emit("error", new StellarFootprintError("Invalid JSON from server"));
      return;
    }

    this.emit("message", msg);

    switch (msg.type) {
      case "subscribed":
        this.emit("subscribed", msg);
        this.resolveAck(`subscribed:${msg.channel}`);
        break;
      case "unsubscribed":
        this.emit("unsubscribed", msg);
        this.resolveAck(`unsubscribed:${msg.channel}`);
        break;
      case "network_status":
        this.emit("network_status", msg);
        break;
      case "simulation_result": {
        this.emit("simulation_result", msg);
        const targetId =
          msg.id !== undefined ? String(msg.id) : this.pendingOrder[0];
        if (targetId && this.pendingSimulations.has(targetId)) {
          const pending = this.pendingSimulations.get(targetId)!;
          this.pendingSimulations.delete(targetId);
          this.removePendingOrder(targetId);
          clearTimeout(pending.timer);
          pending.resolve(msg);
        }
        break;
      }
      case "simulation_error": {
        this.emit("simulation_error", msg);
        const targetId =
          msg.id !== undefined ? String(msg.id) : this.pendingOrder[0];
        if (targetId && this.pendingSimulations.has(targetId)) {
          const pending = this.pendingSimulations.get(targetId)!;
          this.pendingSimulations.delete(targetId);
          this.removePendingOrder(targetId);
          clearTimeout(pending.timer);
          pending.reject(new StellarFootprintError(msg.error));
        }
        break;
      }
      case "error":
        this.emit("server_error", msg);
        break;
    }
  }

  private removePendingOrder(id: string): void {
    const idx = this.pendingOrder.indexOf(id);
    if (idx !== -1) {
      this.pendingOrder.splice(idx, 1);
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [, pending] of this.pendingSimulations) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pendingSimulations.clear();
    this.pendingOrder.length = 0;

    for (const [, queue] of this.pendingAcks) {
      for (const pending of queue) {
        clearTimeout(pending.timer);
        pending.reject(err);
      }
    }
    this.pendingAcks.clear();
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    if (this.heartbeatIntervalMs <= 0) return;
    this.heartbeatTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === WS_OPEN) {
        this.ws.ping?.();
      }
    }, this.heartbeatIntervalMs);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      this.rejectAllPending(
        new StellarFootprintError("WebSocket reconnect attempts exhausted"),
      );
      return;
    }
    const delay = this.reconnectDelayMs * 2 ** this.reconnectAttempts;
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect().catch(() => {
        // onClose / onError handles subsequent retry scheduling
      });
    }, delay);
  }
}
