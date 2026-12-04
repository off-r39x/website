// PR-L1-2d-2 C1 (TC-DB-TXN-005-007, G3 DB, real PostgreSQL 17): the single-currency check of
// acquirePurchaseAllocationsAndCreateOrder() comes before the sale judgement (SPEC-110 API-PUR-CART-001 "Currency",
// Acceptance 55, UCR-030-002; SPEC-030 BR-SAL-009, SPEC-070 PAY-ORD-006; SPEC-100 DB-TXN-002 / DB-TXN-005; plan D-3).
// After the Profile lock and the replay / reused / existing answers of API-IDM-004 / 006 / 010, and after every locked row
// has been read, an Order whose readable Items have two currencies is a defect (the message "An Order has one currency",
// as TC-DB-TXN-005-003 already asserts) whatever the sale conditions say; it is not a `rejected` (409). A reference that
// has no readable row is not compared. The function runs as app_api_runtime over verified TLS; every parent row is created,
// and every result is read back, on the administrator connection. Each case creates its own Event, Offerings, Goods and
// Profiles. Needs TEST_DATABASE_URL and TEST_DATABASE_CA and fails (it does not skip) without them. Synthetic data only.
// Written before the fix: until PR-L1-2d-2 C3 the currency check is after the judgement, so cases (a) to (c) get a
// `rejected` result instead of the defect and fail; the other cases pass already and keep the existing behaviour.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type AcquirePurchaseAllocationInput,
  createEntryPurchaseRepository,
  type PurchaseAllocationOrderCreate,
} from "../../packages/db/src/index.ts";
import {
  digestOf,
  entryItem,
  runtimePool,
  seedEvent,
  seedOffering,
  seedPastAllocation,
  seedProfiles,
} from "../harness/db/entry-purchase-fixtures.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import {
  type CartScope,
  cartInput,
  cartSnapshot,
  goodsItem,
  observeCart,
  seedGoods,
} from "../harness/db/goods-purchase-fixtures.ts";
import { fingerprintAllTables } from "../harness/db/purchase-eligibility-rows.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 60000 });

const ONE_CURRENCY = /An Order has one currency/;
let admin: Client;
let pool: Pool;

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  await installSyntheticDirectory(admin);
  pool = runtimePool(url as string, await readFile(caPath as string, "utf8"), 4);
});
afterAll(async () => {
  await pool?.end();
  await admin?.end();
});

const buy = (input: AcquirePurchaseAllocationInput): Promise<PurchaseAllocationOrderCreate> =>
  createEntryPurchaseRepository(pool).acquirePurchaseAllocationsAndCreateOrder(input);

