// PR-L2-4b C1 (TC-CON-ROLE-CREATE-001, TC-CON-ROLE-REVOKE-001, TC-CON-AUDIT-001 and TC-AR-ROLE-009-001, G10 concurrency, real
// PostgreSQL 17): API-ADM-ROL-002 (grant) and API-ADM-ROL-003 (deactivate) requests that overlap. SPEC-110 §48 (UCR-110-024),
// SPEC-100 §14.2 / §48 (DB-AUTH-002, DB-IDM-002, ux_role_assignments_profile_role_active, the Administrator-set advisory lock),
// SPEC-060 AR-ROLE-004 / 005 / 009, SPEC-140 SEC-AZ-012, SPEC-170 §24 / §30 (TST-CON-001..003, TST-FLT-001..003), SPEC-200
// ACC-AUTH-007, plan 20261222-l2-4-role-management.md "同時実行の TC の手順" and "TC-AR-ROLE-009-001 の手順".
//
// The race window is made by barriers, not by sleeps (tests/harness/db/role-assignment-faults.ts): a trigger on the replay record
// holds every request of an Operation inside its transaction at the record (before any business row lock), a trigger on
// app.role_assignments holds a writer after its INSERT / UPDATE (owning the Administrator-set lock, the Actor's FOR SHARE and the
// target's row lock), and the test waits until PostgreSQL itself reports the expected waiters (pg_stat_activity Lock waits;
// pg_locks for the Administrator-set advisory lock) before it releases the barrier. lock_timeout stays 1 s (createDatabase), so a
// barrier is released as soon as the waiting is shown. The verdict is counts and the final database state; the winner is not
// asserted, except where the order is fixed. Each case has its own Pool (sized, warmed) and one app per request (no shared
// in-memory limiter). No 409 is expected from the API: when the last Administrator is refused the answer is 403 (the Actor's
// re-evaluation), see plan "(5) 409 の到達性". Needs TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without
// them. Synthetic data only. Written before the repository's grant / deactivate and the routes exist: every case fails until C3 / C4.
import { readFile } from "node:fs/promises";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as dbPackage from "../../packages/db/src/index.ts";
import {
  KEY,
  lastAdminProtections,
  OTHER_KEY,
  roleDbApp,
} from "../harness/api/role-assignment-rig.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import {
  deadlockCount,
  runtimePool,
  untilBlockedAny,
  warmPool,
} from "../harness/db/order-release-fixtures.ts";
import {
  administratorSetLockWaiters,
  installAssignmentWriteBarrier,
  installRoleClaimBarrier,
} from "../harness/db/role-assignment-faults.ts";
import {
  giveRole,
  resetRoleWorld,
  revokeDirectly,
  roleAuditRows,
  roleRecords,
  type Seeded,
  type SeededProfile,
  seedMember,
  storedRoleAssignments,
} from "../harness/db/role-assignment-fixtures.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 60000 });

let admin: Client;
let ca: string;

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  await installSyntheticDirectory(admin);
  ca = await readFile(caPath as string, "utf8");
});
afterAll(async () => {
  await admin?.end();
});
beforeEach(async () => {
  await resetRoleWorld(admin);
});

type Outcome = {
  status: number;
  body: {
    data?: Record<string, unknown>;
    error?: { code: string; details: unknown };
  };
  records: Record<string, unknown>[];
};
const outcome = async (
  pending: Promise<Response>,
  records: Record<string, unknown>[],
): Promise<Outcome> => {
  const res = await pending;
  return { status: res.status, body: (await res.json()) as Outcome["body"], records };
};
const statuses = (outcomes: readonly Outcome[]): number[] =>
  outcomes.map((entry) => entry.status).sort((x, y) => x - y);
const OPS = ["API-ADM-ROL-002", "API-ADM-ROL-003"] as const;

/** A warmed pool for `requests` concurrent requests, ended by the case. */
async function poolFor(requests: number): Promise<Pool> {
  const pool = runtimePool(url as string, ca, requests + 2);
  await warmPool(pool, requests + 2);
  return pool;
}
const appOf = (pool: Pool, actor: SeededProfile) =>
  roleDbApp({ store: dbPackage.createRoleAssignmentRepository(pool), actor });

