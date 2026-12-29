// PR-L2-4b C1 (G4 / G3 on a real PostgreSQL 17): API-ADM-ROL-002 (Grant Role Assignment) and API-ADM-ROL-003 (Deactivate Role
// Assignment), SPEC-110 §48 (UCR-110-024), SPEC-100 app.role_assignments / app.audit_events / app.idempotency_records, SPEC-060
// AR-ROLE-005 / 008 / 009, SPEC-160 §24 / §36.3 / §37, through createApp with the real Role Assignment repository as
// app_api_runtime (verified TLS), a stub verifier and Principal source (tests/harness/api/role-assignment-rig.ts `roleDbApp`) and a
// recording logger. What each request wrote is read back by the setup identity in its own SQL (the runtime role cannot read the
// Audit Event or the replay record). Needs TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them.
// Rule IDs and fixtures: see tests/traceability/test-manifest.json.
// Synthetic data only; the Auth Identities are synthetic-provider rows with reserved example.test addresses.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as dbPackage from "../../packages/db/src/index.ts";
import {
  auditWriteFailures,
  KEY,
  lastAdminProtections,
  OTHER_KEY,
  type RoleDbApp,
  roleDbApp,
} from "../harness/api/role-assignment-rig.ts";
import { startCommitAcknowledgementDropProxy } from "../harness/db/commit-proxy.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { substituteStatementResult } from "../harness/db/role-assignment-faults.ts";
import {
  auditShareTransactionWithRow,
  giveRevokedRole,
  giveRole,
  resetRoleWorld,
  revokeDirectly,
  roleAuditRows,
  roleRecords,
  roleWorldCounts,
  type Seeded,
  type SeededProfile,
  seedMember,
  storedRoleAssignments,
} from "../harness/db/role-assignment-fixtures.ts";
import { BC_INSTANT, setInstant } from "../harness/db/timestamp-range.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 60000 });

let admin: Client;
let runtime: ReturnType<typeof dbPackage.createDatabase>;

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

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
type Body = {
  data?: Record<string, unknown>;
  meta?: { request_id: string };
  error?: { code: string; request_id: string; details: unknown };
};
const bodyOf = async (res: Response): Promise<Body> => (await res.json()) as Body;

/** A new app per request: its own in-memory limiter, so that Stage 2 never limits the case under test. */
const appFor = (
  actor: SeededProfile,
  store: unknown = dbPackage.createRoleAssignmentRepository(runtime.pool),
): RoleDbApp => roleDbApp({ store, actor });

const rowsOf = async (profile: Seeded, role?: string) =>
  (await storedRoleAssignments(admin)).filter(
    (row) => row.targetProfileRef === profile.ref && (role === undefined || row.role === role),
  );
const ADMIN_OPS = ["API-ADM-ROL-002", "API-ADM-ROL-003"] as const;

/** The Actor A (an ACTIVE Administrator) and a target profile T that the directory knows. */
async function scene() {
  const a = await seedMember(admin);
  const t = await seedMember(admin);
  const aRole = await giveRole(admin, a, "ADMINISTRATOR");
  return { a, t, aRole };
}

describe("TC-API-ADM-ROL-002-003 a grant to a member creates one ACTIVE Role Assignment, one COMMITTED Audit Event and one replay record in one transaction (SPEC-110 §48 ROL-002, SPEC-100 DB-AUTH-002, OBS-AUD-005, SEC-AZ-012)", () => {
  it("TC-API-ADM-ROL-002-003 (a) a Staff grant is 201 with the eight-key summary; the row, the Audit Event and the record agree (D-9 values; the Audit Event's occurred_at is the row's granted_at)", async () => {
    const { a, t } = await scene();
    const res = await appFor(a).grant({ target_profile_ref: t.ref, role: "STAFF" });
    expect(res.status).toBe(201);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = await bodyOf(res);
    const rows = await rowsOf(t);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row).toMatchObject({
      targetProfileRef: t.ref,
      role: "STAFF",
      state: "ACTIVE",
      revokedAt: null,
      grantedByProfileRef: a.ref,
      revokedByProfileRef: null,
    });
    expect(body.data).toEqual({
      role_assignment_ref: row.ref,
      target_profile_ref: t.ref,
      role: "STAFF",
      state: "ACTIVE",
      granted_at: row.grantedAt,
      revoked_at: null,
      granted_by_profile_ref: a.ref,
      revoked_by_profile_ref: null,
    });
    expect(body.meta?.request_id).toMatch(UUID);
    const audits = await roleAuditRows(admin, ADMIN_OPS);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      audit_event_type: "PRIVILEGED_OPERATION",
      audit_result: "COMMITTED",
      precondition_result: "PASSED",
      actor_type: "ADMINISTRATOR",
      actor_ref: a.ref,
      effective_role: "ADMINISTRATOR",
      capability: "role_assignment.manage",
      operation_id: "API-ADM-ROL-002",
      request_id: body.meta?.request_id,
      target_type: "ROLE_ASSIGNMENT",
      target_ref: row.ref,
      before_state: null,
      after_state: "ACTIVE",
      changed_fields: ["role", "state"],
      transport_idempotency_fp: null,
      times_equal: true,
    });
    expect(audits[0]?.safe_change_summary).toEqual({ role: "STAFF", target_profile_ref: t.ref });
    expect(audits[0]?.operation_execution_id).toMatch(UUID);
    expect(await auditShareTransactionWithRow(admin, row.ref, "granted_at")).toBe(true);
    const records = await roleRecords(admin, "API-ADM-ROL-002");
    expect(records).toEqual([
      expect.objectContaining({
        principal_profile_ref: a.ref,
        result_ref_type: "ROLE_ASSIGNMENT",
        result_refs: [row.ref],
      }),
    ]);
  });

  it("TC-API-ADM-ROL-002-003 (b) an Administrator grant is 201 (role ADMINISTRATOR, ACTIVE) and a member who holds STAFF can be granted ADMINISTRATOR as a second, separate row; no row of the Actor changes", async () => {
    const { a, t } = await scene();
    await giveRole(admin, t, "STAFF");
    const before = await rowsOf(a);
    const res = await appFor(a).grant({
      target_profile_ref: t.ref.toUpperCase(),
      role: "ADMINISTRATOR",
    });
    expect(res.status).toBe(201);
    expect((await bodyOf(res)).data).toMatchObject({
      target_profile_ref: t.ref,
      role: "ADMINISTRATOR",
      state: "ACTIVE",
    });
    expect((await rowsOf(t)).map((row) => [row.role, row.state])).toEqual([
      ["STAFF", "ACTIVE"],
      ["ADMINISTRATOR", "ACTIVE"],
    ]);
    expect(await rowsOf(a)).toEqual(before);
  });

  it("TC-API-ADM-ROL-002-003 (c) the request's own values decide nothing: a Staff grant whose body carries no Actor still records the verified Actor as the granter, and the Audit Event holds no Email, token, Auth Subject or Idempotency-Key", async () => {
    const { a, t } = await scene();
    const res = await appFor(a).grant({ target_profile_ref: t.ref, role: "STAFF" }, KEY, {
      "X-Profile-Ref": t.ref,
    });
    expect(res.status).toBe(201);
    expect((await rowsOf(t))[0]?.grantedByProfileRef).toBe(a.ref);
    const text = JSON.stringify(await roleAuditRows(admin, ADMIN_OPS));
    expect(text).not.toContain("example.");
    expect(text).not.toContain(a.authSubject);
    expect(text).not.toContain(t.authSubject);
    expect(text).not.toContain(KEY);
  });
});

