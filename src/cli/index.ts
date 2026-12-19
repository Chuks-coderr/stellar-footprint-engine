#!/usr/bin/env node
/**
 * sfe — Stellar Footprint Engine CLI
 *
 * Commands
 * --------
 *   sfe simulate <xdr> [--network <net>] [--dry-run] [--json]
 *   sfe diff <xdr1> <xdr2> [--network <net>] [--json]
 *   sfe decode <xdr> [--type <type>] [--json]
 *   sfe cost <xdr> [--network <net>] [--json]
 *   sfe validate <xdr> [--network <net>] [--json]
 *   sfe restore <xdr> [--network <net>] [--json]
 *   sfe batch <file> [--dag] [--stream] [--network <net>] [--json]
 *   sfe ttl <contractId> [--network <net>] [--json]
 *   sfe status [--network <net|all>] [--json]
 *   sfe health [--json]
 *   sfe cache flush [--contract <id>] [--admin-key <key>] [--json]
 *
 * Configuration
 * -------------
 *   SFE_BASE_URL   Base URL of the running service (default: http://localhost:3000)
 *   SFE_API_KEY    API key forwarded as the `x-api-key` header (optional)
 *   SFE_ADMIN_KEY  Admin key forwarded as the `x-admin-key` header (optional)
 *   SFE_NETWORK    Default network when --network is omitted (default: testnet)
 */

import * as fs from "fs";
import * as http from "http";
import * as https from "https";
import * as path from "path";

import { Command } from "commander";

// ─────────────────────────────────────────────────────────────────────────────
// Colour helpers (no external dep — ANSI escapes directly)
// ─────────────────────────────────────────────────────────────────────────────

const isTTY = process.stdout.isTTY && process.env.NO_COLOR === undefined;

const c = {
  reset: (s: string) => (isTTY ? `\x1b[0m${s}\x1b[0m` : s),
  bold: (s: string) => (isTTY ? `\x1b[1m${s}\x1b[0m` : s),
  dim: (s: string) => (isTTY ? `\x1b[2m${s}\x1b[0m` : s),
  green: (s: string) => (isTTY ? `\x1b[32m${s}\x1b[0m` : s),
  red: (s: string) => (isTTY ? `\x1b[31m${s}\x1b[0m` : s),
  yellow: (s: string) => (isTTY ? `\x1b[33m${s}\x1b[0m` : s),
  cyan: (s: string) => (isTTY ? `\x1b[36m${s}\x1b[0m` : s),
  magenta: (s: string) => (isTTY ? `\x1b[35m${s}\x1b[0m` : s),
};

// ─────────────────────────────────────────────────────────────────────────────
// HTTP client (Node built-in — no additional dep required)
// ─────────────────────────────────────────────────────────────────────────────

export class CliApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly body?: unknown,
  ) {
    super(message);
    this.name = "CliApiError";
  }
}

export interface RequestOptions {
  method: "GET" | "POST" | "DELETE";
  path: string;
  body?: unknown;
  baseUrl?: string;
  apiKey?: string;
  headers?: Record<string, string>;
}

function resolveTransport(opts: {
  baseUrl?: string;
  apiKey?: string;
  path: string;
}) {
  const baseUrl =
    opts.baseUrl ?? process.env["SFE_BASE_URL"] ?? "http://localhost:3000";
  const apiKey = opts.apiKey ?? process.env["SFE_API_KEY"];
  const timeoutMs =
    opts.timeoutMs ??
    (Number(process.env["SFE_TIMEOUT_MS"]) || DEFAULT_TIMEOUT_MS);

  const targetUrl = new URL(opts.path, baseUrl);
  const isHttps = targetUrl.protocol === "https:";
  const transport = isHttps ? https : http;
  const port = parsed.port ? parseInt(parsed.port, 10) : isHttps ? 443 : 3000;
  const basePath = (parsed.path ?? "").replace(/\/$/, "");

  return {
    transport,
    hostname: parsed.hostname ?? "localhost",
    port,
    fullPath: `${basePath}${opts.path}`,
    apiKey,
  };
}

export function request<T>(opts: RequestOptions): Promise<T> {
  const { transport, hostname, port, fullPath, apiKey } = resolveTransport(opts);

  const bodyStr =
    opts.body !== undefined ? JSON.stringify(opts.body) : undefined;

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
    ...opts.headers,
  };
  if (bodyStr)
    headers["Content-Length"] = Buffer.byteLength(bodyStr).toString();
  if (apiKey) headers["x-api-key"] = apiKey;

  return new Promise((resolve, reject) => {
    const req = transport.request(
      {
        hostname,
        port,
        path: fullPath,
        method: opts.method,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const statusCode = res.statusCode ?? 0;
          const raw = Buffer.concat(chunks).toString("utf8");
          const status = res.statusCode ?? 0;
          let parsedBody: unknown;
          try {
            parsedBody = raw ? JSON.parse(raw) : {};
          } catch {
            reject(
              new CliApiError(
                `Non-JSON response (${status}): ${raw.slice(0, 200)}`,
                status,
                raw,
              ),
            );
            return;
          }

          if (status >= 400) {
            const record =
              typeof parsedBody === "object" && parsedBody !== null
                ? (parsedBody as Record<string, unknown>)
                : {};
            const msg =
              typeof record.error === "string"
                ? record.error
                : typeof record.message === "string"
                  ? record.message
                  : `HTTP ${status}`;
            reject(new CliApiError(msg, status, parsedBody));
            return;
          }

          resolve(parsedBody as T);
        });
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
    });
    req.on("error", reject);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

