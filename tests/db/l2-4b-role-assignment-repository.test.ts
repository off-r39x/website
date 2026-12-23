// PR-L2-4b C1 (TC-DB-008-002 and TC-SEC-AZ-012-001, G3 / G4 on a real PostgreSQL 17): the Role Assignment repository of
// API-ADM-ROL-002 / API-ADM-ROL-003 (SPEC-110 §48, UCR-110-024) on the app_api_runtime role (verified TLS).
//
// TC-DB-008-002 (SPEC-170 TST-DB-008, TST-OBS-003, SPEC-160 OBS-AUD-007, FP.AUDIT.INSERT_FAILURE): when the Audit Event cannot be
// written the transaction does not succeed: the repository's grant and deactivate reject with SQLSTATE 42501, the Role Assignment
// is not changed and no replay record is left; over HTTP the answer is 500 INTERNAL_ERROR (42501 is not a temporary failure).
// The fault is a REVOKE in this test only (the precedent of tests/db/foundation-audit-events.test.ts); production has no hook.
//
// TC-SEC-AZ-012-001 (SPEC-140 SEC-AZ-012, SPEC-100 §14.2 / §47 / §48, DB-AUTH-002, DB-IDM-002, AR-ROLE-009): the order of the
// statements the transaction sends - SAVEPOINT, the replay record (before any business row lock), the Administrator-set advisory
// lock (an Administrator's grant or deactivation only), the Actor's `FOR SHARE`, the target's `FOR UPDATE`, the count of the other
// active Administrators (a deactivation of an Administrator only), the write, the Audit Event, the record's result - read from a
// recording pool that passes every statement through; and the count the server answers (the target, a REVOKED Administrator and a
// Staff are not counted). The labelled statements are compared; a statement a label does not name (the summary read-back, BEGIN,
// COMMIT, the lookup) is not part of the order. Needs TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without
// them. Synthetic data only. Written before the repository's grant / deactivate and the routes exist, so each case fails until
// PR-L2-4b C3 / C4.
import { readFile } from "node:fs/promises";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as dbPackage from "../../packages/db/src/index.ts";
import {
  deactivateInput,
  grantInput,
  type RoleDeactivateInputLike,
  type RoleGrantInputLike,
  roleDbApp,
} from "../harness/api/role-assignment-rig.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { recordingPool } from "../harness/db/role-assignment-faults.ts";
import {
  giveRevokedRole,
  giveRole,
  resetRoleWorld,
  roleRecords,
  roleWorldCounts,
  seedMember,
  storedRoleAssignments,
} from "../harness/db/role-assignment-fixtures.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 60000 });

let admin: Client;
let runtime: ReturnType<typeof dbPackage.createDatabase>;

/** The repository on `pool`, with the mutation functions the plan names (C3) looked up by name, so that this file compiles before they exist. */
type MutationRepository = {
  grant(input: RoleGrantInputLike): Promise<unknown>;
  deactivate(input: RoleDeactivateInputLike): Promise<unknown>;
};
const repositoryFor = (pool: Pool): MutationRepository =>
  dbPackage.createRoleAssignmentRepository(pool) as unknown as MutationRepository;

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
  await resetRoleWorld(admin);
});

const auditInsertAllowed = async (): Promise<boolean> =>
  (
    await admin.query(
      "SELECT has_table_privilege('app_api_runtime', 'app.audit_events', 'INSERT') AS allowed",
    )
  ).rows[0].allowed as boolean;

/** Runs `work` with INSERT on app.audit_events taken from the runtime role (FP.AUDIT.INSERT_FAILURE) and gives it back. */
async function withoutAuditInsert<T>(work: () => Promise<T>): Promise<T> {
  await admin.query("REVOKE INSERT ON app.audit_events FROM app_api_runtime");
  try {
    expect(await auditInsertAllowed()).toBe(false);
    return await work();
  } finally {
    await admin.query("GRANT INSERT ON app.audit_events TO app_api_runtime");
    expect(await auditInsertAllowed()).toBe(true);
  }
}

