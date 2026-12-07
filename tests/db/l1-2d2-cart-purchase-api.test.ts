// PR-L1-2d-2 C1 (TC-API-004-001 [SPEC-170's formal case], TC-API-004-310, TC-API-004-311, G3 / G4 on a real PostgreSQL 17):
// API-PUR-CART-001 from an HTTP request to the database: createApp with createEntryPurchaseRepository (PR-L1-2c / 2c-2,
// the one repository behind both `entryPurchases` and `cartPurchases`, plan I-3) and createPurchaseEligibilityRepository
// (PR-L1-2b) on the app_api_runtime role over verified TLS, the in-memory rate limit, a scripted Checkout port, and a stub
// Principal source that names a real Business Profile row (the real Neon Auth is not under test). SPEC-110
// API-PUR-CART-001 (Success, Conflict, Currency, Idempotency, Compatibility), §24.1, §29 step 2 / 7, §50, §51, §52;
// SPEC-100 DB-TXN-002..005, DB-IDM-001 / 002; API-IDM-001 / 004 / 006 / 007 / 010; BR-ORD-013 / 014; BR-SAL-009; DI-030-013;
// PAY-ORD-006; REL-DB-002 / 006 / 009; REL-PAY-001 / 002; TST-GEN-004 (DB behaviour is judged on a real database, not on a
// double). Every result is read back on a fresh administrator connection (TST-CON "fresh connection"); each case creates
// its own Event, Offerings, Goods and Profiles. Faults are the commit proxy, a pool that cannot connect and a real
// statement timeout (a table lock held by the setup session); nothing is patched in production code. The concurrency of
// the same Operation is TC-API-004-001 in l1-2d2-cart-purchase-api-concurrency.test.ts.
// Needs TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them. Synthetic data only.
// G8 (the Web's compatibility path) is not run: the Web is not connected to the real API (plan D-10).
// Written before the route exists: until PR-L1-2d-2 C4 every case fails because the Cart route is not mounted (404).
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { keyDigest, requestDigest } from "../../apps/api/src/api/middleware/idempotency.ts";
import { derivePurchaseCauseKey } from "../../packages/application/src/index.ts";
import {
  createEntryPurchaseRepository,
  createPurchaseEligibilityRepository,
} from "../../packages/db/src/index.ts";
import {
  createCheckoutActivationDouble,
  errorOf,
  KEY,
  purchaseStartDbApp,
  SYNTHETIC_CHECKOUT_URL,
} from "../harness/api/purchase-start-rig.ts";
import { startCommitAcknowledgementDropProxy } from "../harness/db/commit-proxy.ts";
import {
  hex,
  offeringCounters,
  runtimePool,
  type Seeded,
  seedEvent,
  seedOffering,
  seedPastAllocation,
  seedProfiles,
} from "../harness/db/entry-purchase-fixtures.ts";
import { createFakePool } from "../harness/db/fake-pool.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import {
  type CartScope,
  cartSnapshot,
  inventoryCounters,
  observeCart,
  seedGoods,
  seedPastGoodsAllocation,
} from "../harness/db/goods-purchase-fixtures.ts";
import { fingerprintAllTables } from "../harness/db/purchase-eligibility-rows.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

// A case seeds, requests and fingerprints every table: well above the 5 s default on a loaded runner.
vi.setConfig({ testTimeout: 60000 });

const SECOND_KEY = "synthetic-key-0000000002";
const ENTRY_PURPOSE = "ENTRY_TICKET_PURCHASE";
const GOODS_PURPOSE = "GOODS_PURCHASE";
const MIXED_PURPOSE = "ENTRY_GOODS_PURCHASE";
const PURCHASE_STARTED = "payment.order.purchase_started";

let admin: Client;
let ca: string;
let pool: Pool;

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  await installSyntheticDirectory(admin);
  ca = await readFile(caPath as string, "utf8");
  pool = runtimePool(url as string, ca, 4);
});
afterAll(async () => {
  await pool?.end();
  await admin?.end();
});

type Who = Seeded & { readonly subject: string };
const first = <T>(list: readonly T[], index = 0): T => {
  const value = list[index];
  if (value === undefined) throw new Error("fixture missing");
  return value;
};

/** A fresh Event with `count` Business Profiles, each with the Auth Subject the stub Principal source reports. */
async function world(count = 1): Promise<{ eventId: string; people: Who[] }> {
  const eventId = await seedEvent(admin);
  const profiles = await seedProfiles(admin, count);
  const subjects = (
    await admin.query(
      "SELECT id::text AS id, auth_subject::text AS subject FROM app.business_profiles WHERE id = ANY($1::bigint[])",
      [profiles.map((profile) => profile.id)],
    )
  ).rows as { id: string; subject: string }[];
  const people = profiles.map((profile) => ({
    ...profile,
    subject: subjects.find((row) => row.id === profile.id)?.subject ?? "",
  }));
  return { eventId, people };
}

/** One app over the real repositories; `txPool` replaces the pool of the Transaction only (a fault), as `entryPool` does for 2d. */
function appFor(
  who: Who,
  options: {
    checkout?: ReturnType<typeof createCheckoutActivationDouble>;
    txPool?: Pool;
    eligibilityPool?: Pool;
    overrides?: Record<string, unknown>;
  } = {},
) {
  const repository = createEntryPurchaseRepository(options.txPool ?? pool);
  return purchaseStartDbApp({
    entryPurchases: repository,
    cartPurchases: repository,
    eligibility: createPurchaseEligibilityRepository(options.eligibilityPool ?? pool),
    ...(options.checkout ? { checkout: options.checkout } : {}),
    ...(options.overrides ? { overrides: options.overrides } : {}),
    subject: who.subject,
    profileRef: who.ref,
    profileId: who.id,
  });
}

type Wire =
  | { kind: "ENTRY"; offering_ref: string; quantity: number }
  | { kind: "GOODS"; goods_ref: string; quantity: number };
