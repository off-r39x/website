// PR-L1-2d C1 (TC-API-004-206, G3 / G4 on a real PostgreSQL 17): API-PUR-ENTRY-001 from an HTTP request to the database:
// createApp with createEntryPurchaseRepository (PR-L1-2c) and createPurchaseEligibilityRepository (PR-L1-2b) on the
// app_api_runtime role over verified TLS, the in-memory rate limit, a scripted Checkout port, and a stub Principal source
// that names a real Business Profile row (the real Neon Auth is not under test). SPEC-110 API-PUR-ENTRY-001 (Success,
// Conflict, UCR-110-016, Acceptance 53), §24.1, §29 step 2 / 7, §50, §51; SPEC-100 DB-TXN-002..004, DB-IDM-001 / 002;
// API-IDM-004 / 006 / 007; BR-SAL-005; REL-DB-002 / 006 / 009; REL-PAY-001 / 002; TST-GEN-004 (DB behaviour is judged on a
// real database, not on a double). Every result is read back on a fresh administrator connection (TST-CON "fresh
// connection"); each case creates its own Event, Offerings and Profiles. Faults are triggers of the test database
// (entry-purchase-faults.ts) and the commit proxy (commit-proxy.ts); nothing is patched in production code.
// Needs TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them. Synthetic data only.
// Written before the route exists: until PR-L1-2d C4 every case fails because the Entry route is not mounted.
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
  installAllocationQueryCanceledFault,
  installCommitQueryCanceledFault,
  installOrderUniqueViolationFault,
} from "../harness/db/entry-purchase-faults.ts";
import {
  hex,
  observeOrder,
  offeringCounters,
  runtimePool,
  type Seeded,
  seedEvent,
  seedOffering,
  seedPastAllocation,
  seedProfiles,
  snapshot,
} from "../harness/db/entry-purchase-fixtures.ts";
import { createFakePool } from "../harness/db/fake-pool.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { fingerprintAllTables } from "../harness/db/purchase-eligibility-rows.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

// A case seeds, requests and fingerprints every table: well above the 5 s default on a loaded runner.
vi.setConfig({ testTimeout: 60000 });

const PURPOSE = "ENTRY_TICKET_PURCHASE";
const SECOND_KEY = "synthetic-key-0000000002";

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

function appFor(
  who: Who,
  options: {
    checkout?: ReturnType<typeof createCheckoutActivationDouble>;
    entryPool?: Pool;
    overrides?: Record<string, unknown>;
  } = {},
) {
  return purchaseStartDbApp({
    entryPurchases: createEntryPurchaseRepository(options.entryPool ?? pool),
    eligibility: createPurchaseEligibilityRepository(pool),
    ...(options.checkout ? { checkout: options.checkout } : {}),
    ...(options.overrides ? { overrides: options.overrides } : {}),
    subject: who.subject,
    profileRef: who.ref,
    profileId: who.id,
  });
}
const body = (offering: Seeded, quantity = 2) => ({ offering_ref: offering.ref, quantity });
const orderRefOf = async (res: Response) =>
  ((await res.json()) as { data: { order_ref: string } }).data.order_ref;

