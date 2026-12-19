import type { IpRecord } from "../counterStore";

const mockRedisInstance = {
  get: jest.fn(),
  set: jest.fn(),
  del: jest.fn(),
  quit: jest.fn(),
  disconnect: jest.fn(),
  on: jest.fn(),
};

const MockRedis = jest.fn(() => mockRedisInstance);

jest.mock("ioredis", () => ({
  __esModule: true,
  default: MockRedis,
}));

jest.mock("../../utils/logger", () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

describe("counterStore", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    process.env = { ...originalEnv };
    delete process.env.BRUTE_FORCE_REDIS_URL;
    delete process.env.REDIS_URL;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it("uses InMemoryCounterStore when no Redis URL is configured", async () => {
    const { getCounterStore, closeCounterStore } = await import(
      "../counterStore"
    );

    const store = getCounterStore();
    expect(getCounterStore()).toBe(store);

    const record: IpRecord = { count: 2, windowStart: 1000 };
    expect(await store.get("1.2.3.4")).toBeNull();

    await store.set("1.2.3.4", record, 5000);
    expect(await store.get("1.2.3.4")).toEqual(record);

    await store.delete("1.2.3.4");
    expect(await store.get("1.2.3.4")).toBeNull();

    await closeCounterStore();
  });

  it("uses RedisCounterStore when REDIS_URL is configured", async () => {
    process.env.REDIS_URL = "redis://localhost:6379";
    const { getCounterStore, closeCounterStore } = await import(
      "../counterStore"
    );

    const store = getCounterStore();
    expect(MockRedis).toHaveBeenCalledWith(
      "redis://localhost:6379",
      expect.objectContaining({
        connectTimeout: 3000,
        maxRetriesPerRequest: 1,
        enableOfflineQueue: false,
      }),
    );

    mockRedisInstance.get.mockResolvedValueOnce(null);
    expect(await store.get("10.0.0.1")).toBeNull();
    expect(mockRedisInstance.get).toHaveBeenCalledWith("bf:10.0.0.1");

    const record: IpRecord = { count: 3, windowStart: 2000, blockedUntil: 9000 };
    mockRedisInstance.get.mockResolvedValueOnce(JSON.stringify(record));
    expect(await store.get("10.0.0.1")).toEqual(record);

    await store.set("10.0.0.1", record, 60000);
    expect(mockRedisInstance.set).toHaveBeenCalledWith(
      "bf:10.0.0.1",
      JSON.stringify(record),
      "PX",
      60000,
    );

    await store.delete("10.0.0.1");
    expect(mockRedisInstance.del).toHaveBeenCalledWith("bf:10.0.0.1");

    mockRedisInstance.quit.mockResolvedValueOnce("OK");
    await closeCounterStore();
    expect(mockRedisInstance.quit).toHaveBeenCalled();
  });

  it("disconnects Redis client if quit rejects during closeCounterStore", async () => {
    process.env.BRUTE_FORCE_REDIS_URL = "redis://localhost:6380";
    const { getCounterStore, closeCounterStore } = await import(
      "../counterStore"
    );

    getCounterStore();
    mockRedisInstance.quit.mockRejectedValueOnce(new Error("quit failed"));

    await closeCounterStore();
    expect(mockRedisInstance.disconnect).toHaveBeenCalled();
  });

  it("falls back to InMemoryCounterStore on Redis error event", async () => {
    process.env.REDIS_URL = "redis://localhost:6379";
    const handlers: Record<string, (...args: unknown[]) => void> = {};
    mockRedisInstance.on.mockImplementation(
      (event: string, cb: (...args: unknown[]) => void) => {
        handlers[event] = cb;
        return mockRedisInstance;
      },
    );

    const { getCounterStore } = await import("../counterStore");
    const redisStore = getCounterStore();

    handlers.connect?.();
    handlers.reconnecting?.();
    handlers.error?.(new Error("ECONNREFUSED"));

    const fallbackStore = getCounterStore();
    expect(fallbackStore).not.toBe(redisStore);
    await fallbackStore.set("ip", { count: 1, windowStart: 10 }, 1000);
    expect(await fallbackStore.get("ip")).toEqual({ count: 1, windowStart: 10 });
  });

  it("falls back to InMemoryCounterStore if Redis constructor throws", async () => {
    process.env.REDIS_URL = "redis://invalid";
    MockRedis.mockImplementationOnce(() => {
      throw new Error("bad url");
    });

    const { getCounterStore } = await import("../counterStore");
    const store = getCounterStore();

    await store.set("k", { count: 1, windowStart: 0 }, 1000);
    expect(await store.get("k")).toEqual({ count: 1, windowStart: 0 });
  });
});
