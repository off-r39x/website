// PR-L1-2c C1 (G3 DB, real PostgreSQL 17): acquireEntryAllocationAndCreateOrder(), the one transaction that locks the
// Profile and the Entry Offerings in the SPEC-100 §47 order, re-evaluates the sale conditions under those locks, and
// writes the Order (PREPARED), its Items, the Allocations (HELD), the Offering counters and the replay record together
// or not at all (SPEC-100 §19, §46-§49, SPEC-110 API-PUR-ENTRY-001 / API-PUR-CART-001, SPEC-030 §7.5, §10.5, §11,
// SPEC-070 PAY-ORD-*). Plan: ref/planning/20261127-l1-2c-entry-allocation-repo.md §4 and §6.2.
//
// The function runs as app_api_runtime over verified TLS (the privileges come from migration 0011); every parent row is
// created, and every result is read back, on the administrator connection (TST-CON "fresh connection"). Each test
// creates its own Event, Offerings and Profiles and compares only the rows it owns, so the tests do not depend on each
// other. Faults are triggers of the test database (tests/harness/db/entry-purchase-faults.ts); the hot concurrency cases
// are in l1-2c-entry-purchase-concurrency.test.ts. Needs TEST_DATABASE_URL and TEST_DATABASE_CA and fails (it does not
// skip) without them. Synthetic data only. This file is written before the implementation: until
// packages/db/src/transactions/entry-purchase.ts exists, every case fails because the function is missing.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { createServer } from "node:net";
import type { LogEvent } from "@off-r39x/observability";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type AcquireEntryAllocationInput,
  BusinessProfileNotFoundError,
  createEntryPurchaseRepository,
  type EntryAllocationOrderCreate,
} from "../../packages/db/src/index.ts";
import { observeDatabase } from "../../packages/db/src/observability.ts";
import { startCommitAcknowledgementDropProxy } from "../harness/db/commit-proxy.ts";
import { expectedCounterUpdatedAt } from "../harness/db/counter-updated-at.ts";
import {
  installCapacityOverrunFault,
  installSecondAllocationFault,
  installSerializationFailureOnce,
} from "../harness/db/entry-purchase-faults.ts";
import {
  digestOf,
  entryItem,
  hex,
  observeOrder,
  offeringCounters,
  purchaseInput,
  runtimePool,
  seedEvent,
  seedOffering,
  seedPastAllocation,
  seedProfiles,
  snapshot,
  untilBlocked,
} from "../harness/db/entry-purchase-fixtures.ts";
import { createFakePool } from "../harness/db/fake-pool.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

const PURPOSE = "ENTRY_TICKET_PURCHASE";
const QUERY_NAME = "entry_allocations.acquire_and_create_order";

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

const buy = (input: AcquireEntryAllocationInput): Promise<EntryAllocationOrderCreate> =>
  createEntryPurchaseRepository(pool).acquireEntryAllocationAndCreateOrder(input);

