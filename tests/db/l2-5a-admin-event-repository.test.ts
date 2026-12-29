// PR-L2-5a C1 (TC-API-ADM-CNT-001-004, TC-API-ADM-CNT-002-003, 004, 005, 006, 010 and 011, G3 on a real PostgreSQL 17): the
// Event repository of API-ADM-CNT-001 / 002 (SPEC-110 §46, §41 API-ADM-READ-004, UCR-110-030; SPEC-100 app.events, DB-TIM-003 /
// 004; SPEC-160 §36.1 / §59-78) on the app_api_runtime role (verified TLS). The input names are those of
// tests/harness/api/admin-event-rig.ts. The faults are on the database side only (a REVOKE, a closed port, values written by the
// setup identity); production has no hook. Needs TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without
// them. Synthetic data only. Written before the repository exists: every case fails until PR-L2-5a C3.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import * as contract from "@off-r39x/api-contract";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import { keyDigest, requestDigest } from "../../apps/api/src/api/middleware/idempotency.ts";
import * as dbPackage from "../../packages/db/src/index.ts";
import {
  type AdminEventRowLike,
  EVENT_REF,
  type EventChangesLike,
  type EventRepositoryLike,
  type EventUpdateInputLike,
  KEY,
  OTHER_KEY,
  ref,
} from "../harness/api/admin-event-rig.ts";
import {
  auditCount,
  eventWorld,
  installStatementFault,
  makeEventInvalid,
  otherTables,
  restoreEventTimes,
} from "../harness/db/event-update-faults.ts";
import { prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { seedOwner } from "../harness/db/owner-order-fixtures.ts";
import { insertEvent, resetPublicContent, snapshot } from "../harness/db/public-content-rows.ts";
import { roleAuditRows, roleRecords } from "../harness/db/role-assignment-fixtures.ts";
import { readUpdatedAtMicros, setUpdatedAtMicros } from "../harness/db/updated-at.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 60000 });

let admin: Client;
let runtime: ReturnType<typeof dbPackage.createDatabase>;
let actor: { id: string; ref: string; authSubject: string };

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  const ca = await readFile(caPath as string, "utf8");
  const runtimeUrl = new URL(url as string);
  runtimeUrl.username = "app_api_runtime";
  runtimeUrl.password = "";
  runtimeUrl.search = "";
  runtime = dbPackage.createDatabase({
    connectionString: runtimeUrl.href,
    environment: "test",
    service: "api",
    ca,
  });
  actor = await seedOwner(admin);
});
afterAll(async () => {
  await runtime?.close();
  await admin?.end();
});
beforeEach(async () => {
  await admin.query("DELETE FROM app.idempotency_records");
  await admin.query("DELETE FROM app.audit_events");
  await resetPublicContent(admin);
});

/** The repository on `pool`, looked up by name so that this file compiles before it exists. */
const repositoryOn = (pool: Pool): EventRepositoryLike =>
  (
    dbPackage as unknown as { createEventRepository(pool: Pool): EventRepositoryLike }
  ).createEventRepository(pool);
const repository = () => repositoryOn(runtime.pool);

/** The check the service builds from the response schema. */
const acceptsDetail = (detail: AdminEventRowLike): boolean => {
  const schema = (contract as unknown as Record<string, z.ZodType>).adminEventSchema;
  if (schema === undefined)
    throw new Error("@off-r39x/api-contract does not export adminEventSchema yet");
  return schema.safeParse(detail).success;
};

interface InputOptions {
  key?: string;
  expected?: string;
  accepts?: (detail: AdminEventRowLike) => boolean;
}
const input = (changes: EventChangesLike, options: InputOptions = {}): EventUpdateInputLike => {
  const expected = options.expected;
  return {
    claim: {
      principalProfileRef: actor.ref,
      operationId: "API-ADM-CNT-002",
      keyDigest: keyDigest(options.key ?? KEY),
      requestDigest: requestDigest({
        params: {},
        query: {},
        body: { ...changes, ...(expected ? { expected_updated_at: expected } : {}) },
      }),
    },
    actorProfileRef: actor.ref,
    audit: { requestId: randomUUID(), operationExecutionId: randomUUID() },
    changes,
    ...(expected === undefined ? {} : { expectedUpdatedAt: expected }),
    acceptsDetail: options.accepts ?? acceptsDetail,
  };
};

