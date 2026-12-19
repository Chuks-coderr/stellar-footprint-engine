import { decodeXdr } from "@services/decoder";
import { simulateDependentBatch, simulateTransaction } from "@services/simulator";
import { getJob, retryDeadLetter } from "@services/webhook";
import { AppError } from "@utils/AppError";
import request from "supertest";

import app from "../../index";

jest.mock("@services/simulator");
jest.mock("@services/webhook");
jest.mock("@services/decoder");
jest.mock("@middleware/metrics", () => ({
  __esModule: true,
  metricsMiddleware: (_req: unknown, _res: unknown, next: () => void) => next(),
  default: {
    incrementActiveSimulations: jest.fn(),
    decrementActiveSimulations: jest.fn(),
    recordSimulation: jest.fn(),
    recordSimulationDuration: jest.fn(),
  },
}));

const mockSimulateTransaction = simulateTransaction as jest.MockedFunction<
  typeof simulateTransaction
>;
const mockSimulateDependentBatch =
  simulateDependentBatch as jest.MockedFunction<typeof simulateDependentBatch>;
const mockGetJob = getJob as jest.MockedFunction<typeof getJob>;
const mockRetryDeadLetter = retryDeadLetter as jest.MockedFunction<
  typeof retryDeadLetter
>;
const mockDecodeXdr = decodeXdr as jest.MockedFunction<typeof decodeXdr>;

describe("POST /api/v1/simulate/jobs/:jobId/retry", () => {
  beforeEach(() => jest.clearAllMocks());

  it("returns 200 when a dead-lettered job is retried", async () => {
    mockGetJob.mockReturnValue({
      jobId: "job-1",
      status: "failed",
      deliveryStatus: "dead_letter",
    } as ReturnType<typeof getJob>);
    mockRetryDeadLetter.mockResolvedValue(true);

    const res = await request(app).post("/api/v1/simulate/jobs/job-1/retry");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      data: {
        jobId: "job-1",
        status: "pending",
        deliveryStatus: "pending",
        message: "Webhook redelivery scheduled",
      },
    });
    expect(mockRetryDeadLetter).toHaveBeenCalledWith("job-1");
  });

  it("returns 404 when the job does not exist", async () => {
    mockGetJob.mockReturnValue(undefined);

    const res = await request(app).post("/api/v1/simulate/jobs/missing/retry");

    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
    expect(mockRetryDeadLetter).not.toHaveBeenCalled();
  });

  it("returns 400 when the job is not dead-lettered", async () => {
    mockGetJob.mockReturnValue({
      jobId: "job-2",
      status: "completed",
      deliveryStatus: "delivered",
    } as ReturnType<typeof getJob>);
    mockRetryDeadLetter.mockResolvedValue(false);

    const res = await request(app).post("/api/v1/simulate/jobs/job-2/retry");

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });
});

describe("POST /api/v1/simulate/batch/dag", () => {
  beforeEach(() => jest.clearAllMocks());

  it("returns 200 with topological simulation results", async () => {
    const dagResults = [
      {
        id: "tx-1",
        success: true,
        result: {
          success: true,
          footprint: { readOnly: [], readWrite: [] },
          contracts: [],
          contractType: "unknown" as const,
          ttl: {},
          optimized: false,
          rawFootprint: { readOnly: [], readWrite: [] },
          cost: { cpuInsns: "0", memBytes: "0" },
        },
      },
    ];
    mockSimulateDependentBatch.mockResolvedValue(
      dagResults as Awaited<ReturnType<typeof simulateDependentBatch>>,
    );

    const res = await request(app)
      .post("/api/v1/simulate/batch/dag")
      .send({
        transactions: [{ id: "tx-1", xdr: "AAAA" }],
        network: "testnet",
      });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      data: { results: dagResults },
    });
    expect(mockSimulateDependentBatch).toHaveBeenCalledWith(
      [{ id: "tx-1", xdr: "AAAA" }],
      "testnet",
    );
  });

  it("returns 400 when transactions is missing or empty", async () => {
    const resEmpty = await request(app)
      .post("/api/v1/simulate/batch/dag")
      .send({ transactions: [] });
    expect(resEmpty.status).toBe(400);

    const resMissing = await request(app)
      .post("/api/v1/simulate/batch/dag")
      .send({});
    expect(resMissing.status).toBe(400);
  });

  it("propagates AppError status and maps unexpected errors to 500", async () => {
    mockSimulateDependentBatch.mockRejectedValueOnce(
      new AppError("Cycle detected in dependency graph", 400),
    );
    const resAppErr = await request(app)
      .post("/api/v1/simulate/batch/dag")
      .send({ transactions: [{ id: "a", xdr: "AAAA", dependsOn: ["a"] }] });
    expect(resAppErr.status).toBe(400);

    mockSimulateDependentBatch.mockRejectedValueOnce(new Error("RPC down"));
    const resUnexpected = await request(app)
      .post("/api/v1/simulate/batch/dag")
      .send({ transactions: [{ id: "a", xdr: "AAAA" }] });
    expect(resUnexpected.status).toBe(500);
  });
});