describe("TC-API-ADM-ROL-002-004 the same key replays the recorded outcome (API-IDM-004..007, SPEC-110 §18.1, S-3)", () => {
  it("TC-API-ADM-ROL-002-004 (a) the same key and body again is 200 with the same summary; no row, no Audit Event and no record is added", async () => {
    const { a, t } = await scene();
    const first = await appFor(a).grant({ target_profile_ref: t.ref, role: "STAFF" });
    expect(first.status).toBe(201);
    const firstBody = await bodyOf(first);
    const before = await roleWorldCounts(admin);
    const second = await appFor(a).grant({ target_profile_ref: t.ref, role: "STAFF" });
    expect(second.status).toBe(200);
    expect((await bodyOf(second)).data).toEqual(firstBody.data);
    expect(await roleWorldCounts(admin)).toEqual(before);
  });

  it("TC-API-ADM-ROL-002-004 (b) the replay after the assignment was deactivated shows the current state REVOKED with the 200 status; no new row is created", async () => {
    const { a, t } = await scene();
    const first = await appFor(a).grant({ target_profile_ref: t.ref, role: "STAFF" });
    const ref = (await bodyOf(first)).data?.role_assignment_ref as string;
    expect((await appFor(a).deactivate(ref, OTHER_KEY)).status).toBe(200);
    const before = await roleWorldCounts(admin);
    const replay = await appFor(a).grant({ target_profile_ref: t.ref, role: "STAFF" });
    expect(replay.status).toBe(200);
    expect((await bodyOf(replay)).data).toMatchObject({
      role_assignment_ref: ref,
      state: "REVOKED",
      revoked_by_profile_ref: a.ref,
    });
    expect(await roleWorldCounts(admin)).toEqual(before);
    expect((await rowsOf(t)).map((row) => row.state)).toEqual(["REVOKED"]);
  });

  it("TC-API-ADM-ROL-002-004 (c) the same key with another body (another role, another target) is 409 IDEMPOTENCY_KEY_REUSED and nothing is written", async () => {
    const { a, t } = await scene();
    const other = await seedMember(admin);
    expect((await appFor(a).grant({ target_profile_ref: t.ref, role: "STAFF" })).status).toBe(201);
    const before = await roleWorldCounts(admin);
    for (const body of [
      { target_profile_ref: t.ref, role: "ADMINISTRATOR" },
      { target_profile_ref: other.ref, role: "STAFF" },
    ] as const) {
      const res = await appFor(a).grant(body);
      expect(res.status).toBe(409);
      const out = await bodyOf(res);
      expect(out.error).toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED", details: null });
      expect(out).not.toHaveProperty("data");
    }
    expect(await roleWorldCounts(admin)).toEqual(before);
  });
});

describe("TC-API-ADM-ROL-002-005 a grant to someone who already holds the Role is 200, not a second row (SPEC-110 §48 ROL-002, ux_role_assignments_profile_role_active, G-6)", () => {
  it("TC-API-ADM-ROL-002-005 (a) another key on an ACTIVE assignment is 200 with that assignment; no row is added, and one NOOP Audit Event (before = after, no changed field) records it", async () => {
    const { a, t } = await scene();
    const first = await appFor(a).grant({ target_profile_ref: t.ref, role: "STAFF" });
    const firstBody = await bodyOf(first);
    const ref = firstBody.data?.role_assignment_ref as string;
    const res = await appFor(a).grant({ target_profile_ref: t.ref, role: "STAFF" }, OTHER_KEY);
    expect(res.status).toBe(200);
    expect((await bodyOf(res)).data).toEqual(firstBody.data);
    expect(await rowsOf(t)).toHaveLength(1);
    const audits = await roleAuditRows(admin, ADMIN_OPS);
    expect(audits.map((row) => row.audit_result)).toEqual(["COMMITTED", "NOOP"]);
    expect(audits[1]).toMatchObject({
      audit_event_type: "PRIVILEGED_OPERATION",
      precondition_result: "PASSED",
      operation_id: "API-ADM-ROL-002",
      target_type: "ROLE_ASSIGNMENT",
      target_ref: ref,
      before_state: "ACTIVE",
      after_state: "ACTIVE",
      changed_fields: [],
    });
    expect(audits[1]?.safe_change_summary).toEqual({ role: "STAFF", target_profile_ref: t.ref });
  });

  it("TC-API-ADM-ROL-002-005 (b) a member whose assignment of that Role was REVOKED is granted it again as a new ACTIVE row; the REVOKED row stays", async () => {
    const { a, t } = await scene();
    await giveRevokedRole(admin, t, "STAFF");
    const res = await appFor(a).grant({ target_profile_ref: t.ref, role: "STAFF" });
    expect(res.status).toBe(201);
    expect((await rowsOf(t, "STAFF")).map((row) => row.state)).toEqual(["REVOKED", "ACTIVE"]);
  });
});