const seed = (overrides: Partial<Parameters<typeof insertEvent>[1]> = {}) =>
  insertEvent(admin, { ref: EVENT_REF, ...overrides });
const updatedAtMicros = () => readUpdatedAtMicros(admin, "app.events", EVENT_REF);
const setUpdatedAt = (micros: string) => setUpdatedAtMicros(admin, "app.events", EVENT_REF, micros);
const eventRow = async (): Promise<Record<string, unknown>> =>
  (await admin.query("SELECT to_jsonb(e) AS j FROM app.events e")).rows[0].j as Record<
    string,
    unknown
  >;
const OPERATIONS = ["API-ADM-CNT-002"] as const;

async function updated(changes: EventChangesLike, options: InputOptions = {}) {
  const result = await repository().update(input(changes, options));
  expect(result.status).toBe("updated");
  return (result as { event: AdminEventRowLike }).event;
}

describe("TC-API-ADM-CNT-001-004 readForAdmin reads the single Event and writes nothing (API-ADM-CNT-001, API-ADM-READ-002, BR-EVT-001, REL-DB-009)", () => {
  it("TC-API-ADM-CNT-001-004 (a) one Event is found with the eleven items: NULL stays null, the empty string stays empty and updated_at is truncated to the millisecond", async () => {
    await seed({ summary: null, venueName: "", endsAt: null });
    await setUpdatedAt("2026-12-01T01:02:03.123999Z");
    const before = await snapshot(admin);
    const result = await repository().readForAdmin();
    expect(result).toEqual({
      kind: "found",
      event: {
        event_ref: EVENT_REF,
        name: "Synthetic Event 2030",
        summary: null,
        starts_at: "2030-06-15T03:00:00.000Z",
        ends_at: null,
        venue_name: "",
        venue_details: "Synthetic floor 3",
        access_information: "Synthetic access guide",
        participant_notices: "Synthetic notice one\nSynthetic notice two",
        business_timezone: "Asia/Tokyo",
        updated_at: "2026-12-01T01:02:03.123Z",
      },
    });
    expect(await snapshot(admin)).toEqual(before);
  });

  it("TC-API-ADM-CNT-001-004 (b) no Event is `none`, two Events are `multiple` and neither is returned; nothing changes", async () => {
    expect(await repository().readForAdmin()).toEqual({ kind: "none" });
    await seed();
    await insertEvent(admin, { ref: ref(0x5e2), name: "synthetic second event" });
    const before = await snapshot(admin);
    expect(await repository().readForAdmin()).toEqual({ kind: "multiple" });
    expect(await snapshot(admin)).toEqual(before);
    expect(await auditCount(admin)).toBe(0);
  });

  it("TC-API-ADM-CNT-001-004 (c) an unreachable database is `unavailable`, never `none`", async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const pool = new Pool({
      host: "127.0.0.1",
      port,
      user: "app_api_runtime",
      database: "synthetic",
      connectionTimeoutMillis: 500,
    });
    pool.on("error", () => undefined);
    try {
      expect(await repositoryOn(pool).readForAdmin()).toEqual({ kind: "unavailable" });
    } finally {
      await pool.end();
    }
  });
});

