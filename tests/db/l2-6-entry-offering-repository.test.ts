// PR-L2-6 C1 (TC-API-ADM-ENT-SALES-003-012, TC-DB-008-003, TC-OBS-AUD-012-002, TC-API-ADM-ENT-SALES-003-016 and
// TC-API-ADM-ENT-SALES-003-017, G3 / G4 on a real PostgreSQL 17): the Entry Ticket Offering repository of API-ADM-ENT-SALES-003
// (SPEC-110 §48.1, UCR-110-028, §50), on the app_api_runtime role (verified TLS).
//
// TC-API-ADM-ENT-SALES-003-012 (SPEC-110 §50, SPEC-150 REL-DB-002, SPEC-100 ck_entry_ticket_offerings_capacity, G-2): a CHECK
// violation (23514) after the lock and the re-evaluation is a defect of the judgement, not an input error: the repository throws,
// the API answers 500 INTERNAL_ERROR (not 422), and nothing is written. The fault is a test-only BEFORE UPDATE trigger that corrupts
// the counter of the row being written (tests/harness/db/entry-sales-fixtures.ts installCounterCorruption; plan said to replace a
// statement result, which cannot be done without knowing the repository's column aliases).
// TC-DB-008-003 (SPEC-170 TST-DB-008, FP.AUDIT.INSERT_FAILURE, OBS-AUD-007): when the Audit Event cannot be written the transaction
// does not succeed, for a request that changes nothing too (API-IDM-004). TC-OBS-AUD-012-002: the denial audit of a 409 / 422 / 403 is its own short transaction and never throws.
// TC-API-ADM-ENT-SALES-003-016 (DB-IDM-002, SPEC-100 §47, SEC-API-013, DB-TIM-003 / UCR-100-007): the order and the shape of the
// statements. TC-API-ADM-ENT-SALES-003-017 (SEC-DB-001): the runtime role cannot insert or delete an Offering.
// Needs TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them. Synthetic data only. Written before the
// repository exists, so each case fails until PR-L2-6 C3 / C4; TC-DB-008-003 (c), (d) and 016 (e) were added after it.
// TC-API-ADM-ENT-SALES-003-036 / 037 (plan v1.12, SPEC-160 §36.1 / §42, OBS-ALT-035): an Audit Event insert that ends the update's
// transaction is audit_write_failed, logged and counted once; an insert that a retry gets past, or a failure of anything else, is
// not. TC-DB-008-003 (a) and (d) expect that result in place of the thrown 42501 since then.
// TC-API-ADM-ENT-SALES-003-044 / 045 (plan v1.14): the transaction deadline reached while the Audit Event insert runs is counted
// the same way; a deadline before the insert, after it succeeded, or in a retry before its own insert stays unavailable.
// TC-API-ADM-ENT-SALES-003-048 / 049 (plan v1.17 D-17, SPEC-110 §48.1 Transaction, SPEC-160 §36.3, REL-DB-006): a refusal goes
// back to the SAVEPOINT, so a lost answer to its empty COMMIT still answers the refusal and the route writes its denial Audit
// Event; written before the fix.
import { readFile } from "node:fs/promises";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as dbPackage from "../../packages/db/src/index.ts";
import { createRecordingAuditWriteFailureMetrics } from "../harness/api/audit-write-failure-metrics.ts";
import {
  auditWriteFailures,
  denialInput,
  KEY,
  OTHER_KEY,
  type SalesDenialInputLike,
  type SalesUpdateInputLike,
  salesDbApp,
  updateInput,
} from "../harness/api/entry-sales-rig.ts";
import { startCommitAcknowledgementDropProxy } from "../harness/db/commit-proxy.ts";
import {
  disconnectingAuditInsert,
  hangingConnectPool,
  installInsertDelay,
  installStatementFault,
  type StatementFault,
} from "../harness/db/entry-sales-audit-faults.ts";
import {
  installCounterCorruption,
  OPERATION_ID,
  resetSalesWorld,
  salesAuditRows,
  salesRecords,
  salesWorldCounts,
  seedAdministrator,
  seedEvent,
  seedSalesOffering,
  storedOffering,
  wireDetail,
} from "../harness/db/entry-sales-fixtures.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { recordingPool } from "../harness/db/role-assignment-faults.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 60000 });

let admin: Client;
let runtime: ReturnType<typeof dbPackage.createDatabase>;

type Repository = {
  update(input: SalesUpdateInputLike): Promise<{ status: string }>;
  recordDenial(input: SalesDenialInputLike): Promise<{ status: string; failure?: string }>;
};
const repositoryFor = (pool: Pool): Repository =>
  (
    dbPackage as unknown as { createEntryOfferingAdminRepository(pool: Pool): Repository }
  ).createEntryOfferingAdminRepository(pool);
const storeFor = (pool: Pool): unknown =>
  (
    dbPackage as unknown as { createEntryOfferingAdminRepository(pool: Pool): unknown }
  ).createEntryOfferingAdminRepository(pool);

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  await installSyntheticDirectory(admin);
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
});
afterAll(async () => {
  await runtime?.close();
  await admin?.end();
});
beforeEach(async () => {
  await resetSalesWorld(admin);
});

async function scene(seed: Parameters<typeof seedSalesOffering>[2] = {}) {
  const actor = await seedAdministrator(admin);
  const eventId = await seedEvent(admin);
  const offering = await seedSalesOffering(admin, eventId, {
    capacity: 10,
    held: 5,
    committed: 0,
    ...seed,
  });
  return { actor, eventId, offering };
}
const appFor = (actor: { ref: string; authSubject: string }, pool: Pool = runtime.pool) =>
  salesDbApp({ store: storeFor(pool), actor });

const privilegeAllowed = async (table: string, privilege: string): Promise<boolean> =>
  (
    await admin.query("SELECT has_table_privilege('app_api_runtime', $1, $2) AS allowed", [
      table,
      privilege,
    ])
  ).rows[0].allowed as boolean;

/** Runs `work` with INSERT on app.audit_events taken from the runtime role (FP.AUDIT.INSERT_FAILURE) and gives it back. */
async function withoutAuditInsert<T>(work: () => Promise<T>): Promise<T> {
  await admin.query("REVOKE INSERT ON app.audit_events FROM app_api_runtime");
  try {
    expect(await privilegeAllowed("app.audit_events", "INSERT")).toBe(false);
    return await work();
  } finally {
    await admin.query("GRANT INSERT ON app.audit_events TO app_api_runtime");
    expect(await privilegeAllowed("app.audit_events", "INSERT")).toBe(true);
  }
}

describe("TC-API-ADM-ENT-SALES-003-012 a CHECK violation after the lock and the re-evaluation is a defect: the repository throws 23514, the API answers 500, nothing is written (SPEC-110 §50, REL-DB-002, TST-DB-005, G-2)", () => {
  it("TC-API-ADM-ENT-SALES-003-012 (a) the repository's update rejects with SQLSTATE 23514 naming ck_entry_ticket_offerings_capacity (it is neither a result nor a 422): the Offering, the replay record and the Audit Events are as they were; the fault fired", async () => {
    const { actor, offering } = await scene();
    const before = await storedOffering(admin, offering.id);
    const counts = await salesWorldCounts(admin);
    const fault = await installCounterCorruption(admin);
    try {
      await expect(
        repositoryFor(runtime.pool).update(
          updateInput(actor.ref, offering.ref, { salesCapacity: 8 }, { sales_capacity: 8 }),
        ),
      ).rejects.toMatchObject({ code: "23514", constraint: "ck_entry_ticket_offerings_capacity" });
      expect(await fault.fired()).toBeGreaterThanOrEqual(1);
    } finally {
      await fault.remove();
    }
    expect(await storedOffering(admin, offering.id)).toEqual(before);
    expect(await salesWorldCounts(admin)).toEqual(counts);
  });

  it("TC-API-ADM-ENT-SALES-003-012 (b) over HTTP it is 500 INTERNAL_ERROR (details null, no data; never 422, 400 or 503), nothing is written and no denial audit is written; the same key succeeds once the fault is gone", async () => {
    const { actor, offering } = await scene();
    const before = await storedOffering(admin, offering.id);
    const fault = await installCounterCorruption(admin);
    try {
      const res = await appFor(actor).update(offering.ref, { sales_capacity: 8 });
      expect(res.status).toBe(500);
      const body = (await res.json()) as { data?: unknown; error: Record<string, unknown> };
      expect(body.error).toMatchObject({ code: "INTERNAL_ERROR", details: null });
      expect(body).not.toHaveProperty("data");
    } finally {
      await fault.remove();
    }
    expect(await storedOffering(admin, offering.id)).toEqual(before);
    expect(await salesWorldCounts(admin)).toEqual({ records: 0, audits: 0 });
    expect((await appFor(actor).update(offering.ref, { sales_capacity: 8 })).status).toBe(200);
  });
});

