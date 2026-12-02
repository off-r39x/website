// PR-L1-2e-2 C1 (G3 DB, real PostgreSQL 17): releaseOrderResources(), the one transaction that returns the HELD
// Entry and Goods Allocations of an unpaid Order to RELEASED, lowers the Offering and Inventory counters once, and moves
// the Order to a terminal state (CANCELED / EXPIRED / PAYMENT_FAILED), with the replay record, together or not at all
// (SPEC-100 §16-§18, §38-§40, §46-§49, SPEC-110 API-ORD-002, SPEC-030 §11.4-§11.8, SPEC-070 PAY-FLR-001..004,
// PAY-CHK-013). Plan: ref/planning/20261201-l1-2e-order-read-cancel.md "B" and "Test plan 2e-2".
//
// The function runs as app_api_runtime over verified TLS (the privileges of migration 0013 and 0003/0011); every parent
// row is created, and every result is read back, on the administrator connection (TST-CON "fresh connection"). Goods
// Orders are written by the administrator because PR-L1-2c-2 (the purchase side of Goods) is a separate PR (plan O-4).
// Each test creates its own Event, Offerings, Goods and Profiles and compares only the rows it owns. Faults are
// triggers of the test database (tests/harness/db/order-release-faults.ts); the concurrency cases are in
// l1-2e2-order-release-concurrency.test.ts. Needs TEST_DATABASE_URL and TEST_DATABASE_CA and fails (it does not skip)
// without them. Synthetic data only. Written before the implementation: until
// packages/db/src/transactions/order-release.ts exists (and is exported from packages/db/src/index.ts), every case fails
// because the function is missing.
//
// Deviation from the plan, on purpose: step 14 of B-2 (Goods Order Item PENDING_PAYMENT -> CANCELED) is NOT implemented
// and not tested. UCR-030-003 (plan U-3) is not in the Canonical Owner's body and app_api_runtime has no UPDATE on
// goods_order_items. These cases assert that a Goods Order Item keeps its state and updated_at; U-3's decision revises that.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { createServer } from "node:net";
import type { LogEvent } from "@off-r39x/observability";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createOrderReleaseRepository,
  type ReleaseOrderResourcesResult,
} from "../../packages/db/src/index.ts";
import { observeDatabase } from "../../packages/db/src/observability.ts";
import { startCommitAcknowledgementDropProxy } from "../harness/db/commit-proxy.ts";
import { createFakePool } from "../harness/db/fake-pool.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import {
  installOrderCanceledUpdateFault,
  installSecondGoodsAllocationReleaseFault,
  installSerializationFailureAfterCounterOnce,
} from "../harness/db/order-release-faults.ts";
import {
  counterMismatches,
  customerCancel,
  dbNow,
  digestOf,
  hex,
  observeWorld,
  type ReleaseInputLike,
  type ReleaseWorld,
  type Row,
  runtimePool,
  scopeOf,
  seedEvent,
  seedGoods,
  seedOffering,
  seedOrder,
  seedProfiles,
  systemExpiry,
  wireTime,
} from "../harness/db/order-release-fixtures.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

const QUERY_NAME = "orders.release_resources";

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

const release = (input: ReleaseInputLike, on: Pool = pool): Promise<ReleaseOrderResourcesResult> =>
  createOrderReleaseRepository(on).releaseOrderResources(input);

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
const rowOf = (rows: readonly Row[], key: string, value: string): Row => {
  const found = rows.find((row) => row[key] === value);
  if (found === undefined) throw new Error(`row ${key}=${value} missing`);
  return found;
};
const withoutRecords = (state: ReleaseWorld): ReleaseWorld => ({ ...state, records: [] });
/** A rejection that is the function's own refusal (or the database's), not "the function is missing". */
const refusal = async (promise: Promise<unknown>): Promise<Error & { code?: string }> => {
  const error = await promise.then(
    () => undefined,
    (thrown: Error & { code?: string }) => thrown,
  );
  expect(error, "the call must throw").toBeInstanceOf(Error);
  expect(error, "not a missing function").not.toBeInstanceOf(TypeError);
  return error as Error & { code?: string };
};

/**
 * What a release writes, seen from the administrator: the Order is `terminal`, stamped with the transaction time (within
 * [t0, t1] on the database clock), and every HELD Allocation the Order had is RELEASED with that same time. Rows that
 * were not HELD, and every column a release does not own, are unchanged.
 */
function expectReleaseWrites(
  before: ReleaseWorld,
  after: ReleaseWorld,
  orderId: string,
  terminal: "CANCELED" | "EXPIRED" | "PAYMENT_FAILED",
  bracket: { t0: Date; t1: Date },
): { terminalAt: string } {
  const was = rowOf(before.orders, "id", orderId);
  const now = rowOf(after.orders, "id", orderId);
  const terminalAt = now.terminal_at as string;
  expect(now.state).toBe(terminal);
  expect(terminalAt, "terminal_at is the transaction's time (DB-TIM-003)").toBeTruthy();
  expect(now.terminal_ms as number).toBeGreaterThanOrEqual(bracket.t0.getTime());
  expect(now.terminal_ms as number).toBeLessThanOrEqual(bracket.t1.getTime() + 1);
  expect(now.updated_at, "updated_at is the transaction's time").toBe(terminalAt);
  expect(now.confirmed_at, "a release never confirms").toBeNull();
  // DB-ORD-001: state and its times only. Owner, Purpose, currency, total and creation time stay.
  expect({ ...now, state: "-", terminal_at: "-", terminal_ms: 0, updated_at: "-" }).toEqual({
    ...was,
    state: "-",
    terminal_at: "-",
    terminal_ms: 0,
    updated_at: "-",
  });
  expect(after.items, "Order Items are not touched").toEqual(before.items);
  for (const kind of ["entryAllocations", "goodsAllocations"] as const) {
    for (const allocation of before[kind]) {
      const next = rowOf(after[kind], "id", allocation.id as string);
      if (allocation.order_id === orderId && allocation.state === "HELD") {
        expect(next).toEqual({ ...allocation, state: "RELEASED", released_at: terminalAt });
      } else
        expect(
          next,
          "an Allocation that was not HELD, or is not this Order's, is not touched",
        ).toEqual(allocation);
    }
  }
  expect(after.auditEvents, "a release writes no audit event").toBe(before.auditEvents);
  expect(after.notificationRequests, "a release enqueues nothing").toBe(
    before.notificationRequests,
  );
  expect(after.attempts, "Checkout Attempts are not touched").toEqual(before.attempts);
  expect(after.bindings, "Payment Bindings are not touched (plan O-6)").toEqual(before.bindings);
  // Deviation from the plan: U-3 (UCR-030-003) is not decided, so the Goods Order Item keeps its state (B-2 step 14).
  expect(after.goodsOrderItems, "Goods Order Items are not touched until U-3 is decided").toEqual(
    before.goodsOrderItems,
  );
  return { terminalAt };
}

const counters = (state: ReleaseWorld, kind: "offerings" | "inventories", id: string) => {
  const row = rowOf(state[kind], kind === "offerings" ? "id" : "goods_id", id);
  return { held: Number(row.held), committed: Number(row.committed) };
};

// ---- TC-DB-ENT-001-002 --------------------------------------------------------------------------------

