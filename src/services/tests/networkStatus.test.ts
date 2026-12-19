const mockGetLatestLedger = jest.fn();

jest.mock("../../config/stellar", () => ({
  getRpcServer: jest.fn(() => ({
    getLatestLedger: mockGetLatestLedger,
  })),
  getNetworkConfig: jest.fn((network: string) => ({
    rpcUrl: `https://${network}.rpc.example.com`,
    networkPassphrase: `Passphrase (${network})`,
    secretKey: "",
  })),
}));

jest.mock("../../utils/logger", () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

describe("networkStatus service", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    process.env = { ...originalEnv };
    delete process.env.NETWORK_STATUS_TTL_MS;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it("caches getLatestLedgerCached within 2s TTL and supports forceRefresh", async () => {
    let now = 1_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);

    mockGetLatestLedger
      .mockResolvedValueOnce({ sequence: 100, closeTime: 999_000 })
      .mockResolvedValueOnce({ sequence: 101 })
      .mockResolvedValueOnce({ sequence: 102, closeTime: 1_005_000 });

    const { getLatestLedgerCached, getLedgerCacheStats } = await import(
      "../networkStatus"
    );

    expect(await getLatestLedgerCached("testnet")).toEqual({
      sequence: 100,
      closeTime: 999_000,
    });
    expect(getLedgerCacheStats()).toEqual({ hits: 0, misses: 1 });

    // Within 2s TTL -> cache hit
    now += 1000;
    expect(await getLatestLedgerCached("testnet")).toEqual({
      sequence: 100,
      closeTime: 999_000,
    });
    expect(getLedgerCacheStats()).toEqual({ hits: 1, misses: 1 });
    expect(mockGetLatestLedger).toHaveBeenCalledTimes(1);

    // Force refresh -> bypasses cache and falls back closeTime to now
    expect(await getLatestLedgerCached("testnet", true)).toEqual({
      sequence: 101,
      closeTime: now,
    });
    expect(getLedgerCacheStats()).toEqual({ hits: 1, misses: 2 });

    // Past 2s TTL -> cache miss
    now += 2500;
    expect(await getLatestLedgerCached("testnet")).toEqual({
      sequence: 102,
      closeTime: 1_005_000,
    });
    expect(getLedgerCacheStats()).toEqual({ hits: 1, misses: 3 });
  });

  it("fetches and caches getNetworkStatus and notifies ledgerClose listeners", async () => {
    let now = 5_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);
    process.env.NETWORK_STATUS_TTL_MS = "5000";

    mockGetLatestLedger
      .mockResolvedValueOnce({ sequence: 500 })
      .mockResolvedValueOnce({ sequence: 501 });

    const { getNetworkStatus, getLatestLedger, onLedgerClose } = await import(
      "../networkStatus"
    );

    const listener = jest.fn();
    const throwingListener = jest.fn(() => {
      throw new Error("listener boom");
    });

    const unsubGood = onLedgerClose(listener);
    const unsubBad = onLedgerClose(throwingListener);

    const status1 = await getNetworkStatus("mainnet");
    expect(status1).toEqual({
      ledger: 500,
      baseFee: "100",
      networkPassphrase: "Passphrase (mainnet)",
      rpcLatencyMs: 0,
    });
    expect(listener).toHaveBeenCalledWith("mainnet", status1);
    expect(throwingListener).toHaveBeenCalledTimes(1);

    // Cached within 5000ms TTL
    now += 2000;
    expect(await getLatestLedger("mainnet")).toBe(500);
    expect(mockGetLatestLedger).toHaveBeenCalledTimes(1);

    // Unsubscribe and advance past TTL
    unsubGood();
    unsubBad();
    now += 4000;

    const status2 = await getNetworkStatus("mainnet");
    expect(status2.ledger).toBe(501);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("uses default TTL when NETWORK_STATUS_TTL_MS is unset or invalid", async () => {
    process.env.NETWORK_STATUS_TTL_MS = "invalid";
    mockGetLatestLedger.mockResolvedValue({ sequence: 777 });

    const { getNetworkStatus } = await import("../networkStatus");
    const status = await getNetworkStatus();
    expect(status.ledger).toBe(777);
    expect(status.networkPassphrase).toBe("Passphrase (testnet)");
  });
});