async function bought(input: AcquireEntryAllocationInput) {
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

// ---- TC-DB-ENT-002-001 ------------------------------------------------------------------------------

describe("TC-DB-ENT-002-001 a successful purchase writes the Order, Items, Allocations, counters and replay record in one transaction (DB-ENT-002, DB-ENT-001, DB-ORD-001..004, DB-MNY-001, BR-SAL-001..002, BR-TKT-002, BR-ORD-001..003, BR-ORD-013, BR-ORD-018, PAY-ORD-003..007, DI-030-011)", () => {
  it("TC-DB-ENT-002-001 one Item of quantity 2: created, PREPARED, the price and the name are the Offering's, the Allocation is HELD, the counter rises once, and a later price change leaves the snapshot", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const o = await seedOffering(admin, eventId, {
      name: "synthetic-entry-A",
      unitAmount: 3000,
      capacity: 10,
      purchaseLimit: 4,
    });
    const untouched = await seedOffering(admin, eventId, { name: "synthetic-entry-untouched" });
    const scope = { profileIds: [p.id], offeringIds: [o.id, untouched.id] };
    const before = await snapshot(admin, scope);
    const input = purchaseInput(p.ref, [entryItem(o.ref, 2)], {
      key: "synthetic-key-single",
      request: "synthetic-request-single",
    });

    const result = await buy(input);
    expect(result.status).toBe("created");
    if (result.status !== "created") return;
    expect(result.order).toMatchObject({
      purpose: PURPOSE,
      state: "PREPARED",
      currency: "JPY",
      totalAmount: "6000",
    });

    const seen = await observeOrder(admin, result.order.orderRef, p.id);
    expect(seen.order).toMatchObject({
      ref: result.order.orderRef,
      cause: input.purchaseCauseKey,
      customer: p.id,
      purpose: PURPOSE,
      state: "PREPARED",
      currency: "JPY",
      total: "6000",
      confirmed_at: null,
      terminal_at: null,
    });
    expect(seen.items).toEqual([
      {
        id: expect.any(String),
        line_no: 1,
        quantity: 2,
        unit_amount: "3000",
        currency: "JPY",
        item_name_snapshot: "synthetic-entry-A",
        purpose: PURPOSE,
        offering_ref: o.ref,
        line_total: "6000",
      },
    ]);
    expect(seen.allocations).toEqual([
      {
        order_item_id: (seen.items[0] as { id: string }).id,
        offering_id: o.id,
        quantity: 2,
        state: "HELD",
        purpose: PURPOSE,
        held_at: seen.order.created_at,
        committed_at: null,
        released_at: null,
      },
    ]);
    expect(seen.records).toEqual([
      {
        operation_id: "API-PUR-ENTRY-001",
        key_digest: hex(input.idempotency.keyDigest),
        request_digest: hex(input.idempotency.requestDigest),
        result_ref_type: "ORDER",
        result_refs: [result.order.orderRef],
      },
    ]);

    const after = await snapshot(admin, scope);
    expect(after.orders).toBe(before.orders + 1);
    expect(after.orderItems).toBe(before.orderItems + 1);
    expect(after.allocations).toBe(before.allocations + 1);
    expect(after.records).toBe(before.records + 1);
    const [afterO, afterUntouched] = after.offerings;
    expect(afterO).toMatchObject({ id: o.id, held: 2, committed: 0 });
    expect(
      afterO?.updatedAt,
      "updated_at is greatest(the transaction's time, trunc_ms(old) + 1 ms): DB-TIM-003, DB-TIM-004 (UCR-100-007)",
    ).toBe(
      await expectedCounterUpdatedAt(
        admin,
        seen.order.created_at as string,
        before.offerings.find((row) => row.id === o.id)?.updatedAt as string,
      ),
    );
    expect(afterUntouched).toEqual(before.offerings.find((row) => row.id === untouched.id));

    // The snapshot does not follow the Offering (BR-SAL-002).
    await admin.query(
      "UPDATE app.entry_ticket_offerings SET unit_amount = 9999, name = 'synthetic-renamed' WHERE id = $1::bigint",
      [o.id],
    );
    const later = await observeOrder(admin, result.order.orderRef, p.id);
    expect(later.items).toEqual(seen.items);
    expect(later.order.total).toBe("6000");
  }, 30000);

  it("TC-DB-ENT-002-001 a Cart of three Items in the order [O3, O1, O2]: line numbers follow the input, each Allocation has its Item's quantity, each counter rises once, the total is the sum", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const o1 = await seedOffering(admin, eventId, { name: "synthetic-O1", unitAmount: 1000 });
    const o2 = await seedOffering(admin, eventId, { name: "synthetic-O2", unitAmount: 2500 });
    const o3 = await seedOffering(admin, eventId, { name: "synthetic-O3", unitAmount: 4000 });
    for (const o of [o1, o2, o3])
      await admin.query(
        "UPDATE app.entry_ticket_offerings SET purchase_limit = 5 WHERE id = $1::bigint",
        [o.id],
      );
    const input = purchaseInput(
      p.ref,
      [entryItem(o3.ref, 1), entryItem(o1.ref, 2), entryItem(o2.ref, 3)],
      { operationId: "API-PUR-CART-001" },
    );

    const order = await bought(input);
    expect(order).toMatchObject({ purpose: PURPOSE, state: "PREPARED", totalAmount: "13500" });
    const seen = await observeOrder(admin, order.orderRef, p.id);
    expect(seen.order.total).toBe("13500");
    expect(
      seen.items.map((item) => [item.line_no, item.offering_ref, item.quantity, item.unit_amount]),
    ).toEqual([
      [1, o3.ref, 1, "4000"],
      [2, o1.ref, 2, "1000"],
      [3, o2.ref, 3, "2500"],
    ]);
    expect(seen.items.map((item) => item.item_name_snapshot)).toEqual([
      "synthetic-O3",
      "synthetic-O1",
      "synthetic-O2",
    ]);
    const sum = seen.items.reduce((acc, item) => acc + BigInt(item.line_total as string), 0n);
    expect(sum.toString(), "the Order total is the sum of the line totals (DB-MNY-001)").toBe(
      "13500",
    );
    expect(seen.allocations).toHaveLength(3);
    for (const item of seen.items) {
      const allocation = seen.allocations.find((a) => a.order_item_id === item.id);
      expect(allocation).toMatchObject({
        quantity: item.quantity,
        state: "HELD",
        purpose: PURPOSE,
        committed_at: null,
        released_at: null,
      });
    }
    expect(await offeringCounters(admin, o1.id)).toEqual({ held: 2, committed: 0 });
    expect(await offeringCounters(admin, o2.id)).toEqual({ held: 3, committed: 0 });
    expect(await offeringCounters(admin, o3.id)).toEqual({ held: 1, committed: 0 });
    expect(seen.records).toEqual([
      expect.objectContaining({
        operation_id: "API-PUR-CART-001",
        result_ref_type: "ORDER",
        result_refs: [order.orderRef],
      }),
    ]);
  }, 30000);
});

// ---- TC-DB-TXN-005-001 --------------------------------------------------------------------------------