describe("TC-DB-008-003 an Audit Event that cannot be written fails the whole Offering transaction (SPEC-170 TST-DB-008, TST-OBS-003, FP.AUDIT.INSERT_FAILURE, OBS-AUD-007, SPEC-160 §36.1)", () => {
  it("TC-DB-008-003 (a) the repository's update reports audit_write_failed (unexpected, the 42501 of the Audit insert): the Offering is not changed (counters, capacity, updated_at) and no replay record is left; once the privilege is back the same request with the same key succeeds", async () => {
    const { actor, offering } = await scene();
    const before = await storedOffering(admin, offering.id);
    await withoutAuditInsert(async () => {
      await expect(
        repositoryFor(runtime.pool).update(
          updateInput(actor.ref, offering.ref, { salesCapacity: 8 }, { sales_capacity: 8 }),
        ),
      ).resolves.toEqual({ status: "audit_write_failed", failure: "unexpected" });
    });
    expect(await storedOffering(admin, offering.id)).toEqual(before);
    expect(await salesRecords(admin, OPERATION_ID)).toEqual([]);
    expect(await salesWorldCounts(admin)).toEqual({ records: 0, audits: 0 });
    const retry = await repositoryFor(runtime.pool).update(
      updateInput(actor.ref, offering.ref, { salesCapacity: 8 }, { sales_capacity: 8 }),
    );
    expect(retry).toMatchObject({ status: "updated" });
    expect((await storedOffering(admin, offering.id)).salesCapacity).toBe(8);
    expect(await salesRecords(admin, OPERATION_ID)).toHaveLength(1);
  });

  it("TC-DB-008-003 (b) over HTTP the update is 500 INTERNAL_ERROR (42501 is not a temporary failure, so no 503, and no success is reported) and nothing is written; a request that changes nothing writes a NOOP Audit Event too, so it fails the same way", async () => {
    const { actor, offering } = await scene();
    const before = await storedOffering(admin, offering.id);
    await withoutAuditInsert(async () => {
      const res = await appFor(actor).update(offering.ref, { sales_capacity: 8 });
      expect(res.status).toBe(500);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("INTERNAL_ERROR");
      const noop = await appFor(actor).update(offering.ref, { sales_capacity: 10 }, OTHER_KEY);
      expect(noop.status).toBe(500);
    });
    expect(await storedOffering(admin, offering.id)).toEqual(before);
    expect(await salesWorldCounts(admin)).toEqual({ records: 0, audits: 0 });
    expect((await appFor(actor).update(offering.ref, { sales_capacity: 8 })).status).toBe(200);
  });

  it("TC-DB-008-003 (c) after the NOOP Audit Event of a request that changes nothing could not be written, the same key and body is judged again as a first request once the privilege is back: 200 with the current Offering (never 409 IDEMPOTENCY_KEY_REUSED, never a replay), updated_at unchanged, one record with the Offering as its result and one NOOP Audit Event with no changed field (API-IDM-004)", async () => {
    const { actor, offering } = await scene();
    const before = await storedOffering(admin, offering.id);
    await withoutAuditInsert(async () => {
      const res = await appFor(actor).update(offering.ref, { sales_capacity: 10 }, OTHER_KEY);
      expect(res.status).toBe(500);
    });
    expect(await salesWorldCounts(admin)).toEqual({ records: 0, audits: 0 });

    const retry = await appFor(actor).update(offering.ref, { sales_capacity: 10 }, OTHER_KEY);
    expect(retry.status).toBe(200);
    expect(((await retry.json()) as { data: unknown }).data).toEqual(wireDetail(before));
    expect(await storedOffering(admin, offering.id)).toEqual(before);
    const records = await salesRecords(admin, OPERATION_ID);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ result_refs: [offering.ref] });
    // A replay writes no Audit Event, so this one shows that the retry was judged as a first request.
    const audits = await salesAuditRows(admin, [OPERATION_ID]);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ audit_result: "NOOP", changed_fields: [] });
  });

  it("TC-DB-008-003 (d) the repository's update of a request that changes nothing reports audit_write_failed (unexpected, the 42501 of the Audit insert) when the NOOP Audit Event cannot be written: the replay record claimed in the same transaction is rolled back with it, no Audit Event is left and the row does not change (API-IDM-004)", async () => {
    const { actor, offering } = await scene();
    const before = await storedOffering(admin, offering.id);
    await withoutAuditInsert(async () => {
      await expect(
        repositoryFor(runtime.pool).update(
          updateInput(actor.ref, offering.ref, { salesCapacity: 10 }, { sales_capacity: 10 }),
        ),
      ).resolves.toEqual({ status: "audit_write_failed", failure: "unexpected" });
    });
    expect(await storedOffering(admin, offering.id)).toEqual(before);
    expect(await salesRecords(admin, OPERATION_ID)).toEqual([]);
    expect(await salesWorldCounts(admin)).toEqual({ records: 0, audits: 0 });
  });
});

describe("TC-OBS-AUD-012-002 the denial audit of PATCH is its own short transaction and never throws (SPEC-160 §36.3, §37 UCR-160-008, OBS-AUD-012, TST-OBS-005)", () => {
  it("TC-OBS-AUD-012-002 (a) a STATE_CONFLICT, a DOMAIN_RULE_VIOLATION with the four counters and a CAPABILITY_DENIED write one PRIVILEGED_OPERATION_DENIED / REJECTED event each with the columns UCR-160-008 fixes; no Offering and no replay record is touched", async () => {
    const { actor, offering } = await scene();
    const before = await storedOffering(admin, offering.id);
    const repo = repositoryFor(runtime.pool);
    const counters = {
      salesCapacityBefore: 10,
      salesCapacityAfter: 4,
      heldQuantity: 5,
      committedQuantity: 0,
    };
    for (const input of [
      denialInput(actor.ref, offering.ref, "STATE_CONFLICT"),
      denialInput(actor.ref, offering.ref, "DOMAIN_RULE_VIOLATION", counters),
      { ...denialInput(actor.ref, null, "CAPABILITY_DENIED"), actorType: "STAFF" as const },
    ])
      expect(await repo.recordDenial(input)).toEqual({ status: "written" });
    const audits = await salesAuditRows(admin, [OPERATION_ID]);
    expect(audits).toHaveLength(3);
    for (const audit of audits)
      expect(audit).toMatchObject({
        audit_event_type: "PRIVILEGED_OPERATION_DENIED",
        audit_result: "REJECTED",
        precondition_result: "FAILED",
        operation_id: OPERATION_ID,
        capability: "entry_sales.manage",
        actor_ref: actor.ref,
        request_id: "00000000-0000-4000-8000-0000000000e3",
        times_equal: true,
      });
    expect(audits[0]).toMatchObject({
      reason_code: "STATE_CONFLICT",
      target_ref: offering.ref,
      actor_type: "ADMINISTRATOR",
      effective_role: "ADMINISTRATOR",
    });
    expect(audits[1]).toMatchObject({
      reason_code: "DOMAIN_RULE_VIOLATION",
      target_ref: offering.ref,
    });
    expect(audits[1]?.safe_change_summary).toEqual({
      sales_capacity_before: 10,
      sales_capacity_after: 4,
      held_quantity: 5,
      committed_quantity: 0,
    });
    expect(audits[2]).toMatchObject({
      reason_code: "CAPABILITY_DENIED",
      target_ref: null,
      actor_type: "STAFF",
      effective_role: null,
    });
    expect(audits[0]?.safe_change_summary).toEqual({});
    expect(audits[2]?.safe_change_summary).toEqual({});
    expect(await storedOffering(admin, offering.id)).toEqual(before);
    expect((await salesWorldCounts(admin)).records).toBe(0);
  });

  it("TC-OBS-AUD-012-002 (b) a denial that cannot be written does not throw: a missing INSERT privilege is { status: failed, failure: unexpected }, a COMMIT whose answer is lost is { status: failed, failure: temporary } (the row was committed before the answer was lost)", async () => {
    const { actor, offering } = await scene();
    await withoutAuditInsert(async () => {
      await expect(
        repositoryFor(runtime.pool).recordDenial(
          denialInput(actor.ref, offering.ref, "STATE_CONFLICT"),
        ),
      ).resolves.toEqual({ status: "failed", failure: "unexpected" });
    });
    expect(await salesWorldCounts(admin)).toEqual({ records: 0, audits: 0 });
    const target = new URL(url as string);
    target.username = "app_api_runtime";
    target.password = "";
    const proxy = await startCommitAcknowledgementDropProxy(target, { mode: "drop_ack" });
    const lossy = new Pool({ connectionString: proxy.url, ssl: false, max: 1 });
    lossy.on("error", () => undefined);
    try {
      await expect(
        repositoryFor(lossy).recordDenial(denialInput(actor.ref, offering.ref, "STATE_CONFLICT")),
      ).resolves.toEqual({ status: "failed", failure: "temporary" });
      expect(proxy.didDrop()).toBe(true);
    } finally {
      await lossy.end();
      await proxy.close();
    }
    expect((await salesWorldCounts(admin)).audits).toBe(1);
  });

  it("TC-OBS-AUD-012-002 (c) an update whose COMMIT answer is lost is commit_unknown (never a success); the commit was durable, so the same key and body on a healthy pool is a replay: one row change, one Audit Event, one record", async () => {
    const { actor, offering } = await scene();
    const target = new URL(url as string);
    target.username = "app_api_runtime";
    target.password = "";
    const proxy = await startCommitAcknowledgementDropProxy(target, { mode: "drop_ack" });
    const lossy = new Pool({ connectionString: proxy.url, ssl: false, max: 1 });
    lossy.on("error", () => undefined);
    const input = updateInput(actor.ref, offering.ref, { salesCapacity: 8 }, { sales_capacity: 8 });
    try {
      await expect(repositoryFor(lossy).update(input)).resolves.toMatchObject({
        status: "commit_unknown",
      });
      expect(proxy.didDrop()).toBe(true);
    } finally {
      await lossy.end();
      await proxy.close();
    }
    expect((await storedOffering(admin, offering.id)).salesCapacity).toBe(8);
    const replay = await repositoryFor(runtime.pool).update(input);
    expect(replay).toMatchObject({ status: "replay" });
    expect(await salesWorldCounts(admin)).toEqual({ records: 1, audits: 1 });
  });
});

