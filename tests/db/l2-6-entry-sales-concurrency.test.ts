// PR-L2-6 C1 (G10 concurrency, real PostgreSQL 17): API-ADM-ENT-SALES-003 against parallel purchases and against itself
// (SPEC-030 BR-SAL-008, SPEC-110 §48.1 Effect / Transaction, SPEC-100 §47 lock order, DB-IDM-002, DB-TIM-004, INV-010-01,
// TST-CON-001..003, TST-IDM-007, plan G10 / D-3 / D-8).
//
// The race window is made by a barrier, not by a sleep: a setup session holds the row lock of the Offering, every call starts, and
// the test waits until PostgreSQL itself reports that the expected number of app_api_runtime backends are blocked on a lock
// (pg_stat_activity wait_event_type = 'Lock') before it commits the holder. The verdict is the invariants and the final database
// state, never which request wins: both orders of the race are legal outcomes and are listed. Each case has its own Event, Offerings,
// Profiles and Pool (sized for the case and warmed first). A call that ends `unavailable` or throws, or a 500 / 503, is a failure of
// the case. Needs TEST_DATABASE_URL and TEST_DATABASE_CA and fails (it does not skip) without them. Written before the repository
// and the routes exist: every case fails until PR-L2-6 C3 / C4. The release x PATCH race (plan: optional) is not written here.
// TC-API-ADM-ENT-SALES-003-023 .. 025 (plan v1.6, SPEC-110 §48.1 Currency, Acceptance 72, SPEC-100 DB-SEED-002): a PATCH with a
// `currency` is serialized with the initial data seed by its advisory lock, taken before the Offering row lock.
import { readFile } from "node:fs/promises";
import type { LogEvent } from "@off-r39x/observability";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as dbPackage from "../../packages/db/src/index.ts";
import { observeDatabase } from "../../packages/db/src/observability.ts";
import { KEY, OTHER_KEY, salesDbApp } from "../harness/api/entry-sales-rig.ts";
import {
  advisoryLocksHeldBy,
  advisoryWaitersOf,
  backendPidOf,
  deadlockCount,
  entryItem,
  heldAllocationSum,
  OPERATION_ID,
  orderCountOf,
  purchaseInput,
  resetSalesWorld,
  runtimePool,
  type Seeded,
  salesAuditRows,
  salesRecords,
  seedAdministrator,
  seedEvent,
  seedGoodsWithCurrency,
  seedProfiles,
  seedSalesOffering,
  settle,
  storedOffering,
  takeSeedLock,
  untilBlocked,
  untilBlockedAny,
  warmPool,
} from "../harness/db/entry-sales-fixtures.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { installRoleClaimBarrier, recordingPool } from "../harness/db/role-assignment-faults.ts";
import type { SeededProfile } from "../harness/db/role-assignment-fixtures.ts";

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
  await resetSalesWorld(admin);
});

const lockOffering = "SELECT id FROM app.entry_ticket_offerings WHERE id = $1::bigint FOR UPDATE";
const lockOfferings =
  "SELECT id FROM app.entry_ticket_offerings WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE";
const audits = () => salesAuditRows(admin, [OPERATION_ID]);

/** A warmed pool for `requests` concurrent calls, with the retry events of the database layer recorded. */
async function poolFor(requests: number) {
  const pool = runtimePool(url as string, ca, requests + 2);
  const events: LogEvent[] = [];
  observeDatabase(pool, { log: (event) => events.push(event) });
  await warmPool(pool, requests + 2);
  return {
    pool,
    deadlockRetries: () =>
      events.filter(
        (event) =>
          event.event_name === "db.transaction.retry_scheduled" &&
          (event as { sqlstate?: string }).sqlstate === "40P01",
      ).length,
  };
}
const appOf = (pool: Pool, actor: SeededProfile) =>
  salesDbApp({
    store: (
      dbPackage as unknown as { createEntryOfferingAdminRepository(pool: unknown): unknown }
    ).createEntryOfferingAdminRepository(pool),
    actor,
  });
