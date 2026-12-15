// UCR-030-005 / UCR-030-006 C1 (TC-API-004-210 for API-PUR-ENTRY-001 and TC-API-004-312 for API-PUR-CART-001, G3 / G4 on a
// real PostgreSQL 17): a purchase start whose total would be above 99,999,999 (SPEC-030 BR-SAL-011) is `422
// DOMAIN_RULE_VIOLATION` with `details: null` and leaves nothing (no Order, Item, Allocation, counter change or replay
// record, no Checkout); a Snapshot whose name breaks BR-SAL-010, or whose unit price breaks BR-SAL-011, is `500
// INTERNAL_ERROR` with `details: null` and leaves nothing (SPEC-110 sections 24.1 and 28, API-IDM-004, SPEC-140 SEC-ABU-029,
// SPEC-170 TST-RLM-004). The pre-check (SEC-ABU-029) evaluates Stage 3 only when every Item is purchasable and the sum of the
// read unit prices x the requested quantities is within the limit; a request whose total is above it records no Stage 3
// counter, whatever the Transaction then answers. createApp with the real repositories on the app_api_runtime role over
// verified TLS, the in-memory rate limit, a scripted Checkout port, and a stub Principal source that names a real Business
// Profile row (the real Neon Auth is not under test), as in l1-2d-entry-purchase-api.test.ts and l1-2d2-cart-purchase-api.test.ts.
// The cases that need a stored name or unit price that breaks the rule drop the DB-SAL-003 / DB-MNY-003 CHECKs of this
// file's own isolated test database (tests/harness/db/sale-limit-faults.ts; a no-op while they do not exist, PR-SL-1).
// Every result is read back on a fresh administrator connection (TST-CON "fresh connection"). Needs TEST_DATABASE_URL and
// TEST_DATABASE_CA; it fails (it does not skip) without them. Synthetic data only. The Web is not connected to the real API,
// so G8 is not run. Written before the implementation: until the Transaction and the pre-check apply the limits, a request
// of a total above the limit is a 201 and a name or price defect is also a 201.
import { readFile } from "node:fs/promises";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createEntryPurchaseRepository,
  createPurchaseEligibilityRepository,
} from "../../packages/db/src/index.ts";
import {
  createCheckoutActivationDouble,
  errorOf,
  purchaseStartDbApp,
} from "../harness/api/purchase-start-rig.ts";
import {
  runtimePool,
  type Seeded,
  seedEvent,
  seedOffering,
  seedProfiles,
} from "../harness/db/entry-purchase-fixtures.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { observeCart, seedGoods } from "../harness/db/goods-purchase-fixtures.ts";
import { fingerprintAllTables } from "../harness/db/purchase-eligibility-rows.ts";
import { dropSaleLimitChecks } from "../harness/db/sale-limit-faults.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

// A case seeds, requests and fingerprints every table: well above the 5 s default on a loaded runner.
vi.setConfig({ testTimeout: 60000 });

const SECOND_KEY = "synthetic-key-0000000002";
const PURCHASE_STARTED = "payment.order.purchase_started";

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