const e = (offering: Seeded, quantity = 1): Wire => ({
  kind: "ENTRY",
  offering_ref: offering.ref,
  quantity,
});
const g = (goods: Seeded, quantity = 1): Wire => ({
  kind: "GOODS",
  goods_ref: goods.ref,
  quantity,
});
const cart = (...items: Wire[]) => ({ items });
const refOf = (item: Wire) => (item.kind === "ENTRY" ? item.offering_ref : item.goods_ref);
const scopeOf = (
  people: readonly Who[],
  offerings: readonly Seeded[],
  goods: readonly Seeded[],
): CartScope => ({
  profileIds: people.map((person) => person.id),
  offeringIds: offerings.map((offering) => offering.id),
  goodsIds: goods.map((item) => item.id),
});
const orderRefOf = async (res: Response) =>
  ((await res.json()) as { data: { order_ref: string } }).data.order_ref;
const causeOf = (who: Who, items: readonly Wire[], key = KEY) =>
  derivePurchaseCauseKey({
    principalProfileRef: who.ref,
    keyDigest: keyDigest(key),
    items: items.map((item) => ({ kind: item.kind, ref: refOf(item), quantity: item.quantity })),
  });
const startedOf = (app: ReturnType<typeof appFor>) =>
  app.records.filter((record) => record.event_name === PURCHASE_STARTED);
/** An Offering that cannot be bought: another Profile's HELD Allocation uses up its capacity. */
async function soldOutOffering(eventId: string, otherProfileId: string, currency = "JPY") {
  const offering = await seedOffering(admin, eventId, { currency, capacity: 2, purchaseLimit: 5 });
  await seedPastAllocation(admin, {
    profileId: otherProfileId,
    offeringId: offering.id,
    quantity: 2,
    allocationState: "HELD",
    orderState: "PREPARED",
  });
  return offering;
}