describe("TC-DB-TXN-005-001 one Item that cannot be bought rolls everything back and every failing Item is reported (DB-TXN-005, DB-TXN-002, BR-ORD-014, BR-ORD-017, BR-SAL-005, BR-TKT-001, API-IDM-004)", () => {
  it("TC-DB-TXN-005-001 [O1 ok, O2 SUSPENDED, X unknown, O3 short by one]: rejected with the failures in input order, nothing remains, and the same request then creates the Order", async () => {
    const { eventId, profiles } = await world(2);
    const p = P(profiles, 0);
    const other = P(profiles, 1);
    const o1 = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const o2 = await seedOffering(admin, eventId, { state: "SUSPENDED", purchaseLimit: 5 });
    const o3 = await seedOffering(admin, eventId, { capacity: 5, purchaseLimit: 5 });
    const xRef = randomUUID();
    // Another Profile holds 4 of the 5, so one remains and 2 are requested.
    await seedPastAllocation(admin, {
      profileId: other.id,
      offeringId: o3.id,
      quantity: 4,
      allocationState: "HELD",
      orderState: "PREPARED",
    });
    const scope = { profileIds: [p.id], offeringIds: [o1.id, o2.id, o3.id] };
    const before = await snapshot(admin, scope);
    const input = purchaseInput(p.ref, [
      entryItem(o1.ref, 1),
      entryItem(o2.ref, 1),
      entryItem(xRef, 1),
      entryItem(o3.ref, 2),
    ]);

    expect(await buy(input)).toEqual({
      status: "rejected",
      itemFailures: [
        { kind: "ENTRY", targetRef: o2.ref, reasons: ["SALES_STOPPED"] },
        { kind: "ENTRY", targetRef: xRef, reasons: ["NOT_PUBLIC_OR_NOT_FOUND"] },
        { kind: "ENTRY", targetRef: o3.ref, reasons: ["INSUFFICIENT_QUANTITY"] },
      ],
    });
    expect(
      await snapshot(admin, scope),
      "nothing remains, not even the counters or the record",
    ).toEqual(before);

    // Repair the three causes; the same key and content find no record, so it is a first request.
    await admin.query(
      "UPDATE app.entry_ticket_offerings SET sale_control_state = 'ENABLED' WHERE id = $1::bigint",
      [o2.id],
    );
    await admin.query(
      "UPDATE app.entry_ticket_offerings SET sales_capacity = 10 WHERE id = $1::bigint",
      [o3.id],
    );
    await seedOffering(admin, eventId, { ref: xRef, capacity: 10, purchaseLimit: 5 });
    const order = await bought(input);
    const seen = await observeOrder(admin, order.orderRef, p.id);
    expect(seen.items.map((item) => item.line_no)).toEqual([1, 2, 3, 4]);
    expect(seen.allocations).toHaveLength(4);
    expect(seen.records).toHaveLength(1);
  }, 30000);

  it("TC-DB-TXN-005-001 the conditions are judged after the locks are held: a stop committed while the request waits for the Offering lock rejects it with SALES_STOPPED", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const o = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const scope = { profileIds: [p.id], offeringIds: [o.id] };
    const before = await snapshot(admin, scope);
    const holder = new Client({ connectionString: url });
    await holder.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(
        "SELECT id FROM app.entry_ticket_offerings WHERE id = $1::bigint FOR UPDATE",
        [o.id],
      );
      const call = buy(purchaseInput(p.ref, [entryItem(o.ref, 1)]));
      await untilBlocked(admin, 1);
      await holder.query(
        "UPDATE app.entry_ticket_offerings SET sale_control_state = 'SUSPENDED' WHERE id = $1::bigint",
        [o.id],
      );
      await holder.query("COMMIT");
      expect(await call).toEqual({
        status: "rejected",
        itemFailures: [{ kind: "ENTRY", targetRef: o.ref, reasons: ["SALES_STOPPED"] }],
      });
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await holder.end();
    }
    const after = await snapshot(admin, scope);
    expect(after.orders).toBe(before.orders);
    expect(after.orderItems).toBe(before.orderItems);
    expect(after.allocations).toBe(before.allocations);
    expect(after.records).toBe(before.records);
    expect(after.offerings[0]).toMatchObject({ held: 0, committed: 0, state: "SUSPENDED" });
  }, 30000);

  it("TC-DB-TXN-005-001 the sale period is judged at the statement after the locks, not at the start of the transaction: a sale that ends while the request waits for the Offering lock rejects it with SALES_CLOSED (BR-SAL-003)", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    // On sale (started a day ago, ends in a day): the request's transaction starts inside the period.
    const o = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const scope = { profileIds: [p.id], offeringIds: [o.id] };
    const before = await snapshot(admin, scope);
    const holder = new Client({ connectionString: url });
    await holder.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(
        "SELECT id FROM app.entry_ticket_offerings WHERE id = $1::bigint FOR UPDATE",
        [o.id],
      );
      const call = buy(purchaseInput(p.ref, [entryItem(o.ref, 1)]));
      await untilBlocked(admin, 1);
      // The period ends now: after the request's transaction_timestamp() but before the statement that judges it.
      // sales_starts_at is a day ago, so ck_entry_ticket_offerings_sales_period holds.
      await holder.query(
        "UPDATE app.entry_ticket_offerings SET sales_ends_at = clock_timestamp() WHERE id = $1::bigint",
        [o.id],
      );
      await holder.query("COMMIT");
      expect(await call).toEqual({
        status: "rejected",
        itemFailures: [{ kind: "ENTRY", targetRef: o.ref, reasons: ["SALES_CLOSED"] }],
      });
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await holder.end();
    }
    const after = await snapshot(admin, scope);
    expect(after.orders).toBe(before.orders);
    expect(after.orderItems).toBe(before.orderItems);
    expect(after.allocations).toBe(before.allocations);
    expect(after.records).toBe(before.records);
    expect(after.offerings[0]).toMatchObject({ held: 0, committed: 0 });
  }, 30000);
});

// ---- TC-DB-TXN-005-002 --------------------------------------------------------------------------------

const PROFILE_REF = "00000000-0000-4000-8000-0000000000c1";
const OFFERING_REF = "00000000-0000-4000-8000-0000000000c2";
const attempt = async (input: AcquireEntryAllocationInput) =>
  createEntryPurchaseRepository(fake.pool).acquireEntryAllocationAndCreateOrder(input);