describe("TC-DB-008-002 an Audit Event that cannot be written fails the whole Role Assignment transaction (SPEC-170 TST-DB-008, TST-OBS-003, FP.AUDIT.INSERT_FAILURE, OBS-AUD-007, SPEC-160 §36.1)", () => {
  it("TC-DB-008-002 (a) the repository's grant rejects with SQLSTATE 42501: no Role Assignment is written and no replay record is left; once the privilege is back the same request with the same key succeeds", async () => {
    const actor = await seedMember(admin);
    const target = await seedMember(admin);
    await giveRole(admin, actor, "ADMINISTRATOR");
    const before = await roleWorldCounts(admin);
    await withoutAuditInsert(async () => {
      await expect(
        repositoryFor(runtime.pool).grant(grantInput(actor.ref, target.ref, "STAFF")),
      ).rejects.toMatchObject({ code: "42501" });
    });
    expect(await roleWorldCounts(admin)).toEqual(before);
    expect(
      (await storedRoleAssignments(admin)).filter((row) => row.targetProfileRef === target.ref),
    ).toEqual([]);
    expect(await roleRecords(admin, "API-ADM-ROL-002")).toEqual([]);
    const retry = await repositoryFor(runtime.pool).grant(
      grantInput(actor.ref, target.ref, "STAFF"),
    );
    expect(retry).toMatchObject({ status: "created" });
    expect(await roleRecords(admin, "API-ADM-ROL-002")).toHaveLength(1);
  });

  it("TC-DB-008-002 (b) the repository's deactivate rejects with SQLSTATE 42501: the assignment stays ACTIVE (revoked_at and revoked_by are null) and no replay record is left", async () => {
    const actor = await seedMember(admin);
    const other = await seedMember(admin);
    const staff = await seedMember(admin);
    await giveRole(admin, actor, "ADMINISTRATOR");
    const adminRole = await giveRole(admin, other, "ADMINISTRATOR");
    const staffRole = await giveRole(admin, staff, "STAFF");
    const before = await roleWorldCounts(admin);
    const rowsBefore = await storedRoleAssignments(admin);
    for (const [assignment, role, profile] of [
      [adminRole, "ADMINISTRATOR", other],
      [staffRole, "STAFF", staff],
    ] as const) {
      await withoutAuditInsert(async () => {
        await expect(
          repositoryFor(runtime.pool).deactivate(
            deactivateInput(actor.ref, {
              roleAssignmentRef: assignment.ref,
              targetProfileRef: profile.ref,
              role,
            }),
          ),
        ).rejects.toMatchObject({ code: "42501" });
      });
    }
    expect(await roleWorldCounts(admin)).toEqual(before);
    expect(await storedRoleAssignments(admin)).toEqual(rowsBefore);
    expect(await roleRecords(admin, "API-ADM-ROL-003")).toEqual([]);
  });

  it("TC-DB-008-002 (c) over HTTP the grant and the deactivation are 500 INTERNAL_ERROR (details null, no data; 42501 is not a temporary failure, so no 503) and nothing is written; the same keys succeed when the privilege is back", async () => {
    const actor = await seedMember(admin);
    const target = await seedMember(admin);
    const other = await seedMember(admin);
    await giveRole(admin, actor, "ADMINISTRATOR");
    const otherRole = await giveRole(admin, other, "STAFF");
    const before = await roleWorldCounts(admin);
    // One app per request: the Stage 2 burst of the class role_assignment (3 per 10 s) is not what this case is about.
    const appFor = () =>
      roleDbApp({ store: dbPackage.createRoleAssignmentRepository(runtime.pool), actor });
    await withoutAuditInsert(async () => {
      const grant = await appFor().grant({ target_profile_ref: target.ref, role: "STAFF" });
      expect(grant.status).toBe(500);
      const grantBody = (await grant.json()) as { data?: unknown; error: Record<string, unknown> };
      expect(grantBody.error).toMatchObject({ code: "INTERNAL_ERROR", details: null });
      expect(grantBody).not.toHaveProperty("data");
      const deactivate = await appFor().deactivate(otherRole.ref);
      expect(deactivate.status).toBe(500);
      expect(((await deactivate.json()) as { error: { code: string } }).error.code).toBe(
        "INTERNAL_ERROR",
      );
    });
    expect(await roleWorldCounts(admin)).toEqual(before);
    expect((await appFor().grant({ target_profile_ref: target.ref, role: "STAFF" })).status).toBe(
      201,
    );
    expect((await appFor().deactivate(otherRole.ref)).status).toBe(200);
  });
});

