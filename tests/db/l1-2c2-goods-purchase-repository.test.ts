// PR-L1-2c-2 C1 (G3 DB, real PostgreSQL 17): acquirePurchaseAllocationsAndCreateOrder(), the Cart form of the purchase
// start transaction. Entry Items, Goods Items or both are locked in the SPEC-100 §47 order (Profile, every Offering in
// ID order, every Goods Inventory in goods_id order), judged again under those locks, and written as one Order (PREPARED),
// its Items, the Entry and Goods Allocations (HELD), the counters and the replay record together or not at all
// (SPEC-100 §38-§40, §46-§49, SPEC-110 API-PUR-CART-001, SPEC-030 §10.5, §11, BR-GDS-*, SPEC-070 PAY-ORD-*).
// Plan: ref/planning/20261201-l1-2c2-goods-allocation-repo.md §4 and §6.2.
//
// The function runs as app_api_runtime over verified TLS (the privileges come from migrations 0003 and 0011: no new
// migration); every parent row is created, and every result is read back, on the administrator connection. Each test
// creates its own Event, Offerings, Goods and Profiles and compares only the rows it owns, so the tests do not depend
// on each other. Faults are triggers of the test database (tests/harness/db/goods-purchase-faults.ts); the hot
// concurrency cases are in l1-2c2-goods-purchase-concurrency.test.ts. Needs TEST_DATABASE_URL and TEST_DATABASE_CA and
// fails (it does not skip) without them. Synthetic data only. This file is written before the implementation: until the
// method exists in packages/db/src/transactions/entry-purchase.ts, every case fails because it is missing. The existing
// acquireEntryAllocationAndCreateOrder is not changed (l1-2c-entry-purchase-*.test.ts run unchanged as its regression).
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { createServer } from "node:net";
import { evaluatePurchaseEligibility } from "@off-r39x/domain";
import type { LogEvent } from "@off-r39x/observability";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type AcquirePurchaseAllocationInput,
  createEntryPurchaseRepository,
  createPurchaseEligibilityRepository,
  type PurchaseAllocationOrderCreate,
} from "../../packages/db/src/index.ts";
import { observeDatabase } from "../../packages/db/src/observability.ts";
import { startCommitAcknowledgementDropProxy } from "../harness/db/commit-proxy.ts";
import { expectedCounterUpdatedAt } from "../harness/db/counter-updated-at.ts";
import {
  digestOf,
  entryItem,
  hex,
  offeringCounters,
  runtimePool,
  type Settled,
  seedEvent,
  seedOffering,
  seedPastAllocation,
  seedProfiles,
  settle,
  untilBlocked,
} from "../harness/db/entry-purchase-fixtures.ts";
import { startExecuteHoldProxy } from "../harness/db/execute-hold-proxy.ts";
import { createFakePool } from "../harness/db/fake-pool.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import {
  installGoodsSerializationFailureOnce,
  installInventoryCapacityOverrunFault,
  installSecondGoodsAllocationFault,
} from "../harness/db/goods-purchase-faults.ts";
import {
  type CartScope,
  cartInput,
  cartSnapshot,
  goodsItem,
  inventoryCounters,
  observeCart,
  seedGoods,
  seedPastGoodsAllocation,
} from "../harness/db/goods-purchase-fixtures.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

const GOODS_PURPOSE = "GOODS_PURCHASE";
const MIXED_PURPOSE = "ENTRY_GOODS_PURCHASE";
const QUERY_NAME = "purchase_allocations.acquire_and_create_order";

let admin: Client;
let ca: string;
let pool: Pool;
const events: LogEvent[] = [];

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  await installSyntheticDirectory(admin);
  ca = await readFile(caPath as string, "utf8");
  pool = runtimePool(url as string, ca, 4);
  observeDatabase(pool, { log: (event) => events.push(event) });
});
afterAll(async () => {
  await pool?.end();
  await admin?.end();
});

const buy = (input: AcquirePurchaseAllocationInput): Promise<PurchaseAllocationOrderCreate> =>
  createEntryPurchaseRepository(pool).acquirePurchaseAllocationsAndCreateOrder(input);

async function bought(input: AcquirePurchaseAllocationInput) {
  const result = await buy(input);
  if (result.status !== "created") throw new Error(`created expected, got ${result.status}`);
  return result.order;
}

/** A fresh Event with `profiles` Business Profiles. */
async function world(profiles = 1) {
  const eventId = await seedEvent(admin);
  return { eventId, profiles: await seedProfiles(admin, profiles) };
}
const P = <T>(list: readonly T[], index: number): T => {
  const value = list[index];
  if (value === undefined) throw new Error("fixture missing");
  return value;
};
const scopeOf = (
  profiles: readonly { id: string }[],
  offerings: readonly { id: string }[],
  goods: readonly { id: string }[],
): CartScope => ({
  profileIds: profiles.map((p) => p.id),
  offeringIds: offerings.map((o) => o.id),
  goodsIds: goods.map((g) => g.id),
});

// ---- TC-DB-GDS-003-002 ------------------------------------------------------------------------------

describe("TC-DB-GDS-003-002 a Goods purchase writes the Order, Items, Goods Order Items, Allocations, Inventory counters and replay record in one transaction (DB-GDS-003, DB-GDS-002, BR-GDS-002, BR-GDS-005, BR-GDS-008, BR-SAL-001..002, DI-030-011, DB-ORD-001..004, DB-MNY-001, DB-TIM-003, PAY-ORD-004, API-PUR-CART-001)", () => {
  it("TC-DB-GDS-003-002 one Goods Item of quantity 2: created, PREPARED, GOODS_PURCHASE, the price and the name are the Goods', the Allocation is HELD, the Inventory rises once, the Goods row is untouched, and a later price change leaves the snapshot", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const g = await seedGoods(admin, eventId, {
      name: "synthetic-goods-A",
      unitAmount: 800,
      capacity: 10,
      purchaseLimit: 4,
    });
    const untouched = await seedGoods(admin, eventId, { name: "synthetic-goods-untouched" });
    const scope = scopeOf(profiles, [], [g, untouched]);
    const before = await cartSnapshot(admin, scope);
    const input = cartInput(p.ref, [goodsItem(g.ref, 2)], {
      key: "synthetic-key-goods",
      request: "synthetic-request-goods",
    });

    const result = await buy(input);
    expect(result.status).toBe("created");
    if (result.status !== "created") return;
    expect(result.order).toMatchObject({
      purpose: GOODS_PURPOSE,
      state: "PREPARED",
      currency: "JPY",
      totalAmount: "1600",
    });

    const seen = await observeCart(admin, result.order.orderRef, p.id);
    expect(seen.order).toMatchObject({
      ref: result.order.orderRef,
      cause: input.purchaseCauseKey,
      customer: p.id,
      purpose: GOODS_PURPOSE,
      state: "PREPARED",
      currency: "JPY",
      total: "1600",
      confirmed_at: null,
      terminal_at: null,
    });
    expect(seen.items).toEqual([
      {
        id: expect.any(String),
        line_no: 1,
        quantity: 2,
        unit_amount: "800",
        currency: "JPY",
        item_name_snapshot: "synthetic-goods-A",
        purpose: GOODS_PURPOSE,
        entry_offering_id: null,
        goods_id: g.id,
        offering_ref: null,
        goods_ref: g.ref,
        line_total: "1600",
      },
    ]);
    const itemId = (seen.items[0] as { id: string }).id;
    expect(seen.entryAllocations).toEqual([]);
    expect(seen.goodsOrderItems).toEqual([
      {
        order_item_id: itemId,
        order_id: seen.order.id,
        order_purpose: GOODS_PURPOSE,
        customer_profile_id: p.id,
        goods_id: g.id,
        state: "PENDING_PAYMENT",
      },
    ]);
    expect(seen.goodsAllocations).toEqual([
      {
        goods_order_item_id: itemId,
        goods_id: g.id,
        quantity: 2,
        state: "HELD",
        held_at: seen.order.created_at,
        committed_at: null,
        released_at: null,
      },
    ]);
    expect(seen.records).toEqual([
      {
        operation_id: "API-PUR-CART-001",
        key_digest: hex(input.idempotency.keyDigest),
        request_digest: hex(input.idempotency.requestDigest),
        result_ref_type: "ORDER",
        result_refs: [result.order.orderRef],
      },
    ]);

    const after = await cartSnapshot(admin, scope);
    expect(after.orders).toBe(before.orders + 1);
    expect(after.orderItems).toBe(before.orderItems + 1);
    expect(after.allocations, "no Entry Allocation").toBe(before.allocations);
    expect(after.goodsOrderItems).toBe(before.goodsOrderItems + 1);
    expect(after.goodsAllocations).toBe(before.goodsAllocations + 1);
    expect(after.records).toBe(before.records + 1);
    const [afterG, afterUntouched] = after.inventories;
    expect(afterG).toMatchObject({ id: g.id, held: 2, committed: 0 });
    expect(
      afterG?.updatedAt,
      "updated_at is greatest(the transaction's time, trunc_ms(old) + 1 ms): DB-TIM-003, DB-TIM-004 (UCR-100-007)",
    ).toBe(
      await expectedCounterUpdatedAt(
        admin,
        seen.order.created_at as string,
        before.inventories.find((row) => row.id === g.id)?.updatedAt as string,
      ),
    );
    expect(afterUntouched).toEqual(before.inventories.find((row) => row.id === untouched.id));
    expect(after.goodsRows, "no goods row is changed by a purchase (not even updated_at)").toEqual(
      before.goodsRows,
    );

    // The snapshot does not follow the Goods (BR-SAL-002, DI-030-011).
    await admin.query(
      "UPDATE app.goods SET unit_amount = 9999, name = 'synthetic-renamed' WHERE id = $1::bigint",
      [g.id],
    );
    const later = await observeCart(admin, result.order.orderRef, p.id);
    expect(later.items).toEqual(seen.items);
    expect(later.order.total).toBe("1600");
  }, 30000);

  it("TC-DB-GDS-003-002 two Goods Items sent as [G2, G1]: line numbers follow the input, each Allocation has its Item's quantity, each Inventory rises once, the total is the sum", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const g1 = await seedGoods(admin, eventId, {
      name: "synthetic-G1",
      unitAmount: 700,
      purchaseLimit: 5,
    });
    const g2 = await seedGoods(admin, eventId, {
      name: "synthetic-G2",
      unitAmount: 1200,
      purchaseLimit: 5,
    });
    const order = await bought(cartInput(p.ref, [goodsItem(g2.ref, 1), goodsItem(g1.ref, 3)]));
    expect(order).toMatchObject({ purpose: GOODS_PURPOSE, state: "PREPARED", totalAmount: "3300" });
    const seen = await observeCart(admin, order.orderRef, p.id);
    expect(
      seen.items.map((item) => [item.line_no, item.goods_ref, item.quantity, item.unit_amount]),
    ).toEqual([
      [1, g2.ref, 1, "1200"],
      [2, g1.ref, 3, "700"],
    ]);
    expect(seen.items.map((item) => item.item_name_snapshot)).toEqual([
      "synthetic-G2",
      "synthetic-G1",
    ]);
    const sum = seen.items.reduce((acc, item) => acc + BigInt(item.line_total as string), 0n);
    expect(sum.toString(), "the Order total is the sum of the line totals (DB-MNY-001)").toBe(
      "3300",
    );
    expect(seen.goodsOrderItems).toHaveLength(2);
    expect(seen.goodsAllocations).toHaveLength(2);
    for (const item of seen.items) {
      expect(seen.goodsOrderItems.find((row) => row.order_item_id === item.id)).toMatchObject({
        goods_id: item.goods_id,
        customer_profile_id: p.id,
        order_purpose: GOODS_PURPOSE,
      });
      expect(seen.goodsAllocations.find((a) => a.goods_order_item_id === item.id)).toMatchObject({
        quantity: item.quantity,
        goods_id: item.goods_id,
        state: "HELD",
        committed_at: null,
        released_at: null,
      });
    }
    expect(await inventoryCounters(admin, g1.id)).toEqual({ held: 3, committed: 0 });
    expect(await inventoryCounters(admin, g2.id)).toEqual({ held: 1, committed: 0 });
  }, 30000);
});