function streamSse(
  opts: { path: string; baseUrl?: string; apiKey?: string },
  onEvent: (event: string, data: unknown) => void,
): Promise<void> {
  const { transport, hostname, port, fullPath, apiKey } = resolveTransport(opts);
  const headers: Record<string, string> = {
    Accept: "text/event-stream",
  };
  if (apiKey) headers["x-api-key"] = apiKey;

  return new Promise((resolve, reject) => {
    const req = transport.request(
      {
        hostname,
        port,
        path: fullPath,
        method: "GET",
        headers,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 400) {
          const errChunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => errChunks.push(chunk));
          res.on("end", () => {
            const raw = Buffer.concat(errChunks).toString("utf8");
            let parsedBody: unknown = raw;
            let msg = `HTTP ${status}`;
            try {
              parsedBody = JSON.parse(raw);
              if (
                typeof parsedBody === "object" &&
                parsedBody !== null &&
                typeof (parsedBody as Record<string, unknown>).error === "string"
              ) {
                msg = (parsedBody as Record<string, unknown>).error as string;
              }
            } catch {
              // keep raw
            }
            reject(new CliApiError(msg, status, parsedBody));
          });
          return;
        }

        let buffer = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          buffer += chunk;
          const blocks = buffer.split(/\r?\n\r?\n/);
          buffer = blocks.pop() ?? "";
          for (const block of blocks) {
            if (!block.trim() || block.startsWith(":")) continue;
            let eventName = "message";
            const dataLines: string[] = [];
            for (const line of block.split(/\r?\n/)) {
              if (line.startsWith("event:")) {
                eventName = line.slice(6).trim();
              } else if (line.startsWith("data:")) {
                dataLines.push(line.slice(5).trim());
              }
            }
            if (dataLines.length > 0) {
              const rawData = dataLines.join("\n");
              try {
                onEvent(eventName, JSON.parse(rawData));
              } catch {
                onEvent(eventName, rawData);
              }
            }
          }
        });
        res.on("end", () => resolve());
      },
    );
    req.on("error", reject);
    req.end();
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Table renderer
// ─────────────────────────────────────────────────────────────────────────────

function table(rows: [string, string][], title?: string): void {
  if (title) console.log(`\n${c.bold(title)}`);
  if (rows.length === 0) return;

  const keyWidth = Math.max(...rows.map(([k]) => k.length));
  for (const [key, value] of rows) {
    const padded = key.padEnd(keyWidth);
    console.log(`  ${c.dim(padded)}  ${value}`);
  }
}

function footprintSection(
  label: string,
  entries: (FootprintEntry | string)[],
): void {
  if (!entries.length) return;
  console.log(`\n${c.bold(label)} ${c.dim(`(${entries.length} entries)`)}`);
  for (const rawEntry of entries) {
    const e: FootprintEntry =
      typeof rawEntry === "string" ? { xdr: rawEntry } : rawEntry;
    const type = e.type ?? "Unknown";
    const coloured =
      type === "ContractData" || type === "contractData"
        ? c.cyan(type)
        : type === "ContractCode" || type === "contractCode"
          ? c.magenta(type)
          : type === "Account" || type === "account"
            ? c.yellow(type)
            : c.dim(type);

    const id = e.contractId ? c.dim(` · ${e.contractId.slice(0, 12)}…`) : "";
    console.log(`  ${coloured}${id}`);
    console.log(`    ${c.dim(e.xdr.slice(0, 60))}…`);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Shared service types (minimal shapes; enough to render output)
// ─────────────────────────────────────────────────────────────────────────────

interface CommonOpts {
  network: string;
  json: boolean;
  baseUrl?: string;
  apiKey?: string;
}

interface FootprintEntry {
  xdr: string;
  type?: string;
  contractId?: string;
}

interface RawFootprint {
  readOnly: string[];
  readWrite: string[];
}

interface SimulateResponse {
  success: boolean;
  footprint?: {
    readOnly: FootprintEntry[];
    readWrite: FootprintEntry[];
  };
  rawFootprint?: RawFootprint;
  footprintStats?: {
    readOnlyCount: number;
    readWriteCount: number;
    totalEntries: number;
    estimatedSizeBytes: number;
  };
  cost?: { cpuInsns: string; memBytes: string };
  resourceFee?: string;
  contracts?: string[];
  warnings?: string[];
  error?: string;
}

interface DiffResponse {
  success: boolean;
  data?: {
    added: RawFootprint;
    removed: RawFootprint;
    unchanged: RawFootprint;
  };
  error?: string;
}

interface DecodeResponse {
  success: boolean;
  type?: string;
  decoded?: unknown;
  error?: string;
}

interface CostResponse {
  baseFee: string;
  resourceFee: string;
  inclusionFee: string;
  totalStroops: string;
  totalXlm: string;
  breakdown?: {
    cpuFee: string;
    memoryFee: string;
    readFee: string;
    overheadFee: string;
  };
}

function extractRawFootprint(sim: SimulateResponse): RawFootprint {
  if (sim.rawFootprint) {
    return {
      readOnly: sim.rawFootprint.readOnly ?? [],
      readWrite: sim.rawFootprint.readWrite ?? [],
    };
  }
  return {
    readOnly: (sim.footprint?.readOnly ?? []).map((e) => e.xdr),
    readWrite: (sim.footprint?.readWrite ?? []).map((e) => e.xdr),
  };
}

interface GenericEnvelope<T = Record<string, unknown>> {
  success?: boolean;
  data?: T;
  error?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

function handleRequestError(err: unknown, json: boolean): never {
  if (err instanceof CliApiError) {
    if (json) {
      console.log(
        JSON.stringify(
          err.body ?? { success: false, error: err.message, status: err.status },
          null,
          2,
        ),
      );
      process.exit(1);
    }
    die(`API error (${err.status}): ${err.message}`);
  }
  const msg = (err as Error).message ?? String(err);
  if (json) {
    console.log(JSON.stringify({ success: false, error: msg }, null, 2));
    process.exit(1);
  }
  die(`Request failed: ${msg}`);
}

export function parseBatchFile(filePath: string): Array<string | Record<string, unknown>> {
  const raw = fs.readFileSync(filePath, "utf8").trim();
  if (!raw) {
    throw new Error(`Batch file is empty: ${filePath}`);
  }

  if (raw.startsWith("[") || raw.startsWith("{")) {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        throw new Error(`Batch file contains no transactions: ${filePath}`);
      }
      return parsed as Array<string | Record<string, unknown>>;
    }
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      Array.isArray((parsed as { transactions?: unknown }).transactions)
    ) {
      const txs = (parsed as { transactions: Array<string | Record<string, unknown>> })
        .transactions;
      if (txs.length === 0) {
        throw new Error(`Batch file contains no transactions: ${filePath}`);
      }
      return txs;
    }
    throw new Error(
      "Batch JSON file must be an array or an object with a 'transactions' array",
    );
  }

  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));

  if (lines.length === 0) {
    throw new Error(`Batch file contains no transactions: ${filePath}`);
  }
  return lines;
}

