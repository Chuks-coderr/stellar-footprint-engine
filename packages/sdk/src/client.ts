import { StellarFootprintError } from "./errors";
import type {
  AllNetworkStatusResult,
  BatchSimulateOptions,
  BatchSimulateResult,
  BatchStreamEvent,
  BatchStreamOptions,
  BatchTransactionInput,
  CacheInvalidationResult,
  ContractCacheInvalidationResult,
  DecodeResult,
  DependentBatchResult,
  DependentTx,
  DiffFootprintsOptions,
  DryRunResult,
  EstimateFeeOptions,
  EstimateFeeRequest,
  FeeEstimate,
  FeeOperationType,
  FootprintDiffResult,
  FootprintInput,
  RequestOptions,
  ResponseEnvelope,
  RetrySimulationJobResult,
  RpcEndpointStatus,
  SimulateOptions,
  SimulateResult,
  SimulationJob,
  StellarFootprintClientConfig,
  SupportedNetworksResult,
  ValidateResult,
  XdrType,
} from "./types";

const DEFAULT_BASE_URL = "http://localhost:3000/api/v1";
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 250;
const JSON_CONTENT_TYPE_RE = /\bapplication\/(?:[\w.+-]+\+)?json\b/i;

function normalizeBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.replace(/\/+$/, "");
  try {
    const parsed = new URL(trimmed);
    if (parsed.pathname === "" || parsed.pathname === "/") {
      return `${trimmed}/api/v1`;
    }
  } catch {
    // Allow relative base URLs such as "/api/v1" in browser apps
  }
  return trimmed;
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

function isFootprintInput(value: unknown): value is FootprintInput {
  return (
    typeof value === "object" &&
    value !== null &&
    Array.isArray((value as FootprintInput).readOnly) &&
    Array.isArray((value as FootprintInput).readWrite)
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterSeconds(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return Math.max(0, Number(trimmed));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, Math.ceil((dateMs - Date.now()) / 1000));
  }
  return undefined;
}

function computeRetryDelayMs(
  baseDelayMs: number,
  attempt: number,
  retryAfterSeconds?: number,
): number {
  if (retryAfterSeconds !== undefined) {
    const baseMs = Math.max(0, retryAfterSeconds * 1000);
    const jitter = Math.floor(
      Math.random() * Math.min(250, Math.max(1, baseMs * 0.1)),
    );
    return baseMs + jitter;
  }
  const expDelay = baseDelayMs * Math.pow(2, attempt);
  return Math.floor(expDelay * (0.5 + Math.random() * 0.5));
}