describe("TC-DB-ENT-001-002 releasing an Entry Order: HELD -> RELEASED, each counter lowered once, the Order CANCELED, all in one transaction (DB-ENT-001, DB-ENT-002, BR-ORD-009, PAY-FLR-004, DB-ORD-001, API-IDM-004)", () => {
  it("TC-DB-ENT-001-002 two Offerings in one Order: released (2 Entry Allocations), counters lowered by exactly the quantities, other rows untouched, the record names the Order", async () => {
    const { eventId, profiles } = await world(2);
    const p = P(profiles, 0);
    const other = P(profiles, 1);
    const o1 = await seedOffering(admin, eventId, {
      capacity: 20,
      purchaseLimit: 9,
      unitAmount: 3000,
    });
    const o2 = await seedOffering(admin, eventId, {
      capacity: 20,
      purchaseLimit: 9,
      unitAmount: 2000,
    });
    const untouched = await seedOffering(admin, eventId, { capacity: 20 });
    const order = await seedOrder(admin, {
      profile: p,
      entry: [
        { offering: o1, quantity: 2 },
        { offering: o2, quantity: 3 },
      ],
    });
    // A neighbour holds 4 of o1: the counter must fall by 2 (this Order), not to 0.
    const neighbour = await seedOrder(admin, {
      profile: other,
      entry: [{ offering: o1, quantity: 4 }],
    });
    const scope = scopeOf([order, neighbour], { offerings: [untouched] });
    const before = await observeWorld(admin, scope);
    expect(counters(before, "offerings", o1.id)).toEqual({ held: 6, committed: 0 });
    const input = customerCancel(order, { key: "synthetic-key-1", request: "synthetic-request-1" });

    const t0 = await dbNow(admin);
    const result = await release(input);
    const t1 = await dbNow(admin);

    const after = await observeWorld(admin, scope);
    const { terminalAt } = expectReleaseWrites(before, after, order.id, "CANCELED", { t0, t1 });
    expect(result).toEqual({
      status: "released",
      order: {
        orderRef: order.ref,
        purpose: "ENTRY_TICKET_PURCHASE",
        state: "CANCELED",
        currency: "JPY",
        totalAmount: "12000",
        terminalAt: await wireTime(admin, order.id),
      },
      released: { entryAllocations: 2, goodsAllocations: 0 },
    });
    expect(after.entryAllocations.filter((row) => row.order_id === order.id)).toHaveLength(2);
    for (const row of after.entryAllocations.filter((r) => r.order_id === order.id)) {
      expect(row).toMatchObject({ state: "RELEASED", released_at: terminalAt, committed_at: null });
    }
    expect(counters(after, "offerings", o1.id)).toEqual({ held: 4, committed: 0 });
    expect(counters(after, "offerings", o2.id)).toEqual({ held: 0, committed: 0 });
    expect(rowOf(after.offerings, "id", o1.id).updated_at).toBe(terminalAt);
    expect(rowOf(after.offerings, "id", o2.id).updated_at).toBe(terminalAt);
    // Untouched: the other Offering and the neighbour's Order and Allocation.
    expect(rowOf(after.offerings, "id", untouched.id)).toEqual(
      rowOf(before.offerings, "id", untouched.id),
    );
    expect(rowOf(after.orders, "id", neighbour.id)).toEqual(
      rowOf(before.orders, "id", neighbour.id),
    );
    expect(after.entryAllocations.filter((row) => row.order_id === neighbour.id)).toEqual(
      before.entryAllocations.filter((row) => row.order_id === neighbour.id),
    );
    expect(after.records).toEqual([
      {
        principal: p.id,
        operation_id: "API-ORD-002",
        key_digest: hex(input.idempotency?.keyDigest ?? new Uint8Array()),
        request_digest: hex(input.idempotency?.requestDigest ?? new Uint8Array()),
        result_ref_type: "ORDER",
        result_refs: [order.ref],
        created_at: expect.any(String),
      },
    ]);
    expect(await counterMismatches(admin, scope)).toEqual([]);
  }, 30000);
});

// ---- TC-API-004-003 -----------------------------------------------------------------------------------

describe("TC-API-004-003 a composite Order is released as a whole: every HELD Entry and Goods Allocation, every counter once, and a failure in the middle leaves nothing (BR-ORD-016, DI-030-013, PAY-CFM-013, DB-TXN-002, DB-TXN-005, FR-CRT-010)", () => {
  it("TC-API-004-003 Entry 2 Items + Goods 2 Items: a fault on the second Goods Allocation throws and nothing remains; without the fault it releases once; a third call changes nothing", async () => {
    const { eventId, profiles } = await world(2);
    const p = P(profiles, 0);
    const other = P(profiles, 1);
    const o1 = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const o2 = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const g1 = await seedGoods(admin, eventId, { capacity: 20 });
    const g2 = await seedGoods(admin, eventId, { capacity: 20 });
    const order = await seedOrder(admin, {
      profile: p,
      entry: [
        { offering: o1, quantity: 1 },
        { offering: o2, quantity: 2 },
      ],
      goods: [
        { goods: g1, quantity: 1 },
        { goods: g2, quantity: 3 },
      ],
    });
    const neighbour = await seedOrder(admin, {
      profile: other,
      entry: [{ offering: o1, quantity: 2 }],
      goods: [
        { goods: g1, quantity: 2 },
        { goods: g2, quantity: 1 },
      ],
    });
    const scope = scopeOf([order, neighbour]);
    const before = await observeWorld(admin, scope);
    expect(before.orders.find((row) => row.id === order.id)?.purpose).toBe("ENTRY_GOODS_PURCHASE");
    expect(counters(before, "offerings", o1.id).held).toBe(3);
    expect(counters(before, "inventories", g2.id).held).toBe(4);
    const input = customerCancel(order);

    // The failure comes after the Entry Allocations and their counters were written (FP.DB.INSIDE_STATEMENT).
    const fault = await installSecondGoodsAllocationReleaseFault(admin);
    try {
      const error = await refusal(release(input));
      expect(error.code).toBe("P0001");
      expect(await fault.raised(), "the fault fired once and was not retried").toBe(1);
    } finally {
      await fault.remove();
    }
    expect(
      await observeWorld(admin, scope),
      "Allocations, counters, Order and record are all as before",
    ).toEqual(before);

    const t0 = await dbNow(admin);
    const result = await release(input);
    const t1 = await dbNow(admin);
    expect(result).toMatchObject({
      status: "released",
      order: {
        purpose: "ENTRY_GOODS_PURCHASE",
        state: "CANCELED",
        totalAmount: expect.any(String),
      },
      released: { entryAllocations: 2, goodsAllocations: 2 },
    });
    const released = await observeWorld(admin, scope);
    expectReleaseWrites(before, released, order.id, "CANCELED", { t0, t1 });
    expect(counters(released, "offerings", o1.id)).toEqual({ held: 2, committed: 0 });
    expect(counters(released, "offerings", o2.id)).toEqual({ held: 0, committed: 0 });
    expect(counters(released, "inventories", g1.id)).toEqual({ held: 2, committed: 0 });
    expect(counters(released, "inventories", g2.id)).toEqual({ held: 1, committed: 0 });
    expect(released.records).toHaveLength(1);
    expect(await counterMismatches(admin, scope)).toEqual([]);

    // A later call (another key) finds the Order already CANCELED and changes no row and no counter.
    const again = await release(customerCancel(order));
    expect(again.status).toBe("already_released");
    expect(withoutRecords(await observeWorld(admin, scope))).toEqual(withoutRecords(released));
  }, 30000);
});

