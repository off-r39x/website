// UCR-030-005 / UCR-030-006 C1 (TC-DB-TXN-005-008, G3 DB on a real PostgreSQL 17): the purchase start transaction
// (acquireEntryAllocationAndCreateOrder and acquirePurchaseAllocationsAndCreateOrder, the Entry and the Cart form) keeps
// the sale name rule (SPEC-030 BR-SAL-010) and the amount limit (BR-SAL-011) of what it writes (SPEC-110 section 28,
// API-PUR-ENTRY-001, API-PUR-CART-001, SPEC-070 PAY-ORD-007, SPEC-100 DB-MNY-001, API-IDM-004, DB-TXN-002).
// After every sale judgement holds and before the first Order Item is written, each line's Snapshot name and unit price
// are checked, and then the total (the sum of unit price x quantity, BigInt) is checked: a defect of a name or a unit price
// throws and leaves nothing (the API answers 500), a total above 99,999,999 returns a status of its own and leaves nothing
// (the API answers 422), and neither keeps a replay record. The transaction does not wait for the CHECK's 23514.
//
// A name or a unit price that breaks the rule can only be read when such a row is stored, so the cases that need one drop
// the DB-SAL-003 / DB-MNY-003 CHECKs of this file's own isolated test database first (tests/harness/db/sale-limit-faults.ts;
// they do not exist yet in PR-SL-1, so this is a no-op there, and the cases keep working after the migration of PR-SL-2).
// The status of an over-limit total is named `total_over_limit` here: it is a discriminant of the repository result, not an
// API error code or reason (plan S-2).
//
// The function runs as app_api_runtime over verified TLS (privileges of migrations 0003 and 0011); every parent row is
// created, and every result is read back, on the administrator connection (TST-CON "fresh connection"). Each case creates
// its own Event, Offerings, Goods and Profiles and compares only the rows it owns. Needs TEST_DATABASE_URL and
// TEST_DATABASE_CA and fails (it does not skip) without them. Synthetic data only. Written before the implementation: until
// the transaction checks the Snapshot and the total, the cases that expect a throw or the new status fail because an Order
// is created.
import { readFile } from "node:fs/promises";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type AcquireEntryAllocationInput,
  type AcquirePurchaseAllocationInput,
  createEntryPurchaseRepository,
} from "../../packages/db/src/index.ts";
import {
  entryItem,
  purchaseInput,
  runtimePool,
  seedEvent,
  seedOffering,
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
import { dropSaleLimitChecks } from "../harness/db/sale-limit-faults.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 60000 });

const OVER = "total_over_limit";
const LIMIT = 99_999_999;
const SMILE = "\u{1F600}";

let admin: Client;
let ca: string;
let pool: Pool;

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  await installSyntheticDirectory(admin);
  // The stored-data defence is out of the way (see the header): the defect cases store what it would refuse.
  expect(await dropSaleLimitChecks(admin)).toEqual([]);
  ca = await readFile(caPath as string, "utf8");
  pool = runtimePool(url as string, ca, 4);
});
afterAll(async () => {
  await pool?.end();
  await admin?.end();
});

const repository = () => createEntryPurchaseRepository(pool);
/** The Entry form: only Entry Items (acquireEntryAllocationAndCreateOrder). */
const buyEntry = (input: AcquireEntryAllocationInput) =>
  repository().acquireEntryAllocationAndCreateOrder(input);
/** The Cart form: Entry and Goods Items (acquirePurchaseAllocationsAndCreateOrder). */
const buyCart = (input: AcquirePurchaseAllocationInput) =>
  repository().acquirePurchaseAllocationsAndCreateOrder(input);
const statusOf = (result: unknown): string => (result as { status: string }).status;