// ---- TC-DI-030-013-001 --------------------------------------------------------------------------------

describe("TC-DI-030-013-001 an Entry and Goods Cart is one Order of Purpose ENTRY_GOODS_PURCHASE with an Allocation of each kind (DI-030-013, DB-TXN-005, BR-ORD-013, BR-ORD-018, DB-ORD-004, PAY-ORD-004, PAY-ORD-006, API-PUR-CART-001)", () => {
  it("TC-DI-030-013-001 [G2 x 1, E1 x 2, G1 x 3]: created, every Item carries the combined Purpose, each counter rises once, the total is the sum of the three Items", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const e1 = await seedOffering(admin, eventId, {
      name: "synthetic-E1",
      unitAmount: 3000,
      capacity: 10,
      purchaseLimit: 5,
    });
    const g1 = await seedGoods(admin, eventId, {
      name: "synthetic-G1",
      unitAmount: 700,
      purchaseLimit: 5,
    });
    const g2 = await seedGoods(admin, eventId, {
      name: "synthetic-G2",
      unitAmount: 1200,
      purchaseLimit: 5,
    });
    const scope = scopeOf(profiles, [e1], [g1, g2]);
    const before = await cartSnapshot(admin, scope);

    const order = await bought(
      cartInput(p.ref, [goodsItem(g2.ref, 1), entryItem(e1.ref, 2), goodsItem(g1.ref, 3)]),
    );
    expect(order).toMatchObject({
      purpose: MIXED_PURPOSE,
      state: "PREPARED",
      currency: "JPY",
      totalAmount: "9300",
    });
    const seen = await observeCart(admin, order.orderRef, p.id);
    expect(seen.order).toMatchObject({ purpose: MIXED_PURPOSE, total: "9300", customer: p.id });
    expect(
      seen.items.map((item) => [
        item.line_no,
        item.purpose,
        item.offering_ref,
        item.goods_ref,
        item.quantity,
        item.unit_amount,
        item.item_name_snapshot,
      ]),
    ).toEqual([
      [1, MIXED_PURPOSE, null, g2.ref, 1, "1200", "synthetic-G2"],
      [2, MIXED_PURPOSE, e1.ref, null, 2, "3000", "synthetic-E1"],
      [3, MIXED_PURPOSE, null, g1.ref, 3, "700", "synthetic-G1"],
    ]);
    // An Entry Item has only entry_offering_id and a Goods Item only goods_id (ck_order_items_source).
    expect(seen.items.map((item) => [item.entry_offering_id, item.goods_id])).toEqual([
      [null, g2.id],
      [e1.id, null],
      [null, g1.id],
    ]);
    const sum = seen.items.reduce((acc, item) => acc + BigInt(item.line_total as string), 0n);
    expect(sum.toString()).toBe("9300");

    const entryItemId = (seen.items[1] as { id: string }).id;
    expect(seen.entryAllocations).toEqual([
      {
        order_item_id: entryItemId,
        offering_id: e1.id,
        quantity: 2,
        state: "HELD",
        purpose: MIXED_PURPOSE,
        held_at: seen.order.created_at,
        committed_at: null,
        released_at: null,
      },
    ]);
    expect(seen.goodsOrderItems).toHaveLength(2);
    for (const row of seen.goodsOrderItems)
      expect(row).toMatchObject({
        order_purpose: MIXED_PURPOSE,
        state: "PENDING_PAYMENT",
        customer_profile_id: p.id,
      });
    expect(seen.goodsAllocations).toHaveLength(2);
    for (const item of [seen.items[0], seen.items[2]])
      expect(seen.goodsAllocations.find((a) => a.goods_order_item_id === item?.id)).toMatchObject({
        quantity: item?.quantity,
        state: "HELD",
        committed_at: null,
        released_at: null,
      });

    expect(await offeringCounters(admin, e1.id)).toEqual({ held: 2, committed: 0 });
    expect(await inventoryCounters(admin, g1.id)).toEqual({ held: 3, committed: 0 });
    expect(await inventoryCounters(admin, g2.id)).toEqual({ held: 1, committed: 0 });
    const after = await cartSnapshot(admin, scope);
    expect(after.orders).toBe(before.orders + 1);
    expect(after.orderItems).toBe(before.orderItems + 3);
    expect(after.allocations).toBe(before.allocations + 1);
    expect(after.goodsOrderItems).toBe(before.goodsOrderItems + 2);
    expect(after.goodsAllocations).toBe(before.goodsAllocations + 2);
    expect(after.records).toBe(before.records + 1);
    expect(seen.records).toEqual([
      expect.objectContaining({
        operation_id: "API-PUR-CART-001",
        result_ref_type: "ORDER",
        result_refs: [order.orderRef],
      }),
    ]);
  }, 30000);
});

// ---- TC-DI-030-013-002 --------------------------------------------------------------------------------