// ---- TC-SEC-AZ-012-001 ----------------------------------------------------------------------------------------------------------

const LABELS: [string, RegExp][] = [
  ["SAVEPOINT", /^\s*savepoint\s+role_assignment\b/i],
  ["CLAIM", /insert\s+into\s+app\.idempotency_records/i],
  ["RESULT", /update\s+app\.idempotency_records/i],
  ["LOCK", /pg_advisory_xact_lock/i],
  ["AUDIT", /insert\s+into\s+"?app"?\."?audit_events"?/i],
  ["INSERT_ROLE", /insert\s+into\s+app\.role_assignments/i],
  ["UPDATE_ROLE", /^\s*update\s+app\.role_assignments/i],
  ["COUNT", /count\(\s*\*\s*\)/i],
  ["RESOLVE", /auth_read\.identity_directory/i],
  ["ACTOR_SHARE", /for\s+share/i],
  ["TARGET_UPDATE", /for\s+update/i],
];
const labelOf = (text: string): string | undefined =>
  LABELS.find(([, pattern]) => pattern.test(text))?.[0];
const COUNT_STATEMENT = /count\(\s*\*\s*\)/i;

/** A: the Actor (ACTIVE Administrator); B: the target Administrator; C: a REVOKED Administrator; D: an ACTIVE Staff. */
async function world() {
  const a = await seedMember(admin);
  const b = await seedMember(admin);
  const c = await seedMember(admin);
  const d = await seedMember(admin);
  const x = await seedMember(admin);
  await giveRole(admin, a, "ADMINISTRATOR");
  const bRole = await giveRole(admin, b, "ADMINISTRATOR");
  await giveRevokedRole(admin, c, "ADMINISTRATOR");
  const dRole = await giveRole(admin, d, "STAFF");
  return { a, b, c, d, x, bRole, dRole };
}