describe("TC-API-ADM-CNT-002-003 an update changes only the body's fields, moves updated_at and writes one Audit Event and one replay record (API-ADM-CNT-002, DB-TIM-003 / 004, OBS-AUD-003..007, TST-DB-007, DB-IDM-002, BR-EVT-003 / 004)", () => {
  it("TC-API-ADM-CNT-002-003 (a) the columns not in the body are byte for byte the same, the empty string is stored, updated_at is the transaction timestamp and the Audit Event holds names only", async () => {
    await seed();
    await admin.query(
      "UPDATE app.events SET starts_at = '2030-06-15T03:00:00.123456Z' WHERE public_ref = $1::uuid",
      [EVENT_REF],
    );
    await setUpdatedAt("2026-01-01T00:00:00.123999Z");
    const before = await eventRow();
    const others = await otherTables(admin);
    // The current updated_at at the millisecond the API answers, so the precondition passes.
    const expected = "2026-01-01T00:00:00.123Z";
    const request = input(
      {
        venue_name: null,
        summary: "",
        name: "synthetic-event-marker-new",
        venue_details: "Synthetic floor 3",
      },
      { expected },
    );
    const result = await repository().update(request);
    expect(result).toMatchObject({
      status: "updated",
      event: {
        event_ref: EVENT_REF,
        name: "synthetic-event-marker-new",
        summary: "",
        venue_name: null,
        starts_at: "2030-06-15T03:00:00.123Z",
      },
    });
    const after = await eventRow();
    const rest = (row: Record<string, unknown>) => {
      const { name: _n, summary: _s, venue_name: _v, updated_at: _u, ...kept } = row;
      return kept;
    };
    expect(rest(after)).toEqual(rest(before));
    expect(after).toMatchObject({
      name: "synthetic-event-marker-new",
      summary: "",
      venue_name: null,
    });
    const audits = await roleAuditRows(admin, OPERATIONS);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      audit_event_type: "PRIVILEGED_OPERATION",
      audit_result: "COMMITTED",
      precondition_result: "PASSED",
      actor_type: "ADMINISTRATOR",
      actor_ref: actor.ref,
      effective_role: "ADMINISTRATOR",
      capability: "public_content.manage",
      operation_id: "API-ADM-CNT-002",
      request_id: request.audit.requestId,
      operation_execution_id: request.audit.operationExecutionId,
      target_type: "PUBLIC_CONTENT",
      target_ref: EVENT_REF,
      reason_code: null,
      failure_class: null,
      before_state: null,
      after_state: null,
      changed_fields: ["name", "summary", "venue_name"],
      transport_idempotency_fp: null,
    });
    expect(audits[0]?.safe_change_summary).toEqual({});
    expect(JSON.stringify(audits)).not.toContain("synthetic-event-marker");
    // Every column of the Audit row: expected_updated_at is not copied, in the request's form or in the database's.
    const auditColumns = (await admin.query("SELECT to_jsonb(a) AS j FROM app.audit_events a"))
      .rows;
    expect(auditColumns).toHaveLength(1);
    expect(JSON.stringify(auditColumns)).not.toContain(expected.slice(0, -1));
    const occurred = (
      await admin.query(
        `SELECT to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at FROM app.audit_events`,
      )
    ).rows[0].at as string;
    expect(await updatedAtMicros()).toBe(occurred);
    expect(await roleRecords(admin, "API-ADM-CNT-002")).toEqual([
      expect.objectContaining({
        principal_profile_ref: actor.ref,
        result_ref_type: "EVENT",
        result_refs: [EVENT_REF],
      }),
    ]);
    expect(await otherTables(admin)).toEqual(others);
  });
});

describe("TC-API-ADM-CNT-002-004 refusals change nothing (API-ADM-CNT-002, API-ADM-READ-004, SPEC-110 §50, DB-TIM-004, ck_events_period)", () => {
  async function refuses(
    status: string,
    changes: EventChangesLike,
    options: InputOptions = {},
  ): Promise<void> {
    const before = await eventWorld(admin);
    expect(await repository().update(input(changes, options))).toEqual({ status });
    expect(await eventWorld(admin)).toEqual(before);
  }

  it("TC-API-ADM-CNT-002-004 (a) expected_updated_at matches the column truncated to the millisecond, nothing else; year 0000 is a conflict", async () => {
    await seed();
    await setUpdatedAt("2026-12-01T01:02:03.123999Z");
    for (const expected of [
      "2026-12-01T01:02:03.124Z",
      "2026-12-01T01:02:03.122Z",
      "0000-01-01T00:00:00.000Z",
    ])
      await refuses("conflict", { name: "synthetic changed" }, { expected });
    await updated({ name: "synthetic changed" }, { expected: "2026-12-01T01:02:03.123Z" });
  });

  it("TC-API-ADM-CNT-002-004 (b) without expected_updated_at the update succeeds and null clears a nullable column", async () => {
    await seed();
    const event = await updated({ summary: null, ends_at: null });
    expect(event).toMatchObject({ summary: null, ends_at: null });
    expect(await eventRow()).toMatchObject({ summary: null, ends_at: null });
  });

  it("TC-API-ADM-CNT-002-004 (c) one side of the period against the stored other side is period_violation and writes nothing", async () => {
    await seed();
    await refuses("period_violation", { starts_at: "2030-06-15T09:30:00.000Z" });
    await refuses("period_violation", { starts_at: "2031-01-01T00:00:00.000Z" });
    await refuses("period_violation", { ends_at: "2030-06-15T03:00:00.000Z" });
    expect(await auditCount(admin)).toBe(0);
    await updated({ starts_at: "2030-06-15T09:29:59.999Z" });
  });

  it("TC-API-ADM-CNT-002-004 (d) no Event is `none` and two Events are `multiple`: no row changes, no record and no Audit Event", async () => {
    await refuses("none", { name: "synthetic changed" });
    await seed();
    await insertEvent(admin, { ref: ref(0x5e2), name: "synthetic second event" });
    await refuses("multiple", { name: "synthetic changed" });
    expect(await auditCount(admin)).toBe(0);
    expect(await roleRecords(admin, "API-ADM-CNT-002")).toEqual([]);
  });

  it("TC-API-ADM-CNT-002-004 (e) ck_events_period is the last defence: a direct UPDATE that breaks it is 23514", async () => {
    await seed();
    await admin.query("BEGIN");
    try {
      await expect(admin.query("UPDATE app.events SET starts_at = ends_at")).rejects.toMatchObject({
        code: "23514",
        constraint: "ck_events_period",
      });
    } finally {
      await admin.query("ROLLBACK");
    }
  });
});