let fake = createFakePool();
const valid = (): AcquireEntryAllocationInput =>
  purchaseInput(PROFILE_REF, [entryItem(OFFERING_REF, 1)]);

describe("TC-DB-TXN-005-002 malformed input and states that cannot be written are defects: they throw before anything is written (DB-TXN-005, INV-010-09, PAY-ORD-005..006)", () => {
  const defects: [string, unknown][] = [
    ["no Item", { ...valid(), items: [] }],
    [
      "51 Items",
      { ...valid(), items: Array.from({ length: 51 }, () => entryItem(randomUUID(), 1)) },
    ],
    [
      "a Goods Item",
      { ...valid(), items: [{ kind: "GOODS", goodsRef: OFFERING_REF, quantity: 1 }] },
    ],
    [
      "an upper-case offering ref",
      { ...valid(), items: [entryItem(OFFERING_REF.toUpperCase(), 1)] },
    ],
    ["an offering ref that is not a UUID", { ...valid(), items: [entryItem("not-a-uuid", 1)] }],
    [
      "the same offering twice",
      { ...valid(), items: [entryItem(OFFERING_REF, 1), entryItem(OFFERING_REF, 2)] },
    ],
    ["quantity 0", { ...valid(), items: [entryItem(OFFERING_REF, 0)] }],
    ["quantity -1", { ...valid(), items: [entryItem(OFFERING_REF, -1)] }],
    ["quantity 1.5", { ...valid(), items: [entryItem(OFFERING_REF, 1.5)] }],
    ["quantity 2147483648", { ...valid(), items: [entryItem(OFFERING_REF, 2147483648)] }],
    ["quantity NaN", { ...valid(), items: [entryItem(OFFERING_REF, Number.NaN)] }],
    [
      "a string quantity",
      { ...valid(), items: [{ ...entryItem(OFFERING_REF, 1), quantity: "2" }] },
    ],
    ["an unknown input key (customerProfileId)", { ...valid(), customerProfileId: "1" }],
    ["an unknown input key (price)", { ...valid(), price: 100 }],
    [
      "an unknown Item key (unitAmount)",
      { ...valid(), items: [{ ...entryItem(OFFERING_REF, 1), unitAmount: "1" }] },
    ],
    [
      "an unknown Item key (currency)",
      { ...valid(), items: [{ ...entryItem(OFFERING_REF, 1), currency: "JPY" }] },
    ],
    [
      "an unknown idempotency key (the raw key)",
      { ...valid(), idempotency: { ...valid().idempotency, key: "raw-key" } },
    ],
    [
      "an operation that is not API-PUR-ENTRY-001 or API-PUR-CART-001",
      { ...valid(), idempotency: { ...valid().idempotency, operationId: "API-PUR-KRK-001" } },
    ],
    [
      "a 31-byte key digest",
      { ...valid(), idempotency: { ...valid().idempotency, keyDigest: new Uint8Array(31) } },
    ],
    [
      "a 33-byte request digest",
      { ...valid(), idempotency: { ...valid().idempotency, requestDigest: new Uint8Array(33) } },
    ],
    [
      "a key digest that is a string",
      { ...valid(), idempotency: { ...valid().idempotency, keyDigest: "a".repeat(32) } },
    ],
    ["a purchase cause key that is not a UUID", { ...valid(), purchaseCauseKey: "not-a-uuid" }],
  ];
  for (const [label, input] of defects)
    it(`TC-DB-TXN-005-002 ${label} is a RangeError and the database is not touched`, async () => {
      fake = createFakePool();
      await expect(attempt(input as AcquireEntryAllocationInput)).rejects.toBeInstanceOf(
        RangeError,
      );
      expect(fake.connectAttempts()).toBe(0);
      expect(fake.clients).toEqual([]);
    });

  it("TC-DB-TXN-005-002 the input type has no price, currency, Purpose or Owner field (BR-SAL-001, checked by typecheck; a runtime value is a RangeError)", async () => {
    fake = createFakePool();
    await expect(
      attempt({
        principalProfileRef: PROFILE_REF,
        purchaseCauseKey: randomUUID(),
        items: [entryItem(OFFERING_REF, 1)],
        idempotency: valid().idempotency,
        // @ts-expect-error the input has no unit amount: the price is read from the Offering (BR-SAL-001)
        unitAmount: "1",
      }),
    ).rejects.toBeInstanceOf(RangeError);
    await expect(
      attempt({
        principalProfileRef: PROFILE_REF,
        purchaseCauseKey: randomUUID(),
        items: [
          {
            kind: "ENTRY",
            offeringRef: OFFERING_REF,
            quantity: 1,
            // @ts-expect-error an Item has no currency: it comes from the Offering (PAY-ORD-006)
            currency: "JPY",
          },
        ],
        idempotency: valid().idempotency,
      }),
    ).rejects.toBeInstanceOf(RangeError);
    await expect(
      attempt({
        principalProfileRef: PROFILE_REF,
        purchaseCauseKey: randomUUID(),
        items: [entryItem(OFFERING_REF, 1)],
        idempotency: valid().idempotency,
        // @ts-expect-error the input has no Purpose: it is derived from the Items (BR-ORD-013)
        purpose: "GOODS_PURCHASE",
      }),
    ).rejects.toBeInstanceOf(RangeError);
    expect(fake.connectAttempts()).toBe(0);
  });

  it("TC-DB-TXN-005-002 a Principal Profile that does not exist throws and writes nothing", async () => {
    const { eventId } = await world(0);
    const o = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const before = await snapshot(admin, { profileIds: [], offeringIds: [o.id] });
    // A typed defect (PR #126 review), so the API can name the Security Control (SPEC-160 section 22.2).
    const failure = buy(purchaseInput(randomUUID(), [entryItem(o.ref, 1)]));
    await expect(failure).rejects.toBeInstanceOf(BusinessProfileNotFoundError);
    await expect(failure).rejects.toThrow(/Business Profile not found/);
    expect(await snapshot(admin, { profileIds: [], offeringIds: [o.id] })).toEqual(before);
  }, 30000);

  it("TC-DB-TXN-005-002 two currencies in one Cart throw before any write (Q6, PAY-ORD-006)", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const jpy = await seedOffering(admin, eventId, { currency: "JPY", purchaseLimit: 5 });
    const usd = await seedOffering(admin, eventId, { currency: "USD", purchaseLimit: 5 });
    const scope = { profileIds: [p.id], offeringIds: [jpy.id, usd.id] };
    const before = await snapshot(admin, scope);
    await expect(
      buy(purchaseInput(p.ref, [entryItem(jpy.ref, 1), entryItem(usd.ref, 1)])),
    ).rejects.toThrow(/An Order has one currency/);
    expect(await snapshot(admin, scope)).toEqual(before);
  }, 30000);

  // UCR-030-006 (SPEC-030 BR-SAL-011, SPEC-110 section 28): a total above 99,999,999 is no longer an "Order total
  // exceeds bigint" defect that throws; it is a business result (422 at the API) with a status of its own and nothing
  // written. The same Test Case ID is kept; the full matrix (Cart, exactly 99,999,999, price defects, order of the
  // checks) is TC-DB-TXN-005-008 in ucr-030-005-006-purchase-start-repository.test.ts.
  it("TC-DB-TXN-005-002 a total above 99,999,999 (a unit price of 50,000,000 x 2) is total_over_limit before any write: it does not throw, and no Order, Item, Allocation, counter change or replay record remains (Q9 superseded by UCR-030-006, PAY-ORD-007, DB-MNY-001)", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const o = await seedOffering(admin, eventId, {
      unitAmount: 50_000_000,
      capacity: 10,
      purchaseLimit: 5,
    });
    const scope = { profileIds: [p.id], offeringIds: [o.id] };
    const before = await snapshot(admin, scope);
    const result = await buy(purchaseInput(p.ref, [entryItem(o.ref, 2)]));
    expect((result as { status: string }).status).toBe("total_over_limit");
    expect(await snapshot(admin, scope)).toEqual(before);
  }, 30000);
});

