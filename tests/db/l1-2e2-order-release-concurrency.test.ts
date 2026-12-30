// PR-L1-2e-2 C1 (G10 concurrency, real PostgreSQL 17): parallel releaseOrderResources() lowers every counter exactly once,
// takes its locks in the SPEC-100 §47 order (Order, Entry Allocations, Goods Allocations, Offerings, Inventories; the
// replay record before any of them) and never deadlocks, whether it races another release, a purchase start or a payment
// confirmation (TST-CON-001..003, DB-TXN-001, DB-IDM-002, DI-030-004, DI-030-006, REL-GDS-002, PAY-FLR-004).
// Plan: ref/planning/20261201-l1-2e-order-read-cancel.md "B-3" and "Test plan 2e-2" (the case numbers of TC-CON-001 start at
// 014 because PR-L1-2c-2 uses 009..013).
//
// The race window is made by a barrier, not by a sleep: a setup session holds a row lock, the calls start together, and
// the test waits until PostgreSQL itself reports that the expected number of backends are blocked on a lock
// (pg_stat_activity wait_event_type = 'Lock') before it releases the holder. The verdict is counts and the final
// database state only, never which request wins. Each case has its own Event, Offerings, Goods and Profiles, and its own
// Pool (sized for the case, warmed first so no TLS handshake falls into the window); the runtime options are those of
// createDatabase (lock_timeout 1000 ms, connectionTimeoutMillis 2000 ms), not loosened. A call that ends `unavailable` or
// throws is a failure of the case. The confirmation is a test stand-in (tests/harness/db/confirmation-stand-in.ts): the
// real one is PR-L1-4 (plan O-8). Goods Orders that a case only cancels are written by the administrator; the crossing of a
// release with a purchase that includes Goods (plan O-4, TC-CON-001-020) calls the real purchase of PR-L1-2c-2. This file runs alone
// against its own database. Needs TEST_DATABASE_URL and TEST_DATABASE_CA and fails (it does not skip) without them.
// Revised for the v5 plan (B-1, B-2, B-3 (8), B-8): the record of API-ORD-002 is claimed in the release for a PREPARED
// cancellation (CLAIM_IN_RELEASE) and committed before the Provider operation for an AWAITING_PAYMENT one
// (RECORDED_BEFORE_PROVIDER), which the release never touches; a matching record is judged again on the current state
// (no `replay` status); a short counter is a Consistency Review Case (TC-CON-001-021). The input and result types of the
// function are not imported, so this file type-checks before the implementation (C1).
import { readFile } from "node:fs/promises";
import type { LogEvent } from "@off-r39x/observability";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createEntryPurchaseRepository,
  createOrderReleaseRepository,
  type ReleaseOrderResourcesInput,
  type ReleaseOrderResourcesResult,
} from "../../packages/db/src/index.ts";
import { observeDatabase } from "../../packages/db/src/observability.ts";
import {
  type ConfirmationStandInResult,
  confirmOrderStandIn,
} from "../harness/db/confirmation-stand-in.ts";
import { expectedCounterUpdatedAt } from "../harness/db/counter-updated-at.ts";
import { entryItem, purchaseInput } from "../harness/db/entry-purchase-fixtures.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { cartInput, goodsItem } from "../harness/db/goods-purchase-fixtures.ts";
import {
  counterMismatches,
  customerCancel,
  customerCancelAwaiting,
  deadlockCount,
  observeWorld,
  type ReleaseInputLike,
  type ReleaseWorld,
  type Row,
  recordBeforeProvider,
  runtimePool,
  type Settled,
  scopeOf,
  seedEvent,
  seedGoods,
  seedOffering,
  seedOrder,
  seedProfiles,
  setOfferingHeld,
  settle,
  systemExpiry,
  untilBlockedAny,
  warmPool,
} from "../harness/db/order-release-fixtures.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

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

const first = <T>(list: readonly T[], index: number): T => {
  const value = list[index];
  if (value === undefined) throw new Error("fixture missing");
  return value;
};
const rowOf = (rows: readonly Row[], key: string, value: string): Row => {
  const found = rows.find((row) => row[key] === value);
  if (found === undefined) throw new Error(`row ${key}=${value} missing`);
  return found;
};
async function world(profiles: number) {
  return { eventId: await seedEvent(admin), profiles: await seedProfiles(admin, profiles) };
}

const lockOrders = "SELECT id FROM app.orders WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE";
const lockOffering = "SELECT id FROM app.entry_ticket_offerings WHERE id = $1::bigint FOR UPDATE";
const lockInventory =
  "SELECT goods_id FROM app.goods_inventory WHERE goods_id = $1::bigint FOR UPDATE";
const lockProfile = "SELECT id FROM app.business_profiles WHERE id = $1::bigint FOR UPDATE";

const repoOf = (pool: Pool) => createOrderReleaseRepository(pool);
/** The result seen through what the v5 plan adds to it (not in the type before the implementation). */
type ReviewRequired = {
  status: "consistency_review_required";
  order: Record<string, unknown>;
  reviews: {
    reasonCode: string;
    status: string;
    epoch: number;
    caseRef: string;
    resolved: boolean;
  }[];
};
type AnyResult = ReleaseOrderResourcesResult | ReviewRequired;
const releaseCall =
  (input: ReleaseInputLike) =>
  (pool: Pool): Promise<AnyResult> =>
    repoOf(pool).releaseOrderResources(
      input as unknown as ReleaseOrderResourcesInput,
    ) as Promise<AnyResult>;

type Race<T> = {
  outcomes: Settled<T>[];
  deadlockRetries: number;
  retries: number;
  deadlocksBefore: number;
  deadlocksAfter: number;
  auditBefore: number;
  auditAfter: number;
  notificationsBefore: number;
  notificationsAfter: number;
};

const count = async (table: string): Promise<number> =>
  Number((await admin.query(`SELECT count(*) AS n FROM app.${table}`)).rows[0].n);

/**
 * Starts every call together while `holderSql` is locked by a setup session, waits until `blockedExpected` backends
 * (of any role) are blocked on a lock, runs `beforeRelease`, then commits the holder.
 */