// ─────────────────────────────────────────────────────────────────────────────
// Command handlers
// ─────────────────────────────────────────────────────────────────────────────

export async function handleSimulate(
  xdr: string,
  opts: CommonOpts & { dryRun?: boolean },
): Promise<void> {
  const spinner = isTTY
    ? startSpinner(
        opts.dryRun ? "Running dry-run analysis…" : "Simulating transaction…",
      )
    : null;

  if (opts.dryRun) {
    let result: Record<string, unknown>;
    try {
      result = await request<Record<string, unknown>>({
        method: "POST",
        path: "/api/v1/simulate/dry-run",
        body: { xdr, network: opts.network },
        baseUrl: opts.baseUrl,
        apiKey: opts.apiKey,
      });
    } catch (err) {
      if (spinner) stopSpinner(spinner);
      handleRequestError(err, opts.json);
    }

    if (spinner) stopSpinner(spinner);

    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
      if (result.success === false) process.exit(1);
      return;
    }

    if (result.success === false) {
      die(`Dry-run error: ${String(result.error ?? "unknown error")}`);
    }

    const data =
      (result.data as Record<string, unknown> | undefined) ?? result;
    console.log(
      `\n${c.bold("Simulate (dry-run)")} · network=${c.cyan(opts.network)} · ${c.green("✓ parsed")}`,
    );
    const rows: [string, string][] = Object.entries(data)
      .filter(([, v]) => v !== undefined && typeof v !== "object")
      .map(([k, v]) => [k, String(v)]);
    if (rows.length > 0) table(rows, "Metadata");
    console.log();
    return;
  }

  let result: SimulateResponse;
  try {
    result = await request<SimulateResponse>({
      method: "POST",
      path: "/api/v1/simulate",
      body: { xdr, network: opts.network },
      baseUrl: opts.baseUrl,
      apiKey: opts.apiKey,
    });
  } catch (err) {
    if (spinner) stopSpinner(spinner);
    handleRequestError(err, opts.json);
  }

  if (spinner) stopSpinner(spinner);

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
    if (!result.success) process.exit(1);
    return;
  }

  if (!result.success) {
    die(`Simulation error: ${result.error ?? "unknown error"}`);
  }

  console.log(
    `\n${c.bold("Simulate")} · network=${c.cyan(opts.network)} · ${
      result.success ? c.green("✓ success") : c.red("✗ failed")
    }`,
  );

  if (data.footprintStats) {
    const s = data.footprintStats;
    table(
      [
        ["Read-only entries", String(s.readOnlyCount)],
        ["Read-write entries", String(s.readWriteCount)],
        ["Total entries", String(s.totalEntries)],
        ["Footprint size", `${s.estimatedSizeBytes} bytes`],
      ],
      "Footprint",
    );
  }

  if (data.cost) {
    table(
      [
        ["CPU instructions", Number(result.cost.cpuInsns).toLocaleString()],
        ["Memory bytes", Number(result.cost.memBytes).toLocaleString()],
        ...(result.resourceFee
          ? ([["Resource fee", `${result.resourceFee} stroops`]] as [
              string,
              string,
            ][])
          : []),
      ],
      "Resource Cost",
    );
  }

  if (data.contracts?.length) {
    table(
      result.contracts.map((id) => ["Contract", c.cyan(id)]),
      "Contracts Touched",
    );
  }

  if (data.footprint) {
    footprintSection("Read-only", data.footprint.readOnly);
    footprintSection("Read-write", data.footprint.readWrite);
  }

  if (data.warnings?.length) {
    console.log(`\n${c.yellow("Warnings")}`);
    for (const w of result.warnings) {
      console.log(`  ${c.yellow("⚠")} ${w}`);
    }
  }

  console.log();
}