describe("TC-API-ADM-CNT-002-010 updated_at advances by one millisecond inside the same millisecond (API-ADM-CNT-002, DB-TIM-004)", () => {
  it("TC-API-ADM-CNT-002-010 a row at a future instant goes .501 then .502, never back to transaction_timestamp(), and the first answer is stale for a third update", async () => {
    await seed();
    await setUpdatedAt("2099-01-01T00:00:00.500000Z");
    const first = await updated({ name: "synthetic first" });
    expect(first.updated_at).toBe("2099-01-01T00:00:00.501Z");
    expect(await updatedAtMicros()).toBe("2099-01-01T00:00:00.501000Z");
    const second = await updated({ name: "synthetic second" }, { key: OTHER_KEY });
    expect(second.updated_at).toBe("2099-01-01T00:00:00.502Z");
    const before = await eventWorld(admin);
    expect(
      await repository().update(
        input(
          { name: "synthetic third" },
          { key: "synthetic-key-0000000003", expected: first.updated_at },
        ),
      ),
    ).toEqual({ status: "conflict" });
    expect(await eventWorld(admin)).toEqual(before);
  });
});

describe("TC-API-ADM-CNT-002-005 an Audit Event that cannot be written rolls the update back (TST-DB-008, TST-OBS-003, OBS-AUD-007, SPEC-160 §36.1, FP.AUDIT.INSERT_FAILURE)", () => {
  async function withoutAuditInsert<T>(work: () => Promise<T>): Promise<T> {
    await admin.query("REVOKE INSERT ON app.audit_events FROM app_api_runtime");
    try {
      return await work();
    } finally {
      await admin.query("GRANT INSERT ON app.audit_events TO app_api_runtime");
    }
  }

  it("TC-API-ADM-CNT-002-005 an update and a NOOP both report audit_write_failed (unexpected, the 42501 of the Audit insert) and leave the Event, updated_at and the records as they were; the same key succeeds afterwards", async () => {
    await seed();
    const before = await eventWorld(admin);
    for (const changes of [{ name: "synthetic changed" }, { name: "Synthetic Event 2030" }]) {
      await withoutAuditInsert(async () => {
        expect(await repository().update(input(changes))).toEqual({
          status: "audit_write_failed",
          failure: "unexpected",
        });
      });
      expect(await eventWorld(admin), changes.name).toEqual(before);
    }
    await updated({ name: "synthetic changed" });
    expect(await roleRecords(admin, "API-ADM-CNT-002")).toHaveLength(1);
  });

  async function withFault<T>(
    fault: Awaited<ReturnType<typeof installStatementFault>>,
    work: () => Promise<T>,
  ): Promise<T> {
    try {
      return await work();
    } finally {
      await fault.remove();
    }
  }

  it("TC-API-ADM-CNT-002-005 (b) an Audit insert that fails with 40001 on every attempt reports audit_write_failed (temporary) once the retries are spent, and nothing is written", async () => {
    await seed();
    const before = await eventWorld(admin);
    const fault = await installStatementFault(
      admin,
      "app.audit_events",
      "BEFORE INSERT",
      "40001",
      "always",
    );
    await withFault(fault, async () => {
      expect(await repository().update(input({ name: "synthetic changed" }))).toEqual({
        status: "audit_write_failed",
        failure: "temporary",
      });
      expect(await fault.raised()).toBeGreaterThan(1);
    });
    expect(await eventWorld(admin)).toEqual(before);
  });

  it("TC-API-ADM-CNT-002-005 (c) an Audit insert that fails with 40001 once and succeeds on the retry is an update with one Audit Event, not an Audit persistence failure", async () => {
    await seed();
    const fault = await installStatementFault(
      admin,
      "app.audit_events",
      "BEFORE INSERT",
      "40001",
      "once",
    );
    await withFault(fault, async () => {
      await updated({ name: "synthetic changed" });
      expect(await fault.raised()).toBe(1);
    });
    expect(await auditCount(admin)).toBe(1);
    expect(await roleRecords(admin, "API-ADM-CNT-002")).toHaveLength(1);
  });

  it("TC-API-ADM-CNT-002-005 (d) when the retry after a failed Audit insert fails before its callback (the connection), the answer is unavailable, not audit_write_failed: only the last failure counts", async () => {
    await seed();
    const before = await eventWorld(admin);
    let connects = 0;
    const flakyPool = {
      connect: async () => {
        connects += 1;
        if (connects === 2)
          throw Object.assign(new Error("synthetic connection refused"), {
            code: "ECONNREFUSED",
          });
        return runtime.pool.connect();
      },
    } as unknown as Pool;
    const fault = await installStatementFault(
      admin,
      "app.audit_events",
      "BEFORE INSERT",
      "40001",
      "once",
    );
    await withFault(fault, async () => {
      expect(await repositoryOn(flakyPool).update(input({ name: "synthetic changed" }))).toEqual({
        status: "unavailable",
      });
      expect(await fault.raised()).toBe(1);
    });
    expect(connects).toBe(2);
    expect(await eventWorld(admin)).toEqual(before);
  });

  it("TC-API-ADM-CNT-002-005 (e) a write after the Audit Event that fails (the idempotency record's UPDATE, P0001) throws as before and is not audit_write_failed; nothing is written", async () => {
    await seed();
    const before = await eventWorld(admin);
    const fault = await installStatementFault(
      admin,
      "app.idempotency_records",
      "BEFORE UPDATE",
      "P0001",
      "always",
    );
    await withFault(fault, async () => {
      await expect(repository().update(input({ name: "synthetic changed" }))).rejects.toMatchObject(
        {
          code: "P0001",
        },
      );
      expect(await fault.raised()).toBe(1);
    });
    expect(await eventWorld(admin)).toEqual(before);
  });
});