// ---- TC-DB-GDS-004-002 --------------------------------------------------------------------------------

describe("TC-DB-GDS-004-002 releasing a Goods Order lowers held_quantity of the Inventory only (DB-GDS-003, DB-GDS-004, BR-GDS-006, DI-030-006)", () => {
  it("TC-DB-GDS-004-002 a Goods-only Order: the Goods Allocation is RELEASED, held falls by the quantity, committed and saleable_capacity do not move", async () => {
    const { eventId, profiles } = await world(3);
    const p = P(profiles, 0);
    const g1 = await seedGoods(admin, eventId, { capacity: 20 });
    const g2 = await seedGoods(admin, eventId, { capacity: 20 });
    const order = await seedOrder(admin, { profile: p, goods: [{ goods: g1, quantity: 3 }] });
    const neighbour = await seedOrder(admin, {
      profile: P(profiles, 1),
      goods: [{ goods: g1, quantity: 2 }],
    });
    // Another Order of g2 is already COMMITTED: its counters are not this Order's.
    const sold = await seedOrder(admin, {
      profile: P(profiles, 2),
      state: "CONFIRMED",
      goods: [{ goods: g2, quantity: 4 }],
    });
    const scope = scopeOf([order, neighbour, sold]);
    const before = await observeWorld(admin, scope);
    expect(counters(before, "inventories", g1.id)).toEqual({ held: 5, committed: 0 });

    const t0 = await dbNow(admin);
    const result = await release(customerCancel(order));
    const t1 = await dbNow(admin);

    expect(result).toMatchObject({
      status: "released",
      order: { purpose: "GOODS_PURCHASE", state: "CANCELED" },
      released: { entryAllocations: 0, goodsAllocations: 1 },
    });
    const after = await observeWorld(admin, scope);
    const { terminalAt } = expectReleaseWrites(before, after, order.id, "CANCELED", { t0, t1 });
    expect(counters(after, "inventories", g1.id)).toEqual({ held: 2, committed: 0 });
    const inventory = rowOf(after.inventories, "goods_id", g1.id);
    expect(inventory).toMatchObject({ capacity: 20, updated_at: terminalAt });
    expect(rowOf(after.inventories, "goods_id", g2.id)).toEqual(
      rowOf(before.inventories, "goods_id", g2.id),
    );
    expect(counters(after, "inventories", g2.id)).toEqual({ held: 0, committed: 4 });
    expect(await counterMismatches(admin, scope)).toEqual([]);
  }, 30000);
});

// ---- TC-REL-GDS-002-001 -------------------------------------------------------------------------------

describe("TC-REL-GDS-002-001 only the HELD Allocations move the counters: an Allocation that is already RELEASED is not released again, and a terminal Order is not released twice (REL-GDS-002, REL-GDS-004, DB-ENT-001)", () => {
  it("TC-REL-GDS-002-001 one of two Allocations already RELEASED by the administrator: the counter falls only for the other, and the released one keeps its time", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const o1 = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const o2 = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const order = await seedOrder(admin, {
      profile: p,
      entry: [
        { offering: o1, quantity: 1, allocation: "RELEASED" },
        { offering: o2, quantity: 2 },
      ],
    });
    const scope = scopeOf([order]);
    const before = await observeWorld(admin, scope);
    const t0 = await dbNow(admin);
    const result = await release(customerCancel(order));
    const t1 = await dbNow(admin);
    expect(result).toMatchObject({ status: "released", released: { entryAllocations: 1 } });
    const after = await observeWorld(admin, scope);
    expectReleaseWrites(before, after, order.id, "CANCELED", { t0, t1 });
    expect(counters(after, "offerings", o1.id)).toEqual({ held: 0, committed: 0 });
    expect(rowOf(after.offerings, "id", o1.id)).toEqual(rowOf(before.offerings, "id", o1.id));
    expect(counters(after, "offerings", o2.id)).toEqual({ held: 0, committed: 0 });
    expect(await counterMismatches(admin, scope)).toEqual([]);
  }, 30000);

  it("TC-REL-GDS-002-001 an Order that is already CANCELED with every Allocation RELEASED: already_released, nothing but the replay record is written", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const o1 = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const g1 = await seedGoods(admin, eventId, { capacity: 20 });
    const order = await seedOrder(admin, {
      profile: p,
      state: "CANCELED",
      entry: [{ offering: o1, quantity: 2 }],
      goods: [{ goods: g1, quantity: 1 }],
    });
    const scope = scopeOf([order]);
    const before = await observeWorld(admin, scope);
    const result = await release(customerCancel(order));
    expect(result).toMatchObject({
      status: "already_released",
      order: { orderRef: order.ref, state: "CANCELED" },
    });
    const after = await observeWorld(admin, scope);
    expect(withoutRecords(after)).toEqual(withoutRecords(before));
    expect(after.records).toHaveLength(1);
  }, 30000);
});

// ---- TC-PAY-FLR-002-201 -------------------------------------------------------------------------------

describe("TC-PAY-FLR-002-201 a release is never blind: it needs a Checkout Attempt state that excludes a successful payment, checked after the locks (PAY-FLR-002, REL-PAY-004, REL-PAY-008)", () => {
  it("TC-PAY-FLR-002-201 (a) NO_CHECKOUT_SESSION with an Attempt that is not FAILED (PENDING, UNKNOWN, SUCCEEDED, or one FAILED and one PENDING) is payment_check_stale: nothing changes and no record remains", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const o = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const cases: ("PENDING" | "UNKNOWN" | "SUCCEEDED" | "FAILED")[][] = [
      ["PENDING"],
      ["UNKNOWN"],
      ["SUCCEEDED"],
      ["FAILED", "PENDING"],
      ["FAILED", "UNKNOWN"],
    ];
    for (const attempts of cases) {
      const order = await seedOrder(admin, {
        profile: p,
        entry: [{ offering: o, quantity: 1 }],
        attempts,
      });
      const scope = scopeOf([order]);
      const before = await observeWorld(admin, scope);
      const result = await release(customerCancel(order));
      expect(result, `Attempts ${attempts.join(",")}`).toMatchObject({
        status: "payment_check_stale",
        order: { orderRef: order.ref, state: "PREPARED" },
      });
      expect(await observeWorld(admin, scope), `Attempts ${attempts.join(",")}`).toEqual(before);
      expect(before.records).toEqual([]);
    }
  }, 30000);

  it("TC-PAY-FLR-002-201 (b) every Attempt FAILED (Session creation is known not to have happened): released", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const o = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const order = await seedOrder(admin, {
      profile: p,
      entry: [{ offering: o, quantity: 2 }],
      attempts: ["FAILED", "FAILED"],
    });
    const scope = scopeOf([order]);
    const before = await observeWorld(admin, scope);
    const t0 = await dbNow(admin);
    const result = await release(customerCancel(order));
    const t1 = await dbNow(admin);
    expect(result.status).toBe("released");
    expectReleaseWrites(before, await observeWorld(admin, scope), order.id, "CANCELED", { t0, t1 });
  }, 30000);

  it("TC-PAY-FLR-002-201 (c) AWAITING_PAYMENT: a provider verdict about an Attempt that is not the latest, or that does not exist, is payment_check_stale; the latest releases", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const o = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const order = await seedOrder(admin, {
      profile: p,
      state: "AWAITING_PAYMENT",
      entry: [{ offering: o, quantity: 2 }],
      attempts: ["FAILED", "SUCCEEDED"],
    });
    const scope = scopeOf([order]);
    const before = await observeWorld(admin, scope);
    const verified = (checkoutAttemptRef: string) =>
      customerCancel(order, {
        from: ["AWAITING_PAYMENT"],
        paymentCheck: { kind: "PROVIDER_VERIFIED_UNPAID", checkoutAttemptRef },
      });
    for (const ref of [P(order.attemptRefs, 0), randomUUID()]) {
      expect(await release(verified(ref))).toMatchObject({
        status: "payment_check_stale",
        order: { state: "AWAITING_PAYMENT" },
      });
      expect(await observeWorld(admin, scope)).toEqual(before);
    }
    const t0 = await dbNow(admin);
    const result = await release(verified(P(order.attemptRefs, 1)));
    const t1 = await dbNow(admin);
    expect(result).toMatchObject({ status: "released", order: { state: "CANCELED" } });
    expectReleaseWrites(before, await observeWorld(admin, scope), order.id, "CANCELED", { t0, t1 });
  }, 30000);

  it("TC-PAY-FLR-002-201 (d) AWAITING_PAYMENT cannot be released on NO_CHECKOUT_SESSION: a RangeError before the database is touched", async () => {
    for (const from of [["AWAITING_PAYMENT"], ["PREPARED", "AWAITING_PAYMENT"]] as const) {
      const fake = createFakePool();
      const input = customerCancel(
        {
          ref: "00000000-0000-4000-8000-0000000000e1",
          profile: { id: "0", ref: "00000000-0000-4000-8000-0000000000e2" },
        },
        { from: [...from] },
      );
      await expect(release(input, fake.pool)).rejects.toBeInstanceOf(RangeError);
      expect(fake.connectAttempts()).toBe(0);
    }
  });
});

