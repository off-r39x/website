// PR-L1-2d-2 C1 (TC-API-004-001 concurrency, G3 on a real PostgreSQL 17; a supplement to TC-CON-ENTRY-001 and the
// Goods counterpart, not the formal G10 evidence): API-PUR-CART-001 under parallel requests, from the HTTP request to
// the database (API-IDM-009, TST-IDM-007, DB-IDM-002, BR-TKT-003, BR-SAL-005, BR-ORD-013, DB-ENT-002, DB-GDS-001,
// DB-TXN-005). The race window is made by a barrier, not by a sleep: a setup session holds a row lock, the requests start
// together, and the test waits until PostgreSQL itself reports that the expected number of app_api_runtime backends are
// blocked on a lock before the holder commits. The verdict is the counts and the final database state, never which
// request wins. Every request gets its own app (and so its own in-memory rate limit), because the per-subject burst of
// purchase_checkout (3 per 10 s) is a hard ceiling the configuration cannot raise. The pool is sized for the case, warmed
// first, and has the runtime options of createDatabase (lock_timeout 1000 ms). Needs TEST_DATABASE_URL and
// TEST_DATABASE_CA; it fails (it does not skip) without them. Synthetic data only. Written before the route exists: until
// PR-L1-2d-2 C4 every request is 404 and the counts do not hold.
import { readFile } from "node:fs/promises";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createEntryPurchaseRepository,
  createPurchaseEligibilityRepository,
} from "../../packages/db/src/index.ts";
import {
  createCheckoutActivationDouble,
  purchaseStartDbApp,
} from "../harness/api/purchase-start-rig.ts";
import {
  offeringCounters,
  runtimePool,
  type Seeded,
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
  cartSnapshot,
  inventoryCounters,
  seedGoods,
} from "../harness/db/goods-purchase-fixtures.ts";

vi.setConfig({ testTimeout: 60000 });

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

type Who = Seeded & { readonly subject: string };
const first = <T>(list: readonly T[], index = 0): T => {
  const value = list[index];
  if (value === undefined) throw new Error("fixture missing");
  return value;
};
async function profiles(count: number): Promise<Who[]> {
  const seeded = await seedProfiles(admin, count);
  const subjects = (
    await admin.query(
      "SELECT id::text AS id, auth_subject::text AS subject FROM app.business_profiles WHERE id = ANY($1::bigint[])",
      [seeded.map((profile) => profile.id)],
    )
  ).rows as { id: string; subject: string }[];
  return seeded.map((profile) => ({
    ...profile,
    subject: subjects.find((row) => row.id === profile.id)?.subject ?? "",
  }));
}