/** A fresh Event with `profiles` Business Profiles. */
async function world(profiles = 1) {
  const eventId = await seedEvent(admin);
  return { eventId, profiles: await seedProfiles(admin, profiles) };
}
const P = <T>(list: readonly T[], index = 0): T => {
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

/** An Offering that cannot be bought: its capacity is used up by another Profile's HELD Allocation. */
async function soldOutOffering(eventId: string, otherProfileId: string, currency: string) {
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

/** The rows and counters of the scope and every `app` table are as they were: the defect wrote nothing. */
async function expectNothingWritten(
  scope: CartScope,
  before: { snapshot: unknown; tables: unknown },
  label: string,
): Promise<void> {
  expect(await cartSnapshot(admin, scope), `${label}: scope`).toEqual(before.snapshot);
  expect(await fingerprintAllTables(admin), `${label}: every table`).toEqual(before.tables);
}
const take = async (scope: CartScope) => ({
  snapshot: await cartSnapshot(admin, scope),
  tables: await fingerprintAllTables(admin),
});

describe("TC-DB-TXN-005-007 a mixed currency is a defect before the sale judgement (BR-SAL-009, PAY-ORD-006, DB-TXN-002, DB-TXN-005, API-PUR-CART-001 Currency, UCR-030-002)", () => {
  it("TC-DB-TXN-005-007 (a) a purchasable Entry (JPY) and a Goods (USD) that is SUSPENDED: the currency defect is thrown, not a rejection; no Order, Allocation, counter or replay record is written", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles);
    const entry = await seedOffering(admin, eventId, {
      currency: "JPY",
      capacity: 10,
      purchaseLimit: 5,
    });
    const goods = await seedGoods(admin, eventId, {
      currency: "USD",
      state: "SUSPENDED",
      capacity: 10,
      purchaseLimit: 5,
    });
    const scope = scopeOf(profiles, [entry], [goods]);
    const before = await take(scope);
    await expect(
      buy(cartInput(p.ref, [entryItem(entry.ref, 1), goodsItem(goods.ref, 1)])),
    ).rejects.toThrow(ONE_CURRENCY);
    await expectNothingWritten(scope, before, "a");
    expect(before.snapshot.records, "no record was ever written").toBe(0);
  });

  it("TC-DB-TXN-005-007 (b) a purchasable Entry (JPY) and an Entry (USD) with no capacity left: the defect is thrown (an Entry-only Cart under API-PUR-CART-001); nothing is written", async () => {
    const { eventId, profiles } = await world(2);
    const p = P(profiles, 0);
    const jpy = await seedOffering(admin, eventId, {
      currency: "JPY",
      capacity: 10,
      purchaseLimit: 5,
    });
    const usdSoldOut = await soldOutOffering(eventId, P(profiles, 1).id, "USD");
    const scope = scopeOf(profiles, [jpy, usdSoldOut], []);
    const before = await take(scope);
    await expect(
      buy(cartInput(p.ref, [entryItem(jpy.ref, 1), entryItem(usdSoldOut.ref, 1)])),
    ).rejects.toThrow(ONE_CURRENCY);
    await expectNothingWritten(scope, before, "b");
  });

  it("TC-DB-TXN-005-007 (c) two Goods of different currencies that are both unavailable (SUSPENDED, and over the Purchase Limit): the defect is thrown, not a rejection with two failures; nothing is written", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles);
    const jpy = await seedGoods(admin, eventId, {
      currency: "JPY",
      state: "SUSPENDED",
      capacity: 10,
      purchaseLimit: 5,
    });
    const usd = await seedGoods(admin, eventId, {
      currency: "USD",
      capacity: 10,
      purchaseLimit: 1,
    });
    const scope = scopeOf(profiles, [], [jpy, usd]);
    const before = await take(scope);
    await expect(
      buy(cartInput(p.ref, [goodsItem(jpy.ref, 1), goodsItem(usd.ref, 3)])),
    ).rejects.toThrow(ONE_CURRENCY);
    await expectNothingWritten(scope, before, "c");
  });

  it("TC-DB-TXN-005-007 the defect is thrown for a mixed Cart whatever the order of the Items, and for every Item unavailable at once", async () => {
    const { eventId, profiles } = await world(2);
    const p = P(profiles, 0);
    const jpyEntry = await soldOutOffering(eventId, P(profiles, 1).id, "JPY");
    const usdGoods = await seedGoods(admin, eventId, {
      currency: "USD",
      state: "SUSPENDED",
      capacity: 10,
      purchaseLimit: 5,
    });
    const scope = scopeOf(profiles, [jpyEntry], [usdGoods]);
    const before = await take(scope);
    for (const items of [
      [entryItem(jpyEntry.ref, 1), goodsItem(usdGoods.ref, 1)],
      [goodsItem(usdGoods.ref, 1), entryItem(jpyEntry.ref, 1)],
    ])
      await expect(buy(cartInput(p.ref, items))).rejects.toThrow(ONE_CURRENCY);
    await expectNothingWritten(scope, before, "every Item unavailable");
  });

  it("TC-DB-TXN-005-007 (d) a purchasable Entry (JPY) and a Goods reference that does not exist: it is rejected with the one failure NOT_PUBLIC_OR_NOT_FOUND (a missing reference is not compared, so there is no defect); nothing is written", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles);
    const entry = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const scope = scopeOf(profiles, [entry], []);
    const before = await take(scope);
    const missing = randomUUID();
    const result = await buy(cartInput(p.ref, [entryItem(entry.ref, 1), goodsItem(missing, 1)]));
    expect(result).toMatchObject({
      status: "rejected",
      itemFailures: [{ kind: "GOODS", targetRef: missing, reasons: ["NOT_PUBLIC_OR_NOT_FOUND"] }],
    });
    await expectNothingWritten(scope, before, "d");
  });

  it("TC-DB-TXN-005-007 (e) one readable Item that is not purchasable and the others missing: rejected with every failure in input order, no defect", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles);
    const goods = await seedGoods(admin, eventId, {
      currency: "USD",
      state: "SUSPENDED",
      capacity: 10,
      purchaseLimit: 5,
    });
    const scope = scopeOf(profiles, [], [goods]);
    const before = await take(scope);
    const missingEntry = randomUUID();
    const missingGoods = randomUUID();
    const result = await buy(
      cartInput(p.ref, [
        entryItem(missingEntry, 1),
        goodsItem(goods.ref, 1),
        goodsItem(missingGoods, 1),
      ]),
    );
    expect(result).toMatchObject({
      status: "rejected",
      itemFailures: [
        { kind: "ENTRY", targetRef: missingEntry, reasons: ["NOT_PUBLIC_OR_NOT_FOUND"] },
        { kind: "GOODS", targetRef: goods.ref, reasons: ["SALES_STOPPED"] },
        { kind: "GOODS", targetRef: missingGoods, reasons: ["NOT_PUBLIC_OR_NOT_FOUND"] },
      ],
    });
    await expectNothingWritten(scope, before, "e");
  });

  it("TC-DB-TXN-005-007 (f) the same currency throughout: a Cart with one sold-out Item is still rejected with that one failure (the order of the checks does not change an ordinary rejection)", async () => {
    const { eventId, profiles } = await world(2);
    const p = P(profiles, 0);
    const ok = await seedGoods(admin, eventId, { currency: "JPY", capacity: 10, purchaseLimit: 5 });
    const soldOut = await soldOutOffering(eventId, P(profiles, 1).id, "JPY");
    const scope = scopeOf(profiles, [soldOut], [ok]);
    const before = await take(scope);
    const result = await buy(cartInput(p.ref, [goodsItem(ok.ref, 1), entryItem(soldOut.ref, 1)]));
    expect(result).toMatchObject({
      status: "rejected",
      itemFailures: [{ kind: "ENTRY", targetRef: soldOut.ref, reasons: ["SOLD_OUT"] }],
    });
    await expectNothingWritten(scope, before, "f");
  });

  it("TC-DB-TXN-005-007 the same currency throughout and every Item available still creates the Order (the check passes a single currency, JPY and USD alike)", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles);
    for (const currency of ["JPY", "USD"]) {
      const entry = await seedOffering(admin, eventId, {
        currency,
        capacity: 10,
        purchaseLimit: 5,
      });
      const goods = await seedGoods(admin, eventId, { currency, capacity: 10, purchaseLimit: 5 });
      const result = await buy(
        cartInput(p.ref, [entryItem(entry.ref, 1), goodsItem(goods.ref, 2)]),
      );
      expect(result.status, currency).toBe("created");
      if (result.status === "created") expect(result.order.currency, currency).toBe(currency);
    }
  });

  it("TC-DB-TXN-005-007 (h) the existing acquireEntryAllocationAndCreateOrder with one Entry Item is unchanged: a purchasable Entry is created, a sold-out Entry is rejected", async () => {
    const { eventId, profiles } = await world(2);
    const p = P(profiles, 0);
    const repo = createEntryPurchaseRepository(pool);
    const entry = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const soldOut = await soldOutOffering(eventId, P(profiles, 1).id, "USD");
    const entryInput = (offeringRef: string) => {
      const { items, ...rest } = cartInput(p.ref, [entryItem(offeringRef, 1)], {
        operationId: "API-PUR-ENTRY-001",
      });
      return { ...rest, items: items as ReturnType<typeof entryItem>[] };
    };
    const created = await repo.acquireEntryAllocationAndCreateOrder(entryInput(entry.ref));
    expect(created.status).toBe("created");
    const rejected = await repo.acquireEntryAllocationAndCreateOrder(entryInput(soldOut.ref));
    expect(rejected).toMatchObject({
      status: "rejected",
      itemFailures: [{ kind: "ENTRY", targetRef: soldOut.ref, reasons: ["SOLD_OUT"] }],
    });
  });
});

