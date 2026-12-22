// PR-B C3 (TC-OBS-SEC-013-002, G3 / G7): the readiness failure events of packages/db on a real PostgreSQL 17
// (SPEC-160 v2.8.0 section 22.3 OBS-SEC-013, SPEC-180 section 40 / INF-HLT-002 / INF-HLT-006, SEC-DB-005, section 59
// item 74). A readiness evaluation records every failing item exactly once, by the section 22.3 class: a security
// item as security.fail_closed.triggered (control_category security_configuration, READINESS.SECURITY_CONFIGURATION),
// every other item as health.readiness.failed, DB unavailability as db.availability.failed; the item is the READINESS_*
// error_code. The verdict (`ready`, `failures`) is the same as before the revision. The logger is the real logger
// (createLogger), so a record the schema refuses is a failure of the case. Real PostgreSQL 17 (TST-GEN-004,
// TST-DB-001), one isolated database per file (harness/db/isolated-database.ts); every fault is a reversible
// statement inside a transaction of the single connection. Synthetic data only.
//
// Written before the implementation: until packages/db classifies the items, a security item still carries only a
// query_name, an "other" item is still a security.fail_closed.triggered, and the cases that expect the new events fail.
import { createLogger, type LogEvent } from "@off-r39x/observability";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { INTERVAL_STYLE_OPTION } from "../../packages/db/src/database.ts";
import {
  checkReadiness,
  computeMigrationSetHash,
  type ReadinessExpectations,
} from "../../packages/db/src/index.ts";
import { observeDatabase } from "../../packages/db/src/observability.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { testSessionOptions } from "../harness/db/session-options.ts";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Real PG17 requires TEST_DATABASE_URL");

const FAIL_CLOSED = "security.fail_closed.triggered";
const READINESS_FAILED = "health.readiness.failed";
const UTC_OPTIONS = testSessionOptions("-c timezone=UTC", INTERVAL_STYLE_OPTION);

let expected: ReadinessExpectations;
const pools: Pool[] = [];

/** A single-connection pool (so a transaction and a SET reach the connection readiness uses). */
async function connect(options = UTC_OPTIONS): Promise<Pool> {
  const pool = new Pool({ connectionString: url, max: 1, options });
  // pool.end() resolves before the server has closed the session, so the harness's DROP DATABASE
  // ... WITH (FORCE) can still terminate it (57P01); without a listener that error is uncaught.
  pool.on("error", () => undefined);
  pools.push(pool);
  await pool.query("SET r39x.environment='test'");
  return pool;
}
/** Records the pool's readiness events through the real log schema. */
function record(pool: Pool): { lines: string[]; events: () => Record<string, unknown>[] } {
  const lines: string[] = [];
  const logger = createLogger(
    { service: "API", environment: "test", actor_type: "SYSTEM_WORKER" },
    (line) => {
      lines.push(line);
    },
  );
  observeDatabase(pool, logger as { log(event: LogEvent): void });
  return { lines, events: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>) };
}
const security = (events: Record<string, unknown>[]) =>
  events.filter((event) => event.event_name === FAIL_CLOSED);
const other = (events: Record<string, unknown>[]) =>
  events.filter((event) => event.event_name === READINESS_FAILED);
const codes = (events: Record<string, unknown>[]) => events.map((event) => event.error_code);

/** The shape of a security readiness item (OBS-SEC-013 2, OBS-SEC-011 3). */
const SECURITY_ITEM = {
  event_name: FAIL_CLOSED,
  level: "ERROR",
  result: "FAILED",
  is_retry: false,
  failure_class: "SECURITY_FAILURE",
  control_category: "security_configuration",
  operation_id: "READINESS.SECURITY_CONFIGURATION",
  // SPEC-160 v2.12.0 section 19.2 / OBS-COR-012 (PR-B3): a readiness evaluation is process-level.
  actor_ref: null,
};
/** The shape of an other readiness item (OBS-SEC-013 3): no operation_id, null failure_class. */
const OTHER_ITEM = {
  event_name: READINESS_FAILED,
  level: "ERROR",
  result: "FAILED",
  is_retry: false,
  actor_ref: null,
};
function expectSecurityItem(event: Record<string, unknown> | undefined, errorCode: string): void {
  expect(event).toMatchObject({ ...SECURITY_ITEM, error_code: errorCode });
  expect(event).not.toHaveProperty("operation_execution_id");
  // The item is the error_code only (plan D-3): no second representation.
  expect(event).not.toHaveProperty("query_name");
}
function expectOtherItem(event: Record<string, unknown> | undefined, errorCode: string): void {
  expect(event).toMatchObject({ ...OTHER_ITEM, error_code: errorCode });
  expect(event?.failure_class ?? null).toBeNull();
  for (const key of ["operation_id", "operation_execution_id", "control_category", "query_name"])
    expect(event, key).not.toHaveProperty(key);
}
function expectNothingSensitive(lines: readonly string[]): void {
  const written = lines.join("\n");
  // OBS-SEC-013 2 / OBS-LOG-002: no setting name, database name, role, SQL text or connection target.
  for (const value of ["r39x.environment", "postgres", "app_api_runtime", "SELECT", "127.0.0.29"])
    expect(written, value).not.toContain(value);
}

