import { afterEach, expect, it, vi } from "vitest";
import {
  AuditScratchpad,
  getBrowserAcquisitionCoordinator,
} from "@/server/features/audit/AuditScratchpad";

vi.mock("cloudflare:workers", () => ({
  env: {
    AUDIT_SCRATCHPAD: {
      idFromName: vi.fn((name: string) => name),
      get: vi.fn((id: string) => ({ id })),
    },
  },
  // Only the platform base is replaced; every RPC below uses the real class.
  DurableObject: class {
    constructor(
      protected ctx: DurableObjectState,
      protected env: Env,
    ) {}
  },
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function storageFixture() {
  const values = new Map<string, unknown>();
  const persisted = deferred<void>();
  let serial = Promise.resolve();
  const storage = {
    sql: { exec: vi.fn() },
    get: async <T>(key: string) =>
      // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- Models the platform's typed storage getter using an in-memory fixture.
      structuredClone(values.get(key)) as T | undefined,
    put: vi.fn(async (key: string, value: unknown) => {
      values.set(key, structuredClone(value));
      persisted.resolve();
    }),
    getAlarm: async () => null,
    setAlarm: vi.fn(),
    deleteAlarm: vi.fn(),
    deleteAll: vi.fn(),
    // Model the platform's durable transaction contract, shared even after
    // reconstructing the actor. No production in-memory mutex is involved.
    transaction: vi.fn(
      async <T>(fn: (tx: typeof storage) => Promise<T>): Promise<T> => {
        const previous = serial;
        const done = deferred<void>();
        serial = done.promise;
        await previous;
        try {
          return await fn(storage);
        } finally {
          done.resolve();
        }
      },
    ),
  };
  return { storage, persisted };
}
async function actor(
  fixture: ReturnType<typeof storageFixture>,
  fetch: typeof globalThis.fetch,
) {
  let initialization: Promise<unknown> = Promise.resolve();
  const ctx = {
    storage: fixture.storage,
    blockConcurrencyWhile: (fn: () => Promise<unknown>) =>
      (initialization = fn()),
  };
  const service = new AuditScratchpad(
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- Only platform APIs used by the real actor are provided by this fixture.
    ctx as unknown as DurableObjectState,
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- No production secrets or other resources belong in this actor test.
    { BROWSER: { fetch } } as Env,
  );
  await initialization;
  return service;
}
afterEach(() => vi.useRealTimers());

it("routes different audits to the same coordinator identity", () => {
  expect(getBrowserAcquisitionCoordinator()).toEqual({
    id: "openseo-browser-acquisition-v1",
  });
});

it("paces concurrent audits and retains the cooldown across actor reconstruction", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const dispatched = deferred<void>(),
    response = deferred<Response>();
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(() => {
    dispatched.resolve();
    return response.promise;
  });
  const fixture = storageFixture(),
    service = await actor(fixture, fetch);
  const first = service.acquireBrowser("example.com", 10_000);
  await dispatched.promise;
  expect(await service.acquireBrowser("example.com", 10_000)).toEqual({
    kind: "deferred",
    resumeAt: 30_000,
  });
  response.resolve(Response.json({ sessionId: "session" }));
  expect(await first).toMatchObject({ kind: "response", status: 200 });
  vi.setSystemTime(19_999);
  const resumed = await actor(fixture, fetch);
  expect(await resumed.acquireBrowser("example.com", 29_999)).toEqual({
    kind: "deferred",
    resumeAt: 20_000,
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  vi.setSystemTime(20_000);
  fetch.mockResolvedValue(Response.json({ sessionId: "next" }));
  expect(await resumed.acquireBrowser("example.com", 30_000)).toMatchObject({
    kind: "response",
  });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("does not dispatch after the caller expires during an asynchronous reservation", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const fixture = storageFixture(),
    commit = deferred<void>();
  fixture.storage.transaction.mockImplementation(async (fn) => {
    const result = await fn(fixture.storage);
    await commit.promise;
    return result;
  });
  const fetch = vi.fn<typeof globalThis.fetch>(),
    service = await actor(fixture, fetch);
  const result = service.acquireBrowser("example.com", 10_000);
  await fixture.persisted.promise;
  vi.setSystemTime(10_001);
  commit.resolve();
  expect(await result).toEqual({ kind: "blocked" });
  expect(fetch).not.toHaveBeenCalled();
});

it("bounds an interrupted dispatch and fails closed after reconstruction without releasing its reservation", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const dispatched = deferred<void>();
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(() => {
    dispatched.resolve();
    return new Promise(() => {});
  });
  const fixture = storageFixture(),
    service = await actor(fixture, fetch);
  const first = service.acquireBrowser("example.com", 10_000);
  await dispatched.promise;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await first).toMatchObject({ kind: "failed" });
  const resumed = await actor(fixture, fetch);
  expect(await resumed.acquireBrowser("example.com", 20_000)).toEqual({
    kind: "blocked",
  });
  await resumed.alarm();
  await expect(resumed.destroy()).rejects.toThrow("cannot be erased");
  expect(fixture.storage.deleteAll).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("paces refused provider requests without retrying them", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValue(new Response(null, { status: 429 }));
  const service = await actor(storageFixture(), fetch);
  expect(await service.acquireBrowser("example.com", 10_000)).toMatchObject({
    kind: "response",
    status: 429,
  });
  expect(await service.acquireBrowser("example.com", 10_000)).toEqual({
    kind: "deferred",
    resumeAt: 20_000,
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each(["not-json", "{}"])(
  "retains ambiguous reservations when HTTP 200 cannot identify a session: %s",
  async (body) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response(body));
    const fixture = storageFixture();
    const service = await actor(fixture, fetch);
    expect(await service.acquireBrowser("example.com", 10_000)).toMatchObject({
      kind: "response",
      status: 200,
      body,
    });
    vi.setSystemTime(30_000);
    const resumed = await actor(fixture, fetch);
    expect(await resumed.acquireBrowser("example.com", 40_000)).toEqual({
      kind: "blocked",
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  },
);

it.each(["stalled", "rejected", "persistence"] as const)(
  "preserves HTTP 429 through %s cancellation or persistence",
  async (failure) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const fixture = storageFixture();
    if (failure === "persistence")
      fixture.storage.put.mockImplementationOnce(async () => {
        // Persist the reservation using the fixture's normal implementation.
        await fixture.storage.put("browser-acquisition", {
          pending: true,
          deadline: 10_000,
        });
        fixture.storage.put.mockRejectedValue(new Error("synthetic-secret"));
      });
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(
        new ReadableStream({
          cancel: () =>
            failure === "rejected"
              ? Promise.reject(new Error("synthetic-secret"))
              : new Promise(() => {}),
        }),
        { status: 429 },
      ),
    );
    const service = await actor(fixture, fetch);
    const result = await service.acquireBrowser("example.com", 10_000);
    expect(result).toMatchObject(
      failure === "persistence"
        ? { kind: "failed", httpStatus: 429 }
        : { kind: "response", status: 429 },
    );
    vi.setSystemTime(30_000);
    if (failure === "persistence")
      expect(await service.acquireBrowser("example.com", 40_000)).toEqual({
        kind: "blocked",
      });
    expect(fetch).toHaveBeenCalledTimes(1);
  },
);