// ---- TC-PAY-FLR-004-201 -------------------------------------------------------------------------------

describe("TC-PAY-FLR-004-201 a server job releases an expired or failed Order without an owner and without a record (PAY-FLR-003, PAY-FLR-004, BR-ORD-009)", () => {
  it("TC-PAY-FLR-004-201 SYSTEM, EXPIRED, [AWAITING_PAYMENT], provider-verified unpaid for the latest Attempt: released, EXPIRED, no record, the Payment Binding is left as it was", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const o = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const g = await seedGoods(admin, eventId, { capacity: 20 });
    const order = await seedOrder(admin, {
      profile: p,
      state: "AWAITING_PAYMENT",
      entry: [{ offering: o, quantity: 2 }],
      goods: [{ goods: g, quantity: 1 }],
      attempts: ["SUCCEEDED"],
    });
    const scope = scopeOf([order]);
    const before = await observeWorld(admin, scope);
    const t0 = await dbNow(admin);
    const result = await release(
      systemExpiry(order, {
        from: ["AWAITING_PAYMENT"],
        paymentCheck: {
          kind: "PROVIDER_VERIFIED_UNPAID",
          checkoutAttemptRef: P(order.attemptRefs, 0),
        },
      }),
    );
    const t1 = await dbNow(admin);
    expect(result).toMatchObject({
      status: "released",
      order: { state: "EXPIRED", purpose: "ENTRY_GOODS_PURCHASE" },
      released: { entryAllocations: 1, goodsAllocations: 1 },
    });
    const after = await observeWorld(admin, scope);
    expectReleaseWrites(before, after, order.id, "EXPIRED", { t0, t1 });
    expect(after.records, "SYSTEM has no replay record").toEqual([]);
    expect(await counterMismatches(admin, scope)).toEqual([]);
  }, 30000);

  it("TC-PAY-FLR-004-201 SYSTEM, EXPIRED, [PREPARED], NO_CHECKOUT_SESSION: released and EXPIRED; PAYMENT_FAILED from AWAITING_PAYMENT is released the same way", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const o = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const prepared = await seedOrder(admin, { profile: p, entry: [{ offering: o, quantity: 1 }] });
    const failing = await seedOrder(admin, {
      profile: p,
      state: "AWAITING_PAYMENT",
      entry: [{ offering: o, quantity: 3 }],
      attempts: ["SUCCEEDED"],
    });
    const scope = scopeOf([prepared, failing]);
    const t0 = await dbNow(admin);
    expect((await release(systemExpiry(prepared))).status).toBe("released");
    expect(
      (
        await release({
          orderRef: failing.ref,
          actor: { kind: "SYSTEM" },
          to: "PAYMENT_FAILED",
          from: ["AWAITING_PAYMENT"],
          paymentCheck: {
            kind: "PROVIDER_VERIFIED_UNPAID",
            checkoutAttemptRef: P(failing.attemptRefs, 0),
          },
          idempotency: null,
        })
      ).status,
    ).toBe("released");
    const t1 = await dbNow(admin);
    const after = await observeWorld(admin, scope);
    expect(rowOf(after.orders, "id", prepared.id)).toMatchObject({ state: "EXPIRED" });
    expect(rowOf(after.orders, "id", failing.id)).toMatchObject({ state: "PAYMENT_FAILED" });
    for (const [id, terminal] of [
      [prepared.id, "EXPIRED"],
      [failing.id, "PAYMENT_FAILED"],
    ] as const) {
      const row = rowOf(after.orders, "id", id);
      expect(row.terminal_ms as number).toBeGreaterThanOrEqual(t0.getTime());
      expect(row.terminal_ms as number).toBeLessThanOrEqual(t1.getTime() + 1);
      expect(row.state).toBe(terminal);
      expect(row.terminal_at).not.toBeNull();
      expect(row.confirmed_at).toBeNull();
    }
    expect(counters(after, "offerings", o.id)).toEqual({ held: 0, committed: 0 });
    expect(after.records).toEqual([]);
    expect(await counterMismatches(admin, scope)).toEqual([]);
  }, 30000);
});

// ---- TC-PAY-FLR-008-201 -------------------------------------------------------------------------------