// ---- TC-DB-TXN-002-001 --------------------------------------------------------------------------------

describe("TC-DB-TXN-002-001 a failure in the middle leaves nothing behind, and a CHECK violation is a defect, not a sold-out answer (DB-TXN-002, DB-ENT-002, DI-030-004, REL-DB-002, TST-DB-005)", () => {
  it("TC-DB-TXN-002-001 FP.DB.INSIDE_STATEMENT: the second Allocation INSERT fails with P0001 after the Order, Items, counters and record were written: it throws and none of them remains", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const o1 = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const o2 = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const scope = { profileIds: [p.id], offeringIds: [o1.id, o2.id] };
    const before = await snapshot(admin, scope);
    const input = purchaseInput(p.ref, [entryItem(o1.ref, 1), entryItem(o2.ref, 2)]);
    const fault = await installSecondAllocationFault(admin);
    try {
      await expect(buy(input)).rejects.toMatchObject({ code: "P0001" });
      expect(await fault.raised(), "the fault fired once").toBe(1);
    } finally {
      await fault.remove();
    }
    expect(await snapshot(admin, scope)).toEqual(before);
    // The same request is not poisoned by the failure.
    const order = await bought(input);
    expect(order.state).toBe("PREPARED");
    expect((await snapshot(admin, scope)).allocations).toBe(2);
  }, 30000);

  it("TC-DB-TXN-002-001 a counter that violates ck_entry_ticket_offerings_capacity (23514) is thrown, never answered as rejected or SOLD_OUT, and leaves nothing", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const o = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const scope = { profileIds: [p.id], offeringIds: [o.id] };
    const before = await snapshot(admin, scope);
    const input = purchaseInput(p.ref, [entryItem(o.ref, 1)]);
    const fault = await installCapacityOverrunFault(admin);
    try {
      const outcome = await buy(input).then(
        (value) => ({ value }),
        (error: { code?: string; constraint?: string }) => ({ error }),
      );
      expect(outcome).toHaveProperty("error");
      expect((outcome as { error: { code?: string } }).error).toMatchObject({
        code: "23514",
        constraint: "ck_entry_ticket_offerings_capacity",
      });
      expect(await fault.raised(), "23514 is not retried: the fault fired once").toBe(1);
    } finally {
      await fault.remove();
    }
    expect(await snapshot(admin, scope)).toEqual(before);
    // With the fault removed, buying again succeeds: the failure left nothing that blocks the request.
    const order = await bought(input);
    expect(order.state).toBe("PREPARED");
    expect((await snapshot(admin, scope)).offerings[0]).toMatchObject({ held: 1, committed: 0 });
  }, 30000);
});

// ---- TC-REL-DB-003-001 --------------------------------------------------------------------------------

