// PR-B3 T1 (TC-OBS-COR-012-002, TC-OBS-COR-012-003): the section 19.2 process actor of the readiness events
// (SPEC-160 v2.12.0 OBS-COR-012, section 19.2 Process-level events, section 22.3 OBS-SEC-013, section 59 item 76,
// OBS-LOG-002, TST-OBS-001).
//
// A readiness evaluation is a process-level record: it carries an explicit actor_ref null and the actor_type of the
// process logger (API GUEST). TC-OBS-COR-012-002 covers the record builders, the three readiness events of the API
// probe (store, Neon Auth configuration, an exception of the database check) and the logger schema (actor_ref must be
// null on health.readiness.failed and on the READINESS.SECURITY_CONFIGURATION record; db.availability.failed and
// reliability.timeout.occurred are shared with other emitters and are not checked). TC-OBS-COR-012-003 covers
// packages/db: checkReadiness with a fake pool whose connection is refused or whose query throws writes only
// events with actor_ref null (db.availability.failed and the directory_mapping_unconfirmed record included). A fake
// pool is enough (no SQL runs), so this is a unit case. Synthetic data only.
//
// Written before the implementation: readinessFailureRecord and packages/db/src/readiness.ts write no actor_ref yet,
// and the logger does not require it, so the actor_ref assertions fail.
import { checkReadiness } from "@off-r39x/db";
import {
  createLogger,
  type LogEvent,
  readinessFailureRecord,
  workerHostFailureRecord,
} from "@off-r39x/observability";
import type { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serve } from "../../apps/api/node_modules/@hono/node-server";
import { bootstrap } from "../../apps/api/src/bootstrap/index.ts";
import { observeDatabase } from "../../packages/db/src/observability.ts";
import { checkReadiness as realCheckReadiness } from "../../packages/db/src/readiness.ts";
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
  vi.mocked(serve).mockClear();
});

type Json = Record<string, unknown>;
const parse = (lines: readonly string[]) => lines.map((line) => JSON.parse(line) as Json);

describe("TC-OBS-COR-012-002 readiness records carry the section 19.2 process actor (OBS-COR-012)", () => {
  it("TC-OBS-COR-012-002 (a) both readinessFailureRecord results and the Worker READINESS_EXCEPTION have an explicit actor_ref null", () => {
    const records: Json[] = [
      readinessFailureRecord({
        event: "security",
        control: "security_configuration",
        errorCode: "READINESS_RUNTIME_ROLES",
      }),
      readinessFailureRecord({
        event: "security",
        control: "rate_limit",
        errorCode: "READINESS_RATE_LIMIT_STORE",
      }),
      readinessFailureRecord({ event: "other", errorCode: "READINESS_TIMEZONE" }),
      readinessFailureRecord({ event: "other", errorCode: "UNEXPECTED_INTERNAL_ERROR" }),
      workerHostFailureRecord({ kind: "READINESS_EXCEPTION" }),
    ] as Json[];
    for (const record of records) {
      expect("actor_ref" in record, String(record.event_name)).toBe(true);
      expect(record.actor_ref).toBeNull();
      expect("actor_type" in record).toBe(false);
    }
  });

  async function start(options: { neonAuth?: boolean; storeFault?: boolean }) {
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
    await runtime.readinessProbe.probeNow();
    await runtime.close();
    return parse(lines).filter(
      (record) => record.event_name === FAIL_CLOSED || record.event_name === READINESS_FAILED,
    );
  }

  it("TC-OBS-COR-012-002 (b) the three API readiness events (store, Neon Auth configuration, check exception) are GUEST / API with actor_ref null", async () => {
    const store = await start({ storeFault: true });
    const neon = await start({ neonAuth: false });
    vi.mocked(checkReadiness).mockRejectedValue(new Error("Synthetic readiness query failure"));
    const exception = await start({});
    expect(store.map((r) => r.error_code)).toEqual(["READINESS_RATE_LIMIT_STORE"]);
    expect(neon.map((r) => r.error_code)).toEqual(["READINESS_NEON_AUTH_CONFIGURATION"]);
    expect(exception.map((r) => r.error_code)).toEqual(["UNEXPECTED_INTERNAL_ERROR"]);
    for (const record of [...store, ...neon, ...exception]) {
      const name = String(record.error_code);
      expect(record.service, name).toBe("API");
      expect(record.actor_type, name).toBe("GUEST");
      expect("actor_ref" in record, `${name} actor_ref key`).toBe(true);
      expect(record.actor_ref, name).toBeNull();
    }
  });

  function collecting() {
    const lines: string[] = [];
    const logger = createLogger(
      { service: "API", environment: "test", actor_type: "GUEST" },
      (line) => {
        lines.push(line);
      },
    );
    return { lines, logger };
  }
  const healthReadiness = (extra: Json = {}) => ({
    event_name: READINESS_FAILED,
    level: "ERROR",
    result: "FAILED",
    is_retry: false,
    failure_class: null,
    error_code: "READINESS_TIMEZONE",
    actor_ref: null,
    ...extra,
  });
  const securityReadiness = (extra: Json = {}) => ({
    event_name: FAIL_CLOSED,
    level: "ERROR",
    result: "FAILED",
    is_retry: false,
    failure_class: "SECURITY_FAILURE",
    control_category: "security_configuration",
    operation_id: "READINESS.SECURITY_CONFIGURATION",
    error_code: "READINESS_RUNTIME_ROLES",
    actor_ref: null,
    ...extra,
  });
  const without = (record: Json, key: string): Json => {
    const copy = { ...record };
    delete copy[key];
    return copy;
  };
  function accepted(record: unknown): boolean {
    const { lines, logger } = collecting();
    try {
      logger.log(record as LogEvent);
    } catch (error) {
      expect((error as Error).message).toBe("Invalid log record");
      expect(lines).toEqual([]);
      return false;
    }
    expect(lines).toHaveLength(1);
    return true;
  }

  it("TC-OBS-COR-012-002 (c) health.readiness.failed and the READINESS security record require actor_ref null (absent and string are rejected)", () => {
    for (const valid of [healthReadiness(), securityReadiness()]) {
      expect(accepted(valid), String(valid.event_name)).toBe(true);
      expect(accepted(without(valid, "actor_ref")), `${valid.event_name} absent`).toBe(false);
      expect(accepted({ ...valid, actor_ref: "api" }), `${valid.event_name} string`).toBe(false);
    }
    expect(
      accepted(
        securityReadiness({
          control_category: "rate_limit",
          error_code: "READINESS_RATE_LIMIT_STORE",
        }),
      ),
    ).toBe(true);
    expect(accepted(healthReadiness({ error_code: "UNEXPECTED_INTERNAL_ERROR" }))).toBe(true);
  });

  it("TC-OBS-COR-012-002 (c) db.availability.failed and reliability.timeout.occurred without actor_ref are still accepted (shared with other emitters)", () => {
    expect(
      accepted({
        event_name: "db.availability.failed",
        level: "ERROR",
        result: "FAILED",
        is_retry: false,
        failure_class: null,
      }),
    ).toBe(true);
    expect(
      accepted({
        event_name: "reliability.timeout.occurred",
        level: "ERROR",
        result: "FAILED",
        is_retry: false,
        failure_class: null,
        duration_ms: 15_000,
      }),
    ).toBe(true);
  });
});