describe("TC-API-004-206 a new purchase writes the Order, Item, Allocation, counter and replay record in one transaction, then Checkout starts after the commit (API-PUR-ENTRY-001, DB-TXN-002..004, API-IDM-004, DB-IDM-001 / 002, REL-PAY-001)", () => {
  it("TC-API-004-206 201: one PREPARED Order of the Principal's Profile with the Offering's price, one Item, one HELD Allocation, held_quantity + 2, and one replay record of digests and the Order's reference only", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const offering = await seedOffering(admin, eventId, {
      unitAmount: 3000,
      capacity: 10,
      purchaseLimit: 4,
    });
    const scope = { profileIds: [me.id], offeringIds: [offering.id] };
    const checkout = createCheckoutActivationDouble();
    let visibleAtCall = -1;
    checkout.onCall(async (request) => {
      // A fresh connection: the Order is committed before the port is called (REL-PAY-001, DB-TXN-003).
      const rows = await admin.query("SELECT state FROM app.orders WHERE public_ref = $1::uuid", [
        request.orderRef,
      ]);
      visibleAtCall = rows.rows.length;
    });
    const res = await appFor(me, { checkout }).post(body(offering));
    expect(res.status).toBe(201);
    const data = ((await res.json()) as { data: Record<string, unknown> }).data;
    expect(data).toEqual({
      order_ref: expect.any(String),
      state: "AWAITING_PAYMENT",
      checkout: expect.objectContaining({ url: SYNTHETIC_CHECKOUT_URL }),
    });
    const orderRef = data.order_ref as string;
    expect(visibleAtCall).toBe(1);
    expect(checkout.calls).toEqual([{ orderRef, principalProfileRef: me.ref }]);

    const seen = await observeOrder(admin, orderRef, me.id);
    expect(seen.order).toMatchObject({
      ref: orderRef,
      customer: me.id,
      purpose: PURPOSE,
      state: "PREPARED",
      currency: "JPY",
      total: "6000",
      cause: derivePurchaseCauseKey({
        principalProfileRef: me.ref,
        keyDigest: keyDigest(KEY),
        items: [{ kind: "ENTRY", ref: offering.ref, quantity: 2 }],
      }),
    });
    expect(seen.items).toEqual([
      expect.objectContaining({
        line_no: 1,
        quantity: 2,
        unit_amount: "3000",
        offering_ref: offering.ref,
        line_total: "6000",
      }),
    ]);
    expect(seen.allocations).toEqual([
      expect.objectContaining({ quantity: 2, state: "HELD", purpose: PURPOSE }),
    ]);
    expect(await offeringCounters(admin, offering.id)).toEqual({ held: 2, committed: 0 });
    expect(seen.records).toEqual([
      {
        operation_id: "API-PUR-ENTRY-001",
        key_digest: hex(keyDigest(KEY)),
        request_digest: hex(
          requestDigest({
            params: {},
            query: {},
            body: { offering_ref: offering.ref, quantity: 2 },
          }),
        ),
        result_ref_type: "ORDER",
        result_refs: [orderRef],
      },
    ]);
    expect(await snapshot(admin, scope)).toMatchObject({
      orders: 1,
      orderItems: 1,
      allocations: 1,
      records: 1,
    });
    // The Checkout URL and the raw Idempotency-Key are in no row (DB-IDM-001, SEC-API-020).
    for (const table of ["orders", "order_items", "idempotency_records"]) {
      const leaked = await admin.query(
        `SELECT count(*)::int AS n FROM app.${table} t WHERE t::text LIKE '%checkout.example.com%' OR t::text LIKE $1`,
        [`%${KEY}%`],
      );
      expect(leaked.rows[0].n, table).toBe(0);
    }
  });

  it("TC-API-004-206 a replay of the same key and request is 200 for the same Order; every table is unchanged; the port is called again for it (API-IDM-006)", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const offering = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const checkout = createCheckoutActivationDouble();
    const created = await appFor(me, { checkout }).post(body(offering));
    expect(created.status).toBe(201);
    const orderRef = await orderRefOf(created);
    const before = await fingerprintAllTables(admin);
    const replay = await appFor(me, { checkout }).post(body(offering));
    expect(replay.status).toBe(200);
    expect(await orderRefOf(replay)).toBe(orderRef);
    expect(await fingerprintAllTables(admin)).toEqual(before);
    expect(checkout.calls).toEqual([
      { orderRef, principalProfileRef: me.ref },
      { orderRef, principalProfileRef: me.ref },
    ]);
  });

  it("TC-API-004-206 the same key with another request is 409 IDEMPOTENCY_KEY_REUSED with details null; every table is unchanged; the port is not called", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const offering = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const checkout = createCheckoutActivationDouble();
    expect((await appFor(me, { checkout }).post(body(offering, 2))).status).toBe(201);
    const before = await fingerprintAllTables(admin);
    const reused = await appFor(me, { checkout }).post(body(offering, 3));
    expect(reused.status).toBe(409);
    expect(await errorOf(reused)).toMatchObject({
      code: "IDEMPOTENCY_KEY_REUSED",
      retryable: false,
      details: null,
    });
    expect(await fingerprintAllTables(admin)).toEqual(before);
    expect(checkout.calls).toHaveLength(1);
  });

  it("TC-API-004-206 after the replay record has expired the same key and request is 200 for the existing Order (the cause key), no second Order, and the record is renewed (API-IDM-010)", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const offering = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const scope = { profileIds: [me.id], offeringIds: [offering.id] };
    const created = await appFor(me).post(body(offering));
    expect(created.status).toBe(201);
    const orderRef = await orderRefOf(created);
    await admin.query(
      `UPDATE app.idempotency_records
          SET created_at = created_at - interval '25 hours', expires_at = expires_at - interval '25 hours'
        WHERE principal_profile_id = $1::bigint`,
      [me.id],
    );
    const again = await appFor(me).post(body(offering));
    expect(again.status).toBe(200);
    expect(await orderRefOf(again)).toBe(orderRef);
    expect(await snapshot(admin, scope)).toMatchObject({
      orders: 1,
      orderItems: 1,
      allocations: 1,
      records: 1,
    });
    expect(await offeringCounters(admin, offering.id)).toEqual({ held: 2, committed: 0 });
    const record = (
      await admin.query(
        "SELECT expires_at > now() AS live, result_refs::text[] AS refs FROM app.idempotency_records WHERE principal_profile_id = $1::bigint",
        [me.id],
      )
    ).rows[0];
    expect(record).toEqual({ live: true, refs: [orderRef] });
  });

  it("TC-API-004-206 a sale that sold out after the first success still answers the same key and request with 200 (the replay outranks the sale conditions, SEC-ABU-029 (2))", async () => {
    const { eventId, people } = await world(2);
    const me = first(people, 0);
    const other = first(people, 1);
    const offering = await seedOffering(admin, eventId, { capacity: 5, purchaseLimit: 4 });
    const created = await appFor(me).post(body(offering, 2));
    expect(created.status).toBe(201);
    const orderRef = await orderRefOf(created);
    await seedPastAllocation(admin, {
      profileId: other.id,
      offeringId: offering.id,
      quantity: 3,
      allocationState: "HELD",
      orderState: "PREPARED",
    });
    expect(await offeringCounters(admin, offering.id)).toEqual({ held: 5, committed: 0 });
    const before = await fingerprintAllTables(admin);
    const again = await appFor(me).post(body(offering, 2));
    expect(again.status).toBe(200);
    expect(await orderRefOf(again)).toBe(orderRef);
    expect(await fingerprintAllTables(admin)).toEqual(before);
  });
});