// ---- TC-API-ADM-ENT-SALES-003-016 / 017 --------------------------------------------------------------------------------

const LABELS: [string, RegExp][] = [
  ["SAVEPOINT", /^\s*savepoint\b/i],
  ["ADVISORY", /pg_advisory_xact_lock\s*\(\s*hashtext\('app:initial-data-seed'\)/i],
  ["CLAIM", /insert\s+into\s+app\.idempotency_records/i],
  ["RESULT", /update\s+app\.idempotency_records/i],
  ["AUDIT", /insert\s+into\s+"?app"?\."?audit_events"?/i],
  ["OTHERS", /karaoke_sales_configurations/i],
  ["UPDATE", /^\s*update\s+app\.entry_ticket_offerings/i],
  ["LOCK", /for\s+update/i],
];
const labelOf = (text: string): string | undefined =>
  LABELS.find(([, pattern]) => pattern.test(text))?.[0];
const ALLOWED_SET = new Set([
  "name",
  "description",
  "unit_amount",
  "currency",
  "sales_starts_at",
  "sales_ends_at",
  "sale_control_state",
  "sales_capacity",
  "purchase_limit",
  "checkin_opens_at",
  "checkin_closes_at",
  "updated_at",
]);
/** The columns assigned in the SET clause of an UPDATE statement (up to its WHERE). */
const setColumns = (text: string): string[] => {
  const set = /\bset\b([\s\S]*?)\bwhere\b/i.exec(text)?.[1] ?? "";
  return [...set.matchAll(/(?:^|,)\s*"?([a-z_]+)"?\s*=/gi)].map((match) =>
    (match[1] ?? "").toLowerCase(),
  );
};

describe("TC-API-ADM-ENT-SALES-003-016 the statements of the transaction come in the order DB-IDM-002 and SPEC-100 §47 give, lock one row, read the others without a lock and write a column allowlist (DB-IDM-002, SPEC-100 §47, SEC-API-013, REL-DB-001)", () => {
  async function run(
    body: Record<string, unknown>,
    seed: Parameters<typeof seedSalesOffering>[2] = {},
  ) {
    const { actor, eventId, offering } = await scene(seed);
    const recording = recordingPool(runtime.pool);
    const res = await salesDbApp({ store: storeFor(recording.pool), actor }).update(
      offering.ref,
      body,
    );
    return { res, recording, offering, eventId };
  }

  it("TC-API-ADM-ENT-SALES-003-016 (a) a change with a currency, the same as the row's current one, still takes the advisory lock of the initial data seed (SPEC-110 §48.1 Currency) and sends: SAVEPOINT, the replay record, the advisory lock, the Offering FOR UPDATE, the read of the other sales settings, the UPDATE, the Audit Event, the record's result; the read of the others has neither FOR UPDATE nor FOR SHARE", async () => {
    const { res, recording } = await run({ sales_capacity: 8, currency: "JPY" });
    expect(res.status).toBe(200);
    const statements = recording.statements();
    expect(statements.map(labelOf).filter((label) => label !== undefined)).toEqual([
      "SAVEPOINT",
      "CLAIM",
      "ADVISORY",
      "LOCK",
      "OTHERS",
      "UPDATE",
      "AUDIT",
      "RESULT",
    ]);
    const lock = statements.find((text) => labelOf(text) === "LOCK") ?? "";
    expect(lock).toMatch(/app\.entry_ticket_offerings/i);
    expect(lock).not.toMatch(/karaoke_sales_configurations|app\.goods/i);
    const others = statements.find((text) => labelOf(text) === "OTHERS") ?? "";
    expect(others).toMatch(/app\.goods/i);
    expect(others).not.toMatch(/for\s+(update|share|no\s+key\s+update|key\s+share)/i);
  });

  it("TC-API-ADM-ENT-SALES-003-016 (b) a change without a currency takes no advisory lock and reads no other sales setting: SAVEPOINT, the record, the lock, the UPDATE, the Audit Event, the record's result", async () => {
    const { res, recording } = await run({ sales_capacity: 8 });
    expect(res.status).toBe(200);
    expect(
      recording
        .statements()
        .map(labelOf)
        .filter((label) => label !== undefined),
    ).toEqual(["SAVEPOINT", "CLAIM", "LOCK", "UPDATE", "AUDIT", "RESULT"]);
  });

  it("TC-API-ADM-ENT-SALES-003-016 (c) the UPDATE assigns only the changed columns and updated_at (a field sent with its current value is not assigned), never a counter, an identifier or created_at, and updated_at is greatest(transaction_timestamp(), date_trunc('milliseconds', old) + 1 ms) (DB-TIM-004)", async () => {
    const { res, recording } = await run(
      { sales_capacity: 8, name: "合成 入場券", unit_amount: 3500 },
      { name: "合成 入場券" },
    );
    expect(res.status).toBe(200);
    const update = recording.statements().find((text) => labelOf(text) === "UPDATE") ?? "";
    const columns = setColumns(update);
    expect([...columns].sort()).toEqual(["sales_capacity", "unit_amount", "updated_at"]);
    for (const column of columns) expect(ALLOWED_SET.has(column), column).toBe(true);
    for (const forbidden of [
      "held_quantity",
      "committed_quantity",
      "event_id",
      "id",
      "public_ref",
      "created_at",
    ])
      expect(columns).not.toContain(forbidden);
    expect(update).toMatch(/greatest\s*\(/i);
    expect(update).toMatch(/transaction_timestamp\s*\(\)/i);
    expect(update).toMatch(/date_trunc\s*\(\s*'milliseconds'/i);
  });

  it("TC-API-ADM-ENT-SALES-003-016 (d) a refusal stops before the write: a stale expected_updated_at sends the SAVEPOINT, the record and the lock, then no UPDATE, no Audit Event and no result in the transaction (the denial audit is a later, separate transaction)", async () => {
    const { res, recording } = await run({
      sales_capacity: 8,
      expected_updated_at: "2000-01-01T00:00:00.000Z",
    });
    expect(res.status).toBe(409);
    const labels = recording
      .statements()
      .map(labelOf)
      .filter((label) => label !== undefined);
    expect(labels.slice(0, 3)).toEqual(["SAVEPOINT", "CLAIM", "LOCK"]);
    expect(labels.filter((label) => label === "UPDATE")).toEqual([]);
    expect(labels.filter((label) => label === "RESULT")).toEqual([]);
    expect(labels.filter((label) => label === "AUDIT")).toHaveLength(1);
    expect(await salesRecords(admin, OPERATION_ID)).toEqual([]);
  });

  it("TC-API-ADM-ENT-SALES-003-016 (e) a request that changes nothing writes the replay record and the NOOP Audit Event in the one transaction that judged it, between one BEGIN and one COMMIT, with no UPDATE of the Offering and no separate transaction for the record; with the current currency it also takes the advisory lock and reads the other sales settings (API-IDM-004, DB-IDM-002)", async () => {
    const boundaryOrLabel = (text: string): string | undefined =>
      /^\s*(begin|commit|rollback)\b/i.exec(text)?.[1]?.toUpperCase() ?? labelOf(text);
    for (const [body, expected] of [
      [
        { sales_capacity: 10 },
        ["BEGIN", "SAVEPOINT", "CLAIM", "LOCK", "AUDIT", "RESULT", "COMMIT"],
      ],
      [
        { sales_capacity: 10, currency: "JPY" },
        ["BEGIN", "SAVEPOINT", "CLAIM", "ADVISORY", "LOCK", "OTHERS", "AUDIT", "RESULT", "COMMIT"],
      ],
    ] as const) {
      await resetSalesWorld(admin);
      const { res, recording } = await run(body);
      expect(res.status).toBe(200);
      // The whole sequence: one BEGIN and one COMMIT, no UPDATE of the Offering, no ROLLBACK.
      expect(
        recording
          .statements()
          .map(boundaryOrLabel)
          .filter((label) => label !== undefined),
      ).toEqual(expected);
      expect(await salesRecords(admin, OPERATION_ID)).toHaveLength(1);
    }
  });
});

describe("TC-API-ADM-ENT-SALES-003-017 the runtime role can read and update an Offering and nothing else: no INSERT, no DELETE, and the repository sends neither (SEC-DB-001, SEC-DB-003, TST-DB-006)", () => {
  it("TC-API-ADM-ENT-SALES-003-017 app_api_runtime has SELECT and UPDATE and no INSERT, DELETE or TRUNCATE on app.entry_ticket_offerings; it has no UPDATE on goods or karaoke_sales_configurations; no statement of a successful update inserts into or deletes from an Offering", async () => {
    for (const [privilege, expected] of [
      ["SELECT", true],
      ["UPDATE", true],
      ["INSERT", false],
      ["DELETE", false],
      ["TRUNCATE", false],
    ] as const)
      expect(await privilegeAllowed("app.entry_ticket_offerings", privilege), privilege).toBe(
        expected,
      );
    for (const table of ["app.goods", "app.karaoke_sales_configurations"])
      expect(await privilegeAllowed(table, "UPDATE"), table).toBe(false);
    const { actor, offering } = await scene();
    const recording = recordingPool(runtime.pool);
    expect(
      (await appFor(actor, recording.pool).update(offering.ref, { sales_capacity: 8 })).status,
    ).toBe(200);
    for (const text of recording.statements()) {
      expect(text).not.toMatch(/delete\s+from/i);
      expect(text).not.toMatch(/insert\s+into\s+app\.entry_ticket_offerings/i);
      expect(text).not.toMatch(/update\s+app\.(goods|karaoke_sales_configurations)/i);
    }
  });
});

// ---- TC-API-ADM-ENT-SALES-003-029 ---------------------------------------------------------------------------------------

describe("TC-API-ADM-ENT-SALES-003-029 the repository asks respondable about the row it read back, before the COMMIT, and rolls back when the answer is no (SPEC-110 §18.1 API-IDM-004, DB-IDM-002, plan v1.9 D-10)", () => {
  const boundaryOrLabel = (text: string): string | undefined =>
    /^\s*(begin|commit|rollback)\b/i.exec(text)?.[1]?.toUpperCase() ?? labelOf(text);
  type Answered = { status: string; offering: Record<string, unknown> };

  async function refused(salesCapacity: number) {
    const { actor, offering } = await scene();
    const before = await storedOffering(admin, offering.id);
    const recording = recordingPool(runtime.pool);
    const respondable = vi.fn<SalesUpdateInputLike["respondable"]>(() => false);
    const error: unknown = await repositoryFor(recording.pool)
      .update(
        updateInput(
          actor.ref,
          offering.ref,
          { salesCapacity },
          { sales_capacity: salesCapacity },
          { respondable },
        ),
      )
      .then(
        () => undefined,
        (reason: unknown) => reason,
      );
    // A defect of the producer, not a database failure: an Error without an SQLSTATE.
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toHaveProperty("code");
    expect(respondable).toHaveBeenCalledTimes(1);
    expect(await storedOffering(admin, offering.id)).toEqual(before);
    expect(await salesRecords(admin, OPERATION_ID)).toEqual([]);
    expect(await salesWorldCounts(admin)).toEqual({ records: 0, audits: 0 });
    return recording
      .statements()
      .map(boundaryOrLabel)
      .filter((label) => label !== undefined);
  }

  it("TC-API-ADM-ENT-SALES-003-029 (a) on the updated path a false answer rejects with no result: BEGIN to the record's result, then ROLLBACK and no COMMIT; the row, the record and the Audit Events are as they were", async () => {
    expect(await refused(8)).toEqual([
      "BEGIN",
      "SAVEPOINT",
      "CLAIM",
      "LOCK",
      "UPDATE",
      "AUDIT",
      "RESULT",
      "ROLLBACK",
    ]);
  });

  it("TC-API-ADM-ENT-SALES-003-029 (b) on the NOOP path too: no record and no NOOP Audit Event is committed", async () => {
    expect(await refused(10)).toEqual([
      "BEGIN",
      "SAVEPOINT",
      "CLAIM",
      "LOCK",
      "AUDIT",
      "RESULT",
      "ROLLBACK",
    ]);
  });

  it("TC-API-ADM-ENT-SALES-003-029 (c) a replay commits nothing new, so respondable is not asked", async () => {
    const { actor, offering } = await scene();
    const respondable = vi.fn<SalesUpdateInputLike["respondable"]>(() => false);
    const first = updateInput(actor.ref, offering.ref, { salesCapacity: 8 }, { sales_capacity: 8 });
    expect(await repositoryFor(runtime.pool).update(first)).toMatchObject({ status: "updated" });
    expect(await repositoryFor(runtime.pool).update({ ...first, respondable })).toMatchObject({
      status: "replay",
    });
    expect(respondable).not.toHaveBeenCalled();
    expect(await salesWorldCounts(admin)).toEqual({ records: 1, audits: 1 });
  });

  it("TC-API-ADM-ENT-SALES-003-029 (d) the row asked about is the one read back after the write (the new updated_at, instants in milliseconds) and a true answer gives updated as before", async () => {
    const { actor, offering } = await scene({
      salesStartsAt: "2026-12-10T00:00:00.000100Z",
      salesEndsAt: "2026-12-20T00:00:00.000500Z",
      updatedAt: "2026-12-05T01:02:03.456789Z",
    });
    const respondable = vi.fn<SalesUpdateInputLike["respondable"]>(() => true);
    const result = (await repositoryFor(runtime.pool).update(
      updateInput(
        actor.ref,
        offering.ref,
        { salesCapacity: 8 },
        { sales_capacity: 8 },
        { respondable },
      ),
    )) as Answered;
    expect(result.status).toBe("updated");
    expect(respondable).toHaveBeenCalledTimes(1);
    const asked = respondable.mock.calls[0]?.[0];
    const stored = await storedOffering(admin, offering.id);
    expect(asked).toEqual(result.offering);
    expect(asked).toMatchObject({
      salesCapacity: 8,
      salesStartsAt: "2026-12-10T00:00:00.000Z",
      salesEndsAt: "2026-12-20T00:00:00.000Z",
      updatedAt: stored.updatedAt,
    });
    expect(stored.updatedAt > "2026-12-05T01:02:03.456Z").toBe(true);
  });
});

async function withFault(fault: StatementFault, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } finally {
    await fault.remove();
  }
}

/** Nothing of the update is left: the row is as it was, no replay record, no Audit Event (the denial ones included). */
async function expectNothingWritten(offeringId: string, before: unknown): Promise<void> {
  expect(await storedOffering(admin, offeringId)).toEqual(before);
  expect(await salesRecords(admin, OPERATION_ID)).toEqual([]);
  expect(await salesWorldCounts(admin)).toEqual({ records: 0, audits: 0 });
}

/** A change (capacity 8) and a request that changes nothing (the current capacity, 10), each with its own key. */
const CHANGE_AND_NOOP = [
  { label: "change", capacity: 8, key: KEY },
  { label: "noop", capacity: 10, key: OTHER_KEY },
] as const;
const capacityInput = (actorRef: string, offeringRef: string, capacity = 8, key: string = KEY) =>
  updateInput(
    actorRef,
    offeringRef,
    { salesCapacity: capacity },
    { sales_capacity: capacity },
    { key },
  );

describe("TC-API-ADM-ENT-SALES-003-036 the repository reports audit_write_failed only when the Audit Event insert is what ended the update's transaction (SPEC-160 §36.1 / §42, OBS-AUD-007, OBS-ALT-035, TST-DB-008, TST-OBS-003, API-IDM-004)", () => {
  it("TC-API-ADM-ENT-SALES-003-036 (a) with INSERT on app.audit_events revoked a change and a request that changes nothing both report audit_write_failed (unexpected) and write nothing; the same key succeeds once the privilege is back", async () => {
    const { actor, offering } = await scene();
    const before = await storedOffering(admin, offering.id);
    await withoutAuditInsert(async () => {
      for (const { label, capacity, key } of CHANGE_AND_NOOP) {
        await expect(
          repositoryFor(runtime.pool).update(capacityInput(actor.ref, offering.ref, capacity, key)),
          label,
        ).resolves.toEqual({ status: "audit_write_failed", failure: "unexpected" });
        await expectNothingWritten(offering.id, before);
      }
    });
    expect(
      await repositoryFor(runtime.pool).update(capacityInput(actor.ref, offering.ref)),
    ).toMatchObject({ status: "updated" });
  });

  it("TC-API-ADM-ENT-SALES-003-036 (b) an Audit insert that fails with 40001 on every attempt reports audit_write_failed (temporary) once the retries are spent, and nothing is written", async () => {
    const { actor, offering } = await scene();
    const before = await storedOffering(admin, offering.id);
    const fault = await installStatementFault(
      admin,
      "app.audit_events",
      "BEFORE INSERT",
      "40001",
      "always",
    );
    await withFault(fault, async () => {
      expect(
        await repositoryFor(runtime.pool).update(capacityInput(actor.ref, offering.ref)),
      ).toEqual({ status: "audit_write_failed", failure: "temporary" });
      expect(await fault.raised()).toBeGreaterThan(1);
    });
    await expectNothingWritten(offering.id, before);
  });

  it("TC-API-ADM-ENT-SALES-003-036 (c) an Audit insert that fails with 40001 once and succeeds on the retry is updated with one COMMITTED Audit Event and one record: not an Audit persistence failure", async () => {
    const { actor, offering } = await scene();
    const fault = await installStatementFault(
      admin,
      "app.audit_events",
      "BEFORE INSERT",
      "40001",
      "once",
    );
    await withFault(fault, async () => {
      expect(
        await repositoryFor(runtime.pool).update(capacityInput(actor.ref, offering.ref)),
      ).toMatchObject({ status: "updated" });
      expect(await fault.raised()).toBe(1);
    });
    const audits = await salesAuditRows(admin, [OPERATION_ID]);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ audit_result: "COMMITTED" });
    expect(await salesRecords(admin, OPERATION_ID)).toHaveLength(1);
    expect((await storedOffering(admin, offering.id)).salesCapacity).toBe(8);
  });

  it("TC-API-ADM-ENT-SALES-003-036 (d) an Audit insert that fails without an SQLSTATE (the connection, wrapped as unavailable with the insert's error as cause) is audit_write_failed (temporary), for a change and for a request that changes nothing; nothing is written", async () => {
    const { actor, offering } = await scene();
    const before = await storedOffering(admin, offering.id);
    for (const { label, capacity, key } of CHANGE_AND_NOOP) {
      const broken = disconnectingAuditInsert(runtime.pool, "once");
      expect(
        await repositoryFor(broken.pool).update(
          capacityInput(actor.ref, offering.ref, capacity, key),
        ),
        label,
      ).toEqual({ status: "audit_write_failed", failure: "temporary" });
      expect(broken.fired(), label).toBe(1);
      await expectNothingWritten(offering.id, before);
    }
  });

  it("TC-API-ADM-ENT-SALES-003-036 (e) when the retry after a failed Audit insert fails before its callback (the connection), the answer is unavailable, not audit_write_failed: only the last failure counts", async () => {
    const { actor, offering } = await scene();
    const before = await storedOffering(admin, offering.id);
    let connects = 0;
    const flakyPool = {
      connect: async () => {
        connects += 1;
        if (connects === 2)
          throw Object.assign(new Error("synthetic connection refused"), { code: "ECONNREFUSED" });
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
      expect(await repositoryFor(flakyPool).update(capacityInput(actor.ref, offering.ref))).toEqual(
        { status: "unavailable" },
      );
      expect(await fault.raised()).toBe(1);
    });
    expect(connects).toBe(2);
    await expectNothingWritten(offering.id, before);
  });

  it("TC-API-ADM-ENT-SALES-003-036 (f) a write after the Audit Event that fails (the replay record's UPDATE, P0001) throws as before and is not audit_write_failed; nothing is written", async () => {
    const { actor, offering } = await scene();
    const before = await storedOffering(admin, offering.id);
    const fault = await installStatementFault(
      admin,
      "app.idempotency_records",
      "BEFORE UPDATE",
      "P0001",
      "always",
    );
    await withFault(fault, async () => {
      await expect(
        repositoryFor(runtime.pool).update(capacityInput(actor.ref, offering.ref)),
      ).rejects.toMatchObject({ code: "P0001" });
      expect(await fault.raised()).toBe(1);
    });
    await expectNothingWritten(offering.id, before);
  });
});