type Body = {
  data?: Record<string, unknown>;
  meta?: { request_id?: string };
  error?: { code: string };
};
const respond = async (call: Promise<Response>) => {
  const res = await call;
  return { status: res.status, body: (await res.json()) as Body };
};
const heldPlusCommitted = (row: { heldQuantity: number; committedQuantity: number }) =>
  row.heldQuantity + row.committedQuantity;

describe("TC-BR-SAL-008-002 purchases and a capacity lowered at the same moment never leave more sold than the capacity (SPEC-030 BR-SAL-008, SPEC-110 §48.1, INV-010-01, DB-ENT-002, TST-CON-001..003)", () => {
  it("TC-BR-SAL-008-002 capacity 10 and 8 purchases of one ticket meet a PATCH to 5, all waiting on the Offering lock together: either the PATCH is 200 and exactly 5 purchases are created and 3 are SOLD_OUT (the capacity ends at 5 with held 5), or the PATCH is 422 and all 8 are created (the capacity stays 10 with held 8); held + committed never exceeds the capacity, the counters equal the Allocations and the Orders, nothing is 500 / 503 / unavailable, and no deadlock occurs", async () => {
    const actor = await seedAdministrator(admin);
    const eventId = await seedEvent(admin);
    const offering = await seedSalesOffering(admin, eventId, {
      capacity: 10,
      held: 0,
      committed: 0,
      purchaseLimit: 5,
    });
    const buyers = (await seedProfiles(admin, 8)) as Seeded[];
    const { pool, deadlockRetries } = await poolFor(9);
    const holder = new Client({ connectionString: url });
    await holder.connect();
    const deadlocks = await deadlockCount(admin);
    let calls: Promise<unknown>[] = [];
    try {
      const purchases = dbPackage.createEntryPurchaseRepository(pool);
      await holder.query("BEGIN");
      await holder.query(lockOffering, [offering.id]);
      const purchaseCalls = buyers.map((buyer) =>
        settle(
          purchases.acquireEntryAllocationAndCreateOrder(
            purchaseInput(buyer.ref, [entryItem(offering.ref, 1)]),
          ),
        ),
      );
      const patch = respond(appOf(pool, actor).update(offering.ref, { sales_capacity: 5 }));
      calls = [...purchaseCalls, patch];
      await untilBlocked(admin, 9);
      await holder.query("COMMIT");
      const outcomes = await Promise.all(purchaseCalls);
      const result = await patch;

      const created = outcomes.filter(
        (outcome) => outcome.settled === "value" && outcome.value.status === "created",
      ).length;
      const rejected = outcomes.filter(
        (outcome) => outcome.settled === "value" && outcome.value.status === "rejected",
      );
      expect(
        outcomes.every((outcome) => outcome.settled === "value"),
        "no purchase threw or became unavailable",
      ).toBe(true);
      expect(
        outcomes.every(
          (outcome) =>
            outcome.settled === "value" &&
            (outcome.value.status === "created" || outcome.value.status === "rejected"),
        ),
      ).toBe(true);
      for (const outcome of rejected) expect(JSON.stringify(outcome)).toContain("SOLD_OUT");
      expect([200, 422]).toContain(result.status);

      const final = await storedOffering(admin, offering.id);
      expect(heldPlusCommitted(final)).toBeLessThanOrEqual(final.salesCapacity);
      expect(final.heldQuantity).toBe(created);
      expect(await heldAllocationSum(admin, offering.id)).toBe(created);
      expect(await orderCountOf(admin, offering.id)).toBe(created);
      if (result.status === 200) {
        expect([created, rejected.length, final.salesCapacity]).toEqual([5, 3, 5]);
        const rows = await audits();
        expect(rows.map((row) => row.audit_result)).toEqual(["COMMITTED"]);
      } else {
        expect(result.body.error?.code).toBe("DOMAIN_RULE_VIOLATION");
        expect([created, rejected.length, final.salesCapacity]).toEqual([8, 0, 10]);
        const rows = await audits();
        expect(rows.map((row) => row.audit_result)).toEqual(["REJECTED"]);
        expect(rows[0]?.reason_code).toBe("DOMAIN_RULE_VIOLATION");
        expect(await salesRecords(admin, OPERATION_ID)).toEqual([]);
      }
      expect(deadlockRetries()).toBe(0);
      expect(await deadlockCount(admin)).toBe(deadlocks);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await Promise.all(calls);
      await holder.end().catch(() => undefined);
      await pool.end();
    }
  });

  it("TC-BR-SAL-008-004 a cart purchase of two Offerings (A, B) and two PATCHes, one on each, waiting together never deadlock: the purchase takes the Offerings in id order and the PATCH only one row, so every request ends 200, 422 or created and the counters equal the Allocations", async () => {
    const actor = await seedAdministrator(admin);
    const eventId = await seedEvent(admin);
    const a = await seedSalesOffering(admin, eventId, {
      capacity: 6,
      held: 0,
      committed: 0,
      purchaseLimit: 5,
    });
    const b = await seedSalesOffering(admin, eventId, {
      capacity: 6,
      held: 0,
      committed: 0,
      purchaseLimit: 5,
    });
    const buyers = (await seedProfiles(admin, 4)) as Seeded[];
    const { pool, deadlockRetries } = await poolFor(6);
    const holder = new Client({ connectionString: url });
    await holder.connect();
    const deadlocks = await deadlockCount(admin);
    let calls: Promise<unknown>[] = [];
    try {
      const purchases = dbPackage.createEntryPurchaseRepository(pool);
      await holder.query("BEGIN");
      await holder.query(lockOfferings, [[a.id, b.id]]);
      const cart = buyers.map((buyer, index) =>
        settle(
          purchases.acquireEntryAllocationAndCreateOrder(
            purchaseInput(
              buyer.ref,
              index % 2 === 0
                ? [entryItem(a.ref, 1), entryItem(b.ref, 1)]
                : [entryItem(b.ref, 1), entryItem(a.ref, 1)],
            ),
          ),
        ),
      );
      const patchA = respond(appOf(pool, actor).update(a.ref, { sales_capacity: 3 }));
      const patchB = respond(appOf(pool, actor).update(b.ref, { sales_capacity: 3 }, OTHER_KEY));
      calls = [...cart, patchA, patchB];
      // The holder keeps both A and B (locked in id order): the four purchases and the two PATCHes all wait on it, six backends.
      await untilBlocked(admin, 6);
      await holder.query("COMMIT");
      const outcomes = await Promise.all(cart);
      const [ra, rb] = await Promise.all([patchA, patchB]);
      for (const result of [ra, rb]) expect([200, 422]).toContain(result.status);
      expect(
        outcomes.every(
          (outcome) =>
            outcome.settled === "value" &&
            (outcome.value.status === "created" || outcome.value.status === "rejected"),
        ),
        "no purchase threw or became unavailable",
      ).toBe(true);
      const created = outcomes.filter(
        (outcome) => outcome.settled === "value" && outcome.value.status === "created",
      ).length;
      for (const offering of [a, b]) {
        const row = await storedOffering(admin, offering.id);
        expect(heldPlusCommitted(row)).toBeLessThanOrEqual(row.salesCapacity);
        expect(row.heldQuantity).toBe(created);
        expect(await heldAllocationSum(admin, offering.id)).toBe(created);
      }
      expect(deadlockRetries()).toBe(0);
      expect(await deadlockCount(admin)).toBe(deadlocks);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await Promise.all(calls);
      await holder.end().catch(() => undefined);
      await pool.end();
    }
  });
});

