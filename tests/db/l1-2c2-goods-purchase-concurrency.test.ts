// PR-L1-2c-2 C1 (G10 concurrency, real PostgreSQL 17): parallel acquirePurchaseAllocationsAndCreateOrder() never sells more
// than the Goods stock or the purchase limit, keeps an Entry and Goods Cart all-or-nothing, takes its locks in the SPEC-100
// §47 order (Profile, then every Offering in ID order, then every Goods Inventory in goods_id order) and never deadlocks
// (TST-CON-001..003, DI-030-006, DI-030-013, BR-GDS-003, BR-SAL-006, DB-GDS-003, DB-IDM-002, TST-IDM-007).
// Plan: ref/planning/20261201-l1-2c2-goods-allocation-repo.md §6.2 and §6.3.
//
// The race window is made by a barrier, not by a sleep: a setup session holds a row lock, the calls start together, and
// the test waits until PostgreSQL itself reports that the expected number of app_api_runtime backends are blocked
// (pg_stat_activity wait_event_type = 'Lock') before it releases the holder. The verdict is the counts and the final
// database state only, never which request wins. Each case has its own Event, Offerings, Goods and Profiles, and its own
// Pool (sized for the case, warmed first so no TLS handshake falls into the window); the runtime options are those of
// createDatabase (lock_timeout 1000 ms, connectionTimeoutMillis 2000 ms), not loosened. The retry setting is the
// production one, and a call that ends `unavailable` or throws is a failure of the case. This file runs alone against
// its own database. Needs TEST_DATABASE_URL and TEST_DATABASE_CA and fails (it does not skip) without them.
// Written before the implementation: until the method exists, every case fails because it is missing.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { LogEvent } from "@off-r39x/observability";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type AcquirePurchaseAllocationInput,
  createEntryPurchaseRepository,
  type PurchaseAllocationOrderCreate,
} from "../../packages/db/src/index.ts";
import { observeDatabase } from "../../packages/db/src/observability.ts";
import {
  entryItem,
  runtimePool,
  type Seeded,
  type Settled,
  seedEvent,
  seedOffering,
  seedProfiles,
  settle,
  untilBlocked,
  warmPool,
} from "../harness/db/entry-purchase-fixtures.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import {
  type CartScope,
  cartInput,
  cartSnapshot,
  goodsItem,
  heldGoodsAllocations,
  seedGoods,
} from "../harness/db/goods-purchase-fixtures.ts";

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

type Outcome = Settled<PurchaseAllocationOrderCreate>;
type Race = {
  inputs: AcquirePurchaseAllocationInput[];
  outcomes: Outcome[];
  deadlockRetries: number;
  retries: number;
  auditBefore: number;
  auditAfter: number;
};

const auditCount = async (): Promise<number> =>
  Number((await admin.query("SELECT count(*) AS n FROM app.audit_events")).rows[0].n);

/**
 * TST-CON-003 bookkeeping of a race: a purchase writes no audit event, and every created Order carries the purchase
 * cause key of its own input. No Provider is called at this layer (Stripe starts after the commit, in a later PR), so
 * there is no Provider postcondition to assert: not applicable.
 */
async function expectBookkeeping(result: Race): Promise<void> {
  expect(result.auditAfter, "no audit event is written by a purchase").toBe(result.auditBefore);
  for (const [index, outcome] of result.outcomes.entries()) {
    if (outcome.settled !== "value" || outcome.value.status !== "created") continue;
    const cause = (
      await admin.query(
        "SELECT purchase_cause_key::text AS cause FROM app.orders WHERE public_ref = $1::uuid",
        [outcome.value.order.orderRef],
      )
    ).rows[0]?.cause;
    expect(cause, "the Order carries the cause key of its input").toBe(
      result.inputs[index]?.purchaseCauseKey,
    );
  }
}