function appFor(who: Who, checkout = createCheckoutActivationDouble()) {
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
type App = ReturnType<typeof appFor>;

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
const entryBody = (offering: Seeded, quantity: number) => ({
  offering_ref: offering.ref,
  quantity,
});
const startedOf = (app: App) =>
  app.records.filter((record) => record.event_name === PURCHASE_STARTED);
const orderCount = async () =>
  (await admin.query("SELECT count(*)::int AS n FROM app.orders")).rows[0].n as number;

/** The 422 of an over-limit total: the code, the flags and no detail (UCR-110-016 style; nothing about the amounts). */
async function expect422(res: Response) {
  const text = await res.text();
  expect(res.status).toBe(422);
  const error = JSON.parse(text).error as { code: string; retryable: boolean; details: unknown };
  expect(error).toMatchObject({ code: "DOMAIN_RULE_VIOLATION", retryable: false, details: null });
  expect(text).not.toContain("item_failures");
  expect(text).not.toMatch(/100000000|99999999|50000000|total|currency/i);
}
async function expect500(res: Response) {
  const text = await res.text();
  expect(res.status).toBe(500);
  expect(JSON.parse(text).error).toMatchObject({ code: "INTERNAL_ERROR", details: null });
  expect(text).not.toMatch(/name|amount|currency|BR-SAL/i);
}

// ---- TC-API-004-210: API-PUR-ENTRY-001 -----------------------------------------------------------------

describe("TC-API-004-210 an Entry purchase whose total is above 99,999,999 is 422 DOMAIN_RULE_VIOLATION and leaves nothing; exactly 99,999,999 is 201 (API-PUR-ENTRY-001, BR-SAL-011, SEC-ABU-029, API-IDM-004)", () => {
  it("TC-API-004-210 unit 50,000,000 x 2: 422 with details null; every table is unchanged (no Order, Item, Allocation, counter change, replay record); no Checkout and no purchase_started record; Stage 3 is neither evaluated nor recorded; the same key sent again is again a 422", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const offering = await seedOffering(admin, eventId, {
      unitAmount: 50_000_000,
      capacity: 10,
      purchaseLimit: 5,
    });
    const checkout = createCheckoutActivationDouble();
    const before = await fingerprintAllTables(admin);
    const app = appFor(me, checkout);
    await expect422(await app.post(entryBody(offering, 2)));
    expect(app.resourceCalls()).toEqual([]);
    expect(app.resourceKeys()).toEqual([]);
    expect(app.order.filter((step) => step === "repository")).toHaveLength(1);
    expect(await fingerprintAllTables(admin)).toEqual(before);
    expect(checkout.calls).toEqual([]);
    expect(startedOf(app)).toEqual([]);
    // Nothing was recorded, so a re-send is judged as a first request (not a replay of a stored answer).
    await expect422(await app.post(entryBody(offering, 2)));
    expect(app.order.filter((step) => step === "repository")).toHaveLength(2);
    expect(await fingerprintAllTables(admin)).toEqual(before);
    expect(checkout.calls).toEqual([]);
  });

  it("TC-API-004-210 once the price is within the limit, the same Idempotency-Key and body create the Order (no record of the 422 was kept)", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const offering = await seedOffering(admin, eventId, {
      unitAmount: 50_000_000,
      capacity: 10,
      purchaseLimit: 5,
    });
    const checkout = createCheckoutActivationDouble();
    const app = appFor(me, checkout);
    await expect422(await app.post(entryBody(offering, 2)));
    await admin.query(
      "UPDATE app.entry_ticket_offerings SET unit_amount = 1000 WHERE id = $1::bigint",
      [offering.id],
    );
    const res = await app.post(entryBody(offering, 2));
    expect(res.status).toBe(201);
    const orderRef = ((await res.json()) as { data: { order_ref: string } }).data.order_ref;
    const seen = await observeCart(admin, orderRef, me.id);
    expect(seen.order).toMatchObject({ total: "2000", state: "PREPARED" });
    expect(seen.records).toHaveLength(1);
    expect(checkout.calls).toHaveLength(1);
  });

  it("TC-API-004-210 unit 99,999,999 x 2,147,483,647: 422 (not a 500, not an overflow); nothing changes and Stage 3 is not recorded", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const offering = await seedOffering(admin, eventId, {
      unitAmount: 99_999_999,
      capacity: 2147483647,
      purchaseLimit: 2147483647,
    });
    const before = await fingerprintAllTables(admin);
    const app = appFor(me);
    await expect422(await app.post(entryBody(offering, 2147483647)));
    expect(app.resourceKeys()).toEqual([]);
    expect(await fingerprintAllTables(admin)).toEqual(before);
  });

  it("TC-API-004-210 a total of exactly 99,999,999 (33,333,333 x 3): 201; the Order total, the Item and the Allocation are written, Stage 3 is recorded once and Checkout starts after the commit", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const offering = await seedOffering(admin, eventId, {
      unitAmount: 33_333_333,
      capacity: 10,
      purchaseLimit: 5,
    });
    const checkout = createCheckoutActivationDouble();
    const app = appFor(me, checkout);
    const res = await app.post(entryBody(offering, 3));
    expect(res.status).toBe(201);
    const orderRef = ((await res.json()) as { data: { order_ref: string } }).data.order_ref;
    const seen = await observeCart(admin, orderRef, me.id);
    expect(seen.order).toMatchObject({ total: "99999999", state: "PREPARED" });
    expect(seen.items).toEqual([
      expect.objectContaining({ quantity: 3, unit_amount: "33333333", line_total: "99999999" }),
    ]);
    expect(seen.entryAllocations).toEqual([
      expect.objectContaining({ quantity: 3, state: "HELD" }),
    ]);
    expect(app.resourceCalls()).toHaveLength(1);
    expect(app.resourceKeys()).toHaveLength(1);
    expect(checkout.calls).toHaveLength(1);
  });

  it("TC-API-004-210 a stored name that breaks BR-SAL-010 (spaces only; 201 code points; a trailing no-break space; a C1 character) is 500 INTERNAL_ERROR with details null, no value in the body; every table is unchanged, Stage 3 stays recorded (the total is within the limit), no Checkout", async () => {
    for (const name of [
      "   ",
      "あ".repeat(201),
      "synthetic-probe-name\u00A0",
      "synthetic-probe\u0085name",
    ]) {
      const { eventId, people } = await world();
      const me = first(people);
      const offering = await seedOffering(admin, eventId, {
        name,
        unitAmount: 3000,
        capacity: 10,
        purchaseLimit: 5,
      });
      const checkout = createCheckoutActivationDouble();
      const before = await fingerprintAllTables(admin);
      const app = appFor(me, checkout);
      const res = await app.post(entryBody(offering, 1));
      const text = await res.clone().text();
      await expect500(res);
      expect(text).not.toContain("synthetic-probe");
      expect(app.resourceCalls()).toHaveLength(1);
      expect(app.resourceKeys()).toHaveLength(1);
      expect(await fingerprintAllTables(admin)).toEqual(before);
      expect(checkout.calls).toEqual([]);
      expect(startedOf(app)).toEqual([]);
    }
  });

  it("TC-API-004-210 a stored unit price of 100,000,000 is 500 INTERNAL_ERROR (a defect, not the 422 of an over-limit total); the pre-check already finds the total above the limit, so Stage 3 is not recorded; every table is unchanged, no Checkout", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const offering = await seedOffering(admin, eventId, {
      unitAmount: "100000000",
      capacity: 10,
      purchaseLimit: 5,
    });
    const checkout = createCheckoutActivationDouble();
    const before = await fingerprintAllTables(admin);
    const app = appFor(me, checkout);
    await expect500(await app.post(entryBody(offering, 1)));
    expect(app.resourceCalls()).toEqual([]);
    expect(app.resourceKeys()).toEqual([]);
    expect(await fingerprintAllTables(admin)).toEqual(before);
    expect(checkout.calls).toEqual([]);
    expect(startedOf(app)).toEqual([]);
  });

  it("TC-API-004-210 the 200-code-point name of four-byte characters (400 UTF-16 units) is accepted: 201 and the Snapshot keeps the name unchanged", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const name = "\u{1F600}".repeat(200);
    const offering = await seedOffering(admin, eventId, {
      name,
      unitAmount: 3000,
      capacity: 10,
      purchaseLimit: 5,
    });
    const res = await appFor(me).post(entryBody(offering, 1));
    expect(res.status).toBe(201);
    const orderRef = ((await res.json()) as { data: { order_ref: string } }).data.order_ref;
    expect((await observeCart(admin, orderRef, me.id)).items[0]?.item_name_snapshot).toBe(name);
  });
});