describe("TC-API-004-001 a new Cart writes the Order, Items, Allocations, Goods Order Items, counters and replay record in one transaction, then Checkout starts after the commit (API-PUR-CART-001, FR-CRT-007, BR-ORD-013, DI-030-013, DB-TXN-002..005, API-IDM-004, DB-IDM-001 / 002, REL-PAY-001)", () => {
  it("TC-API-004-001 an Entry-only Cart: 201 with purpose ENTRY_TICKET_PURCHASE; one PREPARED Order of the Principal's Profile at the Offering's price, one Item, one HELD Allocation, held + 2, one record of digests and the Order's reference only", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const offering = await seedOffering(admin, eventId, {
      unitAmount: 3000,
      capacity: 10,
      purchaseLimit: 4,
    });
    const items = [e(offering, 2)];
    const checkout = createCheckoutActivationDouble();
    let visibleAtCall = -1;
    checkout.onCall(async (request) => {
      // A fresh connection: the Order is committed before the port is called (REL-PAY-001, DB-TXN-003).
      const rows = await admin.query("SELECT state FROM app.orders WHERE public_ref = $1::uuid", [
        request.orderRef,
      ]);
      visibleAtCall = rows.rows.length;
    });
    const res = await appFor(me, { checkout }).postCart(cart(...items));
    expect(res.status).toBe(201);
    const data = ((await res.json()) as { data: Record<string, unknown> }).data;
    expect(data).toEqual({
      order_ref: expect.any(String),
      purpose: ENTRY_PURPOSE,
      state: "AWAITING_PAYMENT",
      checkout: expect.objectContaining({ url: SYNTHETIC_CHECKOUT_URL }),
    });
    const orderRef = data.order_ref as string;
    expect(visibleAtCall).toBe(1);
    expect(checkout.calls).toEqual([{ orderRef, principalProfileRef: me.ref }]);
    const seen = await observeCart(admin, orderRef, me.id);
    expect(seen.order).toMatchObject({
      ref: orderRef,
      customer: me.id,
      purpose: ENTRY_PURPOSE,
      state: "PREPARED",
      currency: "JPY",
      total: "6000",
      cause: causeOf(me, items),
    });
    expect(seen.items).toEqual([
      expect.objectContaining({
        line_no: 1,
        quantity: 2,
        unit_amount: "3000",
        offering_ref: offering.ref,
        goods_ref: null,
        line_total: "6000",
      }),
    ]);
    expect(seen.entryAllocations).toEqual([
      expect.objectContaining({ quantity: 2, state: "HELD", purpose: ENTRY_PURPOSE }),
    ]);
    expect(seen.goodsOrderItems).toEqual([]);
    expect(seen.goodsAllocations).toEqual([]);
    expect(await offeringCounters(admin, offering.id)).toEqual({ held: 2, committed: 0 });
    expect(seen.records).toEqual([
      {
        operation_id: "API-PUR-CART-001",
        key_digest: hex(keyDigest(KEY)),
        request_digest: hex(requestDigest({ params: {}, query: {}, body: { items } })),
        result_ref_type: "ORDER",
        result_refs: [orderRef],
      },
    ]);
    // The Checkout URL and the raw Idempotency-Key are in no row (DB-IDM-001, SEC-API-020).
    for (const table of ["orders", "order_items", "idempotency_records"]) {
      const leaked = await admin.query(
        `SELECT count(*)::int AS n FROM app.${table} t WHERE t::text LIKE '%checkout.example.com%' OR t::text LIKE $1`,
        [`%${KEY}%`],
      );
      expect(leaked.rows[0].n, table).toBe(0);
    }
  });

  it("TC-API-004-001 a Goods-only Cart: 201 with purpose GOODS_PURCHASE; Goods Order Items PENDING_PAYMENT of the Principal, HELD Goods Allocations, the Inventory counter + q once each, the Goods rows untouched", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const g1 = await seedGoods(admin, eventId, { unitAmount: 800, capacity: 10, purchaseLimit: 4 });
    const g2 = await seedGoods(admin, eventId, { unitAmount: 500, capacity: 10, purchaseLimit: 4 });
    const untouched = await seedGoods(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const items = [g(g2, 3), g(g1, 2)];
    const scope = scopeOf(people, [], [g1, g2, untouched]);
    const before = await cartSnapshot(admin, scope);
    const res = await appFor(me).postCart(cart(...items));
    expect(res.status).toBe(201);
    const data = ((await res.json()) as { data: { order_ref: string; purpose: string } }).data;
    expect(data.purpose).toBe(GOODS_PURPOSE);
    const seen = await observeCart(admin, data.order_ref, me.id);
    expect(seen.order).toMatchObject({
      purpose: GOODS_PURPOSE,
      state: "PREPARED",
      customer: me.id,
      currency: "JPY",
      total: "3100",
      cause: causeOf(me, items),
    });
    expect(
      seen.items.map((item) => [item.line_no, item.goods_ref, item.quantity, item.unit_amount]),
    ).toEqual([
      [1, g2.ref, 3, "500"],
      [2, g1.ref, 2, "800"],
    ]);
    expect(seen.entryAllocations).toEqual([]);
    expect(seen.goodsOrderItems).toEqual([
      expect.objectContaining({ state: "PENDING_PAYMENT", customer_profile_id: me.id }),
      expect.objectContaining({ state: "PENDING_PAYMENT", customer_profile_id: me.id }),
    ]);
    expect(
      seen.goodsAllocations
        .map((allocation) => [allocation.goods_id, allocation.quantity, allocation.state])
        .sort(),
    ).toEqual(
      [
        [g1.id, 2, "HELD"],
        [g2.id, 3, "HELD"],
      ].sort(),
    );
    expect(await inventoryCounters(admin, g1.id)).toEqual({ held: 2, committed: 0 });
    expect(await inventoryCounters(admin, g2.id)).toEqual({ held: 3, committed: 0 });
    expect(await inventoryCounters(admin, untouched.id)).toEqual({ held: 0, committed: 0 });
    const after = await cartSnapshot(admin, scope);
    expect(after.goodsRows, "a purchase never changes the Goods rows").toEqual(before.goodsRows);
    expect(after).toMatchObject({
      orders: 1,
      orderItems: 2,
      goodsOrderItems: 2,
      goodsAllocations: 2,
      allocations: 0,
      records: 1,
    });
    expect(seen.records).toEqual([
      expect.objectContaining({
        operation_id: "API-PUR-CART-001",
        result_ref_type: "ORDER",
        result_refs: [data.order_ref],
      }),
    ]);
  });

  it("TC-API-004-001 a mixed Cart: 201 with purpose ENTRY_GOODS_PURCHASE; the Items keep their input order (line_no), the Entry and Goods Allocations are HELD, every counter rises once, and one record names the one Order", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const offering = await seedOffering(admin, eventId, {
      unitAmount: 3000,
      capacity: 10,
      purchaseLimit: 4,
    });
    const goods = await seedGoods(admin, eventId, {
      unitAmount: 800,
      capacity: 10,
      purchaseLimit: 4,
    });
    const items = [g(goods, 3), e(offering, 2)];
    const scope = scopeOf(people, [offering], [goods]);
    const checkout = createCheckoutActivationDouble();
    const res = await appFor(me, { checkout }).postCart(cart(...items));
    expect(res.status).toBe(201);
    const data = ((await res.json()) as { data: { order_ref: string; purpose: string } }).data;
    expect(data.purpose).toBe(MIXED_PURPOSE);
    const seen = await observeCart(admin, data.order_ref, me.id);
    expect(seen.order).toMatchObject({
      purpose: MIXED_PURPOSE,
      state: "PREPARED",
      customer: me.id,
      currency: "JPY",
      total: "8400",
      cause: causeOf(me, items),
    });
    expect(
      seen.items.map((item) => [
        item.line_no,
        item.offering_ref,
        item.goods_ref,
        item.quantity,
        item.unit_amount,
      ]),
    ).toEqual([
      [1, null, goods.ref, 3, "800"],
      [2, offering.ref, null, 2, "3000"],
    ]);
    expect(seen.entryAllocations).toEqual([
      expect.objectContaining({ quantity: 2, state: "HELD" }),
    ]);
    expect(seen.goodsOrderItems).toEqual([expect.objectContaining({ state: "PENDING_PAYMENT" })]);
    expect(seen.goodsAllocations).toEqual([
      expect.objectContaining({ quantity: 3, state: "HELD" }),
    ]);
    expect(await offeringCounters(admin, offering.id)).toEqual({ held: 2, committed: 0 });
    expect(await inventoryCounters(admin, goods.id)).toEqual({ held: 3, committed: 0 });
    expect(await cartSnapshot(admin, scope)).toMatchObject({
      orders: 1,
      orderItems: 2,
      allocations: 1,
      goodsOrderItems: 1,
      goodsAllocations: 1,
      records: 1,
    });
    expect(seen.records).toEqual([
      {
        operation_id: "API-PUR-CART-001",
        key_digest: hex(keyDigest(KEY)),
        request_digest: hex(requestDigest({ params: {}, query: {}, body: { items } })),
        result_ref_type: "ORDER",
        result_refs: [data.order_ref],
      },
    ]);
    expect(checkout.calls).toEqual([{ orderRef: data.order_ref, principalProfileRef: me.ref }]);
  });
});