describe("TC-API-004-206 an unsuccessful purchase writes nothing and answers by the first reason with details null (Conflict, UCR-110-016, Acceptance 53, plan D-4)", () => {
  type Setup = (
    eventId: string,
    me: Who,
    other: Who,
  ) => Promise<{ offering: Seeded; quantity: number }>;
  const CASES: [label: string, status: number, code: string, setup: Setup][] = [
    [
      "an Offering that does not exist",
      404,
      "RESOURCE_NOT_FOUND",
      async (eventId) => {
        // An unrelated Offering exists in the Event; the one asked for does not.
        await seedOffering(admin, eventId);
        return { offering: { id: "0", ref: randomUUID() }, quantity: 1 };
      },
    ],
    [
      "a sale that has not started",
      409,
      "STATE_CONFLICT",
      async (eventId) => ({
        offering: await seedOffering(admin, eventId, { startsIn: "1 day", endsIn: "2 days" }),
        quantity: 1,
      }),
    ],
    [
      "a suspended sale",
      409,
      "STATE_CONFLICT",
      async (eventId) => ({
        offering: await seedOffering(admin, eventId, { state: "SUSPENDED" }),
        quantity: 1,
      }),
    ],
    [
      "a sale that has closed",
      410,
      "BUSINESS_OPPORTUNITY_EXPIRED",
      async (eventId) => ({
        offering: await seedOffering(admin, eventId, { startsIn: "-2 days", endsIn: "-1 day" }),
        quantity: 1,
      }),
    ],
    [
      "an Offering with no capacity left",
      409,
      "SOLD_OUT",
      async (eventId, _me, other) => {
        const offering = await seedOffering(admin, eventId, { capacity: 2, purchaseLimit: 5 });
        await seedPastAllocation(admin, {
          profileId: other.id,
          offeringId: offering.id,
          quantity: 2,
          allocationState: "HELD",
          orderState: "PREPARED",
        });
        return { offering, quantity: 1 };
      },
    ],
    [
      "a quantity above the remaining capacity",
      409,
      "SOLD_OUT",
      async (eventId, _me, other) => {
        const offering = await seedOffering(admin, eventId, { capacity: 3, purchaseLimit: 5 });
        await seedPastAllocation(admin, {
          profileId: other.id,
          offeringId: offering.id,
          quantity: 2,
          allocationState: "HELD",
          orderState: "PREPARED",
        });
        return { offering, quantity: 2 };
      },
    ],
    [
      "a quantity above the Purchase Limit",
      409,
      "PURCHASE_LIMIT_EXCEEDED",
      async (eventId) => ({
        offering: await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 2 }),
        quantity: 3,
      }),
    ],
    [
      "the Profile's own purchases already at the Purchase Limit",
      409,
      "PURCHASE_LIMIT_EXCEEDED",
      async (eventId, me) => {
        const offering = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 2 });
        await seedPastAllocation(admin, {
          profileId: me.id,
          offeringId: offering.id,
          quantity: 2,
          allocationState: "COMMITTED",
          orderState: "CONFIRMED",
        });
        return { offering, quantity: 1 };
      },
    ],
  ];

  it("TC-API-004-206 each case is 404 / 409 / 410 with the code of its reason, details null and no item_failures; no table changes (counters included) and the port is not called", async () => {
    for (const [label, status, code, setup] of CASES) {
      const { eventId, people } = await world(2);
      const me = first(people, 0);
      const other = first(people, 1);
      const { offering, quantity } = await setup(eventId, me, other);
      const checkout = createCheckoutActivationDouble();
      const before = await fingerprintAllTables(admin);
      const res = await appFor(me, { checkout }).post({ offering_ref: offering.ref, quantity });
      const text = await res.text();
      expect(res.status, label).toBe(status);
      expect(JSON.parse(text).error, label).toMatchObject({
        code,
        retryable: false,
        details: null,
      });
      expect(text, label).not.toContain("item_failures");
      expect(await fingerprintAllTables(admin), label).toEqual(before);
      expect(checkout.calls, label).toEqual([]);
    }
  });
});