describe("TC-API-ADM-ENT-SALES-003-018 two administrators changing one Offering are serialized by its row lock (SPEC-110 §48.1, UCR-110-028, plan G-7 / D-8)", () => {
  async function twoAdmins() {
    const first = await seedAdministrator(admin);
    const second = await seedAdministrator(admin);
    const eventId = await seedEvent(admin);
    const offering = await seedSalesOffering(admin, eventId, {
      name: "合成 競合",
      capacity: 10,
      held: 0,
      committed: 0,
      updatedAt: "2026-12-05T01:02:03.456789Z",
    });
    return { first, second, offering };
  }

  it("TC-API-ADM-ENT-SALES-003-018 (a) with the same expected_updated_at exactly one is 200 and the other 409 STATE_CONFLICT (not a 500, not both 200); the row is the winner's, one COMMITTED and one REJECTED Audit Event, one record", async () => {
    const { first, second, offering } = await twoAdmins();
    const { pool } = await poolFor(2);
    const holder = new Client({ connectionString: url });
    await holder.connect();
    let calls: Promise<unknown>[] = [];
    try {
      await holder.query("BEGIN");
      await holder.query(lockOffering, [offering.id]);
      const one = respond(
        appOf(pool, first).update(offering.ref, {
          name: "管理者一",
          expected_updated_at: "2026-12-05T01:02:03.456Z",
        }),
      );
      const two = respond(
        appOf(pool, second).update(
          offering.ref,
          { name: "管理者二", expected_updated_at: "2026-12-05T01:02:03.456Z" },
          OTHER_KEY,
        ),
      );
      calls = [one, two];
      await untilBlocked(admin, 2);
      await holder.query("COMMIT");
      const results = await Promise.all([one, two]);
      expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
      const loser = results.find((result) => result.status === 409);
      expect(loser?.body.error?.code).toBe("STATE_CONFLICT");
      const row = await storedOffering(admin, offering.id);
      expect(["管理者一", "管理者二"]).toContain(row.name);
      expect((await audits()).map((entry) => entry.audit_result).sort()).toEqual([
        "COMMITTED",
        "REJECTED",
      ]);
      expect(await salesRecords(admin, OPERATION_ID)).toHaveLength(1);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await Promise.all(calls);
      await holder.end().catch(() => undefined);
      await pool.end();
    }
  });

  it("TC-API-ADM-ENT-SALES-003-018 (b) without expected_updated_at both are 200 and the later one wins (G-7); the final name is the second committed one, two COMMITTED Audit Events, two records, and updated_at moved forward twice", async () => {
    const { first, second, offering } = await twoAdmins();
    const { pool } = await poolFor(2);
    const holder = new Client({ connectionString: url });
    await holder.connect();
    let calls: Promise<unknown>[] = [];
    try {
      await holder.query("BEGIN");
      await holder.query(lockOffering, [offering.id]);
      const one = respond(appOf(pool, first).update(offering.ref, { name: "管理者一" }));
      const two = respond(
        appOf(pool, second).update(offering.ref, { name: "管理者二" }, OTHER_KEY),
      );
      calls = [one, two];
      await untilBlocked(admin, 2);
      await holder.query("COMMIT");
      const results = await Promise.all([one, two]);
      expect(results.map((result) => result.status)).toEqual([200, 200]);
      const rows = await audits();
      expect(rows.map((entry) => entry.audit_result)).toEqual(["COMMITTED", "COMMITTED"]);
      const row = await storedOffering(admin, offering.id);
      // DB-TIM-004 makes the two updated_at values strictly increasing, so the larger one is the later transaction: its name is the
      // final row's, and the later COMMITTED Audit Event is the one that carries its request_id.
      const [early, late] = [...results].sort((x, y) =>
        String(x.body.data?.updated_at) < String(y.body.data?.updated_at) ? -1 : 1,
      ) as [(typeof results)[number], (typeof results)[number]];
      expect(String(late.body.data?.updated_at) > String(early.body.data?.updated_at)).toBe(true);
      expect(late.body.data?.name).toBe(row.name);
      expect(early.body.data?.name).not.toBe(row.name);
      expect(rows[rows.length - 1]?.request_id).toBe(late.body.meta?.request_id);
      expect(rows[0]?.request_id).toBe(early.body.meta?.request_id);
      expect(await salesRecords(admin, OPERATION_ID)).toHaveLength(2);
      expect(row.updatedAtMicro > "2026-12-05T01:02:03.456789Z").toBe(true);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await Promise.all(calls);
      await holder.end().catch(() => undefined);
      await pool.end();
    }
  });
});