describe("TC-REL-DB-003-001 a serialization failure is retried by re-running the whole callback and never counts twice (REL-DB-001, REL-DB-003, BR-SAL-007, DI-030-012)", () => {
  it("TC-REL-DB-003-001 the first Allocation INSERT (after the counter UPDATE) fails with 40001: one retry is observed, one Order exists, and the counter rose once", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const o = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const scope = { profileIds: [p.id], offeringIds: [o.id] };
    events.length = 0;
    const fault = await installSerializationFailureOnce(admin);
    let result: EntryAllocationOrderCreate;
    try {
      result = await buy(purchaseInput(p.ref, [entryItem(o.ref, 3)]));
      expect(await fault.raised(), "the failure was injected exactly once").toBe(1);
      expect(
        await fault.observedHeld(),
        "the failure came after the counter UPDATE: the failed attempt had already raised held_quantity by 3",
      ).toBe(3);
    } finally {
      await fault.remove();
    }
    expect(result.status).toBe("created");
    const after = await snapshot(admin, scope);
    expect(after.orders).toBe(1);
    expect(after.orderItems).toBe(1);
    expect(after.allocations).toBe(1);
    expect(after.records).toBe(1);
    expect(after.offerings[0]).toMatchObject({ held: 3, committed: 0 });
    const retries = events.filter(
      (event) =>
        event.event_name === "db.transaction.retry_scheduled" &&
        (event as { sqlstate?: string }).sqlstate === "40001" &&
        event.query_name === QUERY_NAME,
    );
    expect(retries).toHaveLength(1);
  }, 30000);
});

// ---- TC-BR-SAL-006-101 --------------------------------------------------------------------------------

describe("TC-BR-SAL-006-101 the purchase limit counts the Profile's HELD and COMMITTED quantities of the Offering, nothing else (BR-SAL-006, BR-TKT-004, BR-TKT-003)", () => {
  it("TC-BR-SAL-006-101 COMMITTED counts (even when the Order was canceled later), RELEASED does not, other Offerings and other Profiles do not count towards the limit but others count towards the capacity", async () => {
    const { eventId, profiles } = await world(3);
    const p = P(profiles, 0);
    const rival = P(profiles, 1);
    const late = P(profiles, 2);
    // Limit 3, capacity 8. P: COMMITTED 1 (CONFIRMED) + COMMITTED 1 (Order CANCELED afterwards) + RELEASED 5.
    const o = await seedOffering(admin, eventId, { capacity: 8, purchaseLimit: 3 });
    const elsewhere = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 3 });
    const past = (profileId: string, offeringId: string, quantity: number) => ({
      profileId,
      offeringId,
      quantity,
    });
    await seedPastAllocation(admin, {
      ...past(p.id, o.id, 1),
      allocationState: "COMMITTED",
      orderState: "CONFIRMED",
    });
    await seedPastAllocation(admin, {
      ...past(p.id, o.id, 1),
      allocationState: "COMMITTED",
      orderState: "CANCELED",
    });
    await seedPastAllocation(admin, {
      ...past(p.id, o.id, 5),
      allocationState: "RELEASED",
      orderState: "CANCELED",
    });
    // The same Profile's use of another Offering, and another Profile's HELD of this one.
    await seedPastAllocation(admin, {
      ...past(p.id, elsewhere.id, 3),
      allocationState: "COMMITTED",
      orderState: "CONFIRMED",
    });
    await seedPastAllocation(admin, {
      ...past(rival.id, o.id, 3),
      allocationState: "HELD",
      orderState: "PREPARED",
    });
    // Used capacity of o: HELD 3 + COMMITTED 2 = 5 of 8. P's own: COMMITTED 2 (limit 3).

    const limited = (offeringRef: string) => ({
      status: "rejected",
      itemFailures: [
        { kind: "ENTRY", targetRef: offeringRef, reasons: ["PURCHASE_LIMIT_EXCEEDED"] },
      ],
    });
    expect(await buy(purchaseInput(p.ref, [entryItem(o.ref, 2)]))).toEqual(limited(o.ref));
    expect((await bought(purchaseInput(p.ref, [entryItem(o.ref, 1)]))).state).toBe("PREPARED");
    // Now HELD 1 + COMMITTED 2 = 3: the limit is used up although capacity remains (8 - 6 = 2).
    expect(await buy(purchaseInput(p.ref, [entryItem(o.ref, 1)]))).toEqual(limited(o.ref));
    // Another Profile's HELD and P's new HELD use the capacity: 2 remain, 3 are asked for.
    expect(await buy(purchaseInput(late.ref, [entryItem(o.ref, 3)]))).toEqual({
      status: "rejected",
      itemFailures: [{ kind: "ENTRY", targetRef: o.ref, reasons: ["INSUFFICIENT_QUANTITY"] }],
    });
    expect(await offeringCounters(admin, o.id)).toEqual({ held: 4, committed: 2 });
    expect(await offeringCounters(admin, elsewhere.id)).toEqual({ held: 0, committed: 3 });
  }, 30000);
});

// ---- TC-API-IDM-006-002 -------------------------------------------------------------------------------