describe("TC-API-ADM-ROL-002-006 the target is resolved first (SPEC-110 §48 ROL-002 step 1, G-7, API-ERR-001)", () => {
  it("TC-API-ADM-ROL-002-006 (a) a Profile that does not exist and a Profile the Identity Directory does not know are 404 RESOURCE_NOT_FOUND with nothing written (no row, no record, no Audit Event)", async () => {
    const { a } = await scene();
    const unknown = await seedMember(admin, { directory: false });
    const before = await roleWorldCounts(admin);
    for (const target of [unknown.ref, "00000000-0000-4000-8000-0000000fffff"]) {
      const res = await appFor(a).grant({ target_profile_ref: target, role: "STAFF" });
      expect(res.status, target).toBe(404);
      const body = await bodyOf(res);
      expect(body.error, target).toMatchObject({ code: "RESOURCE_NOT_FOUND", details: null });
      expect(body, target).not.toHaveProperty("data");
    }
    expect(await roleWorldCounts(admin)).toEqual(before);
  });

  it("TC-API-ADM-ROL-002-006 (b) a member whose Email is not verified yet is still granted (email_verified is not required of the target): 201", async () => {
    const { a } = await scene();
    const unverified = await seedMember(admin, { verified: false });
    const res = await appFor(a).grant({ target_profile_ref: unverified.ref, role: "STAFF" });
    expect(res.status).toBe(201);
    expect(await rowsOf(unverified, "STAFF")).toHaveLength(1);
  });
});

describe("TC-TST-IDM-008-001 a replay record that is gone or expired no longer replays: the same key is a new request that finds the existing assignment (SPEC-110 §18.1, API-IDM-009, TST-IDM-008)", () => {
  it("TC-TST-IDM-008-001 (a) after the record is deleted, the same key again is 200 (the assignment exists), and ACTIVE stays one", async () => {
    const { a, t } = await scene();
    expect((await appFor(a).grant({ target_profile_ref: t.ref, role: "STAFF" })).status).toBe(201);
    await admin.query("DELETE FROM app.idempotency_records WHERE operation_id = 'API-ADM-ROL-002'");
    const res = await appFor(a).grant({ target_profile_ref: t.ref, role: "STAFF" });
    expect(res.status).toBe(200);
    expect((await rowsOf(t, "STAFF")).filter((row) => row.state === "ACTIVE")).toHaveLength(1);
  });

  it("TC-TST-IDM-008-001 (b) after the record is older than 24 hours (created_at and expires_at both moved back), the same key again is 200 and ACTIVE stays one", async () => {
    const { a, t } = await scene();
    expect((await appFor(a).grant({ target_profile_ref: t.ref, role: "STAFF" })).status).toBe(201);
    await admin.query(
      "UPDATE app.idempotency_records SET created_at = created_at - interval '25 hours', expires_at = expires_at - interval '25 hours' WHERE operation_id = 'API-ADM-ROL-002'",
    );
    const res = await appFor(a).grant({ target_profile_ref: t.ref, role: "STAFF" });
    expect(res.status).toBe(200);
    expect((await rowsOf(t, "STAFF")).filter((row) => row.state === "ACTIVE")).toHaveLength(1);
  });
});

describe("TC-AR-ROLE-008-001 nobody grants a Role to themselves (SPEC-060 AR-ROLE-008, SPEC-110 §48 ROL-002 step 2, SEC-AZ-012)", () => {
  it("TC-AR-ROLE-008-001 a grant naming the Actor is 403 AUTHORIZATION_DENIED for either Role, with no row and no record; one denial Audit Event (PRIVILEGED_OPERATION_DENIED / REJECTED / FAILED, SECURITY_FAILURE) per attempt with no target and a summary; the same key stays usable for another target", async () => {
    const { a, t } = await scene();
    const own = await rowsOf(a);
    for (const role of ["STAFF", "ADMINISTRATOR"] as const) {
      const res = await appFor(a).grant({ target_profile_ref: a.ref, role });
      expect(res.status, role).toBe(403);
      const body = await bodyOf(res);
      expect(body.error, role).toMatchObject({ code: "AUTHORIZATION_DENIED", details: null });
      expect(body, role).not.toHaveProperty("data");
    }
    expect(await rowsOf(a)).toEqual(own);
    expect(await roleRecords(admin, "API-ADM-ROL-002")).toEqual([]);
    const audits = await roleAuditRows(admin, ADMIN_OPS);
    expect(audits).toHaveLength(2);
    for (const audit of audits)
      expect(audit).toMatchObject({
        audit_event_type: "PRIVILEGED_OPERATION_DENIED",
        audit_result: "REJECTED",
        precondition_result: "FAILED",
        failure_class: "SECURITY_FAILURE",
        reason_code: "AUTHORIZATION_DENIED",
        actor_type: "ADMINISTRATOR",
        actor_ref: a.ref,
        effective_role: "ADMINISTRATOR",
        operation_id: "API-ADM-ROL-002",
        target_ref: null,
        before_state: null,
        after_state: null,
      });
    for (const [index, role] of (["STAFF", "ADMINISTRATOR"] as const).entries())
      expect(audits[index]?.safe_change_summary, role).toEqual({
        role,
        target_profile_ref: a.ref,
      });
    expect(JSON.stringify(audits)).not.toContain("example.");
    expect((await appFor(a).grant({ target_profile_ref: t.ref, role: "STAFF" })).status).toBe(201);
  });
});

