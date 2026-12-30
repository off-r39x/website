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
// Revised for the v5 plan (B-1, B-2, B-5, B-8; spec PR #133: UCR-150-006, UCR-030-003, SPEC-110 §30): a release now moves
// the PENDING_PAYMENT Goods Order Items to CANCELED (step 14), a counter that is short for the Order's HELD quantity is a
// Consistency Review Case (`consistency_review_required`, steps 10a), the replay record is written where SPEC-110 §30 puts
// it (`idempotency.kind` CLAIM_IN_RELEASE / RECORDED_BEFORE_PROVIDER, no `replay` status), and a 23514 after the check is
// still a thrown defect. The input and result types are not imported from the package here, so this file type-checks before
// the implementation (C1); the call goes through `release()`.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { createServer } from "node:net";
import type { LogEvent } from "@off-r39x/observability";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createOrderReleaseRepository,
  type ReleaseOrderResourcesInput,
  type ReleaseOrderResourcesResult,
} from "../../packages/db/src/index.ts";
import { observeDatabase } from "../../packages/db/src/observability.ts";
import { startCommitAcknowledgementDropProxy } from "../harness/db/commit-proxy.ts";
import { expectedCounterUpdatedAt } from "../harness/db/counter-updated-at.ts";
import { createFakePool } from "../harness/db/fake-pool.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import {
  installCounterGoesNegativeFault,
  installOrderCanceledUpdateFault,
  installSecondGoodsAllocationReleaseFault,
  installSerializationFailureAfterCounterOnce,
} from "../harness/db/order-release-faults.ts";
import {
  caseKey,
  counterMismatches,
  customerCancel,
  customerCancelAwaiting,
  dbNow,
  digestOf,
  hex,
  observeWorld,
  type ReleaseInputLike,
  type ReleaseWorld,
  type Row,
  recordBeforeProvider,
  resolveCasesOf,
  runtimePool,
  scopeOf,
  seedEvent,
  seedGoods,
  seedOffering,
  seedOrder,
  seedProfiles,
  setInventoryHeld,
  setOfferingHeld,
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

/**
 * `input` is the harness's shape of the v5 input (ReleaseInputLike); the cast keeps this file compiling before the
 * implementation has the same shape (C1). The result is widened for the same reason: `consistency_review_required`, its
 * `reviews` and `released.goodsOrderItems` are not in the type yet.
 */
type Result = ReleaseOrderResourcesResult | ReleasedLike | ReviewRequiredLike;
type ReleasedLike = { status: "released"; released: { goodsOrderItems: number } };
type ReviewRequiredLike = {
  status: "consistency_review_required";
  order: Record<string, unknown>;
  reviews: Record<string, unknown>[];
};
const release = (input: ReleaseInputLike, on: Pool = pool): Promise<Result> =>
  createOrderReleaseRepository(on).releaseOrderResources(
    input as unknown as ReleaseOrderResourcesInput,
  ) as Promise<Result>;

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
const withoutRecords = (state: ReleaseWorld): ReleaseWorld => ({
  ...state,
  records: [],
  recordRows: [],
});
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
  // UCR-030-003 / SPEC-030 §16.3 / BR-GDS-006 (B-2 step 14): this Order's PENDING_PAYMENT Goods Order Items are CANCELED
  // with the same transaction time; every other column, and every Item in another state or of another Order, is
  // unchanged. No Handoff is created and no Case is opened by a release that has enough counters.
  expect(after.goodsOrderItems).toHaveLength(before.goodsOrderItems.length);
  for (const item of before.goodsOrderItems) {
    const next = rowOf(after.goodsOrderItems, "order_item_id", item.order_item_id as string);
    if (item.order_id === orderId && item.state === "PENDING_PAYMENT")
      expect(next, "a PENDING_PAYMENT Goods Order Item of the Order is CANCELED").toEqual({
        ...item,
        state: "CANCELED",
        updated_at: terminalAt,
      });
    else
      expect(next, "any other Goods Order Item is not touched (FULFILLABLE, CANCELED)").toEqual(
        item,
      );
  }
  expect(after.goodsHandoffs, "a release creates no Goods Handoff, not even VOID").toEqual(
    before.goodsHandoffs,
  );
  expect(after.cases, "a release with enough counters opens no Case").toEqual(before.cases);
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
    const claimed = input.idempotency as { keyDigest: Uint8Array; requestDigest: Uint8Array };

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
      released: { entryAllocations: 2, goodsAllocations: 0, goodsOrderItems: 0 },
    });
    expect(after.entryAllocations.filter((row) => row.order_id === order.id)).toHaveLength(2);
    for (const row of after.entryAllocations.filter((r) => r.order_id === order.id)) {
      expect(row).toMatchObject({ state: "RELEASED", released_at: terminalAt, committed_at: null });
    }
    expect(counters(after, "offerings", o1.id)).toEqual({ held: 4, committed: 0 });
    expect(counters(after, "offerings", o2.id)).toEqual({ held: 0, committed: 0 });
    // updated_at is greatest(the transaction's time, trunc_ms(old) + 1 ms): DB-TIM-003, DB-TIM-004 (UCR-100-007).
    for (const offering of [o1, o2])
      expect(rowOf(after.offerings, "id", offering.id).updated_at).toBe(
        await expectedCounterUpdatedAt(
          admin,
          terminalAt,
          rowOf(before.offerings, "id", offering.id).updated_at as string,
        ),
      );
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
        key_digest: hex(claimed.keyDigest),
        request_digest: hex(claimed.requestDigest),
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
      released: { entryAllocations: 2, goodsAllocations: 2, goodsOrderItems: 2 },
    });
    const released = await observeWorld(admin, scope);
    expectReleaseWrites(before, released, order.id, "CANCELED", { t0, t1 });
    // (1) UCR-030-003: both Goods Order Items are CANCELED by this release, the neighbour's are not.
    expect(
      released.goodsOrderItems.filter((row) => row.order_id === order.id).map((row) => row.state),
    ).toEqual(["CANCELED", "CANCELED"]);
    expect(
      released.goodsOrderItems.filter((row) => row.order_id === neighbour.id),
      "the neighbour's Goods Order Items are untouched",
    ).toEqual(before.goodsOrderItems.filter((row) => row.order_id === neighbour.id));
    expect(counters(released, "offerings", o1.id)).toEqual({ held: 2, committed: 0 });
    expect(counters(released, "offerings", o2.id)).toEqual({ held: 0, committed: 0 });
    expect(counters(released, "inventories", g1.id)).toEqual({ held: 2, committed: 0 });
    expect(counters(released, "inventories", g2.id)).toEqual({ held: 1, committed: 0 });
    expect(released.records).toHaveLength(1);
    expect(await counterMismatches(admin, scope)).toEqual([]);

    // A later call (another key) finds the Order already CANCELED and changes no row and no counter, Items included.
    const again = await release(customerCancel(order));
    expect(again.status).toBe("already_released");
    expect(withoutRecords(await observeWorld(admin, scope))).toEqual(withoutRecords(released));
  }, 30000);

  it("TC-API-004-003 (1) a Goods-only Order and a composite one: every PENDING_PAYMENT Item is CANCELED with the transaction time and nothing else changes; Items that are not PENDING_PAYMENT are left alone (UCR-030-003, BR-GDS-006)", async () => {
    const { eventId, profiles } = await world(2);
    const g1 = await seedGoods(admin, eventId, { capacity: 20 });
    const g2 = await seedGoods(admin, eventId, { capacity: 20 });
    const g3 = await seedGoods(admin, eventId, { capacity: 20 });
    const o1 = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const goodsOnly = await seedOrder(admin, {
      profile: P(profiles, 0),
      goods: [
        { goods: g1, quantity: 1 },
        { goods: g2, quantity: 2 },
      ],
    });
    // An Order whose lines are in other Item states than PENDING_PAYMENT (O-19): only the PENDING one is canceled.
    const mixed = await seedOrder(admin, {
      profile: P(profiles, 1),
      entry: [{ offering: o1, quantity: 1 }],
      goods: [
        { goods: g1, quantity: 1 },
        { goods: g2, quantity: 1, itemState: "CANCELED", allocation: "RELEASED" },
        { goods: g3, quantity: 1, itemState: "FULFILLABLE", allocation: "RELEASED" },
      ],
    });
    for (const order of [goodsOnly, mixed]) {
      const scope = scopeOf([order]);
      const before = await observeWorld(admin, scope);
      const t0 = await dbNow(admin);
      const result = await release(customerCancel(order));
      const t1 = await dbNow(admin);
      expect(result).toMatchObject({
        status: "released",
        released: { goodsOrderItems: order === goodsOnly ? 2 : 1 },
      });
      const after = await observeWorld(admin, scope);
      expectReleaseWrites(before, after, order.id, "CANCELED", { t0, t1 });
      expect(
        after.goodsOrderItems.map((row) => row.state),
        order === goodsOnly ? "Goods only" : "mixed",
      ).toEqual(
        order === goodsOnly ? ["CANCELED", "CANCELED"] : ["CANCELED", "CANCELED", "FULFILLABLE"],
      );
      expect(after.goodsHandoffs, "no Handoff, not even VOID").toEqual([]);
    }
  }, 30000);

  it("TC-API-004-003 (2) a counter that is short for both Offering and Inventory: consistency_review_required with ENT then GDS reviews opened; Order, Allocations, counters and Items are unchanged; two Cases (REL-REC-018, REL-REC-019)", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const o1 = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const g1 = await seedGoods(admin, eventId, { capacity: 20 });
    const order = await seedOrder(admin, {
      profile: p,
      entry: [{ offering: o1, quantity: 3 }],
      goods: [{ goods: g1, quantity: 2 }],
    });
    await setOfferingHeld(admin, o1.id, 1);
    await setInventoryHeld(admin, g1.id, 0);
    const scope = scopeOf([order]);
    const before = await observeWorld(admin, scope);
    const result = await release(customerCancel(order, { key: "synthetic-key-short" }));
    expect(result).toMatchObject({
      status: "consistency_review_required",
      order: { orderRef: order.ref, state: "PREPARED", purpose: "ENTRY_GOODS_PURCHASE" },
      reviews: [
        {
          reasonCode: "ENT_OFFERING_COUNTER_INCONSISTENT",
          epoch: 1,
          status: "opened",
          resolved: false,
        },
        {
          reasonCode: "GDS_INVENTORY_COUNTER_INCONSISTENT",
          epoch: 1,
          status: "opened",
          resolved: false,
        },
      ],
    });
    const after = await observeWorld(admin, scope);
    expect(after.cases).toHaveLength(2);
    expect(
      { ...after, cases: [], recordRows: [], records: [] },
      "nothing but the Cases changed",
    ).toEqual({
      ...before,
      cases: [],
      recordRows: [],
      records: [],
    });
    expect(after.records, "no Transport Idempotency record (REL-REC-018)").toEqual([]);
    const ent = after.cases.find((row) => row.reason_code === "ENT_OFFERING_COUNTER_INCONSISTENT");
    const gds = after.cases.find((row) => row.reason_code === "GDS_INVENTORY_COUNTER_INCONSISTENT");
    expect(ent?.details).toEqual({ target_refs: [o1.ref] });
    expect(gds?.details).toEqual({ target_refs: [g1.ref] });
  }, 30000);

  it("TC-API-004-003 (3) the same input again: both reviews converge on the same two Cases as existing, and the Case table keeps two rows (REL-REC-018, REL-REC-019)", async () => {
    const { eventId, profiles } = await world();
    const o1 = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const g1 = await seedGoods(admin, eventId, { capacity: 20 });
    const order = await seedOrder(admin, {
      profile: P(profiles, 0),
      entry: [{ offering: o1, quantity: 3 }],
      goods: [{ goods: g1, quantity: 2 }],
    });
    await setOfferingHeld(admin, o1.id, 1);
    await setInventoryHeld(admin, g1.id, 0);
    const scope = scopeOf([order]);
    const input = customerCancel(order, { key: "synthetic-key-again" });
    const first = await release(input);
    const opened = await observeWorld(admin, scope);
    const again = await release(input);
    expect(first.status).toBe("consistency_review_required");
    expect(again).toMatchObject({
      status: "consistency_review_required",
      reviews: [
        { reasonCode: "ENT_OFFERING_COUNTER_INCONSISTENT", epoch: 1, status: "existing" },
        { reasonCode: "GDS_INVENTORY_COUNTER_INCONSISTENT", epoch: 1, status: "existing" },
      ],
    });
    const caseRefs = (outcome: Result) =>
      (outcome as ReviewRequiredLike).reviews.map((review) => review.caseRef);
    expect(caseRefs(again)).toEqual(caseRefs(first));
    expect(await observeWorld(admin, scope), "the retry changed nothing").toEqual(opened);
  }, 30000);

  it("TC-API-004-003 (4) after an administrator resolved both Cases the same incident opens epoch-2 Cases (two more rows); a retry then converges on them (REL-REC-013, REL-REC-019)", async () => {
    const { eventId, profiles } = await world();
    const o1 = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const g1 = await seedGoods(admin, eventId, { capacity: 20 });
    const order = await seedOrder(admin, {
      profile: P(profiles, 0),
      entry: [{ offering: o1, quantity: 3 }],
      goods: [{ goods: g1, quantity: 2 }],
    });
    await setOfferingHeld(admin, o1.id, 1);
    await setInventoryHeld(admin, g1.id, 0);
    const scope = scopeOf([order]);
    await release(customerCancel(order));
    expect(await resolveCasesOf(admin, order.id)).toBe(2);
    const resolved = await observeWorld(admin, scope);
    const next = await release(customerCancel(order));
    expect(next).toMatchObject({
      status: "consistency_review_required",
      reviews: [
        { reasonCode: "ENT_OFFERING_COUNTER_INCONSISTENT", epoch: 2, status: "opened" },
        { reasonCode: "GDS_INVENTORY_COUNTER_INCONSISTENT", epoch: 2, status: "opened" },
      ],
    });
    const after = await observeWorld(admin, scope);
    expect(after.cases).toHaveLength(4);
    expect(after.cases.slice(0, 2), "the resolved Cases are not touched").toEqual(resolved.cases);
    expect(after.cases.map((row) => row.dedupe_key).sort()).toEqual(
      [
        caseKey("ENT_OFFERING_COUNTER_INCONSISTENT", order.ref, 1),
        caseKey("ENT_OFFERING_COUNTER_INCONSISTENT", order.ref, 2),
        caseKey("GDS_INVENTORY_COUNTER_INCONSISTENT", order.ref, 1),
        caseKey("GDS_INVENTORY_COUNTER_INCONSISTENT", order.ref, 2),
      ].sort(),
    );
    const again = await release(customerCancel(order));
    expect(again).toMatchObject({
      reviews: [
        { epoch: 2, status: "existing" },
        { epoch: 2, status: "existing" },
      ],
    });
    expect((await observeWorld(admin, scope)).cases).toEqual(after.cases);
  }, 30000);

  it("TC-API-004-003 (5) the shortage grows between attempts (first only O1, then O1 and O2): the retry converges on the existing Case and its details stay [O1] (REL-REC-019 fourth item, REL-REC-008)", async () => {
    const { eventId, profiles } = await world();
    const o1 = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const o2 = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const order = await seedOrder(admin, {
      profile: P(profiles, 0),
      entry: [
        { offering: o1, quantity: 2 },
        { offering: o2, quantity: 2 },
      ],
    });
    await setOfferingHeld(admin, o1.id, 1);
    const scope = scopeOf([order]);
    const firstTry = await release(customerCancel(order));
    expect(firstTry).toMatchObject({
      status: "consistency_review_required",
      reviews: [{ reasonCode: "ENT_OFFERING_COUNTER_INCONSISTENT", status: "opened" }],
    });
    const opened = await observeWorld(admin, scope);
    expect(opened.cases).toHaveLength(1);
    expect(opened.cases[0]?.details).toEqual({ target_refs: [o1.ref] });
    await setOfferingHeld(admin, o2.id, 0);
    const secondTry = await release(customerCancel(order));
    expect(secondTry).toMatchObject({
      status: "consistency_review_required",
      reviews: [{ reasonCode: "ENT_OFFERING_COUNTER_INCONSISTENT", epoch: 1, status: "existing" }],
    });
    const after = await observeWorld(admin, scope);
    expect(after.cases, "every column of the Case is as it was created, details included").toEqual(
      opened.cases,
    );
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
    // updated_at is greatest(the transaction's time, trunc_ms(old) + 1 ms): DB-TIM-003, DB-TIM-004 (UCR-100-007).
    expect(inventory).toMatchObject({
      capacity: 20,
      updated_at: await expectedCounterUpdatedAt(
        admin,
        terminalAt,
        rowOf(before.inventories, "goods_id", g1.id).updated_at as string,
      ),
    });
    expect(rowOf(after.inventories, "goods_id", g2.id)).toEqual(
      rowOf(before.inventories, "goods_id", g2.id),
    );
    expect(counters(after, "inventories", g2.id)).toEqual({ held: 0, committed: 4 });
    expect(await counterMismatches(admin, scope)).toEqual([]);
    // UCR-030-003 / BR-GDS-006: the Item is CANCELED (expectReleaseWrites), and the CONFIRMED Order's Item is not touched.
    expect(result).toMatchObject({ released: { goodsOrderItems: 1 } });
    expect(rowOf(after.goodsOrderItems, "order_id", order.id)).toMatchObject({
      state: "CANCELED",
      updated_at: terminalAt,
    });
    expect(rowOf(after.goodsOrderItems, "order_id", sold.id)).toMatchObject({
      state: "FULFILLABLE",
    });
  }, 30000);

  it("TC-DB-GDS-004-002 a server job's EXPIRED (PREPARED) and PAYMENT_FAILED (AWAITING_PAYMENT) release cancel the PENDING_PAYMENT Goods Order Item the same way (UCR-030-003, BR-GDS-006)", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const g1 = await seedGoods(admin, eventId, { capacity: 20 });
    const g2 = await seedGoods(admin, eventId, { capacity: 20 });
    const prepared = await seedOrder(admin, { profile: p, goods: [{ goods: g1, quantity: 2 }] });
    const awaiting = await seedOrder(admin, {
      profile: p,
      state: "AWAITING_PAYMENT",
      goods: [{ goods: g2, quantity: 1 }],
      attempts: ["SUCCEEDED"],
    });
    for (const [order, input, terminal] of [
      [prepared, systemExpiry(prepared), "EXPIRED"],
      [
        awaiting,
        {
          orderRef: awaiting.ref,
          actor: { kind: "SYSTEM" },
          to: "PAYMENT_FAILED",
          from: ["AWAITING_PAYMENT"],
          paymentCheck: {
            kind: "PROVIDER_VERIFIED_UNPAID",
            checkoutAttemptRef: P(awaiting.attemptRefs, 0),
          },
          idempotency: null,
        } satisfies ReleaseInputLike,
        "PAYMENT_FAILED",
      ],
    ] as const) {
      const scope = scopeOf([order]);
      const before = await observeWorld(admin, scope);
      const t0 = await dbNow(admin);
      const result = await release(input);
      const t1 = await dbNow(admin);
      expect(result, terminal).toMatchObject({
        status: "released",
        released: { goodsAllocations: 1, goodsOrderItems: 1 },
      });
      const after = await observeWorld(admin, scope);
      expectReleaseWrites(before, after, order.id, terminal, { t0, t1 });
      expect(rowOf(after.goodsOrderItems, "order_id", order.id).state, terminal).toBe("CANCELED");
    }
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

  it("TC-PAY-FLR-002-201 (c) AWAITING_PAYMENT (record committed before the Provider operation, RECORDED_BEFORE_PROVIDER): a provider verdict about an Attempt that is not the latest, or that does not exist, is payment_check_stale and the record is untouched; the latest releases and still leaves the record as it was", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const o = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const order = await seedOrder(admin, {
      profile: p,
      state: "AWAITING_PAYMENT",
      entry: [{ offering: o, quantity: 2 }],
      attempts: ["FAILED", "SUCCEEDED"],
    });
    await recordBeforeProvider(pool, order);
    const scope = scopeOf([order]);
    const before = await observeWorld(admin, scope);
    expect(before.recordRows, "step 2 wrote exactly one record").toHaveLength(1);
    for (const ref of [P(order.attemptRefs, 0), randomUUID()]) {
      expect(await release(customerCancelAwaiting(order, ref))).toMatchObject({
        status: "payment_check_stale",
        order: { state: "AWAITING_PAYMENT" },
      });
      expect(
        await observeWorld(admin, scope),
        "nothing changes, record rows and xmin included",
      ).toEqual(before);
    }
    const t0 = await dbNow(admin);
    const result = await release(customerCancelAwaiting(order, P(order.attemptRefs, 1)));
    const t1 = await dbNow(admin);
    expect(result).toMatchObject({ status: "released", order: { state: "CANCELED" } });
    const after = await observeWorld(admin, scope);
    expectReleaseWrites(before, after, order.id, "CANCELED", { t0, t1 });
    expect(after.recordRows, "the release neither inserts nor updates the record").toEqual(
      before.recordRows,
    );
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

  it("TC-PAY-FLR-004-201 the SYSTEM path never reads business_profiles: a role holding the release privileges of app_api_runtime but nothing on business_profiles (as app_reconciliation_runtime is after 0001) releases [PREPARED] and [AWAITING_PAYMENT] and opens a shortage Case", async () => {
    // L3-4 gives app_reconciliation_runtime the release columns in its own migration (plan Q10); 0001 revokes every
    // business_profiles privilege from it. Here that role gets, in this test's own database, exactly the table and column
    // privileges app_api_runtime holds in schema app outside business_profiles that it lacks, and they are revoked again.
    const RECON = "app_reconciliation_runtime";
    const missing = (
      await admin.query<{ kind: string; name: string; column: string | null; privilege: string }>(
        `WITH api AS (
           SELECT CASE c.relkind WHEN 'S' THEN 'SEQUENCE' ELSE 'TABLE' END AS kind, c.relname AS name,
                  NULL::text AS col, a.privilege_type AS privilege
             FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace, aclexplode(c.relacl) a
            WHERE n.nspname = 'app' AND a.grantee = 'app_api_runtime'::regrole
           UNION ALL
           SELECT 'TABLE', c.relname, att.attname::text, a.privilege_type
             FROM pg_attribute att JOIN pg_class c ON c.oid = att.attrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace, aclexplode(att.attacl) a
            WHERE n.nspname = 'app' AND a.grantee = 'app_api_runtime'::regrole AND att.attnum > 0
              AND NOT att.attisdropped
         ), recon AS (
           SELECT c.relname AS name, NULL::text AS col, a.privilege_type AS privilege
             FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace, aclexplode(c.relacl) a
            WHERE n.nspname = 'app' AND a.grantee = $1::regrole
           UNION ALL
           SELECT c.relname, att.attname::text, a.privilege_type
             FROM pg_attribute att JOIN pg_class c ON c.oid = att.attrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace, aclexplode(att.attacl) a
            WHERE n.nspname = 'app' AND a.grantee = $1::regrole AND att.attnum > 0 AND NOT att.attisdropped
         )
         SELECT kind, name, col AS "column", privilege FROM api
          WHERE name <> 'business_profiles'
            AND NOT EXISTS (SELECT 1 FROM recon r WHERE r.name = api.name
                              AND r.col IS NOT DISTINCT FROM api.col AND r.privilege = api.privilege)
          ORDER BY name, col NULLS FIRST, privilege`,
        [RECON],
      )
    ).rows;
    expect(missing.length, "the release privileges are not already granted").toBeGreaterThan(0);
    const statement = (verb: "GRANT" | "REVOKE", row: (typeof missing)[number]): string =>
      `${verb} ${row.privilege}${row.column === null ? "" : ` ("${row.column}")`} ON ${row.kind} app."${row.name}" ${verb === "GRANT" ? "TO" : "FROM"} ${RECON}`;
    for (const row of missing) await admin.query(statement("GRANT", row));
    // A generic plan keeps every sub-query of the statement, so a Profile sub-query that a custom plan folds away for a
    // NULL owner would still be checked for privileges (42501). The session forces it, so this does not rest on folding.
    const recon = runtimePool(url as string, ca, 2, {
      role: RECON,
      applicationName: "r39x/test/reconciliation",
      extraOptions: "-c plan_cache_mode=force_generic_plan",
    });
    try {
      // The precondition: this role cannot read a Profile at all.
      const denied = await refusal(recon.query("SELECT 1 FROM app.business_profiles LIMIT 1"));
      expect(denied.code).toBe("42501");

      const { eventId, profiles } = await world();
      const p = P(profiles, 0);
      const o = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
      const g = await seedGoods(admin, eventId, { capacity: 20 });
      const prepared = await seedOrder(admin, {
        profile: p,
        entry: [{ offering: o, quantity: 1 }],
        goods: [{ goods: g, quantity: 1 }],
      });
      const awaiting = await seedOrder(admin, {
        profile: p,
        state: "AWAITING_PAYMENT",
        entry: [{ offering: o, quantity: 2 }],
        attempts: ["SUCCEEDED"],
      });
      const scope = scopeOf([prepared, awaiting]);
      expect(await release(systemExpiry(prepared), recon)).toMatchObject({
        status: "released",
        order: { state: "EXPIRED" },
        released: { entryAllocations: 1, goodsAllocations: 1, goodsOrderItems: 1 },
      });
      expect(
        await release(
          systemExpiry(awaiting, {
            from: ["AWAITING_PAYMENT"],
            paymentCheck: {
              kind: "PROVIDER_VERIFIED_UNPAID",
              checkoutAttemptRef: P(awaiting.attemptRefs, 0),
            },
          }),
          recon,
        ),
      ).toMatchObject({ status: "released", order: { state: "EXPIRED" } });
      const after = await observeWorld(admin, scope);
      expect(rowOf(after.orders, "id", prepared.id)).toMatchObject({ state: "EXPIRED" });
      expect(rowOf(after.orders, "id", awaiting.id)).toMatchObject({ state: "EXPIRED" });
      expect(after.records).toEqual([]);
      expect(await counterMismatches(admin, scope)).toEqual([]);

      // The shortage path counts the epoch and opens the Case under the same role (REL-REC-018, REL-REC-019).
      const short = await seedOrder(admin, { profile: p, entry: [{ offering: o, quantity: 3 }] });
      await setOfferingHeld(admin, o.id, 0);
      expect(await release(systemExpiry(short), recon)).toMatchObject({
        status: "consistency_review_required",
        reviews: [{ reasonCode: "ENT_OFFERING_COUNTER_INCONSISTENT", status: "opened", epoch: 1 }],
      });
      expect(
        rowOf((await observeWorld(admin, scopeOf([short]))).orders, "id", short.id).state,
      ).toBe("PREPARED");
    } finally {
      await recon.end();
      for (const row of missing) await admin.query(statement("REVOKE", row));
    }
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
    expect(
      stuck.goodsOrderItems.map((row) => row.state),
      "the Goods Order Item is not canceled when the Order UPDATE fails (BR-GDS-006: the same commit)",
    ).toEqual(["PENDING_PAYMENT"]);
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

describe("TC-API-IDM-006-004 the record of API-ORD-002 under CLAIM_IN_RELEASE: the same request is judged again on the current state (already_released, not replay), another content under the same key is reused, and only a success leaves a record (API-IDM-004, API-IDM-006, API-IDM-007, API-IDM-009, SPEC-110 §30)", () => {
  it("TC-API-IDM-006-004 released, then the same key and content: already_released (no replay status), no row, counter or record (xmin included) changes; another content under the same key: reused and nothing written", async () => {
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
    expect(released.recordRows).toHaveLength(1);

    // SPEC-110 §30 step 1: a matching record is a replay, which goes on to the state decision (CANCELED -> the CANCELED row).
    const second = await release(input);
    expect(second).toMatchObject({
      status: "already_released",
      order: { orderRef: order.ref, state: "CANCELED" },
    });
    expect((second as { status: string }).status, "`replay` is not a status any more").not.toBe(
      "replay",
    );
    expect(
      await observeWorld(admin, scope),
      "a second call changes no row, counter or record (INSERT, UPDATE or xmin)",
    ).toEqual(released);

    const other = customerCancel(order, {
      key: "synthetic-key-replay",
      request: "synthetic-request-B",
    });
    expect(await release(other)).toEqual({ status: "reused" });
    expect(await observeWorld(admin, scope), "reused writes nothing").toEqual(released);
  }, 30000);

  it("TC-API-IDM-006-004 not_found, state_conflict, payment_check_stale and consistency_review_required leave no record; already_released (claimed on a CANCELED Order) leaves one, once, naming the Order", async () => {
    const { eventId, profiles } = await world(2);
    const p = P(profiles, 0);
    const stranger = P(profiles, 1);
    const o = await seedOffering(admin, eventId, { capacity: 50, purchaseLimit: 9 });
    const short = await seedOffering(admin, eventId, { capacity: 50, purchaseLimit: 9 });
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
    const shortOrder = await seedOrder(admin, {
      profile: p,
      entry: [{ offering: short, quantity: 2 }],
    });
    await setOfferingHeld(admin, short.id, 0);
    const canceled = await seedOrder(admin, {
      profile: p,
      state: "CANCELED",
      entry: [{ offering: o, quantity: 1 }],
    });
    const scope = scopeOf([mine, confirmed, pending, shortOrder, canceled]);
    expect((await release(customerCancel({ ref: mine.ref, profile: stranger }))).status).toBe(
      "not_found",
    );
    expect((await release(customerCancel(confirmed))).status).toBe("state_conflict");
    expect((await release(customerCancel(pending))).status).toBe("payment_check_stale");
    expect((await release(customerCancel(shortOrder))).status).toBe("consistency_review_required");
    expect(
      (await observeWorld(admin, { ...scope, profileIds: [p.id, stranger.id] })).records,
    ).toEqual([]);

    const input = customerCancel(canceled, { key: "synthetic-key-noop" });
    expect((await release(input)).status).toBe("already_released");
    const world1 = await observeWorld(admin, scope);
    expect(world1.records).toEqual([
      expect.objectContaining({
        operation_id: "API-ORD-002",
        key_digest: hex(digestOf("synthetic-key-noop")),
        result_ref_type: "ORDER",
        result_refs: [canceled.ref],
      }),
    ]);
    // The NOOP success is judged again like any other request with the same key, and writes nothing more.
    expect((await release(input)).status).toBe("already_released");
    expect((await observeWorld(admin, scope)).recordRows).toEqual(world1.recordRows);
  }, 30000);
});

// ---- TC-DB-IDM-002-002 -------------------------------------------------------------------------------

describe("TC-DB-IDM-002-002 where the record of API-ORD-002 is written: AWAITING_PAYMENT is recorded before the Provider operation and the release never touches it; a matching record under CLAIM_IN_RELEASE is a replay that goes on to the state decision (SPEC-110 §30 steps 1, 2 and 4, DB-IDM-002 proviso, SPEC-100 §48, API-IDM-004, API-IDM-006, API-IDM-007, REL-REC-018)", () => {
  /** An AWAITING_PAYMENT Order whose step 2 record is already committed (as 2e-3 does before the Provider operation). */
  async function awaitingWithRecord(options: { record?: boolean } = {}) {
    const { eventId, profiles } = await world();
    const o = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const order = await seedOrder(admin, {
      profile: P(profiles, 0),
      state: "AWAITING_PAYMENT",
      entry: [{ offering: o, quantity: 2 }],
      attempts: ["FAILED", "SUCCEEDED"],
    });
    if (options.record !== false) await recordBeforeProvider(pool, order);
    return { o, order, scope: scopeOf([order]) };
  }

  it("TC-DB-IDM-002-002 (a) RECORDED_BEFORE_PROVIDER: released, and the record table has the same rows, every column and xmin (no INSERT, no UPDATE)", async () => {
    const { order, scope } = await awaitingWithRecord();
    const before = await observeWorld(admin, scope);
    expect(before.recordRows).toHaveLength(1);
    expect(before.recordRows[0]).toMatchObject({
      operation_id: "API-ORD-002",
      result_ref_type: "ORDER",
      result_refs: [order.ref],
    });
    const t0 = await dbNow(admin);
    const result = await release(customerCancelAwaiting(order, P(order.attemptRefs, 1)));
    const t1 = await dbNow(admin);
    expect(result).toMatchObject({
      status: "released",
      order: { state: "CANCELED" },
      released: { entryAllocations: 1 },
    });
    const after = await observeWorld(admin, scope);
    expectReleaseWrites(before, after, order.id, "CANCELED", { t0, t1 });
    expect(after.recordRows).toEqual(before.recordRows);
  }, 30000);

  it("TC-DB-IDM-002-002 (b) RECORDED_BEFORE_PROVIDER and a short counter: consistency_review_required with one Case, the step 2 record stays untouched (SPEC-110 Acceptance 58); the same input again converges on the same Case as existing", async () => {
    const { o, order, scope } = await awaitingWithRecord();
    await setOfferingHeld(admin, o.id, 1);
    const before = await observeWorld(admin, scope);
    const result = await release(customerCancelAwaiting(order, P(order.attemptRefs, 1)));
    expect(result).toMatchObject({
      status: "consistency_review_required",
      order: { state: "AWAITING_PAYMENT" },
      reviews: [{ reasonCode: "ENT_OFFERING_COUNTER_INCONSISTENT", status: "opened", epoch: 1 }],
    });
    const after = await observeWorld(admin, scope);
    expect(after.cases).toHaveLength(1);
    expect(after.recordRows, "the record of step 2 remains, unchanged").toEqual(before.recordRows);
    expect({ ...after, cases: [] }).toEqual({ ...before, cases: [] });
    const again = await release(customerCancelAwaiting(order, P(order.attemptRefs, 1)));
    expect(again).toMatchObject({ reviews: [{ status: "existing", epoch: 1 }] });
    expect(await observeWorld(admin, scope)).toEqual(after);
  }, 30000);

  it("TC-DB-IDM-002-002 (c) RECORDED_BEFORE_PROVIDER with state_conflict (the Order is already EXPIRED) and with payment_check_stale (an Attempt that is not the latest): nothing changes and the step 2 record remains", async () => {
    const { eventId, profiles } = await world(1);
    const p = P(profiles, 0);
    const o = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const expired = await seedOrder(admin, {
      profile: p,
      state: "EXPIRED",
      entry: [{ offering: o, quantity: 1 }],
      attempts: ["SUCCEEDED"],
    });
    const stale = await seedOrder(admin, {
      profile: p,
      state: "AWAITING_PAYMENT",
      entry: [{ offering: o, quantity: 1 }],
      attempts: ["FAILED", "SUCCEEDED"],
    });
    await recordBeforeProvider(pool, expired);
    await recordBeforeProvider(pool, stale);
    const scope = scopeOf([expired, stale]);
    const before = await observeWorld(admin, scope);
    expect(before.recordRows).toHaveLength(2);
    expect(await release(customerCancelAwaiting(expired, P(expired.attemptRefs, 0)))).toMatchObject(
      {
        status: "state_conflict",
        order: { state: "EXPIRED" },
      },
    );
    expect(await release(customerCancelAwaiting(stale, P(stale.attemptRefs, 0)))).toMatchObject({
      status: "payment_check_stale",
      order: { state: "AWAITING_PAYMENT" },
    });
    expect(await observeWorld(admin, scope)).toEqual(before);
  }, 30000);

  it("TC-DB-IDM-002-002 (d) RECORDED_BEFORE_PROVIDER when no step 2 record exists: the function does not check for it and does not write one (it trusts the caller): released, and the record table stays empty", async () => {
    const { order, scope } = await awaitingWithRecord({ record: false });
    const before = await observeWorld(admin, scope);
    expect(before.recordRows).toEqual([]);
    const t0 = await dbNow(admin);
    const result = await release(customerCancelAwaiting(order, P(order.attemptRefs, 1)));
    const t1 = await dbNow(admin);
    expect(result.status).toBe("released");
    const after = await observeWorld(admin, scope);
    expectReleaseWrites(before, after, order.id, "CANCELED", { t0, t1 });
    expect(after.recordRows).toEqual([]);
    expect(after.records).toEqual([]);
  }, 30000);

  it("TC-DB-IDM-002-002 (e) CLAIM_IN_RELEASE meets a matching record that another request committed first: an Order that has since moved to AWAITING_PAYMENT is state_conflict (not replay, not a 200-like answer); one that is CANCELED is already_released; the record is unchanged either way and nothing more is written", async () => {
    const { eventId, profiles } = await world(1);
    const p = P(profiles, 0);
    const o = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const moved = await seedOrder(admin, {
      profile: p,
      state: "AWAITING_PAYMENT",
      entry: [{ offering: o, quantity: 1 }],
      attempts: ["SUCCEEDED"],
    });
    const done = await seedOrder(admin, {
      profile: p,
      state: "CANCELED",
      entry: [{ offering: o, quantity: 1 }],
    });
    await recordBeforeProvider(pool, moved, {
      key: "synthetic-key-e1",
      request: "synthetic-request-e1",
    });
    await recordBeforeProvider(pool, done, {
      key: "synthetic-key-e2",
      request: "synthetic-request-e2",
    });
    const scope = scopeOf([moved, done]);
    const before = await observeWorld(admin, scope);
    const conflict = await release(
      customerCancel(moved, { key: "synthetic-key-e1", request: "synthetic-request-e1" }),
    );
    expect(conflict).toMatchObject({
      status: "state_conflict",
      order: { state: "AWAITING_PAYMENT" },
    });
    expect(conflict.status).not.toBe("replay");
    const noop = await release(
      customerCancel(done, { key: "synthetic-key-e2", request: "synthetic-request-e2" }),
    );
    expect(noop).toMatchObject({ status: "already_released", order: { state: "CANCELED" } });
    expect(await observeWorld(admin, scope), "no row, counter or record (xmin) changed").toEqual(
      before,
    );
  }, 30000);
});

// ---- TC-DB-TXN-005-005 --------------------------------------------------------------------------------

const ORDER_REF = "00000000-0000-4000-8000-0000000000e1";
const PROFILE_REF = "00000000-0000-4000-8000-0000000000e2";
const ATTEMPT_REF = "00000000-0000-4000-8000-0000000000e3";
const customer = (): ReleaseInputLike =>
  customerCancel({ ref: ORDER_REF, profile: { id: "0", ref: PROFILE_REF } });
const system = (): ReleaseInputLike => systemExpiry({ ref: ORDER_REF });
/**
 * A provider verdict. For a CUSTOMER cancelling [AWAITING_PAYMENT] the record is the one committed before the Provider
 * operation (RECORDED_BEFORE_PROVIDER, the valid shape (ii)), so that a case that breaks another rule breaks only that.
 */
const verified = (
  base: ReleaseInputLike,
  from: ReleaseInputLike["from"] = ["AWAITING_PAYMENT"],
): ReleaseInputLike => ({
  ...base,
  from,
  paymentCheck: { kind: "PROVIDER_VERIFIED_UNPAID", checkoutAttemptRef: ATTEMPT_REF },
  idempotency:
    base.idempotency?.kind === "CLAIM_IN_RELEASE" &&
    from.length === 1 &&
    from[0] === "AWAITING_PAYMENT"
      ? { kind: "RECORDED_BEFORE_PROVIDER" }
      : base.idempotency,
});
/** A sparse `from` of `length` whose only element is PREPARED at `at` (no element at all when `at` is omitted). */
const holey = (length: number, at?: number): unknown[] => {
  const states: unknown[] = new Array(length);
  if (at !== undefined) states[at] = "PREPARED";
  return states;
};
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
    // A hole is skipped by Array.prototype.some and every, so each index is checked (the SYSTEM path takes 2 entries).
    ["a SYSTEM `from` of length 2 with a hole after PREPARED", { ...system(), from: holey(2, 0) }],
    ["a SYSTEM `from` of length 2 with a hole before PREPARED", { ...system(), from: holey(2, 1) }],
    ["a SYSTEM `from` of length 1 that is a hole", { ...system(), from: holey(1) }],
    [
      "a CUSTOMER `from` of length 2 with a hole after PREPARED",
      { ...customer(), from: holey(2, 0) },
    ],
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
    // v5 (plan B-1, SPEC-110 §30 step 2): a CUSTOMER has exactly two valid shapes; each input breaks only the rule named.
    [
      "(6) a CUSTOMER with from [PREPARED, AWAITING_PAYMENT] (one source only, because the record position differs)",
      {
        ...customer(),
        from: ["PREPARED", "AWAITING_PAYMENT"],
        paymentCheck: { kind: "PROVIDER_VERIFIED_UNPAID", checkoutAttemptRef: ATTEMPT_REF },
        idempotency: { kind: "RECORDED_BEFORE_PROVIDER" },
      },
    ],
    [
      "(7) a CUSTOMER cancelling [AWAITING_PAYMENT] with CLAIM_IN_RELEASE (the record belongs before the Provider operation)",
      { ...verified(customer()), idempotency: customer().idempotency },
    ],
    [
      "(8) a CUSTOMER cancelling [PREPARED] with RECORDED_BEFORE_PROVIDER (a PREPARED cancellation claims in the release)",
      { ...customer(), idempotency: { kind: "RECORDED_BEFORE_PROVIDER" } },
    ],
    [
      "(9) a CUSTOMER cancelling [PREPARED] with PROVIDER_VERIFIED_UNPAID (PREPARED has no Checkout Session verdict)",
      { ...verified(customer(), ["PREPARED"]), idempotency: customer().idempotency },
    ],
    ["(10) an unknown idempotency kind", { ...customer(), idempotency: { kind: "CLAIM_LATER" } }],
    [
      "(10) CLAIM_IN_RELEASE without a request digest",
      {
        ...customer(),
        idempotency: {
          kind: "CLAIM_IN_RELEASE",
          operationId: "API-ORD-002",
          keyDigest: new Uint8Array(32),
        },
      },
    ],
    [
      "(10) CLAIM_IN_RELEASE without kind (the v4 shape)",
      {
        ...customer(),
        idempotency: {
          operationId: "API-ORD-002",
          keyDigest: new Uint8Array(32),
          requestDigest: new Uint8Array(32),
        },
      },
    ],
    [
      "(10) RECORDED_BEFORE_PROVIDER carrying a digest",
      {
        ...verified(customer()),
        idempotency: { kind: "RECORDED_BEFORE_PROVIDER", keyDigest: new Uint8Array(32) },
      },
    ],
    [
      "(10) RECORDED_BEFORE_PROVIDER carrying an operation id",
      {
        ...verified(customer()),
        idempotency: { kind: "RECORDED_BEFORE_PROVIDER", operationId: "API-ORD-002" },
      },
    ],
    [
      "(11) a SYSTEM actor with RECORDED_BEFORE_PROVIDER (a server job has no record)",
      { ...system(), idempotency: { kind: "RECORDED_BEFORE_PROVIDER" } },
    ],
  ];
  // The control of the list above: the three valid shapes are not refused by the input check, so a RangeError in a case
  // above is the rule it names and not a general refusal of the v5 shape (the fake pool answers with empty rows, so the
  // call ends in some other error after it connected).
  it("TC-DB-TXN-005-005 the valid v5 inputs pass the input check and reach the database: CUSTOMER (i) [PREPARED] with CLAIM_IN_RELEASE, CUSTOMER (ii) [AWAITING_PAYMENT] with RECORDED_BEFORE_PROVIDER, and SYSTEM with null", async () => {
    const valid: [string, ReleaseInputLike][] = [
      ["CUSTOMER (i)", customer()],
      [
        "CUSTOMER (ii)",
        {
          ...verified(customer()),
          idempotency: { kind: "RECORDED_BEFORE_PROVIDER" },
        },
      ],
      ["SYSTEM", system()],
    ];
    for (const [label, input] of valid) {
      const fake = createFakePool();
      const outcome = await release(input, fake.pool).then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
      expect(outcome, label).not.toBeInstanceOf(RangeError);
      expect(fake.connectAttempts(), `${label} reached the pool`).toBeGreaterThan(0);
    }
  });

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

describe("TC-DB-TXN-002-003 a 23514 after the shortage check is a defect of the check: thrown once, never read again, never classified, never turned into a Case (REL-DB-002, REL-GDS-004, REL-REC-018 last bullet, DI-030-004, DI-030-006)", () => {
  // The shortage itself (the v3 case of this id: an administrator lowered held_quantity) is TC-REL-REC-018-001 / -002. Here
  // the counters are sufficient when the release looks, and a test trigger makes the new held_quantity negative, so the
  // table's CHECK fails after the check passed.
  it("TC-DB-TXN-002-003 an Offering counter that goes negative after a sufficient check: 23514 ck_entry_ticket_offerings_held_quantity, not retried, no Case, nothing remains", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const o = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const order = await seedOrder(admin, { profile: p, entry: [{ offering: o, quantity: 3 }] });
    const scope = scopeOf([order]);
    const before = await observeWorld(admin, scope);
    expect(counters(before, "offerings", o.id).held, "the check would pass").toBe(3);
    events.length = 0;
    const fault = await installCounterGoesNegativeFault(admin, "entry");
    try {
      const error = await refusal(release(customerCancel(order)));
      expect(error).toMatchObject({
        code: "23514",
        constraint: "ck_entry_ticket_offerings_held_quantity",
      });
      expect(await fault.raised(), "the counter UPDATE ran once and was not run again").toBe(1);
    } finally {
      await fault.remove();
    }
    expect(
      events.filter((event) => event.event_name === "db.transaction.retry_scheduled"),
      "a constraint violation is not retried",
    ).toEqual([]);
    const after = await observeWorld(admin, scope);
    expect(after.cases, "a 23514 after the check is not a Case").toEqual([]);
    expect(after, "Order, Allocations, counters, Items and record are all as before").toEqual(
      before,
    );
  }, 30000);

  it("TC-DB-TXN-002-003 an Inventory counter that goes negative after a sufficient check: 23514 ck_goods_inventory_held_quantity, the Entry side of the composite Order is rolled back too, no Case, Items still PENDING_PAYMENT", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const o = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const g = await seedGoods(admin, eventId, { capacity: 20 });
    const order = await seedOrder(admin, {
      profile: p,
      entry: [{ offering: o, quantity: 1 }],
      goods: [{ goods: g, quantity: 3 }],
    });
    const scope = scopeOf([order]);
    const before = await observeWorld(admin, scope);
    events.length = 0;
    const fault = await installCounterGoesNegativeFault(admin, "goods");
    try {
      const error = await refusal(release(customerCancel(order)));
      expect(error).toMatchObject({
        code: "23514",
        constraint: "ck_goods_inventory_held_quantity",
      });
      expect(await fault.raised()).toBe(1);
    } finally {
      await fault.remove();
    }
    expect(events.filter((event) => event.event_name === "db.transaction.retry_scheduled")).toEqual(
      [],
    );
    const after = await observeWorld(admin, scope);
    expect(after.cases).toEqual([]);
    expect(after.goodsOrderItems.map((row) => row.state)).toEqual(["PENDING_PAYMENT"]);
    expect(after, "the Entry side is rolled back too").toEqual(before);
  }, 30000);
});

// ---- TC-REL-REC-018-001 / -002 ------------------------------------------------------------------------

describe("TC-REL-REC-018-001 a short Entry Offering counter is a Consistency Review: nothing is released, the Case is committed, and no record is written (REL-REC-018, REL-REC-019, REL-GDS-004, REL-REC-005, DB-ENT-002)", () => {
  it("TC-REL-REC-018-001 O1 (q=3) short, O2 (q=2) sufficient: consistency_review_required [ENT, opened, epoch 1]; the Order, its Allocations and both counters are unchanged; one Case naming the Order with details [O1] only", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const o1 = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const o2 = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const order = await seedOrder(admin, {
      profile: p,
      entry: [
        { offering: o1, quantity: 3 },
        { offering: o2, quantity: 2 },
      ],
    });
    await setOfferingHeld(admin, o1.id, 1);
    const scope = scopeOf([order]);
    const before = await observeWorld(admin, scope);
    const t0 = await dbNow(admin);
    const result = await release(customerCancel(order));
    const t1 = await dbNow(admin);
    expect(result).toMatchObject({
      status: "consistency_review_required",
      order: { orderRef: order.ref, state: "PREPARED", terminalAt: null },
      reviews: [
        {
          reasonCode: "ENT_OFFERING_COUNTER_INCONSISTENT",
          status: "opened",
          epoch: 1,
          resolved: false,
        },
      ],
    });
    expect((result as ReviewRequiredLike).reviews).toHaveLength(1);
    const after = await observeWorld(admin, scope);
    expect(
      { ...after, cases: [] },
      "the Order (state, terminal_at, updated_at), Allocations HELD with released_at NULL, O1 and O2 (O2 not lowered), Items and the record table are as before",
    ).toEqual({ ...before, cases: [] });
    expect(after.records, "REL-REC-018: no Transport Idempotency record").toEqual([]);
    expect(after.cases).toHaveLength(1);
    const row = after.cases[0] as Row;
    expect(row).toMatchObject({
      reason_code: "ENT_OFFERING_COUNTER_INCONSISTENT",
      order_id: order.id,
      dedupe_key: caseKey("ENT_OFFERING_COUNTER_INCONSISTENT", order.ref, 1),
      details: { target_refs: [o1.ref] },
      resolved_at: null,
      resolution_note: null,
    });
    expect(row.ref).toBe((result as ReviewRequiredLike).reviews[0]?.caseRef);
    for (const column of [
      "checkout_attempt_id",
      "payment_binding_id",
      "refund_record_id",
      "karaoke_slot_id",
      "karaoke_hold_id",
      "karaoke_reservation_id",
      "entry_ticket_id",
      "karaoke_ticket_id",
      "goods_order_item_id",
      "auth_subject",
    ])
      expect(row[column], column).toBeNull();
    expect(Object.keys(row.details as object), "no quantity or counter value in details").toEqual([
      "target_refs",
    ]);
    const openedAt = (
      await admin.query(
        "SELECT (extract(epoch FROM opened_at) * 1000)::float8 AS ms FROM app.consistency_review_cases WHERE id = $1::bigint",
        [row.id],
      )
    ).rows[0].ms as number;
    expect(openedAt, "opened_at is the transaction's time (DB-TIM-003)").toBeGreaterThanOrEqual(
      t0.getTime(),
    );
    expect(openedAt).toBeLessThanOrEqual(t1.getTime() + 1);
    expect(await counterMismatches(admin, scope)).toEqual([
      expect.objectContaining({ kind: "entry", id: o1.id }),
    ]);
  }, 30000);

  it("TC-REL-REC-018-001 both Offerings short: one Case, target_refs of both in ascending order; a server job (EXPIRED) gets the same answer; no audit event and no notification request", async () => {
    const { eventId, profiles } = await world();
    const o1 = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const o2 = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const order = await seedOrder(admin, {
      profile: P(profiles, 0),
      entry: [
        { offering: o2, quantity: 2 },
        { offering: o1, quantity: 3 },
      ],
    });
    await setOfferingHeld(admin, o1.id, 0);
    await setOfferingHeld(admin, o2.id, 1);
    const scope = scopeOf([order]);
    const before = await observeWorld(admin, scope);
    const result = await release(systemExpiry(order));
    expect(result).toMatchObject({
      status: "consistency_review_required",
      reviews: [{ reasonCode: "ENT_OFFERING_COUNTER_INCONSISTENT", status: "opened", epoch: 1 }],
    });
    const after = await observeWorld(admin, scope);
    expect(after.cases).toHaveLength(1);
    expect(((after.cases[0] as Row).details as { target_refs: string[] }).target_refs).toEqual(
      [o1.ref, o2.ref].sort(),
    );
    expect({ ...after, cases: [] }).toEqual({ ...before, cases: [] });
    expect(after.auditEvents).toBe(before.auditEvents);
    expect(after.notificationRequests).toBe(before.notificationRequests);
  }, 30000);
});