/**
 * Starts every input together while `holderSql` is locked by a setup session, waits until `blockedExpected` runtime
 * backends are blocked on a lock, runs `beforeRelease`, then commits the holder.
 */
async function race(
  inputs: AcquirePurchaseAllocationInput[],
  options: {
    poolMax: number;
    holderSql: string;
    holderValues?: unknown[];
    blockedExpected: number;
    beforeRelease?: (pool: Pool) => Promise<void>;
  },
): Promise<Race> {
  const pool = runtimePool(url as string, ca, options.poolMax);
  const events: LogEvent[] = [];
  observeDatabase(pool, { log: (event) => events.push(event) });
  const holder = new Client({ connectionString: url });
  let calls: Promise<Outcome>[] = [];
  await holder.connect();
  try {
    await warmPool(pool, options.poolMax);
    const repo = createEntryPurchaseRepository(pool);
    const auditBefore = await auditCount();
    await holder.query("BEGIN");
    await holder.query(options.holderSql, options.holderValues);
    calls = inputs.map((input) => settle(repo.acquirePurchaseAllocationsAndCreateOrder(input)));
    await untilBlocked(admin, options.blockedExpected);
    await options.beforeRelease?.(pool);
    await holder.query("COMMIT");
    const outcomes = await Promise.all(calls);
    const retried = events.filter((event) => event.event_name === "db.transaction.retry_scheduled");
    return {
      inputs,
      outcomes,
      auditBefore,
      auditAfter: await auditCount(),
      retries: retried.length,
      deadlockRetries: retried.filter(
        (event) => (event as { sqlstate?: string }).sqlstate === "40P01",
      ).length,
    };
  } finally {
    await holder.query("ROLLBACK").catch(() => undefined);
    await Promise.all(calls);
    await holder.end().catch(() => undefined);
    await pool.end();
  }
}

const valuesOf = (outcomes: Outcome[]): PurchaseAllocationOrderCreate[] =>
  outcomes.flatMap((outcome) => (outcome.settled === "value" ? [outcome.value] : []));
const errorsOf = (outcomes: Outcome[]) => outcomes.filter((outcome) => outcome.settled === "error");
const lockInventory =
  "SELECT goods_id FROM app.goods_inventory WHERE goods_id = $1::bigint FOR UPDATE";
const lockOffering = "SELECT id FROM app.entry_ticket_offerings WHERE id = $1::bigint FOR UPDATE";
const lockProfile = "SELECT id FROM app.business_profiles WHERE id = $1::bigint FOR UPDATE";

async function world(profiles: number) {
  return { eventId: await seedEvent(admin), profiles: await seedProfiles(admin, profiles) };
}
const scopeOf = (
  profiles: readonly { id: string }[],
  offerings: readonly { id: string }[],
  goods: readonly { id: string }[],
): CartScope => ({
  profileIds: profiles.map((p) => p.id),
  offeringIds: offerings.map((o) => o.id),
  goodsIds: goods.map((g) => g.id),
});
const goodsSoldOut = (goods: Seeded) => ({
  status: "rejected",
  itemFailures: [{ kind: "GOODS", targetRef: goods.ref, reasons: ["SOLD_OUT"] }],
});

/** Succeeds (and is rolled back at once) only when nobody holds the Inventory row of `goodsId`. */
async function expectInventoryFree(goodsId: string): Promise<void> {
  await admin.query("BEGIN");
  try {
    await admin.query(
      "SELECT goods_id FROM app.goods_inventory WHERE goods_id = $1::bigint FOR UPDATE NOWAIT",
      [goodsId],
    );
  } finally {
    await admin.query("ROLLBACK");
  }
}

// ---- TC-DB-TXN-005-004 --------------------------------------------------------------------------------