export async function handleDiff(
  xdr1: string,
  xdr2: string,
  opts: CommonOpts,
): Promise<void> {
  const spinner = isTTY ? startSpinner("Diffing footprints…") : null;

  let result: DiffResponse;
  try {
    const [sim1, sim2] = await Promise.all([
      request<SimulateResponse>({
        method: "POST",
        path: "/api/v1/simulate",
        body: { xdr: xdr1, network: opts.network },
        baseUrl: opts.baseUrl,
        apiKey: opts.apiKey,
      }),
      request<SimulateResponse>({
        method: "POST",
        path: "/api/v1/simulate",
        body: { xdr: xdr2, network: opts.network },
        baseUrl: opts.baseUrl,
        apiKey: opts.apiKey,
      }),
    ]);

    if (!sim1.success) {
      if (spinner) stopSpinner(spinner);
      die(`Simulation error for xdr1: ${sim1.error ?? "unknown error"}`);
    }
    if (!sim2.success) {
      if (spinner) stopSpinner(spinner);
      die(`Simulation error for xdr2: ${sim2.error ?? "unknown error"}`);
    }

    const before = extractRawFootprint(sim1);
    const after = extractRawFootprint(sim2);

    result = await request<DiffResponse>({
      method: "POST",
      path: "/api/v1/footprint/diff",
      body: { before, after },
      baseUrl: opts.baseUrl,
      apiKey: opts.apiKey,
    });
  } catch (err) {
    if (spinner) stopSpinner(spinner);
    handleRequestError(err, opts.json);
  }

  if (spinner) stopSpinner(spinner);

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
    if (!result.success) process.exit(1);
    return;
  }

  if (!result.success || !result.data) {
    die(`Diff error: ${result.error ?? "unknown error"}`);
  }

  const d = result.data;

  console.log(
    `\n${c.bold("Footprint Diff")} · network=${c.cyan(opts.network)}`,
  );

  const addedCount =
    (d.added.readOnly?.length ?? 0) + (d.added.readWrite?.length ?? 0);
  const removedCount =
    (d.removed.readOnly?.length ?? 0) + (d.removed.readWrite?.length ?? 0);
  const unchangedCount =
    (d.unchanged.readOnly?.length ?? 0) + (d.unchanged.readWrite?.length ?? 0);

  table([
    ["Added entries", addedCount > 0 ? c.green(`+${addedCount}`) : "0"],
    ["Removed entries", removedCount > 0 ? c.red(`-${removedCount}`) : "0"],
    ["Unchanged entries", String(unchangedCount)],
  ]);

  if (addedCount) {
    footprintSection(c.green("+ Added (read-only)"), d.added.readOnly ?? []);
    footprintSection(c.green("+ Added (read-write)"), d.added.readWrite ?? []);
  }
  if (removedCount) {
    footprintSection(c.red("- Removed (read-only)"), d.removed.readOnly ?? []);
    footprintSection(
      c.red("- Removed (read-write)"),
      d.removed.readWrite ?? [],
    );
  }

  console.log();
}

export async function handleDecode(
  xdr: string,
  opts: { type: string; json: boolean; baseUrl?: string; apiKey?: string },
): Promise<void> {
  const spinner = isTTY ? startSpinner("Decoding XDR…") : null;

  let result: DecodeResponse;
  try {
    const qs = `?xdr=${encodeURIComponent(xdr)}&type=${encodeURIComponent(opts.type)}`;
    result = await request<DecodeResponse>({
      method: "GET",
      path: `/api/v1/decode${qs}`,
      baseUrl: opts.baseUrl,
      apiKey: opts.apiKey,
    });
  } catch (err) {
    if (spinner) stopSpinner(spinner);
    handleRequestError(err, opts.json);
  }

  if (spinner) stopSpinner(spinner);

  if (!result.success || result.decoded === undefined) {
    die(`Decode error: ${result.error ?? "unknown error"}`);
  }

  console.log(JSON.stringify(result.data, null, 2));
}

