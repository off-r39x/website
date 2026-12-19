// PR-B C1 (TC-OBS-SEC-013-001): the readiness failure records and their schema (SPEC-160 v2.8.0 section 22.3
// OBS-SEC-013, section 9.1, section 59 item 74, OBS-COR-002, OBS-LOG-002, SEC-DB-005, TST-OBS-001).
//
// (a) the classification table that packages/db/src/readiness.ts exports equals the section 22.3 table typed here by
// hand; (b) readinessFailureRecord (packages/observability) builds the record of each item; (c) the logger refuses a
// readiness record that breaks the section's shape and writes nothing; (d) a readiness check that throws is recorded
// as UNEXPECTED_INTERNAL_ERROR without the message or the SQL. Synthetic data only.
//
// Written before the implementation. The interfaces this file fixes, for the implementation to match:
//   - `@off-r39x/observability` exports `readinessFailureRecord(item)` with item =
//       { event: "security"; control: "security_configuration" | "rate_limit"; errorCode: `READINESS_${string}` }
//     | { event: "other"; errorCode: `READINESS_${string}` | "UNEXPECTED_INTERNAL_ERROR" }
//     and a `health.readiness.failed` event name.
//   - `packages/db/src/readiness.ts` exports `READINESS_FAILURE_CLASSIFICATION`, a record keyed by every
//     ReadinessFailure name. Each value is the item above, except `database_unavailable`, whose value is
//     `{ event: "unavailable" }` (it stays `db.availability.failed`, which readinessFailureRecord does not build).
// None of these exist yet, so at run time the imports are undefined and the assertions below fail (this file also
// does not type-check until they exist: an intended failure).
import {
  createLogger,
  type LogEvent,
  type LogSink,
  readinessFailureRecord,
} from "@off-r39x/observability";
import type { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { observeDatabase } from "../../packages/db/src/observability.ts";
import * as readinessModule from "../../packages/db/src/readiness.ts";
import { checkReadiness } from "../../packages/db/src/readiness.ts";

const READINESS_FAILED = "health.readiness.failed";
const FAIL_CLOSED = "security.fail_closed.triggered";
const REQUEST_ID = "00000000-0000-4000-8000-0000000013a1";
const EXECUTION_ID = "00000000-0000-4000-8000-0000000013a2";

type Row =
  | { readonly event: "security"; readonly control: string; readonly errorCode: string }
  | { readonly event: "other"; readonly errorCode: string }
  | { readonly event: "unavailable" };
const security = (errorCode: string): Row => ({
  event: "security",
  control: "security_configuration",
  errorCode,
});
const other = (errorCode: string): Row => ({ event: "other", errorCode });

// SPEC-160 section 22.3, typed by hand (not imported): the 22 readiness failure names and their class.
// - security items: runtime role existence / privilege (SEC-DB-005), and the limited Directory view contract (every
//   service, plan Q2 A); - other: PostgreSQL major, connection budget, deployment marker (named in the section),
//   timezone, extensions, the migration hash / schema items, and an unexpected exception of the check;
// - DB unreachable: db.availability.failed.
const SECTION_22_3: Record<string, Row> = {
  runtime_roles: security("READINESS_RUNTIME_ROLES"),
  runtime_privileges: security("READINESS_RUNTIME_PRIVILEGES"),
  directory_view: security("READINESS_DIRECTORY_VIEW"),
  directory_columns: security("READINESS_DIRECTORY_COLUMNS"),
  directory_mapping_unconfirmed: security("READINESS_DIRECTORY_MAPPING_UNCONFIRMED"),
  directory_source_mapping: security("READINESS_DIRECTORY_SOURCE_MAPPING"),
  directory_source_integrity: security("READINESS_DIRECTORY_SOURCE_INTEGRITY"),
  directory_projection: security("READINESS_DIRECTORY_PROJECTION"),
  directory_owner_source_grants: security("READINESS_DIRECTORY_OWNER_SOURCE_GRANTS"),
  directory_public_grants: security("READINESS_DIRECTORY_PUBLIC_GRANTS"),
  postgres_major: other("READINESS_POSTGRES_MAJOR"),
  connection_budget: other("READINESS_CONNECTION_BUDGET"),
  deployment_marker_invalid: other("READINESS_DEPLOYMENT_MARKER_INVALID"),
  deployment_marker_mismatch: other("READINESS_DEPLOYMENT_MARKER_MISMATCH"),
  timezone: other("READINESS_TIMEZONE"),
  extensions: other("READINESS_EXTENSIONS"),
  migration_hash: other("READINESS_MIGRATION_HASH"),
  release_migration_hash: other("READINESS_RELEASE_MIGRATION_HASH"),
  release_migration_hash_missing: other("READINESS_RELEASE_MIGRATION_HASH_MISSING"),
  release_schema_contract: other("READINESS_RELEASE_SCHEMA_CONTRACT"),
  database_contract_unverified: other("UNEXPECTED_INTERNAL_ERROR"),
  database_unavailable: { event: "unavailable" },
};

function collecting() {
  const lines: string[] = [];
  const logger = createLogger(
    { service: "API", environment: "test", actor_type: "SYSTEM_WORKER" },
    (line) => {
      lines.push(line);
    },
  );
  return { lines, logger };
}
function accept(record: unknown): Record<string, unknown> {
  const { lines, logger } = collecting();
  expect(() => logger.log(record as LogEvent)).not.toThrow();
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0] as string) as Record<string, unknown>;
}
function reject(record: unknown): void {
  const { lines, logger } = collecting();
  expect(() => logger.log(record as LogEvent)).toThrow("Invalid log record");
  expect(lines).toEqual([]);
}