describe("TC-API-004-206 Stage 3 and a Checkout that fails (SEC-ABU-029, REL-RTY-012, SPEC-110 §29)", () => {
  it("TC-API-004-206 429 when the resource counter of the Offering is full: Retry-After, every table unchanged by that request, and the port is not called", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const offering = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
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
    expect((await app.post(body(offering, 1))).status).toBe(201);
    const before = await fingerprintAllTables(admin);
    app.trs.store.advance(1_000);
    const res = await app.post(body(offering, 1), { "Idempotency-Key": SECOND_KEY });
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toMatch(/^[1-9]\d*$/);
    expect(await fingerprintAllTables(admin)).toEqual(before);
    expect(checkout.calls).toHaveLength(1);
  });

  it("TC-API-004-206 a Checkout failure (424, retryable) keeps the Order, the Allocation, the counter and the record; the same key then converges on the same Order with 200", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const offering = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const scope = { profileIds: [me.id], offeringIds: [offering.id] };
    const checkout = createCheckoutActivationDouble();
    checkout.queue({ kind: "failed", code: "STRIPE_TEMPORARY_FAILURE" });
    const failed = await appFor(me, { checkout }).post(body(offering));
    expect(failed.status).toBe(424);
    const text = await failed.text();
    expect(JSON.parse(text).error).toMatchObject({
      code: "STRIPE_TEMPORARY_FAILURE",
      retryable: true,
      details: null,
    });
    expect(await snapshot(admin, scope)).toMatchObject({
      orders: 1,
      orderItems: 1,
      allocations: 1,
      records: 1,
    });
    expect(await offeringCounters(admin, offering.id)).toEqual({ held: 2, committed: 0 });
    const retry = await appFor(me, { checkout }).post(body(offering));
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
    expect(await snapshot(admin, scope)).toMatchObject({ orders: 1, allocations: 1, records: 1 });
    expect(checkout.calls.map((call) => call.orderRef)).toEqual([orderRef, orderRef]);
  });

  it("TC-API-004-206 a port that throws is 500 INTERNAL_ERROR and the Order stays; the same key then answers 200 for it", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const offering = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const scope = { profileIds: [me.id], offeringIds: [offering.id] };
    const checkout = createCheckoutActivationDouble();
    checkout.queue({ kind: "throw" });
    const failed = await appFor(me, { checkout }).post(body(offering));
    expect(failed.status).toBe(500);
    expect((await errorOf(failed)).code).toBe("INTERNAL_ERROR");
    expect(await snapshot(admin, scope)).toMatchObject({ orders: 1, allocations: 1, records: 1 });
    const retry = await appFor(me, { checkout }).post(body(offering));
    expect(retry.status).toBe(200);
    expect(await snapshot(admin, scope)).toMatchObject({ orders: 1, allocations: 1, records: 1 });
  });
});