describe("TC-API-ADM-ROL-003-003 an Administrator deactivates another member's assignment (SPEC-110 §48 ROL-003, DB-AUTH-002, OBS-AUD-005)", () => {
  it("TC-API-ADM-ROL-003-003 (a) a Staff assignment becomes REVOKED with revoked_at and revoked_by (200 with the summary); one COMMITTED Audit Event ACTIVE to REVOKED (changed_fields [state]) shares the row's transaction time; the record points at the assignment", async () => {
    const { a, t } = await scene();
    const staff = await giveRole(admin, t, "STAFF");
    const res = await appFor(a).deactivate(staff.ref);
    expect(res.status).toBe(200);
    const body = await bodyOf(res);
    const [row] = await rowsOf(t, "STAFF");
    expect(row).toMatchObject({ state: "REVOKED", revokedByProfileRef: a.ref });
    expect(row?.revokedAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    expect(body.data).toMatchObject({
      role_assignment_ref: staff.ref,
      target_profile_ref: t.ref,
      state: "REVOKED",
      revoked_at: row?.revokedAt,
      revoked_by_profile_ref: a.ref,
    });
    const audits = await roleAuditRows(admin, ADMIN_OPS);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      audit_event_type: "PRIVILEGED_OPERATION",
      audit_result: "COMMITTED",
      precondition_result: "PASSED",
      actor_type: "ADMINISTRATOR",
      actor_ref: a.ref,
      effective_role: "ADMINISTRATOR",
      capability: "role_assignment.manage",
      operation_id: "API-ADM-ROL-003",
      request_id: body.meta?.request_id,
      target_type: "ROLE_ASSIGNMENT",
      target_ref: staff.ref,
      before_state: "ACTIVE",
      after_state: "REVOKED",
      changed_fields: ["state"],
      transport_idempotency_fp: null,
      times_equal: true,
    });
    expect(audits[0]?.safe_change_summary).toEqual({ role: "STAFF", target_profile_ref: t.ref });
    expect(await auditShareTransactionWithRow(admin, staff.ref, "revoked_at")).toBe(true);
    expect(await roleRecords(admin, "API-ADM-ROL-003")).toEqual([
      expect.objectContaining({
        principal_profile_ref: a.ref,
        result_ref_type: "ROLE_ASSIGNMENT",
        result_refs: [staff.ref],
      }),
    ]);
  });

  it("TC-API-ADM-ROL-003-003 (b) another Administrator's assignment is deactivated while an Administrator other than it remains (200); the Actor's own row is not touched", async () => {
    const { a, t, aRole } = await scene();
    const bRole = await giveRole(admin, t, "ADMINISTRATOR");
    const app = appFor(a);
    const res = await app.deactivate(bRole.ref.toUpperCase());
    expect(res.status).toBe(200);
    expect((await rowsOf(t, "ADMINISTRATOR"))[0]).toMatchObject({
      state: "REVOKED",
      revokedByProfileRef: a.ref,
    });
    expect((await rowsOf(a, "ADMINISTRATOR"))[0]).toMatchObject({
      ref: aRole.ref,
      state: "ACTIVE",
    });
    expect(lastAdminProtections(app.records)).toEqual([]);
  });

  it("TC-API-ADM-ROL-003-003 (c) the same key again is 200 with the same summary; nothing is added", async () => {
    const { a, t } = await scene();
    const staff = await giveRole(admin, t, "STAFF");
    const first = await appFor(a).deactivate(staff.ref);
    const firstBody = await bodyOf(first);
    const before = await roleWorldCounts(admin);
    const second = await appFor(a).deactivate(staff.ref);
    expect(second.status).toBe(200);
    expect((await bodyOf(second)).data).toEqual(firstBody.data);
    expect(await roleWorldCounts(admin)).toEqual(before);
  });
});

describe("TC-API-ADM-ROL-003-004 the other outcomes of a deactivation (SPEC-110 §48 ROL-003 steps 1, 4)", () => {
  it("TC-API-ADM-ROL-003-004 (a) an assignment that is already REVOKED is 200 with its summary, unchanged (revoked_at and revoked_by stay what they were); a NOOP Audit Event (REVOKED to REVOKED, no changed field) records the request", async () => {
    const { a, t } = await scene();
    const done = await giveRevokedRole(admin, t, "STAFF");
    const [before] = await rowsOf(t, "STAFF");
    const res = await appFor(a).deactivate(done.ref);
    expect(res.status).toBe(200);
    expect((await bodyOf(res)).data).toMatchObject({
      state: "REVOKED",
      revoked_at: before?.revokedAt,
    });
    expect((await rowsOf(t, "STAFF"))[0]).toEqual(before);
    const audits = await roleAuditRows(admin, ADMIN_OPS);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      audit_result: "NOOP",
      operation_id: "API-ADM-ROL-003",
      target_ref: done.ref,
      before_state: "REVOKED",
      after_state: "REVOKED",
      changed_fields: [],
    });
    expect(audits[0]?.safe_change_summary).toEqual({ role: "STAFF", target_profile_ref: t.ref });
  });

  it("TC-API-ADM-ROL-003-004 (b) an assignment that does not exist is 404 RESOURCE_NOT_FOUND with nothing written (the row of a Profile is not an assignment reference)", async () => {
    const { a, t } = await scene();
    // A reachable route first: a 404 from the router (the route does not exist yet) must not pass for "no such assignment".
    const known = await giveRole(admin, await seedMember(admin), "STAFF");
    expect((await appFor(a).deactivate(known.ref, OTHER_KEY)).status).toBe(200);
    const before = await roleWorldCounts(admin);
    for (const ref of ["00000000-0000-4000-8000-0000000fffff", t.ref]) {
      const res = await appFor(a).deactivate(ref);
      expect(res.status, ref).toBe(404);
      expect((await bodyOf(res)).error, ref).toMatchObject({
        code: "RESOURCE_NOT_FOUND",
        details: null,
      });
    }
    expect(await roleWorldCounts(admin)).toEqual(before);
  });

  it("TC-API-ADM-ROL-003-004 (c) the key of one deactivation used for another assignment is 409 IDEMPOTENCY_KEY_REUSED and the second assignment stays ACTIVE", async () => {
    const { a, t } = await scene();
    const one = await giveRole(admin, t, "STAFF");
    const x = await seedMember(admin);
    const two = await giveRole(admin, x, "STAFF");
    expect((await appFor(a).deactivate(one.ref)).status).toBe(200);
    const res = await appFor(a).deactivate(two.ref);
    expect(res.status).toBe(409);
    expect((await bodyOf(res)).error).toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
    expect((await rowsOf(x, "STAFF"))[0]?.state).toBe("ACTIVE");
  });
});

describe("TC-AR-ROLE-008-002 nobody deactivates their own assignment, whatever else holds (SPEC-060 AR-ROLE-008, SPEC-110 §48 ROL-003 step 2, SEC-AZ-012)", () => {
  const expectSelfDenial = async (
    a: SeededProfile,
    res: Response,
    app: RoleDbApp,
    target: string,
    count: number,
    summary: { role: string; target_profile_ref: string },
  ) => {
    expect(res.status).toBe(403);
    const body = await bodyOf(res);
    expect(body.error).toMatchObject({ code: "AUTHORIZATION_DENIED", details: null });
    expect(body).not.toHaveProperty("data");
    expect(await roleRecords(admin, "API-ADM-ROL-003")).toEqual([]);
    expect(lastAdminProtections(app.records)).toEqual([]);
    const audits = await roleAuditRows(admin, ADMIN_OPS);
    expect(audits).toHaveLength(count);
    expect(audits.at(-1)).toMatchObject({
      audit_event_type: "PRIVILEGED_OPERATION_DENIED",
      reason_code: "AUTHORIZATION_DENIED",
      actor_ref: a.ref,
      operation_id: "API-ADM-ROL-003",
      target_ref: target,
    });
    expect(audits.at(-1)?.safe_change_summary).toEqual(summary);
  };

  it("TC-AR-ROLE-008-002 (a) A and B are Administrators and A deactivates A's own Administrator row: 403, A stays ACTIVE", async () => {
    const { a, t, aRole } = await scene();
    await giveRole(admin, t, "ADMINISTRATOR");
    const app = appFor(a);
    await expectSelfDenial(a, await app.deactivate(aRole.ref), app, aRole.ref, 1, {
      role: "ADMINISTRATOR",
      target_profile_ref: a.ref,
    });
    expect((await rowsOf(a, "ADMINISTRATOR"))[0]?.state).toBe("ACTIVE");
  });

  it("TC-AR-ROLE-008-002 (b) A's own assignment that is already REVOKED is 403 as well (the self check comes before the REVOKED answer)", async () => {
    const { a } = await scene();
    const revoked = await giveRevokedRole(admin, a, "STAFF");
    const app = appFor(a);
    await expectSelfDenial(a, await app.deactivate(revoked.ref), app, revoked.ref, 1, {
      role: "STAFF",
      target_profile_ref: a.ref,
    });
    expect((await rowsOf(a, "STAFF"))[0]?.state).toBe("REVOKED");
  });

  it("TC-AR-ROLE-008-002 (c) A is the only Administrator and deactivates A's own row: 403 (not 409), no last-Administrator event, A stays ACTIVE", async () => {
    const { a, aRole } = await scene();
    const app = appFor(a);
    await expectSelfDenial(a, await app.deactivate(aRole.ref), app, aRole.ref, 1, {
      role: "ADMINISTRATOR",
      target_profile_ref: a.ref,
    });
    expect((await rowsOf(a, "ADMINISTRATOR"))[0]?.state).toBe("ACTIVE");
  });
});