function generateIdempotencyKey(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `sfe-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function unwrapEnvelope<T>(response: ResponseEnvelope<T> | T): T {
  if (
    typeof response === "object" &&
    response !== null &&
    "data" in response &&
    response.data !== undefined
  ) {
    return response.data;
  }
  return response as T;
}

export class StellarFootprintClient {
  private readonly baseURL: string;
  private readonly timeout: number;
  private readonly retries: number;
  private readonly retryDelayMs: number;
  private readonly apiKey?: string;
  private readonly adminKey?: string;
  private readonly bearerToken?: string;
  private readonly requestId?: string;
  private readonly locale?: string;
  private readonly defaultHeaders: Record<string, string>;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly etagCache?: Map<string, { etag: string; data: unknown }>;

  constructor(config: StellarFootprintClientConfig = {}) {
    this.baseURL = normalizeBaseUrl(config.baseURL ?? DEFAULT_BASE_URL);
    this.timeout = config.timeout ?? DEFAULT_TIMEOUT_MS;
    this.retries = Math.max(0, config.retries ?? DEFAULT_RETRIES);
    this.retryDelayMs = Math.max(
      0,
      config.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
    );
    this.apiKey = config.apiKey;
    this.adminKey = config.adminKey;
    this.bearerToken = config.bearerToken;
    this.requestId = config.requestId;
    this.locale = config.locale;
    this.defaultHeaders = config.headers ?? {};
    if (config.etagCache !== false) {
      this.etagCache = new Map();
    }

    const resolvedFetch = config.fetch ?? globalThis.fetch?.bind(globalThis);
    if (typeof resolvedFetch !== "function") {
      throw new StellarFootprintError(
        "No fetch implementation available. Provide config.fetch or run in Node.js >= 18 / a modern browser.",
      );
    }
    this.fetchImpl = resolvedFetch;
  }

  /**
   * Simulate a Soroban transaction XDR and extract its ledger footprint,
   * resource cost, auth entries, events, and TTL metadata.
   */
  public async simulate(
    xdr: string,
    options: SimulateOptions = {},
  ): Promise<SimulateResult> {
    if (!xdr || typeof xdr !== "string") {
      throw new StellarFootprintError(
        "Transaction XDR must be a non-empty string",
      );
    }

    const query =
      options.maxLedgerAge !== undefined
        ? `?maxLedgerAge=${encodeURIComponent(String(options.maxLedgerAge))}`
        : "";

    return this.request<SimulateResult>(`/simulate${query}`, {
      method: "POST",
      body: {
        xdr,
        ...(options.network !== undefined ? { network: options.network } : {}),
        ...(options.webhookUrl !== undefined
          ? { webhookUrl: options.webhookUrl }
          : {}),
        ...(options.ledgerSequence !== undefined
          ? { ledgerSequence: options.ledgerSequence }
          : {}),
        ...(options.dryRun !== undefined ? { dryRun: options.dryRun } : {}),
      },
      signal: options.signal,
      idempotencyKey: options.idempotencyKey,
      requestId: options.requestId,
      locale: options.locale,
    });
  }

  /**
   * Simulate multiple Soroban transactions in a single batch request.
   */
  public async simulateBatch(
    xdrs: Array<string | BatchTransactionInput>,
    options: BatchSimulateOptions = {},
  ): Promise<BatchSimulateResult> {
    if (!Array.isArray(xdrs) || xdrs.length === 0) {
      throw new StellarFootprintError(
        "xdrs must be a non-empty array of XDR strings or transaction objects",
      );
    }

    const transactions: BatchTransactionInput[] = xdrs.map((item) =>
      typeof item === "string" ? { xdr: item } : item,
    );

    return this.request<BatchSimulateResult>("/simulate/batch", {
      method: "POST",
      body: {
        transactions,
        ...(options.network !== undefined ? { network: options.network } : {}),
      },
      signal: options.signal,
      idempotencyKey: options.idempotencyKey,
      requestId: options.requestId,
      locale: options.locale,
    });
  }

  /**
   * Stream batch simulation progress and results via Server-Sent Events
   * (`GET /simulate/batch/stream`).
   */
  public async *simulateBatchStream(
    xdrs: string[],
    options: BatchStreamOptions = {},
  ): AsyncIterable<BatchStreamEvent> {
    if (!Array.isArray(xdrs)) {
      throw new StellarFootprintError("xdrs must be an array of XDR strings");
    }

    const params = new URLSearchParams({
      xdrs: JSON.stringify(xdrs),
    });
    if (options.network !== undefined) {
      params.set("network", options.network);
    }

    const url = `${this.baseURL}/simulate/batch/stream?${params.toString()}`;
    const headers: Record<string, string> = {
      Accept: "text/event-stream",
      ...this.defaultHeaders,
    };
    if (this.apiKey) {
      headers["x-api-key"] = this.apiKey;
    }

    const response = await this.fetchImpl(url, {
      method: "GET",
      headers,
      signal: options.signal,
    });

    if (!response.ok) {
      let message = `HTTP ${response.status} ${response.statusText}`;
      try {
        const errBody = (await response.json()) as { error?: string };
        if (errBody?.error) message = errBody.error;
      } catch {
        // ignore non-JSON error body
      }
      throw new StellarFootprintError(message, { status: response.status });
    }

    if (!response.body) {
      throw new StellarFootprintError(
        "Streaming response body is not available",
      );
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";

    const parseFrame = (rawFrame: string): BatchStreamEvent | null => {
      const lines = rawFrame.split(/\r?\n/);
      let eventType = "message";
      const dataLines: string[] = [];

      for (const line of lines) {
        if (!line || line.startsWith(":")) {
          continue;
        }
        if (line.startsWith("event:")) {
          eventType = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }

      if (dataLines.length === 0) {
        return null;
      }

      const rawData = dataLines.join("\n");
      const parsed = JSON.parse(rawData) as unknown;
      return {
        type: eventType,
        data: parsed,
      } as BatchStreamEvent;
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });

        let boundary: RegExpExecArray | null;
        const frameSep = /\r?\n\r?\n/g;
        let lastIndex = 0;
        while ((boundary = frameSep.exec(buffer)) !== null) {
          const frame = buffer.slice(lastIndex, boundary.index);
          lastIndex = boundary.index + boundary[0].length;
          const event = parseFrame(frame);
          if (event) {
            yield event;
          }
        }
        if (lastIndex > 0) {
          buffer = buffer.slice(lastIndex);
        }
      }

      buffer += decoder.decode();
      if (buffer.trim()) {
        const event = parseFrame(buffer);
        if (event) {
          yield event;
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  /**
   * Estimate transaction fees from an XDR or explicit resource/footprint options.
   * When estimating an `"invoke"` operation from an XDR without `cpuInsns` and
   * `memBytes`, the SDK simulates the XDR first to populate resource usage.
   */
  public async estimateFee(
    xdr: string,
    options?: EstimateFeeOptions,
  ): Promise<FeeEstimate>;
  public async estimateFee(
    request: EstimateFeeRequest & RequestOptions,
  ): Promise<FeeEstimate>;
  public async estimateFee(
    xdrOrRequest: string | (EstimateFeeRequest & RequestOptions),
    options: EstimateFeeOptions = {},
  ): Promise<FeeEstimate> {
    const raw: EstimateFeeRequest & RequestOptions =
      typeof xdrOrRequest === "string"
        ? { xdr: xdrOrRequest, ...options }
        : { ...xdrOrRequest };

    const operationType = payload.operationType as
      | FeeOperationType
      | undefined;
    const isMaintenance =
      operationType === "restore" || operationType === "extend";

    if (!isMaintenance && (!payload.cpuInsns || !payload.memBytes)) {
      if (typeof payload.xdr !== "string" || payload.xdr.length === 0) {
        throw new StellarFootprintError(
          "Invoke fee estimation requires cpuInsns and memBytes, or a transaction xdr to simulate",
        );
      }

      const sim = await this.simulate(payload.xdr, {
        network: payload.network as Network | undefined,
      });

      if (!sim.cost?.cpuInsns || !sim.cost?.memBytes) {
        throw new StellarFootprintError(
          sim.error ??
            "Unable to extract cpuInsns and memBytes from transaction XDR simulation",
          { code: sim.code, details: sim },
        );
      }

      payload.cpuInsns = sim.cost.cpuInsns;
      payload.memBytes = sim.cost.memBytes;
    }

    const { signal, idempotencyKey, requestId, locale, ...payload } = raw;

    return this.request<FeeEstimate>("/estimate-fee", {
      method: "POST",
      body: payload,
      signal,
      idempotencyKey,
      requestId,
      locale,
    });
  }

  /**
   * Compare two footprints (either raw FootprintInput objects or transaction XDRs
   * which are simulated first to extract their footprints).
   */
  public async diffFootprints(
    xdrA: string | FootprintInput,
    xdrB: string | FootprintInput,
    options: DiffFootprintsOptions & { format: "markdown" },
  ): Promise<string>;
  public async diffFootprints(
    xdrA: string | FootprintInput,
    xdrB: string | FootprintInput,
    options?: DiffFootprintsOptions & { format?: "json" },
  ): Promise<FootprintDiffResult>;
  public async diffFootprints(
    xdrA: string | FootprintInput,
    xdrB: string | FootprintInput,
    options: DiffFootprintsOptions,
  ): Promise<FootprintDiffResult | string>;
  public async diffFootprints(
    xdrA: string | FootprintInput,
    xdrB: string | FootprintInput,
    options: DiffFootprintsOptions = {},
  ): Promise<FootprintDiffResult | string> {
    const [before, after] = await Promise.all([
      this.resolveFootprintInput(xdrA, options),
      this.resolveFootprintInput(xdrB, options),
    ]);

    const query = options.format === "markdown" ? "?format=markdown" : "";
    const response = await this.request<
      ResponseEnvelope<FootprintDiffResult> | FootprintDiffResult | string
    >(`/footprint/diff${query}`, {
      method: "POST",
      body: { before, after },
      signal: options.signal,
      idempotencyKey: options.idempotencyKey,
      requestId: options.requestId,
      locale: options.locale,
    });

    return unwrapEnvelope(response);
  }

  /**
   * Decode a base64 XDR string into a structured JSON representation.
   */
  public async decode(
    xdr: string,
    type: XdrType = "transaction",
    options: RequestOptions = {},
  ): Promise<DecodeResult> {
    if (!xdr || typeof xdr !== "string") {
      throw new StellarFootprintError("XDR must be a non-empty string");
    }

    const params = new URLSearchParams({ xdr, type });
    return this.request<DecodeResult>(`/decode?${params.toString()}`, {
      method: "GET",
      signal: options.signal,
      requestId: options.requestId,
      locale: options.locale,
    });
  }

  /**
   * Fetch the status of an async webhook simulation job.
   */
  public async getSimulationJob(
    jobId: string,
    options: RequestOptions = {},
  ): Promise<SimulationJob> {
    if (!jobId || typeof jobId !== "string") {
      throw new StellarFootprintError("jobId must be a non-empty string");
    }

    const response = await this.request<
      ResponseEnvelope<SimulationJob> | SimulationJob
    >(`/simulate/jobs/${encodeURIComponent(jobId)}`, {
      method: "GET",
      signal: options.signal,
      requestId: options.requestId,
      locale: options.locale,
    });

    return unwrapEnvelope(response);
  }

  /**
   * Manually redeliver a dead-lettered webhook simulation job.
   */
  public async retrySimulationJob(
    jobId: string,
    options: RequestOptions = {},
  ): Promise<RetrySimulationJobResult> {
    if (!jobId || typeof jobId !== "string") {
      throw new StellarFootprintError("jobId must be a non-empty string");
    }

    const response = await this.request<
      ResponseEnvelope<RetrySimulationJobResult> | RetrySimulationJobResult
    >(`/simulate/jobs/${encodeURIComponent(jobId)}/retry`, {
      method: "POST",
      signal: options.signal,
      idempotencyKey: options.idempotencyKey,
      requestId: options.requestId,
      locale: options.locale,
    });

    return unwrapEnvelope(response);
  }

  /**
   * Flush all cache entries (admin endpoint).
   */
  public async invalidateCache(
    options: RequestOptions = {},
  ): Promise<CacheInvalidationResult> {
    return this.request<CacheInvalidationResult>("/cache", {
      method: "DELETE",
      signal: options.signal,
      requestId: options.requestId,
      locale: options.locale,
    });
  }

  /**
   * Invalidate cache entries for a specific contract ID (admin endpoint).
   */
  public async invalidateContractCache(
    contractId: string,
    options: RequestOptions = {},
  ): Promise<ContractCacheInvalidationResult> {
    if (!contractId || typeof contractId !== "string") {
      throw new StellarFootprintError("contractId must be a non-empty string");
    }

    return this.request<ContractCacheInvalidationResult>(
      `/cache/contract/${encodeURIComponent(contractId)}`,
      {
        method: "DELETE",
        signal: options.signal,
        requestId: options.requestId,
        locale: options.locale,
      },
    );
  }

  /**
   * Fetch live RPC pool statistics and circuit breaker states (admin endpoint).
   */
  public async getRpcStatus(
    options: RequestOptions = {},
  ): Promise<RpcEndpointStatus[]> {
    const response = await this.request<
      ResponseEnvelope<RpcEndpointStatus[]> | RpcEndpointStatus[]
    >("/rpc/status", {
      method: "GET",
      signal: options.signal,
      requestId: options.requestId,
      locale: options.locale,
    });

    return unwrapEnvelope(response);
  }

  /**
   * Validate transaction XDR without simulating via RPC.
   */
  public async validate(
    xdr: string,
    options: NetworkOption = {},
  ): Promise<ValidateResult> {
    if (!xdr || typeof xdr !== "string") {
      throw new StellarFootprintError(
        "Transaction XDR must be a non-empty string",
      );
    }

    const response = await this.request<
      ResponseEnvelope<ValidateResult> | ValidateResult
    >("/validate", {
      method: "POST",
      body: {
        xdr,
        ...(options.network !== undefined ? { network: options.network } : {}),
      },
    });
    return this.unwrapEnvelope(response);
  }

  /**
   * Build a restoration transaction if the transaction requires archived state restoration.
   */
  public async restore(
    xdr: string,
    options: NetworkOption = {},
  ): Promise<RestoreResult> {
    if (!xdr || typeof xdr !== "string") {
      throw new StellarFootprintError(
        "Transaction XDR must be a non-empty string",
      );
    }

    const response = await this.request<
      ResponseEnvelope<RestoreResult> | RestoreResult
    >("/restore", {
      method: "POST",
      body: {
        xdr,
        ...(options.network !== undefined ? { network: options.network } : {}),
      },
    });
    return this.unwrapEnvelope(response);
  }

  /**
   * Parse transaction XDR locally and return metadata without calling RPC.
   */
  public async simulateDryRun(
    xdr: string,
    options: NetworkOption = {},
  ): Promise<DryRunResult> {
    if (!xdr || typeof xdr !== "string") {
      throw new StellarFootprintError(
        "Transaction XDR must be a non-empty string",
      );
    }

    return this.request<DryRunResult>("/simulate/dry-run", {
      method: "POST",
      body: {
        xdr,
        ...(options.network !== undefined ? { network: options.network } : {}),
      },
    });
  }

  /**
   * Fetch TTL information for a Soroban contract instance.
   */
  public async getContractTtl(
    contractId: string,
    options: NetworkOption = {},
  ): Promise<ContractTtlResult> {
    if (!contractId || typeof contractId !== "string") {
      throw new StellarFootprintError("contractId must be a non-empty string");
    }

    const params = new URLSearchParams();
    if (options.network !== undefined) {
      params.set("network", options.network);
    }
    const query = params.toString();
    const path = `/contract/${encodeURIComponent(contractId)}/ttl${query ? `?${query}` : ""}`;
    const response = await this.request<
      ResponseEnvelope<ContractTtlResult> | ContractTtlResult
    >(path, { method: "GET" });
    return this.unwrapEnvelope(response);
  }

  /**
   * Decode multiple XDR strings in a single batch request.
   */
  public async decodeBatch(
    items: DecodeBatchItem[],
  ): Promise<DecodeBatchResult> {
    if (!Array.isArray(items) || items.length === 0) {
      throw new StellarFootprintError("items must be a non-empty array");
    }

    return this.request<DecodeBatchResult>("/decode/batch", {
      method: "POST",
      body: { items },
    });
  }

  /**
   * Get current network status (or all configured networks when network === "all").
   */
  public async getNetworkStatus(
    network?: Network | "all",
  ): Promise<NetworkStatusResult | AllNetworkStatusResult> {
    const params = new URLSearchParams();
    if (network !== undefined) {
      params.set("network", network);
    }
    const query = params.toString();
    const response = await this.request<
      | ResponseEnvelope<NetworkStatusResult | AllNetworkStatusResult>
      | NetworkStatusResult
      | AllNetworkStatusResult
    >(`/network/status${query ? `?${query}` : ""}`, { method: "GET" });
    return this.unwrapEnvelope(response);
  }

  /**
   * List networks with configured RPC URLs.
   */
  public async getSupportedNetworks(): Promise<SupportedNetworksResult> {
    return this.request<SupportedNetworksResult>(
      "/simulate/supported-networks",
      { method: "GET" },
    );
  }

  /**
   * Fetch recent simulation history for the caller's IP.
   */
  public async getSimulateHistory(
    options: SimulateHistoryOptions = {},
  ): Promise<SimulateHistoryResult> {
    const params = new URLSearchParams();
    if (options.limit !== undefined) params.set("limit", String(options.limit));
    if (options.offset !== undefined)
      params.set("offset", String(options.offset));
    if (options.status !== undefined) params.set("status", options.status);
    const query = params.toString();
    return this.request<SimulateHistoryResult>(
      `/simulate/history${query ? `?${query}` : ""}`,
      { method: "GET" },
    );
  }

  /**
   * Fetch detailed fee/cost breakdown for given CPU instructions and memory bytes.
   */
  public async getCostBreakdown(
    cpuInsns: string,
    memBytes: string,
    options: NetworkOption = {},
  ): Promise<FeeEstimate> {
    const params = new URLSearchParams({ cpuInsns, memBytes });
    if (options.network !== undefined) {
      params.set("network", options.network);
    }
    return this.request<FeeEstimate>(
      `/simulate/cost-breakdown?${params.toString()}`,
      { method: "GET" },
    );
  }

  /**
   * Check service health (deprecated, prefer healthLive).
   */
  public async health(): Promise<HealthStatus> {
    return this.request<HealthStatus>("/health", { method: "GET" });
  }

  /**
   * Kubernetes liveness probe.
   */
  public async healthLive(): Promise<HealthStatus> {
    return this.request<HealthStatus>("/health/live", { method: "GET" });
  }

  /**
   * Kubernetes readiness probe.
   */
  public async healthReady(): Promise<ReadinessStatus> {
    return this.request<ReadinessStatus>("/health/ready", { method: "GET" });
  }

  /**
   * Simulate a dependency graph (DAG) of transactions in topological tiers.
   */
  public async simulateBatchDag(
    transactions: DependentTx[],
    options: BatchSimulateOptions = {},
  ): Promise<DependentBatchResult> {
    if (!Array.isArray(transactions) || transactions.length === 0) {
      throw new StellarFootprintError(
        "transactions must be a non-empty array",
      );
    }

    const response = await this.request<
      ResponseEnvelope<DependentBatchResult> | DependentBatchResult
    >("/simulate/batch/dag", {
      method: "POST",
      body: {
        transactions,
        ...(options.network !== undefined ? { network: options.network } : {}),
      },
    });
    return this.unwrapEnvelope(response);
  }

  /**
   * Get live RPC pool stats and circuit breaker state.
   */
  public async getRpcStatus(): Promise<RpcStatusResult> {
    return this.request<RpcStatusResult>("/rpc/status", { method: "GET" });
  }

  /**
   * Inspect an async webhook simulation job by ID.
   */
  public async getSimulationJob(jobId: string): Promise<SimulationJobResult> {
    return this.request<SimulationJobResult>(
      `/simulate/jobs/${encodeURIComponent(jobId)}`,
      { method: "GET" },
    );
  }

  /**
   * Manually redeliver a dead-lettered webhook simulation job.
   */
  public async retrySimulationJob(jobId: string): Promise<SimulationJobResult> {
    return this.request<SimulationJobResult>(
      `/simulate/jobs/${encodeURIComponent(jobId)}/retry`,
      { method: "POST" },
    );
  }

  /**
   * Flush all cache entries.
   */
  public async invalidateCache(): Promise<CacheInvalidationResult> {
    return this.request<CacheInvalidationResult>("/cache", {
      method: "DELETE",
    });
  }

  /**
   * Invalidate cache entries for a specific contract ID.
   */
  public async invalidateContractCache(
    contractId: string,
  ): Promise<CacheInvalidationResult> {
    return this.request<CacheInvalidationResult>(
      `/cache/contract/${encodeURIComponent(contractId)}`,
      { method: "DELETE" },
    );
  }

  /**
   * Send a JSON-RPC 2.0 request to the RPC gateway.
   */
  public async rpcGateway(payload: JsonRpcRequest): Promise<JsonRpcResponse> {
    return this.request<JsonRpcResponse>("/rpc", {
      method: "POST",
      body: payload,
    });
  }

  /**
   * Fetch the raw OpenAPI specification as JSON.
   */
  public async getOpenApiSpec(): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/openapi.json", {
      method: "GET",
    });
  }

  private unwrapEnvelope<T>(response: ResponseEnvelope<T> | T): T {
    if (
      typeof response === "object" &&
      response !== null &&
      "data" in response &&
      (response as ResponseEnvelope<T>).data !== undefined
    ) {
      return (response as ResponseEnvelope<T>).data as T;
    }
    return response as T;
  }

  private async resolveFootprintInput(
    input: string | FootprintInput,
    options: DiffFootprintsOptions,
  ): Promise<FootprintInput> {
    if (isFootprintInput(input)) {
      return input;
    }

    const sim = await this.simulate(input, {
      network: options.network,
      signal: options.signal,
      requestId: options.requestId,
      locale: options.locale,
    });
    if (sim.rawFootprint) {
      return sim.rawFootprint;
    }

    if (sim.footprint) {
      return {
        readOnly: sim.footprint.readOnly.map((entry) =>
          typeof entry === "string" ? entry : entry.xdr,
        ),
        readWrite: sim.footprint.readWrite.map((entry) =>
          typeof entry === "string" ? entry : entry.xdr,
        ),
      };
    }

    throw new StellarFootprintError(
      sim.error ?? "Unable to extract footprint from transaction XDR",
      { code: sim.code, details: sim },
    );
  }

  private async request<T>(
    path: string,
    init: {
      method: "GET" | "POST" | "DELETE";
      body?: unknown;
      signal?: AbortSignal;
      idempotencyKey?: string;
      requestId?: string;
      locale?: string;
    },
  ): Promise<T> {
    if (init.signal?.aborted) {
      throw new StellarFootprintError("Request aborted", {
        code: "ABORTED",
        cause: init.signal.reason,
      });
    }

    const url = `${this.baseURL}${path}`;
    const headers: Record<string, string> = {
      Accept: "application/json",
      ...this.defaultHeaders,
    };

    if (this.apiKey) {
      headers["X-API-Key"] = this.apiKey;
    }
    if (this.adminKey) {
      headers["X-Admin-Key"] = this.adminKey;
    }
    const bearer = this.bearerToken ?? this.adminKey;
    if (bearer && !headers["Authorization"] && !headers["authorization"]) {
      headers["Authorization"] = `Bearer ${bearer}`;
    }
    const requestId = init.requestId ?? this.requestId;
    if (requestId) {
      headers["X-Request-Id"] = requestId;
    }
    const locale = init.locale ?? this.locale;
    if (locale) {
      headers["Accept-Language"] = locale;
    }
    if (init.idempotencyKey) {
      headers["Idempotency-Key"] = init.idempotencyKey;
    } else if (init.method === "POST") {
      headers["Idempotency-Key"] = generateIdempotencyKey();
    }

    let bodyString: string | undefined;
    if (init.body !== undefined) {
      headers["Content-Type"] = "application/json";
      bodyString = JSON.stringify(init.body);
    }

    const cacheKey = `${init.method}:${url}:${bodyString ?? ""}`;
    const cached = this.etagCache?.get(cacheKey);
    if (cached && !headers["If-None-Match"] && !headers["if-none-match"]) {
      headers["If-None-Match"] = cached.etag;
    }

    let lastError: unknown;

    for (let attempt = 0; attempt <= this.retries; attempt++) {
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, this.timeout);

      const onAbort = () => controller.abort(init.signal?.reason);
      init.signal?.addEventListener("abort", onAbort, { once: true });

      try {
        let payload: unknown;
        let response: Response;

        try {
          response = await this.fetchImpl(url, {
            method: init.method,
            headers,
            body: bodyString,
            signal: controller.signal,
          });

        if (response.status === 304) {
          if (cached !== undefined) {
            return cached.data as T;
          }
          throw new StellarFootprintError(
            "Received 304 Not Modified with no cached response",
            { status: 304 },
          );
        }

        const contentType = response.headers.get("content-type") ?? "";
        const payload = contentType.includes("application/json")
          ? ((await response.json()) as Record<string, unknown>)
          : await response.text();

        if (!response.ok) {
          const objPayload =
            typeof payload === "object" && payload !== null
              ? (payload as Record<string, unknown>)
              : undefined;

          const message =
            objPayload && typeof objPayload.error === "string"
              ? objPayload.error
              : objPayload && typeof objPayload.detail === "string"
                ? objPayload.detail
                : objPayload && typeof objPayload.title === "string"
                  ? objPayload.title
                  : objPayload && typeof objPayload.message === "string"
                    ? objPayload.message
                    : `Request failed with status ${response.status}`;

          const code =
            objPayload && typeof objPayload.code === "string"
              ? objPayload.code
              : undefined;

          const respRequestId =
            objPayload && typeof objPayload.requestId === "string"
              ? objPayload.requestId
              : (response.headers.get("x-request-id") ?? undefined);

          const retryAfter =
            parseRetryAfterSeconds(response.headers.get("retry-after")) ??
            (objPayload && typeof objPayload.retryAfter === "number"
              ? objPayload.retryAfter
              : undefined);

          const err = new StellarFootprintError(message, {
            status: response.status,
            code,
            details: payload,
            requestId: respRequestId,
            retryAfter,
          });

          if (attempt < this.retries && isRetryableStatus(response.status)) {
            lastError = err;
            await sleep(
              computeRetryDelayMs(this.retryDelayMs, attempt, retryAfter),
            );
            continue;
          }

          throw err;
        }

        if (this.etagCache) {
          const etag = response.headers.get("etag");
          if (etag) {
            this.etagCache.set(cacheKey, { etag, data: payload });
          }
        }

        return payload as T;
      } catch (err) {
        if (err instanceof StellarFootprintError) {
          throw err;
        }

        if (init.signal?.aborted) {
          throw new StellarFootprintError("Request aborted", {
            code: "ABORTED",
            cause: err,
          });
        }

        const isAbort =
          timedOut ||
          (err instanceof Error &&
            (err.name === "AbortError" || err.name === "TimeoutError"));

        const wrapped = new StellarFootprintError(
          isAbort
            ? `Request timed out after ${this.timeout}ms`
            : err instanceof Error
              ? err.message
              : "Network request failed",
          {
            code: isAbort ? "REQUEST_TIMEOUT" : "NETWORK_ERROR",
            cause: err,
          },
        );

        if (attempt < this.retries) {
          lastError = wrapped;
          await sleep(computeRetryDelayMs(this.retryDelayMs, attempt));
          continue;
        }

        throw wrapped;
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new StellarFootprintError("Request failed after retries");
  }
}