describe("TC-DB-TXN-005-004 the locks are taken in the SPEC-100 §47 order whatever the order of the Items: the Profile row, the replay record, every Offering, then every Goods Inventory; the Goods rows and the Order tables are not locked (SPEC-100 §47, §48, DB-IDM-002, DB-TXN-005)", () => {
  it("TC-DB-TXN-005-004 a Cart sent as [G1, E1] and waiting for the Inventory of G1 already holds the Profile row, the Offering row of E1 and the replay record, holds nothing on the Goods row or on the Item and Allocation tables, and is blocked only by the holder; it then completes", async () => {
    const { eventId, profiles } = await world(1);
    const p = first(profiles, 0);
    const e1 = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const g1 = await seedGoods(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const pool = runtimePool(url as string, ca, 2);
    const events: LogEvent[] = [];
    observeDatabase(pool, { log: (event) => events.push(event) });
    const holder = new Client({ connectionString: url });
    let call: Promise<Outcome> | undefined;
    await holder.connect();
    try {
      await warmPool(pool, 2);
      const holderPid = (await holder.query("SELECT pg_backend_pid() AS pid")).rows[0]
        .pid as number;
      const auditBefore = await auditCount();
      const input = cartInput(p.ref, [goodsItem(g1.ref, 1), entryItem(e1.ref, 1)]);
      await holder.query("BEGIN");
      await holder.query(lockInventory, [g1.id]);
      call = settle(
        createEntryPurchaseRepository(pool).acquirePurchaseAllocationsAndCreateOrder(input),
      );
      const [waiting] = await untilBlocked(admin, 1);

      // (a) The Profile row is already locked by the waiting purchase. FOR SHARE conflicts with the FOR UPDATE of step 1
      // but not with the KEY SHARE the replay record INSERT takes through its foreign key.
      await expect(
        admin.query("SELECT 1 FROM app.business_profiles WHERE id = $1::bigint FOR SHARE NOWAIT", [
          p.id,
        ]),
      ).rejects.toMatchObject({ code: "55P03" });

      // (b) The Offering row of E1 is already locked although the Cart lists the Goods first: Offerings come before
      // Inventories whatever the input order.
      await expect(
        admin.query(
          "SELECT 1 FROM app.entry_ticket_offerings WHERE id = $1::bigint FOR SHARE NOWAIT",
          [e1.id],
        ),
      ).rejects.toMatchObject({ code: "55P03" });

      // (c) The Goods row is not locked by the purchase (it has no UPDATE privilege to lock it with, and the spec asks
      // only for the Inventory row): a FOR UPDATE NOWAIT on it succeeds.
      await admin.query("BEGIN");
      try {
        await admin.query("SELECT 1 FROM app.goods WHERE id = $1::bigint FOR UPDATE NOWAIT", [
          g1.id,
        ]);
      } finally {
        await admin.query("ROLLBACK");
      }

      // (d) Relation locks of the waiting backend: the replay record is written; nothing on the Item and Allocation tables.
      const held = new Map<string, string[]>();
      for (const row of (
        await admin.query(
          `SELECT c.relname AS rel, l.mode FROM pg_locks l
             JOIN pg_class c ON c.oid = l.relation JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE l.pid = $1 AND l.locktype = 'relation' AND l.granted AND n.nspname = 'app' AND c.relkind = 'r'`,
          [waiting],
        )
      ).rows as { rel: string; mode: string }[])
        held.set(row.rel, [...(held.get(row.rel) ?? []), row.mode]);
      expect(held.get("idempotency_records")).toContain("RowExclusiveLock");
      for (const table of [
        "order_items",
        "goods_order_items",
        "goods_sales_allocations",
        "entry_sales_allocations",
      ])
        expect(held.has(table), `no lock on ${table} while waiting`).toBe(false);

      // (e) It waits for the holder and for nobody else.
      const blockers = (await admin.query("SELECT pg_blocking_pids($1) AS pids", [waiting])).rows[0]
        .pids as number[];
      expect(blockers).toEqual([holderPid]);

      await holder.query("COMMIT");
      const outcome = await call;
      expect(outcome.settled).toBe("value");
      if (outcome.settled === "value") expect(outcome.value.status).toBe("created");
      // REL-DB-001: the wait for the holder is a plain lock wait, not a retry (no 40001 / 40P01 / 55P03).
      expect(
        events.filter((event) => event.event_name === "db.transaction.retry_scheduled"),
        "no transaction retry was scheduled",
      ).toHaveLength(0);
      // TST-CON-003: no audit event, and the Order carries the cause key of the input (no Provider at this layer).
      expect(await auditCount()).toBe(auditBefore);
      if (outcome.settled === "value" && outcome.value.status === "created")
        expect(
          (
            await admin.query(
              "SELECT purchase_cause_key::text AS cause FROM app.orders WHERE public_ref = $1::uuid",
              [outcome.value.order.orderRef],
            )
          ).rows[0]?.cause,
        ).toBe(input.purchaseCauseKey);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      if (call) await call;
      await holder.end().catch(() => undefined);
      await pool.end();
    }
  }, 30000);
});

// ---- TC-CON-GDS-ALLOC-001 -----------------------------------------------------------------------------

describe("TC-CON-GDS-ALLOC-001 hot concurrency: 50 Profiles buy one of a Goods with stock 10 (SPEC-170 §62, TST-CON-001..003, DI-030-006, BR-GDS-003, DB-GDS-003, INV-010-09)", () => {
  it("TC-CON-GDS-ALLOC-001 exactly 10 are created and 40 rejected with SOLD_OUT; held_quantity equals the HELD Goods Allocations; no CHECK violation, no deadlock, no unavailable", async () => {
    const { eventId, profiles } = await world(50);
    const g = await seedGoods(admin, eventId, { capacity: 10, purchaseLimit: 1 });
    const scope = scopeOf(profiles, [], [g]);
    const result = await race(
      profiles.map((p) => cartInput(p.ref, [goodsItem(g.ref, 1)])),
      // 16 backends wait on the Inventory lock; the other 34 calls wait in the Pool's queue.
      { poolMax: 16, holderSql: lockInventory, holderValues: [g.id], blockedExpected: 16 },
    );
    expect(errorsOf(result.outcomes), "no thrown error (no 23514, no 23505, no 40P01)").toEqual([]);
    const values = valuesOf(result.outcomes);
    expect(values).toHaveLength(50);
    expect(values.filter((v) => v.status === "created")).toHaveLength(10);
    expect(values.filter((v) => v.status === "rejected")).toEqual(
      Array.from({ length: 40 }, () => goodsSoldOut(g)),
    );
    expect(
      values.filter((v) => v.status !== "created" && v.status !== "rejected"),
      "no unavailable, commit_unknown, replay, existing or reused",
    ).toEqual([]);

    // Seen from a fresh connection: the counter equals the Allocations, and nothing was written for the losers.
    const after = await cartSnapshot(admin, scope);
    expect(after).toMatchObject({
      orders: 10,
      orderItems: 10,
      goodsOrderItems: 10,
      goodsAllocations: 10,
      records: 10,
    });
    expect(after.inventories[0]).toMatchObject({ held: 10, committed: 0 });
    expect(await heldGoodsAllocations(admin, g.id)).toEqual({ n: 10, rows: 10 });
    expect(
      (
        await admin.query(
          "SELECT count(*)::int AS n FROM app.goods_order_items WHERE goods_id = $1::bigint AND state = 'PENDING_PAYMENT'",
          [g.id],
        )
      ).rows[0].n,
    ).toBe(10);
    const orders = (
      await admin.query(
        `SELECT count(*)::int AS n, count(DISTINCT customer_profile_id)::int AS customers,
                count(*) FILTER (WHERE state = 'PREPARED' AND purpose = 'GOODS_PURCHASE')::int AS prepared
           FROM app.orders WHERE customer_profile_id = ANY($1::bigint[])`,
        [profiles.map((p) => p.id)],
      )
    ).rows[0];
    expect(orders).toEqual({ n: 10, customers: 10, prepared: 10 });
    expect(result.deadlockRetries, "no 40P01 was seen").toBe(0);
    await expectBookkeeping(result);
  }, 60000);
});

// ---- TC-CON-001-009 -----------------------------------------------------------------------------------

describe("TC-CON-001-009 binary race: two Profiles, one Goods left (TST-CON-001, SPEC-170 §61, DI-030-006, INV-010-09)", () => {
  it("TC-CON-001-009 exactly one is created and the other is rejected with SOLD_OUT; the Inventory is 1; no error, no unavailable", async () => {
    const { eventId, profiles } = await world(2);
    const g = await seedGoods(admin, eventId, { capacity: 1, purchaseLimit: 1 });
    const scope = scopeOf(profiles, [], [g]);
    const result = await race(
      profiles.map((p) => cartInput(p.ref, [goodsItem(g.ref, 1)])),
      { poolMax: 3, holderSql: lockInventory, holderValues: [g.id], blockedExpected: 2 },
    );
    expect(errorsOf(result.outcomes)).toEqual([]);
    const values = valuesOf(result.outcomes);
    expect(values.filter((v) => v.status === "created")).toHaveLength(1);
    expect(values.filter((v) => v.status === "rejected")).toEqual([goodsSoldOut(g)]);
    expect(values).toHaveLength(2);
    const after = await cartSnapshot(admin, scope);
    expect(after).toMatchObject({
      orders: 1,
      orderItems: 1,
      goodsOrderItems: 1,
      goodsAllocations: 1,
      records: 1,
    });
    expect(after.inventories[0]).toMatchObject({ held: 1, committed: 0 });
    expect(result.deadlockRetries).toBe(0);
    await expectBookkeeping(result);
  }, 30000);
});

// ---- TC-CON-001-010 -----------------------------------------------------------------------------------

describe("TC-CON-001-010 one Profile, five parallel Goods purchases, limit 2 (TST-CON-001, BR-SAL-006, DB-IDM-002, TST-IDM-007, INV-010-09)", () => {
  it("TC-CON-001-010 exactly 2 are created and 3 are rejected with PURCHASE_LIMIT_EXCEEDED; the Profile holds 2 in total; no deadlock", async () => {
    const { eventId, profiles } = await world(1);
    const p = first(profiles, 0);
    const g = await seedGoods(admin, eventId, { capacity: 100, purchaseLimit: 2 });
    const scope = scopeOf(profiles, [], [g]);
    const result = await race(
      Array.from({ length: 5 }, () => cartInput(p.ref, [goodsItem(g.ref, 1)])),
      { poolMax: 6, holderSql: lockProfile, holderValues: [p.id], blockedExpected: 5 },
    );
    expect(errorsOf(result.outcomes)).toEqual([]);
    const values = valuesOf(result.outcomes);
    expect(values).toHaveLength(5);
    expect(values.filter((v) => v.status === "created")).toHaveLength(2);
    expect(values.filter((v) => v.status === "rejected")).toEqual(
      Array.from({ length: 3 }, () => ({
        status: "rejected",
        itemFailures: [{ kind: "GOODS", targetRef: g.ref, reasons: ["PURCHASE_LIMIT_EXCEEDED"] }],
      })),
    );
    const after = await cartSnapshot(admin, scope);
    expect(after).toMatchObject({
      orders: 2,
      orderItems: 2,
      goodsOrderItems: 2,
      goodsAllocations: 2,
      records: 2,
    });
    expect(after.inventories[0]).toMatchObject({ held: 2, committed: 0 });
    const own = (
      await admin.query(
        `SELECT coalesce(sum(a.quantity), 0)::int AS n FROM app.goods_sales_allocations a
           JOIN app.goods_order_items i ON i.order_item_id = a.goods_order_item_id
          WHERE i.customer_profile_id = $1::bigint AND a.state = 'HELD'`,
        [p.id],
      )
    ).rows[0].n as number;
    expect(own).toBe(2);
    expect(result.deadlockRetries).toBe(0);
    await expectBookkeeping(result);
  }, 30000);
});

// ---- TC-CON-001-011 -----------------------------------------------------------------------------------

describe("TC-CON-001-011 Entry Offerings and Goods Inventories are locked in the one SPEC-100 §47 order whatever the request order, so crossing Carts do not deadlock (SPEC-100 §47, §48, DB-TXN-005, TST-IDM-007)", () => {
  it("TC-CON-001-011 eight Carts, half [E1, G1, G2] and half [G2, G1, E1]: while they wait for E1 nobody holds G1 or G2; then all are created and there is no 40P01", async () => {
    const { eventId, profiles } = await world(8);
    const e1 = await seedOffering(admin, eventId, { capacity: 100, purchaseLimit: 5 });
    const g1 = await seedGoods(admin, eventId, { capacity: 100, purchaseLimit: 5 });
    const g2 = await seedGoods(admin, eventId, { capacity: 100, purchaseLimit: 5 });
    expect(BigInt(g1.id) < BigInt(g2.id)).toBe(true);
    const scope = scopeOf(profiles, [e1], [g1, g2]);
    const result = await race(
      profiles.map((p, index) =>
        cartInput(
          p.ref,
          index % 2 === 0
            ? [entryItem(e1.ref, 1), goodsItem(g1.ref, 1), goodsItem(g2.ref, 1)]
            : [goodsItem(g2.ref, 1), goodsItem(g1.ref, 1), entryItem(e1.ref, 1)],
        ),
      ),
      {
        poolMax: 9,
        holderSql: lockOffering,
        holderValues: [e1.id],
        blockedExpected: 8,
        // G1 and G2 are free: no waiting request took an Inventory before the Offering (an out-of-order lock).
        beforeRelease: async () => {
          await expectInventoryFree(g1.id);
          await expectInventoryFree(g2.id);
        },
      },
    );
    expect(errorsOf(result.outcomes)).toEqual([]);
    const values = valuesOf(result.outcomes);
    expect(values).toHaveLength(8);
    expect(values.filter((v) => v.status === "created")).toHaveLength(8);
    expect(result.deadlockRetries).toBe(0);
    await expectBookkeeping(result);
    const after = await cartSnapshot(admin, scope);
    expect(after).toMatchObject({
      orders: 8,
      orderItems: 24,
      allocations: 8,
      goodsOrderItems: 16,
      goodsAllocations: 16,
      records: 8,
    });
    expect(after.offerings.map((row) => [row.held, row.committed])).toEqual([[8, 0]]);
    expect(after.inventories.map((row) => [row.held, row.committed])).toEqual([
      [8, 0],
      [8, 0],
    ]);
  }, 30000);

  it("TC-CON-001-011 eight Carts, half [G2, G1] and half [G1, G2]: while they wait for G1 nobody holds G2; then all are created and there is no 40P01", async () => {
    const { eventId, profiles } = await world(8);
    const g1 = await seedGoods(admin, eventId, { capacity: 100, purchaseLimit: 5 });
    const g2 = await seedGoods(admin, eventId, { capacity: 100, purchaseLimit: 5 });
    expect(BigInt(g1.id) < BigInt(g2.id)).toBe(true);
    const scope = scopeOf(profiles, [], [g1, g2]);
    const result = await race(
      profiles.map((p, index) =>
        cartInput(
          p.ref,
          index % 2 === 0
            ? [goodsItem(g1.ref, 1), goodsItem(g2.ref, 1)]
            : [goodsItem(g2.ref, 1), goodsItem(g1.ref, 1)],
        ),
      ),
      {
        poolMax: 9,
        holderSql: lockInventory,
        holderValues: [g1.id],
        blockedExpected: 8,
        beforeRelease: async () => {
          await expectInventoryFree(g2.id);
        },
      },
    );
    expect(errorsOf(result.outcomes)).toEqual([]);
    const values = valuesOf(result.outcomes);
    expect(values).toHaveLength(8);
    expect(values.filter((v) => v.status === "created")).toHaveLength(8);
    expect(result.deadlockRetries).toBe(0);
    await expectBookkeeping(result);
    const after = await cartSnapshot(admin, scope);
    expect(after).toMatchObject({
      orders: 8,
      orderItems: 16,
      goodsOrderItems: 16,
      goodsAllocations: 16,
      records: 8,
    });
    expect(after.inventories.map((row) => [row.held, row.committed])).toEqual([
      [8, 0],
      [8, 0],
    ]);
  }, 30000);

  it("TC-CON-001-011 the order is numeric, not textual: with Goods ids 9999999 and 10000000, a purchase of [9999999, 10000000] already holds the Inventory of 9999999 while it waits for 10000000", async () => {
    const { eventId, profiles } = await world(1);
    const p = first(profiles, 0);
    // Ids of different digit counts: as text "10000000" sorts before "9999999", as numbers it sorts after (SPEC-100 §47).
    const low = await seedGoods(admin, eventId, {
      id: "9999999",
      capacity: 10,
      purchaseLimit: 5,
    });
    const high = await seedGoods(admin, eventId, {
      id: "10000000",
      capacity: 10,
      purchaseLimit: 5,
    });
    expect(BigInt(low.id) < BigInt(high.id)).toBe(true);
    const scope = scopeOf(profiles, [], [low, high]);
    const result = await race([cartInput(p.ref, [goodsItem(low.ref, 1), goodsItem(high.ref, 1)])], {
      poolMax: 2,
      holderSql: lockInventory,
      holderValues: [high.id],
      blockedExpected: 1,
      // The purchase waits for the higher id, so it must already hold the lower one: FOR SHARE conflicts with its FOR UPDATE.
      beforeRelease: async () => {
        await expect(
          admin.query(
            "SELECT goods_id FROM app.goods_inventory WHERE goods_id = $1::bigint FOR SHARE NOWAIT",
            [low.id],
          ),
        ).rejects.toMatchObject({ code: "55P03" });
      },
    });
    expect(errorsOf(result.outcomes)).toEqual([]);
    expect(valuesOf(result.outcomes).map((v) => v.status)).toEqual(["created"]);
    expect(result.deadlockRetries).toBe(0);
    await expectBookkeeping(result);
    const after = await cartSnapshot(admin, scope);
    expect(after).toMatchObject({
      orders: 1,
      orderItems: 2,
      goodsOrderItems: 2,
      goodsAllocations: 2,
      records: 1,
    });
    expect(after.inventories.map((row) => [row.held, row.committed])).toEqual([
      [1, 0],
      [1, 0],
    ]);
  }, 30000);
});

// ---- TC-CON-001-012 -----------------------------------------------------------------------------------

describe("TC-CON-001-012 a mixed Cart is all-or-nothing under contention: the Entry part of a Cart that loses the Goods is not kept (DI-030-013, DB-TXN-002, BR-ORD-014, INV-010-01)", () => {
  it("TC-CON-001-012 eight Profiles buy [E x 1, G x 1] with stock 3 of G: exactly 3 are created and 5 rejected with [G: SOLD_OUT] only; the Entry counter and Allocations are 3, not 8", async () => {
    const { eventId, profiles } = await world(8);
    const e = await seedOffering(admin, eventId, { capacity: 100, purchaseLimit: 10 });
    const g = await seedGoods(admin, eventId, { capacity: 3, purchaseLimit: 5 });
    const scope = scopeOf(profiles, [e], [g]);
    const result = await race(
      profiles.map((p) => cartInput(p.ref, [entryItem(e.ref, 1), goodsItem(g.ref, 1)])),
      // The first request takes the Offering lock and waits for the Inventory held by the setup session; the other
      // seven wait for the Offering lock: eight backends in all.
      { poolMax: 9, holderSql: lockInventory, holderValues: [g.id], blockedExpected: 8 },
    );
    expect(errorsOf(result.outcomes), "no thrown error").toEqual([]);
    const values = valuesOf(result.outcomes);
    expect(values).toHaveLength(8);
    expect(values.filter((v) => v.status === "created")).toHaveLength(3);
    expect(values.filter((v) => v.status === "rejected")).toEqual(
      Array.from({ length: 5 }, () => goodsSoldOut(g)),
    );
    const after = await cartSnapshot(admin, scope);
    expect(after).toMatchObject({
      orders: 3,
      orderItems: 6,
      allocations: 3,
      goodsOrderItems: 3,
      goodsAllocations: 3,
      records: 3,
    });
    expect(after.offerings[0], "the 5 losers left no Entry counter behind").toMatchObject({
      held: 3,
      committed: 0,
    });
    expect(after.inventories[0]).toMatchObject({ held: 3, committed: 0 });
    expect(
      (
        await admin.query(
          `SELECT count(*)::int AS n FROM app.orders
            WHERE customer_profile_id = ANY($1::bigint[]) AND purpose = 'ENTRY_GOODS_PURCHASE' AND state = 'PREPARED'`,
          [profiles.map((p) => p.id)],
        )
      ).rows[0].n,
    ).toBe(3);
    expect(result.deadlockRetries).toBe(0);
    await expectBookkeeping(result);
  }, 30000);
});

// ---- TC-CON-001-013 -----------------------------------------------------------------------------------

describe("TC-CON-001-013 only a locked Goods Inventory is judged: a Goods committed after the Inventory lock statement is not found, not judged on an unlocked Inventory (SPEC-100 §47, DB-TXN-005, DI-030-006, INV-010-09)", () => {
  it("TC-CON-001-013 a Cart [G0, G1] waits for the Inventory of G0 while G1 and its Inventory are committed: the purchase is rejected with [G1: NOT_PUBLIC_OR_NOT_FOUND] and writes nothing", async () => {
    const { eventId, profiles } = await world(1);
    const g0 = await seedGoods(admin, eventId, { capacity: 5, purchaseLimit: 5 });
    const lateRef = randomUUID();
    const profile = first(profiles, 0);
    let late: Seeded | undefined;
    const result = await race(
      [cartInput(profile.ref, [goodsItem(g0.ref, 1), goodsItem(lateRef, 1)])],
      {
        poolMax: 2,
        holderSql: lockInventory,
        holderValues: [g0.id],
        blockedExpected: 1,
        // The lock statement is already running (its snapshot does not have G1); G1 is committed before it resumes,
        // so the later statements of the purchase can see G1 and its Inventory, which the purchase has not locked.
        beforeRelease: async () => {
          late = await seedGoods(admin, eventId, { ref: lateRef, capacity: 5, purchaseLimit: 5 });
        },
      },
    );
    expect(errorsOf(result.outcomes), "no thrown error").toEqual([]);
    expect(valuesOf(result.outcomes)).toEqual([
      {
        status: "rejected",
        itemFailures: [{ kind: "GOODS", targetRef: lateRef, reasons: ["NOT_PUBLIC_OR_NOT_FOUND"] }],
      },
    ]);
    if (late === undefined) throw new Error("fixture missing");
    const after = await cartSnapshot(admin, scopeOf(profiles, [], [g0, late]));
    expect(after).toMatchObject({
      orders: 0,
      orderItems: 0,
      goodsOrderItems: 0,
      goodsAllocations: 0,
      records: 0,
    });
    for (const inventory of after.inventories)
      expect(inventory).toMatchObject({ held: 0, committed: 0 });
    expect(result.deadlockRetries).toBe(0);
    await expectBookkeeping(result);
  }, 30000);
});