async function handleCost(xdr: string, opts: CommonOpts): Promise<void> {
  const spinner = isTTY ? startSpinner("Simulating to retrieve cost…") : null;

  let simResult: SimulateResponse;
  try {
    simResult = await request<SimulateResponse>({
      method: "POST",
      path: "/api/v1/simulate",
      body: { xdr, network: opts.network },
      baseUrl: opts.baseUrl,
      apiKey: opts.apiKey,
    });
  } catch (err) {
    if (spinner) stopSpinner(spinner);
    handleRequestError(err, opts.json);
  }

  if (!simResult.success || !simResult.cost) {
    if (spinner) stopSpinner(spinner);
    die(`Simulation error: ${simResult.error ?? "No cost data returned"}`);
  }

  const { cpuInsns, memBytes } = simResult.cost;

  let costResult: CostResponse;
  try {
    const qs = `?cpuInsns=${encodeURIComponent(cpuInsns)}&memBytes=${encodeURIComponent(memBytes)}&network=${encodeURIComponent(opts.network)}`;
    costResult = await request<CostResponse>({
      method: "GET",
      path: `/api/v1/simulate/cost-breakdown${qs}`,
      baseUrl: opts.baseUrl,
      apiKey: opts.apiKey,
    });
  } catch (err) {
    if (spinner) stopSpinner(spinner);
    handleRequestError(err, opts.json);
  }

  if (spinner) stopSpinner(spinner);

  if (opts.json) {
    console.log(
      JSON.stringify({ simulate: simResult, cost: costResult }, null, 2),
    );
    return;
  }

  console.log(`\n${c.bold("Fee Summary")} · network=${c.cyan(opts.network)}`);

  table([
    ["CPU instructions", Number(cpuInsns).toLocaleString()],
    ["Memory bytes", Number(memBytes).toLocaleString()],
  ]);

  table(
    [
      ["Base fee", `${costResult.baseFee} stroops`],
      ["Inclusion fee", `${costResult.inclusionFee} stroops`],
      ["Resource fee", `${costResult.resourceFee} stroops`],
      ["Total fee", c.bold(`${costResult.totalStroops} stroops`)],
      ["Total fee (XLM)", c.green(costResult.totalXlm)],
    ],
    "Fee Breakdown",
  );

  if (costResult.breakdown) {
    table(
      [
        ["CPU fee", `${costResult.breakdown.cpuFee} stroops`],
        ["Memory fee", `${costResult.breakdown.memoryFee} stroops`],
        ["Read fee", `${costResult.breakdown.readFee} stroops`],
        ["Overhead fee", `${costResult.breakdown.overheadFee} stroops`],
      ],
      "Detailed Breakdown",
    );
  }

  console.log();
}

async function handleValidate(xdr: string, opts: CommonOpts): Promise<void> {
  const spinner = isTTY ? startSpinner("Validating XDR…") : null;
  let result: GenericEnvelope<{
    valid?: boolean;
    network?: string;
    errors?: string[];
    warnings?: string[];
  }>;

  try {
    result = await request({
      method: "POST",
      path: "/api/v1/validate",
      body: { xdr, network: opts.network },
      baseUrl: opts.baseUrl,
      apiKey: opts.apiKey,
    });
  } catch (err) {
    if (spinner) stopSpinner(spinner);
    handleRequestError(err, opts.json);
  }

  if (spinner) stopSpinner(spinner);

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
    if (result.success === false || result.data?.valid === false) {
      process.exit(1);
    }
    return;
  }

  if (!result.success || !result.data) {
    die(`Validation error: ${result.error ?? "unknown error"}`);
  }

  const valid = result.data.valid !== false;
  console.log(
    `\n${c.bold("Validate")} · network=${c.cyan(opts.network)} · ${
      valid ? c.green("✓ valid") : c.red("✗ invalid")
    }`,
  );

  if (result.data.errors?.length) {
    for (const e of result.data.errors) {
      console.log(`  ${c.red("✗")} ${e}`);
    }
  }
  if (result.data.warnings?.length) {
    for (const w of result.data.warnings) {
      console.log(`  ${c.yellow("⚠")} ${w}`);
    }
  }
  console.log();

  if (!valid) {
    process.exit(1);
  }
}

async function handleRestore(xdr: string, opts: CommonOpts): Promise<void> {
  const spinner = isTTY
    ? startSpinner("Checking restoration requirements…")
    : null;
  let result: GenericEnvelope<Record<string, unknown>>;

  try {
    result = await request({
      method: "POST",
      path: "/api/v1/restore",
      body: { xdr, network: opts.network },
      baseUrl: opts.baseUrl,
      apiKey: opts.apiKey,
    });
  } catch (err) {
    if (spinner) stopSpinner(spinner);
    handleRequestError(err, opts.json);
  }

  if (spinner) stopSpinner(spinner);

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
    if (result.success === false) process.exit(1);
    return;
  }

  if (!result.success || !result.data) {
    die(`Restore error: ${result.error ?? "unknown error"}`);
  }

  const d = result.data;
  console.log(`\n${c.bold("Restore")} · network=${c.cyan(opts.network)}`);
  const rows: [string, string][] = Object.entries(d)
    .filter(([, v]) => v !== undefined && typeof v !== "object")
    .map(([k, v]) => [k, String(v)]);
  if (rows.length > 0) table(rows);
  console.log();
}