describe("TC-API-004-001 replay, reused and the cause key (API-IDM-001, API-IDM-006, API-IDM-007, API-IDM-010, INV-010-10)", () => {
  it("TC-API-004-001 the same key and content is 200 for the same Order; every table is unchanged; the port is called again for it; the purchase_started record says REPLAY", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const offering = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const goods = await seedGoods(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const checkout = createCheckoutActivationDouble();
    const created = await appFor(me, { checkout }).postCart(cart(e(offering, 2), g(goods, 1)));
    expect(created.status).toBe(201);
    const orderRef = await orderRefOf(created);
    const before = await fingerprintAllTables(admin);
    const app = appFor(me, { checkout });
    const replay = await app.postCart(cart(e(offering, 2), g(goods, 1)));
    expect(replay.status).toBe(200);
    expect(await orderRefOf(replay)).toBe(orderRef);
    expect(await fingerprintAllTables(admin)).toEqual(before);
    expect(checkout.calls).toEqual([
      { orderRef, principalProfileRef: me.ref },
      { orderRef, principalProfileRef: me.ref },
    ]);
    expect(startedOf(app).map((record) => record.purchase_start_outcome)).toEqual(["REPLAY"]);
  });

  it("TC-API-004-001 the same key with another content (another quantity, another order of the Items) is 409 IDEMPOTENCY_KEY_REUSED with details null; every table is unchanged; the port is not called", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const offering = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const goods = await seedGoods(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const checkout = createCheckoutActivationDouble();
    expect(
      (await appFor(me, { checkout }).postCart(cart(e(offering, 2), g(goods, 1)))).status,
    ).toBe(201);
    const before = await fingerprintAllTables(admin);
    for (const items of [
      cart(e(offering, 3), g(goods, 1)),
      cart(g(goods, 1), e(offering, 2)),
      cart(e(offering, 2)),
    ]) {
      const reused = await appFor(me, { checkout }).postCart(items);
      expect(reused.status).toBe(409);
      expect(await errorOf(reused)).toMatchObject({
        code: "IDEMPOTENCY_KEY_REUSED",
        retryable: false,
        details: null,
      });
      expect(await fingerprintAllTables(admin)).toEqual(before);
    }
    expect(checkout.calls).toHaveLength(1);
  });

  it("TC-API-004-001 after the replay record has expired the same key and content is 200 for the existing Order (the cause key), no second Order, the record is renewed, and the log says CONVERGED", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const offering = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const goods = await seedGoods(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const scope = scopeOf(people, [offering], [goods]);
    const items = cart(e(offering, 2), g(goods, 1));
    const created = await appFor(me).postCart(items);
    expect(created.status).toBe(201);
    const orderRef = await orderRefOf(created);
    await admin.query(
      `UPDATE app.idempotency_records
          SET created_at = created_at - interval '25 hours', expires_at = expires_at - interval '25 hours'
        WHERE principal_profile_id = $1::bigint`,
      [me.id],
    );
    const app = appFor(me);
    const again = await app.postCart(items);
    expect(again.status).toBe(200);
    expect(await orderRefOf(again)).toBe(orderRef);
    expect(await cartSnapshot(admin, scope)).toMatchObject({
      orders: 1,
      orderItems: 2,
      allocations: 1,
      goodsOrderItems: 1,
      goodsAllocations: 1,
      records: 1,
    });
    expect(await offeringCounters(admin, offering.id)).toEqual({ held: 2, committed: 0 });
    expect(await inventoryCounters(admin, goods.id)).toEqual({ held: 1, committed: 0 });
    const record = (
      await admin.query(
        "SELECT expires_at > now() AS live, result_refs::text[] AS refs FROM app.idempotency_records WHERE principal_profile_id = $1::bigint",
        [me.id],
      )
    ).rows[0];
    expect(record).toEqual({ live: true, refs: [orderRef] });
    expect(startedOf(app).map((r) => r.purchase_start_outcome)).toEqual(["CONVERGED"]);
  });

  it("TC-API-004-001 a Cart that sold out after the first success still answers the same key and content with 200 (the replay outranks the sale conditions, SEC-ABU-029 (2))", async () => {
    const { eventId, people } = await world(2);
    const me = first(people, 0);
    const other = first(people, 1);
    const goods = await seedGoods(admin, eventId, { capacity: 5, purchaseLimit: 4 });
    const items = cart(g(goods, 2));
    const created = await appFor(me).postCart(items);
    expect(created.status).toBe(201);
    const orderRef = await orderRefOf(created);
    await seedPastGoodsAllocation(admin, {
      profileId: other.id,
      goodsId: goods.id,
      quantity: 3,
      allocationState: "HELD",
      orderState: "PREPARED",
    });
    expect(await inventoryCounters(admin, goods.id)).toEqual({ held: 5, committed: 0 });
    const before = await fingerprintAllTables(admin);
    const again = await appFor(me).postCart(items);
    expect(again.status).toBe(200);
    expect(await orderRefOf(again)).toBe(orderRef);
    expect(await fingerprintAllTables(admin)).toEqual(before);
  });

  it("TC-API-004-001 the Entry purchase and the Cart of the same single Entry Item with one key converge on one Order, whichever comes first (API-IDM-001, §52, plan D-1)", async () => {
    for (const order of ["entry-first", "cart-first"] as const) {
      const { eventId, people } = await world();
      const me = first(people);
      const offering = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 4 });
      const scope = scopeOf(people, [offering], []);
      const entryBody = { offering_ref: offering.ref, quantity: 2 };
      const cartBody = cart(e(offering, 2));
      const post = {
        entry: () => appFor(me).post(entryBody),
        cart: () => appFor(me).postCart(cartBody),
      };
      const [firstCall, secondCall] =
        order === "entry-first" ? [post.entry, post.cart] : [post.cart, post.entry];
      const one = await firstCall();
      expect(one.status, order).toBe(201);
      const orderRef = await orderRefOf(one);
      const two = await secondCall();
      expect(two.status, order).toBe(200);
      expect(await orderRefOf(two), order).toBe(orderRef);
      expect(await cartSnapshot(admin, scope), order).toMatchObject({
        orders: 1,
        orderItems: 1,
        allocations: 1,
        records: 2,
      });
      expect(await offeringCounters(admin, offering.id), order).toEqual({ held: 2, committed: 0 });
      const operations = (
        await admin.query(
          "SELECT operation_id FROM app.idempotency_records WHERE principal_profile_id = $1::bigint ORDER BY id",
          [me.id],
        )
      ).rows.map((row) => row.operation_id);
      expect(operations, order).toEqual(
        order === "entry-first"
          ? ["API-PUR-ENTRY-001", "API-PUR-CART-001"]
          : ["API-PUR-CART-001", "API-PUR-ENTRY-001"],
      );
    }
  });
});