describe("TC-DI-030-013-002 one Item that cannot be bought rolls the whole mixed Cart back and every failing Item is reported (DI-030-013, DB-TXN-002, DB-TXN-005, BR-ORD-014, BR-ORD-017, BR-SAL-005, BR-GDS-001, API-IDM-004)", () => {
  it("TC-DI-030-013-002 [E1 ok, G1 SUSPENDED, X unknown, E2 short, G2 over its limit, G3 ok]: rejected with the failures in input order, nothing remains, and the same request then creates the Order", async () => {
    const { eventId, profiles } = await world(2);
    const p = P(profiles, 0);
    const other = P(profiles, 1);
    const e1 = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const e2 = await seedOffering(admin, eventId, { capacity: 5, purchaseLimit: 5 });
    const g1 = await seedGoods(admin, eventId, { state: "SUSPENDED", purchaseLimit: 5 });
    const g2 = await seedGoods(admin, eventId, { capacity: 10, purchaseLimit: 1 });
    const g3 = await seedGoods(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const xRef = randomUUID();
    // Another Profile holds 4 of the 5 of E2, so one remains and 2 are requested.
    await seedPastAllocation(admin, {
      profileId: other.id,
      offeringId: e2.id,
      quantity: 4,
      allocationState: "HELD",
      orderState: "PREPARED",
    });
    const scope = scopeOf(profiles, [e1, e2], [g1, g2, g3]);
    const before = await cartSnapshot(admin, scope);
    const input = cartInput(p.ref, [
      entryItem(e1.ref, 1),
      goodsItem(g1.ref, 1),
      goodsItem(xRef, 1),
      entryItem(e2.ref, 2),
      goodsItem(g2.ref, 2),
      goodsItem(g3.ref, 1),
    ]);

    expect(await buy(input)).toEqual({
      status: "rejected",
      itemFailures: [
        { kind: "GOODS", targetRef: g1.ref, reasons: ["SALES_STOPPED"] },
        { kind: "GOODS", targetRef: xRef, reasons: ["NOT_PUBLIC_OR_NOT_FOUND"] },
        { kind: "ENTRY", targetRef: e2.ref, reasons: ["INSUFFICIENT_QUANTITY"] },
        { kind: "GOODS", targetRef: g2.ref, reasons: ["PURCHASE_LIMIT_EXCEEDED"] },
      ],
    });
    expect(
      await cartSnapshot(admin, scope),
      "nothing remains: no Order, Item, Goods Order Item, Allocation of either kind, counter, updated_at or record",
    ).toEqual(before);

    // Repair the four causes; the same key and content find no record, so it is a first request.
    await admin.query("UPDATE app.goods SET sale_control_state = 'ENABLED' WHERE id = $1::bigint", [
      g1.id,
    ]);
    await admin.query(
      "UPDATE app.entry_ticket_offerings SET sales_capacity = 10 WHERE id = $1::bigint",
      [e2.id],
    );
    await admin.query("UPDATE app.goods SET purchase_limit = 5 WHERE id = $1::bigint", [g2.id]);
    await seedGoods(admin, eventId, { ref: xRef, capacity: 10, purchaseLimit: 5 });
    const order = await bought(input);
    const seen = await observeCart(admin, order.orderRef, p.id);
    expect(seen.order.purpose).toBe(MIXED_PURPOSE);
    expect(seen.items.map((item) => item.line_no)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(seen.entryAllocations).toHaveLength(2);
    expect(seen.goodsOrderItems).toHaveLength(4);
    expect(seen.goodsAllocations).toHaveLength(4);
    expect(seen.records).toHaveLength(1);
  }, 30000);

  it("TC-DI-030-013-002 the Goods conditions are judged after the Inventory lock is held, in a separate statement: a stop committed while the request waits for the Inventory lock rejects it with SALES_STOPPED (BR-SAL-005, BR-GDS-001)", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const g = await seedGoods(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const scope = scopeOf(profiles, [], [g]);
    const before = await cartSnapshot(admin, scope);
    const holder = new Client({ connectionString: url });
    await holder.connect();
    let call: Promise<Settled<PurchaseAllocationOrderCreate>> | undefined;
    try {
      await holder.query("BEGIN");
      await holder.query(
        "SELECT goods_id FROM app.goods_inventory WHERE goods_id = $1::bigint FOR UPDATE",
        [g.id],
      );
      call = settle(buy(cartInput(p.ref, [goodsItem(g.ref, 1)])));
      await untilBlocked(admin, 1);
      // The Goods row is not locked by the purchase, so the holder can change it; the change reaches the purchase only
      // if the purchase reads the Goods after the Inventory lock.
      await holder.query(
        "UPDATE app.goods SET sale_control_state = 'SUSPENDED' WHERE id = $1::bigint",
        [g.id],
      );
      await holder.query("COMMIT");
      expect(await call).toEqual({
        settled: "value",
        value: {
          status: "rejected",
          itemFailures: [{ kind: "GOODS", targetRef: g.ref, reasons: ["SALES_STOPPED"] }],
        },
      });
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await holder.end();
      await call;
    }
    const after = await cartSnapshot(admin, scope);
    expect(after.orders).toBe(before.orders);
    expect(after.orderItems).toBe(before.orderItems);
    expect(after.goodsOrderItems).toBe(before.goodsOrderItems);
    expect(after.goodsAllocations).toBe(before.goodsAllocations);
    expect(after.records).toBe(before.records);
    expect(after.inventories).toEqual(before.inventories);
    expect(after.goodsRows[0]).toMatchObject({ state: "SUSPENDED" });
  }, 30000);

  it("TC-DI-030-013-002 the Goods sale period is judged at the statement after the lock, not at the start of the transaction: a sale that ends while the request waits for the Inventory lock rejects it with SALES_CLOSED (BR-SAL-003, BR-SAL-005)", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    // On sale (started a day ago, ends in a day): the request's transaction starts inside the period.
    const g = await seedGoods(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const scope = scopeOf(profiles, [], [g]);
    const before = await cartSnapshot(admin, scope);
    const holder = new Client({ connectionString: url });
    await holder.connect();
    let call: Promise<Settled<PurchaseAllocationOrderCreate>> | undefined;
    try {
      await holder.query("BEGIN");
      await holder.query(
        "SELECT goods_id FROM app.goods_inventory WHERE goods_id = $1::bigint FOR UPDATE",
        [g.id],
      );
      call = settle(buy(cartInput(p.ref, [goodsItem(g.ref, 1)])));
      await untilBlocked(admin, 1);
      // The period ends now: after the request's transaction_timestamp() but before the statement that judges it.
      // sales_starts_at is a day ago, so ck_goods_sales_period holds.
      await holder.query(
        "UPDATE app.goods SET sales_ends_at = clock_timestamp() WHERE id = $1::bigint",
        [g.id],
      );
      await holder.query("COMMIT");
      expect(await call).toEqual({
        settled: "value",
        value: {
          status: "rejected",
          itemFailures: [{ kind: "GOODS", targetRef: g.ref, reasons: ["SALES_CLOSED"] }],
        },
      });
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await holder.end();
      await call;
    }
    const after = await cartSnapshot(admin, scope);
    expect(after.orders).toBe(before.orders);
    expect(after.goodsOrderItems).toBe(before.goodsOrderItems);
    expect(after.goodsAllocations).toBe(before.goodsAllocations);
    expect(after.records).toBe(before.records);
    expect(after.inventories).toEqual(before.inventories);
  }, 30000);
});

// ---- TC-DI-030-013-003 --------------------------------------------------------------------------------

describe("TC-DI-030-013-003 every Item of one Cart is judged at one time, the time of the Goods read after every lock, with the Goods settings of that same statement: an Entry sale that ends at T and a Goods sale that starts at T are never bought together (DI-030-013, BR-SAL-003, BR-ORD-014, FR-CRT-007)", () => {
  it("TC-DI-030-013-003 [E ends at T, G starts at T]: the Goods read is held past T, so the one judgement time is after T and the Cart is rejected with [E: SALES_CLOSED] and writes nothing", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const e = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const g = await seedGoods(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const scope = scopeOf(profiles, [e], [g]);
    // T is a little ahead, so the request starts inside the Entry period and before the Goods period. The hold below
    // (until just after T) stays under the runtime lock_timeout of 1000 ms, so the request is not retried.
    const t = (
      await admin.query("SELECT (clock_timestamp() + interval '700 milliseconds')::text AS t")
    ).rows[0].t as string;
    await admin.query(
      "UPDATE app.entry_ticket_offerings SET sales_ends_at = $1::timestamptz WHERE id = $2::bigint",
      [t, e.id],
    );
    await admin.query(
      "UPDATE app.goods SET sales_starts_at = $1::timestamptz WHERE id = $2::bigint",
      [t, g.id],
    );
    const before = await cartSnapshot(admin, scope);
    const holder = new Client({ connectionString: url });
    await holder.connect();
    let call: Promise<Settled<PurchaseAllocationOrderCreate>> | undefined;
    try {
      // The Goods judgement read is the only statement of the request that reads goods_sales_allocations, so this
      // holds the request after every row lock and before any judgement read, until T has passed. The relation lock
      // is taken when the statement is parsed, before it is executed (and before its statement_timestamp()). Before
      // a3f93b2 the Entry was read before the hold (before T) and the Goods after it, and the Cart was created.
      await holder.query("BEGIN");
      await holder.query("LOCK TABLE app.goods_sales_allocations IN ACCESS EXCLUSIVE MODE");
      call = settle(buy(cartInput(p.ref, [entryItem(e.ref, 1), goodsItem(g.ref, 1)])));
      await untilBlocked(admin, 1);
      expect(
        (await admin.query("SELECT clock_timestamp() < $1::timestamptz AS ok", [t])).rows[0].ok,
        "the request is held before T",
      ).toBe(true);
      await admin.query(
        "SELECT pg_sleep(greatest(0, extract(epoch FROM $1::timestamptz - clock_timestamp())) + 0.02)",
        [t],
      );
      await holder.query("COMMIT");
      expect(await call).toEqual({
        settled: "value",
        value: {
          status: "rejected",
          itemFailures: [{ kind: "ENTRY", targetRef: e.ref, reasons: ["SALES_CLOSED"] }],
        },
      });
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await holder.end();
      await call;
    }
    const after = await cartSnapshot(admin, scope);
    expect(after.orders).toBe(before.orders);
    expect(after.allocations).toBe(before.allocations);
    expect(after.goodsAllocations).toBe(before.goodsAllocations);
    expect(after.records).toBe(before.records);
    expect(after.offerings).toEqual(before.offerings);
    expect(after.inventories).toEqual(before.inventories);
  }, 30000);

  it("TC-DI-030-013-003 [E ends at T, G SUSPENDED until after T]: the request is held before the Goods read until G is enabled after T, yet the Cart is rejected with [E: SALES_CLOSED] (the Goods settings and the judgement time are of one statement)", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const e = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const g = await seedGoods(admin, eventId, {
      capacity: 10,
      purchaseLimit: 5,
      state: "SUSPENDED",
    });
    const scope = scopeOf(profiles, [e], [g]);
    const t = (
      await admin.query("SELECT (clock_timestamp() + interval '700 milliseconds')::text AS t")
    ).rows[0].t as string;
    await admin.query(
      "UPDATE app.entry_ticket_offerings SET sales_ends_at = $1::timestamptz WHERE id = $2::bigint",
      [t, e.id],
    );
    const before = await cartSnapshot(admin, scope);
    const holder = new Client({ connectionString: url });
    await holder.connect();
    let call: Promise<Settled<PurchaseAllocationOrderCreate>> | undefined;
    try {
      await holder.query("BEGIN");
      await holder.query("LOCK TABLE app.goods_sales_allocations IN ACCESS EXCLUSIVE MODE");
      call = settle(buy(cartInput(p.ref, [entryItem(e.ref, 1), goodsItem(g.ref, 1)])));
      await untilBlocked(admin, 1);
      expect(
        (await admin.query("SELECT clock_timestamp() < $1::timestamptz AS ok", [t])).rows[0].ok,
        "the request is held before T, while G is still SUSPENDED",
      ).toBe(true);
      await admin.query(
        "SELECT pg_sleep(greatest(0, extract(epoch FROM $1::timestamptz - clock_timestamp())) + 0.02)",
        [t],
      );
      // G is enabled only after the Entry sale has ended: there is no time at which both could be bought. The Goods
      // row is not locked by the purchase, so the holder can change it; the change is committed with the release.
      await holder.query(
        "UPDATE app.goods SET sale_control_state = 'ENABLED' WHERE id = $1::bigint",
        [g.id],
      );
      await holder.query("COMMIT");
      expect(await call).toEqual({
        settled: "value",
        value: {
          status: "rejected",
          itemFailures: [{ kind: "ENTRY", targetRef: e.ref, reasons: ["SALES_CLOSED"] }],
        },
      });
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await holder.end();
      await call;
    }
    const after = await cartSnapshot(admin, scope);
    expect(after.orders).toBe(before.orders);
    expect(after.allocations).toBe(before.allocations);
    expect(after.goodsAllocations).toBe(before.goodsAllocations);
    expect(after.records).toBe(before.records);
    expect(after.offerings).toEqual(before.offerings);
    expect(after.inventories).toEqual(before.inventories);
  }, 30000);

  it("TC-DI-030-013-003 [E ends at T, G not found]: the Goods read finds no row before T and the Entry read is held past T, yet the Entry is judged at the Goods read's time: rejected with [G: NOT_PUBLIC_OR_NOT_FOUND] only", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const e = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const missing = randomUUID();
    const scope = scopeOf(profiles, [e], []);
    const t = (
      await admin.query("SELECT (clock_timestamp() + interval '700 milliseconds')::text AS t")
    ).rows[0].t as string;
    await admin.query(
      "UPDATE app.entry_ticket_offerings SET sales_ends_at = $1::timestamptz WHERE id = $2::bigint",
      [t, e.id],
    );
    const before = await cartSnapshot(admin, scope);
    const holder = new Client({ connectionString: url });
    await holder.connect();
    let call: Promise<Settled<PurchaseAllocationOrderCreate>> | undefined;
    try {
      // The Entry judgement read is the only statement of the request that reads entry_sales_allocations, and it
      // runs after the Goods read: this holds the request between the two reads until T has passed.
      await holder.query("BEGIN");
      await holder.query("LOCK TABLE app.entry_sales_allocations IN ACCESS EXCLUSIVE MODE");
      call = settle(buy(cartInput(p.ref, [entryItem(e.ref, 1), goodsItem(missing, 1)])));
      await untilBlocked(admin, 1);
      expect(
        (await admin.query("SELECT clock_timestamp() < $1::timestamptz AS ok", [t])).rows[0].ok,
        "the Goods read ran before T",
      ).toBe(true);
      await admin.query(
        "SELECT pg_sleep(greatest(0, extract(epoch FROM $1::timestamptz - clock_timestamp())) + 0.02)",
        [t],
      );
      await holder.query("COMMIT");
      expect(await call).toEqual({
        settled: "value",
        value: {
          status: "rejected",
          itemFailures: [
            { kind: "GOODS", targetRef: missing, reasons: ["NOT_PUBLIC_OR_NOT_FOUND"] },
          ],
        },
      });
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await holder.end();
      await call;
    }
    const after = await cartSnapshot(admin, scope);
    expect(after.orders).toBe(before.orders);
    expect(after.allocations).toBe(before.allocations);
    expect(after.records).toBe(before.records);
    expect(after.offerings).toEqual(before.offerings);
  }, 30000);
  it("TC-DI-030-013-003 [G SUSPENDED between the Bind and the Execute of the Goods read, E starts at T after that]: the read's snapshot is older than its time, so the Goods row is read again after its version is found changed, and the Cart is rejected with [G: SALES_STOPPED] and writes nothing", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const e = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const g = await seedGoods(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const scope = scopeOf(profiles, [e], [g]);
    const t = (
      await admin.query("SELECT (clock_timestamp() + interval '700 milliseconds')::text AS t")
    ).rows[0].t as string;
    await admin.query(
      "UPDATE app.entry_ticket_offerings SET sales_starts_at = $1::timestamptz WHERE id = $2::bigint",
      [t, e.id],
    );
    const before = await cartSnapshot(admin, scope);
    const target = new URL(url as string);
    target.username = "app_api_runtime";
    target.password = "";
    // PostgreSQL takes the snapshot of the Goods read at its Bind and its statement_timestamp() at its Execute; the
    // proxy holds the request between the two.
    const proxy = await startExecuteHoldProxy(target, { holdOn: /AS judged_at/ });
    const held = new Pool({ connectionString: proxy.url, ssl: false, max: 1 });
    held.on("error", () => undefined);
    let call: Promise<Settled<PurchaseAllocationOrderCreate>> | undefined;
    try {
      call = settle(
        createEntryPurchaseRepository(held).acquirePurchaseAllocationsAndCreateOrder(
          cartInput(p.ref, [entryItem(e.ref, 1), goodsItem(g.ref, 1)]),
        ),
      );
      // A request that ends before the Goods read is bound fails the test at once instead of waiting for the timeout.
      await Promise.race([
        proxy.bound(1),
        call.then((result) => {
          throw new Error(
            `the request ended before the Goods read was bound: ${JSON.stringify(result)}`,
          );
        }),
      ]);
      expect(
        (await admin.query("SELECT clock_timestamp() < $1::timestamptz AS ok", [t])).rows[0].ok,
        "the Goods read is bound before T, while G is ENABLED and E has not started",
      ).toBe(true);
      // G is stopped before E starts: there is no time at which both could be bought. The purchase does not lock
      // the Goods row, so the change commits at once.
      await admin.query(
        "UPDATE app.goods SET sale_control_state = 'SUSPENDED' WHERE id = $1::bigint",
        [g.id],
      );
      await admin.query(
        "SELECT pg_sleep(greatest(0, extract(epoch FROM $1::timestamptz - clock_timestamp())) + 0.02)",
        [t],
      );
      proxy.release();
      expect(await call).toEqual({
        settled: "value",
        value: {
          status: "rejected",
          itemFailures: [{ kind: "GOODS", targetRef: g.ref, reasons: ["SALES_STOPPED"] }],
        },
      });
      expect(proxy.fired()).toBe(1);
    } finally {
      proxy.release();
      await call;
      await held.end();
      await proxy.close();
    }
    const after = await cartSnapshot(admin, scope);
    expect(after.orders).toBe(before.orders);
    expect(after.allocations).toBe(before.allocations);
    expect(after.goodsAllocations).toBe(before.goodsAllocations);
    expect(after.records).toBe(before.records);
    expect(after.offerings).toEqual(before.offerings);
    expect(after.inventories).toEqual(before.inventories);
  }, 30000);

  it("TC-DI-030-013-003 [G changed between the Bind and the Execute of every Goods read]: the read is tried 3 times, then the request fails (500) and writes nothing", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const e = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const g = await seedGoods(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const scope = scopeOf(profiles, [e], [g]);
    const before = await cartSnapshot(admin, scope);
    const target = new URL(url as string);
    target.username = "app_api_runtime";
    target.password = "";
    const proxy = await startExecuteHoldProxy(target, { holdOn: /AS judged_at/, times: 3 });
    const held = new Pool({ connectionString: proxy.url, ssl: false, max: 1 });
    held.on("error", () => undefined);
    let call: Promise<Settled<PurchaseAllocationOrderCreate>> | undefined;
    try {
      call = settle(
        createEntryPurchaseRepository(held).acquirePurchaseAllocationsAndCreateOrder(
          cartInput(p.ref, [entryItem(e.ref, 1), goodsItem(g.ref, 1)]),
        ),
      );
      const ended = call.then(() => {
        throw new Error("the request ended before the next Goods read");
      });
      for (let n = 1; n <= 3; n++) {
        await Promise.race([proxy.bound(n), ended]);
        // Any committed UPDATE makes a new row version, whatever the values.
        await admin.query("UPDATE app.goods SET name = name WHERE id = $1::bigint", [g.id]);
        proxy.release();
      }
      const settled = await call;
      expect(settled.settled).toBe("error");
      expect(settled.settled === "error" ? settled.message : "").toMatch(
        /Goods sale settings kept changing/,
      );
      expect(proxy.fired()).toBe(3);
    } finally {
      proxy.release();
      await call;
      await held.end();
      await proxy.close();
    }
    const after = await cartSnapshot(admin, scope);
    expect(after.orders).toBe(before.orders);
    expect(after.allocations).toBe(before.allocations);
    expect(after.goodsAllocations).toBe(before.goodsAllocations);
    expect(after.records).toBe(before.records);
    expect(after.offerings).toEqual(before.offerings);
    expect(after.inventories).toEqual(before.inventories);
  }, 30000);
});