describe("TC-PAY-FLR-008-201 moving to PAYMENT_FAILED releases the HELD Entry and Goods Allocations in the same transaction (PAY-FLR-008, SPEC-070 §29, PAY-FLR-004, DI-030-013)", () => {
  it("TC-PAY-FLR-008-201 SYSTEM, PAYMENT_FAILED, [AWAITING_PAYMENT], provider-verified unpaid for the latest Attempt, Entry and Goods HELD: released, every Allocation RELEASED, each counter lowered once, no record", async () => {
    const { eventId, profiles } = await world(2);
    const p = P(profiles, 0);
    const o1 = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const o2 = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const g1 = await seedGoods(admin, eventId, { capacity: 20 });
    const g2 = await seedGoods(admin, eventId, { capacity: 20 });
    const order = await seedOrder(admin, {
      profile: p,
      state: "AWAITING_PAYMENT",
      entry: [
        { offering: o1, quantity: 2 },
        { offering: o2, quantity: 1 },
      ],
      goods: [
        { goods: g1, quantity: 3 },
        { goods: g2, quantity: 1 },
      ],
      attempts: ["FAILED", "SUCCEEDED"],
    });
    const neighbour = await seedOrder(admin, {
      profile: P(profiles, 1),
      entry: [{ offering: o1, quantity: 4 }],
      goods: [{ goods: g1, quantity: 2 }],
    });
    const scope = scopeOf([order, neighbour]);
    const before = await observeWorld(admin, scope);
    const t0 = await dbNow(admin);
    const result = await release({
      orderRef: order.ref,
      actor: { kind: "SYSTEM" },
      to: "PAYMENT_FAILED",
      from: ["AWAITING_PAYMENT"],
      paymentCheck: {
        kind: "PROVIDER_VERIFIED_UNPAID",
        checkoutAttemptRef: P(order.attemptRefs, 1),
      },
      idempotency: null,
    });
    const t1 = await dbNow(admin);
    expect(result).toMatchObject({
      status: "released",
      order: { state: "PAYMENT_FAILED", purpose: "ENTRY_GOODS_PURCHASE" },
      released: { entryAllocations: 2, goodsAllocations: 2 },
    });
    const after = await observeWorld(admin, scope);
    expectReleaseWrites(before, after, order.id, "PAYMENT_FAILED", { t0, t1 });
    const mine = [
      ...after.entryAllocations.filter((r) => r.order_id === order.id),
      ...after.goodsAllocations.filter((r) => r.order_id === order.id),
    ];
    expect(mine).toHaveLength(4);
    expect(mine.every((row) => row.state === "RELEASED")).toBe(true);
    expect(counters(after, "offerings", o1.id)).toEqual({ held: 4, committed: 0 });
    expect(counters(after, "offerings", o2.id)).toEqual({ held: 0, committed: 0 });
    expect(counters(after, "inventories", g1.id)).toEqual({ held: 2, committed: 0 });
    expect(counters(after, "inventories", g2.id)).toEqual({ held: 0, committed: 0 });
    expect(after.records, "SYSTEM has no replay record").toEqual([]);
    expect(await counterMismatches(admin, scope)).toEqual([]);
    // A second call finds the Order already PAYMENT_FAILED and lowers nothing again.
    const again = await release({
      orderRef: order.ref,
      actor: { kind: "SYSTEM" },
      to: "PAYMENT_FAILED",
      from: ["AWAITING_PAYMENT"],
      paymentCheck: {
        kind: "PROVIDER_VERIFIED_UNPAID",
        checkoutAttemptRef: P(order.attemptRefs, 1),
      },
      idempotency: null,
    });
    expect(again.status).toBe("already_released");
    expect(await observeWorld(admin, scope)).toEqual(after);
  }, 30000);
});

// ---- TC-PAY-CHK-013-201 -------------------------------------------------------------------------------

describe("TC-PAY-CHK-013-201 the release and the terminal state commit together, and a terminal or confirmed Order is never moved back or released (PAY-CHK-013, PAY-ORD-001, BR-ORD-008, DB-TXN-002)", () => {
  it("TC-PAY-CHK-013-201 the Order UPDATE (the last write) fails with P0001: no Allocation is RELEASED, no counter moved, the Order is still PREPARED; without the fault it releases", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const o = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const g = await seedGoods(admin, eventId, { capacity: 20 });
    const order = await seedOrder(admin, {
      profile: p,
      entry: [{ offering: o, quantity: 2 }],
      goods: [{ goods: g, quantity: 1 }],
    });
    const scope = scopeOf([order]);
    const before = await observeWorld(admin, scope);
    const fault = await installOrderCanceledUpdateFault(admin);
    try {
      const error = await refusal(release(customerCancel(order)));
      expect(error.code).toBe("P0001");
      expect(await fault.raised()).toBe(1);
    } finally {
      await fault.remove();
    }
    const stuck = await observeWorld(admin, scope);
    expect(stuck, "all-or-nothing: not 'RELEASED Allocations under a PREPARED Order'").toEqual(
      before,
    );
    expect(rowOf(stuck.orders, "id", order.id).state).toBe("PREPARED");
    expect((await release(customerCancel(order))).status).toBe("released");
  }, 30000);

  it("TC-PAY-CHK-013-201 CONFIRMED, EXPIRED, PAYMENT_FAILED and REVIEW_REQUIRED Orders (and an AWAITING_PAYMENT Order when only PREPARED is allowed) answer state_conflict and change nothing, record included", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const o = await seedOffering(admin, eventId, { capacity: 50, purchaseLimit: 9 });
    const g = await seedGoods(admin, eventId, { capacity: 50 });
    const states = [
      "CONFIRMED",
      "EXPIRED",
      "PAYMENT_FAILED",
      "REVIEW_REQUIRED",
      "AWAITING_PAYMENT",
    ] as const;
    for (const state of states) {
      const order = await seedOrder(admin, {
        profile: p,
        state,
        entry: [{ offering: o, quantity: 1 }],
        goods: [{ goods: g, quantity: 1 }],
        attempts: state === "AWAITING_PAYMENT" ? ["SUCCEEDED"] : [],
      });
      const scope = scopeOf([order]);
      const before = await observeWorld(admin, scope);
      const result = await release(customerCancel(order));
      expect(result, state).toMatchObject({
        status: "state_conflict",
        order: { orderRef: order.ref, state },
      });
      expect(await observeWorld(admin, scope), state).toEqual(before);
      expect(before.records).toEqual([]);
    }
  }, 60000);

  it("TC-PAY-CHK-013-201 a terminal state in `from` is a RangeError: there is no way to move a terminal Order back to PREPARED or AWAITING_PAYMENT", async () => {
    const fake = createFakePool();
    const input = customerCancel(
      {
        ref: "00000000-0000-4000-8000-0000000000e1",
        profile: { id: "0", ref: "00000000-0000-4000-8000-0000000000e2" },
      },
      { from: ["CANCELED"] as unknown as ReleaseInputLike["from"] },
    );
    await expect(release(input, fake.pool)).rejects.toBeInstanceOf(RangeError);
    expect(fake.connectAttempts()).toBe(0);
  });
});

// ---- TC-DB-SEC-001-201 --------------------------------------------------------------------------------

describe("TC-DB-SEC-001-201 the owner condition is part of the query: another Profile's Order and a missing Order are both not_found and nothing is written (DB-SEC-001, AR-OWN-001, AR-OWN-005)", () => {
  it("TC-DB-SEC-001-201 CUSTOMER of another Profile and a random reference: not_found, no change, no record; SYSTEM has no owner condition and releases", async () => {
    const { eventId, profiles } = await world(2);
    const owner = P(profiles, 0);
    const stranger = P(profiles, 1);
    const o = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const order = await seedOrder(admin, { profile: owner, entry: [{ offering: o, quantity: 2 }] });
    const scope = { ...scopeOf([order]), profileIds: [owner.id, stranger.id] };
    const before = await observeWorld(admin, scope);

    expect(await release(customerCancel({ ref: order.ref, profile: stranger }))).toEqual({
      status: "not_found",
    });
    expect(await release(customerCancel({ ref: randomUUID(), profile: owner }))).toEqual({
      status: "not_found",
    });
    expect(await observeWorld(admin, scope), "no row, counter or record changed").toEqual(before);
    expect(before.records).toEqual([]);

    const t0 = await dbNow(admin);
    const result = await release(systemExpiry(order));
    const t1 = await dbNow(admin);
    expect(result.status).toBe("released");
    expectReleaseWrites(before, await observeWorld(admin, scope), order.id, "EXPIRED", { t0, t1 });
  }, 30000);
});