async function handleBatch(
  file: string,
  opts: CommonOpts & { dag?: boolean; stream?: boolean },
): Promise<void> {
  if (opts.dag && opts.stream) {
    die("Cannot combine --dag and --stream");
  }

  let items: Array<string | Record<string, unknown>>;
  try {
    items = parseBatchFile(file);
  } catch (err) {
    handleRequestError(err, opts.json);
  }

  if (opts.stream) {
    const xdrs = items.map((item) =>
      typeof item === "string" ? item : String(item.xdr ?? ""),
    );
    const qs = `?xdrs=${encodeURIComponent(JSON.stringify(xdrs))}&network=${encodeURIComponent(opts.network)}`;

    try {
      await streamSse(
        {
          path: `/api/v1/simulate/batch/stream${qs}`,
          baseUrl: opts.baseUrl,
          apiKey: opts.apiKey,
        },
        (event, data) => {
          if (opts.json) {
            console.log(JSON.stringify({ event, data }));
            return;
          }
          const rec =
            typeof data === "object" && data !== null
              ? (data as Record<string, unknown>)
              : {};
          if (event === "progress") {
            console.log(
              `  ${c.dim(`[${Number(rec.index ?? 0) + 1}/${rec.total ?? xdrs.length}]`)} ${String(rec.status ?? "simulating")}…`,
            );
          } else if (event === "result") {
            const ok = rec.success === true;
            console.log(
              `  ${ok ? c.green("✓") : c.red("✗")} #${Number(rec.index ?? 0) + 1}${
                ok ? "" : ` — ${String(rec.error ?? "failed")}`
              }`,
            );
          } else if (event === "complete") {
            console.log(
              `\n${c.bold("Batch stream complete")} (${String(rec.total ?? xdrs.length)} total)\n`,
            );
          }
        },
      );
    } catch (err) {
      handleRequestError(err, opts.json);
    }
    return;
  }

  const transactions = items.map((item) =>
    typeof item === "string" ? { xdr: item } : item,
  );
  const endpoint = opts.dag
    ? "/api/v1/simulate/batch/dag"
    : "/api/v1/simulate/batch";

  const spinner = isTTY
    ? startSpinner(
        opts.dag
          ? `Running DAG batch (${transactions.length} txs)…`
          : `Running batch (${transactions.length} txs)…`,
      )
    : null;

  let result: GenericEnvelope<{
    results?: Array<Record<string, unknown>>;
  }> & { results?: Array<Record<string, unknown>> };

  try {
    result = await request({
      method: "POST",
      path: endpoint,
      body: { transactions, network: opts.network },
      baseUrl: opts.baseUrl,
      apiKey: opts.apiKey,
    });
  } catch (err) {
    if (spinner) stopSpinner(spinner);
    handleRequestError(err, opts.json);
  }

  if (spinner) stopSpinner(spinner);

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
    if (result.success === false) process.exit(1);
    return;
  }

  if (result.success === false) {
    die(`Batch error: ${result.error ?? "unknown error"}`);
  }

  const results = result.data?.results ?? result.results ?? [];
  console.log(
    `\n${c.bold(opts.dag ? "Batch DAG" : "Batch")} · network=${c.cyan(opts.network)} · ${results.length} results`,
  );
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    const ok = r.success !== false;
    console.log(
      `  ${ok ? c.green("✓") : c.red("✗")} #${i + 1}${
        r.id ? ` (${String(r.id)})` : ""
      }${ok ? "" : ` — ${String(r.error ?? "failed")}`}`,
    );
  }
  console.log();
}

async function handleTtl(contractId: string, opts: CommonOpts): Promise<void> {
  const spinner = isTTY ? startSpinner("Fetching contract TTL…") : null;
  let result: GenericEnvelope<Record<string, unknown>>;

  try {
    const qs = `?network=${encodeURIComponent(opts.network)}`;
    result = await request({
      method: "GET",
      path: `/api/v1/contract/${encodeURIComponent(contractId)}/ttl${qs}`,
      baseUrl: opts.baseUrl,
      apiKey: opts.apiKey,
    });
  } catch (err) {
    if (spinner) stopSpinner(spinner);
    handleRequestError(err, opts.json);
  }

  if (spinner) stopSpinner(spinner);

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
    if (result.success === false) process.exit(1);
    return;
  }

  if (!result.success || !result.data) {
    die(`TTL error: ${result.error ?? "unknown error"}`);
  }

  console.log(
    `\n${c.bold("Contract TTL")} · ${c.cyan(contractId)} · network=${c.cyan(opts.network)}`,
  );
  const rows: [string, string][] = Object.entries(result.data)
    .filter(([, v]) => v !== undefined && typeof v !== "object")
    .map(([k, v]) => [k, String(v)]);
  if (rows.length > 0) table(rows);
  console.log();
}

async function handleStatus(opts: CommonOpts): Promise<void> {
  const spinner = isTTY ? startSpinner("Fetching network status…") : null;
  let result: GenericEnvelope<Record<string, unknown>>;

  try {
    const qs = `?network=${encodeURIComponent(opts.network)}`;
    result = await request({
      method: "GET",
      path: `/api/v1/network/status${qs}`,
      baseUrl: opts.baseUrl,
      apiKey: opts.apiKey,
    });
  } catch (err) {
    if (spinner) stopSpinner(spinner);
    handleRequestError(err, opts.json);
  }

  if (spinner) stopSpinner(spinner);

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
    if (result.success === false) process.exit(1);
    return;
  }

  if (!result.success || !result.data) {
    die(`Status error: ${result.error ?? "unknown error"}`);
  }

  console.log(`\n${c.bold("Network Status")} · network=${c.cyan(opts.network)}`);
  if (opts.network === "all") {
    for (const [net, info] of Object.entries(result.data)) {
      const rec =
        typeof info === "object" && info !== null
          ? (info as Record<string, unknown>)
          : {};
      table(
        Object.entries(rec)
          .filter(([, v]) => v !== undefined && typeof v !== "object")
          .map(([k, v]) => [k, String(v)]),
        net,
      );
    }
  } else {
    const rows: [string, string][] = Object.entries(result.data)
      .filter(([, v]) => v !== undefined && typeof v !== "object")
      .map(([k, v]) => [k, String(v)]);
    if (rows.length > 0) table(rows);
  }
  console.log();
}