// ---- TC-BR-SAL-006-102 --------------------------------------------------------------------------------

describe("TC-BR-SAL-006-102 the Goods purchase limit counts the Profile's HELD and COMMITTED quantities of the Goods, nothing else (BR-SAL-006, BR-GDS-001, BR-GDS-003)", () => {
  it("TC-BR-SAL-006-102 COMMITTED counts (even when the Order and Goods Order Item were canceled later), RELEASED does not, other Goods and other Profiles do not count towards the limit but others count towards the stock", async () => {
    const { eventId, profiles } = await world(3);
    const p = P(profiles, 0);
    const rival = P(profiles, 1);
    const late = P(profiles, 2);
    // Limit 2, stock 6. P: COMMITTED 1 (Order CANCELED afterwards, Goods Order Item CANCELED) + RELEASED 5.
    const g = await seedGoods(admin, eventId, { capacity: 6, purchaseLimit: 2 });
    const elsewhere = await seedGoods(admin, eventId, { capacity: 20, purchaseLimit: 2 });
    await seedPastGoodsAllocation(admin, {
      profileId: p.id,
      goodsId: g.id,
      quantity: 1,
      allocationState: "COMMITTED",
      orderState: "CANCELED",
      itemState: "CANCELED",
    });
    await seedPastGoodsAllocation(admin, {
      profileId: p.id,
      goodsId: g.id,
      quantity: 5,
      allocationState: "RELEASED",
      orderState: "CANCELED",
    });
    // The same Profile's use of another Goods, and another Profile's HELD of this one.
    await seedPastGoodsAllocation(admin, {
      profileId: p.id,
      goodsId: elsewhere.id,
      quantity: 2,
      allocationState: "COMMITTED",
      orderState: "CONFIRMED",
    });
    await seedPastGoodsAllocation(admin, {
      profileId: rival.id,
      goodsId: g.id,
      quantity: 3,
      allocationState: "HELD",
      orderState: "PREPARED",
    });
    // Used stock of g: HELD 3 + COMMITTED 1 = 4 of 6. P's own: COMMITTED 1 (limit 2).

    // The same rows are read by the eligibility read (API-PUR-ELG-001, plan 2b TC-API-005-207 counts GOODS the same
    // way) and judged by the domain with the Goods purchase route mounted (UCR-110-004), so the answer is the stock
    // and limit judgement and not SALES_STOPPED. The two must agree at every stage of the primitive.
    const eligibility = createPurchaseEligibilityRepository(pool);
    const subjectOf = async (profileId: string) =>
      (
        await admin.query(
          "SELECT auth_subject::text AS s FROM app.business_profiles WHERE id = $1::bigint",
          [profileId],
        )
      ).rows[0].s as string;
    const judged = async (profileId: string, quantity: number) => {
      const read = await eligibility.readPurchaseTargets({
        authSubject: await subjectOf(profileId),
        entryRefs: [],
        goodsRefs: [g.ref],
        karaokeRefs: [],
      });
      if (read.status !== "ok") throw new Error(`eligibility read ${read.status}`);
      const row = P(read.goods, 0);
      if (row.inventory === null) throw new Error("inventory expected");
      const verdict = evaluatePurchaseEligibility({
        kind: "GOODS",
        requestedQuantity: quantity,
        target: {
          salesNotStarted: row.salesNotStarted,
          salesClosed: row.salesClosed,
          saleControlState: row.saleControlState,
          purchaseRouteMounted: true,
          capacity: row.inventory.saleableCapacity,
          heldQuantity: row.inventory.heldQuantity,
          committedQuantity: row.inventory.committedQuantity,
          purchaseLimit: row.purchaseLimit,
          ownHeldQuantity: row.ownHeldQuantity,
          ownCommittedQuantity: row.ownCommittedQuantity,
        },
      });
      return {
        verdict,
        own: { held: row.ownHeldQuantity, committed: row.ownCommittedQuantity },
        stock: {
          held: row.inventory.heldQuantity,
          committed: row.inventory.committedQuantity,
        },
      };
    };
    /** The primitive's answer for the same request is the eligibility's: a rejection carries its reasons. */
    const agrees = (
      outcome: PurchaseAllocationOrderCreate,
      verdict: { purchasable: boolean; reasons: readonly string[] },
    ) =>
      outcome.status === "created"
        ? verdict.purchasable
        : outcome.status === "rejected" &&
          !verdict.purchasable &&
          JSON.stringify(outcome.itemFailures.map((failure) => failure.reasons)) ===
            JSON.stringify([verdict.reasons]);

    const limited = {
      status: "rejected",
      itemFailures: [{ kind: "GOODS", targetRef: g.ref, reasons: ["PURCHASE_LIMIT_EXCEEDED"] }],
    };
    // Stage 0: own COMMITTED 1 only (the canceled one counts, the RELEASED 5 and the other Goods' 2 do not); the stock
    // is HELD 3 + COMMITTED 1 of 6.
    const before2 = await judged(p.id, 2);
    expect(before2.own).toEqual({ held: 0, committed: 1 });
    expect(before2.stock).toEqual({ held: 3, committed: 1 });
    expect(before2.verdict).toEqual({
      purchasable: false,
      reasons: ["PURCHASE_LIMIT_EXCEEDED"],
      maxPurchasableQuantity: 1,
    });
    const refusedTwo = await buy(cartInput(p.ref, [goodsItem(g.ref, 2)]));
    expect(refusedTwo).toEqual(limited);
    expect(agrees(refusedTwo, before2.verdict)).toBe(true);
    const before1 = await judged(p.id, 1);
    expect(before1.verdict).toEqual({ purchasable: true, reasons: [], maxPurchasableQuantity: 1 });
    const first = await buy(cartInput(p.ref, [goodsItem(g.ref, 1)]));
    expect(agrees(first, before1.verdict)).toBe(true);
    expect(first.status === "created" && first.order.state).toBe("PREPARED");

    // Stage 1: P holds HELD 1 + COMMITTED 1 = 2: the limit is used up although stock remains (6 - 5 = 1).
    const used = await judged(p.id, 1);
    expect(used.own).toEqual({ held: 1, committed: 1 });
    expect(used.stock).toEqual({ held: 4, committed: 1 });
    expect(used.verdict).toEqual({
      purchasable: false,
      reasons: ["PURCHASE_LIMIT_EXCEEDED"],
      maxPurchasableQuantity: 0,
    });
    const refusedAgain = await buy(cartInput(p.ref, [goodsItem(g.ref, 1)]));
    expect(refusedAgain).toEqual(limited);
    expect(agrees(refusedAgain, used.verdict)).toBe(true);

    // Stage 2: another Profile's HELD and P's new HELD use the stock: 1 remains, 2 are asked for (within the limit).
    const short = await judged(late.id, 2);
    expect(short.own).toEqual({ held: 0, committed: 0 });
    expect(short.verdict).toEqual({
      purchasable: false,
      reasons: ["INSUFFICIENT_QUANTITY"],
      maxPurchasableQuantity: 1,
    });
    const refusedShort = await buy(cartInput(late.ref, [goodsItem(g.ref, 2)]));
    expect(refusedShort).toEqual({
      status: "rejected",
      itemFailures: [{ kind: "GOODS", targetRef: g.ref, reasons: ["INSUFFICIENT_QUANTITY"] }],
    });
    expect(agrees(refusedShort, short.verdict)).toBe(true);
    // One unit is within both the stock and the limit: the read says eligible (not bought here: the counters below stay).
    const one = await judged(late.id, 1);
    expect(one.verdict).toEqual({ purchasable: true, reasons: [], maxPurchasableQuantity: 1 });
    expect(await inventoryCounters(admin, g.id)).toEqual({ held: 4, committed: 1 });
    expect(await inventoryCounters(admin, elsewhere.id)).toEqual({ held: 0, committed: 2 });
  }, 30000);
});