// ---- TC-API-004-312: API-PUR-CART-001 -----------------------------------------------------------------------

describe("TC-API-004-312 a Cart whose total is above 99,999,999 is 422 DOMAIN_RULE_VIOLATION, records no Stage 3 counter and leaves nothing; a mixed currency stays 500; exactly 99,999,999 is 201 (API-PUR-CART-001, BR-SAL-011, SEC-ABU-029, TST-RLM-004, API-IDM-004)", () => {
  it("TC-API-004-312 (a) three products of one currency at 50,000,000 x 1: 422 with details null; Stage 3 is neither evaluated nor recorded; no Order, Item, Allocation, Goods Order Item, counter change or record; no Checkout; the same key sent again is again a 422", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const offering = await seedOffering(admin, eventId, {
      unitAmount: 50_000_000,
      capacity: 10,
      purchaseLimit: 5,
    });
    const second = await seedOffering(admin, eventId, {
      unitAmount: 50_000_000,
      capacity: 10,
      purchaseLimit: 5,
    });
    const goods = await seedGoods(admin, eventId, {
      unitAmount: 50_000_000,
      capacity: 10,
      purchaseLimit: 5,
    });
    const checkout = createCheckoutActivationDouble();
    const before = await fingerprintAllTables(admin);
    const ordersBefore = await orderCount();
    const app = appFor(me, checkout);
    const items = [e(offering), e(second), g(goods)];
    await expect422(await app.postCart({ items }));
    expect(app.resourceCalls()).toEqual([]);
    expect(app.resourceKeys()).toEqual([]);
    expect(app.order.filter((step) => step === "repository")).toHaveLength(1);
    expect(await fingerprintAllTables(admin)).toEqual(before);
    expect(checkout.calls).toEqual([]);
    expect(startedOf(app)).toEqual([]);
    await expect422(await app.postCart({ items }));
    expect(app.resourceKeys()).toEqual([]);
    expect(await fingerprintAllTables(admin)).toEqual(before);
    expect(await orderCount()).toBe(ordersBefore);
  });

  it("TC-API-004-312 (a) the Order is not split: a Cart of 100,000,000 creates no Order for part of the Items either", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const offering = await seedOffering(admin, eventId, {
      unitAmount: 60_000_000,
      capacity: 10,
      purchaseLimit: 5,
    });
    const goods = await seedGoods(admin, eventId, {
      unitAmount: 40_000_000,
      capacity: 10,
      purchaseLimit: 5,
    });
    const before = await fingerprintAllTables(admin);
    const app = appFor(me);
    await expect422(await app.postCart({ items: [e(offering), g(goods)] }));
    expect(await fingerprintAllTables(admin)).toEqual(before);
  });

  it("TC-API-004-312 (b) a Cart of exactly 99,999,999 (an Entry of 50,000,000 and a Goods of 49,999,999): 201; Stage 3 is evaluated and recorded for both resources; the Order total is 99,999,999", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const offering = await seedOffering(admin, eventId, {
      unitAmount: 50_000_000,
      capacity: 10,
      purchaseLimit: 5,
    });
    const goods = await seedGoods(admin, eventId, {
      unitAmount: 49_999_999,
      capacity: 10,
      purchaseLimit: 5,
    });
    const checkout = createCheckoutActivationDouble();
    const app = appFor(me, checkout);
    const res = await app.postCart({ items: [e(offering), g(goods)] });
    expect(res.status).toBe(201);
    const orderRef = ((await res.json()) as { data: { order_ref: string } }).data.order_ref;
    const seen = await observeCart(admin, orderRef, me.id);
    expect(seen.order).toMatchObject({ total: "99999999", state: "PREPARED", currency: "JPY" });
    expect(seen.items.map((item) => item.line_total)).toEqual(["50000000", "49999999"]);
    expect(app.resourceCalls()).toHaveLength(1);
    expect(app.resourceKeys()).toHaveLength(2);
    expect(checkout.calls).toHaveLength(1);
  });

  it("TC-API-004-312 (c) products of two currencies at 50,000,000 x 1 each (the total is also above the limit): 500 INTERNAL_ERROR, not 422; Stage 3 is neither evaluated nor recorded; nothing is left; no Checkout", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const offering = await seedOffering(admin, eventId, {
      unitAmount: 50_000_000,
      currency: "JPY",
      capacity: 10,
      purchaseLimit: 5,
    });
    const second = await seedOffering(admin, eventId, {
      unitAmount: 50_000_000,
      currency: "JPY",
      capacity: 10,
      purchaseLimit: 5,
    });
    const usd = await seedGoods(admin, eventId, {
      unitAmount: 50_000_000,
      currency: "USD",
      capacity: 10,
      purchaseLimit: 5,
    });
    const checkout = createCheckoutActivationDouble();
    const before = await fingerprintAllTables(admin);
    const app = appFor(me, checkout);
    const res = await app.postCart({ items: [e(offering), e(second), g(usd)] });
    const text = await res.text();
    expect(res.status).toBe(500);
    expect(JSON.parse(text).error).toMatchObject({ code: "INTERNAL_ERROR", details: null });
    expect(app.resourceCalls()).toEqual([]);
    expect(app.resourceKeys()).toEqual([]);
    expect(await fingerprintAllTables(admin)).toEqual(before);
    expect(checkout.calls).toEqual([]);
    expect(startedOf(app)).toEqual([]);
  });

  it("TC-API-004-312 (c) products of two currencies whose total is within the limit stay 500 with Stage 3 recorded (TC-API-004-310 (i) is unchanged)", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const offering = await seedOffering(admin, eventId, {
      unitAmount: 3000,
      currency: "JPY",
      capacity: 10,
      purchaseLimit: 5,
    });
    const usd = await seedGoods(admin, eventId, {
      unitAmount: 800,
      currency: "USD",
      capacity: 10,
      purchaseLimit: 5,
    });
    const before = await fingerprintAllTables(admin);
    const app = appFor(me);
    const res = await app.postCart({ items: [e(offering), g(usd)] });
    expect(res.status).toBe(500);
    expect(app.resourceCalls()).toHaveLength(1);
    expect(app.resourceKeys()).toHaveLength(2);
    expect(await fingerprintAllTables(admin)).toEqual(before);
  });

  it("TC-API-004-312 (d) a stored name that breaks BR-SAL-010 in a Goods of a Cart (spaces only; 201 code points; a trailing ideographic space): 500 INTERNAL_ERROR, nothing left, Stage 3 recorded (the total is within the limit)", async () => {
    for (const name of ["   ", "あ".repeat(201), "synthetic-probe-goods\u3000"]) {
      const { eventId, people } = await world();
      const me = first(people);
      const offering = await seedOffering(admin, eventId, {
        unitAmount: 3000,
        capacity: 10,
        purchaseLimit: 5,
      });
      const goods = await seedGoods(admin, eventId, {
        name,
        unitAmount: 800,
        capacity: 10,
        purchaseLimit: 5,
      });
      const checkout = createCheckoutActivationDouble();
      const before = await fingerprintAllTables(admin);
      const app = appFor(me, checkout);
      const res = await app.postCart({ items: [e(offering), g(goods)] });
      const text = await res.clone().text();
      await expect500(res);
      expect(text).not.toContain("synthetic-probe");
      expect(app.resourceCalls()).toHaveLength(1);
      expect(await fingerprintAllTables(admin)).toEqual(before);
      expect(checkout.calls).toEqual([]);
    }
  });

  it("TC-API-004-312 (d) a stored unit price of 100,000,000 in a Goods of a Cart: 500 INTERNAL_ERROR (not 422); Stage 3 is not recorded (the pre-check total is above the limit); nothing left", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const offering = await seedOffering(admin, eventId, {
      unitAmount: 3000,
      capacity: 10,
      purchaseLimit: 5,
    });
    const goods = await seedGoods(admin, eventId, {
      unitAmount: "100000000",
      capacity: 10,
      purchaseLimit: 5,
    });
    const checkout = createCheckoutActivationDouble();
    const before = await fingerprintAllTables(admin);
    const app = appFor(me, checkout);
    await expect500(await app.postCart({ items: [e(offering), g(goods)] }));
    expect(app.resourceCalls()).toEqual([]);
    expect(await fingerprintAllTables(admin)).toEqual(before);
    expect(checkout.calls).toEqual([]);
  });

  it("TC-API-004-312 a Cart that is not purchasable (a Goods suspended) with a total above the limit is the 409 item_failures, not 422: the sale judgement is first and Stage 3 is not recorded", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const offering = await seedOffering(admin, eventId, {
      unitAmount: 50_000_000,
      capacity: 10,
      purchaseLimit: 5,
    });
    const goods = await seedGoods(admin, eventId, {
      unitAmount: 50_000_000,
      state: "SUSPENDED",
      capacity: 10,
      purchaseLimit: 5,
    });
    const before = await fingerprintAllTables(admin);
    const app = appFor(me);
    const res = await app.postCart({ items: [e(offering), g(goods)] });
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toMatchObject({ code: "STATE_CONFLICT" });
    expect(app.resourceCalls()).toEqual([]);
    expect(await fingerprintAllTables(admin)).toEqual(before);
  });

  it("TC-API-004-312 a second request with another Idempotency-Key and the same over-limit content is also a first request: 422 again, and still nothing is stored", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const offering = await seedOffering(admin, eventId, {
      unitAmount: 50_000_000,
      capacity: 10,
      purchaseLimit: 5,
    });
    const before = await fingerprintAllTables(admin);
    const app = appFor(me);
    await expect422(await app.postCart({ items: [e(offering, 2)] }));
    await expect422(
      await app.postCart({ items: [e(offering, 2)] }, { "Idempotency-Key": SECOND_KEY }),
    );
    expect(app.resourceKeys()).toEqual([]);
    expect(await fingerprintAllTables(admin)).toEqual(before);
  });
});