async function race<T>(
  calls: ((pool: Pool) => Promise<T>)[],
  options: {
    poolMax: number;
    holderSql: string;
    holderValues?: unknown[];
    blockedExpected: number;
    beforeRelease?: (context: { pids: number[]; holderPid: number }) => Promise<void>;
  },
): Promise<Race<T>> {
  const pool = runtimePool(url as string, ca, options.poolMax);
  const events: LogEvent[] = [];
  observeDatabase(pool, { log: (event) => events.push(event) });
  const holder = new Client({ connectionString: url });
  let started: Promise<Settled<T>>[] = [];
  await holder.connect();
  try {
    await warmPool(pool, options.poolMax);
    const holderPid = (await holder.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
    const auditBefore = await count("audit_events");
    const notificationsBefore = await count("notification_requests");
    const deadlocksBefore = await deadlockCount(admin);
    await holder.query("BEGIN");
    await holder.query(options.holderSql, options.holderValues);
    started = calls.map((call) => settle(call(pool)));
    const pids = await untilBlockedAny(admin, options.blockedExpected);
    await options.beforeRelease?.({ pids, holderPid });
    await holder.query("COMMIT");
    const outcomes = await Promise.all(started);
    const retried = events.filter((event) => event.event_name === "db.transaction.retry_scheduled");
    return {
      outcomes,
      auditBefore,
      auditAfter: await count("audit_events"),
      notificationsBefore,
      notificationsAfter: await count("notification_requests"),
      deadlocksBefore,
      deadlocksAfter: await deadlockCount(admin),
      retries: retried.length,
      deadlockRetries: retried.filter(
        (event) => (event as { sqlstate?: string }).sqlstate === "40P01",
      ).length,
    };
  } finally {
    await holder.query("ROLLBACK").catch(() => undefined);
    await Promise.all(started);
    await holder.end().catch(() => undefined);
    await pool.end();
  }
}

/** A pool for one call made after a race, closed by the test run's end of file (the runtime options of createDatabase). */
const latePools: Pool[] = [];
async function lateCallPool(): Promise<Pool> {
  const pool = runtimePool(url as string, ca, 1);
  latePools.push(pool);
  return pool;
}
afterAll(async () => {
  await Promise.all(latePools.map((pool) => pool.end().catch(() => undefined)));
});

const errorsOf = <T>(outcomes: Settled<T>[]) => outcomes.filter((o) => o.settled === "error");
const valuesOf = <T>(outcomes: Settled<T>[]): T[] =>
  outcomes.flatMap((outcome) => (outcome.settled === "value" ? [outcome.value] : []));
const statusOf = (outcomes: Settled<AnyResult>[]) =>
  valuesOf(outcomes).map((value) => value.status);

/** TST-CON-003: no error, no 40P01 (log, server statistics), no audit event, no notification request. */
function expectCleanRace<T>(result: Race<T>): void {
  expect(errorsOf(result.outcomes), "no call threw (no 40P01, no 23514)").toEqual([]);
  expect(result.deadlockRetries, "no 40P01 in the retry log").toBe(0);
  expect(result.deadlocksAfter - result.deadlocksBefore, "the server counted no deadlock").toBe(0);
  expect(result.auditAfter, "a release writes no audit event").toBe(result.auditBefore);
  expect(result.notificationsAfter, "a release enqueues no notification").toBe(
    result.notificationsBefore,
  );
}

// ---- TC-DB-TXN-005-006 --------------------------------------------------------------------------------

async function expectFree(sql: string, values: unknown[]): Promise<void> {
  await admin.query("BEGIN");
  try {
    await admin.query(sql, values);
  } finally {
    await admin.query("ROLLBACK");
  }
}

describe("TC-DB-TXN-005-006 the locks are taken in the SPEC-100 §47 order: the replay record, the Order, every Allocation, then the Offerings and the Inventories in numeric ID order (SPEC-100 §47, §48, DB-IDM-002, DB-TXN-005)", () => {
  it("TC-DB-TXN-005-006 a release waiting for the lowest Offering already holds the Order and every Allocation and the replay record's Profile share, holds no later Offering, no Inventory and no Goods Order Item, and is blocked only by the holder; it then completes", async () => {
    const { eventId, profiles } = await world(1);
    const p = first(profiles, 0);
    const o1 = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const o2 = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const g1 = await seedGoods(admin, eventId, { capacity: 20 });
    expect(BigInt(o1.id) < BigInt(o2.id)).toBe(true);
    const order = await seedOrder(admin, {
      profile: p,
      entry: [
        { offering: o2, quantity: 1 },
        { offering: o1, quantity: 1 },
      ],
      goods: [{ goods: g1, quantity: 1 }],
    });
    const scope = scopeOf([order]);
    const result = await race([releaseCall(customerCancel(order))], {
      poolMax: 2,
      holderSql: lockOffering,
      holderValues: [o1.id],
      blockedExpected: 1,
      beforeRelease: async ({ pids, holderPid }) => {
        // (a) The Order and every Allocation are held by the waiting release (it needs them before an Offering).
        await expect(
          admin.query("SELECT id FROM app.orders WHERE id = $1::bigint FOR UPDATE NOWAIT", [
            order.id,
          ]),
        ).rejects.toMatchObject({ code: "55P03" });
        await expect(
          admin.query(
            "SELECT id FROM app.entry_sales_allocations WHERE order_id = $1::bigint FOR UPDATE NOWAIT",
            [order.id],
          ),
        ).rejects.toMatchObject({ code: "55P03" });
        await expect(
          admin.query(
            "SELECT id FROM app.goods_sales_allocations WHERE id = ANY($1::bigint[]) FOR UPDATE NOWAIT",
            [order.goods.map((line) => line.allocationId)],
          ),
        ).rejects.toMatchObject({ code: "55P03" });
        // (b) Nothing later in the order is held yet: the higher Offering, the Inventory, the Goods Order Item.
        await expectFree(
          "SELECT id FROM app.entry_ticket_offerings WHERE id = $1::bigint FOR UPDATE NOWAIT",
          [o2.id],
        );
        await expectFree(
          "SELECT goods_id FROM app.goods_inventory WHERE goods_id = $1::bigint FOR UPDATE NOWAIT",
          [g1.id],
        );
        await expectFree(
          "SELECT order_item_id FROM app.goods_order_items WHERE order_id = $1::bigint FOR UPDATE NOWAIT",
          [order.id],
        );
        // (c) The replay record's INSERT holds only a KEY SHARE of the Profile: FOR UPDATE conflicts, FOR SHARE does not.
        await expect(
          admin.query(
            "SELECT 1 FROM app.business_profiles WHERE id = $1::bigint FOR UPDATE NOWAIT",
            [p.id],
          ),
        ).rejects.toMatchObject({ code: "55P03" });
        await expectFree(
          "SELECT 1 FROM app.business_profiles WHERE id = $1::bigint FOR SHARE NOWAIT",
          [p.id],
        );
        // (d) It waits for the holder and for nobody else.
        const [waiting] = pids;
        const blockers = (await admin.query("SELECT pg_blocking_pids($1) AS pids", [waiting]))
          .rows[0].pids as number[];
        expect(blockers).toEqual([holderPid]);
      },
    });
    expect(statusOf(result.outcomes)).toEqual(["released"]);
    expectCleanRace(result);
    const after = await observeWorld(admin, scope);
    expect(rowOf(after.orders, "id", order.id).state).toBe("CANCELED");
    expect(await counterMismatches(admin, scope)).toEqual([]);
  }, 30000);

  it("TC-DB-TXN-005-006 RECORDED_BEFORE_PROVIDER (the record of step 2 committed first): a release waiting for the Offering holds the Order and the Allocations but neither the Profile nor the record row, so FOR UPDATE NOWAIT on both succeeds (plan B-3 (8): the release does not touch the record)", async () => {
    const { eventId, profiles } = await world(1);
    const p = first(profiles, 0);
    const o1 = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const order = await seedOrder(admin, {
      profile: p,
      state: "AWAITING_PAYMENT",
      entry: [{ offering: o1, quantity: 1 }],
      attempts: ["SUCCEEDED"],
    });
    const recordPool = runtimePool(url as string, ca, 1);
    try {
      await recordBeforeProvider(recordPool, order);
    } finally {
      await recordPool.end();
    }
    const scope = scopeOf([order]);
    const recorded = await observeWorld(admin, scope);
    expect(recorded.recordRows).toHaveLength(1);
    const result = await race(
      [releaseCall(customerCancelAwaiting(order, first(order.attemptRefs, 0)))],
      {
        poolMax: 2,
        holderSql: lockOffering,
        holderValues: [o1.id],
        blockedExpected: 1,
        beforeRelease: async ({ pids, holderPid }) => {
          await expect(
            admin.query("SELECT id FROM app.orders WHERE id = $1::bigint FOR UPDATE NOWAIT", [
              order.id,
            ]),
          ).rejects.toMatchObject({ code: "55P03" });
          // The release holds no lock on the Profile or on the record: both locks are free for the administrator.
          await expectFree(
            "SELECT 1 FROM app.business_profiles WHERE id = $1::bigint FOR UPDATE NOWAIT",
            [p.id],
          );
          await expectFree(
            "SELECT id FROM app.idempotency_records WHERE principal_profile_id = $1::bigint FOR UPDATE NOWAIT",
            [p.id],
          );
          const [waiting] = pids;
          const blockers = (await admin.query("SELECT pg_blocking_pids($1) AS pids", [waiting]))
            .rows[0].pids as number[];
          expect(blockers).toEqual([holderPid]);
        },
      },
    );
    expect(statusOf(result.outcomes)).toEqual(["released"]);
    expectCleanRace(result);
    const after = await observeWorld(admin, scope);
    expect(rowOf(after.orders, "id", order.id).state).toBe("CANCELED");
    expect(after.recordRows, "the release did not insert or update the record").toEqual(
      recorded.recordRows,
    );
    expect(await counterMismatches(admin, scope)).toEqual([]);
  }, 30000);

  it("TC-DB-TXN-005-006 the order is numeric, not textual: with Offering ids 9999999 and 10000000 a release waiting for 10000000 already holds 9999999", async () => {
    const { eventId, profiles } = await world(1);
    const p = first(profiles, 0);
    const low = await seedOffering(admin, eventId, {
      id: "9999999",
      capacity: 10,
      purchaseLimit: 5,
    });
    const high = await seedOffering(admin, eventId, {
      id: "10000000",
      capacity: 10,
      purchaseLimit: 5,
    });
    expect(BigInt(low.id) < BigInt(high.id)).toBe(true);
    // The lines are in the textually sorted order, so a text sort would take 10000000 first.
    const order = await seedOrder(admin, {
      profile: p,
      entry: [
        { offering: high, quantity: 1 },
        { offering: low, quantity: 1 },
      ],
    });
    const result = await race([releaseCall(customerCancel(order))], {
      poolMax: 2,
      holderSql: lockOffering,
      holderValues: [high.id],
      blockedExpected: 1,
      // FOR SHARE conflicts with the release's FOR UPDATE: it passes only if the lower id is already held.
      beforeRelease: async () => {
        await expect(
          admin.query(
            "SELECT id FROM app.entry_ticket_offerings WHERE id = $1::bigint FOR SHARE NOWAIT",
            [low.id],
          ),
        ).rejects.toMatchObject({ code: "55P03" });
      },
    });
    expect(statusOf(result.outcomes)).toEqual(["released"]);
    expectCleanRace(result);
    expect(await counterMismatches(admin, scopeOf([order]))).toEqual([]);
  }, 30000);

  it("TC-DB-TXN-005-006 the Inventories are locked by numeric goods id too: ids 99999990 and 100000000", async () => {
    const { eventId, profiles } = await world(1);
    const p = first(profiles, 0);
    const low = await seedGoods(admin, eventId, { id: "99999990", capacity: 10 });
    const high = await seedGoods(admin, eventId, { id: "100000000", capacity: 10 });
    expect(BigInt(low.id) < BigInt(high.id)).toBe(true);
    const order = await seedOrder(admin, {
      profile: p,
      goods: [
        { goods: high, quantity: 1 },
        { goods: low, quantity: 2 },
      ],
    });
    const result = await race([releaseCall(customerCancel(order))], {
      poolMax: 2,
      holderSql: lockInventory,
      holderValues: [high.id],
      blockedExpected: 1,
      beforeRelease: async () => {
        await expect(
          admin.query(
            "SELECT goods_id FROM app.goods_inventory WHERE goods_id = $1::bigint FOR SHARE NOWAIT",
            [low.id],
          ),
        ).rejects.toMatchObject({ code: "55P03" });
      },
    });
    expect(statusOf(result.outcomes)).toEqual(["released"]);
    expectCleanRace(result);
    expect(await counterMismatches(admin, scopeOf([order]))).toEqual([]);
  }, 30000);

  it("TC-DB-TXN-005-006 the Entry Allocations are locked by numeric id too: ids 9999999 and 10000000, a release waiting for 10000000 already holds 9999999", async () => {
    const { eventId, profiles } = await world(1);
    const p = first(profiles, 0);
    const o1 = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const o2 = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    // Move the identity so the two Allocations of the Order straddle a digit boundary (9999999, 10000000).
    await admin.query(
      "SELECT setval(pg_get_serial_sequence('app.entry_sales_allocations', 'id'), 9999998)",
    );
    const order = await seedOrder(admin, {
      profile: p,
      entry: [
        { offering: o1, quantity: 1 },
        { offering: o2, quantity: 1 },
      ],
    });
    const [low, high] = order.entry.map((line) => line.allocationId);
    expect([low, high]).toEqual(["9999999", "10000000"]);
    const result = await race([releaseCall(customerCancel(order))], {
      poolMax: 2,
      holderSql: "SELECT id FROM app.entry_sales_allocations WHERE id = $1::bigint FOR UPDATE",
      holderValues: [high],
      blockedExpected: 1,
      // FOR SHARE conflicts with the release's FOR UPDATE: it fails only if the lower id is already held.
      beforeRelease: async () => {
        await expect(
          admin.query(
            "SELECT id FROM app.entry_sales_allocations WHERE id = $1::bigint FOR SHARE NOWAIT",
            [low],
          ),
        ).rejects.toMatchObject({ code: "55P03" });
      },
    });
    expect(statusOf(result.outcomes)).toEqual(["released"]);
    expectCleanRace(result);
    expect(await counterMismatches(admin, scopeOf([order]))).toEqual([]);
  }, 30000);
});

// ---- TC-CON-001-014 -----------------------------------------------------------------------------------

describe("TC-CON-001-014 binary race: two cancellations of one Order under different keys (TST-CON-001, SPEC-170 §61, REL-GDS-002, DB-ENT-001, API-IDM-004)", () => {
  it("TC-CON-001-014 exactly one is released and the other is already_released; every counter fell once, released_at was written once, both left a record, no 40P01", async () => {
    const { eventId, profiles } = await world(2);
    const p = first(profiles, 0);
    const o1 = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const o2 = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const g1 = await seedGoods(admin, eventId, { capacity: 20 });
    const order = await seedOrder(admin, {
      profile: p,
      entry: [
        { offering: o1, quantity: 2 },
        { offering: o2, quantity: 3 },
      ],
      goods: [{ goods: g1, quantity: 1 }],
    });
    const neighbour = await seedOrder(admin, {
      profile: first(profiles, 1),
      entry: [{ offering: o1, quantity: 4 }],
    });
    const scope = scopeOf([order, neighbour]);
    const before = await observeWorld(admin, scope);
    const result = await race(
      [
        releaseCall(customerCancel(order, { key: "synthetic-key-A" })),
        releaseCall(customerCancel(order, { key: "synthetic-key-B" })),
      ],
      { poolMax: 3, holderSql: lockOrders, holderValues: [[order.id]], blockedExpected: 2 },
    );
    expectCleanRace(result);
    expect(statusOf(result.outcomes).sort()).toEqual(["already_released", "released"]);
    const after = await observeWorld(admin, scope);
    const row = rowOf(after.orders, "id", order.id);
    expect(row.state).toBe("CANCELED");
    for (const allocation of [
      ...after.entryAllocations.filter((r) => r.order_id === order.id),
      ...after.goodsAllocations.filter((r) => r.order_id === order.id),
    ]) {
      expect(allocation).toMatchObject({ state: "RELEASED", released_at: row.terminal_at });
    }
    // updated_at is greatest(the transaction's time, trunc_ms(old) + 1 ms): DB-TIM-003, DB-TIM-004 (UCR-100-007).
    expect(rowOf(after.offerings, "id", o1.id)).toMatchObject({
      held: 4,
      updated_at: await expectedCounterUpdatedAt(
        admin,
        row.terminal_at as string,
        rowOf(before.offerings, "id", o1.id).updated_at as string,
      ),
    });
    expect(rowOf(after.offerings, "id", o2.id)).toMatchObject({
      held: 0,
      updated_at: await expectedCounterUpdatedAt(
        admin,
        row.terminal_at as string,
        rowOf(before.offerings, "id", o2.id).updated_at as string,
      ),
    });
    expect(rowOf(after.inventories, "goods_id", g1.id)).toMatchObject({
      held: 0,
      updated_at: await expectedCounterUpdatedAt(
        admin,
        row.terminal_at as string,
        rowOf(before.inventories, "goods_id", g1.id).updated_at as string,
      ),
    });
    expect(after.records, "the winner and the no-op success both left a record").toHaveLength(2);
    expect(await counterMismatches(admin, scope)).toEqual([]);
  }, 30000);
});

// ---- TC-CON-001-015 -----------------------------------------------------------------------------------

describe("TC-CON-001-015 hot contention: eight cancellations of one Order under one key (TST-CON-001, TST-IDM-007, API-IDM-005..007, API-IDM-009, DB-IDM-002, SPEC-110 §30)", () => {
  it("TC-CON-001-015 one is released, the other seven wait for its commit, find the record, judge the Order again and answer already_released; one record (all columns and xmin as the winner wrote them), the counters fell once, no 40P01", async () => {
    const { eventId, profiles } = await world(1);
    const p = first(profiles, 0);
    const o1 = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const o2 = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const order = await seedOrder(admin, {
      profile: p,
      entry: [
        { offering: o1, quantity: 2 },
        { offering: o2, quantity: 1 },
      ],
    });
    const scope = scopeOf([order]);
    const input = customerCancel(order, {
      key: "synthetic-same-key",
      request: "synthetic-same-request",
    });
    // Every claim waits for the Profile (the foreign key's KEY SHARE conflicts with the holder's FOR UPDATE).
    const result = await race(
      Array.from({ length: 8 }, () => releaseCall(input)),
      { poolMax: 9, holderSql: lockProfile, holderValues: [p.id], blockedExpected: 8 },
    );
    expectCleanRace(result);
    const values = valuesOf(result.outcomes);
    expect(values).toHaveLength(8);
    expect(values.filter((v) => v.status === "released")).toHaveLength(1);
    const noops = values.filter((v) => v.status === "already_released");
    expect(
      noops,
      "the others wait for the first commit, see the record and the CANCELED Order (not `replay`)",
    ).toHaveLength(7);
    for (const noop of noops)
      expect(noop).toMatchObject({ order: { orderRef: order.ref, state: "CANCELED" } });
    const after = await observeWorld(admin, scope);
    expect(after.records).toHaveLength(1);
    expect(after.recordRows).toHaveLength(1);
    expect(after.recordRows[0]).toMatchObject({
      result_ref_type: "ORDER",
      result_refs: [order.ref],
    });
    expect(rowOf(after.offerings, "id", o1.id)).toMatchObject({ held: 0 });
    expect(rowOf(after.offerings, "id", o2.id)).toMatchObject({ held: 0 });
    expect(await counterMismatches(admin, scope)).toEqual([]);
    // A later call with the same key changes no row of the record (nobody rewrites it after the winner).
    expect((await releaseCall(input)(await lateCallPool())).status).toBe("already_released");
    expect((await observeWorld(admin, scope)).recordRows).toEqual(after.recordRows);
  }, 30000);
});

// ---- TC-CON-001-016 -----------------------------------------------------------------------------------

describe("TC-CON-001-016 a cancellation crossing a purchase start does not deadlock: the replay record is taken before any business row lock (SPEC-100 §47, §48, DB-IDM-002, TST-CON-001, plan B-3 (3))", () => {
  it("TC-CON-001-016 (a) one Profile cancels Order X (O1, O2) while buying [O2, O1]: both complete, no 40P01, every counter equals its HELD Allocations", async () => {
    const { eventId, profiles } = await world(1);
    const p = first(profiles, 0);
    const o1 = await seedOffering(admin, eventId, { capacity: 100, purchaseLimit: 5 });
    const o2 = await seedOffering(admin, eventId, { capacity: 100, purchaseLimit: 5 });
    expect(BigInt(o1.id) < BigInt(o2.id)).toBe(true);
    const x = await seedOrder(admin, {
      profile: p,
      entry: [
        { offering: o1, quantity: 1 },
        { offering: o2, quantity: 1 },
      ],
    });
    const scope = scopeOf([x]);
    const result = await race<unknown>(
      [
        releaseCall(customerCancel(x)),
        (pool) =>
          createEntryPurchaseRepository(pool).acquireEntryAllocationAndCreateOrder(
            purchaseInput(p.ref, [entryItem(o2.ref, 1), entryItem(o1.ref, 1)]),
          ),
      ],
      // Both wait: whichever got the Profile first waits for O1, the other waits for the Profile.
      { poolMax: 3, holderSql: lockOffering, holderValues: [o1.id], blockedExpected: 2 },
    );
    expectCleanRace(result);
    const [released, bought] = valuesOf(result.outcomes) as [
      ReleaseOrderResourcesResult,
      { status: string },
    ];
    expect(released.status).toBe("released");
    expect(bought.status).toBe("created");
    const after = await observeWorld(admin, scope);
    expect(rowOf(after.orders, "id", x.id).state).toBe("CANCELED");
    expect(await counterMismatches(admin, scope)).toEqual([]);
    expect(rowOf(after.offerings, "id", o1.id)).toMatchObject({ held: 1, committed: 0 });
    expect(rowOf(after.offerings, "id", o2.id)).toMatchObject({ held: 1, committed: 0 });
  }, 30000);

  it("TC-CON-001-016 (b) eight Profiles: four cancel their Order of [O1, O2], four buy (half [O1, O2], half [O2, O1]): all complete, no 40P01, while they wait for O1 nobody holds O2", async () => {
    const { eventId, profiles } = await world(8);
    const o1 = await seedOffering(admin, eventId, { capacity: 100, purchaseLimit: 5 });
    const o2 = await seedOffering(admin, eventId, { capacity: 100, purchaseLimit: 5 });
    const sellers = profiles.slice(0, 4);
    const buyers = profiles.slice(4);
    const orders = [];
    for (const profile of sellers)
      orders.push(
        await seedOrder(admin, {
          profile,
          entry: [
            { offering: o1, quantity: 1 },
            { offering: o2, quantity: 1 },
          ],
        }),
      );
    const scope = {
      ...scopeOf(orders, { offerings: [o1, o2] }),
      profileIds: profiles.map((profile) => profile.id),
    };
    const result = await race<unknown>(
      [
        ...orders.map((order) => releaseCall(customerCancel(order))),
        ...buyers.map(
          (buyer, index) => (pool: Pool) =>
            createEntryPurchaseRepository(pool).acquireEntryAllocationAndCreateOrder(
              purchaseInput(
                buyer.ref,
                index % 2 === 0
                  ? [entryItem(o1.ref, 1), entryItem(o2.ref, 1)]
                  : [entryItem(o2.ref, 1), entryItem(o1.ref, 1)],
              ),
            ),
        ),
      ],
      {
        poolMax: 9,
        holderSql: lockOffering,
        holderValues: [o1.id],
        blockedExpected: 8,
        beforeRelease: async () => {
          await expectFree(
            "SELECT id FROM app.entry_ticket_offerings WHERE id = $1::bigint FOR UPDATE NOWAIT",
            [o2.id],
          );
        },
      },
    );
    expectCleanRace(result);
    const values = valuesOf(result.outcomes) as { status: string }[];
    expect(values.slice(0, 4).map((value) => value.status)).toEqual(Array(4).fill("released"));
    expect(values.slice(4).map((value) => value.status)).toEqual(Array(4).fill("created"));
    const after = await observeWorld(admin, scope);
    for (const order of orders) expect(rowOf(after.orders, "id", order.id).state).toBe("CANCELED");
    expect(await counterMismatches(admin, scope)).toEqual([]);
    expect(rowOf(after.offerings, "id", o1.id)).toMatchObject({ held: 4, committed: 0 });
    expect(rowOf(after.offerings, "id", o2.id)).toMatchObject({ held: 4, committed: 0 });
  }, 30000);
});

// ---- TC-CON-001-020 -----------------------------------------------------------------------------------

const lockGoodsFree = (id: string): Promise<void> =>
  expectFree(
    "SELECT goods_id FROM app.goods_inventory WHERE goods_id = $1::bigint FOR UPDATE NOWAIT",
    [id],
  );
const lockOfferingFree = (id: string): Promise<void> =>
  expectFree("SELECT id FROM app.entry_ticket_offerings WHERE id = $1::bigint FOR UPDATE NOWAIT", [
    id,
  ]);

const cartCall =
  (input: ReturnType<typeof cartInput>) =>
  (pool: Pool): Promise<{ status: string }> =>
    createEntryPurchaseRepository(pool).acquirePurchaseAllocationsAndCreateOrder(input);

describe("TC-CON-001-020 a cancellation crossing a purchase of a Cart with Goods does not deadlock: Profile, replay record, Order, Allocations, Offerings, Inventories, each in one order (SPEC-100 §47, §48, DB-IDM-002, DB-TXN-005, DI-030-004, DI-030-006, TST-CON-001, plan O-4)", () => {
  it("TC-CON-001-020 (a) one Profile cancels Order X (O1, O2, G1, G2) while buying the Cart [G2, G1, O2, O1]: both complete, no 40P01, every counter equals its HELD Allocations", async () => {
    const { eventId, profiles } = await world(1);
    const p = first(profiles, 0);
    const o1 = await seedOffering(admin, eventId, { capacity: 100, purchaseLimit: 5 });
    const o2 = await seedOffering(admin, eventId, { capacity: 100, purchaseLimit: 5 });
    const g1 = await seedGoods(admin, eventId, { capacity: 100 });
    const g2 = await seedGoods(admin, eventId, { capacity: 100 });
    expect(BigInt(o1.id) < BigInt(o2.id) && BigInt(g1.id) < BigInt(g2.id)).toBe(true);
    const x = await seedOrder(admin, {
      profile: p,
      entry: [
        { offering: o2, quantity: 1 },
        { offering: o1, quantity: 1 },
      ],
      goods: [
        { goods: g2, quantity: 1 },
        { goods: g1, quantity: 2 },
      ],
    });
    const scope = scopeOf([x]);
    const result = await race<{ status: string }>(
      [
        releaseCall(customerCancel(x)),
        cartCall(
          cartInput(p.ref, [
            goodsItem(g2.ref, 1),
            goodsItem(g1.ref, 1),
            entryItem(o2.ref, 1),
            entryItem(o1.ref, 1),
          ]),
        ),
      ],
      {
        poolMax: 3,
        holderSql: lockOffering,
        holderValues: [o1.id],
        blockedExpected: 2,
        // Whichever got the Profile first waits for O1 and holds nothing later: the other waits for the Profile.
        beforeRelease: async () => {
          await lockOfferingFree(o2.id);
          await lockGoodsFree(g1.id);
          await lockGoodsFree(g2.id);
        },
      },
    );
    expectCleanRace(result);
    expect(valuesOf(result.outcomes).map((value) => value.status)).toEqual(["released", "created"]);
    const after = await observeWorld(admin, scope);
    expect(rowOf(after.orders, "id", x.id).state).toBe("CANCELED");
    expect(await counterMismatches(admin, scope)).toEqual([]);
    expect(rowOf(after.offerings, "id", o1.id)).toMatchObject({ held: 1, committed: 0 });
    expect(rowOf(after.offerings, "id", o2.id)).toMatchObject({ held: 1, committed: 0 });
    expect(rowOf(after.inventories, "goods_id", g1.id)).toMatchObject({ held: 1, committed: 0 });
    expect(rowOf(after.inventories, "goods_id", g2.id)).toMatchObject({ held: 1, committed: 0 });
  }, 30000);

  it("TC-CON-001-020 (b) eight Profiles: four cancel their Order of [O1, O2, G1, G2], four buy a Cart (half in each input order): all complete, no 40P01, while they wait for O1 nobody holds O2 or an Inventory", async () => {
    const { eventId, profiles } = await world(8);
    const o1 = await seedOffering(admin, eventId, { capacity: 100, purchaseLimit: 5 });
    const o2 = await seedOffering(admin, eventId, { capacity: 100, purchaseLimit: 5 });
    const g1 = await seedGoods(admin, eventId, { capacity: 100 });
    const g2 = await seedGoods(admin, eventId, { capacity: 100 });
    const sellers = profiles.slice(0, 4);
    const buyers = profiles.slice(4);
    const orders = [];
    for (const profile of sellers)
      orders.push(
        await seedOrder(admin, {
          profile,
          entry: [
            { offering: o1, quantity: 1 },
            { offering: o2, quantity: 1 },
          ],
          goods: [
            { goods: g1, quantity: 1 },
            { goods: g2, quantity: 2 },
          ],
        }),
      );
    const scope = {
      ...scopeOf(orders, { offerings: [o1, o2], goods: [g1, g2] }),
      profileIds: profiles.map((profile) => profile.id),
    };
    const forward = [
      entryItem(o1.ref, 1),
      entryItem(o2.ref, 1),
      goodsItem(g1.ref, 2),
      goodsItem(g2.ref, 3),
    ];
    const reverse = [...forward].reverse();
    const result = await race<{ status: string }>(
      [
        ...orders.map((order) => releaseCall(customerCancel(order))),
        ...buyers.map((buyer, index) =>
          cartCall(cartInput(buyer.ref, index % 2 === 0 ? forward : reverse)),
        ),
      ],
      {
        poolMax: 9,
        holderSql: lockOffering,
        holderValues: [o1.id],
        blockedExpected: 8,
        beforeRelease: async () => {
          await lockOfferingFree(o2.id);
          await lockGoodsFree(g1.id);
          await lockGoodsFree(g2.id);
        },
      },
    );
    expectCleanRace(result);
    const values = valuesOf(result.outcomes);
    expect(values.slice(0, 4).map((value) => value.status)).toEqual(Array(4).fill("released"));
    expect(values.slice(4).map((value) => value.status)).toEqual(Array(4).fill("created"));
    const after = await observeWorld(admin, scope);
    for (const order of orders) expect(rowOf(after.orders, "id", order.id).state).toBe("CANCELED");
    expect(await counterMismatches(admin, scope)).toEqual([]);
    expect(rowOf(after.offerings, "id", o1.id)).toMatchObject({ held: 4, committed: 0 });
    expect(rowOf(after.offerings, "id", o2.id)).toMatchObject({ held: 4, committed: 0 });
    expect(rowOf(after.inventories, "goods_id", g1.id)).toMatchObject({ held: 8, committed: 0 });
    expect(rowOf(after.inventories, "goods_id", g2.id)).toMatchObject({ held: 12, committed: 0 });
  }, 30000);
});

// ---- TC-CON-001-017 -----------------------------------------------------------------------------------

/** AWAITING_PAYMENT Orders (Entry O1, O2 and Goods G1) of `count` Profiles. */
async function awaitingOrders(count: number) {
  const { eventId, profiles } = await world(count);
  const o1 = await seedOffering(admin, eventId, { capacity: 100, purchaseLimit: 9 });
  const o2 = await seedOffering(admin, eventId, { capacity: 100, purchaseLimit: 9 });
  const g1 = await seedGoods(admin, eventId, { capacity: 100 });
  const orders = [];
  for (const [index, profile] of profiles.entries())
    orders.push(
      await seedOrder(admin, {
        profile,
        state: "AWAITING_PAYMENT",
        entry: [
          { offering: o1, quantity: 1 + (index % 3) },
          { offering: o2, quantity: 1 },
        ],
        goods: [{ goods: g1, quantity: 1 + (index % 2) }],
        attempts: ["SUCCEEDED"],
      }),
    );
  return { orders, offerings: [o1, o2], goods: [g1] };
}

async function cancelAgainstConfirmation(count: number): Promise<void> {
  const { orders, offerings, goods } = await awaitingOrders(count);
  const scope = scopeOf(orders, { offerings, goods });
  const clients = await Promise.all(
    orders.map(async () => {
      const client = new Client({ connectionString: url });
      await client.connect();
      return client;
    }),
  );
  try {
    // SPEC-110 §30 step 2: each Order's record was committed before the Provider operation (RECORDED_BEFORE_PROVIDER).
    const recordPool = runtimePool(url as string, ca, 2);
    try {
      for (const order of orders) await recordBeforeProvider(recordPool, order);
    } finally {
      await recordPool.end();
    }
    const recorded = await observeWorld(admin, scope);
    expect(recorded.recordRows).toHaveLength(count);
    const cancels = orders.map((order) =>
      releaseCall(customerCancelAwaiting(order, first(order.attemptRefs, 0))),
    );
    const confirms = orders.map(
      (order, index) => (): Promise<ConfirmationStandInResult> =>
        confirmOrderStandIn(first(clients, index), order.ref),
    );
    const result = await race<unknown>(
      [...cancels, ...confirms.map((confirm) => (_pool: Pool) => confirm())],
      {
        poolMax: count + 1,
        holderSql: lockOrders,
        holderValues: [orders.map((order) => order.id)],
        blockedExpected: 2 * count,
      },
    );
    expectCleanRace(result);
    const values = valuesOf(result.outcomes);
    expect(values).toHaveLength(2 * count);
    const after = await observeWorld(admin, scope);
    let canceled = 0;
    let confirmed = 0;
    for (const [index, order] of orders.entries()) {
      const release = values[index] as ReleaseOrderResourcesResult;
      const confirmation = values[count + index] as ConfirmationStandInResult;
      const row = rowOf(after.orders, "id", order.id);
      const allocations = [
        ...after.entryAllocations.filter((r) => r.order_id === order.id),
        ...after.goodsAllocations.filter((r) => r.order_id === order.id),
      ];
      expect(allocations.length).toBeGreaterThan(0);
      if (release.status === "released") {
        // The cancellation won: the confirmation saw CANCELED and did nothing.
        expect(confirmation).toEqual({ status: "skipped", orderState: "CANCELED" });
        expect(row.state).toBe("CANCELED");
        expect(allocations.every((a) => a.state === "RELEASED")).toBe(true);
        canceled += 1;
      } else {
        // The confirmation won: the cancellation saw CONFIRMED and wrote nothing.
        expect(release).toMatchObject({ status: "state_conflict", order: { state: "CONFIRMED" } });
        expect(confirmation).toEqual({ status: "confirmed" });
        expect(row.state).toBe("CONFIRMED");
        expect(allocations.every((a) => a.state === "COMMITTED")).toBe(true);
        confirmed += 1;
      }
    }
    expect(canceled + confirmed, "exactly one winner per Order").toBe(count);
    expect(await counterMismatches(admin, scope)).toEqual([]);
    expect(
      after.recordRows,
      "the records of step 2 stay as they were, whoever won: the release neither writes nor rewrites them",
    ).toEqual(recorded.recordRows);
  } finally {
    await Promise.all(clients.map((client) => client.end().catch(() => undefined)));
  }
}

describe("TC-CON-001-017 a cancellation racing a payment confirmation: exactly one wins, the Allocations are all RELEASED or all COMMITTED, held + committed equals the Allocations (TST-CON-001, TST-CON-003, PAY-FLR-004, PAY-CFM-013, DI-030-004, DI-030-006, REL-PAY-004)", () => {
  it("TC-CON-001-017 binary: one AWAITING_PAYMENT Order (Entry and Goods), one cancellation against the confirmation stand-in", async () => {
    await cancelAgainstConfirmation(1);
  }, 30000);

  it("TC-CON-001-017 hot contention: eight such Orders sharing two Offerings and one Goods, each raced by a cancellation and a confirmation", async () => {
    await cancelAgainstConfirmation(8);
  }, 60000);
});

// ---- TC-CON-001-018 -----------------------------------------------------------------------------------

async function cancelAgainstExpiry(count: number): Promise<void> {
  const { eventId, profiles } = await world(count);
  const o1 = await seedOffering(admin, eventId, { capacity: 100, purchaseLimit: 9 });
  const g1 = await seedGoods(admin, eventId, { capacity: 100 });
  const orders = [];
  for (const profile of profiles)
    orders.push(
      await seedOrder(admin, {
        profile,
        entry: [{ offering: o1, quantity: 2 }],
        goods: [{ goods: g1, quantity: 1 }],
      }),
    );
  const scope = scopeOf(orders, { offerings: [o1], goods: [g1] });
  const result = await race(
    [
      ...orders.map((order) => releaseCall(customerCancel(order))),
      ...orders.map((order) => releaseCall(systemExpiry(order))),
    ],
    {
      poolMax: 2 * count + 1,
      holderSql: lockOrders,
      holderValues: [orders.map((order) => order.id)],
      blockedExpected: 2 * count,
    },
  );
  expectCleanRace(result);
  const values = valuesOf(result.outcomes);
  const after = await observeWorld(admin, scope);
  for (const [index, order] of orders.entries()) {
    const cancel = values[index] as ReleaseOrderResourcesResult;
    const expiry = values[count + index] as ReleaseOrderResourcesResult;
    const row = rowOf(after.orders, "id", order.id);
    const outcomes = [cancel.status, expiry.status].sort();
    expect(outcomes, "one released, the other state_conflict").toEqual([
      "released",
      "state_conflict",
    ]);
    expect(row.state, "the winner decides the terminal state").toBe(
      cancel.status === "released" ? "CANCELED" : "EXPIRED",
    );
  }
  expect(rowOf(after.offerings, "id", o1.id)).toMatchObject({ held: 0, committed: 0 });
  expect(rowOf(after.inventories, "goods_id", g1.id)).toMatchObject({ held: 0, committed: 0 });
  expect(await counterMismatches(admin, scope)).toEqual([]);
}

describe("TC-CON-001-018 a cancellation racing an expiry: one is released and the other is state_conflict, the counters fall once (TST-CON-001, PAY-FLR-004, BR-ORD-008, REL-GDS-002)", () => {
  it("TC-CON-001-018 binary: the owner's cancellation against the server job's expiry of one PREPARED Order", async () => {
    await cancelAgainstExpiry(1);
  }, 30000);

  it("TC-CON-001-018 hot contention: eight Orders sharing one Offering and one Goods, each raced by both", async () => {
    await cancelAgainstExpiry(8);
  }, 60000);
});

// ---- TC-CON-001-019 -----------------------------------------------------------------------------------

describe("TC-CON-001-019 hot contention: eight Orders that share Offerings and a Goods are cancelled together (TST-CON-001, TST-CON-003, DI-030-004, DI-030-006, DB-ENT-002, DB-GDS-003, SPEC-100 §47)", () => {
  it("TC-CON-001-019 all eight are released; the held counters fall by exactly their quantities (a ninth Order keeps its share); while they wait for O1 nobody holds O2 or the Inventory; no 40P01", async () => {
    const { eventId, profiles } = await world(9);
    const o1 = await seedOffering(admin, eventId, { capacity: 100, purchaseLimit: 9 });
    const o2 = await seedOffering(admin, eventId, { capacity: 100, purchaseLimit: 9 });
    const g1 = await seedGoods(admin, eventId, { capacity: 100 });
    const orders = [];
    for (const [index, profile] of profiles.entries())
      orders.push(
        await seedOrder(admin, {
          profile,
          entry: [
            { offering: o1, quantity: 1 + (index % 3) },
            { offering: o2, quantity: 1 },
          ],
          goods: [{ goods: g1, quantity: 1 + (index % 2) }],
        }),
      );
    const bystander = first(orders, 8);
    const sellers = orders.slice(0, 8);
    const scope = scopeOf(orders);
    const before = await observeWorld(admin, scope);
    const result = await race(
      sellers.map((order) => releaseCall(customerCancel(order))),
      {
        poolMax: 9,
        holderSql: lockOffering,
        holderValues: [o1.id],
        blockedExpected: 8,
        beforeRelease: async () => {
          await expectFree(
            "SELECT id FROM app.entry_ticket_offerings WHERE id = $1::bigint FOR UPDATE NOWAIT",
            [o2.id],
          );
          await expectFree(
            "SELECT goods_id FROM app.goods_inventory WHERE goods_id = $1::bigint FOR UPDATE NOWAIT",
            [g1.id],
          );
        },
      },
    );
    expectCleanRace(result);
    expect(statusOf(result.outcomes)).toEqual(Array(8).fill("released"));
    const after = await observeWorld(admin, scope);
    for (const order of sellers) expect(rowOf(after.orders, "id", order.id).state).toBe("CANCELED");
    expect(rowOf(after.orders, "id", bystander.id)).toEqual(
      rowOf(before.orders, "id", bystander.id),
    );
    const keep = (
      state: ReleaseWorld,
      kind: "offerings" | "inventories",
      key: string,
      id: string,
    ) => Number(rowOf(state[kind], key, id).held);
    // The ninth Order (index 8: quantities 3, 1 and goods 1) keeps its HELD share.
    expect(keep(after, "offerings", "id", o1.id)).toBe(1 + (8 % 3));
    expect(keep(after, "offerings", "id", o2.id)).toBe(1);
    expect(keep(after, "inventories", "goods_id", g1.id)).toBe(1 + (8 % 2));
    expect(await counterMismatches(admin, scope)).toEqual([]);
  }, 60000);
});

// ---- TC-CON-001-021 -----------------------------------------------------------------------------------

/** One Order whose Offering counter is short for its HELD quantity, and the Case table rows for it. */
async function shortCounterOrder() {
  const { eventId, profiles } = await world(1);
  const p = first(profiles, 0);
  const o1 = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
  const o2 = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
  const g1 = await seedGoods(admin, eventId, { capacity: 20 });
  const order = await seedOrder(admin, {
    profile: p,
    entry: [
      { offering: o1, quantity: 3 },
      { offering: o2, quantity: 1 },
    ],
    goods: [{ goods: g1, quantity: 1 }],
  });
  await setOfferingHeld(admin, o1.id, 1);
  return { order, scope: scopeOf([order]) };
}

async function shortCounterRace(count: number): Promise<void> {
  const { order, scope } = await shortCounterOrder();
  const before = await observeWorld(admin, scope);
  const result = await race(
    Array.from({ length: count }, (_, index) =>
      releaseCall(customerCancel(order, { key: `synthetic-short-key-${index}` })),
    ),
    {
      poolMax: count + 1,
      holderSql: lockOrders,
      holderValues: [[order.id]],
      blockedExpected: count,
    },
  );
  expectCleanRace(result);
  const values = valuesOf(result.outcomes);
  expect(values).toHaveLength(count);
  expect(statusOf(result.outcomes)).toEqual(Array(count).fill("consistency_review_required"));
  const reviews = (values as ReviewRequired[]).map((value) => value.reviews);
  for (const list of reviews) expect(list).toHaveLength(1);
  expect(
    new Set(reviews.map((list) => list[0]?.caseRef)).size,
    "every call names the same Case",
  ).toBe(1);
  expect(
    reviews.filter((list) => list[0]?.status === "opened"),
    "exactly one call opened it (UNIQUE(dedupe_key) converges the rest)",
  ).toHaveLength(1);
  const after = await observeWorld(admin, scope);
  expect(after.cases, "one Case row").toHaveLength(1);
  expect(after.records, "no record is written by any of them (REL-REC-018)").toEqual([]);
  expect(
    { ...after, cases: [] },
    "Order, Allocations, counters and Goods Order Items are unchanged",
  ).toEqual({ ...before, cases: [] });
}

describe("TC-CON-001-021 a short counter under concurrent cancellations: one Case for the incident, none of them releases, no deadlock (TST-CON-001, TST-CON-003, REL-REC-018, REL-REC-019, REL-DB-002, DB-XFN-002, plan B-3 (6)(7))", () => {
  it("TC-CON-001-021 binary (N=2, different keys): both consistency_review_required naming one Case, exactly one opened; one Case row, no record, nothing else changed, no 40P01", async () => {
    await shortCounterRace(2);
  }, 30000);

  it("TC-CON-001-021 hot contention (N=8, different keys): all eight consistency_review_required naming one Case, exactly one opened; one Case row, no record, nothing else changed, no 40P01", async () => {
    await shortCounterRace(8);
  }, 60000);
});