describe("TC-API-ADM-ENT-SALES-003-019 two requests with the same key and body at the same moment make one change (DB-IDM-002, TST-IDM-007, SPEC-110 §18.1)", () => {
  it("TC-API-ADM-ENT-SALES-003-019 both are held at the record INSERT by a barrier, then released together: both are 200 with the same Offering, one replay record, one COMMITTED Audit Event (the loser replays and writes none), and the row changed once", async () => {
    const actor = await seedAdministrator(admin);
    const eventId = await seedEvent(admin);
    const offering = await seedSalesOffering(admin, eventId, {
      capacity: 10,
      held: 0,
      committed: 0,
      updatedAt: "2026-12-05T01:02:03.456789Z",
    });
    const { pool } = await poolFor(2);
    const claim = await installRoleClaimBarrier(admin, OPERATION_ID);
    let calls: Promise<unknown>[] = [];
    try {
      await claim.hold();
      const one = respond(appOf(pool, actor).update(offering.ref, { sales_capacity: 7 }, KEY));
      const two = respond(appOf(pool, actor).update(offering.ref, { sales_capacity: 7 }, KEY));
      calls = [one, two];
      await untilBlockedAny(admin, 2);
      await claim.release();
      const results = await Promise.all([one, two]);
      expect(results.map((result) => result.status)).toEqual([200, 200]);
      expect(results[0]?.body.data?.offering_ref).toBe(offering.ref);
      expect(results[1]?.body.data).toEqual(results[0]?.body.data);
      const row = await storedOffering(admin, offering.id);
      expect(row.salesCapacity).toBe(7);
      expect(await salesRecords(admin, OPERATION_ID)).toHaveLength(1);
      expect((await audits()).map((entry) => entry.audit_result)).toEqual(["COMMITTED"]);
    } finally {
      await claim.release().catch(() => undefined);
      await Promise.all(calls);
      await claim.remove();
      await pool.end();
    }
  });
});