async function handleHealth(opts: CommonOpts): Promise<void> {
  const spinner = isTTY ? startSpinner("Checking service readiness…") : null;
  let result: Record<string, unknown>;

  try {
    result = await request({
      method: "GET",
      path: "/api/v1/health/ready",
      baseUrl: opts.baseUrl,
      apiKey: opts.apiKey,
    });
  } catch (err) {
    if (spinner) stopSpinner(spinner);
    handleRequestError(err, opts.json);
  }

  if (spinner) stopSpinner(spinner);

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
    if (result.status === "unhealthy" || result.success === false) {
      process.exit(1);
    }
    return;
  }

  const statusStr = String(result.status ?? "ready");
  console.log(
    `\n${c.bold("Health")} · ${
      statusStr === "unhealthy" ? c.red(`✗ ${statusStr}`) : c.green(`✓ ${statusStr}`)
    }`,
  );
  const checks = result.checks as
    | Record<string, { status?: string }>
    | undefined;
  if (checks) {
    table(
      Object.entries(checks).map(([k, v]) => [k, String(v?.status ?? "unknown")]),
      "Checks",
    );
  }
  console.log();
}

async function handleCacheFlush(
  opts: CommonOpts & { contract?: string; adminKey?: string },
): Promise<void> {
  const spinner = isTTY ? startSpinner("Flushing cache…") : null;
  const adminKey = opts.adminKey ?? process.env["SFE_ADMIN_KEY"];
  const path = opts.contract
    ? `/api/v1/cache/contract/${encodeURIComponent(opts.contract)}`
    : "/api/v1/cache";

  let result: Record<string, unknown>;
  try {
    result = await request({
      method: "DELETE",
      path,
      baseUrl: opts.baseUrl,
      apiKey: opts.apiKey,
      headers: adminKey ? { "x-admin-key": adminKey } : undefined,
    });
  } catch (err) {
    if (spinner) stopSpinner(spinner);
    handleRequestError(err, opts.json);
  }

  if (spinner) stopSpinner(spinner);

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
    if (result.success === false) process.exit(1);
    return;
  }

  console.log(
    `\n${c.bold("Cache Flush")} · ${c.green("✓")} ${String(result.message ?? "Cache flushed")}\n`,
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Spinner (TTY only — avoids polluting piped output)
// ─────────────────────────────────────────────────────────────────────────────

function startSpinner(message: string): NodeJS.Timeout {
  const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  let i = 0;
  process.stderr.write(`  ${frames[0]} ${message}`);
  return setInterval(() => {
    process.stderr.write(`\r  ${frames[i++ % frames.length]} ${message}`);
  }, 80);
}

function stopSpinner(timer: NodeJS.Timeout): void {
  clearInterval(timer);
  process.stderr.write("\r\x1b[K");
}

function die(message: string): never {
  console.error(`\n${c.red("Error:")} ${message}\n`);
  process.exit(1);
}

// ─────────────────────────────────────────────────────────────────────────────
// Program definition
// ─────────────────────────────────────────────────────────────────────────────

function resolveCommonOpts(
  opts: {
    network?: string;
    json?: boolean;
    url?: string;
    baseUrl?: string;
    apiKey?: string;
  },
  cmd: Command,
): CommonOpts {
  let parentOpts: { url?: string; baseUrl?: string; apiKey?: string } = {};
  let cur = cmd.parent;
  while (cur) {
    const o = cur.opts<{ url?: string; baseUrl?: string; apiKey?: string }>();
    parentOpts = { ...o, ...parentOpts };
    cur = cur.parent;
  }
  return {
    network: opts.network ?? process.env["SFE_NETWORK"] ?? "testnet",
    json: Boolean(opts.json),
    baseUrl: opts.url ?? opts.baseUrl ?? parentOpts.url ?? parentOpts.baseUrl,
    apiKey: opts.apiKey ?? parentOpts.apiKey,
  };
}

function addCommonOptions(cmd: Command, withNetwork = true): Command {
  if (withNetwork) {
    cmd.option(
      "-n, --network <net>",
      "Stellar network",
      process.env["SFE_NETWORK"] ?? "testnet",
    );
  }
  return cmd
    .option("--json", "Output raw JSON instead of formatted table", false)
    .option("--url <url>", "Override the service base URL (env: SFE_BASE_URL)")
    .option("--base-url <url>", "Alias for --url")
    .option("--api-key <key>", "Override the API key (env: SFE_API_KEY)");
}

export function createProgram(): Command {
  const program = new Command();

  program
    .name("sfe")
    .description(
      "Stellar Footprint Engine CLI — simulate, diff, decode, validate, and manage Soroban transactions",
    )
    .version("1.0.0")
    .option(
      "--url <url>",
      "Override the service base URL (env: SFE_BASE_URL)",
    )
    .option(
      "--base-url <url>",
      "Override the service base URL (env: SFE_BASE_URL)",
    )
    .option("--api-key <key>", "Override the API key (env: SFE_API_KEY)");

  // sfe simulate <xdr>
  addCommonOptions(
    program
      .command("simulate <xdr>")
      .description(
        "Simulate a Soroban transaction XDR and display footprint + cost",
      )
      .option("--dry-run", "Parse XDR locally without calling RPC", false),
  ).action(async (xdr: string, opts: Record<string, unknown>, cmd: Command) => {
    const common = resolveCommonOpts(opts, cmd);
    await handleSimulate(xdr, { ...common, dryRun: Boolean(opts.dryRun) });
  });

  // sfe diff <xdr1> <xdr2>
  addCommonOptions(
    program
      .command("diff <xdr1> <xdr2>")
      .description("Compare footprints of two transaction XDRs"),
  ).action(
    async (
      xdr1: string,
      xdr2: string,
      opts: Record<string, unknown>,
      cmd: Command,
    ) => {
      await handleDiff(xdr1, xdr2, resolveCommonOpts(opts, cmd));
    },
  );

  // sfe decode <xdr>
  addCommonOptions(
    program
      .command("decode <xdr>")
      .description("Decode an XDR string into human-readable JSON (no RPC call)")
      .option(
        "-t, --type <type>",
        "XDR type hint (e.g. TransactionEnvelope, LedgerKey)",
        "TransactionEnvelope",
      ),
    false,
  ).action(async (xdr: string, opts: Record<string, unknown>, cmd: Command) => {
    const common = resolveCommonOpts(opts, cmd);
    await handleDecode(xdr, {
      ...common,
      type: String(opts.type ?? "TransactionEnvelope"),
    });
  });

  // sfe cost <xdr>
  addCommonOptions(
    program
      .command("cost <xdr>")
      .description(
        "Simulate a transaction and display detailed fee/cost breakdown",
      ),
  ).action(async (xdr: string, opts: Record<string, unknown>, cmd: Command) => {
    await handleCost(xdr, resolveCommonOpts(opts, cmd));
  });

  // sfe validate <xdr>
  addCommonOptions(
    program
      .command("validate <xdr>")
      .description("Validate a transaction XDR without simulating"),
  ).action(async (xdr: string, opts: Record<string, unknown>, cmd: Command) => {
    await handleValidate(xdr, resolveCommonOpts(opts, cmd));
  });

  // sfe restore <xdr>
  addCommonOptions(
    program
      .command("restore <xdr>")
      .description("Build a restoration transaction if required"),
  ).action(async (xdr: string, opts: Record<string, unknown>, cmd: Command) => {
    await handleRestore(xdr, resolveCommonOpts(opts, cmd));
  });

  // sfe batch <file>
  addCommonOptions(
    program
      .command("batch <file>")
      .description(
        "Simulate a batch of XDRs or a DAG JSON file (supports --dag and --stream)",
      )
      .option("--dag", "Execute dependency-aware DAG batch simulation", false)
      .option("--stream", "Stream real-time SSE batch progress", false),
  ).action(
    async (file: string, opts: Record<string, unknown>, cmd: Command) => {
      const common = resolveCommonOpts(opts, cmd);
      await handleBatch(file, {
        ...common,
        dag: Boolean(opts.dag),
        stream: Boolean(opts.stream),
      });
    },
  );

  // sfe ttl <contractId>
  addCommonOptions(
    program
      .command("ttl <contractId>")
      .description("Fetch TTL information for a Soroban contract"),
  ).action(
    async (contractId: string, opts: Record<string, unknown>, cmd: Command) => {
      await handleTtl(contractId, resolveCommonOpts(opts, cmd));
    },
  );

  // sfe status
  addCommonOptions(
    program
      .command("status")
      .description("Fetch current Stellar network status (use --network all for all configured networks)"),
  ).action(async (opts: Record<string, unknown>, cmd: Command) => {
    await handleStatus(resolveCommonOpts(opts, cmd));
  });

  // sfe health
  addCommonOptions(
    program
      .command("health")
      .description("Check service readiness (GET /health/ready)"),
  ).action(async (opts: Record<string, unknown>, cmd: Command) => {
    await handleHealth(resolveCommonOpts(opts, cmd));
  });

  // sfe cache flush
  const cacheCmd = program
    .command("cache")
    .description("Manage service cache");

  addCommonOptions(
    cacheCmd
      .command("flush")
      .description("Flush all cache entries or entries for a specific contract")
      .option("--contract <id>", "Flush cache entries for a specific contract ID")
      .option(
        "--admin-key <key>",
        "Admin key forwarded as x-admin-key (env: SFE_ADMIN_KEY)",
      ),
  ).action(async (opts: Record<string, unknown>, cmd: Command) => {
    const common = resolveCommonOpts(opts, cmd);
    await handleCacheFlush({
      ...common,
      contract: opts.contract as string | undefined,
      adminKey: opts.adminKey as string | undefined,
    });
  });

  return program;
}

if (require.main === module) {
  createProgram()
    .parseAsync(process.argv)
    .catch((err: Error) => {
      die(err.message);
    });
}