beforeAll(async () => {
  const admin = new Client({ connectionString: url });
  await admin.connect();
  try {
    await prepareFoundationDatabase(admin);
    await installSyntheticDirectory(admin);
  } finally {
    await admin.end();
  }
  expected = {
    environment: "test",
    environmentMarkerSetting: "r39x.environment",
    migrationSetHash: await computeMigrationSetHash(),
    directoryMapping: {
      deploymentConfirmed: true as const,
      providerSchemaVersion: "synthetic-test-v1",
      schema: "synthetic_provider",
      table: "identities",
      subjectColumn: "subject",
      emailColumn: "current_email",
      verifiedColumn: "verified",
    },
  };
});
afterAll(async () => {
  await Promise.all(pools.map((pool) => pool.end().catch(() => {})));
});

describe("TC-OBS-SEC-013-002 readiness failure events on PostgreSQL 17 (OBS-SEC-013, SEC-DB-005, INF-HLT-002, INF-HLT-006)", () => {
  it("TC-OBS-SEC-013-002 (a) a database that meets every item is Ready and records no readiness event", async () => {
    const pool = await connect();
    const log = record(pool);
    expect(await checkReadiness(pool, expected)).toEqual({ ready: true, failures: [] });
    expect(log.events()).toEqual([]);
  });

  it("TC-OBS-SEC-013-002 (b) an unconfirmed Directory mapping is one security item and no other event", async () => {
    const pool = await connect();
    const log = record(pool);
    const { directoryMapping: _mapping, ...withoutMapping } = expected;
    const result = await checkReadiness(pool, withoutMapping);
    expect(result).toEqual({ ready: false, failures: ["directory_mapping_unconfirmed"] });
    expect(log.events()).toHaveLength(1);
    expectSecurityItem(security(log.events())[0], "READINESS_DIRECTORY_MAPPING_UNCONFIRMED");
    expect(other(log.events())).toEqual([]);
    expectNothingSensitive(log.lines);
  });

  it("TC-OBS-SEC-013-002 (c) a missing release migration hash is one health.readiness.failed and no security event", async () => {
    const pool = await connect();
    const log = record(pool);
    const { migrationSetHash: _hash, ...withoutHash } = expected;
    const result = await checkReadiness(pool, withoutHash);
    expect(result).toEqual({ ready: false, failures: ["release_migration_hash_missing"] });
    expect(log.events()).toHaveLength(1);
    expectOtherItem(other(log.events())[0], "READINESS_RELEASE_MIGRATION_HASH_MISSING");
    expect(security(log.events())).toEqual([]);
    expectNothingSensitive(log.lines);
  });

  it("TC-OBS-SEC-013-002 (d) a connection whose TimeZone is not UTC is one health.readiness.failed READINESS_TIMEZONE", async () => {
    const pool = await connect(testSessionOptions("-c timezone=Asia/Tokyo", INTERVAL_STYLE_OPTION));
    const log = record(pool);
    const result = await checkReadiness(pool, expected);
    expect(result).toEqual({ ready: false, failures: ["timezone"] });
    expect(log.events()).toHaveLength(1);
    expectOtherItem(other(log.events())[0], "READINESS_TIMEZONE");
    expect(security(log.events())).toEqual([]);
    expectNothingSensitive(log.lines);
  });

  it("TC-OBS-SEC-013-002 (e) a runtime role that may create in the app schema is one security item, not one per role (SEC-DB-005)", async () => {
    const pool = await connect();
    const log = record(pool);
    await pool.query("BEGIN");
    try {
      // Granted through the parent role, so all three runtime roles inherit it and the check fails three times.
      await pool.query("GRANT CREATE ON SCHEMA app TO app_runtime");
      const result = await checkReadiness(pool, expected);
      expect(result.ready).toBe(false);
      expect(
        result.failures.filter((name) => name === "runtime_privileges").length,
      ).toBeGreaterThan(1);
    } finally {
      await pool.query("ROLLBACK");
    }
    const events = log.events();
    expect(codes(security(events))).toEqual(["READINESS_RUNTIME_PRIVILEGES"]);
    expectSecurityItem(security(events)[0], "READINESS_RUNTIME_PRIVILEGES");
    expect(other(events)).toEqual([]);
    expectNothingSensitive(log.lines);
    // The same database is Ready again after the rollback and records nothing more.
    log.lines.length = 0;
    expect(await checkReadiness(pool, expected)).toEqual({ ready: true, failures: [] });
    expect(log.events()).toEqual([]);
  });

  it("TC-OBS-SEC-013-002 (e) a Directory item is a security item whichever service evaluates it (a PUBLIC grant on the Directory view)", async () => {
    const pool = await connect();
    const log = record(pool);
    await pool.query("BEGIN");
    try {
      await pool.query("GRANT SELECT ON auth_read.identity_directory TO PUBLIC");
      const result = await checkReadiness(pool, expected);
      expect(result.failures).toContain("directory_public_grants");
    } finally {
      await pool.query("ROLLBACK");
    }
    const events = log.events();
    expect(codes(security(events))).toContain("READINESS_DIRECTORY_PUBLIC_GRANTS");
    for (const event of security(events)) expectSecurityItem(event, event.error_code as string);
    expect(codes(other(events))).not.toContain("READINESS_DIRECTORY_PUBLIC_GRANTS");
    // Every item appears once (no duplicates in one evaluation).
    expect(new Set(codes(events)).size).toBe(events.length);
    expectNothingSensitive(log.lines);
  });

  it.each([
    [
      "an environment marker that does not match",
      { expectedEnvironmentMarker: "production" },
      "deployment_marker_mismatch",
      "READINESS_DEPLOYMENT_MARKER_MISMATCH",
    ],
    [
      "an environment marker setting that is not a valid setting name",
      { environmentMarkerSetting: "invalid setting" },
      "deployment_marker_invalid",
      "READINESS_DEPLOYMENT_MARKER_INVALID",
    ],
    [
      "a connection budget above what the server allows",
      { connectionBudget: 1_000_000 },
      "connection_budget",
      "READINESS_CONNECTION_BUDGET",
    ],
  ])(
    'TC-OBS-SEC-013-002 (f) %s is one health.readiness.failed (section 22.3 "other", plan Q2 A)',
    async (_name, change, failure, errorCode) => {
      const pool = await connect();
      const log = record(pool);
      const result = await checkReadiness(pool, { ...expected, ...change });
      expect(result).toEqual({ ready: false, failures: [failure] });
      expect(log.events()).toHaveLength(1);
      expectOtherItem(other(log.events())[0], errorCode);
      expect(security(log.events())).toEqual([]);
      expectNothingSensitive(log.lines);
    },
  );

  it("TC-OBS-SEC-013-002 (g) the same failure evaluated twice is recorded twice, once per evaluation", async () => {
    const pool = await connect();
    const log = record(pool);
    const { migrationSetHash: _hash, ...withoutHash } = expected;
    await checkReadiness(pool, withoutHash);
    await checkReadiness(pool, withoutHash);
    expect(codes(log.events())).toEqual([
      "READINESS_RELEASE_MIGRATION_HASH_MISSING",
      "READINESS_RELEASE_MIGRATION_HASH_MISSING",
    ]);
    expect(other(log.events())).toHaveLength(2);
    expectNothingSensitive(log.lines);
  });

  it("TC-OBS-SEC-013-002 (g) two failing items of one evaluation are recorded once each, each in its class", async () => {
    const pool = await connect();
    const log = record(pool);
    const { directoryMapping: _mapping, migrationSetHash: _hash, ...bare } = expected;
    const result = await checkReadiness(pool, bare);
    expect([...result.failures].sort()).toEqual([
      "directory_mapping_unconfirmed",
      "release_migration_hash_missing",
    ]);
    expectSecurityItem(security(log.events())[0], "READINESS_DIRECTORY_MAPPING_UNCONFIRMED");
    expectOtherItem(other(log.events())[0], "READINESS_RELEASE_MIGRATION_HASH_MISSING");
    expect(log.events()).toHaveLength(2);
    expectNothingSensitive(log.lines);
  });

  it("TC-OBS-SEC-013-002 (h) an unreachable database stays db.availability.failed, and no health.readiness.failed or security event follows", async () => {
    const pool = new Pool({ connectionString: url, max: 1 });
    const log = record(pool);
    await pool.end();
    const result = await checkReadiness(pool, expected);
    expect(result).toEqual({ ready: false, failures: ["database_unavailable"] });
    expect(log.events()).toHaveLength(1);
    expect(log.events()[0]).toMatchObject({
      event_name: "db.availability.failed",
      level: "ERROR",
      result: "FAILED",
      failure_class: "TEMPORARY_FAILURE",
      query_name: "readiness.database_unavailable",
      actor_ref: null,
    });
    expect(other(log.events())).toEqual([]);
    expect(security(log.events())).toEqual([]);
    expectNothingSensitive(log.lines);
  });
});
