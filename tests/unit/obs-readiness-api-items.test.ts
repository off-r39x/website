// PR-B C2 (TC-OBS-SEC-013-003): the readiness items of the API process that packages/db does not see (SPEC-160 v2.8.0
// section 22.3 OBS-SEC-013 1, 2, 4, SPEC-180 INF-HLT-002 / INF-HLT-004 / INF-HLT-005, section 59 item 74).
//
// The API's readiness probe (apps/api/src/bootstrap/index.ts) evaluates the rate limit store, the Neon Auth
// configuration and the database check. Each failing item is recorded once per evaluation: the store as
// security.fail_closed.triggered with control_category rate_limit and READINESS_RATE_LIMIT_STORE, the missing Neon Auth
// configuration as security_configuration with READINESS_NEON_AUTH_CONFIGURATION (both under
// READINESS.SECURITY_CONFIGURATION, no execution id), and an exception of the database check as
// health.readiness.failed UNEXPECTED_INTERNAL_ERROR. What the database check returns is recorded by packages/db
// (TC-OBS-SEC-013-002), so a returned failure is not recorded a second time here. The readiness verdict is unchanged.
//
// The database package is stubbed (no database), createApp is the real one, serve is a double (no socket), the store
// is the in-memory store with the FP.RATELIMIT.STORE_UNAVAILABLE fault point, and the logger reaches a recording sink
// through the real log schema (bootstrap's DI-only `logSink` seam). Synthetic data only.
//
// Written before the implementation: bootstrap has no `logSink` seam and records nothing yet, so every case that
// expects an event fails by its assertion (the `logSink` option does not type-check until it exists: an intended failure).
import { checkReadiness } from "@off-r39x/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serve } from "../../apps/api/node_modules/@hono/node-server";
import { bootstrap } from "../../apps/api/src/bootstrap/index.ts";
import { syntheticApiEnv } from "../harness/config/api-env.ts";
import { withFault } from "../harness/rate-limit/faults.ts";
import { createMemoryStore } from "../harness/rate-limit/memory-store.ts";

vi.mock("@off-r39x/db", async (get) => {
  const real = await get<typeof import("@off-r39x/db")>();
  return {
    ...real,
    createDatabase: vi.fn(() => ({ pool: {}, close: vi.fn(async () => {}) })),
    createPrincipalRepository: vi.fn(() => ({})),
    createCurrentProfileRepository: vi.fn(() => ({})),
    createPublicContentRepository: vi.fn(() => ({})),
    createPurchaseEligibilityRepository: vi.fn(() => ({})),
    checkReadiness: vi.fn(async () => ({ ready: true, failures: [] })),
  };
});
// Test-only: makes the real logger refuse the readiness records (schema violation), to exercise emit's catch.
const recordCorruption = vi.hoisted(() => ({ enabled: false, calls: 0 }));
vi.mock("@off-r39x/observability", async (get) => {
  const real = await get<typeof import("@off-r39x/observability")>();
  return {
    ...real,
    readinessFailureRecord: (...args: Parameters<typeof real.readinessFailureRecord>) => {
      const record = real.readinessFailureRecord(...args);
      if (!recordCorruption.enabled) return record;
      recordCorruption.calls += 1;
      return { ...record, level: "NOT_A_LEVEL" } as unknown as typeof record;
    },
  };
});
vi.mock("../../apps/api/node_modules/@hono/node-server", async (get) => {
  const real = await get<typeof import("../../apps/api/node_modules/@hono/node-server")>();
  return {
    ...real,
    serve: vi.fn(() => ({
      listening: true,
      close: vi.fn((done?: (error?: Error) => void) => done?.()),
    })),
  };
});

const FAIL_CLOSED = "security.fail_closed.triggered";
const READINESS_FAILED = "health.readiness.failed";
const NEON_AUTH_BASE_URL = "https://neon.example.test/auth";

beforeEach(() => {
  vi.mocked(checkReadiness).mockReset();
  vi.mocked(checkReadiness).mockResolvedValue({ ready: true, failures: [] });
});
afterEach(() => {
  recordCorruption.enabled = false;
  vi.mocked(serve).mockClear();
});