describe("TC-AR-ROLE-005-001 the Actor's Role is read again inside the transaction: a request whose Principal still says Administrator after the Role was revoked is 403 (SPEC-060 AR-ROLE-005, AR-ROLE-010, SPEC-110 §48 step 3, INV-010-08)", () => {
  it("TC-AR-ROLE-005-001 with A's Administrator row revoked outside the API, five requests the stub Principal still lets through (a Staff grant, an Administrator grant, a Staff deactivation, an Administrator deactivation, a deactivation of an assignment that is already REVOKED) are each 403 AUTHORIZATION_DENIED with one denial Audit Event; no row changes and no record is left", async () => {
    const { a, t, aRole } = await scene();
    const x = await seedMember(admin);
    const staff = await giveRole(admin, x, "STAFF");
    const other = await seedMember(admin);
    const adminRow = await giveRole(admin, other, "ADMINISTRATOR");
    const revoked = await giveRevokedRole(admin, x, "ADMINISTRATOR");
    await revokeDirectly(admin, aRole.id);
    const before = await storedRoleAssignments(admin);
    const summaries = [
      { role: "STAFF", target_profile_ref: t.ref },
      { role: "ADMINISTRATOR", target_profile_ref: t.ref },
      { role: "STAFF", target_profile_ref: x.ref },
      { role: "ADMINISTRATOR", target_profile_ref: other.ref },
      { role: "ADMINISTRATOR", target_profile_ref: x.ref },
    ];
    const requests: ((app: RoleDbApp) => Promise<Response>)[] = [
      (app) => app.grant({ target_profile_ref: t.ref, role: "STAFF" }),
      (app) => app.grant({ target_profile_ref: t.ref, role: "ADMINISTRATOR" }),
      (app) => app.deactivate(staff.ref),
      (app) => app.deactivate(adminRow.ref),
      (app) => app.deactivate(revoked.ref),
    ];
    for (const [index, request] of requests.entries()) {
      const res = await request(appFor(a));
      expect(res.status, `case ${index + 1}`).toBe(403);
      const body = await bodyOf(res);
      expect(body.error, `case ${index + 1}`).toMatchObject({
        code: "AUTHORIZATION_DENIED",
        details: null,
      });
      expect(body, `case ${index + 1}`).not.toHaveProperty("data");
      const audits = await roleAuditRows(admin, ADMIN_OPS);
      expect(audits, `case ${index + 1}`).toHaveLength(index + 1);
      expect(audits.at(-1), `case ${index + 1}`).toMatchObject({
        audit_event_type: "PRIVILEGED_OPERATION_DENIED",
        reason_code: "AUTHORIZATION_DENIED",
        actor_ref: a.ref,
      });
      expect(audits.at(-1)?.safe_change_summary, `case ${index + 1}`).toEqual(summaries[index]);
    }
    expect(await storedRoleAssignments(admin)).toEqual(before);
    expect(await roleRecords(admin, "API-ADM-ROL-002")).toEqual([]);
    expect(await roleRecords(admin, "API-ADM-ROL-003")).toEqual([]);
  });
});

describe("TC-AR-ROLE-005-001 the Actor's Role is checked before the target's state (SPEC-110 §48 ROL-002 step 3 before step 4, SPEC-060 AR-ROLE-005)", () => {
  it("TC-AR-ROLE-005-001 (iv) with A's Administrator row revoked outside the API, a grant of STAFF to X, who already holds an ACTIVE STAFF, is 403 AUTHORIZATION_DENIED (not the NOOP 200): one denial Audit Event, no NOOP Audit Event, no ROL-002 record, X's STAFF stays one ACTIVE row", async () => {
    const { a, aRole } = await scene();
    const x = await seedMember(admin);
    await giveRole(admin, x, "STAFF");
    await revokeDirectly(admin, aRole.id);
    const res = await appFor(a).grant({ target_profile_ref: x.ref, role: "STAFF" });
    expect(res.status).toBe(403);
    const body = await bodyOf(res);
    expect(body.error).toMatchObject({ code: "AUTHORIZATION_DENIED", details: null });
    expect(body).not.toHaveProperty("data");
    const audits = await roleAuditRows(admin, ADMIN_OPS);
    expect(audits.filter((row) => row.audit_result === "NOOP")).toHaveLength(0);
    const denials = audits.filter((row) => row.audit_event_type === "PRIVILEGED_OPERATION_DENIED");
    expect(denials).toHaveLength(1);
    expect(denials[0]).toMatchObject({ reason_code: "AUTHORIZATION_DENIED", actor_ref: a.ref });
    expect(denials[0]?.safe_change_summary).toEqual({ role: "STAFF", target_profile_ref: x.ref });
    expect(audits).toHaveLength(1);
    expect(await roleRecords(admin, "API-ADM-ROL-002")).toEqual([]);
    expect((await rowsOf(x, "STAFF")).filter((row) => row.state === "ACTIVE")).toHaveLength(1);
  });
});