function meteredApp(actor: { ref: string; authSubject: string }, pool: Pool = runtime.pool) {
  const metric = createRecordingAuditWriteFailureMetrics();
  const app = salesDbApp({ store: storeFor(pool), actor, auditWriteFailures: metric });
  return { app, metric };
}
const UNEXPECTED_LOG = {
  level: "ERROR",
  result: "FAILED",
  operation_id: OPERATION_ID,
  failure_class: null,
  error_code: "UNEXPECTED_INTERNAL_ERROR",
};
const TEMPORARY_LOG = {
  level: "ERROR",
  result: "FAILED",
  operation_id: OPERATION_ID,
  failure_class: "TEMPORARY_FAILURE",
};
const counted = (reason: "temporary_failure" | "unexpected_error") => ({
  operation: OPERATION_ID,
  reason,
});
const errorOf = async (res: Response) => {
  const body = (await res.json()) as { data?: unknown; error: Record<string, unknown> };
  expect(body).not.toHaveProperty("data");
  return body.error;
};
async function expectTemporary(
  res: Response,
  records: Record<string, unknown>[],
  calls: unknown[],
) {
  expect(res.status).toBe(503);
  expect(await errorOf(res)).toMatchObject({ code: "DATABASE_TEMPORARY_FAILURE" });
  const logs = auditWriteFailures(records);
  expect(logs).toHaveLength(1);
  expect(logs[0]).toMatchObject(TEMPORARY_LOG);
  expect(calls).toEqual([counted("temporary_failure")]);
}

