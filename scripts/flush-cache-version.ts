import Redis from "ioredis";

import { CACHE_SCHEMA_VERSION } from "../src/constants";

/**
 * CLI utility to flush obsolete versioned cache keys from Redis.
 *
 * Usage:
 *   pnpm run cache:flush-version <version>
 *
 * Example:
 *   pnpm run cache:flush-version v1
 *
 * This scans for keys matching `sfe:<version>:*` and unlinks them in batches
 * using SCAN + UNLINK (never KEYS) to avoid blocking the Redis server.
 */

const KEY_PREFIX = "sfe";
const SCAN_BATCH_SIZE = 100;
const DELETE_BATCH_SIZE = 100;

function usage(): never {
  console.error(
    "Usage: pnpm run cache:flush-version <version>\n" +
      `Example: pnpm run cache:flush-version v1\n` +
      `Current schema version: ${CACHE_SCHEMA_VERSION}`,
  );
  process.exit(1);
}

function parseVersionArg(argv: string[]): string {
  const version = argv[2]?.trim();
  if (!version) {
    usage();
  }
  if (!/^[A-Za-z0-9._-]+$/.test(version)) {
    console.error(
      `Invalid version "${version}". Only alphanumeric characters, dots, underscores, and hyphens are allowed.`,
    );
    process.exit(1);
  }
  return version;
}

async function flushVersion(version: string): Promise<number> {
  const redisUrl = process.env.REDIS_URL ?? "redis://localhost:6379";
  const client = new Redis(redisUrl, { lazyConnect: true });

  client.on("error", (err: Error) => {
    console.error("Redis client error:", err);
  });

  await client.connect();

  const pattern = `${KEY_PREFIX}:${version}:*`;
  let cursor = "0";
  let deleted = 0;
  let scanned = 0;

  try {
    do {
      const [nextCursor, keys] = await client.scan(
        cursor,
        "MATCH",
        pattern,
        "COUNT",
        SCAN_BATCH_SIZE,
      );
      cursor = nextCursor;
      scanned += keys.length;

      for (let i = 0; i < keys.length; i += DELETE_BATCH_SIZE) {
        const batch = keys.slice(i, i + DELETE_BATCH_SIZE);
        if (batch.length > 0) {
          const removed = await client.unlink(...batch);
          deleted += removed;
        }
      }
    } while (cursor !== "0");
  } finally {
    await client.quit();
  }

  console.log(
    `Scanned ${scanned} key(s) matching "${pattern}"; unlinked ${deleted} key(s).`,
  );

  return deleted;
}

async function main(): Promise<void> {
  const version = parseVersionArg(process.argv);

  if (version === CACHE_SCHEMA_VERSION) {
    console.warn(
      `Warning: "${version}" is the current CACHE_SCHEMA_VERSION. ` +
        "Flushing it will remove active cache entries.",
    );
  }

  try {
    await flushVersion(version);
    process.exit(0);
  } catch (err) {
    console.error("Failed to flush cache version:", err);
    process.exit(1);
  }
}

void main();