describe("TC-API-ADM-CNT-002-006 replay, reuse and NOOP (API-IDM-006 / 007 / 009 / 010, TST-IDM-001 / 004, SPEC-110-46.1-3)", () => {
  it("TC-API-ADM-CNT-002-006 (a) the same key and body is a replay that changes nothing", async () => {
    await seed();
    const request = input({ name: "synthetic first" });
    const first = await repository().update(request);
    const before = await eventWorld(admin);
    const again = await repository().update(input({ name: "synthetic first" }));
    expect(again).toEqual({
      status: "replay",
      event: (first as { event: AdminEventRowLike }).event,
    });
    expect(await eventWorld(admin)).toEqual(before);
  });

  it("TC-API-ADM-CNT-002-006 (b) a replay returns the current values and judges neither expected_updated_at nor the period nor NOOP", async () => {
    await seed();
    const stale = (await repository().readForAdmin()) as { event: AdminEventRowLike };
    const options = { expected: stale.event.updated_at };
    await updated({ ends_at: "2030-06-15T10:00:00.000Z" }, options);
    const current = await updated(
      { starts_at: "2031-01-01T00:00:00.000Z", ends_at: "2031-01-02T00:00:00.000Z" },
      { key: OTHER_KEY },
    );
    const before = await eventWorld(admin);
    expect(
      await repository().update(input({ ends_at: "2030-06-15T10:00:00.000Z" }, options)),
    ).toEqual({ status: "replay", event: current });
    expect(await eventWorld(admin)).toEqual(before);
  });

  it("TC-API-ADM-CNT-002-006 (c) the same key with another body is reused and changes nothing", async () => {
    await seed();
    await updated({ name: "synthetic first" });
    const before = await eventWorld(admin);
    expect(await repository().update(input({ name: "synthetic other" }))).toEqual({
      status: "reused",
    });
    expect(await eventWorld(admin)).toEqual(before);
  });

  it("TC-API-ADM-CNT-002-006 (d) another key with the current values is unchanged: no UPDATE, a NOOP Audit Event with no changed field and one record", async () => {
    await seed();
    await setUpdatedAt("2026-12-01T01:02:03.123999Z");
    const before = await eventRow();
    const result = await repository().update(
      input({ name: "Synthetic Event 2030", starts_at: "2030-06-15T03:00:00.000Z" }),
    );
    expect(result).toMatchObject({
      status: "unchanged",
      event: { updated_at: "2026-12-01T01:02:03.123Z" },
    });
    expect(await eventRow()).toEqual(before);
    const audits = await roleAuditRows(admin, OPERATIONS);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ audit_result: "NOOP", changed_fields: [] });
    expect(await roleRecords(admin, "API-ADM-CNT-002")).toHaveLength(1);
  });

  it("TC-API-ADM-CNT-002-006 (e) a stale expected_updated_at with the current values is a conflict: the precondition comes before NOOP", async () => {
    await seed();
    const before = await eventWorld(admin);
    expect(
      await repository().update(
        input({ name: "Synthetic Event 2030" }, { expected: "2020-01-01T00:00:00.000Z" }),
      ),
    ).toEqual({ status: "conflict" });
    expect(await eventWorld(admin)).toEqual(before);
  });
});