describe("TC-API-004-001 an unsuccessful Cart writes nothing and answers 409 STATE_CONFLICT with every failed Item (API-PUR-CART-001 Conflict, BR-ORD-014, DI-030-013, DB-TXN-005, Acceptance 46)", () => {
  it("TC-API-004-001 a mixed Cart of [Entry ok, Goods SUSPENDED, unknown Goods, Entry short of capacity, Goods over the Purchase Limit, Goods ok]: 409 with exactly the four failed Items in input order (an unknown Item is NOT_PUBLIC_OR_NOT_FOUND only); the two that could be bought are not in the list; every table is unchanged; the port is not called; then the repaired Cart with the same key is 201", async () => {
    const { eventId, people } = await world(2);
    const me = first(people, 0);
    const other = first(people, 1);
    const okEntry = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const suspended = await seedGoods(admin, eventId, {
      state: "SUSPENDED",
      capacity: 10,
      purchaseLimit: 5,
    });
    const missingRef = randomUUID();
    const shortEntry = await seedOffering(admin, eventId, { capacity: 3, purchaseLimit: 5 });
    await seedPastAllocation(admin, {
      profileId: other.id,
      offeringId: shortEntry.id,
      quantity: 2,
      allocationState: "HELD",
      orderState: "PREPARED",
    });
    const limited = await seedGoods(admin, eventId, { capacity: 10, purchaseLimit: 1 });
    const okGoods = await seedGoods(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const body = cart(
      e(okEntry, 1),
      g(suspended, 1),
      { kind: "GOODS", goods_ref: missingRef, quantity: 1 },
      e(shortEntry, 2),
      g(limited, 2),
      g(okGoods, 1),
    );
    const checkout = createCheckoutActivationDouble();
    const before = await fingerprintAllTables(admin);
    const app = appFor(me, { checkout });
    const res = await app.postCart(body);
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toMatchObject({
      code: "STATE_CONFLICT",
      retryable: false,
      details: {
        item_failures: [
          { kind: "GOODS", target_ref: suspended.ref, reasons: ["SALES_STOPPED"] },
          { kind: "GOODS", target_ref: missingRef, reasons: ["NOT_PUBLIC_OR_NOT_FOUND"] },
          { kind: "ENTRY", target_ref: shortEntry.ref, reasons: ["INSUFFICIENT_QUANTITY"] },
          { kind: "GOODS", target_ref: limited.ref, reasons: ["PURCHASE_LIMIT_EXCEEDED"] },
        ],
      },
    });
    expect(
      await fingerprintAllTables(admin),
      "no Order, Allocation, Item, counter or record",
    ).toEqual(before);
    expect(checkout.calls).toEqual([]);
    expect(startedOf(app)).toEqual([]);
    // The pre-check found an Item that cannot be bought, so no resource counter of the Cart was recorded.
    expect(app.resourceKeys()).toEqual([]);

    // Repair the four causes: the same key and content find no record, so this is a first request.
    await admin.query("UPDATE app.goods SET sale_control_state = 'ENABLED' WHERE id = $1::bigint", [
      suspended.id,
    ]);
    await admin.query(
      "UPDATE app.entry_ticket_offerings SET sales_capacity = 10 WHERE id = $1::bigint",
      [shortEntry.id],
    );
    await admin.query("UPDATE app.goods SET purchase_limit = 5 WHERE id = $1::bigint", [
      limited.id,
    ]);
    await seedGoods(admin, eventId, { ref: missingRef, capacity: 10, purchaseLimit: 5 });
    const repaired = await appFor(me, { checkout }).postCart(body);
    expect(repaired.status).toBe(201);
    expect(checkout.calls).toHaveLength(1);
  });

  it("TC-API-004-001 a Cart with one failed Item (SOLD_OUT) is 409 STATE_CONFLICT too, with that one item_failure and not the Entry purchase's SOLD_OUT status; nothing changes", async () => {
    const { eventId, people } = await world(2);
    const me = first(people, 0);
    const soldOut = await soldOutOffering(eventId, first(people, 1).id);
    const before = await fingerprintAllTables(admin);
    const checkout = createCheckoutActivationDouble();
    const res = await appFor(me, { checkout }).postCart(cart(e(soldOut, 1)));
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toMatchObject({
      code: "STATE_CONFLICT",
      details: {
        item_failures: [{ kind: "ENTRY", target_ref: soldOut.ref, reasons: ["SOLD_OUT"] }],
      },
    });
    expect(await fingerprintAllTables(admin)).toEqual(before);
    expect(checkout.calls).toEqual([]);
  });

  it("TC-API-004-001 a Karaoke Item, a duplicate Item (also by letter case), an empty list, 51 Items and a quantity outside 1..2147483647 are 400 VALIDATION_FAILED; no table changes and the port is not called", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const offering = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const goods = await seedGoods(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const fiftyOne = Array.from({ length: 51 }, () => ({
      kind: "GOODS",
      goods_ref: randomUUID(),
      quantity: 1,
    }));
    const bodies: [string, unknown][] = [
      ["karaoke", { items: [{ kind: "KARAOKE", slot_ref: randomUUID(), quantity: 1 }] }],
      ["duplicate", cart(g(goods, 1), g(goods, 2))],
      [
        "duplicate by case",
        {
          items: [
            { kind: "ENTRY", offering_ref: offering.ref, quantity: 1 },
            { kind: "ENTRY", offering_ref: offering.ref.toUpperCase(), quantity: 1 },
          ],
        },
      ],
      ["empty", cart()],
      ["51 items", { items: fiftyOne }],
      ["quantity 0", cart(e(offering, 0))],
      ["quantity 2147483648", cart(g(goods, 2147483648))],
    ];
    const checkout = createCheckoutActivationDouble();
    const before = await fingerprintAllTables(admin);
    for (const [label, body] of bodies) {
      const res = await appFor(me, { checkout }).postCart(body);
      expect(res.status, label).toBe(400);
      expect(await errorOf(res), label).toMatchObject({
        code: "VALIDATION_FAILED",
        details: null,
      });
      expect(await fingerprintAllTables(admin), label).toEqual(before);
    }
    expect(checkout.calls).toEqual([]);
  });
});

describe("TC-API-004-001 a Checkout that fails keeps the Order (SPEC-110 §29 step 2 / 7, REL-PAY-001, REL-PAY-002, REL-RTY-012, PAY-CHK-001)", () => {
  it("TC-API-004-001 424 STRIPE_TEMPORARY_FAILURE (retryable, details null) leaves the Order, the Allocations, the counters and the record; the same key then converges on the same Order with 200", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const offering = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const goods = await seedGoods(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const scope = scopeOf(people, [offering], [goods]);
    const items = cart(e(offering, 2), g(goods, 1));
    const checkout = createCheckoutActivationDouble();
    checkout.queue({ kind: "failed", code: "STRIPE_TEMPORARY_FAILURE" });
    const failed = await appFor(me, { checkout }).postCart(items);
    expect(failed.status).toBe(424);
    const text = await failed.text();
    expect(JSON.parse(text).error).toMatchObject({
      code: "STRIPE_TEMPORARY_FAILURE",
      retryable: true,
      details: null,
    });
    const afterFail = await cartSnapshot(admin, scope);
    expect(afterFail).toMatchObject({
      orders: 1,
      orderItems: 2,
      allocations: 1,
      goodsOrderItems: 1,
      goodsAllocations: 1,
      records: 1,
    });
    expect(await offeringCounters(admin, offering.id)).toEqual({ held: 2, committed: 0 });
    expect(await inventoryCounters(admin, goods.id)).toEqual({ held: 1, committed: 0 });
    const retry = await appFor(me, { checkout }).postCart(items);
    expect(retry.status).toBe(200);
    const orderRef = await orderRefOf(retry);
    expect(
      (
        await admin.query(
          "SELECT public_ref::text AS ref FROM app.orders WHERE customer_profile_id = $1::bigint",
          [me.id],
        )
      ).rows,
    ).toEqual([{ ref: orderRef }]);
    expect(await cartSnapshot(admin, scope)).toEqual(afterFail);
    expect(checkout.calls.map((call) => call.orderRef)).toEqual([orderRef, orderRef]);
  });

  it("TC-API-004-001 a port that throws is 500 INTERNAL_ERROR and the Order stays; the same key then answers 200 for it", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const goods = await seedGoods(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const scope = scopeOf(people, [], [goods]);
    const checkout = createCheckoutActivationDouble();
    checkout.queue({ kind: "throw" });
    const failed = await appFor(me, { checkout }).postCart(cart(g(goods, 2)));
    expect(failed.status).toBe(500);
    expect((await errorOf(failed)).code).toBe("INTERNAL_ERROR");
    expect(await cartSnapshot(admin, scope)).toMatchObject({
      orders: 1,
      goodsAllocations: 1,
      records: 1,
    });
    const retry = await appFor(me, { checkout }).postCart(cart(g(goods, 2)));
    expect(retry.status).toBe(200);
    expect(await cartSnapshot(admin, scope)).toMatchObject({
      orders: 1,
      goodsAllocations: 1,
      records: 1,
    });
  });
});

describe("TC-API-004-001 database faults (REL-DB-002 / 006 / 009, SPEC-110 §50, §51, FP.DB.BEFORE_TRANSACTION, FP.DB.AFTER_COMMIT_SENT_BEFORE_ACK)", () => {
  it("TC-API-004-001 a pool that cannot connect for the Transaction is 503 DATABASE_TEMPORARY_FAILURE (retryable); nothing is written and the port is not called (not sold out, not empty)", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const offering = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const goods = await seedGoods(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const checkout = createCheckoutActivationDouble();
    const before = await fingerprintAllTables(admin);
    const broken = createFakePool(undefined, {
      connect: () => new Error("synthetic pool failure"),
    });
    const res = await appFor(me, { checkout, txPool: broken.pool }).postCart(
      cart(e(offering, 1), g(goods, 1)),
    );
    expect(res.status).toBe(503);
    expect(await errorOf(res)).toMatchObject({
      code: "DATABASE_TEMPORARY_FAILURE",
      retryable: true,
      details: null,
    });
    expect(await fingerprintAllTables(admin)).toEqual(before);
    expect(checkout.calls).toEqual([]);
  });

  async function throughProxy(mode: "drop_ack" | "drop_request") {
    const target = new URL(url as string);
    target.username = "app_api_runtime";
    target.password = "";
    const proxy = await startCommitAcknowledgementDropProxy(target, { mode });
    const lossy = new Pool({ connectionString: proxy.url, ssl: false, max: 1 });
    lossy.on("error", () => undefined);
    return { proxy, lossy };
  }

  it("TC-API-004-001 a COMMIT whose acknowledgement is lost (the commit is durable) is 503 DATABASE_TEMPORARY_FAILURE with no Checkout and no purchase_started record; the same key then answers 200 for the one Order (the reconciliation is the retry, plan D-2)", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const offering = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const goods = await seedGoods(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const scope = scopeOf(people, [offering], [goods]);
    const items = cart(e(offering, 1), g(goods, 1));
    const checkout = createCheckoutActivationDouble();
    const { proxy, lossy } = await throughProxy("drop_ack");
    try {
      const app = appFor(me, { checkout, txPool: lossy });
      const res = await app.postCart(items);
      expect(res.status).toBe(503);
      expect((await errorOf(res)).code).toBe("DATABASE_TEMPORARY_FAILURE");
      expect(proxy.didDrop()).toBe(true);
      expect(startedOf(app)).toEqual([]);
    } finally {
      await lossy.end();
      await proxy.close();
    }
    expect(checkout.calls).toEqual([]);
    expect(await cartSnapshot(admin, scope)).toMatchObject({
      orders: 1,
      goodsOrderItems: 1,
      records: 1,
    });
    const retry = await appFor(me, { checkout }).postCart(items);
    expect(retry.status).toBe(200);
    expect(await cartSnapshot(admin, scope)).toMatchObject({
      orders: 1,
      orderItems: 2,
      allocations: 1,
      goodsAllocations: 1,
      records: 1,
    });
  }, 60000);

  it("TC-API-004-001 a COMMIT that never reached the server is 503 DATABASE_TEMPORARY_FAILURE with nothing written; the same key then creates exactly one Order (201)", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const offering = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const goods = await seedGoods(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const scope = scopeOf(people, [offering], [goods]);
    const items = cart(e(offering, 1), g(goods, 1));
    const checkout = createCheckoutActivationDouble();
    const before = await fingerprintAllTables(admin);
    const { proxy, lossy } = await throughProxy("drop_request");
    try {
      const res = await appFor(me, { checkout, txPool: lossy }).postCart(items);
      expect(res.status).toBe(503);
      expect((await errorOf(res)).code).toBe("DATABASE_TEMPORARY_FAILURE");
    } finally {
      await lossy.end();
      await proxy.close();
    }
    expect(checkout.calls).toEqual([]);
    expect(await fingerprintAllTables(admin)).toEqual(before);
    const retry = await appFor(me, { checkout }).postCart(items);
    expect(retry.status).toBe(201);
    expect(await cartSnapshot(admin, scope)).toMatchObject({
      orders: 1,
      allocations: 1,
      goodsAllocations: 1,
      records: 1,
    });
  }, 60000);
});

describe("TC-API-004-310 a mixed currency is 500 INTERNAL_ERROR, never a 409, a replay broken or an existing Order lost (SPEC-110 API-PUR-CART-001 Currency, Acceptance 55, UCR-030-002, SPEC-030 BR-SAL-009, PAY-ORD-006, SEC-ABU-029, API-IDM-004, TST-RLM-004)", () => {
  /** An Entry (JPY) and a Goods (USD) in one Event. */
  async function mixedWorld(goodsState: "ENABLED" | "SUSPENDED" = "ENABLED") {
    const { eventId, people } = await world();
    const entry = await seedOffering(admin, eventId, {
      currency: "JPY",
      capacity: 10,
      purchaseLimit: 4,
    });
    const goods = await seedGoods(admin, eventId, {
      currency: "USD",
      state: goodsState,
      capacity: 10,
      purchaseLimit: 4,
    });
    return { eventId, me: first(people), people, entry, goods };
  }

  it("TC-API-004-310 (i) every Item purchasable: Stage 3 passed and stays recorded, then the Transaction's defect is 500 with details null; no Order, Allocation, Item, Goods Order Item, counter or record; no Checkout and no purchase_started record", async () => {
    const { me, entry, goods } = await mixedWorld();
    const checkout = createCheckoutActivationDouble();
    const before = await fingerprintAllTables(admin);
    const app = appFor(me, { checkout });
    const res = await app.postCart(cart(e(entry, 1), g(goods, 1)));
    const text = await res.text();
    expect(res.status).toBe(500);
    expect(JSON.parse(text).error).toMatchObject({ code: "INTERNAL_ERROR", details: null });
    expect(text).not.toContain("currency");
    expect(app.resourceCalls()).toHaveLength(1);
    expect(app.resourceKeys()).toHaveLength(2);
    expect(app.order.filter((step) => step === "repository")).toHaveLength(1);
    expect(await fingerprintAllTables(admin)).toEqual(before);
    expect(checkout.calls).toEqual([]);
    expect(startedOf(app)).toEqual([]);
  });

  it("TC-API-004-310 (ii) a Goods that is SUSPENDED in the mixed Cart: still 500 (not 409 item_failures); Stage 3 is neither evaluated nor recorded; every table unchanged", async () => {
    const { me, entry, goods } = await mixedWorld("SUSPENDED");
    const checkout = createCheckoutActivationDouble();
    const before = await fingerprintAllTables(admin);
    const app = appFor(me, { checkout });
    const res = await app.postCart(cart(e(entry, 1), g(goods, 1)));
    const text = await res.text();
    expect(res.status).toBe(500);
    expect(JSON.parse(text).error).toMatchObject({ code: "INTERNAL_ERROR", details: null });
    expect(text).not.toContain("item_failures");
    expect(app.resourceCalls()).toEqual([]);
    expect(app.resourceKeys()).toEqual([]);
    expect(app.order.filter((step) => step === "repository")).toHaveLength(1);
    expect(await fingerprintAllTables(admin)).toEqual(before);
    expect(checkout.calls).toEqual([]);
  });

  it("TC-API-004-310 (iii) a JPY Entry and a Goods reference that does not exist: 409 STATE_CONFLICT with the one NOT_PUBLIC_OR_NOT_FOUND failure (a missing reference is not compared, so not 500); nothing changes", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const entry = await seedOffering(admin, eventId, {
      currency: "JPY",
      capacity: 10,
      purchaseLimit: 4,
    });
    const missingRef = randomUUID();
    const before = await fingerprintAllTables(admin);
    const res = await appFor(me).postCart(
      cart(e(entry, 1), { kind: "GOODS", goods_ref: missingRef, quantity: 1 }),
    );
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toMatchObject({
      code: "STATE_CONFLICT",
      details: {
        item_failures: [
          { kind: "GOODS", target_ref: missingRef, reasons: ["NOT_PUBLIC_OR_NOT_FOUND"] },
        ],
      },
    });
    expect(await fingerprintAllTables(admin)).toEqual(before);
  });

  it("TC-API-004-310 (iv) after a [JPY Entry, JPY Goods] Cart exists, the Goods currency is changed: the same key and content is 200 (replay), another content is 409 IDEMPOTENCY_KEY_REUSED, and with the record expired the same content is 200 (existing) with the same Order; none is 500", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const entry = await seedOffering(admin, eventId, {
      currency: "JPY",
      capacity: 10,
      purchaseLimit: 4,
    });
    const goods = await seedGoods(admin, eventId, {
      currency: "JPY",
      capacity: 10,
      purchaseLimit: 4,
    });
    const scope = scopeOf(people, [entry], [goods]);
    const items = cart(e(entry, 1), g(goods, 1));
    const created = await appFor(me).postCart(items);
    expect(created.status).toBe(201);
    const orderRef = await orderRefOf(created);
    await admin.query("UPDATE app.goods SET currency = 'USD' WHERE id = $1::bigint", [goods.id]);
    const before = await fingerprintAllTables(admin);

    const replay = await appFor(me).postCart(items);
    expect(replay.status).toBe(200);
    expect(await orderRefOf(replay)).toBe(orderRef);
    expect(await fingerprintAllTables(admin)).toEqual(before);

    const reused = await appFor(me).postCart(cart(e(entry, 1), g(goods, 2)));
    expect(reused.status).toBe(409);
    expect((await errorOf(reused)).code).toBe("IDEMPOTENCY_KEY_REUSED");
    expect(await fingerprintAllTables(admin)).toEqual(before);

    await admin.query(
      `UPDATE app.idempotency_records
          SET created_at = created_at - interval '25 hours', expires_at = expires_at - interval '25 hours'
        WHERE principal_profile_id = $1::bigint`,
      [me.id],
    );
    const existing = await appFor(me).postCart(items);
    expect(existing.status).toBe(200);
    expect(await orderRefOf(existing)).toBe(orderRef);
    expect(await cartSnapshot(admin, scope)).toMatchObject({
      orders: 1,
      orderItems: 2,
      allocations: 1,
      goodsOrderItems: 1,
      goodsAllocations: 1,
      records: 1,
    });
  });

  it("TC-API-004-310 (v) with the resource limit used up, a mixed Cart whose Items can all be bought is 429 and does not enter the Transaction; every table unchanged by that request", async () => {
    const { me, entry, goods } = await mixedWorld();
    const checkout = createCheckoutActivationDouble();
    const app = appFor(me, {
      checkout,
      overrides: {
        purchase_checkout: {
          burst_limit: 3,
          sustained_limit: 12,
          additional: { "purchase_checkout.resource": { limit: 1, window_seconds: 60 } },
        },
      },
    });
    // The first request passes Stage 3 (the counters reach the limit) and meets the defect: 500.
    expect((await app.postCart(cart(e(entry, 1), g(goods, 1)))).status).toBe(500);
    const before = await fingerprintAllTables(admin);
    app.trs.store.advance(1_000);
    const res = await app.postCart(cart(e(entry, 1), g(goods, 1)), {
      "Idempotency-Key": SECOND_KEY,
    });
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toMatch(/^[1-9]\d*$/);
    expect(app.order.filter((step) => step === "repository")).toHaveLength(1);
    expect(await fingerprintAllTables(admin)).toEqual(before);
    expect(checkout.calls).toEqual([]);
  });
});