describe("TC-API-ADM-ENT-SALES-003-037 over HTTP an Audit Event that ends the update's transaction is logged and counted once, and the answer is unchanged (SPEC-160 §36.1 / §42, OBS-AUD-012, OBS-ALT-035, TST-OBS-003)", () => {
  it("TC-API-ADM-ENT-SALES-003-037 (a) with INSERT on app.audit_events revoked a change and a request that changes nothing are 500 INTERNAL_ERROR (retryable false, details null); each logs observability.audit.write_failed once and counts unexpected_error once; nothing is written", async () => {
    const { actor, offering } = await scene();
    const before = await storedOffering(admin, offering.id);
    const { app, metric } = meteredApp(actor);
    await withoutAuditInsert(async () => {
      for (const [index, { label, capacity, key }] of CHANGE_AND_NOOP.entries()) {
        const res = await app.update(offering.ref, { sales_capacity: capacity }, key);
        expect(res.status, label).toBe(500);
        expect(await errorOf(res), label).toMatchObject({
          code: "INTERNAL_ERROR",
          retryable: false,
          details: null,
        });
        const logs = auditWriteFailures(app.records);
        expect(logs, label).toHaveLength(index + 1);
        expect(logs[index], label).toMatchObject(UNEXPECTED_LOG);
        expect(metric.calls, label).toHaveLength(index + 1);
        expect(metric.calls[index], label).toEqual(counted("unexpected_error"));
      }
    });
    await expectNothingWritten(offering.id, before);
  });

  it("TC-API-ADM-ENT-SALES-003-037 (b) an Audit insert that fails with 40001 on every attempt is 503 DATABASE_TEMPORARY_FAILURE, logged once and counted temporary_failure once", async () => {
    const { actor, offering } = await scene();
    const before = await storedOffering(admin, offering.id);
    const { app, metric } = meteredApp(actor);
    const fault = await installStatementFault(
      admin,
      "app.audit_events",
      "BEFORE INSERT",
      "40001",
      "always",
    );
    await withFault(fault, async () => {
      const res = await app.update(offering.ref, { sales_capacity: 8 });
      await expectTemporary(res, app.records, metric.calls);
    });
    await expectNothingWritten(offering.id, before);
  });

  it("TC-API-ADM-ENT-SALES-003-037 (c) an Audit insert that fails without an SQLSTATE (the connection) is 503, logged once and counted temporary_failure once", async () => {
    const { actor, offering } = await scene();
    const before = await storedOffering(admin, offering.id);
    const broken = disconnectingAuditInsert(runtime.pool, "once");
    const { app, metric } = meteredApp(actor, broken.pool);
    const res = await app.update(offering.ref, { sales_capacity: 8 });
    expect(broken.fired()).toBe(1);
    await expectTemporary(res, app.records, metric.calls);
    await expectNothingWritten(offering.id, before);
  });

  it("TC-API-ADM-ENT-SALES-003-037 (d) an Audit insert that fails once and succeeds on the retry is 200 with no write_failed log and no count", async () => {
    const { actor, offering } = await scene();
    const { app, metric } = meteredApp(actor);
    const fault = await installStatementFault(
      admin,
      "app.audit_events",
      "BEFORE INSERT",
      "40001",
      "once",
    );
    await withFault(fault, async () => {
      expect((await app.update(offering.ref, { sales_capacity: 8 })).status).toBe(200);
      expect(await fault.raised()).toBe(1);
    });
    expect(auditWriteFailures(app.records)).toEqual([]);
    expect(metric.calls).toEqual([]);
  });

  it("TC-API-ADM-ENT-SALES-003-037 (e) another failure of the transaction (a CHECK violation, 500) and a 409 whose denial is written are neither logged as write_failed nor counted", async () => {
    const { actor, offering } = await scene();
    const { app, metric } = meteredApp(actor);
    const fault = await installCounterCorruption(admin);
    try {
      expect((await app.update(offering.ref, { sales_capacity: 8 })).status).toBe(500);
      expect(await fault.fired()).toBeGreaterThanOrEqual(1);
    } finally {
      await fault.remove();
    }
    const stale = await app.update(
      offering.ref,
      { sales_capacity: 8, expected_updated_at: "2000-01-01T00:00:00.000Z" },
      OTHER_KEY,
    );
    expect(stale.status).toBe(409);
    expect((await salesWorldCounts(admin)).audits).toBe(1);
    expect(auditWriteFailures(app.records)).toEqual([]);
    expect(metric.calls).toEqual([]);
  });
});