describe("TC-API-ADM-CNT-002-011 a detail the response schema refuses is rolled back before the commit (API-ADM-CNT-002, API-ADM-READ-004, SPEC-160-59-78, TST-DB-007, API-IDM-004, BR-EVT-001)", () => {
  async function invalid(request: EventUpdateInputLike): Promise<void> {
    const before = await eventWorld(admin);
    expect(await repository().update(request)).toEqual({ status: "stored_value_invalid" });
    expect(await eventWorld(admin)).toEqual(before);
    expect(await auditCount(admin)).toBe(before.audits.length);
  }

  it("TC-API-ADM-CNT-002-011 (a) an update of a row with ends_at in year 10000 leaves nothing; once the row is valid the same key is a first request", async () => {
    await seed();
    await makeEventInvalid(admin, "ends_at year 10000");
    await invalid(input({ name: "synthetic changed" }));
    await restoreEventTimes(admin);
    await updated({ name: "synthetic changed" });
  });

  it("TC-API-ADM-CNT-002-011 (b) a NOOP on such a row writes neither a NOOP Audit Event nor a record", async () => {
    await seed();
    await makeEventInvalid(admin, "ends_at year 10000");
    await invalid(input({ name: "Synthetic Event 2030" }));
    expect(await auditCount(admin)).toBe(0);
  });

  it("TC-API-ADM-CNT-002-011 (c) a replay of a row that became invalid writes nothing", async () => {
    await seed();
    await updated({ name: "synthetic changed" });
    await makeEventInvalid(admin, "ends_at year 10000");
    await invalid(input({ name: "synthetic changed" }));
  });

  it("TC-API-ADM-CNT-002-011 (d) the check is asked on the update, NOOP and replay paths, and on the update path it sees the advanced updated_at", async () => {
    const seen: AdminEventRowLike[] = [];
    const reject = (detail: AdminEventRowLike) => {
      seen.push(detail);
      return false;
    };
    await seed();
    await setUpdatedAt("2099-01-01T00:00:00.500000Z");
    await invalid(input({ name: "synthetic changed" }, { accepts: reject }));
    expect(seen.at(-1)).toMatchObject({
      name: "synthetic changed",
      updated_at: "2099-01-01T00:00:00.501Z",
    });
    await invalid(input({ name: "Synthetic Event 2030" }, { accepts: reject }));
    await updated({ name: "synthetic changed" });
    await invalid(input({ name: "synthetic changed" }, { accepts: reject }));
    expect(seen).toHaveLength(3);
  });

  it("TC-API-ADM-CNT-002-011 (e) a check that throws makes update throw and leaves all three tables as they were", async () => {
    await seed();
    const before = await eventWorld(admin);
    await expect(
      repository().update(
        input(
          { name: "synthetic changed" },
          {
            accepts: () => {
              throw new Error("synthetic check failure");
            },
          },
        ),
      ),
    ).rejects.toThrow("synthetic check failure");
    expect(await eventWorld(admin)).toEqual(before);
  });
});