const until = async (probe: () => Promise<boolean>, what: string): Promise<void> => {
  const giveUp = performance.now() + 5000;
  while (performance.now() < giveUp) {
    if (await probe()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`barrier not reached: ${what}`);
};
const waitersAre = (expected: number) =>
  until(
    async () => (await administratorSetLockWaiters(admin)) === expected,
    `${expected} on the Administrator-set lock`,
  );

const activeAdministrators = async (): Promise<number> =>
  (await storedRoleAssignments(admin)).filter(
    (row) => row.role === "ADMINISTRATOR" && row.state === "ACTIVE",
  ).length;
const refOfRow = async (profile: Seeded, role: string) =>
  (await storedRoleAssignments(admin)).find(
    (row) => row.targetProfileRef === profile.ref && row.role === role,
  )?.ref;

describe("TC-CON-ROLE-CREATE-001 grants that overlap create one ACTIVE assignment, and an Administrator grant waits on the Administrator-set lock (SPEC-110 §48 ROL-002, ux_role_assignments_profile_role_active, DB-IDM-002, AR-ROLE-004, SPEC-170 §24 / §30 TST-CON-001..003)", () => {
  it("TC-CON-ROLE-CREATE-001 (a) the same Staff grant under two keys: one 201 and one 200 with the same reference (the loser meets the unique index, goes back to its SAVEPOINT and finds the assignment), never a 500; one ACTIVE row; one COMMITTED and one NOOP Audit Event; two records naming the same assignment", async () => {
    const a = await seedMember(admin);
    const x = await seedMember(admin);
    await giveRole(admin, a, "ADMINISTRATOR");
    const pool = await poolFor(2);
    const claim = await installRoleClaimBarrier(admin, "API-ADM-ROL-002");
    const write = await installAssignmentWriteBarrier(admin);
    try {
      const deadlocks = await deadlockCount(admin);
      await claim.hold();
      const body = { target_profile_ref: x.ref, role: "STAFF" } as const;
      const apps = [appOf(pool, a), appOf(pool, a)];
      const pending = [
        outcome(apps[0]!.grant(body, KEY), apps[0]!.records),
        outcome(apps[1]!.grant(body, OTHER_KEY), apps[1]!.records),
      ];
      await untilBlockedAny(admin, 2);
      await write.hold();
      await claim.release();
      await until(
        async () => (await write.reached()) >= 1,
        "the first INSERT reached the write barrier",
      );
      await untilBlockedAny(admin, 2);
      await write.release();
      const results = await Promise.all(pending);
      expect(statuses(results)).toEqual([200, 201]);
      const refs = results.map((entry) => entry.body.data?.role_assignment_ref);
      expect(refs[0]).toBeDefined();
      expect(refs[0]).toBe(refs[1]);
      const rows = (await storedRoleAssignments(admin)).filter(
        (row) => row.targetProfileRef === x.ref,
      );
      expect(rows.map((row) => row.state)).toEqual(["ACTIVE"]);
      expect((await roleAuditRows(admin, OPS)).map((row) => row.audit_result).sort()).toEqual([
        "COMMITTED",
        "NOOP",
      ]);
      const records = await roleRecords(admin, "API-ADM-ROL-002");
      expect(records).toHaveLength(2);
      for (const record of records) expect(record.result_refs).toEqual([rows[0]?.ref]);
      expect((await deadlockCount(admin)) - deadlocks).toBe(0);
    } finally {
      await write.remove();
      await claim.remove();
      await pool.end();
    }
  });

  it("TC-CON-ROLE-CREATE-001 (b) two Administrator grants (to X and to Y) are serialized by the Administrator-set lock: while the first is held after its INSERT the second waits on that lock (one waiter); both are then 201 and both assignments are ACTIVE", async () => {
    const a = await seedMember(admin);
    const x = await seedMember(admin);
    const y = await seedMember(admin);
    await giveRole(admin, a, "ADMINISTRATOR");
    const pool = await poolFor(2);
    const claim = await installRoleClaimBarrier(admin, "API-ADM-ROL-002");
    const write = await installAssignmentWriteBarrier(admin);
    try {
      const deadlocks = await deadlockCount(admin);
      await claim.hold();
      const apps = [appOf(pool, a), appOf(pool, a)];
      const pending = [
        outcome(
          apps[0]!.grant({ target_profile_ref: x.ref, role: "ADMINISTRATOR" }, KEY),
          apps[0]!.records,
        ),
        outcome(
          apps[1]!.grant({ target_profile_ref: y.ref, role: "ADMINISTRATOR" }, OTHER_KEY),
          apps[1]!.records,
        ),
      ];
      await untilBlockedAny(admin, 2);
      await write.hold();
      await claim.release();
      await until(
        async () => (await write.reached()) >= 1,
        "the first INSERT reached the write barrier",
      );
      await waitersAre(1);
      await write.release();
      const results = await Promise.all(pending);
      expect(statuses(results)).toEqual([201, 201]);
      for (const profile of [x, y])
        expect(
          (await storedRoleAssignments(admin)).filter(
            (row) => row.targetProfileRef === profile.ref && row.state === "ACTIVE",
          ),
        ).toHaveLength(1);
      expect((await roleAuditRows(admin, OPS)).map((row) => row.audit_result)).toEqual([
        "COMMITTED",
        "COMMITTED",
      ]);
      expect((await deadlockCount(admin)) - deadlocks).toBe(0);
    } finally {
      await write.remove();
      await claim.remove();
      await pool.end();
    }
  });

  for (const requests of [2, 8])
    it(`TC-CON-ROLE-CREATE-001 (c) ${requests} requests with the same key and the same body: one 201 and the rest 200 with the same reference (the replay record's UNIQUE index serializes them); one row, one Audit Event, one record`, async () => {
      const a = await seedMember(admin);
      const x = await seedMember(admin);
      await giveRole(admin, a, "ADMINISTRATOR");
      const pool = await poolFor(requests);
      const claim = await installRoleClaimBarrier(admin, "API-ADM-ROL-002");
      try {
        const deadlocks = await deadlockCount(admin);
        await claim.hold();
        const pending = Array.from({ length: requests }, () => {
          const app = appOf(pool, a);
          return outcome(app.grant({ target_profile_ref: x.ref, role: "STAFF" }, KEY), app.records);
        });
        await untilBlockedAny(admin, requests);
        await claim.release();
        const results = await Promise.all(pending);
        expect(statuses(results)).toEqual([...Array(requests - 1).fill(200), 201]);
        const rows = (await storedRoleAssignments(admin)).filter(
          (row) => row.targetProfileRef === x.ref,
        );
        expect(rows).toHaveLength(1);
        for (const entry of results)
          expect(entry.body.data?.role_assignment_ref).toBe(rows[0]?.ref);
        expect(await roleAuditRows(admin, OPS)).toHaveLength(1);
        expect(await roleRecords(admin, "API-ADM-ROL-002")).toHaveLength(1);
        expect((await deadlockCount(admin)) - deadlocks).toBe(0);
      } finally {
        await claim.remove();
        await pool.end();
      }
    });
});

describe("TC-CON-ROLE-REVOKE-001 deactivations of Administrators that overlap never leave no active Administrator: the loser is refused by the Actor's re-evaluation after waiting on the Administrator-set lock (SPEC-110 §48 ROL-003, AR-ROLE-009, SEC-AZ-012, DB-AUTH-002, ACC-AUTH-007, SPEC-170 §24 / §30)", () => {
  it("TC-CON-ROLE-REVOKE-001 (a) A and B are the Administrators and each deactivates the other's row at the same time: one 200 and one 403 AUTHORIZATION_DENIED (the loser waited on the Administrator-set lock, one waiter), one Administrator stays ACTIVE; one COMMITTED and one DENIED Audit Event (the loser as the Actor, the winner's assignment as the target); no LAST_ADMINISTRATOR_PROTECTION audit or event; no deadlock", async () => {
    const a = await seedMember(admin);
    const b = await seedMember(admin);
    const aRole = await giveRole(admin, a, "ADMINISTRATOR");
    const bRole = await giveRole(admin, b, "ADMINISTRATOR");
    const pool = await poolFor(2);
    const claim = await installRoleClaimBarrier(admin, "API-ADM-ROL-003");
    const write = await installAssignmentWriteBarrier(admin);
    try {
      const deadlocks = await deadlockCount(admin);
      await claim.hold();
      const appA = appOf(pool, a);
      const appB = appOf(pool, b);
      const pending = [
        outcome(appA.deactivate(bRole.ref, KEY), appA.records),
        outcome(appB.deactivate(aRole.ref, OTHER_KEY), appB.records),
      ];
      await untilBlockedAny(admin, 2);
      await write.hold();
      await claim.release();
      await until(
        async () => (await write.reached()) >= 1,
        "the first UPDATE reached the write barrier",
      );
      await waitersAre(1);
      await untilBlockedAny(admin, 2);
      await write.release();
      const results = await Promise.all(pending);
      expect(statuses(results)).toEqual([200, 403]);
      const loser = results.find((entry) => entry.status === 403);
      expect(loser?.body.error).toMatchObject({ code: "AUTHORIZATION_DENIED", details: null });
      expect(await activeAdministrators()).toBe(1);
      const rows = await storedRoleAssignments(admin);
      const winnerRow = rows.find((row) => row.state === "ACTIVE");
      const loserRow = rows.find((row) => row.state === "REVOKED");
      const audits = await roleAuditRows(admin, OPS);
      expect(audits.map((row) => row.audit_result).sort()).toEqual(["COMMITTED", "REJECTED"]);
      const denied = audits.find((row) => row.audit_result === "REJECTED");
      expect(denied).toMatchObject({
        audit_event_type: "PRIVILEGED_OPERATION_DENIED",
        reason_code: "AUTHORIZATION_DENIED",
        actor_ref: loserRow?.targetProfileRef,
        target_ref: winnerRow?.ref,
      });
      expect(audits.filter((row) => row.reason_code === "LAST_ADMINISTRATOR_PROTECTION")).toEqual(
        [],
      );
      for (const entry of results) expect(lastAdminProtections(entry.records)).toEqual([]);
      expect((await deadlockCount(admin)) - deadlocks).toBe(0);
    } finally {
      await write.remove();
      await claim.remove();
      await pool.end();
    }
  });

  it("TC-CON-ROLE-REVOKE-001 (b) A, B and C are Administrators; A deactivates B (held after its UPDATE), then B deactivates C and waits on the Administrator-set lock: A to B is 200 and B to C is 403 AUTHORIZATION_DENIED (B was revoked); A and C stay ACTIVE; one COMMITTED and one DENIED Audit Event (the Actor B, C's assignment as the target); no deadlock", async () => {
    const a = await seedMember(admin);
    const b = await seedMember(admin);
    const c = await seedMember(admin);
    await giveRole(admin, a, "ADMINISTRATOR");
    const bRole = await giveRole(admin, b, "ADMINISTRATOR");
    const cRole = await giveRole(admin, c, "ADMINISTRATOR");
    const pool = await poolFor(2);
    const write = await installAssignmentWriteBarrier(admin, { publicRefs: [bRole.ref] });
    try {
      const deadlocks = await deadlockCount(admin);
      await write.hold();
      const appA = appOf(pool, a);
      const appB = appOf(pool, b);
      const first = outcome(appA.deactivate(bRole.ref, KEY), appA.records);
      await until(async () => (await write.reached()) >= 1, "A to B reached the write barrier");
      await untilBlockedAny(admin, 1);
      const second = outcome(appB.deactivate(cRole.ref, OTHER_KEY), appB.records);
      await waitersAre(1);
      await write.release();
      const [one, two] = await Promise.all([first, second]);
      expect([one.status, two.status]).toEqual([200, 403]);
      expect(two.body.error).toMatchObject({ code: "AUTHORIZATION_DENIED", details: null });
      const rows = await storedRoleAssignments(admin);
      expect(rows.map((row) => [row.targetProfileRef, row.state])).toEqual([
        [a.ref, "ACTIVE"],
        [b.ref, "REVOKED"],
        [c.ref, "ACTIVE"],
      ]);
      const audits = await roleAuditRows(admin, OPS);
      expect(audits.map((row) => row.audit_result).sort()).toEqual(["COMMITTED", "REJECTED"]);
      expect(audits.find((row) => row.audit_result === "REJECTED")).toMatchObject({
        reason_code: "AUTHORIZATION_DENIED",
        actor_ref: b.ref,
        target_ref: cRole.ref,
      });
      expect(lastAdminProtections(two.records)).toEqual([]);
      expect((await deadlockCount(admin)) - deadlocks).toBe(0);
    } finally {
      await write.remove();
      await pool.end();
    }
  });

  it("TC-CON-ROLE-REVOKE-001 (b2) the reverse order: B deactivates C (held after its UPDATE), then A deactivates B and waits: both are 200 (B was still active when its turn came); only A stays ACTIVE, and the count of active Administrators is never zero", async () => {
    const a = await seedMember(admin);
    const b = await seedMember(admin);
    const c = await seedMember(admin);
    await giveRole(admin, a, "ADMINISTRATOR");
    const bRole = await giveRole(admin, b, "ADMINISTRATOR");
    const cRole = await giveRole(admin, c, "ADMINISTRATOR");
    const pool = await poolFor(2);
    const write = await installAssignmentWriteBarrier(admin, { publicRefs: [cRole.ref] });
    try {
      const deadlocks = await deadlockCount(admin);
      await write.hold();
      const appA = appOf(pool, a);
      const appB = appOf(pool, b);
      const first = outcome(appB.deactivate(cRole.ref, KEY), appB.records);
      await until(async () => (await write.reached()) >= 1, "B to C reached the write barrier");
      await untilBlockedAny(admin, 1);
      const second = outcome(appA.deactivate(bRole.ref, OTHER_KEY), appA.records);
      await waitersAre(1);
      await write.release();
      const [one, two] = await Promise.all([first, second]);
      expect([one.status, two.status]).toEqual([200, 200]);
      expect(
        (await storedRoleAssignments(admin)).map((row) => [row.targetProfileRef, row.state]),
      ).toEqual([
        [a.ref, "ACTIVE"],
        [b.ref, "REVOKED"],
        [c.ref, "REVOKED"],
      ]);
      expect(await activeAdministrators()).toBe(1);
      expect((await roleAuditRows(admin, OPS)).map((row) => row.audit_result)).toEqual([
        "COMMITTED",
        "COMMITTED",
      ]);
      expect((await deadlockCount(admin)) - deadlocks).toBe(0);
    } finally {
      await write.remove();
      await pool.end();
    }
  });
});

describe("TC-CON-AUDIT-001 two deactivations of the same assignment under two keys change it once and write one COMMITTED and one NOOP Audit Event (SPEC-110 §48 ROL-003, OBS-AUD-007, G-6, SPEC-170 TST-CON-003)", () => {
  for (const role of ["STAFF", "ADMINISTRATOR"] as const)
    it(`TC-CON-AUDIT-001 (${role}) A deactivates the same ${role} assignment under keys K1 and K2 at once: both 200 with the same REVOKED summary; revoked_at and revoked_by are one pair; one COMMITTED and one NOOP Audit Event; two records`, async () => {
      const a = await seedMember(admin);
      const y = await seedMember(admin);
      await giveRole(admin, a, "ADMINISTRATOR");
      if (role === "ADMINISTRATOR") await giveRole(admin, await seedMember(admin), "ADMINISTRATOR");
      const yRole = await giveRole(admin, y, role);
      const pool = await poolFor(2);
      const claim = await installRoleClaimBarrier(admin, "API-ADM-ROL-003");
      try {
        const deadlocks = await deadlockCount(admin);
        await claim.hold();
        const apps = [appOf(pool, a), appOf(pool, a)];
        const pending = [
          outcome(apps[0]!.deactivate(yRole.ref, KEY), apps[0]!.records),
          outcome(apps[1]!.deactivate(yRole.ref, OTHER_KEY), apps[1]!.records),
        ];
        await untilBlockedAny(admin, 2);
        await claim.release();
        const results = await Promise.all(pending);
        expect(statuses(results)).toEqual([200, 200]);
        expect(results[0]?.body.data).toEqual(results[1]?.body.data);
        expect(results[0]?.body.data).toMatchObject({
          state: "REVOKED",
          revoked_by_profile_ref: a.ref,
        });
        const rows = (await storedRoleAssignments(admin)).filter(
          (row) => row.targetProfileRef === y.ref,
        );
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ state: "REVOKED", revokedByProfileRef: a.ref });
        expect(results[0]?.body.data?.revoked_at).toBe(rows[0]?.revokedAt);
        expect((await roleAuditRows(admin, OPS)).map((row) => row.audit_result).sort()).toEqual([
          "COMMITTED",
          "NOOP",
        ]);
        expect(await roleRecords(admin, "API-ADM-ROL-003")).toHaveLength(2);
        expect((await deadlockCount(admin)) - deadlocks).toBe(0);
      } finally {
        await claim.remove();
        await pool.end();
      }
    });

  it("TC-CON-AUDIT-001 (many) eight Staff assignments deactivated by eight requests at once: eight 200, eight REVOKED rows, exactly eight COMMITTED Audit Events (one per assignment, none missing and none twice), each at its row's transaction time", async () => {
    const a = await seedMember(admin);
    await giveRole(admin, a, "ADMINISTRATOR");
    const roles: Seeded[] = [];
    for (let index = 0; index < 8; index += 1)
      roles.push(await giveRole(admin, await seedMember(admin), "STAFF"));
    const pool = await poolFor(8);
    const claim = await installRoleClaimBarrier(admin, "API-ADM-ROL-003");
    try {
      await claim.hold();
      const pending = roles.map((role, index) => {
        const app = appOf(pool, a);
        return outcome(app.deactivate(role.ref, `synthetic-key-many-${index}-000000`), app.records);
      });
      await untilBlockedAny(admin, 8);
      await claim.release();
      const results = await Promise.all(pending);
      expect(statuses(results)).toEqual(Array(8).fill(200));
      const audits = await roleAuditRows(admin, OPS);
      expect(audits).toHaveLength(8);
      expect(audits.every((row) => row.audit_result === "COMMITTED" && row.times_equal)).toBe(true);
      expect(audits.map((row) => row.target_ref).sort()).toEqual(
        roles.map((role) => role.ref).sort(),
      );
      expect(
        (await storedRoleAssignments(admin)).filter((row) => row.state === "REVOKED"),
      ).toHaveLength(8);
    } finally {
      await claim.remove();
      await pool.end();
    }
  });
});