/** One request of one Profile, on its own app, over the shared pool. */
function appOf(pool: Pool, who: Who, checkout: ReturnType<typeof createCheckoutActivationDouble>) {
  const repository = createEntryPurchaseRepository(pool);
  return purchaseStartDbApp({
    entryPurchases: repository,
    cartPurchases: repository,
    eligibility: createPurchaseEligibilityRepository(pool),
    checkout,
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
const KEY = "synthetic-key-0000000001";
const postCart = (
  pool: Pool,
  who: Who,
  checkout: ReturnType<typeof createCheckoutActivationDouble>,
  items: Wire[],
  key = KEY,
) => appOf(pool, who, checkout).postCart({ items }, { "Idempotency-Key": key });
const scopeOf = (
  people: readonly Who[],
  offerings: readonly Seeded[],
  goods: readonly Seeded[],
): CartScope => ({
  profileIds: people.map((person) => person.id),
  offeringIds: offerings.map((offering) => offering.id),
  goodsIds: goods.map((item) => item.id),
});
type Outcome = Awaited<ReturnType<typeof settle<Response>>>;
async function statusesOf(outcomes: Outcome[]): Promise<number[]> {
  const statuses: number[] = [];
  for (const outcome of outcomes) {
    expect(outcome.settled).toBe("value");
    if (outcome.settled === "value") statuses.push(outcome.value.status);
  }
  return statuses.sort();
}

/** Holds `holderSql` locked from a setup session until `blocked` runtime backends wait on a lock, then commits it. */
async function release<T>(
  holderSql: string,
  holderValues: unknown[],
  blocked: number,
  start: () => Promise<T>[],
): Promise<T[]> {
  const holder = new Client({ connectionString: url });
  await holder.connect();
  try {
    await holder.query("BEGIN");
    await holder.query(holderSql, holderValues);
    const calls = start();
    await untilBlocked(admin, blocked);
    await holder.query("COMMIT");
    return await Promise.all(calls);
  } finally {
    await holder.query("ROLLBACK").catch(() => undefined);
    await holder.end();
  }
}

describe("TC-API-004-001 parallel Carts (API-PUR-CART-001, API-IDM-009, TST-IDM-007, DB-IDM-002, BR-TKT-003, BR-SAL-005, DB-TXN-005)", () => {
  it("TC-API-004-001 5 parallel requests with one Idempotency-Key and one mixed Cart: one 201 and four 200, one order_ref, one Order, one Entry and one Goods Allocation, both counters risen once, one replay record", async () => {
    const eventId = await seedEvent(admin);
    const me = first(await profiles(1));
    const offering = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const goods = await seedGoods(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const scope = scopeOf([me], [offering], [goods]);
    const pool = runtimePool(url as string, ca, 7);
    try {
      await warmPool(pool, 7);
      const checkout = createCheckoutActivationDouble();
      const outcomes = await release(
        "SELECT id FROM app.business_profiles WHERE id = $1::bigint FOR UPDATE",
        [me.id],
        5,
        () =>
          Array.from({ length: 5 }, () =>
            settle(postCart(pool, me, checkout, [e(offering, 2), g(goods, 3)])),
          ),
      );
      expect(await statusesOf(outcomes)).toEqual([200, 200, 200, 200, 201]);
      const refs = new Set<string>();
      for (const outcome of outcomes)
        if (outcome.settled === "value")
          refs.add(
            ((await outcome.value.json()) as { data: { order_ref: string } }).data.order_ref,
          );
      expect(refs.size).toBe(1);
      expect(await cartSnapshot(admin, scope)).toMatchObject({
        orders: 1,
        orderItems: 2,
        allocations: 1,
        goodsOrderItems: 1,
        goodsAllocations: 1,
        records: 1,
      });
      expect(await offeringCounters(admin, offering.id)).toEqual({ held: 2, committed: 0 });
      expect(await inventoryCounters(admin, goods.id)).toEqual({ held: 3, committed: 0 });
    } finally {
      await pool.end();
    }
  });

  it("TC-API-004-001 6 Profiles buy a Cart of [ample Entry, Goods with capacity 3] in parallel: three 201 and three 409 with item_failures of the Goods only (SOLD_OUT or INSUFFICIENT_QUANTITY); held = HELD Allocations = 3, never above the capacity; each Order of a loser does not exist", async () => {
    const eventId = await seedEvent(admin);
    const people = await profiles(6);
    const offering = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 4 });
    const goods = await seedGoods(admin, eventId, { capacity: 3, purchaseLimit: 4 });
    const scope = scopeOf(people, [offering], [goods]);
    const pool = runtimePool(url as string, ca, 8);
    try {
      await warmPool(pool, 8);
      const checkout = createCheckoutActivationDouble();
      const outcomes = await release(
        "SELECT goods_id FROM app.goods_inventory WHERE goods_id = $1::bigint FOR UPDATE",
        [goods.id],
        6,
        () =>
          people.map((who) => settle(postCart(pool, who, checkout, [e(offering, 1), g(goods, 1)]))),
      );
      expect(await statusesOf(outcomes)).toEqual([201, 201, 201, 409, 409, 409]);
      for (const outcome of outcomes) {
        if (outcome.settled !== "value" || outcome.value.status !== 409) continue;
        const error = (
          (await outcome.value.json()) as {
            error: {
              code: string;
              details: { item_failures: { kind: string; target_ref: string; reasons: string[] }[] };
            };
          }
        ).error;
        expect(error.code).toBe("STATE_CONFLICT");
        expect(error.details.item_failures).toHaveLength(1);
        const failure = first(error.details.item_failures);
        expect([failure.kind, failure.target_ref]).toEqual(["GOODS", goods.ref]);
        expect(["SOLD_OUT", "INSUFFICIENT_QUANTITY"]).toContain(first(failure.reasons));
      }
      expect(await inventoryCounters(admin, goods.id)).toEqual({ held: 3, committed: 0 });
      expect(await offeringCounters(admin, offering.id)).toEqual({ held: 3, committed: 0 });
      expect(await cartSnapshot(admin, scope)).toMatchObject({
        orders: 3,
        allocations: 3,
        goodsAllocations: 3,
        goodsOrderItems: 3,
        records: 3,
      });
      expect(checkout.calls).toHaveLength(3);
    } finally {
      await pool.end();
    }
  });

  it("TC-API-004-001 Entry capacity 3 and six parallel requests, alternating the Cart and the Entry purchase of the same Offering: exactly three succeed, the counter is 3, and no request is a 500 or a 503", async () => {
    const eventId = await seedEvent(admin);
    const people = await profiles(6);
    const offering = await seedOffering(admin, eventId, { capacity: 3, purchaseLimit: 4 });
    const scope = scopeOf(people, [offering], []);
    const pool = runtimePool(url as string, ca, 8);
    try {
      await warmPool(pool, 8);
      const checkout = createCheckoutActivationDouble();
      const outcomes = await release(
        "SELECT id FROM app.entry_ticket_offerings WHERE id = $1::bigint FOR UPDATE",
        [offering.id],
        6,
        () =>
          people.map((who, index) =>
            settle(
              index % 2 === 0
                ? postCart(pool, who, checkout, [e(offering, 1)])
                : appOf(pool, who, checkout).post(
                    { offering_ref: offering.ref, quantity: 1 },
                    { "Idempotency-Key": KEY },
                  ),
            ),
          ),
      );
      const statuses = await statusesOf(outcomes);
      expect(statuses.filter((status) => status === 201)).toHaveLength(3);
      expect(statuses.filter((status) => status >= 500)).toEqual([]);
      expect(statuses.filter((status) => status === 409)).toHaveLength(3);
      expect(await offeringCounters(admin, offering.id)).toEqual({ held: 3, committed: 0 });
      expect(await cartSnapshot(admin, scope)).toMatchObject({ orders: 3, allocations: 3 });
    } finally {
      await pool.end();
    }
  });

  it("TC-API-004-001 four Carts that name the same two Offerings and two Goods in opposite input orders all complete (the locks are taken in one fixed order, so no deadlock, no 500, no 503); every counter is 4", async () => {
    const eventId = await seedEvent(admin);
    const people = await profiles(4);
    const e1 = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 4 });
    const e2 = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 4 });
    const g1 = await seedGoods(admin, eventId, { capacity: 20, purchaseLimit: 4 });
    const g2 = await seedGoods(admin, eventId, { capacity: 20, purchaseLimit: 4 });
    const scope = scopeOf(people, [e1, e2], [g1, g2]);
    const pool = runtimePool(url as string, ca, 6);
    try {
      await warmPool(pool, 6);
      const checkout = createCheckoutActivationDouble();
      const forward = [e(e1), e(e2), g(g1), g(g2)];
      const backward = [g(g2), g(g1), e(e2), e(e1)];
      const outcomes = await release(
        "SELECT id FROM app.entry_ticket_offerings WHERE id = $1::bigint FOR UPDATE",
        [e1.id],
        4,
        () =>
          people.map((who, index) =>
            settle(postCart(pool, who, checkout, index % 2 === 0 ? forward : backward)),
          ),
      );
      expect(await statusesOf(outcomes)).toEqual([201, 201, 201, 201]);
      expect(await offeringCounters(admin, e1.id)).toEqual({ held: 4, committed: 0 });
      expect(await offeringCounters(admin, e2.id)).toEqual({ held: 4, committed: 0 });
      expect(await inventoryCounters(admin, g1.id)).toEqual({ held: 4, committed: 0 });
      expect(await inventoryCounters(admin, g2.id)).toEqual({ held: 4, committed: 0 });
      expect(await cartSnapshot(admin, scope)).toMatchObject({
        orders: 4,
        orderItems: 16,
        allocations: 8,
        goodsAllocations: 8,
        records: 4,
      });
    } finally {
      await pool.end();
    }
  });
});