describe("TC-AR-ROLE-005-002 a replay of the same key is the Actor's request too: when the Actor's Administrator row was revoked after the first execution, the replay is 403, not the recorded outcome (SPEC-110 §48 ROL-002 / ROL-003 step 3, §18.1 API-IDM-007, SPEC-060 AR-ROLE-005)", () => {
  /** The first execution with KEY succeeds; then A's Administrator row is revoked outside the API while the stub Principal still says Administrator; the same key and body again must be refused. */
  async function expectReplayRefused(
    a: SeededProfile,
    aRoleId: string,
    operationId: "API-ADM-ROL-002" | "API-ADM-ROL-003",
    request: (app: RoleDbApp) => Promise<Response>,
    firstStatus: number,
    summary: Record<string, unknown>,
  ) {
    expect((await request(appFor(a))).status).toBe(firstStatus);
    await revokeDirectly(admin, aRoleId);
    const assignments = await storedRoleAssignments(admin);
    const records = await roleRecords(admin, operationId);
    expect(records).toHaveLength(1);
    const audits = await roleAuditRows(admin, ADMIN_OPS);
    const res = await request(appFor(a));
    expect(res.status).toBe(403);
    const body = await bodyOf(res);
    expect(body.error).toMatchObject({ code: "AUTHORIZATION_DENIED", details: null });
    expect(body).not.toHaveProperty("data");
    // Nothing the first execution wrote is changed, and no record is added.
    expect(await storedRoleAssignments(admin)).toEqual(assignments);
    expect(await roleRecords(admin, operationId)).toEqual(records);
    const after = await roleAuditRows(admin, ADMIN_OPS);
    expect(after).toHaveLength(audits.length + 1);
    expect(after.at(-1)).toMatchObject({
      audit_event_type: "PRIVILEGED_OPERATION_DENIED",
      reason_code: "AUTHORIZATION_DENIED",
      actor_ref: a.ref,
    });
    expect(after.at(-1)?.safe_change_summary).toEqual(summary);
  }

  for (const role of ["STAFF", "ADMINISTRATOR"] as const) {
    it(`TC-AR-ROLE-005-002 (grant ${role}) A grants ${role} to T with key K (201); A's Administrator row is revoked; the same K and body is 403 AUTHORIZATION_DENIED with one denial Audit Event; T's assignment and the record stay as the first execution left them`, async () => {
      const { a, t, aRole } = await scene();
      await expectReplayRefused(
        a,
        aRole.id,
        "API-ADM-ROL-002",
        (app) => app.grant({ target_profile_ref: t.ref, role }),
        201,
        { role, target_profile_ref: t.ref },
      );
      expect((await rowsOf(t, role)).map((row) => row.state)).toEqual(["ACTIVE"]);
    });

    it(`TC-AR-ROLE-005-002 (deactivate ${role}) A deactivates X's ${role} with key K (200); A's Administrator row is revoked; the same K is 403 AUTHORIZATION_DENIED with one denial Audit Event; X's row stays REVOKED by A and the record is unchanged`, async () => {
      const { a, aRole } = await scene();
      const x = await seedMember(admin);
      const target = await giveRole(admin, x, role);
      await expectReplayRefused(
        a,
        aRole.id,
        "API-ADM-ROL-003",
        (app) => app.deactivate(target.ref),
        200,
        { role, target_profile_ref: x.ref },
      );
      expect((await rowsOf(x, role)).map((row) => row.state)).toEqual(["REVOKED"]);
    });
  }
});

describe("TC-API-ADM-ROL-002-008 a replay of a grant resolves the target again: when the target's Auth Identity has left the Identity Directory after the first execution, the replay is 404, not the recorded outcome, and 404 comes before the Actor's re-evaluation (SPEC-110 §48 ROL-002 steps 1 and 3, §18.1 API-IDM-007)", () => {
  const removeIdentity = async (profile: SeededProfile) => {
    await admin.query("DELETE FROM synthetic_provider.identities WHERE subject = $1::uuid", [
      profile.authSubject,
    ]);
  };

  for (const role of ["STAFF", "ADMINISTRATOR"] as const) {
    it(`TC-API-ADM-ROL-002-008 (${role}) A grants ${role} to T with key K (201); T's Auth Identity is removed; the same K and body is 404 RESOURCE_NOT_FOUND (details null, no data); T's row and the record stay as the first execution left them and no Audit Event is added`, async () => {
      const { a, t } = await scene();
      const request = () => appFor(a).grant({ target_profile_ref: t.ref, role });
      expect((await request()).status).toBe(201);
      await removeIdentity(t);
      const assignments = await storedRoleAssignments(admin);
      const records = await roleRecords(admin, "API-ADM-ROL-002");
      expect(records).toHaveLength(1);
      const audits = await roleAuditRows(admin, ADMIN_OPS);
      const res = await request();
      expect(res.status).toBe(404);
      const body = await bodyOf(res);
      expect(body.error).toMatchObject({ code: "RESOURCE_NOT_FOUND", details: null });
      expect(body).not.toHaveProperty("data");
      expect(await storedRoleAssignments(admin)).toEqual(assignments);
      expect(await roleRecords(admin, "API-ADM-ROL-002")).toEqual(records);
      expect(await roleAuditRows(admin, ADMIN_OPS)).toEqual(audits);
    });
  }

  it("TC-API-ADM-ROL-002-008 (order) with T's Auth Identity removed and A's Administrator row revoked as well, the replay is 404 (step 1), not 403 (step 3): no denial Audit Event is written", async () => {
    const { a, t, aRole } = await scene();
    const request = () => appFor(a).grant({ target_profile_ref: t.ref, role: "STAFF" });
    expect((await request()).status).toBe(201);
    await removeIdentity(t);
    await revokeDirectly(admin, aRole.id);
    const audits = await roleAuditRows(admin, ADMIN_OPS);
    const res = await request();
    expect(res.status).toBe(404);
    expect((await bodyOf(res)).error).toMatchObject({ code: "RESOURCE_NOT_FOUND", details: null });
    expect(await roleAuditRows(admin, ADMIN_OPS)).toEqual(audits);
  });
});