type Delayed = readonly [
  table: Parameters<typeof installInsertDelay>[1],
  timing?: Parameters<typeof installInsertDelay>[3],
];
/**
 * Runs `work` with each of these statements sleeping 4.5 s: under the 5 s statement timeout, and two of them are past the 8 s
 * transaction deadline, which falls inside the second.
 */
async function withDelays(targets: readonly Delayed[], work: () => Promise<void>): Promise<void> {
  const delays: { remove(): Promise<void> }[] = [];
  try {
    for (const [table, timing] of targets)
      delays.push(await installInsertDelay(admin, table, 4.5, timing));
    await work();
  } finally {
    for (const delay of delays.reverse()) await delay.remove();
  }
}
/** CHANGE_AND_NOOP as one case per path, named by the result the repository gives when nothing stops it. */
const PATHS = CHANGE_AND_NOOP.map(({ label, capacity, key }) => ({
  path: label === "change" ? "updated" : "noop",
  capacity,
  key,
}));
/** The deadline falls inside the Audit Event insert. */
const IN_AUDIT_INSERT: readonly Delayed[] = [["app.idempotency_records"], ["app.audit_events"]];
/** The deadline falls inside the replay record's UPDATE, after the Audit Event insert succeeded. */
const AFTER_AUDIT_INSERT: readonly Delayed[] = [
  ["app.idempotency_records"],
  ["app.idempotency_records", "BEFORE UPDATE"],
];

describe("TC-API-ADM-ENT-SALES-003-044 a transaction deadline reached while the Audit Event insert runs is audit_write_failed; a deadline anywhere else stays unavailable (SPEC-160 §36.1 / §42, SPEC-150 §9, OBS-AUD-007, OBS-ALT-035, TST-DB-008, TST-OBS-003, API-IDM-004)", () => {
  it.each(PATHS)(
    "TC-API-ADM-ENT-SALES-003-044 (a) ($path) the deadline inside the Audit insert is audit_write_failed (temporary); nothing is written, and the change's key succeeds once the delays are gone",
    async ({ capacity, key }) => {
      const { actor, offering } = await scene();
      const before = await storedOffering(admin, offering.id);
      await withDelays(IN_AUDIT_INSERT, async () => {
        await expect(
          repositoryFor(runtime.pool).update(capacityInput(actor.ref, offering.ref, capacity, key)),
        ).resolves.toEqual({ status: "audit_write_failed", failure: "temporary" });
        await expectNothingWritten(offering.id, before);
      });
      expect(
        await repositoryFor(runtime.pool).update(capacityInput(actor.ref, offering.ref)),
      ).toMatchObject({ status: "updated" });
    },
  );

  it.each(PATHS)(
    "TC-API-ADM-ENT-SALES-003-044 (b) ($path) the deadline after the Audit insert succeeded (in the replay record's UPDATE) is unavailable, not audit_write_failed; nothing is written",
    async ({ capacity, key }) => {
      const { actor, offering } = await scene();
      const before = await storedOffering(admin, offering.id);
      await withDelays(AFTER_AUDIT_INSERT, async () => {
        await expect(
          repositoryFor(runtime.pool).update(capacityInput(actor.ref, offering.ref, capacity, key)),
        ).resolves.toEqual({ status: "unavailable" });
        await expectNothingWritten(offering.id, before);
      });
    },
  );

  it("TC-API-ADM-ENT-SALES-003-044 (c) the deadline in the Offering's UPDATE, before the Audit insert, is unavailable; nothing is written", async () => {
    const { actor, offering } = await scene();
    const before = await storedOffering(admin, offering.id);
    await withDelays(
      [["app.idempotency_records"], ["app.entry_ticket_offerings", "BEFORE UPDATE"]],
      async () => {
        await expect(
          repositoryFor(runtime.pool).update(capacityInput(actor.ref, offering.ref)),
        ).resolves.toEqual({ status: "unavailable" });
      },
    );
    await expectNothingWritten(offering.id, before);
  });

  it("TC-API-ADM-ENT-SALES-003-044 (d) the deadline before the callback (a connection that never comes), for a request that changes nothing, is unavailable; nothing is written", async () => {
    const { actor, offering } = await scene();
    const before = await storedOffering(admin, offering.id);
    const hanging = hangingConnectPool(runtime.pool, 1);
    await expect(
      repositoryFor(hanging.pool).update(capacityInput(actor.ref, offering.ref, 10, OTHER_KEY)),
    ).resolves.toEqual({ status: "unavailable" });
    expect(hanging.connects()).toBe(1);
    await expectNothingWritten(offering.id, before);
  });

  it("TC-API-ADM-ENT-SALES-003-044 (e) when the Audit insert fails with 40001 and the retry reaches the deadline before its own insert (a connection that never comes), the answer is unavailable, not audit_write_failed; nothing is written", async () => {
    const { actor, offering } = await scene();
    const before = await storedOffering(admin, offering.id);
    for (const { label, capacity, key } of CHANGE_AND_NOOP) {
      const hanging = hangingConnectPool(runtime.pool, 2);
      const fault = await installStatementFault(
        admin,
        "app.audit_events",
        "BEFORE INSERT",
        "40001",
        "once",
      );
      await withFault(fault, async () => {
        await expect(
          repositoryFor(hanging.pool).update(capacityInput(actor.ref, offering.ref, capacity, key)),
          label,
        ).resolves.toEqual({ status: "unavailable" });
        expect(await fault.raised(), label).toBe(1);
      });
      expect(hanging.connects(), label).toBe(2);
      await expectNothingWritten(offering.id, before);
    }
  });
});