// ---- TC-DB-TXN-005-003 --------------------------------------------------------------------------------

const PROFILE_REF = "00000000-0000-4000-8000-0000000000d1";
const OFFERING_REF = "00000000-0000-4000-8000-0000000000d2";
const GOODS_REF = "00000000-0000-4000-8000-0000000000d3";
let fake = createFakePool();
const attempt = (input: unknown) =>
  createEntryPurchaseRepository(fake.pool).acquirePurchaseAllocationsAndCreateOrder(
    input as AcquirePurchaseAllocationInput,
  );
const valid = () => cartInput(PROFILE_REF, [goodsItem(GOODS_REF, 1)]);

describe("TC-DB-TXN-005-003 malformed input and states that cannot be written are defects: they throw before anything is written (DB-TXN-005, INV-010-09, BR-SAL-001, PAY-ORD-005..007)", () => {
  const defects: [string, unknown][] = [
    ["no Item", { ...valid(), items: [] }],
    [
      "51 Items",
      {
        ...valid(),
        items: Array.from({ length: 51 }, (_, index) =>
          index % 2 === 0 ? entryItem(randomUUID(), 1) : goodsItem(randomUUID(), 1),
        ),
      },
    ],
    [
      "a Karaoke Item",
      {
        ...valid(),
        items: [{ kind: "KARAOKE", slotRef: GOODS_REF, quantity: 1 }],
      },
    ],
    ["an Item of an unknown kind", { ...valid(), items: [{ kind: "TICKET", quantity: 1 }] }],
    [
      "a Goods Item with offeringRef instead of goodsRef",
      { ...valid(), items: [{ kind: "GOODS", offeringRef: GOODS_REF, quantity: 1 }] },
    ],
    [
      "an Entry Item with goodsRef instead of offeringRef",
      { ...valid(), items: [{ kind: "ENTRY", goodsRef: OFFERING_REF, quantity: 1 }] },
    ],
    [
      "an unknown Goods Item key (unitAmount)",
      { ...valid(), items: [{ ...goodsItem(GOODS_REF, 1), unitAmount: "1" }] },
    ],
    [
      "an unknown Goods Item key (currency)",
      { ...valid(), items: [{ ...goodsItem(GOODS_REF, 1), currency: "JPY" }] },
    ],
    ["an upper-case goods ref", { ...valid(), items: [goodsItem(GOODS_REF.toUpperCase(), 1)] }],
    ["a goods ref that is not a UUID", { ...valid(), items: [goodsItem("not-a-uuid", 1)] }],
    [
      "the same Goods twice",
      { ...valid(), items: [goodsItem(GOODS_REF, 1), goodsItem(GOODS_REF, 2)] },
    ],
    [
      "the same Offering twice",
      { ...valid(), items: [entryItem(OFFERING_REF, 1), entryItem(OFFERING_REF, 2)] },
    ],
    ["Goods quantity 0", { ...valid(), items: [goodsItem(GOODS_REF, 0)] }],
    ["Goods quantity -1", { ...valid(), items: [goodsItem(GOODS_REF, -1)] }],
    ["Goods quantity 1.5", { ...valid(), items: [goodsItem(GOODS_REF, 1.5)] }],
    ["Goods quantity 2147483648", { ...valid(), items: [goodsItem(GOODS_REF, 2147483648)] }],
    ["Goods quantity NaN", { ...valid(), items: [goodsItem(GOODS_REF, Number.NaN)] }],
    [
      "a string Goods quantity",
      { ...valid(), items: [{ ...goodsItem(GOODS_REF, 1), quantity: "2" }] },
    ],
    [
      "a Goods Item under API-PUR-ENTRY-001 (Goods are bought only through the Cart, plan Q5)",
      cartInput(PROFILE_REF, [goodsItem(GOODS_REF, 1)], { operationId: "API-PUR-ENTRY-001" }),
    ],
    [
      "an Entry and Goods Item under API-PUR-ENTRY-001",
      cartInput(PROFILE_REF, [entryItem(OFFERING_REF, 1), goodsItem(GOODS_REF, 1)], {
        operationId: "API-PUR-ENTRY-001",
      }),
    ],
    ["an unknown input key (customerProfileId)", { ...valid(), customerProfileId: "1" }],
    ["an unknown input key (price)", { ...valid(), price: 100 }],
    [
      "an operation that is not API-PUR-ENTRY-001 or API-PUR-CART-001 (API-PUR-GDS-001 is not mounted)",
      { ...valid(), idempotency: { ...valid().idempotency, operationId: "API-PUR-GDS-001" } },
    ],
    [
      "a 31-byte key digest",
      { ...valid(), idempotency: { ...valid().idempotency, keyDigest: new Uint8Array(31) } },
    ],
    ["a purchase cause key that is not a UUID", { ...valid(), purchaseCauseKey: "not-a-uuid" }],
  ];
  for (const [label, input] of defects)
    it(`TC-DB-TXN-005-003 ${label} is a RangeError and the database is not touched`, async () => {
      fake = createFakePool();
      await expect(attempt(input)).rejects.toBeInstanceOf(RangeError);
      expect(fake.connectAttempts()).toBe(0);
      expect(fake.clients).toEqual([]);
    });

  it("TC-DB-TXN-005-003 an Entry-only Cart under API-PUR-ENTRY-001 is accepted by the input check (the existing Operation of the new method)", async () => {
    fake = createFakePool();
    // The fake pool answers no query, so the call fails after the input check, at the database; what matters is that
    // it is not a RangeError and that the database was reached.
    const outcome = await attempt(
      cartInput(PROFILE_REF, [entryItem(OFFERING_REF, 1)], { operationId: "API-PUR-ENTRY-001" }),
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(outcome).not.toBeInstanceOf(RangeError);
    expect(fake.connectAttempts()).toBeGreaterThan(0);
  });

  it("TC-DB-TXN-005-003 the existing acquireEntryAllocationAndCreateOrder still refuses a Goods Item as a RangeError (its behaviour is unchanged)", async () => {
    fake = createFakePool();
    const goodsCart = cartInput(PROFILE_REF, [goodsItem(GOODS_REF, 1)]);
    await expect(
      // @ts-expect-error the existing method's input holds ENTRY Items only (its type is not widened, plan §4.1)
      createEntryPurchaseRepository(fake.pool).acquireEntryAllocationAndCreateOrder(goodsCart),
    ).rejects.toBeInstanceOf(RangeError);
    expect(fake.connectAttempts()).toBe(0);
  });

  it("TC-DB-TXN-005-003 the input type has no price, currency, Purpose or Owner field on the Cart or on a Goods Item (BR-SAL-001, checked by typecheck; a runtime value is a RangeError)", async () => {
    fake = createFakePool();
    await expect(
      attempt({
        principalProfileRef: PROFILE_REF,
        purchaseCauseKey: randomUUID(),
        items: [goodsItem(GOODS_REF, 1)],
        idempotency: valid().idempotency,
        // @ts-expect-error the input has no unit amount: the price is read from the Goods (BR-SAL-001)
        unitAmount: "1",
      } satisfies AcquirePurchaseAllocationInput),
    ).rejects.toBeInstanceOf(RangeError);
    await expect(
      attempt({
        principalProfileRef: PROFILE_REF,
        purchaseCauseKey: randomUUID(),
        items: [
          {
            kind: "GOODS",
            goodsRef: GOODS_REF,
            quantity: 1,
            // @ts-expect-error a Goods Item has no currency: it comes from the Goods (PAY-ORD-006)
            currency: "JPY",
          },
        ],
        idempotency: valid().idempotency,
      } satisfies AcquirePurchaseAllocationInput),
    ).rejects.toBeInstanceOf(RangeError);
    await expect(
      attempt({
        principalProfileRef: PROFILE_REF,
        purchaseCauseKey: randomUUID(),
        items: [goodsItem(GOODS_REF, 1)],
        idempotency: valid().idempotency,
        // @ts-expect-error the input has no Purpose: it is derived from the Items (BR-ORD-013)
        purpose: "GOODS_PURCHASE",
      } satisfies AcquirePurchaseAllocationInput),
    ).rejects.toBeInstanceOf(RangeError);
    expect(fake.connectAttempts()).toBe(0);
  });

  it("TC-DB-TXN-005-003 the same UUID as an Entry Offering and as a Goods is two Items, not a duplicate: it is created", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const shared = randomUUID();
    const e = await seedOffering(admin, eventId, {
      ref: shared,
      unitAmount: 3000,
      capacity: 10,
      purchaseLimit: 5,
    });
    const g = await seedGoods(admin, eventId, {
      ref: shared,
      unitAmount: 700,
      capacity: 10,
      purchaseLimit: 5,
    });
    const order = await bought(cartInput(p.ref, [entryItem(shared, 1), goodsItem(shared, 2)]));
    expect(order).toMatchObject({ purpose: MIXED_PURPOSE, totalAmount: "4400" });
    const seen = await observeCart(admin, order.orderRef, p.id);
    expect(seen.items.map((item) => [item.line_no, item.entry_offering_id, item.goods_id])).toEqual(
      [
        [1, e.id, null],
        [2, null, g.id],
      ],
    );
    expect(await offeringCounters(admin, e.id)).toEqual({ held: 1, committed: 0 });
    expect(await inventoryCounters(admin, g.id)).toEqual({ held: 2, committed: 0 });
  }, 30000);

  it("TC-DB-TXN-005-003 a Principal Profile that does not exist throws and writes nothing", async () => {
    const { eventId } = await world(0);
    const g = await seedGoods(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const scope = scopeOf([], [], [g]);
    const before = await cartSnapshot(admin, scope);
    await expect(buy(cartInput(randomUUID(), [goodsItem(g.ref, 1)]))).rejects.toThrow(
      /Business Profile not found/,
    );
    expect(await cartSnapshot(admin, scope)).toEqual(before);
  }, 30000);

  it("TC-DB-TXN-005-003 an Entry and a Goods of different currencies, and two Goods of different currencies, throw before any write (PAY-ORD-006, plan Q4)", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const jpyEntry = await seedOffering(admin, eventId, {
      currency: "JPY",
      capacity: 10,
      purchaseLimit: 5,
    });
    const jpyGoods = await seedGoods(admin, eventId, { currency: "JPY", purchaseLimit: 5 });
    const usdGoods = await seedGoods(admin, eventId, { currency: "USD", purchaseLimit: 5 });
    const scope = scopeOf(profiles, [jpyEntry], [jpyGoods, usdGoods]);
    const before = await cartSnapshot(admin, scope);
    await expect(
      buy(cartInput(p.ref, [entryItem(jpyEntry.ref, 1), goodsItem(usdGoods.ref, 1)])),
    ).rejects.toThrow(/An Order has one currency/);
    await expect(
      buy(cartInput(p.ref, [goodsItem(jpyGoods.ref, 1), goodsItem(usdGoods.ref, 1)])),
    ).rejects.toThrow(/An Order has one currency/);
    expect(await cartSnapshot(admin, scope)).toEqual(before);
  }, 30000);

  // UCR-030-006 (SPEC-030 BR-SAL-011, SPEC-110 section 28): see TC-DB-TXN-005-002 in l1-2c-entry-purchase-repository.test.ts.
  // The Cart form answers an over-limit total with the status total_over_limit and writes nothing.
  it("TC-DB-TXN-005-003 a total above 99,999,999 (a Goods unit price of 50,000,000 x 2) is total_over_limit before any write: it does not throw, and nothing remains (PAY-ORD-007, DB-MNY-001, UCR-030-006)", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const g = await seedGoods(admin, eventId, {
      unitAmount: 50_000_000,
      capacity: 10,
      purchaseLimit: 5,
    });
    const scope = scopeOf(profiles, [], [g]);
    const before = await cartSnapshot(admin, scope);
    const result = await buy(cartInput(p.ref, [goodsItem(g.ref, 2)]));
    expect((result as { status: string }).status).toBe("total_over_limit");
    expect(await cartSnapshot(admin, scope)).toEqual(before);
  }, 30000);

  it("TC-DB-TXN-005-003 a Goods without an Inventory row (a DB-GDS-001 violation) throws before any write: it is not rejected, not sold out and not unavailable, and its message names the Inventory (plan Q7)", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const g = await seedGoods(admin, eventId, { inventory: false, purchaseLimit: 5 });
    const scope = scopeOf(profiles, [], [g]);
    const before = await cartSnapshot(admin, scope);
    const refusal = await buy(cartInput(p.ref, [goodsItem(g.ref, 1)])).then(
      (value) => ({ value }),
      (error: Error & { code?: string; constraint?: string }) => ({ error }),
    );
    expect(refusal, "a defect is thrown, never answered").toHaveProperty("error");
    const error = (refusal as { error: Error & { code?: string } }).error;
    expect(error).not.toBeInstanceOf(RangeError);
    expect(error.code, "it comes from the function, not from the database").toBeUndefined();
    expect(error.message).toMatch(/inventory/i);
    expect(error.message, "distinct from the currency, name and amount defects").not.toMatch(
      /one currency|name|amount/i,
    );
    expect(await cartSnapshot(admin, scope)).toEqual(before);
  }, 30000);
});