describe("POST /api/v1/rpc", () => {
  beforeEach(() => jest.clearAllMocks());

  it("returns -32600 Invalid Request when jsonrpc or id is invalid", async () => {
    const res = await request(app)
      .post("/api/v1/rpc")
      .send({ jsonrpc: "1.0", method: "estimateFee" });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid Request" },
    });
  });

  it("handles simulateTransaction, estimateFee, and decodeXdr methods", async () => {
    const simResult = {
      success: true,
      footprint: { readOnly: [], readWrite: [] },
      contracts: [],
      contractType: "unknown" as const,
      ttl: {},
      optimized: false,
      rawFootprint: { readOnly: [], readWrite: [] },
      cost: { cpuInsns: "100", memBytes: "200" },
    };
    mockSimulateTransaction.mockResolvedValue(simResult);

    const simRes = await request(app)
      .post("/api/v1/rpc")
      .send({
        jsonrpc: "2.0",
        id: 1,
        method: "simulateTransaction",
        params: ["AAAA", "mainnet"],
      });
    expect(simRes.status).toBe(200);
    expect(simRes.body).toEqual({ jsonrpc: "2.0", id: 1, result: simResult });
    expect(mockSimulateTransaction).toHaveBeenCalledWith("AAAA", "mainnet");

    const feeRes = await request(app)
      .post("/api/v1/rpc")
      .send({ jsonrpc: "2.0", id: 2, method: "estimateFee" });
    expect(feeRes.status).toBe(200);
    expect(feeRes.body).toEqual({ jsonrpc: "2.0", id: 2, result: {} });

    mockDecodeXdr.mockReturnValue({ decoded: true } as unknown as ReturnType<
      typeof decodeXdr
    >);
    const decodeRes = await request(app)
      .post("/api/v1/rpc")
      .send({
        jsonrpc: "2.0",
        id: 3,
        method: "decodeXdr",
        params: ["BBBB", "transaction"],
      });
    expect(decodeRes.status).toBe(200);
    expect(decodeRes.body).toEqual({
      jsonrpc: "2.0",
      id: 3,
      result: { decoded: true },
    });
    expect(mockDecodeXdr).toHaveBeenCalledWith("BBBB", "transaction");
  });

  it("returns -32601 for unknown methods and -32602 when method throws", async () => {
    const unknownRes = await request(app)
      .post("/api/v1/rpc")
      .send({ jsonrpc: "2.0", id: 10, method: "doesNotExist" });
    expect(unknownRes.status).toBe(400);
    expect(unknownRes.body).toEqual({
      jsonrpc: "2.0",
      id: 10,
      error: { code: -32601, message: "Method not found" },
    });

    mockSimulateTransaction.mockRejectedValueOnce(new Error("Invalid XDR"));
    const errRes = await request(app)
      .post("/api/v1/rpc")
      .send({
        jsonrpc: "2.0",
        id: 11,
        method: "simulateTransaction",
        params: ["bad"],
      });
    expect(errRes.status).toBe(400);
    expect(errRes.body).toEqual({
      jsonrpc: "2.0",
      id: 11,
      error: { code: -32602, message: "Invalid XDR" },
    });
  });
});