/** A valid health.readiness.failed record; a rejection below then comes from the field under test. */
const healthReadiness = (extra: Record<string, unknown> = {}) => ({
  event_name: READINESS_FAILED,
  level: "ERROR",
  result: "FAILED",
  is_retry: false,
  failure_class: null,
  error_code: "READINESS_TIMEZONE",
  // SPEC-160 v2.12.0 section 19.2 / OBS-COR-012 (PR-B3): a readiness record is process-level, actor_ref null is required.
  actor_ref: null,
  ...extra,
});
/** A valid readiness record of the security.fail_closed.triggered event. */
const securityReadiness = (extra: Record<string, unknown> = {}) => ({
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

describe("TC-OBS-SEC-013-001 readiness failure classification (OBS-SEC-013, SPEC-160 section 22.3, SEC-DB-005)", () => {
  it("TC-OBS-SEC-013-001 (a) the exported classification covers the 22 failure names and equals section 22.3", () => {
    const table = (readinessModule as Record<string, unknown>).READINESS_FAILURE_CLASSIFICATION as
      | Record<string, Row>
      | undefined;
    expect(table, "readiness.ts exports READINESS_FAILURE_CLASSIFICATION").toBeDefined();
    expect(Object.keys(table ?? {}).sort()).toEqual(Object.keys(SECTION_22_3).sort());
    expect(Object.keys(SECTION_22_3)).toHaveLength(22);
    for (const [name, expected] of Object.entries(SECTION_22_3))
      expect(table?.[name], name).toEqual(expected);
  });

  it("TC-OBS-SEC-013-001 (b) a security item is security.fail_closed.triggered with READINESS.SECURITY_CONFIGURATION and no execution id", () => {
    expect(readinessFailureRecord, "exported by @off-r39x/observability").toBeTypeOf("function");
    for (const control of ["security_configuration", "rate_limit"] as const) {
      const record = accept(
        readinessFailureRecord({
          event: "security",
          control,
          errorCode: "READINESS_RUNTIME_ROLES",
        }),
      );
      expect(record).toMatchObject({
        event_name: FAIL_CLOSED,
        level: "ERROR",
        result: "FAILED",
        is_retry: false,
        failure_class: "SECURITY_FAILURE",
        control_category: control,
        operation_id: "READINESS.SECURITY_CONFIGURATION",
        error_code: "READINESS_RUNTIME_ROLES",
      });
      expect(record).not.toHaveProperty("operation_execution_id");
      // A readiness item is not an HTTP request (OBS-SEC-013): no request id.
      expect(record.request_id ?? null).toBeNull();
    }
  });

  it("TC-OBS-SEC-013-001 (b) an other item is health.readiness.failed without operation_id and with a null failure_class", () => {
    for (const errorCode of ["READINESS_TIMEZONE", "UNEXPECTED_INTERNAL_ERROR"] as const) {
      const record = accept(readinessFailureRecord({ event: "other", errorCode }));
      expect(record).toMatchObject({
        event_name: READINESS_FAILED,
        level: "ERROR",
        result: "FAILED",
        is_retry: false,
        error_code: errorCode,
      });
      expect(record.failure_class ?? null).toBeNull();
      // OBS-SEC-013 3: none of the section 9.1 internal keys, and no execution id.
      expect(record).not.toHaveProperty("operation_id");
      expect(record).not.toHaveProperty("operation_execution_id");
      expect(record).not.toHaveProperty("control_category");
    }
  });

  it("TC-OBS-SEC-013-001 (c) the accepted baselines of the two events are accepted", () => {
    expect(accept(healthReadiness())).toMatchObject({ event_name: READINESS_FAILED });
    expect(accept(securityReadiness())).toMatchObject({
      operation_id: "READINESS.SECURITY_CONFIGURATION",
    });
    expect(accept(healthReadiness({ error_code: "UNEXPECTED_INTERNAL_ERROR" }))).toMatchObject({
      error_code: "UNEXPECTED_INTERNAL_ERROR",
    });
  });

  it.each([
    ["the readiness internal key", { operation_id: "READINESS.SECURITY_CONFIGURATION" }],
    ["the startup internal key", { operation_id: "STARTUP.SECURITY_CONFIGURATION" }],
    ["the unmatched-route internal key", { operation_id: "HTTP.UNMATCHED_ROUTE" }],
    [
      "an API Operation ID with its execution id",
      { operation_id: "API-PUB-001", operation_execution_id: EXECUTION_ID },
    ],
    ["an operation_execution_id", { operation_execution_id: EXECUTION_ID }],
    ["a WARN level", { level: "WARN" }],
    ["an INFO level", { level: "INFO" }],
    ["a REJECTED result", { result: "REJECTED" }],
    ["a SUCCESS result", { result: "SUCCESS" }],
    ["an error_code without the READINESS_ prefix (TIMEZONE)", { error_code: "TIMEZONE" }],
    ["a lower-case error_code", { error_code: "readiness_timezone" }],
    ["a response error_code", { error_code: "TEMPORARY_UNAVAILABLE" }],
    ["a worker host error_code", { error_code: "TICK_FAILED" }],
    ["no error_code", { error_code: undefined }],
  ])("TC-OBS-SEC-013-001 (c) health.readiness.failed with %s is rejected", (_name, extra) => {
    accept(healthReadiness());
    reject(healthReadiness({ request_id: REQUEST_ID, ...extra }));
    reject(healthReadiness(extra));
  });

  it.each([
    ["authentication", { control_category: "authentication" }],
    ["request_origin", { control_category: "request_origin" }],
    ["authorization", { control_category: "authorization" }],
    ["webhook_signature", { control_category: "webhook_signature" }],
    ["a response error_code (TEMPORARY_UNAVAILABLE)", { error_code: "TEMPORARY_UNAVAILABLE" }],
    ["an error_code without the READINESS_ prefix", { error_code: "RUNTIME_ROLES" }],
    ["no error_code", { error_code: undefined }],
    ["an execution id beside the internal key", { operation_execution_id: EXECUTION_ID }],
  ])(
    "TC-OBS-SEC-013-001 (c) READINESS.SECURITY_CONFIGURATION with %s is rejected",
    (_name, extra) => {
      accept(securityReadiness());
      accept(
        securityReadiness({
          control_category: "rate_limit",
          error_code: "READINESS_RATE_LIMIT_STORE",
        }),
      );
      reject(securityReadiness(extra));
    },
  );

  it("TC-OBS-SEC-013-001 (c) STARTUP.SECURITY_CONFIGURATION is security_configuration only", () => {
    const startup = (extra: Record<string, unknown> = {}) => ({
      event_name: FAIL_CLOSED,
      level: "ERROR",
      result: "FAILED",
      is_retry: false,
      failure_class: "SECURITY_FAILURE",
      control_category: "security_configuration",
      operation_id: "STARTUP.SECURITY_CONFIGURATION",
      ...extra,
    });
    accept(startup());
    for (const control of ["rate_limit", "authentication", "request_origin", "qr_key"])
      reject(startup({ control_category: control }));
  });

  it("TC-OBS-SEC-013-001 (d) a check that throws is UNEXPECTED_INTERNAL_ERROR: one health.readiness.failed, no message and no SQL", async () => {
    const { lines, logger } = collecting();
    const sql: string[] = [];
    const client = {
      query: async (text: unknown) => {
        sql.push(typeof text === "string" ? text : String((text as { text?: string }).text));
        throw new Error("Synthetic failure of the readiness query");
      },
      release: () => {},
    };
    const pool = { connect: async () => client } as unknown as Pool;
    observeDatabase(pool, logger);
    const mapping = {
      deploymentConfirmed: true as const,
      providerSchemaVersion: "synthetic-test-v1",
      schema: "synthetic_provider",
      table: "identities",
      subjectColumn: "subject",
      emailColumn: "current_email",
      verifiedColumn: "verified",
    };

    const mapped = await checkReadiness(pool, {
      environment: "test",
      environmentMarkerSetting: "r39x.environment",
      directoryMapping: mapping,
    });
    // The result itself is unchanged by the observability revision (OBS-SEC-013: classification only).
    expect(mapped).toEqual({ ready: false, failures: ["database_contract_unverified"] });
    expect(sql.length).toBeGreaterThan(0);
    let events = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events.filter((e) => e.event_name === READINESS_FAILED)).toEqual([
      expect.objectContaining({
        level: "ERROR",
        result: "FAILED",
        error_code: "UNEXPECTED_INTERNAL_ERROR",
      }),
    ]);
    expect(events.filter((e) => e.event_name === FAIL_CLOSED)).toEqual([]);

    // Without a Directory mapping the unconfirmed mapping is a security item of its own (once), beside the exception.
    lines.length = 0;
    const unmapped = await checkReadiness(pool, {
      environment: "test",
      environmentMarkerSetting: "r39x.environment",
    });
    expect(unmapped.failures).toEqual([
      "directory_mapping_unconfirmed",
      "database_contract_unverified",
    ]);
    events = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events.filter((e) => e.event_name === READINESS_FAILED)).toEqual([
      expect.objectContaining({ error_code: "UNEXPECTED_INTERNAL_ERROR" }),
    ]);
    expect(events.filter((e) => e.event_name === FAIL_CLOSED)).toEqual([
      expect.objectContaining({
        control_category: "security_configuration",
        operation_id: "READINESS.SECURITY_CONFIGURATION",
        error_code: "READINESS_DIRECTORY_MAPPING_UNCONFIRMED",
      }),
    ]);
    // OBS-LOG-002: neither the exception message, the SQL text nor the setting name reaches a log.
    const written = lines.join("\n");
    expect(written).not.toContain("Synthetic");
    expect(written).not.toMatch(/SELECT|current_setting|pg_/i);
    expect(written).not.toContain("r39x.environment");
    for (const event of events) {
      expect(event).not.toHaveProperty("query_name");
      expect(event).not.toHaveProperty("message");
      expect(event).not.toHaveProperty("stack");
    }
  });

  it("TC-OBS-SEC-013-001 (d) a connection that cannot be taken stays db.availability.failed and records no readiness event of the other classes", async () => {
    const { lines, logger } = collecting();
    const pool = {
      connect: async () => {
        throw new Error("Synthetic connection refusal");
      },
    } as unknown as Pool;
    observeDatabase(pool, logger);
    const result = await checkReadiness(pool, {
      environment: "test",
      environmentMarkerSetting: "r39x.environment",
      directoryMapping: {
        deploymentConfirmed: true,
        providerSchemaVersion: "synthetic-test-v1",
        schema: "synthetic_provider",
        table: "identities",
        subjectColumn: "subject",
        emailColumn: "current_email",
        verifiedColumn: "verified",
      },
    });
    expect(result).toEqual({ ready: false, failures: ["database_unavailable"] });
    const events = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events.map((e) => e.event_name)).toEqual(["db.availability.failed"]);
    expect(lines.join("\n")).not.toContain("Synthetic");
  });
});

describe("TC-OBS-SEC-013-001 the sink sees only what the schema allows (TST-OBS-001)", () => {
  it("TC-OBS-SEC-013-001 a readiness record never reaches a sink when it is refused", () => {
    const received: string[] = [];
    const sink: LogSink = (line) => {
      received.push(line);
    };
    const logger = createLogger(
      { service: "API", environment: "test", actor_type: "SYSTEM_WORKER" },
      sink,
    );
    expect(() => logger.log(healthReadiness() as unknown as LogEvent)).not.toThrow();
    expect(() =>
      logger.log(healthReadiness({ error_code: "TIMEZONE" }) as unknown as LogEvent),
    ).toThrow("Invalid log record");
    expect(received).toHaveLength(1);
  });
});