describe("TC-API-ADM-ENT-SALES-003-045 over HTTP a transaction deadline reached while the Audit Event insert runs is logged and counted once per request, and the answer is unchanged (SPEC-160 §36.1 / §42, OBS-AUD-012, OBS-ALT-035, TST-OBS-003)", () => {
  const temporaryError = { code: "DATABASE_TEMPORARY_FAILURE", retryable: true, details: null };

  it.each(PATHS)(
    "TC-API-ADM-ENT-SALES-003-045 (a) ($path) 503 DATABASE_TEMPORARY_FAILURE, observability.audit.write_failed logged once and temporary_failure counted once; nothing is written",
    async ({ capacity, key }) => {
      const { actor, offering } = await scene();
      const before = await storedOffering(admin, offering.id);
      const { app, metric } = meteredApp(actor);
      await withDelays(IN_AUDIT_INSERT, async () => {
        const res = await app.update(offering.ref, { sales_capacity: capacity }, key);
        expect(res.status).toBe(503);
        expect(await errorOf(res)).toMatchObject(temporaryError);
        const logs = auditWriteFailures(app.records);
        expect(logs).toHaveLength(1);
        expect(logs[0]).toMatchObject(TEMPORARY_LOG);
        expect(metric.calls).toEqual([counted("temporary_failure")]);
        await expectNothingWritten(offering.id, before);
      });
    },
  );

  it("TC-API-ADM-ENT-SALES-003-045 (b) the deadline after the Audit insert succeeded is the same 503 with no write_failed log and no count; nothing is written", async () => {
    const { actor, offering } = await scene();
    const before = await storedOffering(admin, offering.id);
    const { app, metric } = meteredApp(actor);
    await withDelays(AFTER_AUDIT_INSERT, async () => {
      const res = await app.update(offering.ref, { sales_capacity: 8 });
      expect(res.status).toBe(503);
      expect(await errorOf(res)).toMatchObject(temporaryError);
    });
    expect(auditWriteFailures(app.records)).toEqual([]);
    expect(metric.calls).toEqual([]);
    await expectNothingWritten(offering.id, before);
  });
});

/** A pool of app_api_runtime whose COMMIT answer is lost in the way `options` say (FP.DB.AFTER_COMMIT_SENT_BEFORE_ACK). */
async function lossyCommitPool(options: Parameters<typeof startCommitAcknowledgementDropProxy>[1]) {
  const target = new URL(url as string);
  target.username = "app_api_runtime";
  target.password = "";
  const proxy = await startCommitAcknowledgementDropProxy(target, options);
  const pool = new Pool({ connectionString: proxy.url, ssl: false, max: 1 });
  pool.on("error", () => undefined);
  return {
    pool,
    fired: () => proxy.fired(),
    close: async () => {
      await pool.end();
      await proxy.close();
    },
  };
}

/** The repository update of `input` on a lossy pool: its result, with the COMMIT answer lost exactly once (no retry). */
async function updateLosingCommit(
  input: SalesUpdateInputLike,
  options: Parameters<typeof startCommitAcknowledgementDropProxy>[1] = { mode: "drop_ack" },
): Promise<{ status: string }> {
  const lossy = await lossyCommitPool(options);
  try {
    const result = await repositoryFor(lossy.pool).update(input);
    expect(lossy.fired()).toBe(1);
    return result;
  } finally {
    await lossy.close();
  }
}

/** The stored Offering, the replay records and the number of Audit Events (the repository writes no denial Audit Event). */
const salesState = async (offeringId: string) => ({
  offering: await storedOffering(admin, offeringId),
  records: await salesRecords(admin, OPERATION_ID),
  audits: (await salesWorldCounts(admin)).audits,
});

type Scene = Awaited<ReturnType<typeof scene>>;
const PAST_INSTANT = "2020-01-01T00:00:00.000Z";
const staleInput = ({ actor, offering }: Scene) =>
  updateInput(
    actor.ref,
    offering.ref,
    { salesCapacity: 8 },
    { sales_capacity: 8, expected_updated_at: PAST_INSTANT },
    { expectedUpdatedAt: PAST_INSTANT },
  );

/** Every refusal of the update, each with what makes it and the result a healthy pool gives. */
const REFUSALS: {
  refusal: string;
  prepare: (world: Scene) => Promise<SalesUpdateInputLike>;
  expected: Record<string, unknown>;
}[] = [
  {
    refusal: "not_found",
    prepare: async ({ actor }) =>
      updateInput(
        actor.ref,
        "00000000-0000-4000-8000-0000000006ff",
        { salesCapacity: 8 },
        { sales_capacity: 8 },
      ),
    expected: { status: "not_found" },
  },
  { refusal: "stale", prepare: async (world) => staleInput(world), expected: { status: "stale" } },
  {
    refusal: "rule_violation capacity",
    prepare: async ({ actor, offering }) =>
      updateInput(actor.ref, offering.ref, { salesCapacity: 4 }, { sales_capacity: 4 }),
    expected: {
      status: "rule_violation",
      rule: "capacity",
      counters: {
        salesCapacityBefore: 10,
        salesCapacityAfter: 4,
        heldQuantity: 5,
        committedQuantity: 0,
      },
    },
  },
  {
    refusal: "rule_violation period",
    prepare: async ({ actor, offering }) => {
      // The seeded sales period ends in one day, so a start after it breaks the period rule.
      const startsAt = new Date(Date.now() + 3 * 86_400_000).toISOString();
      return updateInput(
        actor.ref,
        offering.ref,
        { salesStartsAt: startsAt },
        { sales_starts_at: startsAt },
      );
    },
    expected: { status: "rule_violation", rule: "period" },
  },
  {
    refusal: "rule_violation currency",
    prepare: async ({ actor, eventId, offering }) => {
      await seedSalesOffering(admin, eventId);
      return updateInput(actor.ref, offering.ref, { currency: "USD" }, { currency: "USD" });
    },
    expected: { status: "rule_violation", rule: "currency" },
  },
  {
    refusal: "reused",
    prepare: async ({ actor, offering }) => {
      await expect(
        repositoryFor(runtime.pool).update(
          updateInput(actor.ref, offering.ref, { salesCapacity: 8 }, { sales_capacity: 8 }),
        ),
      ).resolves.toMatchObject({ status: "updated" });
      expect(await salesWorldCounts(admin)).toEqual({ records: 1, audits: 1 });
      return updateInput(actor.ref, offering.ref, { salesCapacity: 9 }, { sales_capacity: 9 });
    },
    expected: { status: "reused" },
  },
];