describe("TC-INV-010-08-002 the guard reads the Actor's Role from the database on every request: after the Administrator Role is revoked the next request is 403 before the repository, whatever the earlier answer was (INV-010-08, SPEC-010 §8, AR-ROLE-005, AR-ROLE-010, SEC-AZ-010)", () => {
  it("TC-INV-010-08-002 with the real Principal source, A grants with key K (201); B revokes A's Administrator row (200); then A's list, a new grant and the retry of K are 403 AUTHORIZATION_DENIED from the guard (Capability denied, no data), and the Role Assignments are as B left them", async () => {
    const a = await seedMember(admin);
    const b = await seedMember(admin);
    const t = await seedMember(admin);
    const aRole = await giveRole(admin, a, "ADMINISTRATOR");
    await giveRole(admin, b, "ADMINISTRATOR");
    const principalStore = dbPackage.createPrincipalRepository(runtime.pool);
    const store = dbPackage.createRoleAssignmentRepository(runtime.pool);
    const asA = () => roleDbApp({ store, actor: a, principalStore });
    const asB = () => roleDbApp({ store, actor: b, principalStore });
    expect((await asA().grant({ target_profile_ref: t.ref, role: "STAFF" })).status).toBe(201);
    expect((await asB().deactivate(aRole.ref)).status).toBe(200);
    const before = await storedRoleAssignments(admin);
    const app = asA();
    for (const request of [
      () => app.list(),
      () => app.grant({ target_profile_ref: t.ref, role: "ADMINISTRATOR" }, OTHER_KEY),
      () => app.grant({ target_profile_ref: t.ref, role: "STAFF" }),
    ]) {
      app.trs.store.advance(11_000);
      const res = await request();
      expect(res.status).toBe(403);
      const body = await bodyOf(res);
      expect(body.error).toMatchObject({ code: "AUTHORIZATION_DENIED", details: null });
      expect(body).not.toHaveProperty("data");
    }
    expect(await storedRoleAssignments(admin)).toEqual(before);
  });
});

describe("TC-OBS-AUTH-004-002 the last Administrator's protection on a real PostgreSQL: when the count of the other active Administrators is zero the deactivation is refused with 409 and rolled back (SPEC-110 §48 ROL-003 step 5, AR-ROLE-009, SEC-AZ-012, OBS-AUTH-004, TST-FLT-001, TST-FLT-003)", () => {
  it("TC-OBS-AUTH-004-002 only the count statement's result is replaced by n = 0 (ROLE.ADMIN_COUNT_ZERO, fired once): 409 STATE_CONFLICT; B stays ACTIVE; no record; one denial Audit Event LAST_ADMINISTRATOR_PROTECTION on B's assignment; one security event; no UPDATE was sent, and the lock, the Actor's FOR SHARE and the target's FOR UPDATE came before the count; the same key then succeeds without the fault", async () => {
    const { a, t } = await scene();
    const bRole = await giveRole(admin, t, "ADMINISTRATOR");
    const fault = substituteStatementResult(runtime.pool, /count\(\s*\*\s*\)/i, [{ n: "0" }]);
    const app = appFor(a, dbPackage.createRoleAssignmentRepository(fault.pool));
    const res = await app.deactivate(bRole.ref);
    expect(res.status).toBe(409);
    const body = await bodyOf(res);
    expect(body.error).toMatchObject({ code: "STATE_CONFLICT", details: null });
    expect(body).not.toHaveProperty("data");
    expect(fault.fired()).toBe(1);
    expect((await rowsOf(t, "ADMINISTRATOR"))[0]).toMatchObject({
      state: "ACTIVE",
      revokedAt: null,
    });
    expect(await roleRecords(admin, "API-ADM-ROL-003")).toEqual([]);
    const audits = await roleAuditRows(admin, ADMIN_OPS);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      audit_event_type: "PRIVILEGED_OPERATION_DENIED",
      audit_result: "REJECTED",
      precondition_result: "FAILED",
      failure_class: "SECURITY_FAILURE",
      reason_code: "LAST_ADMINISTRATOR_PROTECTION",
      actor_ref: a.ref,
      effective_role: "ADMINISTRATOR",
      operation_id: "API-ADM-ROL-003",
      target_ref: bRole.ref,
    });
    expect(audits[0]?.safe_change_summary).toEqual({
      role: "ADMINISTRATOR",
      target_profile_ref: t.ref,
    });
    expect(lastAdminProtections(app.records)).toHaveLength(1);
    const sent = fault.statements();
    const at = (pattern: RegExp) => sent.findIndex((text) => pattern.test(text));
    const count = at(/count\(\s*\*\s*\)/i);
    expect(count).toBeGreaterThan(-1);
    expect(at(/pg_advisory_xact_lock/i)).toBeGreaterThan(-1);
    expect(at(/pg_advisory_xact_lock/i)).toBeLessThan(count);
    expect(at(/for\s+share/i)).toBeLessThan(count);
    expect(at(/for\s+update/i)).toBeLessThan(count);
    expect(sent.some((text) => /^\s*update\s+app\.role_assignments/i.test(text))).toBe(false);
    const retry = await appFor(a).deactivate(bRole.ref);
    expect(retry.status).toBe(200);
  });
});