// ---- TC-API-IDM-006-004 -------------------------------------------------------------------------------

describe("TC-API-IDM-006-004 the replay record of API-ORD-002: the same request replays the current state, another content under the same key is reused, and only a success leaves a record (API-IDM-004, API-IDM-006, API-IDM-007, API-IDM-009)", () => {
  it("TC-API-IDM-006-004 released, then the same key and content: replay with the current state and no change; another content under the same key: reused and nothing written", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const o = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const order = await seedOrder(admin, { profile: p, entry: [{ offering: o, quantity: 2 }] });
    const scope = scopeOf([order]);
    const input = customerCancel(order, {
      key: "synthetic-key-replay",
      request: "synthetic-request-A",
    });
    expect((await release(input)).status).toBe("released");
    const released = await observeWorld(admin, scope);
    expect(released.records).toHaveLength(1);

    expect(await release(input)).toMatchObject({
      status: "replay",
      order: { orderRef: order.ref, state: "CANCELED" },
    });
    expect(await observeWorld(admin, scope), "a replay changes no row, counter or record").toEqual(
      released,
    );

    const other = customerCancel(order, {
      key: "synthetic-key-replay",
      request: "synthetic-request-B",
    });
    expect(await release(other)).toEqual({ status: "reused" });
    expect(await observeWorld(admin, scope), "reused writes nothing").toEqual(released);
  }, 30000);

  it("TC-API-IDM-006-004 not_found, state_conflict and payment_check_stale leave no record; already_released does, once, naming the Order", async () => {
    const { eventId, profiles } = await world(2);
    const p = P(profiles, 0);
    const stranger = P(profiles, 1);
    const o = await seedOffering(admin, eventId, { capacity: 50, purchaseLimit: 9 });
    const mine = await seedOrder(admin, { profile: p, entry: [{ offering: o, quantity: 1 }] });
    const confirmed = await seedOrder(admin, {
      profile: p,
      state: "CONFIRMED",
      entry: [{ offering: o, quantity: 1 }],
    });
    const pending = await seedOrder(admin, {
      profile: p,
      entry: [{ offering: o, quantity: 1 }],
      attempts: ["PENDING"],
    });
    const canceled = await seedOrder(admin, {
      profile: p,
      state: "CANCELED",
      entry: [{ offering: o, quantity: 1 }],
    });
    const scope = scopeOf([mine, confirmed, pending, canceled]);
    expect((await release(customerCancel({ ref: mine.ref, profile: stranger }))).status).toBe(
      "not_found",
    );
    expect((await release(customerCancel(confirmed))).status).toBe("state_conflict");
    expect((await release(customerCancel(pending))).status).toBe("payment_check_stale");
    expect(
      (await observeWorld(admin, { ...scope, profileIds: [p.id, stranger.id] })).records,
    ).toEqual([]);

    const input = customerCancel(canceled, { key: "synthetic-key-noop" });
    expect((await release(input)).status).toBe("already_released");
    const records = (await observeWorld(admin, scope)).records;
    expect(records).toEqual([
      expect.objectContaining({
        operation_id: "API-ORD-002",
        key_digest: hex(digestOf("synthetic-key-noop")),
        result_ref_type: "ORDER",
        result_refs: [canceled.ref],
      }),
    ]);
    // The NOOP success is replayed like any other success.
    expect((await release(input)).status).toBe("replay");
  }, 30000);
});

// ---- TC-DB-TXN-005-005 --------------------------------------------------------------------------------

const ORDER_REF = "00000000-0000-4000-8000-0000000000e1";
const PROFILE_REF = "00000000-0000-4000-8000-0000000000e2";
const ATTEMPT_REF = "00000000-0000-4000-8000-0000000000e3";
const customer = (): ReleaseInputLike =>
  customerCancel({ ref: ORDER_REF, profile: { id: "0", ref: PROFILE_REF } });
const system = (): ReleaseInputLike => systemExpiry({ ref: ORDER_REF });
const verified = (
  base: ReleaseInputLike,
  from: ReleaseInputLike["from"] = ["AWAITING_PAYMENT"],
): ReleaseInputLike => ({
  ...base,
  from,
  paymentCheck: { kind: "PROVIDER_VERIFIED_UNPAID", checkoutAttemptRef: ATTEMPT_REF },
});
const omit = (input: ReleaseInputLike, key: keyof ReleaseInputLike): unknown => {
  const { [key]: _removed, ...rest } = input;
  return rest;
};