describe("TC-API-004-206 database faults (REL-DB-002 / 006 / 009, §50, §51, FP.DB.*)", () => {
  it("TC-API-004-206 a pool that cannot connect for the Transaction is 503 DATABASE_TEMPORARY_FAILURE (retryable); nothing is written and the port is not called (not sold out, not empty)", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const offering = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const scope = { profileIds: [me.id], offeringIds: [offering.id] };
    const checkout = createCheckoutActivationDouble();
    const before = await snapshot(admin, scope);
    const broken = createFakePool(undefined, {
      connect: () => new Error("synthetic pool failure"),
    });
    const res = await appFor(me, { checkout, entryPool: broken.pool }).post(body(offering));
    expect(res.status).toBe(503);
    expect(await errorOf(res)).toMatchObject({
      code: "DATABASE_TEMPORARY_FAILURE",
      retryable: true,
      details: null,
    });
    expect(await snapshot(admin, scope)).toEqual(before);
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

  it("TC-API-004-206 a COMMIT whose acknowledgement is lost (the commit is durable) is 503 DATABASE_TEMPORARY_FAILURE and the port is not called; the same key then answers 200 for the one Order", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const offering = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const scope = { profileIds: [me.id], offeringIds: [offering.id] };
    const checkout = createCheckoutActivationDouble();
    const { proxy, lossy } = await throughProxy("drop_ack");
    try {
      const res = await appFor(me, { checkout, entryPool: lossy }).post(body(offering));
      expect(res.status).toBe(503);
      expect((await errorOf(res)).code).toBe("DATABASE_TEMPORARY_FAILURE");
      expect(proxy.didDrop()).toBe(true);
    } finally {
      await lossy.end();
      await proxy.close();
    }
    expect(checkout.calls).toEqual([]);
    expect(await snapshot(admin, scope)).toMatchObject({ orders: 1, allocations: 1, records: 1 });
    const retry = await appFor(me, { checkout }).post(body(offering));
    expect(retry.status).toBe(200);
    expect(await snapshot(admin, scope)).toMatchObject({ orders: 1, allocations: 1, records: 1 });
  }, 60000);

  it("TC-API-004-206 a COMMIT that never reached the server is 503 DATABASE_TEMPORARY_FAILURE with nothing written; the same key then creates exactly one Order (201)", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const offering = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const scope = { profileIds: [me.id], offeringIds: [offering.id] };
    const checkout = createCheckoutActivationDouble();
    const before = await snapshot(admin, scope);
    const { proxy, lossy } = await throughProxy("drop_request");
    try {
      const res = await appFor(me, { checkout, entryPool: lossy }).post(body(offering));
      expect(res.status).toBe(503);
      expect((await errorOf(res)).code).toBe("DATABASE_TEMPORARY_FAILURE");
    } finally {
      await lossy.end();
      await proxy.close();
    }
    expect(checkout.calls).toEqual([]);
    expect(await snapshot(admin, scope)).toEqual(before);
    const retry = await appFor(me, { checkout }).post(body(offering));
    expect(retry.status).toBe(201);
    expect(await snapshot(admin, scope)).toMatchObject({ orders: 1, allocations: 1, records: 1 });
  }, 60000);

  it("TC-API-004-206 a unique violation (23505) inside the Transaction is 500 INTERNAL_ERROR, not a 409 and not an existing Order (plan D-3, §50 unknown); no Order, no Allocation, no record, no counter change, no port call", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const offering = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const scope = { profileIds: [me.id], offeringIds: [offering.id] };
    const before = await snapshot(admin, scope);
    const checkout = createCheckoutActivationDouble();
    const fault = await installOrderUniqueViolationFault(admin);
    try {
      const res = await appFor(me, { checkout }).post(body(offering));
      const text = await res.text();
      expect(res.status).toBe(500);
      expect(JSON.parse(text).error.code).toBe("INTERNAL_ERROR");
      expect(text).not.toContain("23505");
      expect(await fault.raised()).toBeGreaterThanOrEqual(1);
    } finally {
      await fault.remove();
    }
    expect(await snapshot(admin, scope)).toEqual(before);
    expect(checkout.calls).toEqual([]);
  });
});