describe("TC-REL-REC-018-002 a short Goods Inventory counter is a Consistency Review of its own reason: the Goods Order Item stays PENDING_PAYMENT and nothing is released (REL-REC-018, DB-GDS-004, BR-GDS-006)", () => {
  it("TC-REL-REC-018-002 a Goods-only Order with the Inventory below the HELD quantity: reason GDS_INVENTORY_COUNTER_INCONSISTENT, details.target_refs [Goods], Item PENDING_PAYMENT, Order PREPARED", async () => {
    const { eventId, profiles } = await world();
    const g = await seedGoods(admin, eventId, { capacity: 20 });
    const order = await seedOrder(admin, {
      profile: P(profiles, 0),
      goods: [{ goods: g, quantity: 3 }],
    });
    await setInventoryHeld(admin, g.id, 2);
    const scope = scopeOf([order]);
    const before = await observeWorld(admin, scope);
    const result = await release(customerCancel(order));
    expect(result).toMatchObject({
      status: "consistency_review_required",
      order: { state: "PREPARED" },
      reviews: [{ reasonCode: "GDS_INVENTORY_COUNTER_INCONSISTENT", status: "opened", epoch: 1 }],
    });
    const after = await observeWorld(admin, scope);
    expect(after.goodsOrderItems.map((row) => row.state)).toEqual(["PENDING_PAYMENT"]);
    expect({ ...after, cases: [] }).toEqual({ ...before, cases: [] });
    expect(after.goodsHandoffs).toEqual([]);
    expect(after.cases).toHaveLength(1);
    expect(after.cases[0]).toMatchObject({
      reason_code: "GDS_INVENTORY_COUNTER_INCONSISTENT",
      order_id: order.id,
      dedupe_key: caseKey("GDS_INVENTORY_COUNTER_INCONSISTENT", order.ref, 1),
      details: { target_refs: [g.ref] },
    });
  }, 30000);

  it("TC-REL-REC-018-002 a composite Order where only the Goods is short: one GDS Case only, and the Entry side is not released either (all or nothing)", async () => {
    const { eventId, profiles } = await world();
    const o = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const g = await seedGoods(admin, eventId, { capacity: 20 });
    const order = await seedOrder(admin, {
      profile: P(profiles, 0),
      entry: [{ offering: o, quantity: 2 }],
      goods: [{ goods: g, quantity: 3 }],
    });
    await setInventoryHeld(admin, g.id, 0);
    const scope = scopeOf([order]);
    const before = await observeWorld(admin, scope);
    const result = await release(customerCancel(order));
    expect((result as ReviewRequiredLike).reviews).toHaveLength(1);
    expect(result).toMatchObject({
      status: "consistency_review_required",
      reviews: [{ reasonCode: "GDS_INVENTORY_COUNTER_INCONSISTENT" }],
    });
    const after = await observeWorld(admin, scope);
    expect(after.cases).toHaveLength(1);
    expect(counters(after, "offerings", o.id)).toEqual({ held: 2, committed: 0 });
    expect(
      after.entryAllocations.map((row) => row.state),
      "the Entry Allocation is still HELD",
    ).toEqual(["HELD"]);
    expect({ ...after, cases: [] }).toEqual({ ...before, cases: [] });
  }, 30000);
});