describe("TC-DB-TXN-005-005 malformed input and states that cannot be released are defects: they throw before anything is written (DEV-AI-002, DB-TXN-005, PAY-REC-004, BR-ORD-016)", () => {
  it("TC-DB-TXN-005-005 the repository exists and exposes releaseOrderResources", () => {
    expect(typeof createOrderReleaseRepository).toBe("function");
    expect(typeof createOrderReleaseRepository(createFakePool().pool).releaseOrderResources).toBe(
      "function",
    );
  });

  const defects: [string, unknown][] = [
    ["a missing `to`", omit(customer(), "to")],
    ["a missing `from`", omit(customer(), "from")],
    ["a missing `paymentCheck`", omit(customer(), "paymentCheck")],
    ["a missing `idempotency` field", omit(customer(), "idempotency")],
    ["an unknown input key (price)", { ...customer(), price: 100 }],
    ["an unknown input key (customerProfileId)", { ...customer(), customerProfileId: "1" }],
    ["an upper-case Order reference", { ...customer(), orderRef: ORDER_REF.toUpperCase() }],
    ["an Order reference that is not a UUID", { ...customer(), orderRef: "not-a-uuid" }],
    ["an unknown actor kind", { ...customer(), actor: { kind: "ADMIN" } }],
    [
      "a CUSTOMER with an upper-case Profile reference",
      {
        ...customer(),
        actor: { kind: "CUSTOMER", principalProfileRef: PROFILE_REF.toUpperCase() },
      },
    ],
    ["a CUSTOMER without a Profile reference", { ...customer(), actor: { kind: "CUSTOMER" } }],
    [
      "a CUSTOMER with an unknown actor key",
      {
        ...customer(),
        actor: { kind: "CUSTOMER", principalProfileRef: PROFILE_REF, role: "ADMIN" },
      },
    ],
    [
      "a SYSTEM actor with a Profile reference",
      {
        ...system(),
        actor: { kind: "SYSTEM", principalProfileRef: PROFILE_REF },
      },
    ],
    ["`to` CONFIRMED", { ...customer(), to: "CONFIRMED" }],
    ["`to` PREPARED", { ...customer(), to: "PREPARED" }],
    ["`to` REVIEW_REQUIRED", { ...customer(), to: "REVIEW_REQUIRED" }],
    ["an empty `from`", { ...customer(), from: [] }],
    ["`from` that repeats a state", { ...customer(), from: ["PREPARED", "PREPARED"] }],
    [
      "`from` with three entries",
      { ...customer(), from: ["PREPARED", "AWAITING_PAYMENT", "PREPARED"] },
    ],
    ["`from` with CONFIRMED", { ...customer(), from: ["CONFIRMED"] }],
    ["`from` with a terminal state", { ...customer(), from: ["EXPIRED"] }],
    ["`from` that is a string", { ...customer(), from: "PREPARED" }],
    ["an unknown payment check kind", { ...customer(), paymentCheck: { kind: "TRUST_ME" } }],
    [
      "NO_CHECKOUT_SESSION with an Attempt reference",
      {
        ...customer(),
        paymentCheck: { kind: "NO_CHECKOUT_SESSION", checkoutAttemptRef: ATTEMPT_REF },
      },
    ],
    [
      "a provider verdict without an Attempt reference",
      {
        ...verified(customer()),
        paymentCheck: { kind: "PROVIDER_VERIFIED_UNPAID" },
      },
    ],
    [
      "a provider verdict with an upper-case Attempt reference",
      {
        ...verified(customer()),
        paymentCheck: {
          kind: "PROVIDER_VERIFIED_UNPAID",
          checkoutAttemptRef: ATTEMPT_REF.toUpperCase(),
        },
      },
    ],
    [
      "a provider verdict with an Attempt reference that is not a UUID",
      {
        ...verified(customer()),
        paymentCheck: { kind: "PROVIDER_VERIFIED_UNPAID", checkoutAttemptRef: "cs_test_123" },
      },
    ],
    ["a CUSTOMER without idempotency", { ...customer(), idempotency: null }],
    ["a SYSTEM actor with idempotency", { ...system(), idempotency: customer().idempotency }],
    [
      "an operation that is not API-ORD-002",
      {
        ...customer(),
        idempotency: { ...customer().idempotency, operationId: "API-PUR-ENTRY-001" },
      },
    ],
    [
      "a 31-byte key digest",
      {
        ...customer(),
        idempotency: { ...customer().idempotency, keyDigest: new Uint8Array(31) },
      },
    ],
    [
      "a 33-byte request digest",
      {
        ...customer(),
        idempotency: { ...customer().idempotency, requestDigest: new Uint8Array(33) },
      },
    ],
    [
      "a key digest that is a string",
      {
        ...customer(),
        idempotency: { ...customer().idempotency, keyDigest: "a".repeat(32) },
      },
    ],
    [
      "an idempotency record with the raw key",
      {
        ...customer(),
        idempotency: { ...customer().idempotency, key: "raw-key" },
      },
    ],
    // Combinations SPEC-030 does not allow: each input breaks only the rule named in its label.
    [
      "PAYMENT_FAILED from PREPARED with NO_CHECKOUT_SESSION (a failure needs a Checkout Session)",
      { ...system(), to: "PAYMENT_FAILED", from: ["PREPARED"] },
    ],
    [
      "PAYMENT_FAILED from PREPARED with a provider verdict (a failure comes from AWAITING_PAYMENT only)",
      { ...verified(system(), ["PREPARED"]), to: "PAYMENT_FAILED" },
    ],
    [
      "PAYMENT_FAILED from [PREPARED, AWAITING_PAYMENT] (a failure comes from AWAITING_PAYMENT only)",
      { ...verified(system(), ["PREPARED", "AWAITING_PAYMENT"]), to: "PAYMENT_FAILED" },
    ],
    [
      "a CUSTOMER moving to EXPIRED (only a server job expires an Order)",
      { ...customer(), to: "EXPIRED" },
    ],
    [
      "a CUSTOMER moving to PAYMENT_FAILED (only a server job fails an Order)",
      { ...verified(customer()), to: "PAYMENT_FAILED" },
    ],
  ];
  for (const [label, input] of defects)
    it(`TC-DB-TXN-005-005 ${label} is a RangeError and the database is not touched`, async () => {
      const fake = createFakePool();
      await expect(release(input as ReleaseInputLike, fake.pool)).rejects.toBeInstanceOf(
        RangeError,
      );
      expect(fake.connectAttempts()).toBe(0);
      expect(fake.clients).toEqual([]);
    });

  it("TC-DB-TXN-005-005 a COMMITTED Allocation inside an unpaid Order is an inconsistency, not something to release around: it throws and writes nothing (Q9, PAY-REC-004)", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const o1 = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const o2 = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const g = await seedGoods(admin, eventId, { capacity: 20 });
    const g2 = await seedGoods(admin, eventId, { capacity: 20 });
    // The HELD lines come first in lock order, so a partial write would be visible.
    const entryMixed = await seedOrder(admin, {
      profile: p,
      entry: [
        { offering: o1, quantity: 1 },
        { offering: o2, quantity: 1, allocation: "COMMITTED" },
      ],
      goods: [{ goods: g, quantity: 1 }],
    });
    const goodsMixed = await seedOrder(admin, {
      profile: p,
      entry: [{ offering: o1, quantity: 1 }],
      goods: [
        { goods: g, quantity: 1 },
        { goods: g2, quantity: 1, allocation: "COMMITTED" },
      ],
    });
    for (const order of [entryMixed, goodsMixed]) {
      const scope = scopeOf([order]);
      const before = await observeWorld(admin, scope);
      const error = await refusal(release(customerCancel(order)));
      expect(error.message).toBe("A COMMITTED Allocation inside an unpaid Order");
      expect(error.code, "an application defect, not a database error").toBeUndefined();
      expect(await observeWorld(admin, scope)).toEqual(before);
    }
  }, 30000);

  it("TC-DB-TXN-005-005 a Karaoke Order is not released by this function (no Hold or Slot is released here): it throws and writes nothing", async () => {
    const { profiles } = await world();
    const p = P(profiles, 0);
    const order = await seedOrder(admin, { profile: p, karaoke: true });
    const scope = scopeOf([order]);
    const before = await observeWorld(admin, scope);
    expect(rowOf(before.orders, "id", order.id).purpose).toBe("KARAOKE_PURCHASE");
    const error = await refusal(release(customerCancel(order)));
    expect(error.message).toBe("Order cannot be released here");
    expect(error.code, "an application defect, not a database error").toBeUndefined();
    expect(await observeWorld(admin, scope)).toEqual(before);
  }, 30000);
});

// ---- TC-DB-TXN-002-003 --------------------------------------------------------------------------------

describe("TC-DB-TXN-002-003 a counter that would go below zero is a defect, thrown once and never read again or hidden (REL-DB-002, REL-GDS-004, DI-030-004, DI-030-006)", () => {
  it("TC-DB-TXN-002-003 an Offering whose held_quantity is below the Allocation: 23514 ck_entry_ticket_offerings_held_quantity, not retried, nothing remains", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const o = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const order = await seedOrder(admin, { profile: p, entry: [{ offering: o, quantity: 3 }] });
    await admin.query(
      "UPDATE app.entry_ticket_offerings SET held_quantity = 1 WHERE id = $1::bigint",
      [o.id],
    );
    const scope = scopeOf([order]);
    const before = await observeWorld(admin, scope);
    events.length = 0;
    const error = await refusal(release(customerCancel(order)));
    expect(error).toMatchObject({
      code: "23514",
      constraint: "ck_entry_ticket_offerings_held_quantity",
    });
    expect(
      events.filter((event) => event.event_name === "db.transaction.retry_scheduled"),
      "a constraint violation is not retried",
    ).toEqual([]);
    expect(await observeWorld(admin, scope)).toEqual(before);
  }, 30000);

  it("TC-DB-TXN-002-003 an Inventory whose held_quantity is below the Allocation: 23514 ck_goods_inventory_held_quantity, not retried, nothing remains", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const o = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const g = await seedGoods(admin, eventId, { capacity: 20 });
    const order = await seedOrder(admin, {
      profile: p,
      entry: [{ offering: o, quantity: 1 }],
      goods: [{ goods: g, quantity: 3 }],
    });
    await admin.query(
      "UPDATE app.goods_inventory SET held_quantity = 1 WHERE goods_id = $1::bigint",
      [g.id],
    );
    const scope = scopeOf([order]);
    const before = await observeWorld(admin, scope);
    events.length = 0;
    const error = await refusal(release(customerCancel(order)));
    expect(error).toMatchObject({ code: "23514", constraint: "ck_goods_inventory_held_quantity" });
    expect(events.filter((event) => event.event_name === "db.transaction.retry_scheduled")).toEqual(
      [],
    );
    expect(await observeWorld(admin, scope), "the Entry side is rolled back too").toEqual(before);
  }, 30000);
});