describe("TC-API-IDM-006-002 the same key and content replay the first Order; the same key with other content is reused (API-IDM-005..007, TST-IDM-005)", () => {
  it("TC-API-IDM-006-002 replay returns the same Order in its current state and writes nothing; reused writes nothing; another Operation ID is another record", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const o = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const scope = { profileIds: [p.id], offeringIds: [o.id] };
    const input = purchaseInput(p.ref, [entryItem(o.ref, 2)], {
      key: "synthetic-key-replay",
      request: "synthetic-request-replay",
    });
    const first = await bought(input);
    const afterFirst = await snapshot(admin, scope);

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
    expect(await snapshot(admin, scope)).toEqual(afterFirst);

    const reused = await buy({
      ...input,
      idempotency: { ...input.idempotency, requestDigest: digestOf("synthetic-other-content") },
    });
    expect(reused).toEqual({ status: "reused" });
    expect(await snapshot(admin, scope)).toEqual(afterFirst);

    // The same key under the other Operation ID is another record: it buys again (a new cause key).
    const cart = await buy({
      ...input,
      purchaseCauseKey: randomUUID(),
      idempotency: { ...input.idempotency, operationId: "API-PUR-CART-001" },
    });
    expect(cart.status).toBe("created");
    if (cart.status === "created") expect(cart.order.orderRef).not.toBe(first.orderRef);
    const records = (await observeOrder(admin, first.orderRef, p.id)).records;
    expect(records.map((record) => record.operation_id).sort()).toEqual([
      "API-PUR-CART-001",
      "API-PUR-ENTRY-001",
    ]);
  }, 30000);
});

// ---- TC-API-IDM-010-002 -------------------------------------------------------------------------------

describe("TC-API-IDM-010-002 the replay record is auxiliary: the purchase cause key alone converges on the one Order (API-IDM-001, API-IDM-010, TST-IDM-008, INV-010-10)", () => {
  it("TC-API-IDM-010-002 with the record deleted, the same key, content and cause key return the same Order as existing, rewrite the record and add no row", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const o = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const scope = { profileIds: [p.id], offeringIds: [o.id] };
    const input = purchaseInput(p.ref, [entryItem(o.ref, 2)]);
    const first = await bought(input);
    const afterFirst = await snapshot(admin, scope);
    await admin.query(
      "DELETE FROM app.idempotency_records WHERE principal_profile_id = $1::bigint",
      [p.id],
    );

    expect(await buy(input)).toEqual({ status: "existing", order: first });
    const after = await snapshot(admin, scope);
    expect(after.orders).toBe(afterFirst.orders);
    expect(after.orderItems).toBe(afterFirst.orderItems);
    expect(after.allocations).toBe(afterFirst.allocations);
    expect(after.offerings).toEqual(afterFirst.offerings);
    expect(after.records, "the record is written again").toBe(1);
    expect((await observeOrder(admin, first.orderRef, p.id)).records).toEqual([
      expect.objectContaining({ result_ref_type: "ORDER", result_refs: [first.orderRef] }),
    ]);
  }, 30000);

  it("TC-API-IDM-010-002 the cause key of another Profile's Order, or of another set of Items, is a defect: it throws and writes nothing", async () => {
    const { eventId, profiles } = await world(2);
    const p = P(profiles, 0);
    const q = P(profiles, 1);
    const o = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const scope = { profileIds: [p.id, q.id], offeringIds: [o.id] };
    const input = purchaseInput(p.ref, [entryItem(o.ref, 2)]);
    await bought(input);
    const before = await snapshot(admin, scope);

    // Another Profile with the same cause key (a wrong derivation, never a client's choice).
    await expect(
      buy(purchaseInput(q.ref, [entryItem(o.ref, 2)], { cause: input.purchaseCauseKey })),
    ).rejects.toThrow(/Purchase cause key of another Profile/);
    // The same Profile and cause key, but other Items (new key, so the record does not decide first).
    await expect(
      buy(purchaseInput(p.ref, [entryItem(o.ref, 1)], { cause: input.purchaseCauseKey })),
    ).rejects.toThrow(/Purchase cause key of another set of Items/);
    expect(await snapshot(admin, scope)).toEqual(before);
  }, 30000);

  it("TC-API-IDM-010-002 an existing Order of [A x 1, A x 1] is not the Order of [A x 1, B x 1]: the Items must match one to one, so it throws and writes nothing", async () => {
    const { eventId, profiles } = await world(1);
    const p = P(profiles, 0);
    const a = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const b = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const cause = randomUUID();
    // The Order of this Profile and cause key, written directly: two Items of the same Offering A.
    const orderId = (
      await admin.query(
        `INSERT INTO app.orders(purchase_cause_key, customer_profile_id, purpose, state, currency, total_amount)
         VALUES ($1::uuid, $2::bigint, 'ENTRY_TICKET_PURCHASE', 'PREPARED', 'JPY', 6000) RETURNING id::text`,
        [cause, p.id],
      )
    ).rows[0].id as string;
    for (const lineNo of [1, 2])
      await admin.query(
        `INSERT INTO app.order_items(order_id, purpose, line_no, quantity, unit_amount, currency, item_name_snapshot,
                                     entry_offering_id)
         VALUES ($1::bigint, 'ENTRY_TICKET_PURCHASE', $2, 1, 3000, 'JPY', 'synthetic-entry-ticket', $3::bigint)`,
        [orderId, lineNo, a.id],
      );
    const scope = { profileIds: [p.id], offeringIds: [a.id, b.id] };
    const before = await snapshot(admin, scope);
    await expect(
      buy(purchaseInput(p.ref, [entryItem(a.ref, 1), entryItem(b.ref, 1)], { cause })),
    ).rejects.toThrow(/Purchase cause key of another set of Items/);
    expect(await snapshot(admin, scope)).toEqual(before);
  }, 30000);

  it("TC-API-IDM-010-002 a cause key committed by another transaction while the INSERT waits is a 23505 on uq_orders_purchase_cause_key: it is thrown as it is (not read again, never converted to existing) with nothing written", async () => {
    const { eventId, profiles } = await world(2);
    const p = P(profiles, 0);
    const q = P(profiles, 1);
    const o = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const scope = { profileIds: [p.id], offeringIds: [o.id] };
    const before = await snapshot(admin, scope);
    const cause = randomUUID();
    const holder = new Client({ connectionString: url });
    await holder.connect();
    try {
      // An uncommitted Order of Q with the cause key: P's SELECT does not see it, P's INSERT waits on the unique index.
      await holder.query("BEGIN");
      await holder.query(
        `INSERT INTO app.orders(purchase_cause_key, customer_profile_id, purpose, state, currency, total_amount)
         VALUES ($1::uuid, $2::bigint, 'ENTRY_TICKET_PURCHASE', 'PREPARED', 'JPY', 0)`,
        [cause, q.id],
      );
      const call = buy(purchaseInput(p.ref, [entryItem(o.ref, 1)], { cause })).then(
        (value) => ({ value }),
        (error: { code?: string; constraint?: string }) => ({ error }),
      );
      await untilBlocked(admin, 1);
      await holder.query("COMMIT");
      const outcome = await call;
      expect(outcome, "a defect is thrown, not answered").toHaveProperty("error");
      expect((outcome as { error: { code?: string; constraint?: string } }).error).toMatchObject({
        code: "23505",
        constraint: "uq_orders_purchase_cause_key",
      });
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await holder.end();
    }
    const after = await snapshot(admin, scope);
    expect(after.orders, "only Q's Order exists, none of P's").toBe(before.orders);
    expect(after.allocations).toBe(before.allocations);
    expect(after.records).toBe(before.records);
    expect(after.offerings).toEqual(before.offerings);
  }, 30000);
});