describe("TC-API-ADM-ENT-SALES-003-023 .. 025 a currency change is serialized with the initial data seed by the seed's advisory lock (SPEC-110 §48.1 Currency, Acceptance 72, SPEC-100 DB-SEED-002, BR-SAL-009, TST-CON-001)", () => {
  /**
   * One JPY Offering is the only sales setting of its Event. A setup session holds the seed's advisory lock and has inserted a JPY
   * Goods it has not committed yet (what the seed does), so that a read without that lock would not see the Goods.
   */
  async function whileSeeding(
    work: (scene: {
      offering: { id: string; ref: string };
      seeder: Client;
      /** Starts the change to USD and returns once PostgreSQL reports it waiting for the seeder's advisory lock. */
      startWaitingPatch(): Promise<{ patch: ReturnType<typeof respond> }>;
    }) => Promise<void>,
  ) {
    const actor = await seedAdministrator(admin);
    const eventId = await seedEvent(admin);
    const offering = await seedSalesOffering(admin, eventId, {
      capacity: 10,
      held: 0,
      committed: 0,
      currency: "JPY",
    });
    const { pool } = await poolFor(1);
    const seeder = new Client({ connectionString: url });
    await seeder.connect();
    let call: ReturnType<typeof respond> | undefined;
    try {
      await seeder.query("BEGIN");
      await seeder.query(takeSeedLock);
      await seedGoodsWithCurrency(seeder, eventId, "JPY");
      const seederPid = await backendPidOf(seeder);
      await work({
        offering,
        seeder,
        async startWaitingPatch() {
          const patch = respond(appOf(pool, actor).update(offering.ref, { currency: "USD" }));
          call = patch;
          const blocked = await untilBlocked(admin, 1);
          expect(await advisoryWaitersOf(admin, seederPid)).toEqual(blocked);
          // Wrapped, so that awaiting this function does not await the request that is still waiting.
          return { patch };
        },
      });
    } finally {
      await seeder.query("ROLLBACK").catch(() => undefined);
      await call?.catch(() => undefined);
      await seeder.end().catch(() => undefined);
      await pool.end();
    }
  }

  it("TC-API-ADM-ENT-SALES-003-023 a PATCH to USD started while the seed holds its lock with an uncommitted JPY Goods waits for that advisory lock, and after the seed commits it sees the Goods: 422 DOMAIN_RULE_VIOLATION, the currency stays JPY, one REJECTED Audit Event, no replay record", async () => {
    await whileSeeding(async ({ offering, seeder, startWaitingPatch }) => {
      const { patch } = await startWaitingPatch();
      await seeder.query("COMMIT");
      const result = await patch;
      expect(result.status).toBe(422);
      expect(result.body.error?.code).toBe("DOMAIN_RULE_VIOLATION");
      expect((await storedOffering(admin, offering.id)).currency).toBe("JPY");
      const rows = await audits();
      expect(rows.map((row) => row.audit_result)).toEqual(["REJECTED"]);
      expect(rows[0]?.reason_code).toBe("DOMAIN_RULE_VIOLATION");
      expect(await salesRecords(admin, OPERATION_ID)).toEqual([]);
    });
  });

  it("TC-API-ADM-ENT-SALES-003-024 while that PATCH waits for the advisory lock it holds no lock on the Offering row (the advisory lock comes before FOR UPDATE): another session takes the row FOR UPDATE NOWAIT", async () => {
    await whileSeeding(async ({ offering, seeder, startWaitingPatch }) => {
      const { patch } = await startWaitingPatch();
      // Autocommit: the probe's row lock ends with the statement. A locked row would be SQLSTATE 55P03.
      const probe = await admin.query(`${lockOffering} NOWAIT`, [offering.id]);
      expect(probe.rowCount).toBe(1);
      await seeder.query("COMMIT");
      expect((await patch).status).toBe(422);
    });
  });

  it("TC-API-ADM-ENT-SALES-003-025 a PATCH without currency takes no advisory lock: while another session holds the seed lock, a sales_capacity change is 200, sends no advisory lock statement and leaves the lock with its holder", async () => {
    const actor = await seedAdministrator(admin);
    const eventId = await seedEvent(admin);
    const offering = await seedSalesOffering(admin, eventId, {
      capacity: 10,
      held: 0,
      committed: 0,
    });
    const { pool } = await poolFor(1);
    const recording = recordingPool(pool);
    const holder = new Client({ connectionString: url });
    await holder.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(takeSeedLock);
      const holderPid = await backendPidOf(holder);
      // Awaited while the lock is still held: a request that asked for it would end in lock_timeout, not in 200.
      const result = await respond(
        appOf(recording.pool, actor).update(offering.ref, { sales_capacity: 7 }),
      );
      expect(result.status).toBe(200);
      expect(await advisoryLocksHeldBy(admin, holderPid)).toBe(1);
      expect(recording.statements().filter((text) => /advisory/i.test(text))).toEqual([]);
      expect((await storedOffering(admin, offering.id)).salesCapacity).toBe(7);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await holder.end().catch(() => undefined);
      await pool.end();
    }
  });
});