async function world(profiles = 1) {
  const eventId = await seedEvent(admin);
  return { eventId, profiles: await seedProfiles(admin, profiles) };
}
const first = <T>(list: readonly T[], index = 0): T => {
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
/** Everything the Profile's purchases own, plus the Goods rows' updated_at, and the replay records. */
const records = async (profileId: string) =>
  (
    await admin.query(
      "SELECT count(*)::int AS n FROM app.idempotency_records WHERE principal_profile_id = $1::bigint",
      [profileId],
    )
  ).rows[0].n as number;

/** The error a call rejects with (the test fails when it resolves). */
async function refusal(call: Promise<unknown>): Promise<Error & { code?: unknown }> {
  const outcome = await call.then(
    (value) => ({ value }),
    (error: Error & { code?: unknown }) => ({ error }),
  );
  if ("value" in outcome)
    throw new Error(`a defect was expected, got the result ${statusOf(outcome.value)}`);
  return outcome.error;
}

// ---- (a) a total above the limit ---------------------------------------------------------------------

describe("TC-DB-TXN-005-008 a total above 99,999,999 returns total_over_limit and leaves nothing, not even a replay record (BR-SAL-011, PAY-ORD-007, DB-MNY-001, API-IDM-004)", () => {
  it("TC-DB-TXN-005-008 (a) one Entry Item of unit 50,000,000 x 2: total_over_limit; no Order, Item, Allocation, counter change or record; the same key sent again is judged as a first request, and once the price is within the limit it creates the Order", async () => {
    const { eventId, profiles } = await world();
    const p = first(profiles);
    const o = await seedOffering(admin, eventId, {
      unitAmount: 50_000_000,
      capacity: 10,
      purchaseLimit: 5,
    });
    const scope = scopeOf(profiles, [o], []);
    const before = await cartSnapshot(admin, scope);
    const input = purchaseInput(p.ref, [entryItem(o.ref, 2)]);
    expect(statusOf(await buyEntry(input))).toBe(OVER);
    expect(await cartSnapshot(admin, scope)).toEqual(before);
    expect(await records(p.id)).toBe(0);
    // A re-send of the same key and content is not a replay: nothing was recorded, so it is judged again.
    expect(statusOf(await buyEntry(input))).toBe(OVER);
    expect(await cartSnapshot(admin, scope)).toEqual(before);
    expect(await records(p.id)).toBe(0);
    // The record was not kept: after the price falls the same request creates the Order (DB state read back).
    await admin.query(
      "UPDATE app.entry_ticket_offerings SET unit_amount = 1000 WHERE id = $1::bigint",
      [o.id],
    );
    const created = await buyEntry(input);
    expect(statusOf(created)).toBe("created");
    const orderRef = (created as { order: { orderRef: string } }).order.orderRef;
    const seen = await observeCart(admin, orderRef, p.id);
    expect(seen.order).toMatchObject({ total: "2000", state: "PREPARED" });
    expect(seen.records).toHaveLength(1);
  });

  it("TC-DB-TXN-005-008 (a) two Entry lines of 50,000,000 (total 100,000,000, each line within the limit): total_over_limit, nothing written", async () => {
    const { eventId, profiles } = await world();
    const p = first(profiles);
    const o1 = await seedOffering(admin, eventId, {
      unitAmount: 50_000_000,
      capacity: 10,
      purchaseLimit: 5,
    });
    const o2 = await seedOffering(admin, eventId, {
      unitAmount: 50_000_000,
      capacity: 10,
      purchaseLimit: 5,
    });
    const scope = scopeOf(profiles, [o1, o2], []);
    const before = await cartSnapshot(admin, scope);
    const input = purchaseInput(p.ref, [entryItem(o1.ref, 1), entryItem(o2.ref, 1)]);
    expect(statusOf(await buyEntry(input))).toBe(OVER);
    expect(await cartSnapshot(admin, scope)).toEqual(before);
    expect(await records(p.id)).toBe(0);
  });

  it("TC-DB-TXN-005-008 (a) a Cart of an Entry of 50,000,000 and a Goods of 50,000,000: total_over_limit; no Order, Item, Goods Order Item, Entry or Goods Allocation, Inventory or Offering counter change, record", async () => {
    const { eventId, profiles } = await world();
    const p = first(profiles);
    const o = await seedOffering(admin, eventId, {
      unitAmount: 50_000_000,
      capacity: 10,
      purchaseLimit: 5,
    });
    const g = await seedGoods(admin, eventId, {
      unitAmount: 50_000_000,
      capacity: 10,
      purchaseLimit: 5,
    });
    const scope = scopeOf(profiles, [o], [g]);
    const before = await cartSnapshot(admin, scope);
    const input = cartInput(p.ref, [entryItem(o.ref, 1), goodsItem(g.ref, 1)]);
    expect(statusOf(await buyCart(input))).toBe(OVER);
    expect(await cartSnapshot(admin, scope)).toEqual(before);
    expect(await records(p.id)).toBe(0);
    expect(statusOf(await buyCart(input))).toBe(OVER);
    expect(await cartSnapshot(admin, scope)).toEqual(before);
    expect(await records(p.id)).toBe(0);
  });

  it("TC-DB-TXN-005-008 (a) a Goods-only Cart of 50,000,000 x 2: total_over_limit, nothing written", async () => {
    const { eventId, profiles } = await world();
    const p = first(profiles);
    const g = await seedGoods(admin, eventId, {
      unitAmount: 50_000_000,
      capacity: 10,
      purchaseLimit: 5,
    });
    const scope = scopeOf(profiles, [], [g]);
    const before = await cartSnapshot(admin, scope);
    expect(statusOf(await buyCart(cartInput(p.ref, [goodsItem(g.ref, 2)])))).toBe(OVER);
    expect(await cartSnapshot(admin, scope)).toEqual(before);
    expect(await records(p.id)).toBe(0);
  });

  // ---- (b) exactly the limit ----------------------------------------------------------------------

  it("TC-DB-TXN-005-008 (b) a total of exactly 99,999,999 (33,333,333 x 3) is created: the Order total, the Item's line total and the Allocation are written", async () => {
    const { eventId, profiles } = await world();
    const p = first(profiles);
    const o = await seedOffering(admin, eventId, {
      unitAmount: 33_333_333,
      capacity: 10,
      purchaseLimit: 5,
    });
    const result = await buyEntry(purchaseInput(p.ref, [entryItem(o.ref, 3)]));
    expect(statusOf(result)).toBe("created");
    const order = (result as { order: { orderRef: string; totalAmount: string } }).order;
    expect(order.totalAmount).toBe("99999999");
    const seen = await observeCart(admin, order.orderRef, p.id);
    expect(seen.order).toMatchObject({ total: "99999999", state: "PREPARED", currency: "JPY" });
    expect(seen.items).toEqual([
      expect.objectContaining({ quantity: 3, unit_amount: "33333333", line_total: "99999999" }),
    ]);
    expect(seen.entryAllocations).toEqual([
      expect.objectContaining({ quantity: 3, state: "HELD" }),
    ]);
    expect(seen.records).toHaveLength(1);
  });

  it("TC-DB-TXN-005-008 (b) a Cart of two lines whose total is exactly 99,999,999 (50,000,000 + 49,999,999) is created", async () => {
    const { eventId, profiles } = await world();
    const p = first(profiles);
    const o = await seedOffering(admin, eventId, {
      unitAmount: 50_000_000,
      capacity: 10,
      purchaseLimit: 5,
    });
    const g = await seedGoods(admin, eventId, {
      unitAmount: 49_999_999,
      capacity: 10,
      purchaseLimit: 5,
    });
    const result = await buyCart(cartInput(p.ref, [entryItem(o.ref, 1), goodsItem(g.ref, 1)]));
    expect(statusOf(result)).toBe("created");
    const order = (result as { order: { orderRef: string; totalAmount: string } }).order;
    expect(order.totalAmount).toBe("99999999");
    const seen = await observeCart(admin, order.orderRef, p.id);
    expect(seen.order).toMatchObject({ total: "99999999" });
    expect(seen.items.map((item) => item.line_total)).toEqual(["50000000", "49999999"]);
  });

  it("TC-DB-TXN-005-008 (b) a unit price of exactly 99,999,999 and a price of 0 are within the limit and are created", async () => {
    const { eventId, profiles } = await world();
    const p = first(profiles);
    const top = await seedOffering(admin, eventId, {
      unitAmount: LIMIT,
      capacity: 10,
      purchaseLimit: 5,
    });
    const free = await seedOffering(admin, eventId, {
      unitAmount: 0,
      capacity: 10,
      purchaseLimit: 5,
    });
    const result = await buyEntry(purchaseInput(p.ref, [entryItem(top.ref, 1)]));
    expect(statusOf(result)).toBe("created");
    expect((result as { order: { totalAmount: string } }).order.totalAmount).toBe("99999999");
    const second = await world();
    const q = first(second.profiles);
    const zero = await buyEntry(purchaseInput(q.ref, [entryItem(free.ref, 2)]));
    expect(statusOf(zero)).toBe("created");
    expect((zero as { order: { totalAmount: string } }).order.totalAmount).toBe("0");
  });

  // ---- (c) a small price and a huge quantity ----------------------------------------------------

  it("TC-DB-TXN-005-008 (c) a unit price of 99,999,999 x quantity 2,147,483,647 (a total beyond 2^53 and beyond the limit) returns total_over_limit: not a throw, not a PostgreSQL 22003 or 23514, nothing written", async () => {
    const { eventId, profiles } = await world();
    const p = first(profiles);
    const o = await seedOffering(admin, eventId, {
      unitAmount: LIMIT,
      capacity: 2147483647,
      purchaseLimit: 2147483647,
    });
    const scope = scopeOf(profiles, [o], []);
    const before = await cartSnapshot(admin, scope);
    const result = await buyEntry(purchaseInput(p.ref, [entryItem(o.ref, 2147483647)]));
    expect(statusOf(result)).toBe(OVER);
    expect(await cartSnapshot(admin, scope)).toEqual(before);
    expect(await records(p.id)).toBe(0);
  });

  it("TC-DB-TXN-005-008 (c) a Goods line of 99,999,999 x 2,147,483,647 in a Cart is total_over_limit too", async () => {
    const { eventId, profiles } = await world();
    const p = first(profiles);
    const g = await seedGoods(admin, eventId, {
      unitAmount: LIMIT,
      capacity: 2147483647,
      purchaseLimit: 2147483647,
    });
    const scope = scopeOf(profiles, [], [g]);
    const before = await cartSnapshot(admin, scope);
    expect(statusOf(await buyCart(cartInput(p.ref, [goodsItem(g.ref, 2147483647)])))).toBe(OVER);
    expect(await cartSnapshot(admin, scope)).toEqual(before);
  });
});

// ---- (d) (e) a stored name or unit price that breaks the rule -------------------------------------------

describe("TC-DB-TXN-005-008 a Snapshot that would break BR-SAL-010 or BR-SAL-011 is a defect: the call throws (no SQLSTATE of the database, no value in the message) and nothing is written (SPEC-110 section 28, DB-TXN-002)", () => {
  // A probe in the name must never reach the message; a name of spaces only has no probe to look for.
  const badNames: [string, string][] = [
    ["a name of spaces only", "   "],
    ["an empty name", ""],
    ["an ideographic space only", "\u3000"],
    ["201 code points", "あ".repeat(201)],
    ["a trailing no-break space", "synthetic-probe-name\u00A0"],
    ["a leading ideographic space", "\u3000synthetic-probe-name"],
    ["a C1 control character (U+0085)", "synthetic-probe\u0085name"],
    ["a tab inside", "synthetic-probe\tname"],
  ];

  for (const [label, name] of badNames) {
    it(`TC-DB-TXN-005-008 (d) an Entry whose stored name has ${label}: throws a plain error about the name, no Order, Item, Allocation, counter change or record`, async () => {
      const { eventId, profiles } = await world();
      const p = first(profiles);
      const o = await seedOffering(admin, eventId, { name, capacity: 10, purchaseLimit: 5 });
      const scope = scopeOf(profiles, [o], []);
      const before = await cartSnapshot(admin, scope);
      const error = await refusal(buyEntry(purchaseInput(p.ref, [entryItem(o.ref, 1)])));
      expect(error).not.toBeInstanceOf(RangeError);
      expect(error.code, "from the function, not from the database").toBeUndefined();
      expect(error.message).toMatch(/name/i);
      expect(error.message).not.toContain("synthetic-probe");
      expect(error.message).not.toContain("あ");
      expect(await cartSnapshot(admin, scope)).toEqual(before);
      expect(await records(p.id)).toBe(0);
    });
  }

  it("TC-DB-TXN-005-008 (d) the 200-code-point name of four-byte characters (400 UTF-16 units) is not a defect: it is created and the Snapshot keeps the name unchanged", async () => {
    const { eventId, profiles } = await world();
    const p = first(profiles);
    const name = SMILE.repeat(200);
    const o = await seedOffering(admin, eventId, { name, capacity: 10, purchaseLimit: 5 });
    const result = await buyEntry(purchaseInput(p.ref, [entryItem(o.ref, 1)]));
    expect(statusOf(result)).toBe("created");
    const seen = await observeCart(
      admin,
      (result as { order: { orderRef: string } }).order.orderRef,
      p.id,
    );
    expect(seen.items[0]?.item_name_snapshot).toBe(name);
  });

  it("TC-DB-TXN-005-008 (d) a Goods whose stored name breaks the rule, alone and next to a good Entry, throws about the name; every table is unchanged", async () => {
    const { eventId, profiles } = await world();
    const p = first(profiles);
    const good = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const g = await seedGoods(admin, eventId, {
      name: "synthetic-probe-goods ",
      capacity: 10,
      purchaseLimit: 5,
    });
    const scope = scopeOf(profiles, [good], [g]);
    const before = await cartSnapshot(admin, scope);
    for (const items of [[goodsItem(g.ref, 1)], [entryItem(good.ref, 1), goodsItem(g.ref, 1)]]) {
      const error = await refusal(buyCart(cartInput(p.ref, items)));
      expect(error).not.toBeInstanceOf(RangeError);
      expect(error.code).toBeUndefined();
      expect(error.message).toMatch(/name/i);
      expect(error.message).not.toContain("synthetic-probe");
      expect(await cartSnapshot(admin, scope)).toEqual(before);
      expect(await records(p.id)).toBe(0);
    }
  });

  it("TC-DB-TXN-005-008 (e) a stored unit price of 100,000,000 (Entry, and a Goods in a Cart) throws about the amount, not total_over_limit; every table is unchanged", async () => {
    const { eventId, profiles } = await world();
    const p = first(profiles);
    const o = await seedOffering(admin, eventId, {
      unitAmount: "100000000",
      capacity: 10,
      purchaseLimit: 5,
    });
    const g = await seedGoods(admin, eventId, {
      unitAmount: "100000000",
      capacity: 10,
      purchaseLimit: 5,
    });
    const scope = scopeOf(profiles, [o], [g]);
    const before = await cartSnapshot(admin, scope);
    const entryError = await refusal(buyEntry(purchaseInput(p.ref, [entryItem(o.ref, 1)])));
    const goodsError = await refusal(buyCart(cartInput(p.ref, [goodsItem(g.ref, 1)])));
    for (const error of [entryError, goodsError]) {
      expect(error).not.toBeInstanceOf(RangeError);
      expect(error.code, "from the function, not from the database").toBeUndefined();
      expect(error.message).toMatch(/amount/i);
      expect(error.message).not.toContain("100000000");
    }
    expect(await cartSnapshot(admin, scope)).toEqual(before);
    expect(await records(p.id)).toBe(0);
  });

  it("TC-DB-TXN-005-008 (e) a stored unit price of 9223372036854775807 (the largest bigint) is the same defect, not an overflow of the total", async () => {
    const { eventId, profiles } = await world();
    const p = first(profiles);
    const o = await seedOffering(admin, eventId, {
      unitAmount: "9223372036854775807",
      capacity: 10,
      purchaseLimit: 5,
    });
    const scope = scopeOf(profiles, [o], []);
    const before = await cartSnapshot(admin, scope);
    const error = await refusal(buyEntry(purchaseInput(p.ref, [entryItem(o.ref, 2)])));
    expect(error).not.toBeInstanceOf(RangeError);
    expect(error.code).toBeUndefined();
    expect(error.message).toMatch(/amount/i);
    expect(error.message).not.toMatch(/bigint/i);
    expect(await cartSnapshot(admin, scope)).toEqual(before);
  });

  // ---- (f) (g) the order of the checks ----------------------------------------------------------------

  it("TC-DB-TXN-005-008 (f) a Cart of two currencies whose total is also above the limit throws the currency defect first, not total_over_limit; nothing is written", async () => {
    const { eventId, profiles } = await world();
    const p = first(profiles);
    const o = await seedOffering(admin, eventId, {
      unitAmount: 50_000_000,
      currency: "JPY",
      capacity: 10,
      purchaseLimit: 5,
    });
    const g = await seedGoods(admin, eventId, {
      unitAmount: 50_000_000,
      currency: "USD",
      capacity: 10,
      purchaseLimit: 5,
    });
    const scope = scopeOf(profiles, [o], [g]);
    const before = await cartSnapshot(admin, scope);
    const error = await refusal(
      buyCart(cartInput(p.ref, [entryItem(o.ref, 1), goodsItem(g.ref, 1)])),
    );
    expect(error.message).toMatch(/An Order has one currency/);
    expect(error.code).toBeUndefined();
    expect(await cartSnapshot(admin, scope)).toEqual(before);
    expect(await records(p.id)).toBe(0);
  });

  it("TC-DB-TXN-005-008 (g) a name that breaks the rule and a total above the limit: the name defect is thrown first, not total_over_limit", async () => {
    const { eventId, profiles } = await world();
    const p = first(profiles);
    const o = await seedOffering(admin, eventId, {
      name: "   ",
      unitAmount: 50_000_000,
      capacity: 10,
      purchaseLimit: 5,
    });
    const scope = scopeOf(profiles, [o], []);
    const before = await cartSnapshot(admin, scope);
    const error = await refusal(buyEntry(purchaseInput(p.ref, [entryItem(o.ref, 2)])));
    expect(error.message).toMatch(/name/i);
    expect(error.code).toBeUndefined();
    expect(await cartSnapshot(admin, scope)).toEqual(before);
  });

  it("TC-DB-TXN-005-008 (g) a unit price above the limit and a total above the limit: the amount defect is thrown, not total_over_limit", async () => {
    const { eventId, profiles } = await world();
    const p = first(profiles);
    const o = await seedOffering(admin, eventId, {
      unitAmount: "100000000",
      capacity: 10,
      purchaseLimit: 5,
    });
    const scope = scopeOf(profiles, [o], []);
    const before = await cartSnapshot(admin, scope);
    const error = await refusal(buyEntry(purchaseInput(p.ref, [entryItem(o.ref, 3)])));
    expect(error.message).toMatch(/amount/i);
    expect(await cartSnapshot(admin, scope)).toEqual(before);
  });

  // ---- (h) the sale judgement comes first ----------------------------------------------------------------

  it("TC-DB-TXN-005-008 (h) a target that is not on sale is rejected with its reason even when its name or unit price breaks the rule: the Snapshot is not checked for a purchase the judgement refuses", async () => {
    const { eventId, profiles } = await world();
    const p = first(profiles);
    const badName = await seedOffering(admin, eventId, {
      name: "   ",
      state: "SUSPENDED",
      capacity: 10,
      purchaseLimit: 5,
    });
    const badPrice = await seedOffering(admin, eventId, {
      unitAmount: "100000000",
      state: "SUSPENDED",
      capacity: 10,
      purchaseLimit: 5,
    });
    const scope = scopeOf(profiles, [badName, badPrice], []);
    const before = await cartSnapshot(admin, scope);
    for (const target of [badName, badPrice]) {
      const result = await buyEntry(purchaseInput(p.ref, [entryItem(target.ref, 1)]));
      expect(result).toMatchObject({
        status: "rejected",
        itemFailures: [{ kind: "ENTRY", targetRef: target.ref, reasons: ["SALES_STOPPED"] }],
      });
    }
    expect(await cartSnapshot(admin, scope)).toEqual(before);
  });

  it("TC-DB-TXN-005-008 (h) a Cart with a Goods that is not on sale and a total above the limit is rejected with the Goods' reason, not total_over_limit", async () => {
    const { eventId, profiles } = await world();
    const p = first(profiles);
    const o = await seedOffering(admin, eventId, {
      unitAmount: 50_000_000,
      capacity: 10,
      purchaseLimit: 5,
    });
    const g = await seedGoods(admin, eventId, {
      unitAmount: 50_000_000,
      state: "SUSPENDED",
      capacity: 10,
      purchaseLimit: 5,
    });
    const scope = scopeOf(profiles, [o], [g]);
    const before = await cartSnapshot(admin, scope);
    const result = await buyCart(cartInput(p.ref, [entryItem(o.ref, 1), goodsItem(g.ref, 1)]));
    expect(result).toMatchObject({
      status: "rejected",
      itemFailures: [{ kind: "GOODS", targetRef: g.ref, reasons: ["SALES_STOPPED"] }],
    });
    expect(await cartSnapshot(admin, scope)).toEqual(before);
  });
});