// ---- TC-API-IDM-004-003 -------------------------------------------------------------------------------

describe("TC-API-IDM-004-003 a lost COMMIT acknowledgement is commit_unknown, and the same request then converges (REL-DB-006, API-IDM-004, SPEC-110 §51, FP.DB.AFTER_COMMIT_SENT_BEFORE_ACK)", () => {
  async function throughProxy(mode: "drop_ack" | "drop_request") {
    const target = new URL(url as string);
    target.username = "app_api_runtime";
    target.password = "";
    const proxy = await startCommitAcknowledgementDropProxy(target, { mode });
    const lossy = new Pool({ connectionString: proxy.url, ssl: false, max: 1 });
    lossy.on("error", () => undefined);
    return { proxy, lossy };
  }

  it("TC-API-IDM-004-003 drop_ack: commit_unknown, the Order is in the database, and the same key replays it", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const o = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const scope = { profileIds: [p.id], offeringIds: [o.id] };
    const input = purchaseInput(p.ref, [entryItem(o.ref, 2)]);
    const { proxy, lossy } = await throughProxy("drop_ack");
    try {
      expect(
        await createEntryPurchaseRepository(lossy).acquireEntryAllocationAndCreateOrder(input),
      ).toEqual({
        status: "commit_unknown",
      });
      expect(proxy.didDrop()).toBe(true);
    } finally {
      await lossy.end();
      await proxy.close();
    }
    const committed = await snapshot(admin, scope);
    expect(committed).toMatchObject({ orders: 1, orderItems: 1, allocations: 1, records: 1 });
    expect(committed.offerings[0]).toMatchObject({ held: 2 });
    const replay = await buy(input);
    expect(replay.status).toBe("replay");
    expect(await snapshot(admin, scope)).toEqual(committed);
  }, 60000);

  it("TC-API-IDM-004-003 drop_request: commit_unknown, nothing is in the database, and the same key then creates exactly one Order", async () => {
    const { eventId, profiles } = await world();
    const p = P(profiles, 0);
    const o = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const scope = { profileIds: [p.id], offeringIds: [o.id] };
    const before = await snapshot(admin, scope);
    const input = purchaseInput(p.ref, [entryItem(o.ref, 2)]);
    const { proxy, lossy } = await throughProxy("drop_request");
    try {
      expect(
        await createEntryPurchaseRepository(lossy).acquireEntryAllocationAndCreateOrder(input),
      ).toEqual({
        status: "commit_unknown",
      });
      expect(proxy.didDrop()).toBe(true);
    } finally {
      await lossy.end();
      await proxy.close();
    }
    expect(await snapshot(admin, scope)).toEqual(before);
    expect((await buy(input)).status).toBe("created");
    expect(await snapshot(admin, scope)).toMatchObject({ orders: 1, allocations: 1, records: 1 });
  }, 60000);
});

// ---- TC-REL-DB-009-004 --------------------------------------------------------------------------------

describe("TC-REL-DB-009-004 a database that cannot be reached is unavailable, not a sold-out or a rejected answer (REL-DB-009, SPEC-110 §51)", () => {
  it("TC-REL-DB-009-004 a closed port answers unavailable", async () => {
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
        await createEntryPurchaseRepository(dead).acquireEntryAllocationAndCreateOrder(
          purchaseInput(randomUUID(), [entryItem(randomUUID(), 1)]),
        ),
      ).toEqual({ status: "unavailable" });
    } finally {
      await dead.end();
    }
  }, 30000);
});