// ---- TC-REL-REC-019-001 --------------------------------------------------------------------------------

describe("TC-REL-REC-019-001 the dedupe key and its epoch: a retry converges, a resolved Case is followed by epoch + 1, a repaired counter releases, a lost COMMIT answer converges on the Case (REL-REC-019, REL-REC-013, REL-REC-008, REL-DB-006, DB-XFN-002)", () => {
  async function shortOrder() {
    const { eventId, profiles } = await world(1);
    const o1 = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const o2 = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const order = await seedOrder(admin, {
      profile: P(profiles, 0),
      entry: [
        { offering: o1, quantity: 2 },
        { offering: o2, quantity: 2 },
      ],
    });
    await setOfferingHeld(admin, o1.id, 1);
    return { o1, o2, order, scope: scopeOf([order]) };
  }

  it("TC-REL-REC-019-001 (a) a retry under another key, the same key, and a server job: existing every time, one Case row, no record (records stay 0 rows: nothing is claimed, so nothing is replayed)", async () => {
    const { order, scope } = await shortOrder();
    const first = await release(customerCancel(order, { key: "synthetic-key-a1" }));
    expect(first).toMatchObject({ reviews: [{ status: "opened", epoch: 1 }] });
    const opened = await observeWorld(admin, scope);
    for (const input of [
      customerCancel(order, { key: "synthetic-key-a2" }),
      customerCancel(order, { key: "synthetic-key-a1" }),
      systemExpiry(order),
    ]) {
      const again = await release(input);
      expect(again).toMatchObject({
        status: "consistency_review_required",
        reviews: [{ status: "existing", epoch: 1, resolved: false }],
      });
      expect((again as ReviewRequiredLike).reviews[0]?.caseRef).toBe(
        (first as ReviewRequiredLike).reviews[0]?.caseRef,
      );
    }
    const after = await observeWorld(admin, scope);
    expect(after.cases).toHaveLength(1);
    expect(after.recordRows, "records stay at 0 rows").toEqual([]);
    expect(after, "the retries changed no row at all").toEqual(opened);
  }, 30000);

  it("TC-REL-REC-019-001 (b) once an administrator resolved the Case the next call opens epoch-2 (the resolved Case is kept), and the call after that is existing", async () => {
    const { order, scope } = await shortOrder();
    await release(customerCancel(order));
    expect(await resolveCasesOf(admin, order.id)).toBe(1);
    const resolved = await observeWorld(admin, scope);
    const second = await release(customerCancel(order));
    expect(second).toMatchObject({ reviews: [{ status: "opened", epoch: 2, resolved: false }] });
    const third = await release(customerCancel(order));
    expect(third).toMatchObject({ reviews: [{ status: "existing", epoch: 2 }] });
    const after = await observeWorld(admin, scope);
    expect(after.cases).toHaveLength(2);
    expect(after.cases[0]).toEqual(resolved.cases[0]);
    expect(after.cases.map((row) => row.dedupe_key)).toEqual([
      caseKey("ENT_OFFERING_COUNTER_INCONSISTENT", order.ref, 1),
      caseKey("ENT_OFFERING_COUNTER_INCONSISTENT", order.ref, 2),
    ]);
  }, 30000);

  it("TC-REL-REC-019-001 (c) once the counter is repaired to the HELD quantity the call releases; the Case is not deleted and its resolved state is not changed", async () => {
    const { o1, order, scope } = await shortOrder();
    await release(customerCancel(order));
    const opened = await observeWorld(admin, scope);
    await setOfferingHeld(admin, o1.id, 2);
    const t0 = await dbNow(admin);
    const result = await release(customerCancel(order));
    const t1 = await dbNow(admin);
    expect(result).toMatchObject({ status: "released", released: { entryAllocations: 2 } });
    const after = await observeWorld(admin, scope);
    expectReleaseWrites(opened, after, order.id, "CANCELED", { t0, t1 });
    expect(after.cases, "the Case stays, unresolved, exactly as it was").toEqual(opened.cases);
  }, 30000);

  it("TC-REL-REC-019-001 (d) a lost COMMIT answer on the shortage path: commit_unknown, one Case in the database, and the same input then converges on it as existing", async () => {
    const { order, scope } = await shortOrder();
    const target = new URL(url as string);
    target.username = "app_api_runtime";
    target.password = "";
    const proxy = await startCommitAcknowledgementDropProxy(target, { mode: "drop_ack" });
    const lossy = new Pool({ connectionString: proxy.url, ssl: false, max: 1 });
    lossy.on("error", () => undefined);
    const input = customerCancel(order);
    try {
      expect(await release(input, lossy)).toEqual({ status: "commit_unknown" });
      expect(proxy.didDrop()).toBe(true);
    } finally {
      await lossy.end();
      await proxy.close();
    }
    const committed = await observeWorld(admin, scope);
    expect(committed.cases, "the Case was committed before the answer was lost").toHaveLength(1);
    expect(await release(input)).toMatchObject({
      status: "consistency_review_required",
      reviews: [{ status: "existing", epoch: 1 }],
    });
    expect(await observeWorld(admin, scope)).toEqual(committed);
  }, 60000);

  it("TC-REL-REC-019-001 (e) details are the snapshot of the creation: first only O1 is short, then O2 too; the retry converges on the same Case and every column is still as created (REL-REC-019 fourth item, REL-REC-008)", async () => {
    const { o1, o2, order, scope } = await shortOrder();
    await release(customerCancel(order));
    const opened = await observeWorld(admin, scope);
    expect(opened.cases[0]?.details).toEqual({ target_refs: [o1.ref] });
    await setOfferingHeld(admin, o2.id, 0);
    expect(await release(customerCancel(order))).toMatchObject({
      reviews: [{ status: "existing", epoch: 1 }],
    });
    expect((await observeWorld(admin, scope)).cases).toEqual(opened.cases);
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
    let result: Result;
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

  it("TC-API-IDM-004-005 drop_ack with a record: commit_unknown, the Order is released in the database, and the same input finds it already_released (the record is judged again) with the counter lowered once", async () => {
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
    // SPEC-110 §30: the record is judged again on the current state, and CANCELED answers already_released.
    expect(await release(input)).toMatchObject({
      status: "already_released",
      order: { state: "CANCELED" },
    });
    expect(await observeWorld(admin, scope), "the second call changes nothing").toEqual(committed);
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
