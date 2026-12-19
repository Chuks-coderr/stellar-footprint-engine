import { Singleflight, singleflight } from "../singleflight";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe("Singleflight", () => {
  it("coalesces concurrent calls with the same key into one invocation", async () => {
    const flight = new Singleflight();
    const gate = deferred<{ value: number }>();
    const fn = jest.fn(() => gate.promise);

    const first = flight.do("key", fn);
    const second = flight.do("key", fn);
    gate.resolve({ value: 1 });

    await expect(first).resolves.toEqual({ value: 1 });
    await expect(second).resolves.toEqual({ value: 1 });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(flight.getPendingCount()).toBe(0);
  });

  it("keeps distinct keys independent", async () => {
    const flight = new Singleflight();
    const fn = jest.fn(async (signal: AbortSignal) => signal.aborted);

    await Promise.all([flight.do("a", fn), flight.do("b", fn)]);

    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("rejects an already-aborted caller without invoking the shared call", async () => {
    const flight = new Singleflight();
    const fn = jest.fn(async () => "done");
    const controller = new AbortController();
    controller.abort();

    await expect(flight.do("key", fn, controller.signal)).rejects.toMatchObject(
      { name: "AbortError" },
    );
    expect(fn).not.toHaveBeenCalled();
  });

  it("rejects only the caller that aborts and lets the shared call finish", async () => {
    const flight = new Singleflight();
    const gate = deferred<string>();
    let sharedSignal: AbortSignal | undefined;
    const fn = jest.fn(async (signal: AbortSignal) => {
      sharedSignal = signal;
      return gate.promise;
    });

    const abortedCaller = new AbortController();
    const patientCaller = new AbortController();

    const abortedPromise = flight.do("key", fn, abortedCaller.signal);
    const patientPromise = flight.do("key", fn, patientCaller.signal);

    abortedCaller.abort();
    await expect(abortedPromise).rejects.toMatchObject({ name: "AbortError" });

    // The shared call must survive: one caller is still waiting.
    expect(sharedSignal?.aborted).toBe(false);
    expect(flight.hasPending("key")).toBe(true);

    gate.resolve("result");
    await expect(patientPromise).resolves.toBe("result");
    expect(sharedSignal?.aborted).toBe(false);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(flight.getPendingCount()).toBe(0);
  });

  it("aborts the shared call when the safety timeout expires", async () => {
    process.env.SINGLEFLIGHT_TIMEOUT_MS = "20";
    const flight = new Singleflight();
    const fn = jest.fn(
      (signal: AbortSignal) =>
        new Promise<string>((_resolve, reject) => {
          signal.addEventListener("abort", () =>
            reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          );
        }),
    );

    try {
      await expect(flight.do("slow", fn)).rejects.toMatchObject({
        name: "AbortError",
      });
      expect(flight.hasPending("slow")).toBe(false);
    } finally {
      delete process.env.SINGLEFLIGHT_TIMEOUT_MS;
    }
  });

  it("aborts the shared call once every coalesced caller has aborted", async () => {
    const flight = new Singleflight();
    let sharedSignal: AbortSignal | undefined;
    const fn = jest.fn(
      (signal: AbortSignal) =>
        new Promise<string>((_resolve, reject) => {
          sharedSignal = signal;
          signal.addEventListener("abort", () =>
            reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          );
        }),
    );

    const firstCaller = new AbortController();
    const secondCaller = new AbortController();

    const first = flight.do("key", fn, firstCaller.signal);
    const second = flight.do("key", fn, secondCaller.signal);

    firstCaller.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    expect(sharedSignal?.aborted).toBe(false);

    secondCaller.abort();
    await expect(second).rejects.toMatchObject({ name: "AbortError" });
    expect(sharedSignal?.aborted).toBe(true);
    expect(flight.hasPending("key")).toBe(false);

    // A fresh call must start a new shared invocation.
    await expect(flight.do("key", async () => "fresh")).resolves.toBe("fresh");
  });

  it("hands every caller its own copy of the shared result", async () => {
    const flight = new Singleflight();
    const gate = deferred<Record<string, unknown>>();
    const fn = () => gate.promise;

    const first = flight.do("key", fn);
    const second = flight.do("key", fn);
    gate.resolve({ success: true });

    const [firstResult, secondResult] = await Promise.all([first, second]);
    firstResult.cacheHit = true;

    expect(secondResult.cacheHit).toBeUndefined();
  });

  it("propagates the shared failure to every caller", async () => {
    const flight = new Singleflight();
    const gate = deferred<string>();
    const fn = jest.fn(() => gate.promise);

    const first = flight.do("key", fn);
    const second = flight.do("key", fn);
    gate.reject(new Error("rpc down"));

    await expect(first).rejects.toThrow("rpc down");
    await expect(second).rejects.toThrow("rpc down");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("exports a process-wide instance", () => {
    expect(singleflight).toBeInstanceOf(Singleflight);
  });

  it("sweeps the pending entry after the shared call settles", async () => {
    const flight = new Singleflight();
    const pending = flight.do("key", async () => "value");

    expect(flight.hasPending("key")).toBe(true);
    await pending;
    await flush();

    expect(flight.hasPending("key")).toBe(false);
  });

  it("shallow-copies array results and returns primitive results as-is", async () => {
    const flight = new Singleflight();
    const arrGate = deferred<number[]>();
    const p1 = flight.do("arr", () => arrGate.promise);
    const p2 = flight.do("arr", () => arrGate.promise);
    arrGate.resolve([1, 2]);

    const [r1, r2] = await Promise.all([p1, p2]);
    r1.push(3);
    expect(r2).toEqual([1, 2]);

    await expect(flight.do("prim", async () => 42)).resolves.toBe(42);
  });

  it("supports disabling safety timeout with 0 and falls back on invalid values", async () => {
    const flight = new Singleflight();

    process.env.SINGLEFLIGHT_TIMEOUT_MS = "0";
    try {
      await expect(flight.do("no-timeout", async () => "ok")).resolves.toBe(
        "ok",
      );
    } finally {
      delete process.env.SINGLEFLIGHT_TIMEOUT_MS;
    }

    process.env.SINGLEFLIGHT_TIMEOUT_MS = "not-a-number";
    try {
      await expect(flight.do("bad-timeout", async () => "ok")).resolves.toBe(
        "ok",
      );
    } finally {
      delete process.env.SINGLEFLIGHT_TIMEOUT_MS;
    }
  });
});