/** Starts the API process pieces (no socket) and lets the first probe, which bootstrap starts, finish. */
async function start(options: { readonly neonAuth?: boolean; readonly storeFault?: boolean }) {
  const lines: string[] = [];
  const store = withFault(createMemoryStore());
  if (options.storeFault) store.inject("FP.RATELIMIT.STORE_UNAVAILABLE");
  const runtime = bootstrap(
    syntheticApiEnv(options.neonAuth === false ? {} : { NEON_AUTH_BASE_URL }),
    {
      rateLimitStore: store,
      logSink: (line: string) => {
        lines.push(line);
      },
    },
  );
  // bootstrap starts one probe at once; probeNow joins it, so this waits for that first evaluation.
  await runtime.readinessProbe.probeNow();
  const records = () =>
    lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter(
        (record) => record.event_name === FAIL_CLOSED || record.event_name === READINESS_FAILED,
      );
  return { runtime, lines, store, records };
}
type Started = Awaited<ReturnType<typeof start>>;
const finish = async (started: Started) => {
  await started.runtime.close();
};

const SECURITY_READINESS = {
  event_name: FAIL_CLOSED,
  level: "ERROR",
  result: "FAILED",
  is_retry: false,
  failure_class: "SECURITY_FAILURE",
  operation_id: "READINESS.SECURITY_CONFIGURATION",
} as const;

function expectNoSecretsOrCauses(started: Started): void {
  const written = started.lines.join("\n");
  // OBS-SEC-013 2 / OBS-LOG-002: no exception message, no connection target, no setting or Secret name.
  for (const value of [
    "Synthetic",
    "neon.example.test",
    "db.example.test",
    "redis://",
    "RATE_LIMIT_REDIS_URL",
    "RATE_LIMIT_HMAC",
    "NEON_AUTH_BASE_URL",
  ])
    expect(written, value).not.toContain(value);
  for (const record of started.records()) {
    expect(record).not.toHaveProperty("operation_execution_id");
    expect(record).not.toHaveProperty("message");
    expect(record).not.toHaveProperty("stack");
  }
}