describe("TC-TST-OBS-005-002 an Audit Event that cannot be written leaves the refusal what it was and is logged (SPEC-160 §36.3, TST-OBS-005, FP.AUDIT.INSERT_FAILURE)", () => {
  it("TC-TST-OBS-005-002 with INSERT on app.audit_events taken from the runtime role, a grant to oneself is still 403 AUTHORIZATION_DENIED, nothing is written, and observability.audit.write_failed is logged once; the privilege is restored afterwards", async () => {
    const { a } = await scene();
    const before = await roleWorldCounts(admin);
    const app = appFor(a);
    await admin.query("REVOKE INSERT ON app.audit_events FROM app_api_runtime");
    try {
      const res = await app.grant({ target_profile_ref: a.ref, role: "STAFF" });
      expect(res.status).toBe(403);
      expect((await bodyOf(res)).error).toMatchObject({
        code: "AUTHORIZATION_DENIED",
        details: null,
      });
    } finally {
      await admin.query("GRANT INSERT ON app.audit_events TO app_api_runtime");
    }
    expect(await roleWorldCounts(admin)).toEqual(before);
    const failures = auditWriteFailures(app.records);
    expect(failures).toHaveLength(1);
    // SPEC-160 section 15: a 42501 is not a classifiable failure, so the key failure_class is present and null and the code is
    // UNEXPECTED_INTERNAL_ERROR.
    expect(failures[0]).toHaveProperty("failure_class", null);
    expect(failures[0]?.error_code).toBe("UNEXPECTED_INTERNAL_ERROR");
    expect(
      (
        await admin.query(
          "SELECT has_table_privilege('app_api_runtime', 'app.audit_events', 'INSERT') AS allowed",
        )
      ).rows[0].allowed,
    ).toBe(true);
  });

  /** A Capability denial of a Staff member (no target, no summary): the simplest valid input of `recordDenial`. */
  const denialOf = (profileRef: string) => ({
    operationId: "API-ADM-ROL-002" as const,
    requestId: randomUUID(),
    operationExecutionId: randomUUID(),
    actorType: "STAFF" as const,
    actorProfileRef: profileRef,
    effectiveRole: null,
    reasonCode: "CAPABILITY_DENIED" as const,
    targetRef: null,
    summary: null,
  });
  const auditCount = async () =>
    (await admin.query("SELECT count(*)::int AS n FROM app.audit_events")).rows[0].n as number;

  it("TC-TST-OBS-005-002 (b) the repository's recordDenial classifies its own failure and never throws: 42501 is unexpected, a connection without a SQLSTATE is temporary, neither writes a row, and once the privilege is back it is written (b-1..b-3)", async () => {
    const { a } = await scene();
    const repository = dbPackage.createRoleAssignmentRepository(runtime.pool);
    const start = await auditCount();
    await admin.query("REVOKE INSERT ON app.audit_events FROM app_api_runtime");
    try {
      // (b-1) the INSERT is refused by the database with 42501, which is not a temporary failure.
      await expect(repository.recordDenial(denialOf(a.ref))).resolves.toEqual({
        status: "failed",
        failure: "unexpected",
      });
      expect(await auditCount()).toBe(start);
    } finally {
      await admin.query("GRANT INSERT ON app.audit_events TO app_api_runtime");
    }
    expect(
      (
        await admin.query(
          "SELECT has_table_privilege('app_api_runtime', 'app.audit_events', 'INSERT') AS allowed",
        )
      ).rows[0].allowed,
    ).toBe(true);

    // (b-2) a Pool whose connect() rejects with a driver error that has no SQLSTATE (a closed loopback port): transaction()
    // types a database-originated failure without a SQLSTATE as DatabaseUnavailableError, which is temporary.
    const port = await new Promise<number>((resolve) => {
      const server = createServer();
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        const free = typeof address === "object" && address ? address.port : 0;
        server.close(() => resolve(free));
      });
    });
    const closed = new Pool({
      host: "127.0.0.1",
      port,
      user: "app_api_runtime",
      database: "synthetic",
      connectionTimeoutMillis: 500,
    });
    closed.on("error", () => undefined);
    try {
      await expect(
        dbPackage.createRoleAssignmentRepository(closed).recordDenial(denialOf(a.ref)),
      ).resolves.toEqual({ status: "failed", failure: "temporary" });
    } finally {
      await closed.end();
    }
    expect(await auditCount()).toBe(start);

    // (b-3) with the privilege back, the same call writes one row.
    await expect(repository.recordDenial(denialOf(a.ref))).resolves.toEqual({ status: "written" });
    expect(await auditCount()).toBe(start + 1);
  });

  it("TC-TST-OBS-005-002 (b-4) a lost COMMIT answer (transaction() returns commit_unknown) is failed temporary, not a throw and not written; the row was committed before the answer was lost (K-5)", async () => {
    const { a } = await scene();
    const start = await auditCount();
    const target = new URL(url as string);
    target.username = "app_api_runtime";
    target.password = "";
    const proxy = await startCommitAcknowledgementDropProxy(target, { mode: "drop_ack" });
    const lossy = new Pool({ connectionString: proxy.url, ssl: false, max: 1 });
    lossy.on("error", () => undefined);
    try {
      await expect(
        dbPackage.createRoleAssignmentRepository(lossy).recordDenial(denialOf(a.ref)),
      ).resolves.toEqual({ status: "failed", failure: "temporary" });
      expect(proxy.didDrop()).toBe(true);
    } finally {
      await lossy.end();
      await proxy.close();
    }
    expect(await auditCount()).toBe(start + 1);
  });
});

// Issue #184: the mutation commits (the current general rule, plan O-2 A) and the response that cannot express the stored
// instant is a 500; the replay of the same key is a 500 too and writes nothing more.
describe("TC-API-ADM-ROL-002-009 a grant that finds an assignment whose granted_at is out of range is 500, keeps its record and does not write again on replay (API-ADM-ROL-002, API-IDM-004, DEV-API-003, SPEC-110 §10, §21)", () => {
  it("TC-API-ADM-ROL-002-009 another key on the ACTIVE assignment: 500 INTERNAL_ERROR, one replay record and one NOOP Audit Event; the same key again is 500 with the same counts", async () => {
    const { a, t } = await scene();
    const staff = await giveRole(admin, t, "STAFF");
    await setInstant(admin, "role_assignments.granted_at", staff.ref, BC_INSTANT);
    const send = () => appFor(a).grant({ target_profile_ref: t.ref, role: "STAFF" });
    const res = await send();
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ error: { code: "INTERNAL_ERROR", details: null } });
    expect(text).not.toContain("out-of-range");
    expect(res.headers.get("X-Request-Id")).toBeTruthy();
    expect(JSON.parse(text).error.request_id).toBe(res.headers.get("X-Request-Id"));
    expect(await roleRecords(admin, "API-ADM-ROL-002")).toHaveLength(1);
    expect((await roleAuditRows(admin, ADMIN_OPS)).map((row) => row.audit_result)).toEqual([
      "NOOP",
    ]);
    const counts = await roleWorldCounts(admin);
    expect((await send()).status).toBe(500);
    expect(await roleWorldCounts(admin)).toEqual(counts);
    expect((await rowsOf(t)).map((row) => row.state)).toEqual(["ACTIVE"]);
  });
});

describe("TC-API-ADM-ROL-003-005 a deactivation of an assignment whose granted_at is out of range commits and answers 500 (API-ADM-ROL-003, API-IDM-004, DEV-API-003, SPEC-110 §10, §21)", () => {
  it("TC-API-ADM-ROL-003-005 the row is REVOKED with one Audit Event and one record, the answer is 500 INTERNAL_ERROR; the same key again is 500 and writes nothing", async () => {
    const { a, t } = await scene();
    const staff = await giveRole(admin, t, "STAFF");
    await setInstant(admin, "role_assignments.granted_at", staff.ref, BC_INSTANT);
    const send = () => appFor(a).deactivate(staff.ref);
    const res = await send();
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ error: { code: "INTERNAL_ERROR", details: null } });
    expect(text).not.toContain("out-of-range");
    expect(res.headers.get("X-Request-Id")).toBeTruthy();
    expect(JSON.parse(text).error.request_id).toBe(res.headers.get("X-Request-Id"));
    expect((await rowsOf(t)).map((row) => row.state)).toEqual(["REVOKED"]);
    expect(await roleRecords(admin, "API-ADM-ROL-003")).toHaveLength(1);
    expect((await roleAuditRows(admin, ADMIN_OPS)).map((row) => row.audit_result)).toEqual([
      "COMMITTED",
    ]);
    const counts = await roleWorldCounts(admin);
    expect((await send()).status).toBe(500);
    expect(await roleWorldCounts(admin)).toEqual(counts);
  });
});