// ---- TC-REL-DB-003-003 --------------------------------------------------------------------------------

describe("TC-REL-DB-003-003 a serialization failure after the counter UPDATE re-runs the whole callback and never lowers a counter twice (REL-DB-001, REL-DB-003, DB-TXN-001, REL-GDS-002)", () => {
  it("TC-REL-DB-003-003 one 40001 after the first counter UPDATE: one retry is logged, the Order is released once and the counter fell by the quantity only once", async () => {
    const { eventId, profiles } = await world(2);
    const p = P(profiles, 0);
    const o = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const order = await seedOrder(admin, { profile: p, entry: [{ offering: o, quantity: 2 }] });
    const neighbour = await seedOrder(admin, {
      profile: P(profiles, 1),
      entry: [{ offering: o, quantity: 3 }],
    });
    const scope = scopeOf([order, neighbour]);
    const before = await observeWorld(admin, scope);
    expect(counters(before, "offerings", o.id).held).toBe(5);
    events.length = 0;
    const fault = await installSerializationFailureAfterCounterOnce(admin);
    let result: ReleaseOrderResourcesResult;
    try {
      const t0 = await dbNow(admin);
      result = await release(customerCancel(order));
      const t1 = await dbNow(admin);
      expect(await fault.raised(), "injected exactly once").toBe(1);
      expect(await fault.observed(), "the failure came after the counter UPDATE (5 - 2)").toBe(3);
      expectReleaseWrites(before, await observeWorld(admin, scope), order.id, "CANCELED", {
        t0,
        t1,
      });
    } finally {
      await fault.remove();
    }
    expect(result.status).toBe("released");
    const after = await observeWorld(admin, scope);
    expect(counters(after, "offerings", o.id), "lowered once, not twice").toEqual({
      held: 3,
      committed: 0,
    });
    expect(after.records).toHaveLength(1);
    const retries = events.filter(
      (event) =>
        event.event_name === "db.transaction.retry_scheduled" &&
        (event as { sqlstate?: string }).sqlstate === "40001" &&
        event.query_name === QUERY_NAME,
    );
    expect(retries).toHaveLength(1);
  }, 30000);
});

// ---- TC-API-IDM-004-005 -------------------------------------------------------------------------------

describe("TC-API-IDM-004-005 a lost COMMIT acknowledgement is commit_unknown, and the same call then converges without lowering a counter twice (REL-DB-006, API-IDM-004, SPEC-110 §51, FP.DB.AFTER_COMMIT_SENT_BEFORE_ACK)", () => {
  async function throughProxy(mode: "drop_ack" | "drop_request") {
    const target = new URL(url as string);
    target.username = "app_api_runtime";
    target.password = "";
    const proxy = await startCommitAcknowledgementDropProxy(target, { mode });
    const lossy = new Pool({ connectionString: proxy.url, ssl: false, max: 1 });
    lossy.on("error", () => undefined);
    return { proxy, lossy };
  }

  it("TC-API-IDM-004-005 drop_ack with a record: commit_unknown, the Order is released in the database, and the same input replays it with the counter lowered once", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const o = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const order = await seedOrder(admin, { profile: p, entry: [{ offering: o, quantity: 2 }] });
    const scope = scopeOf([order]);
    const before = await observeWorld(admin, scope);
    const input = customerCancel(order);
    const { proxy, lossy } = await throughProxy("drop_ack");
    try {
      expect(await release(input, lossy)).toEqual({ status: "commit_unknown" });
      expect(proxy.didDrop()).toBe(true);
    } finally {
      await lossy.end();
      await proxy.close();
    }
    const committed = await observeWorld(admin, scope);
    expect(rowOf(committed.orders, "id", order.id).state).toBe("CANCELED");
    expect(counters(committed, "offerings", o.id)).toEqual({ held: 0, committed: 0 });
    expect(committed.records).toHaveLength(1);
    expect(counters(before, "offerings", o.id).held).toBe(2);
    expect(await release(input)).toMatchObject({ status: "replay", order: { state: "CANCELED" } });
    expect(await observeWorld(admin, scope)).toEqual(committed);
  }, 60000);

  it("TC-API-IDM-004-005 drop_ack for a server job (no record): commit_unknown, and the same input finds the Order already_released with the counter lowered once", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const o = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const order = await seedOrder(admin, { profile: p, entry: [{ offering: o, quantity: 2 }] });
    const scope = scopeOf([order]);
    const input = systemExpiry(order);
    const { proxy, lossy } = await throughProxy("drop_ack");
    try {
      expect(await release(input, lossy)).toEqual({ status: "commit_unknown" });
      expect(proxy.didDrop()).toBe(true);
    } finally {
      await lossy.end();
      await proxy.close();
    }
    const committed = await observeWorld(admin, scope);
    expect(counters(committed, "offerings", o.id)).toEqual({ held: 0, committed: 0 });
    expect(await release(input)).toMatchObject({
      status: "already_released",
      order: { state: "EXPIRED" },
    });
    expect(await observeWorld(admin, scope)).toEqual(committed);
  }, 60000);

  it("TC-API-IDM-004-005 drop_request: commit_unknown, nothing is in the database, and the same input then releases exactly once", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const o = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const order = await seedOrder(admin, { profile: p, entry: [{ offering: o, quantity: 2 }] });
    const scope = scopeOf([order]);
    const before = await observeWorld(admin, scope);
    const input = customerCancel(order);
    const { proxy, lossy } = await throughProxy("drop_request");
    try {
      expect(await release(input, lossy)).toEqual({ status: "commit_unknown" });
      expect(proxy.didDrop()).toBe(true);
    } finally {
      await lossy.end();
      await proxy.close();
    }
    expect(await observeWorld(admin, scope)).toEqual(before);
    expect((await release(input)).status).toBe("released");
    const after = await observeWorld(admin, scope);
    expect(counters(after, "offerings", o.id)).toEqual({ held: 0, committed: 0 });
    expect(after.records).toHaveLength(1);
  }, 60000);
});

// ---- TC-REL-DB-009-006 --------------------------------------------------------------------------------

describe("TC-REL-DB-009-006 a database that cannot be reached is unavailable, not an answer about the Order (REL-DB-009, SPEC-110 §51)", () => {
  it("TC-REL-DB-009-006 a closed port answers unavailable", async () => {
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
      expect(await release(customer(), dead)).toEqual({ status: "unavailable" });
    } finally {
      await dead.end();
    }
  }, 30000);
});