describe("TC-OBS-SEC-013-003 API readiness items (OBS-SEC-013, INF-HLT-002, INF-HLT-004, INF-HLT-005)", () => {
  it("TC-OBS-SEC-013-003 (a) a rate limit store that cannot be reached is one rate_limit READINESS_RATE_LIMIT_STORE event; the verdict is not ready", async () => {
    const started = await start({ storeFault: true });
    try {
      expect(started.records()).toEqual([
        expect.objectContaining({
          ...SECURITY_READINESS,
          control_category: "rate_limit",
          error_code: "READINESS_RATE_LIMIT_STORE",
        }),
      ]);
      expect(started.runtime.readinessProbe.isReady()).toBe(false);
      expectNoSecretsOrCauses(started);
    } finally {
      await finish(started);
    }
  });

  it("TC-OBS-SEC-013-003 (b) a missing Neon Auth configuration is one security_configuration READINESS_NEON_AUTH_CONFIGURATION event; the verdict is not ready", async () => {
    const started = await start({ neonAuth: false });
    try {
      expect(started.records()).toEqual([
        expect.objectContaining({
          ...SECURITY_READINESS,
          control_category: "security_configuration",
          error_code: "READINESS_NEON_AUTH_CONFIGURATION",
        }),
      ]);
      expect(started.runtime.readinessProbe.isReady()).toBe(false);
      expectNoSecretsOrCauses(started);
    } finally {
      await finish(started);
    }
  });

  it("TC-OBS-SEC-013-003 (c) an exception of the database check is one health.readiness.failed UNEXPECTED_INTERNAL_ERROR event with no operation and no message", async () => {
    vi.mocked(checkReadiness).mockRejectedValue(new Error("Synthetic readiness query failure"));
    const started = await start({});
    try {
      expect(started.records()).toEqual([
        expect.objectContaining({
          event_name: READINESS_FAILED,
          level: "ERROR",
          result: "FAILED",
          is_retry: false,
          error_code: "UNEXPECTED_INTERNAL_ERROR",
        }),
      ]);
      expect(started.records()[0]).not.toHaveProperty("operation_id");
      expect(started.records()[0]).not.toHaveProperty("control_category");
      expect(started.runtime.readinessProbe.isReady()).toBe(false);
      expectNoSecretsOrCauses(started);
    } finally {
      await finish(started);
    }
  });

  it("TC-OBS-SEC-013-003 (d) every item passing records nothing and the verdict is ready", async () => {
    const started = await start({});
    try {
      expect(started.records()).toEqual([]);
      expect(started.runtime.readinessProbe.isReady()).toBe(true);
    } finally {
      await finish(started);
    }
  });

  it("TC-OBS-SEC-013-003 (e) each evaluation records a failing item once more (two evaluations, two events)", async () => {
    const started = await start({ storeFault: true });
    try {
      expect(started.records()).toHaveLength(1);
      await started.runtime.readinessProbe.probeNow();
      const records = started.records();
      expect(records).toHaveLength(2);
      for (const record of records)
        expect(record).toMatchObject({
          control_category: "rate_limit",
          error_code: "READINESS_RATE_LIMIT_STORE",
        });
      // A recovered store stops the events (and the verdict follows).
      started.store.inject(undefined);
      await started.runtime.readinessProbe.probeNow();
      expect(started.records()).toHaveLength(2);
      expect(started.runtime.readinessProbe.isReady()).toBe(true);
    } finally {
      await finish(started);
    }
  });

  it("TC-OBS-SEC-013-003 (f) two failing items of one evaluation are recorded once each, and a failure the database check returns is not recorded again here", async () => {
    vi.mocked(checkReadiness).mockResolvedValue({ ready: false, failures: ["timezone"] });
    const started = await start({ neonAuth: false, storeFault: true });
    try {
      const records = started.records();
      expect(records.map((record) => record.error_code).sort()).toEqual([
        "READINESS_NEON_AUTH_CONFIGURATION",
        "READINESS_RATE_LIMIT_STORE",
      ]);
      expect(records.map((record) => record.event_name)).toEqual([FAIL_CLOSED, FAIL_CLOSED]);
      expect(started.runtime.readinessProbe.isReady()).toBe(false);
      expectNoSecretsOrCauses(started);
    } finally {
      await finish(started);
    }
  });

  it("TC-OBS-SEC-013-003 (g) a logger that throws on an event does not change readiness: probeNow resolves, the verdict stays not ready and follows the recovery", async () => {
    // The emit path runs (store fault + no Neon Auth configuration), and the real logger refuses every record
    // (Invalid log record), so emit's try/catch is exercised. No production seam is added: the record builder is
    // replaced at the module boundary.
    recordCorruption.enabled = true;
    const lines: string[] = [];
    const store = withFault(createMemoryStore());
    store.inject("FP.RATELIMIT.STORE_UNAVAILABLE");
    const runtime = bootstrap(syntheticApiEnv({}), {
      rateLimitStore: store,
      logSink: (line: string) => {
        lines.push(line);
      },
    });
    try {
      recordCorruption.calls = 0;
      await expect(runtime.readinessProbe.probeNow()).resolves.not.toThrow();
      // The failing items reached the emit path and the logger refused them: nothing was written.
      expect(recordCorruption.calls).toBeGreaterThanOrEqual(2);
      expect(lines).toEqual([]);
      expect(runtime.readinessProbe.isReady()).toBe(false);
      // The store recovers; the Neon Auth configuration is still missing, so the verdict stays false until
      // the database check and every item pass (here: the store alone is not enough).
      store.inject(undefined);
      await runtime.readinessProbe.probeNow();
      expect(runtime.readinessProbe.isReady()).toBe(false);
    } finally {
      await runtime.close();
    }
  });

  it("TC-OBS-SEC-013-003 (g2) with a throwing logger and a store fault only, probeNow resolves, isReady is false and becomes true when the fault is removed", async () => {
    recordCorruption.enabled = true;
    const lines: string[] = [];
    const store = withFault(createMemoryStore());
    store.inject("FP.RATELIMIT.STORE_UNAVAILABLE");
    const runtime = bootstrap(syntheticApiEnv({ NEON_AUTH_BASE_URL }), {
      rateLimitStore: store,
      logSink: (line: string) => {
        lines.push(line);
      },
    });
    try {
      recordCorruption.calls = 0;
      await expect(runtime.readinessProbe.probeNow()).resolves.not.toThrow();
      expect(recordCorruption.calls).toBeGreaterThanOrEqual(1);
      expect(lines).toEqual([]);
      expect(runtime.readinessProbe.isReady()).toBe(false);
      store.inject(undefined);
      await runtime.readinessProbe.probeNow();
      expect(runtime.readinessProbe.isReady()).toBe(true);
    } finally {
      await runtime.close();
    }
  });
});