describe("TC-API-ADM-ENT-SALES-003-048 a refusal whose empty COMMIT loses its answer, or meets the transaction deadline, is still answered as that refusal; a success, a NOOP and a replay stay commit_unknown (API-ADM-ENT-SALES-003, REL-DB-006, REL-TMO-003, API-IDM-004)", () => {
  it.each(REFUSALS)(
    "TC-API-ADM-ENT-SALES-003-048 (a) ($refusal) the COMMIT answer is lost: the repository answers the refusal, not commit_unknown; the Offering, the replay records and the Audit Events are as they were",
    async ({ prepare, expected }) => {
      const world = await scene();
      const input = await prepare(world);
      const before = await salesState(world.offering.id);
      expect(await updateLosingCommit(input)).toMatchObject(expected);
      expect(await salesState(world.offering.id)).toEqual(before);
    },
  );

  it("TC-API-ADM-ENT-SALES-003-048 (b) the COMMIT never reaches the server: a stale update is still answered stale; nothing changes", async () => {
    const world = await scene();
    const before = await salesState(world.offering.id);
    expect(await updateLosingCommit(staleInput(world), { mode: "drop_request" })).toEqual({
      status: "stale",
    });
    expect(await salesState(world.offering.id)).toEqual(before);
  });

  it("TC-API-ADM-ENT-SALES-003-048 (c) the 8 s transaction deadline falls while the COMMIT of a stale update is in flight: it is still answered stale; nothing changes", async () => {
    const world = await scene();
    const before = await salesState(world.offering.id);
    const startedAt = performance.now();
    const result = await updateLosingCommit(staleInput(world), {
      mode: "delay_ack",
      delayMs: 9_000,
    });
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(7_990);
    expect(result).toEqual({ status: "stale" });
    expect(await salesState(world.offering.id)).toEqual(before);
  });

  it("TC-API-ADM-ENT-SALES-003-048 (d) control: a request that changes nothing and a replay whose COMMIT answer is lost stay commit_unknown; one record and one Audit Event each", async () => {
    const noop = await scene();
    await expect(
      updateLosingCommit(capacityInput(noop.actor.ref, noop.offering.ref, 10, OTHER_KEY)),
    ).resolves.toEqual({ status: "commit_unknown" });
    expect(await salesWorldCounts(admin)).toEqual({ records: 1, audits: 1 });
    expect((await salesAuditRows(admin, [OPERATION_ID]))[0]).toMatchObject({
      audit_result: "NOOP",
    });

    await resetSalesWorld(admin);
    const replayed = await scene();
    const input = capacityInput(replayed.actor.ref, replayed.offering.ref);
    await expect(repositoryFor(runtime.pool).update(input)).resolves.toMatchObject({
      status: "updated",
    });
    await expect(updateLosingCommit(input)).resolves.toEqual({ status: "commit_unknown" });
    expect(await salesWorldCounts(admin)).toEqual({ records: 1, audits: 1 });
  });
});

/**
 * An app whose `update` runs on a pool that loses the COMMIT answer; the reads and the denial Audit Event run on the healthy
 * runtime pool (a lost answer to the denial's own COMMIT would be counted as a failed write and hide what is asserted).
 */
async function withLossyUpdateApp(
  actor: { ref: string; authSubject: string },
  work: (rig: ReturnType<typeof meteredApp> & { fired: () => number }) => Promise<void>,
): Promise<void> {
  const lossy = await lossyCommitPool({ mode: "drop_ack" });
  try {
    const metric = createRecordingAuditWriteFailureMetrics();
    const store = {
      ...(storeFor(runtime.pool) as object),
      update: (storeFor(lossy.pool) as { update: unknown }).update,
    };
    const app = salesDbApp({ store, actor, auditWriteFailures: metric });
    await work({ app, metric, fired: lossy.fired });
  } finally {
    await lossy.close();
  }
}

const denialRow = (targetRef: string, reasonCode: string) => ({
  audit_event_type: "PRIVILEGED_OPERATION_DENIED",
  audit_result: "REJECTED",
  reason_code: reasonCode,
  target_ref: targetRef,
  actor_type: "ADMINISTRATOR",
  effective_role: "ADMINISTRATOR",
});

describe("TC-API-ADM-ENT-SALES-003-049 over HTTP a refusal whose empty COMMIT loses its answer is its 409 / 422 / 404 and writes its denial Audit Event as usual; a change stays 503 (API-ADM-ENT-SALES-003, SPEC-160 §36.3, OBS-AUD-012, REL-DB-006)", () => {
  it("TC-API-ADM-ENT-SALES-003-049 (a) a stale expected_updated_at is 409 STATE_CONFLICT with one REJECTED Audit Event, no record and no write failure; the same key is judged again on a healthy pool", async () => {
    const { actor, offering } = await scene();
    const before = await storedOffering(admin, offering.id);
    const body = { sales_capacity: 8, expected_updated_at: PAST_INSTANT };
    await withLossyUpdateApp(actor, async ({ app, metric, fired }) => {
      const res = await app.update(offering.ref, body);
      expect(res.status).toBe(409);
      expect(await errorOf(res)).toMatchObject({ code: "STATE_CONFLICT" });
      expect(fired()).toBe(1);
      const audits = await salesAuditRows(admin, [OPERATION_ID]);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject(denialRow(offering.ref, "STATE_CONFLICT"));
      expect(audits[0]?.safe_change_summary).toEqual({});
      expect(await salesRecords(admin, OPERATION_ID)).toEqual([]);
      expect(await storedOffering(admin, offering.id)).toEqual(before);
      expect(auditWriteFailures(app.records)).toEqual([]);
      expect(metric.calls).toEqual([]);
    });
    // No record was left, so the same key and body is judged again (not replayed).
    const again = await appFor(actor).update(offering.ref, body);
    expect(again.status).toBe(409);
    expect(await salesAuditRows(admin, [OPERATION_ID])).toHaveLength(2);
  });

  it("TC-API-ADM-ENT-SALES-003-049 (b) a capacity below the held quantity is 422 DOMAIN_RULE_VIOLATION with one REJECTED Audit Event with the four counters, no record and no write failure", async () => {
    const { actor, offering } = await scene();
    const before = await storedOffering(admin, offering.id);
    await withLossyUpdateApp(actor, async ({ app, metric, fired }) => {
      const res = await app.update(offering.ref, { sales_capacity: 4 });
      expect(res.status).toBe(422);
      expect(await errorOf(res)).toMatchObject({ code: "DOMAIN_RULE_VIOLATION" });
      expect(fired()).toBe(1);
      const audits = await salesAuditRows(admin, [OPERATION_ID]);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject(denialRow(offering.ref, "DOMAIN_RULE_VIOLATION"));
      expect(audits[0]?.safe_change_summary).toEqual({
        sales_capacity_before: 10,
        sales_capacity_after: 4,
        held_quantity: 5,
        committed_quantity: 0,
      });
      expect(await salesRecords(admin, OPERATION_ID)).toEqual([]);
      expect(await storedOffering(admin, offering.id)).toEqual(before);
      expect(auditWriteFailures(app.records)).toEqual([]);
      expect(metric.calls).toEqual([]);
    });
  });

  it("TC-API-ADM-ENT-SALES-003-049 (c) an unknown offering_ref is 404 RESOURCE_NOT_FOUND with no Audit Event and no record", async () => {
    const { actor } = await scene();
    await withLossyUpdateApp(actor, async ({ app, fired }) => {
      const res = await app.update("00000000-0000-4000-8000-0000000006ff", { sales_capacity: 8 });
      expect(res.status).toBe(404);
      expect(await errorOf(res)).toMatchObject({ code: "RESOURCE_NOT_FOUND" });
      expect(fired()).toBe(1);
      expect(await salesWorldCounts(admin)).toEqual({ records: 0, audits: 0 });
    });
  });

  it("TC-API-ADM-ENT-SALES-003-049 (d) the same key with another body is 409 IDEMPOTENCY_KEY_REUSED; the COMMITTED Audit Event of the first request stays the only one", async () => {
    const { actor, offering } = await scene();
    expect((await appFor(actor).update(offering.ref, { sales_capacity: 8 })).status).toBe(200);
    await withLossyUpdateApp(actor, async ({ app, fired }) => {
      const res = await app.update(offering.ref, { sales_capacity: 9 });
      expect(res.status).toBe(409);
      expect(await errorOf(res)).toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
      expect(fired()).toBe(1);
      const audits = await salesAuditRows(admin, [OPERATION_ID]);
      expect(audits.map((row) => row.audit_result)).toEqual(["COMMITTED"]);
      expect(await salesWorldCounts(admin)).toEqual({ records: 1, audits: 1 });
    });
  });

  it("TC-API-ADM-ENT-SALES-003-049 (e) control: a change whose COMMIT answer is lost is 503 DATABASE_TEMPORARY_FAILURE; the commit was durable (one COMMITTED Audit Event, no REJECTED) and no write failure is logged or counted", async () => {
    const { actor, offering } = await scene();
    await withLossyUpdateApp(actor, async ({ app, metric, fired }) => {
      const res = await app.update(offering.ref, { sales_capacity: 8 });
      expect(res.status).toBe(503);
      expect(await errorOf(res)).toMatchObject({
        code: "DATABASE_TEMPORARY_FAILURE",
        retryable: true,
      });
      expect(fired()).toBe(1);
      const audits = await salesAuditRows(admin, [OPERATION_ID]);
      expect(audits.map((row) => row.audit_result)).toEqual(["COMMITTED"]);
      expect(auditWriteFailures(app.records)).toEqual([]);
      expect(metric.calls).toEqual([]);
    });
  });
});