describe("TC-DB-TXN-005-007 (g) the answers that come before the check keep their order: replay, reused and existing are not turned into the defect when a currency changed later (API-IDM-004, API-IDM-006, API-IDM-010, INV-010-09)", () => {
  it("TC-DB-TXN-005-007 after the Order exists, a currency of one Goods is changed by the administrator: the same key and content is a replay, another content is reused, and with the record deleted the same cause key is existing; none throws and none writes", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles);
    const entry = await seedOffering(admin, eventId, {
      currency: "JPY",
      capacity: 10,
      purchaseLimit: 5,
    });
    const goods = await seedGoods(admin, eventId, {
      currency: "JPY",
      capacity: 10,
      purchaseLimit: 5,
    });
    const scope = scopeOf(profiles, [entry], [goods]);
    const input = cartInput(p.ref, [entryItem(entry.ref, 1), goodsItem(goods.ref, 2)], {
      key: "synthetic-key-currency-priority",
      request: "synthetic-request-currency-priority",
    });
    const first = await buy(input);
    expect(first.status).toBe("created");
    if (first.status !== "created") return;
    // A later administrator change makes the readable currencies differ.
    await admin.query("UPDATE app.goods SET currency = 'USD' WHERE id = $1::bigint", [goods.id]);
    const before = await take(scope);

    const replay = await buy(input);
    expect(replay).toEqual({ status: "replay", order: first.order });
    expect(await cartSnapshot(admin, scope), "replay").toEqual(before.snapshot);
    expect(await fingerprintAllTables(admin), "replay: every table").toEqual(before.tables);

    const reused = await buy({
      ...input,
      idempotency: { ...input.idempotency, requestDigest: digestOf("synthetic-other-content") },
    });
    expect(reused).toEqual({ status: "reused" });
    expect(await fingerprintAllTables(admin), "reused: every table").toEqual(before.tables);

    await admin.query(
      "DELETE FROM app.idempotency_records WHERE principal_profile_id = $1::bigint",
      [p.id],
    );
    const existing = await buy(input);
    expect(existing).toEqual({ status: "existing", order: first.order });
    const after = await cartSnapshot(admin, scope);
    const observed = await observeCart(admin, first.order.orderRef, p.id);
    expect(after.orders).toBe(before.snapshot.orders);
    expect(after.orderItems).toBe(before.snapshot.orderItems);
    expect(after.allocations).toBe(before.snapshot.allocations);
    expect(after.goodsOrderItems).toBe(before.snapshot.goodsOrderItems);
    expect(after.goodsAllocations).toBe(before.snapshot.goodsAllocations);
    expect(after.offerings).toEqual(before.snapshot.offerings);
    expect(after.inventories).toEqual(before.snapshot.inventories);
    expect(observed.records, "the record is written again by the cause key").toHaveLength(1);
  });

  it("TC-DB-TXN-005-007 a NEW purchase that reads the changed currencies is the defect: the currencies are compared on what is readable now", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles);
    const entry = await seedOffering(admin, eventId, {
      currency: "JPY",
      capacity: 10,
      purchaseLimit: 5,
    });
    const goods = await seedGoods(admin, eventId, {
      currency: "JPY",
      capacity: 10,
      purchaseLimit: 5,
    });
    await admin.query("UPDATE app.goods SET currency = 'USD' WHERE id = $1::bigint", [goods.id]);
    const scope = scopeOf(profiles, [entry], [goods]);
    const before = await take(scope);
    await expect(
      buy(cartInput(p.ref, [entryItem(entry.ref, 1), goodsItem(goods.ref, 1)])),
    ).rejects.toThrow(ONE_CURRENCY);
    await expectNothingWritten(scope, before, "new purchase");
  });
});