describe("TC-OBS-COR-012-003 packages/db readiness events carry the section 19.2 process actor (OBS-COR-012, OBS-SEC-013)", () => {
  const mapping = {
    deploymentConfirmed: true as const,
    providerSchemaVersion: "synthetic-test-v1",
    schema: "synthetic_provider",
    table: "identities",
    subjectColumn: "subject",
    emailColumn: "current_email",
    verifiedColumn: "verified",
  };
  function observed(pool: Pool) {
    const lines: string[] = [];
    const logger = createLogger(
      { service: "API", environment: "test", actor_type: "GUEST" },
      (line) => {
        lines.push(line);
      },
    );
    observeDatabase(pool, logger);
    return lines;
  }

  it("TC-OBS-COR-012-003 a refused connection is one db.availability.failed with actor_ref null and the logger's actor_type", async () => {
    const pool = {
      connect: async () => {
        throw new Error("Synthetic connection refusal");
      },
    } as unknown as Pool;
    const lines = observed(pool);
    const result = await realCheckReadiness(pool, {
      environment: "test",
      environmentMarkerSetting: "r39x.environment",
      directoryMapping: mapping,
    });
    expect(result).toEqual({ ready: false, failures: ["database_unavailable"] });
    const records = parse(lines);
    expect(records.map((r) => r.event_name)).toEqual(["db.availability.failed"]);
    for (const record of records) {
      expect(record.actor_type).toBe("GUEST");
      expect("actor_ref" in record, "actor_ref key").toBe(true);
      expect(record.actor_ref).toBeNull();
    }
  });

  it("TC-OBS-COR-012-003 a query that throws and an unconfirmed Directory mapping write health.readiness.failed and the READINESS security record with actor_ref null", async () => {
    const pool = {
      connect: async () => ({
        query: async () => {
          throw new Error("Synthetic failure of the readiness query");
        },
        release: () => {},
      }),
    } as unknown as Pool;
    const lines = observed(pool);
    const result = await realCheckReadiness(pool, {
      environment: "test",
      environmentMarkerSetting: "r39x.environment",
    });
    expect(result.failures).toEqual([
      "directory_mapping_unconfirmed",
      "database_contract_unverified",
    ]);
    const records = parse(lines);
    expect(records.map((r) => r.event_name).sort()).toEqual([READINESS_FAILED, FAIL_CLOSED]);
    for (const record of records) {
      expect(record.actor_type, String(record.event_name)).toBe("GUEST");
      expect("actor_ref" in record, `${record.event_name} actor_ref key`).toBe(true);
      expect(record.actor_ref, String(record.event_name)).toBeNull();
    }
    expect(lines.join("\n")).not.toContain("Synthetic");
  });
});