// UCR-110-017 (SPEC-110 section 50 / 51, Acceptance 54; SPEC-150 REL-DB-010 / 006 / 007, Acceptance 55). A server-raised
// SQLSTATE 57014 (a trigger raises it; the real statement timeout is TC-REL-DB-010-002) before COMMIT and on COMMIT is the
// retryable 503, never a 500, 404, 409 or 410; the Checkout port is not called; the same Idempotency-Key reconciles.
describe("TC-REL-DB-010-005 API-PUR-ENTRY-001 answers a statement timeout (57014) as 503 DATABASE_TEMPORARY_FAILURE before COMMIT and on COMMIT, and the same key reconciles (REL-DB-010, REL-DB-006, REL-DB-007, SPEC-110 section 50 / 51)", () => {
  it("TC-REL-DB-010-005 a 57014 on the Allocation INSERT is 503 retryable with no SQLSTATE in the body; nothing is written, the port is not called, and the same key then creates the Order (201)", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const offering = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const scope = { profileIds: [me.id], offeringIds: [offering.id] };
    const checkout = createCheckoutActivationDouble();
    const before = await snapshot(admin, scope);
    const fault = await installAllocationQueryCanceledFault(admin);
    try {
      const res = await appFor(me, { checkout }).post(body(offering));
      const text = await res.text();
      expect(res.status).toBe(503);
      expect(JSON.parse(text).error).toMatchObject({
        code: "DATABASE_TEMPORARY_FAILURE",
        retryable: true,
        details: null,
      });
      expect(text).not.toContain("57014");
      expect(await fault.raised(), "no automatic retry").toBe(1);
    } finally {
      await fault.remove();
    }
    expect(await snapshot(admin, scope)).toEqual(before);
    expect(checkout.calls).toEqual([]);
    const retry = await appFor(me, { checkout }).post(body(offering));
    expect(retry.status).toBe(201);
    expect(await snapshot(admin, scope)).toMatchObject({ orders: 1, allocations: 1, records: 1 });
  });

  it("TC-REL-DB-010-005 a 57014 on COMMIT is 503 retryable and the port is not called; the same key then answers 201 and leaves exactly one Order", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const offering = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const scope = { profileIds: [me.id], offeringIds: [offering.id] };
    const checkout = createCheckoutActivationDouble();
    const fault = await installCommitQueryCanceledFault(admin);
    try {
      const res = await appFor(me, { checkout }).post(body(offering));
      const text = await res.text();
      expect(res.status).toBe(503);
      expect(JSON.parse(text).error).toMatchObject({
        code: "DATABASE_TEMPORARY_FAILURE",
        retryable: true,
        details: null,
      });
      expect(text).not.toContain("57014");
      expect(await fault.raised(), "no automatic retry").toBe(1);
    } finally {
      await fault.remove();
    }
    expect(checkout.calls).toEqual([]);
    // Whether the first attempt committed is not asserted (REL-GEN-008); PostgreSQL aborts it in this reproduction,
    // so the same key creates the Order (201).
    const retry = await appFor(me, { checkout }).post(body(offering));
    expect(retry.status).toBe(201);
    expect(await snapshot(admin, scope)).toMatchObject({ orders: 1, allocations: 1, records: 1 });
  });
});