// ---- TC-DB-TXN-002-002 --------------------------------------------------------------------------------

describe("TC-DB-TXN-002-002 a failure in the middle leaves nothing behind, and a CHECK violation is a defect, not a sold-out answer (DB-TXN-002, DB-GDS-003, DI-030-006, REL-DB-002, TST-DB-005)", () => {
  it("TC-DB-TXN-002-002 FP.DB.INSIDE_STATEMENT: the second Goods Allocation INSERT of [G1, E1, G2] fails with P0001 after the Order, Items, counters, Entry Allocation and record were written: it throws and none of them remains", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const e1 = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const g1 = await seedGoods(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const g2 = await seedGoods(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const scope = scopeOf(profiles, [e1], [g1, g2]);
    const before = await cartSnapshot(admin, scope);
    const input = cartInput(p.ref, [
      goodsItem(g1.ref, 1),
      entryItem(e1.ref, 2),
      goodsItem(g2.ref, 3),
    ]);
    const fault = await installSecondGoodsAllocationFault(admin);
    try {
      await expect(buy(input)).rejects.toMatchObject({ code: "P0001" });
      expect(await fault.raised(), "the fault fired once (P0001 is not retried)").toBe(1);
    } finally {
      await fault.remove();
    }
    expect(await cartSnapshot(admin, scope)).toEqual(before);
    // The same request is not poisoned by the failure.
    const order = await bought(input);
    expect(order.state).toBe("PREPARED");
    const after = await cartSnapshot(admin, scope);
    expect(after).toMatchObject({
      orders: 1,
      orderItems: 3,
      allocations: 1,
      goodsOrderItems: 2,
      goodsAllocations: 2,
      records: 1,
    });
  }, 30000);

  it("TC-DB-TXN-002-002 an Inventory that violates ck_goods_inventory_capacity (23514) is thrown once, never answered as rejected or SOLD_OUT, and leaves nothing", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const e1 = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const g = await seedGoods(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const scope = scopeOf(profiles, [e1], [g]);
    const before = await cartSnapshot(admin, scope);
    const input = cartInput(p.ref, [entryItem(e1.ref, 1), goodsItem(g.ref, 2)]);
    const fault = await installInventoryCapacityOverrunFault(admin);
    try {
      const outcome = await buy(input).then(
        (value) => ({ value }),
        (error: { code?: string; constraint?: string }) => ({ error }),
      );
      expect(outcome).toHaveProperty("error");
      expect((outcome as { error: { code?: string } }).error).toMatchObject({
        code: "23514",
        constraint: "ck_goods_inventory_capacity",
      });
      expect(await fault.raised(), "23514 is not retried: the fault fired once").toBe(1);
    } finally {
      await fault.remove();
    }
    expect(await cartSnapshot(admin, scope)).toEqual(before);
    // With the fault removed, buying again succeeds, and each counter rose once.
    const order = await bought(input);
    expect(order.state).toBe("PREPARED");
    expect(await inventoryCounters(admin, g.id)).toEqual({ held: 2, committed: 0 });
    expect(await offeringCounters(admin, e1.id)).toEqual({ held: 1, committed: 0 });
  }, 30000);
});

// ---- TC-REL-DB-003-002 --------------------------------------------------------------------------------

describe("TC-REL-DB-003-002 a serialization failure is retried by re-running the whole callback and never counts twice (REL-DB-001, REL-DB-003, BR-SAL-007, BR-GDS-003, DI-030-012)", () => {
  it("TC-REL-DB-003-002 the first Goods Allocation INSERT (after the Entry and Inventory counter UPDATEs) of [E1, G1] fails with 40001: one retry is observed under the new query_name, one Order exists, and each counter rose once", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const e1 = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const g = await seedGoods(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const scope = scopeOf(profiles, [e1], [g]);
    events.length = 0;
    const fault = await installGoodsSerializationFailureOnce(admin);
    let result: PurchaseAllocationOrderCreate;
    try {
      result = await buy(cartInput(p.ref, [entryItem(e1.ref, 2), goodsItem(g.ref, 3)]));
      expect(await fault.raised(), "the failure was injected exactly once").toBe(1);
      expect(
        await fault.observedHeld(),
        "the failure came after the counter UPDATE: the failed attempt had already raised the Inventory by 3",
      ).toBe(3);
    } finally {
      await fault.remove();
    }
    expect(result.status).toBe("created");
    const after = await cartSnapshot(admin, scope);
    expect(after).toMatchObject({
      orders: 1,
      orderItems: 2,
      allocations: 1,
      goodsOrderItems: 1,
      goodsAllocations: 1,
      records: 1,
    });
    expect(after.offerings[0]).toMatchObject({ held: 2, committed: 0 });
    expect(after.inventories[0]).toMatchObject({ held: 3, committed: 0 });
    const retries = events.filter(
      (event) =>
        event.event_name === "db.transaction.retry_scheduled" &&
        (event as { sqlstate?: string }).sqlstate === "40001" &&
        event.query_name === QUERY_NAME,
    );
    expect(retries).toHaveLength(1);
  }, 30000);
});

// ---- TC-API-IDM-006-003 -------------------------------------------------------------------------------

describe("TC-API-IDM-006-003 the same key and content replay the first Order; the same key with other content is reused, for a Goods Cart and a mixed Cart (API-IDM-005..007, TST-IDM-005, INV-010-10)", () => {
  for (const kind of ["goods", "mixed"] as const)
    it(`TC-API-IDM-006-003 ${kind}: replay returns the same Order in its current state and writes nothing; reused writes nothing`, async () => {
      const { eventId, profiles } = await world();
      const p = P(profiles, 0);
      const e = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
      const g = await seedGoods(admin, eventId, { capacity: 10, purchaseLimit: 5 });
      const scope = scopeOf(profiles, [e], [g]);
      const items =
        kind === "goods" ? [goodsItem(g.ref, 2)] : [entryItem(e.ref, 1), goodsItem(g.ref, 2)];
      const input = cartInput(p.ref, items, {
        key: `synthetic-key-replay-${kind}`,
        request: `synthetic-request-replay-${kind}`,
      });
      const first = await bought(input);
      expect(first.purpose).toBe(kind === "goods" ? GOODS_PURPOSE : MIXED_PURPOSE);
      const afterFirst = await cartSnapshot(admin, scope);

      // The Order moved on before the retry: the replay shows its current state (API-IDM-007).
      await admin.query(
        "UPDATE app.orders SET state = 'AWAITING_PAYMENT' WHERE public_ref = $1::uuid",
        [first.orderRef],
      );
      const replay = await buy(input);
      expect(replay).toEqual({
        status: "replay",
        order: { ...first, state: "AWAITING_PAYMENT" },
      });
      expect(await cartSnapshot(admin, scope)).toEqual(afterFirst);

      const reused = await buy({
        ...input,
        idempotency: { ...input.idempotency, requestDigest: digestOf("synthetic-other-content") },
      });
      expect(reused).toEqual({ status: "reused" });
      expect(await cartSnapshot(admin, scope)).toEqual(afterFirst);
    }, 30000);
});

// ---- TC-API-IDM-010-003 -------------------------------------------------------------------------------

describe("TC-API-IDM-010-003 the replay record is auxiliary: the purchase cause key alone converges on the one Order, and the Items are matched by kind and reference (API-IDM-001, API-IDM-010, TST-IDM-008, INV-010-10)", () => {
  it("TC-API-IDM-010-003 with the record deleted, the same key, content and cause key of a mixed Cart return the same Order as existing, rewrite the record and add no row", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const e = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const g = await seedGoods(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const scope = scopeOf(profiles, [e], [g]);
    const input = cartInput(p.ref, [entryItem(e.ref, 1), goodsItem(g.ref, 2)]);
    const first = await bought(input);
    const afterFirst = await cartSnapshot(admin, scope);
    await admin.query(
      "DELETE FROM app.idempotency_records WHERE principal_profile_id = $1::bigint",
      [p.id],
    );

    expect(await buy(input)).toEqual({ status: "existing", order: first });
    const after = await cartSnapshot(admin, scope);
    expect(after.orders).toBe(afterFirst.orders);
    expect(after.orderItems).toBe(afterFirst.orderItems);
    expect(after.allocations).toBe(afterFirst.allocations);
    expect(after.goodsOrderItems).toBe(afterFirst.goodsOrderItems);
    expect(after.goodsAllocations).toBe(afterFirst.goodsAllocations);
    expect(after.offerings).toEqual(afterFirst.offerings);
    expect(after.inventories).toEqual(afterFirst.inventories);
    expect(after.records, "the record is written again").toBe(1);
    expect((await observeCart(admin, first.orderRef, p.id)).records).toEqual([
      expect.objectContaining({ result_ref_type: "ORDER", result_refs: [first.orderRef] }),
    ]);
  }, 30000);

  it("TC-API-IDM-010-003 the cause key of an Order of [E1, G1] sent with [E1, G2] is a defect: it throws and writes nothing", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const e = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const g1 = await seedGoods(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const g2 = await seedGoods(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const scope = scopeOf(profiles, [e], [g1, g2]);
    const first = cartInput(p.ref, [entryItem(e.ref, 1), goodsItem(g1.ref, 1)]);
    await bought(first);
    const before = await cartSnapshot(admin, scope);
    await expect(
      buy(
        cartInput(p.ref, [entryItem(e.ref, 1), goodsItem(g2.ref, 1)], {
          cause: first.purchaseCauseKey,
        }),
      ),
    ).rejects.toThrow(/Purchase cause key of another set of Items/);
    // Another quantity of the same Goods is another set of Items too.
    await expect(
      buy(
        cartInput(p.ref, [entryItem(e.ref, 1), goodsItem(g1.ref, 2)], {
          cause: first.purchaseCauseKey,
        }),
      ),
    ).rejects.toThrow(/Purchase cause key of another set of Items/);
    expect(await cartSnapshot(admin, scope)).toEqual(before);
  }, 30000);

  it("TC-API-IDM-010-003 the same UUID U as an Entry Offering and as a Goods: an Order of [ENTRY U x 1] is not the Order of [GOODS U x 1] (a different kind is a different Item), so it throws and writes nothing", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const shared = randomUUID();
    const e = await seedOffering(admin, eventId, {
      ref: shared,
      capacity: 10,
      purchaseLimit: 5,
    });
    const g = await seedGoods(admin, eventId, { ref: shared, capacity: 10, purchaseLimit: 5 });
    const scope = scopeOf(profiles, [e], [g]);
    const first = cartInput(p.ref, [entryItem(shared, 1)]);
    await bought(first);
    const before = await cartSnapshot(admin, scope);
    await expect(
      buy(cartInput(p.ref, [goodsItem(shared, 1)], { cause: first.purchaseCauseKey })),
    ).rejects.toThrow(/Purchase cause key of another set of Items/);
    expect(await cartSnapshot(admin, scope)).toEqual(before);
  }, 30000);
});

// ---- TC-API-IDM-004-004 -------------------------------------------------------------------------------

describe("TC-API-IDM-004-004 a lost COMMIT acknowledgement of a mixed Cart is commit_unknown, and the same request then converges (REL-DB-006, API-IDM-004, SPEC-110 §51, FP.DB.AFTER_COMMIT_SENT_BEFORE_ACK)", () => {
  it("TC-API-IDM-004-004 drop_ack: commit_unknown, the Order, the Goods Order Item and both Allocations are in the database, and the same key replays it (drop_request is shown by TC-API-IDM-004-003 for the shared outer handling)", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const e = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const g = await seedGoods(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const scope = scopeOf(profiles, [e], [g]);
    const input = cartInput(p.ref, [entryItem(e.ref, 1), goodsItem(g.ref, 2)]);
    const target = new URL(url as string);
    target.username = "app_api_runtime";
    target.password = "";
    const proxy = await startCommitAcknowledgementDropProxy(target, { mode: "drop_ack" });
    const lossy = new Pool({ connectionString: proxy.url, ssl: false, max: 1 });
    lossy.on("error", () => undefined);
    try {
      expect(
        await createEntryPurchaseRepository(lossy).acquirePurchaseAllocationsAndCreateOrder(input),
      ).toEqual({ status: "commit_unknown" });
      expect(proxy.didDrop()).toBe(true);
    } finally {
      await lossy.end();
      await proxy.close();
    }
    const committed = await cartSnapshot(admin, scope);
    expect(committed).toMatchObject({
      orders: 1,
      orderItems: 2,
      allocations: 1,
      goodsOrderItems: 1,
      goodsAllocations: 1,
      records: 1,
    });
    expect(committed.offerings[0]).toMatchObject({ held: 1 });
    expect(committed.inventories[0]).toMatchObject({ held: 2 });
    const replay = await buy(input);
    expect(replay.status).toBe("replay");
    expect(await cartSnapshot(admin, scope)).toEqual(committed);
  }, 60000);
});

// ---- TC-REL-DB-009-005 --------------------------------------------------------------------------------

describe("TC-REL-DB-009-005 a database that cannot be reached is unavailable, not a sold-out or a rejected answer (REL-DB-009, SPEC-110 §51)", () => {
  it("TC-REL-DB-009-005 a closed port answers unavailable for a Goods Cart", async () => {
    const free = createServer();
    await new Promise<void>((resolve) => free.listen(0, "127.0.0.1", resolve));
    const { port } = free.address() as AddressInfo;
    await new Promise<void>((resolve) => free.close(() => resolve()));
    const dead = new Pool({
      host: "127.0.0.1",
      port,
      user: "app_api_runtime",
      database: "unreachable",
      max: 1,
      connectionTimeoutMillis: 2000,
    });
    dead.on("error", () => undefined);
    try {
      expect(
        await createEntryPurchaseRepository(dead).acquirePurchaseAllocationsAndCreateOrder(
          cartInput(randomUUID(), [goodsItem(randomUUID(), 1)]),
        ),
      ).toEqual({ status: "unavailable" });
    } finally {
      await dead.end();
    }
  }, 30000);
});