describe("TC-AR-ROLE-009-001 an external revocation of the Actor's own Administrator row cannot slip between the Actor's re-evaluation and the deactivation (AR-ROLE-009, AR-ROLE-005, SEC-AZ-012, ACC-AUTH-007, SPEC-110 §48 ROL-003 step 3)", () => {
  /** A and B are the Administrators; the stub Principal says A is an Administrator whatever the database holds. */
  async function pair() {
    const a = await seedMember(admin);
    const b = await seedMember(admin);
    const aRole = await giveRole(admin, a, "ADMINISTRATOR");
    const bRole = await giveRole(admin, b, "ADMINISTRATOR");
    return { a, b, aRole, bRole };
  }
  const expectRefused = async (result: Outcome, a: SeededProfile, b: Seeded, bRole: Seeded) => {
    expect(result.status).toBe(403);
    expect(result.body.error).toMatchObject({ code: "AUTHORIZATION_DENIED", details: null });
    expect(await refOfRow(b, "ADMINISTRATOR")).toBe(bRole.ref);
    expect((await storedRoleAssignments(admin)).find((row) => row.ref === bRole.ref)?.state).toBe(
      "ACTIVE",
    );
    expect(await roleRecords(admin, "API-ADM-ROL-003")).toEqual([]);
    const audits = await roleAuditRows(admin, OPS);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      audit_event_type: "PRIVILEGED_OPERATION_DENIED",
      reason_code: "AUTHORIZATION_DENIED",
      actor_ref: a.ref,
      target_ref: bRole.ref,
    });
    expect(lastAdminProtections(result.records)).toEqual([]);
  };

  it("TC-AR-ROLE-009-001 (a) the revocation of A's row is committed before the request: A's deactivation of B is 403, B stays ACTIVE, no record, one denial Audit Event, no last-Administrator event", async () => {
    const { a, b, aRole, bRole } = await pair();
    await revokeDirectly(admin, aRole.id);
    const pool = await poolFor(1);
    try {
      const app = appOf(pool, a);
      await expectRefused(await outcome(app.deactivate(bRole.ref), app.records), a, b, bRole);
    } finally {
      await pool.end();
    }
  });

  it("TC-AR-ROLE-009-001 (b) the revocation is an UPDATE that is not committed yet: the request waits on A's row (FOR SHARE) and, when the holder commits, re-evaluates it and is 403 with the same post-conditions as (a)", async () => {
    const { a, b, aRole, bRole } = await pair();
    const holder = new Client({ connectionString: url });
    await holder.connect();
    const pool = await poolFor(1);
    try {
      await holder.query("BEGIN");
      await revokeDirectly(holder, aRole.id);
      const app = appOf(pool, a);
      const pending = outcome(app.deactivate(bRole.ref), app.records);
      await untilBlockedAny(admin, 1);
      await holder.query("COMMIT");
      await expectRefused(await pending, a, b, bRole);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await holder.end();
      await pool.end();
    }
  });

  it("TC-AR-ROLE-009-001 (b') as the control of (b): when the holder rolls back instead, the same waiting request reads A's row ACTIVE and succeeds: 200, B is REVOKED, A stays ACTIVE (the waiting really happened)", async () => {
    const { a, aRole, bRole } = await pair();
    const holder = new Client({ connectionString: url });
    await holder.connect();
    const pool = await poolFor(1);
    try {
      await holder.query("BEGIN");
      await revokeDirectly(holder, aRole.id);
      const app = appOf(pool, a);
      const pending = outcome(app.deactivate(bRole.ref), app.records);
      await untilBlockedAny(admin, 1);
      await holder.query("ROLLBACK");
      const result = await pending;
      expect(result.status).toBe(200);
      const rows = await storedRoleAssignments(admin);
      expect(rows.find((row) => row.ref === bRole.ref)?.state).toBe("REVOKED");
      expect(rows.find((row) => row.ref === aRole.ref)?.state).toBe("ACTIVE");
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await holder.end();
      await pool.end();
    }
  });

  it("TC-AR-ROLE-009-001 (c) once the request holds the Administrator-set lock and A's row FOR SHARE (held after its UPDATE of B's row), an external UPDATE of A's row is refused by the lock (SQLSTATE 55P03 under lock_timeout 200 ms): the request is then 200, B is REVOKED and A stays ACTIVE", async () => {
    const { a, aRole, bRole } = await pair();
    const holder = new Client({ connectionString: url });
    await holder.connect();
    const pool = await poolFor(1);
    const write = await installAssignmentWriteBarrier(admin, { publicRefs: [bRole.ref] });
    try {
      await write.hold();
      const app = appOf(pool, a);
      const pending = outcome(app.deactivate(bRole.ref), app.records);
      await until(
        async () => (await write.reached()) >= 1,
        "the UPDATE of B's row reached the write barrier",
      );
      await untilBlockedAny(admin, 1);
      await holder.query("BEGIN");
      await holder.query("SET LOCAL lock_timeout = '200ms'");
      await expect(revokeDirectly(holder, aRole.id)).rejects.toMatchObject({ code: "55P03" });
      await holder.query("ROLLBACK");
      await write.release();
      const result = await pending;
      expect(result.status).toBe(200);
      const rows = await storedRoleAssignments(admin);
      expect(rows.find((row) => row.ref === bRole.ref)?.state).toBe("REVOKED");
      expect(rows.find((row) => row.ref === aRole.ref)?.state).toBe("ACTIVE");
    } finally {
      await write.remove();
      await holder.query("ROLLBACK").catch(() => undefined);
      await holder.end();
      await pool.end();
    }
  });
});