describe("TC-API-004-311 a Goods without an Inventory row and a pre-check that times out are 503 before any Transaction (REL-DB-009, SPEC-110 §24.1, §50 (57014), UCR-110-017, DB-GDS-001)", () => {
  it("TC-API-004-311 a Cart with a Goods that has no Inventory row is 503 TEMPORARY_UNAVAILABLE (not 'not purchasable', not 409); the Transaction is not entered and no table changes", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const entry = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const noInventory = await seedGoods(admin, eventId, { inventory: false, purchaseLimit: 4 });
    const checkout = createCheckoutActivationDouble();
    const before = await fingerprintAllTables(admin);
    const app = appFor(me, { checkout });
    const res = await app.postCart(cart(e(entry, 1), g(noInventory, 1)));
    expect(res.status).toBe(503);
    expect(await errorOf(res)).toMatchObject({
      code: "TEMPORARY_UNAVAILABLE",
      retryable: true,
      details: null,
    });
    expect(app.order.filter((step) => step === "repository")).toEqual([]);
    expect(app.resourceCalls()).toEqual([]);
    expect(await fingerprintAllTables(admin)).toEqual(before);
    expect(checkout.calls).toEqual([]);
  });

  it("TC-API-004-311 a statement timeout (57014) of the pre-check, made real by a table lock held by the setup session, is 503 DATABASE_TEMPORARY_FAILURE with no SQLSTATE in the body; the Transaction is not entered and no table changes", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const entry = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const goods = await seedGoods(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const checkout = createCheckoutActivationDouble();
    const before = await fingerprintAllTables(admin);
    // The pre-check pool has a short statement_timeout and a long lock_timeout, so the wait for the lock ends in 57014.
    const slow = runtimePool(url as string, ca, 2, { statementMs: 300, lockMs: 10000 });
    const holder = new Client({ connectionString: url });
    await holder.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("LOCK TABLE app.goods IN ACCESS EXCLUSIVE MODE");
      const app = appFor(me, { checkout, eligibilityPool: slow });
      const res = await app.postCart(cart(e(entry, 1), g(goods, 1)));
      const raw = await res.clone().text();
      expect(res.status).toBe(503);
      expect(await errorOf(res)).toMatchObject({
        code: "DATABASE_TEMPORARY_FAILURE",
        retryable: true,
        details: null,
      });
      expect(raw).not.toContain("57014");
      expect(app.order.filter((step) => step === "repository")).toEqual([]);
      expect(app.resourceCalls()).toEqual([]);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await holder.end();
      await slow.end();
    }
    expect(await fingerprintAllTables(admin)).toEqual(before);
    expect(checkout.calls).toEqual([]);
  });
});