describe("TC-SEC-AZ-012-001 the Administrator-set lock, the Actor's FOR SHARE and the count of the others come in the order SPEC-100 §14.2 / §48 and SEC-AZ-012 give, and the count is the active Administrators other than the target (SEC-AZ-012, DB-AUTH-002, DB-IDM-002, AR-ROLE-009)", () => {
  it("TC-SEC-AZ-012-001 (a) the deactivation of an Administrator sends: SAVEPOINT, the replay record, the advisory lock, the Actor's FOR SHARE, the target's FOR UPDATE, the count, the UPDATE, the Audit Event, the record's result", async () => {
    const w = await world();
    const recording = recordingPool(runtime.pool);
    const app = roleDbApp({
      store: dbPackage.createRoleAssignmentRepository(recording.pool),
      actor: w.a,
    });
    const res = await app.deactivate(w.bRole.ref);
    expect(res.status).toBe(200);
    expect(
      recording
        .statements()
        .map(labelOf)
        .filter((label) => label !== undefined),
    ).toEqual([
      "SAVEPOINT",
      "CLAIM",
      "LOCK",
      "ACTOR_SHARE",
      "TARGET_UPDATE",
      "COUNT",
      "UPDATE_ROLE",
      "AUDIT",
      "RESULT",
    ]);
  });

  it("TC-SEC-AZ-012-001 (b) the count the server answers for that deactivation is 1: the Actor is counted; the target, a REVOKED Administrator and an ACTIVE Staff are not", async () => {
    const w = await world();
    const recording = recordingPool(runtime.pool);
    const app = roleDbApp({
      store: dbPackage.createRoleAssignmentRepository(recording.pool),
      actor: w.a,
    });
    expect((await app.deactivate(w.bRole.ref)).status).toBe(200);
    const counts = recording.resultsOf(COUNT_STATEMENT);
    expect(counts).toHaveLength(1);
    const rows = counts[0] as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    expect(Number(Object.values(rows[0] as Record<string, unknown>)[0])).toBe(1);
  });

  it("TC-SEC-AZ-012-001 (c) the deactivation of a Staff sends no advisory lock and no count: SAVEPOINT, the replay record, the Actor's FOR SHARE, the target's FOR UPDATE, the UPDATE, the Audit Event, the record's result", async () => {
    const w = await world();
    const recording = recordingPool(runtime.pool);
    const app = roleDbApp({
      store: dbPackage.createRoleAssignmentRepository(recording.pool),
      actor: w.a,
    });
    expect((await app.deactivate(w.dRole.ref)).status).toBe(200);
    expect(
      recording
        .statements()
        .map(labelOf)
        .filter((label) => label !== undefined),
    ).toEqual([
      "SAVEPOINT",
      "CLAIM",
      "ACTOR_SHARE",
      "TARGET_UPDATE",
      "UPDATE_ROLE",
      "AUDIT",
      "RESULT",
    ]);
  });

  it("TC-SEC-AZ-012-001 (d) the grant of an Administrator sends: SAVEPOINT, the replay record, the target's resolution, the advisory lock, the Actor's FOR SHARE, the existing check FOR UPDATE, the INSERT, the Audit Event, the record's result", async () => {
    const w = await world();
    const recording = recordingPool(runtime.pool);
    const app = roleDbApp({
      store: dbPackage.createRoleAssignmentRepository(recording.pool),
      actor: w.a,
    });
    const res = await app.grant({ target_profile_ref: w.x.ref, role: "ADMINISTRATOR" });
    expect(res.status).toBe(201);
    expect(
      recording
        .statements()
        .map(labelOf)
        .filter((label) => label !== undefined),
    ).toEqual([
      "SAVEPOINT",
      "CLAIM",
      "RESOLVE",
      "LOCK",
      "ACTOR_SHARE",
      "TARGET_UPDATE",
      "INSERT_ROLE",
      "AUDIT",
      "RESULT",
    ]);
  });

  it("TC-SEC-AZ-012-001 (e) the grant of a Staff sends no advisory lock: SAVEPOINT, the replay record, the target's resolution, the Actor's FOR SHARE, the existing check, the INSERT, the Audit Event, the record's result", async () => {
    const w = await world();
    const recording = recordingPool(runtime.pool);
    const app = roleDbApp({
      store: dbPackage.createRoleAssignmentRepository(recording.pool),
      actor: w.a,
    });
    const res = await app.grant({ target_profile_ref: w.x.ref, role: "STAFF" });
    expect(res.status).toBe(201);
    expect(
      recording
        .statements()
        .map(labelOf)
        .filter((label) => label !== undefined),
    ).toEqual([
      "SAVEPOINT",
      "CLAIM",
      "RESOLVE",
      "ACTOR_SHARE",
      "TARGET_UPDATE",
      "INSERT_ROLE",
      "AUDIT",
      "RESULT",
    ]);
  });

  it("TC-SEC-AZ-012-001 (f) a refusal after the record stops before the write: a deactivation by oneself sends the SAVEPOINT and the record, then no count, no UPDATE and no row lock on the target (the transaction is rolled back to the SAVEPOINT and commits empty: no record is left; the denial audit is written by its own short transaction afterwards)", async () => {
    const w = await world();
    const aRole = (await storedRoleAssignments(admin)).find(
      (row) => row.targetProfileRef === w.a.ref && row.role === "ADMINISTRATOR",
    );
    expect(aRole).toBeDefined();
    const recording = recordingPool(runtime.pool);
    const app = roleDbApp({
      store: dbPackage.createRoleAssignmentRepository(recording.pool),
      actor: w.a,
    });
    const res = await app.deactivate(aRole?.ref ?? "");
    expect(res.status).toBe(403);
    const labels = recording
      .statements()
      .map(labelOf)
      .filter((label) => label !== undefined);
    expect(labels.slice(0, 2)).toEqual(["SAVEPOINT", "CLAIM"]);
    for (const forbidden of ["COUNT", "UPDATE_ROLE", "TARGET_UPDATE"])
      expect(labels, forbidden).not.toContain(forbidden);
    expect(await roleRecords(admin, "API-ADM-ROL-003")).toEqual([]);
  });
});
