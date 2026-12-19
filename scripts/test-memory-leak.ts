import assert from "node:assert/strict";

import * as StellarSdk from "@stellar/stellar-sdk";

import { LruMemoryCache } from "../src/services/cache";
import { parseFootprint } from "../src/services/footprintParser";
import { createJob, failJob, getJob } from "../src/services/webhook";
import { sacFootprint } from "../src/tests/fixtures/footprints";
import { SOROBAN_INVOKE_XDR } from "../src/tests/fixtures/xdr";
import { Singleflight } from "../src/utils/singleflight";

const TOTAL_ITERATIONS = 5_000;
const BATCH_SIZE = 50;
const SAMPLE_INTERVAL = 500;
const MAX_HEAP_DRIFT_PERCENT = 15;

function formatMb(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(2);
}

function forceGc(): void {
  if (typeof global.gc === "function") {
    global.gc();
  }
}

async function exerciseHotPaths(
  cache: LruMemoryCache<string>,
  singleflight: Singleflight,
  readOnly: string[],
  readWrite: string[],
  iteration: number,
): Promise<void> {
  // 1. XDR decoding
  const tx = StellarSdk.TransactionBuilder.fromXDR(
    SOROBAN_INVOKE_XDR,
    StellarSdk.Networks.TESTNET,
  );
  const hash = tx.hash().toString("hex");

  // 2. Footprint parsing
  const parsed = parseFootprint(
    { readOnly, readWrite },
    StellarSdk.Networks.TESTNET,
  );

  // 3. LRU memory cache set / get / delete
  const cacheKey = `mem-leak:${iteration % 200}:${hash.slice(0, 8)}`;
  cache.set(cacheKey, JSON.stringify(parsed));
  cache.get(cacheKey);
  if (iteration % 3 === 0) {
    cache.delete(cacheKey);
  }

  // 4. Singleflight coalescing
  const sfKey = `sf:${iteration % 10}`;
  await Promise.all([
    singleflight.do(sfKey, async () => hash),
    singleflight.do(sfKey, async () => hash),
  ]);

  // 5. Webhook job lifecycle (bounded by MAX_WEBHOOK_JOBS)
  const jobId = createJob("https://example.com/webhook");
  getJob(jobId);
  failJob(jobId);
}

async function runBatch(
  cache: LruMemoryCache<string>,
  singleflight: Singleflight,
  readOnly: string[],
  readWrite: string[],
  startIndex: number,
  batchSize: number,
): Promise<void> {
  for (let i = 0; i < batchSize; i += 1) {
    await exerciseHotPaths(
      cache,
      singleflight,
      readOnly,
      readWrite,
      startIndex + i,
    );
  }
}

async function runMemoryLeakTest(): Promise<void> {
  if (typeof global.gc !== "function") {
    console.warn(
      "Warning: global.gc() is not available. Run with `node --expose-gc -r ts-node/register -r tsconfig-paths/register scripts/test-memory-leak.ts` for accurate residual heap measurements.",
    );
  }

  const footprint = sacFootprint(StellarSdk.Asset.native()).build().resources
    .footprint;
  const readOnly = footprint.readOnly.map((k: StellarSdk.xdr.LedgerKey) =>
    k.toXDR("base64"),
  );
  const readWrite = footprint.readWrite.map((k: StellarSdk.xdr.LedgerKey) =>
    k.toXDR("base64"),
  );

  const cache = new LruMemoryCache<string>(250, 60_000);
  const singleflight = new Singleflight();

  // Warmup phase so V8 JIT, Stellar SDK static caches, and bounded maps settle
  for (let i = 0; i < SAMPLE_INTERVAL; i += BATCH_SIZE) {
    await runBatch(cache, singleflight, readOnly, readWrite, i, BATCH_SIZE);
  }

  forceGc();
  const baselineHeap = process.memoryUsage().heapUsed;

  console.log(
    `Starting memory leak test: ${TOTAL_ITERATIONS} iterations in batches of ${BATCH_SIZE} (sampling every ${SAMPLE_INTERVAL})`,
  );
  console.log(`Baseline residual heap: ${formatMb(baselineHeap)} MB\n`);
  console.log("Iteration | Heap Used (MB) | RSS (MB) | Drift (%)");
  console.log("--------------------------------------------------");

  for (
    let processed = BATCH_SIZE;
    processed <= TOTAL_ITERATIONS;
    processed += BATCH_SIZE
  ) {
    await runBatch(
      cache,
      singleflight,
      readOnly,
      readWrite,
      processed - BATCH_SIZE,
      BATCH_SIZE,
    );

    if (processed % SAMPLE_INTERVAL === 0) {
      forceGc();
      const mem = process.memoryUsage();
      const driftPercent = ((mem.heapUsed - baselineHeap) / baselineHeap) * 100;
      console.log(
        `${String(processed).padStart(9)} | ${formatMb(mem.heapUsed).padStart(14)} | ${formatMb(mem.rss).padStart(8)} | ${driftPercent.toFixed(2).padStart(8)}%`,
      );
    }
  }

  forceGc();
  const finalHeap = process.memoryUsage().heapUsed;
  const finalDriftPercent = ((finalHeap - baselineHeap) / baselineHeap) * 100;

  console.log("\nMemory Leak Test Summary");
  console.log(`Baseline heap: ${formatMb(baselineHeap)} MB`);
  console.log(`Final heap:    ${formatMb(finalHeap)} MB`);
  console.log(`Total drift:   ${finalDriftPercent.toFixed(2)}%`);

  assert.ok(
    finalDriftPercent < MAX_HEAP_DRIFT_PERCENT,
    `Heap memory grew by ${finalDriftPercent.toFixed(2)}%, exceeding the ${MAX_HEAP_DRIFT_PERCENT}% threshold`,
  );

  console.log(
    `PASS: Residual heap drift (${finalDriftPercent.toFixed(2)}%) is within < ${MAX_HEAP_DRIFT_PERCENT}% limit.`,
  );
}

runMemoryLeakTest()
  .then(() => process.exit(0))
  .catch((err: unknown) => {
    console.error("Memory leak test failed:", err);
    process.exit(1);
  });
