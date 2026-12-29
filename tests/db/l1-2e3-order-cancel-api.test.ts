// PR-L1-2e-3 C1 (TC-PAY-FLR-002-202, TC-REL-REC-018-003, TC-API-003-203, TC-API-IDM-006-005, TC-API-IDM-006-006,
// TC-REL-DB-009-008; G3 / G4 on a real PostgreSQL 17): API-ORD-002 (POST /api/v1/self/orders/{order_ref}/cancel, SPEC-110 §30,
// §18.1, §24.1, §49, §50, §51, §61 Acceptance 46, 47, 51, 57, 58) from an HTTP request to the database. createApp with the
// real order cancellation repository and the real owner Order read repository on the app_api_runtime role over verified TLS
// (migrations 0013 and 0015 only: the runtime privilege is not worked around, so a read of an ungranted column fails with
// 42501), the scripted Provider port double, the in-memory rate limit and a stub Principal source that names a real Business
// Profile row (the real Neon Auth is not under test). Every Order, Attempt and Binding is written, and every result is read
// back, on the administrator connection (TST-CON "fresh connection"); each case creates its own Event, Offerings, Goods and
// Profiles. The Provider port of an AWAITING_PAYMENT Order is a double (the Stripe adapter is PR-L1-2e-4, Q-A=A), so the
// Provider side is evidence by a test double (TST-PRV-001), not a Provider contract (G9 is not executed). The port double's
// hook looks at the database from the administrator connection at call time: no backend of app_api_runtime is inside a
// transaction (REL-TMO-002, DB-TXN-003) and the step 2 record is committed (SPEC-110 §30 step 2). Decisions of the user (G-a
// 2026-12-12): Q-A=A, Q-B=A, Q-C=A (an AWAITING_PAYMENT Order without an active Payment Binding is 500, nothing changed, no
// record, no port call), Q-D=A (`Cache-Control: no-store, private, max-age=0` and `Pragma: no-cache`). The expectations come
// from SPEC-110 §30 and the Specifications named above, not from the implementation. Needs TEST_DATABASE_URL and
// TEST_DATABASE_CA; it fails (it does not skip) without them. Synthetic data only. Written before the repository, the service
// and the route exist: until PR-L1-2e-3 C3 / C4 every case fails (the repository is not exported, the path is 404).
import { readFile } from "node:fs/promises";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { keyDigest } from "../../apps/api/src/api/middleware/idempotency.ts";
import { createOwnerOrderReadRepository } from "../../packages/db/src/index.ts";
import {
  createCheckoutClosureDouble,
  errorOf,
  expectedClaim,
  KEY,
  lifecycleOf,
  type OrderCancellationStoreLike,
  type OrderCancelRig,
  OTHER_KEY,
  orderCancelRig,
} from "../harness/api/order-cancel-rig.ts";
import { principalFor } from "../harness/api/purchase-start-rig.ts";
import { startCommitAcknowledgementDropProxy } from "../harness/db/commit-proxy.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import {
  activeBindingOf,
  addAttempt,
  cancellationRepository,
  deactivateBindings,
  observePortCalls,
  recordsOf,
  removeBindings,
  seedOwners,
  type Who,
} from "../harness/db/order-cancel-fixtures.ts";
import {
  caseKey,
  counterMismatches,
  hex,
  type OrderSpec,
  observeWorld,
  type ReleaseWorld,
  resolveCasesOf,
  runtimePool,
  type SeededOrder,
  scopeOf,
  seedEvent,
  seedGoods,
  seedOffering,
  seedOrder,
  setInventoryHeld,
  setOfferingHeld,
} from "../harness/db/order-release-fixtures.ts";
import { BC_INSTANT, setInstant } from "../harness/db/timestamp-range.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

// A case seeds, requests and observes every table: well above the 5 s default on a loaded runner.
vi.setConfig({ testTimeout: 60000 });

const EVENT = "consistency_review.lifecycle.changed";
const ENT_REASON = "ENT_OFFERING_COUNTER_INCONSISTENT";
const GDS_REASON = "GDS_INVENTORY_COUNTER_INCONSISTENT";

let admin: Client;
let ca: string;
let pool: Pool;

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  await installSyntheticDirectory(admin);
  ca = await readFile(caPath as string, "utf8");
  pool = runtimePool(url as string, ca, 6);
});
afterAll(async () => {
  await pool?.end();
  await admin?.end();
});

const first = <T>(list: readonly T[], index = 0): T => {
  const value = list[index];
  if (value === undefined) throw new Error("fixture missing");
  return value;
};

/** A fresh Event with `count` Business Profiles, each with the Auth Subject the stub Principal source reports. */
async function world(count = 1): Promise<{ eventId: string; people: Who[] }> {
  return { eventId: await seedEvent(admin), people: await seedOwners(admin, count) };
}

type AppOptions = {
  pool?: Pool;
  store?: OrderCancellationStoreLike;
  closer?: ReturnType<typeof createCheckoutClosureDouble>;
  owner?: ReturnType<typeof createOwnerOrderReadRepository>;
  overrides?: Record<string, unknown>;
  principal?: () => ReturnType<typeof principalFor>;
};
/** An app on the real repositories, signed in as `who`. */
function appFor(who: Who, options: AppOptions = {}): OrderCancelRig {
  const on = options.pool ?? pool;
  return orderCancelRig({
    store: options.store ?? cancellationRepository(on),
    owner: options.owner ?? createOwnerOrderReadRepository(pool),
    closer: options.closer ?? createCheckoutClosureDouble(),
    subject: who.subject,
    profileRef: who.ref,
    principal: options.principal ?? (() => principalFor(who.subject, who.ref, who.id)),
    ...(options.overrides ? { overrides: options.overrides } : {}),
  });
}

const observe = (orders: readonly SeededOrder[]) => observeWorld(admin, scopeOf(orders));
const KEY_HEX = hex(keyDigest(KEY));
const requestHexOf = (orderRef: string) => hex(expectedClaim(orderRef).requestDigest);

/** The wire item of an Order as it is in the database now (SPEC-110 §30 Success: the API-ORD-001 item). */
async function itemOf(order: SeededOrder, state: string, outcome: string) {
  const head = (
    await admin.query(
      `SELECT purpose, currency, total_amount::text AS total,
              to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at
         FROM app.orders WHERE id = $1::bigint`,
      [order.id],
    )
  ).rows[0] as { purpose: string; currency: string; total: string; created_at: string };
  const lines = (
    await admin.query(
      `SELECT CASE WHEN entry_offering_id IS NOT NULL THEN 'ENTRY' ELSE 'GOODS' END AS kind,
              item_name_snapshot AS name, quantity
         FROM app.order_items WHERE order_id = $1::bigint ORDER BY line_no`,
      [order.id],
    )
  ).rows as { kind: string; name: string; quantity: number }[];
  return {
    order_ref: order.ref,
    purpose: head.purpose,
    state,
    outcome,
    created_at: head.created_at,
    total: { amount: head.total, currency: head.currency },
    items: lines.map(({ kind, name, quantity }) => ({ kind, name, quantity })),
  };
}
const CANCELED_ITEM = (order: SeededOrder) => itemOf(order, "CANCELED", "TERMINAL_FAILURE");
const dataOf = async (res: Response) => ((await res.json()) as { data: unknown }).data;

/** What a cancel of an unpaid Order writes: the Order, its HELD Allocations and counters, its Items (SPEC-110 §30 step 6). */
function expectCancelled(after: ReleaseWorld, before: ReleaseWorld, order: SeededOrder) {
  const row = after.orders.find((candidate) => candidate.id === order.id);
  expect(row?.state).toBe("CANCELED");
  expect(row?.terminal_at).not.toBeNull();
  for (const allocation of [...after.entryAllocations, ...after.goodsAllocations])
    expect(allocation.state, "Allocation").toBe("RELEASED");
  for (const counter of [...after.offerings, ...after.inventories]) expect(counter.held).toBe(0);
  for (const item of after.goodsOrderItems) expect(item.state).toBe("CANCELED");
  expect(after.items).toEqual(before.items);
  expect(after.auditEvents).toBe(before.auditEvents);
  expect(after.notificationRequests).toBe(before.notificationRequests);
  expect(after.goodsHandoffs).toEqual(before.goodsHandoffs);
  expect(after.cases).toEqual([]);
}
/** Nothing of the business changed (records are judged separately). */
function expectBusinessUnchanged(after: ReleaseWorld, before: ReleaseWorld) {
  expect({ ...after, records: [], recordRows: [] }).toEqual({
    ...before,
    records: [],
    recordRows: [],
  });
}

type Variant = "ENTRY" | "GOODS" | "COMPOSITE";
async function seedUnpaid(
  who: Who,
  eventId: string,
  variant: Variant,
  spec: Partial<OrderSpec> = {},
) {
  const offering = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 6 });
  const goods = await seedGoods(admin, eventId, { capacity: 10, purchaseLimit: 6 });
  const order = await seedOrder(admin, {
    profile: who,
    ...(variant !== "GOODS" ? { entry: [{ offering, quantity: 2 }] } : {}),
    ...(variant !== "ENTRY" ? { goods: [{ goods, quantity: 1 }] } : {}),
    ...spec,
  });
  return { order, offering, goods };
}

describe("TC-PAY-FLR-002-202 PREPARED with no Checkout Session is cancelled without the Provider (SPEC-110 §30, §61 Acceptance 46, 57, SPEC-070 §27, API-IDM-004)", () => {
  const VARIANTS: Variant[] = ["ENTRY", "GOODS", "COMPOSITE"];
  const ATTEMPTS: [string, AttemptShape][] = [
    ["no Attempt", []],
    ["only FAILED Attempts", ["FAILED", "FAILED"]],
  ];
  type AttemptShape = ("PENDING" | "SUCCEEDED" | "FAILED" | "UNKNOWN")[];
  for (const variant of VARIANTS)
    for (const [name, attempts] of ATTEMPTS)
      it(`TC-PAY-FLR-002-202 (a) ${variant} Order with ${name}: 200 with the item of the cancelled Order; Order CANCELED, HELD Allocations RELEASED, each counter lowered once, PENDING_PAYMENT Items CANCELED, one replay record (ORDER, [order_ref]) written by the release, the port not called`, async () => {
        const { eventId, people } = await world();
        const me = first(people);
        const { order } = await seedUnpaid(me, eventId, variant, { attempts });
        const before = await observe([order]);
        const r = appFor(me);
        const res = await r.cancel(order.ref);
        expect(res.status).toBe(200);
        expect(await dataOf(res)).toEqual(await CANCELED_ITEM(order));
        const after = await observe([order]);
        expectCancelled(after, before, order);
        expect(after.records).toHaveLength(1);
        expect(after.records[0]).toMatchObject({
          operation_id: "API-ORD-002",
          key_digest: KEY_HEX,
          request_digest: requestHexOf(order.ref),
          result_ref_type: "ORDER",
          result_refs: [order.ref],
        });
        expect(r.closer.calls).toEqual([]);
        expect(await counterMismatches(admin, scopeOf([order]))).toEqual([]);
      });

  const BLOCKING: [string, AttemptShape, boolean][] = [
    ["a PENDING Attempt", ["PENDING"], false],
    ["an UNKNOWN Attempt", ["UNKNOWN"], false],
    ["a SUCCEEDED Attempt with its Binding", ["SUCCEEDED"], false],
    ["a SUCCEEDED Attempt whose Binding does not exist", ["SUCCEEDED"], true],
    ["a FAILED Attempt next to a PENDING one", ["FAILED", "PENDING"], false],
  ];
  it.each(BLOCKING)(
    "TC-PAY-FLR-002-202 (b) PREPARED with %s: 424 STRIPE_TEMPORARY_FAILURE (retryable); every row, counter, Attempt and Binding is as before, no record is written, the port is not called; the same key again is judged as a first request (424)",
    async (_name, attempts, withoutBinding) => {
      const { eventId, people } = await world();
      const me = first(people);
      const { order } = await seedUnpaid(me, eventId, "COMPOSITE", { attempts });
      if (withoutBinding) await removeBindings(admin, order.id);
      const before = await observe([order]);
      const r = appFor(me);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const res = await r.cancel(order.ref);
        expect(res.status).toBe(424);
        const error = await errorOf(res);
        expect(error.code).toBe("STRIPE_TEMPORARY_FAILURE");
        expect(error.retryable).toBe(true);
        expect(error.details).toBeNull();
      }
      expect(await observe([order])).toEqual(before);
      expect(await recordsOf(admin, me.id)).toEqual([]);
      expect(r.closer.calls).toEqual([]);
    },
  );

  const NOT_CANCELLED = ["CONFIRMED", "PAYMENT_FAILED", "EXPIRED", "REVIEW_REQUIRED"] as const;
  it.each(NOT_CANCELLED)(
    "TC-PAY-FLR-002-202 (g) a %s Order: 409 STATE_CONFLICT (details null); nothing changes, no record is written, the port is not called",
    async (state) => {
      const { eventId, people } = await world();
      const me = first(people);
      const { order } = await seedUnpaid(me, eventId, "COMPOSITE", { state });
      const before = await observe([order]);
      const r = appFor(me);
      const res = await r.cancel(order.ref);
      expect(res.status).toBe(409);
      const error = await errorOf(res);
      expect(error.code).toBe("STATE_CONFLICT");
      expect(error.details).toBeNull();
      expect(await observe([order])).toEqual(before);
      expect(r.closer.calls).toEqual([]);
    },
  );

  it("TC-PAY-FLR-002-202 (h) AWAITING_PAYMENT whose Payment Binding is not active (Q-C=A), and a KARAOKE_PURCHASE Order: 500 INTERNAL_ERROR; nothing changes, no record, no port call", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const inactive = (
      await seedUnpaid(me, eventId, "ENTRY", { state: "AWAITING_PAYMENT", attempts: ["SUCCEEDED"] })
    ).order;
    await deactivateBindings(admin, inactive.id);
    const gone = (
      await seedUnpaid(me, eventId, "ENTRY", { state: "AWAITING_PAYMENT", attempts: ["SUCCEEDED"] })
    ).order;
    await removeBindings(admin, gone.id);
    const karaoke = await seedOrder(admin, { profile: me, karaoke: true });
    const orders = [inactive, gone, karaoke];
    const before = await observe(orders);
    const r = appFor(me);
    for (const order of orders) {
      const res = await r.cancel(order.ref);
      expect(res.status, order.ref).toBe(500);
      expect((await errorOf(res)).code).toBe("INTERNAL_ERROR");
    }
    expect(await observe(orders)).toEqual(before);
    expect(await recordsOf(admin, me.id)).toEqual([]);
    expect(r.closer.calls).toEqual([]);
  });

  it("TC-PAY-FLR-002-202 (h2) the key of another Order's cancel used for an AWAITING_PAYMENT Order without an active Payment Binding is 409 IDEMPOTENCY_KEY_REUSED, not 500 (SPEC-110 §30 step 1 and the second row of the table, Acceptance 57); nothing changes, the port is not called, the records are the first one's row", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const { order: a } = await seedUnpaid(me, eventId, "ENTRY");
    const gone = (
      await seedUnpaid(me, eventId, "ENTRY", { state: "AWAITING_PAYMENT", attempts: ["SUCCEEDED"] })
    ).order;
    await removeBindings(admin, gone.id);
    const r = appFor(me);
    expect((await r.cancel(a.ref)).status).toBe(200);
    const records = await recordsOf(admin, me.id);
    const before = await observe([gone]);
    const res = await r.cancel(gone.ref);
    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe("IDEMPOTENCY_KEY_REUSED");
    expect(await observe([gone])).toEqual(before);
    expect(await recordsOf(admin, me.id)).toEqual(records);
    expect(r.closer.calls).toEqual([]);
  });

  async function awaiting(variant: Variant = "COMPOSITE") {
    const { eventId, people } = await world();
    const me = first(people);
    const { order } = await seedUnpaid(me, eventId, variant, {
      state: "AWAITING_PAYMENT",
      attempts: ["SUCCEEDED"],
    });
    const binding = await activeBindingOf(admin, order.id);
    if (binding === undefined) throw new Error("fixture: no active Binding");
    const closer = createCheckoutClosureDouble();
    const probe = observePortCalls(admin, me.id, KEY_HEX);
    closer.onCall(probe.hook);
    return { me, order, binding, closer, probe, r: appFor(me, { closer }) };
  }
  const expectOutsideTransaction = (probe: ReturnType<typeof observePortCalls>, calls: number) => {
    expect(probe.observations).toHaveLength(calls);
    for (const seen of probe.observations) {
      expect(seen.runtimeTransactions, "no API transaction is open during the port call").toBe(0);
      expect(seen.recordVisible, "the step 2 record is committed before the port call").toBe(true);
    }
  };

  it("TC-PAY-FLR-002-202 (c)(e) AWAITING_PAYMENT and the Provider answers PAID: 409 STATE_CONFLICT (details null); the Order stays AWAITING_PAYMENT (not REVIEW_REQUIRED) with Allocations, counters, Items, Attempts and Binding unchanged; the step 2 record (ORDER, [order_ref]) stays; the port got the Binding's Session ID and the Attempt's reference once", async () => {
    const { me, order, binding, closer, probe, r } = await awaiting();
    const before = await observe([order]);
    closer.fallback({ kind: "PAID" });
    const res = await r.cancel(order.ref);
    expect(res.status).toBe(409);
    const error = await errorOf(res);
    expect(error.code).toBe("STATE_CONFLICT");
    expect(error.details).toBeNull();
    const after = await observe([order]);
    expectBusinessUnchanged(after, before);
    expect(after.orders[0]?.state).toBe("AWAITING_PAYMENT");
    expect(after.records).toHaveLength(1);
    expect(after.records[0]).toMatchObject({
      key_digest: KEY_HEX,
      result_ref_type: "ORDER",
      result_refs: [order.ref],
    });
    expect(closer.calls).toEqual([
      {
        orderRef: order.ref,
        checkoutAttemptRef: binding.attemptRef,
        checkoutSessionId: binding.sessionId,
      },
    ]);
    expectOutsideTransaction(probe, 1);
    expect(await recordsOf(admin, me.id)).toHaveLength(1);
  });

  it("TC-PAY-FLR-002-202 (c) the Provider's result is unknown: 424 STRIPE_TEMPORARY_FAILURE (retryable), the Order is not released and not REVIEW_REQUIRED; the same key with a Provider that now confirms the Session closed is replayed from the record: 200, one more port call, still one record row (not rewritten)", async () => {
    const { order, closer, probe, r } = await awaiting();
    const before = await observe([order]);
    closer.fallback({ kind: "UNRESOLVED" });
    const unknown = await r.cancel(order.ref);
    expect(unknown.status).toBe(424);
    const error = await errorOf(unknown);
    expect(error.code).toBe("STRIPE_TEMPORARY_FAILURE");
    expect(error.retryable).toBe(true);
    const mid = await observe([order]);
    expectBusinessUnchanged(mid, before);
    expect(mid.orders[0]?.state).toBe("AWAITING_PAYMENT");
    expect(mid.recordRows).toHaveLength(1);

    closer.fallback({ kind: "UNPAID_AND_CLOSED" });
    const retry = await r.cancel(order.ref);
    expect(retry.status).toBe(200);
    expect(await dataOf(retry)).toEqual(await CANCELED_ITEM(order));
    expect(closer.calls).toHaveLength(2);
    expectOutsideTransaction(probe, 2);
    const after = await observe([order]);
    expectCancelled(after, before, order);
    expect(after.recordRows).toEqual(mid.recordRows);
  });

  it("TC-PAY-FLR-002-202 (d)(e) AWAITING_PAYMENT and the Provider confirms the Session closed without a payment: 200 with the cancelled item; released as in (a); the record is the one of step 2 only (the release writes none: same row and xmin as the port saw); no API transaction is open during the port call", async () => {
    const { order, binding, closer, probe, r } = await awaiting();
    const before = await observe([order]);
    let seenByPort: ReleaseWorld["recordRows"] = [];
    closer.onCall(async (request) => {
      await probe.hook(request);
      seenByPort = (await observe([order])).recordRows;
    });
    const res = await r.cancel(order.ref);
    expect(res.status).toBe(200);
    expect(await dataOf(res)).toEqual(await CANCELED_ITEM(order));
    const after = await observe([order]);
    expectCancelled(after, before, order);
    expect(after.records).toHaveLength(1);
    expect(seenByPort).toHaveLength(1);
    expect(after.recordRows).toEqual(seenByPort);
    expect(closer.calls).toEqual([
      {
        orderRef: order.ref,
        checkoutAttemptRef: binding.attemptRef,
        checkoutSessionId: binding.sessionId,
      },
    ]);
    expectOutsideTransaction(probe, 1);
    // The Binding is not deactivated by a cancel (plan O-23): the spec requires nothing of it.
    expect(after.bindings).toEqual(before.bindings);
    expect(await counterMismatches(admin, scopeOf([order]))).toEqual([]);
  });

  it("TC-PAY-FLR-002-202 (f) a Checkout Attempt that appears after the Provider was asked (the Order lock re-read, step 4): 409 STATE_CONFLICT (details null); nothing is released, the record of step 2 stays", async () => {
    const { order, closer, r } = await awaiting();
    const before = await observe([order]);
    closer.onCall(async () => {
      await addAttempt(admin, order.id, "PENDING");
    });
    const res = await r.cancel(order.ref);
    expect(res.status).toBe(409);
    const error = await errorOf(res);
    expect(error.code).toBe("STATE_CONFLICT");
    expect(error.details).toBeNull();
    const after = await observe([order]);
    expect(after.orders).toEqual(before.orders);
    expect(after.entryAllocations).toEqual(before.entryAllocations);
    expect(after.goodsAllocations).toEqual(before.goodsAllocations);
    expect(after.goodsOrderItems).toEqual(before.goodsOrderItems);
    expect(after.offerings).toEqual(before.offerings);
    expect(after.inventories).toEqual(before.inventories);
    expect(after.bindings).toEqual(before.bindings);
    expect(after.attempts).toHaveLength(before.attempts.length + 1);
    expect(after.records).toHaveLength(1);
    expect(closer.calls).toHaveLength(1);
  });

  it("TC-PAY-FLR-002-202 a port that throws (a contract violation) is 500 INTERNAL_ERROR: the Order is not released, the step 2 record stays", async () => {
    const { order, closer, r } = await awaiting("ENTRY");
    const before = await observe([order]);
    closer.fallback({ kind: "throw" });
    const res = await r.cancel(order.ref);
    expect(res.status).toBe(500);
    expect((await errorOf(res)).code).toBe("INTERNAL_ERROR");
    const after = await observe([order]);
    expectBusinessUnchanged(after, before);
    expect(after.records).toHaveLength(1);
  });
});

describe("TC-REL-REC-018-003 a counter below the HELD quantity opens a Consistency Review Case and cancels nothing (SPEC-150 REL-REC-018 / 019, SPEC-110 §30 step 5, §49, §61 Acceptance 58, SPEC-160 §22.1)", () => {
  /** The 409 envelope carries nothing of the Case (SPEC-110 §49). */
  async function expectFixed409(res: Response, caseRefs: string[]) {
    expect(res.status).toBe(409);
    const raw = await res.text();
    const body = JSON.parse(raw) as { data?: unknown; error: Record<string, unknown> };
    expect(body.data).toBeUndefined();
    expect(body.error.code).toBe("CONSISTENCY_REVIEW_REQUIRED");
    expect(body.error.details).toBeNull();
    expect(body.error.retryable).toBe(false);
    for (const value of [...caseRefs, ENT_REASON, GDS_REASON, "r150:", "epoch", "lifecycle"])
      expect(raw, value).not.toContain(value);
  }
  const caseRefsOf = (after: ReleaseWorld) => after.cases.map((row) => String(row.ref));

  it("TC-REL-REC-018-003 (a) PREPARED Entry + Goods Order with both counters short: 409 CONSISTENCY_REVIEW_REQUIRED; Order, Allocations, counters and Items unchanged; two Cases (Entry, Goods) with the REL-REC-019 dedupe keys; no replay record (PREPARED writes none); two lifecycle lines OPEN (Entry before Goods) after db.transaction.completed and before http.request.completed with the Profile's public_ref as actor; the same key again is 409 with no new Case and one DEDUPE line", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const { order, offering, goods } = await seedUnpaid(me, eventId, "COMPOSITE");
    await setOfferingHeld(admin, offering.id, 1);
    await setInventoryHeld(admin, goods.id, 0);
    const before = await observe([order]);
    const r = appFor(me);
    r.observe(pool);
    const res = await r.cancel(order.ref);
    const after = await observe([order]);
    await expectFixed409(res, caseRefsOf(after));
    expect({ ...after, cases: [], records: [], recordRows: [] }).toEqual({
      ...before,
      cases: [],
      records: [],
      recordRows: [],
    });
    expect(after.cases.map((row) => [row.reason_code, row.dedupe_key])).toEqual([
      [ENT_REASON, caseKey(ENT_REASON, order.ref, 1)],
      [GDS_REASON, caseKey(GDS_REASON, order.ref, 1)],
    ]);
    expect(after.records).toEqual([]);
    expect(r.closer.calls).toEqual([]);

    const lines = lifecycleOf(r.records);
    expect(
      lines.map((line) => [line.review_lifecycle_action, line.error_code, line.target_ref]),
    ).toEqual([
      ["OPEN", ENT_REASON, after.cases[0]?.ref],
      ["OPEN", GDS_REASON, after.cases[1]?.ref],
    ]);
    for (const line of lines) {
      expect(line).toMatchObject({
        actor_type: "AUTHENTICATED_USER",
        actor_ref: me.ref,
        business_cause_ref: null,
        operation_id: "API-ORD-002",
        consistency_review_ref: line.target_ref,
      });
      expect(JSON.stringify(line)).not.toContain("r150:");
    }
    const lastTransaction = r.order.lastIndexOf("log:db.transaction.completed");
    const firstLine = r.order.indexOf(`log:${EVENT}`);
    const lastLine = r.order.lastIndexOf(`log:${EVENT}`);
    const completed = r.order.indexOf("log:http.request.completed");
    expect(lastTransaction).toBeGreaterThanOrEqual(0);
    expect(firstLine).toBeGreaterThan(lastTransaction);
    expect(completed).toBeGreaterThan(lastLine);

    // The same key again: the same 409, the same two Cases, and a DEDUPE line for each.
    const again = appFor(me);
    const second = await again.cancel(order.ref);
    await expectFixed409(second, caseRefsOf(after));
    const afterSecond = await observe([order]);
    expect(afterSecond.cases).toEqual(after.cases);
    expect(lifecycleOf(again.records).map((line) => line.review_lifecycle_action)).toEqual([
      "DEDUPE",
      "DEDUPE",
    ]);
  });

  it("TC-REL-REC-018-003 (b) AWAITING_PAYMENT, the Provider confirms the Session closed, the Entry counter is short: 409 CONSISTENCY_REVIEW_REQUIRED; the step 2 record stays (one row); one Case; the same key again replays the record, asks the Provider again (two port calls), converges on the same Case and writes one DEDUPE line", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const { order, offering } = await seedUnpaid(me, eventId, "ENTRY", {
      state: "AWAITING_PAYMENT",
      attempts: ["SUCCEEDED"],
    });
    await setOfferingHeld(admin, offering.id, 0);
    const before = await observe([order]);
    const closer = createCheckoutClosureDouble();
    const r = appFor(me, { closer });
    const res = await r.cancel(order.ref);
    const after = await observe([order]);
    await expectFixed409(res, caseRefsOf(after));
    expect({ ...after, cases: [], records: [], recordRows: [] }).toEqual({
      ...before,
      cases: [],
      records: [],
      recordRows: [],
    });
    expect(after.cases).toHaveLength(1);
    expect(after.recordRows).toHaveLength(1);
    expect(closer.calls).toHaveLength(1);
    expect(lifecycleOf(r.records).map((line) => line.review_lifecycle_action)).toEqual(["OPEN"]);

    const again = appFor(me, { closer });
    await expectFixed409(await again.cancel(order.ref), caseRefsOf(after));
    const afterSecond = await observe([order]);
    expect(afterSecond.cases).toEqual(after.cases);
    expect(afterSecond.recordRows).toEqual(after.recordRows);
    expect(closer.calls).toHaveLength(2);
    expect(lifecycleOf(again.records).map((line) => line.review_lifecycle_action)).toEqual([
      "DEDUPE",
    ]);
  });

  it("TC-REL-REC-018-003 (c) after an administrator resolved the Case, the same shortage opens a new Case (epoch 2) and the line is RECURRENCE", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const { order, offering } = await seedUnpaid(me, eventId, "ENTRY");
    await setOfferingHeld(admin, offering.id, 0);
    await appFor(me).cancel(order.ref);
    expect(await resolveCasesOf(admin, order.id)).toBe(1);
    const r = appFor(me);
    const res = await r.cancel(order.ref);
    expect(res.status).toBe(409);
    const after = await observe([order]);
    expect(after.cases.map((row) => row.dedupe_key)).toEqual([
      caseKey(ENT_REASON, order.ref, 1),
      caseKey(ENT_REASON, order.ref, 2),
    ]);
    expect(lifecycleOf(r.records).map((line) => line.review_lifecycle_action)).toEqual([
      "RECURRENCE",
    ]);
    expect(after.orders[0]?.state).toBe("PREPARED");
  });
});

describe("TC-API-003-203 owner-safe lookup, authorization and the order of the checks (SPEC-110 §30 Auth, §24, §24.1, API-RLC-006, SEC-ABU-029, AR-OWN-001..007, DB-SEC-001, PAY-AZ-004 / 005, API-IDM-011 4)", () => {
  it("TC-API-003-203 another Profile's Order and an Order that does not exist are the same 404 RESOURCE_NOT_FOUND (equal but for request_id); nothing changes, no record, the port is not called, and no Stage 3 counter is consumed", async () => {
    const { eventId, people } = await world(2);
    const [me, other] = [first(people, 0), first(people, 1)];
    const { order: mine } = await seedUnpaid(me, eventId, "ENTRY", {
      state: "AWAITING_PAYMENT",
      attempts: ["SUCCEEDED"],
    });
    const { order: theirs } = await seedUnpaid(other, eventId, "ENTRY", {
      state: "AWAITING_PAYMENT",
      attempts: ["SUCCEEDED"],
    });
    const before = await observeWorld(admin, scopeOf([mine, theirs]));
    const r = appFor(me);
    const foreign = await r.cancel(theirs.ref);
    const missing = await r.cancel("00000000-0000-4000-8000-0000000007ff");
    expect([foreign.status, missing.status]).toEqual([404, 404]);
    const strip = async (res: Response) => {
      const { error } = (await res.json()) as { error: Record<string, unknown> };
      const { request_id: _id, ...rest } = error;
      return rest;
    };
    expect(await strip(foreign)).toEqual(await strip(missing));
    expect(r.resourceCalls()).toEqual([]);
    expect(r.resourceKeys()).toEqual([]);
    expect(r.closer.calls).toEqual([]);
    expect(await observeWorld(admin, scopeOf([mine, theirs]))).toEqual(before);
  });

  it("TC-API-003-203 the selector is the verified Principal's Profile only: a Profile named in the query, the body or a header changes nothing (DEV-API-005)", async () => {
    const { eventId, people } = await world(2);
    const [me, other] = [first(people, 0), first(people, 1)];
    const { order: theirs } = await seedUnpaid(other, eventId, "ENTRY");
    const before = await observeWorld(admin, scopeOf([theirs]));
    const r = appFor(me);
    const res = await r.cancel(
      theirs.ref,
      { "X-Profile-Ref": other.ref },
      {},
      `?profile_ref=${other.ref}&customer_profile_id=${other.id}`,
    );
    expect(res.status).toBe(404);
    expect(await observeWorld(admin, scopeOf([theirs]))).toEqual(before);
  });

  it("TC-API-003-203 a Principal with an unverified Email is 403 EMAIL_VERIFICATION_REQUIRED and one with no Business Profile is 403, even without an Idempotency-Key (the 400 comes after); nothing is written, the port is not called", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const { order } = await seedUnpaid(me, eventId, "ENTRY");
    const before = await observeWorld(admin, scopeOf([order]));
    const unverified = appFor(me, {
      principal: () => ({
        directory: { authSubject: me.subject, emailVerified: false },
        profile: { id: me.id, publicRef: me.ref, authSubject: me.subject },
        roles: [],
      }),
    });
    const res = await unverified.cancel(order.ref, { "Idempotency-Key": undefined });
    expect(res.status).toBe(403);
    expect((await errorOf(res)).code).toBe("EMAIL_VERIFICATION_REQUIRED");
    const noProfile = appFor(me, {
      principal: () => ({
        directory: { authSubject: me.subject, emailVerified: true },
        profile: null,
        roles: [],
      }),
    });
    const none = await noProfile.cancel(order.ref, { "Idempotency-Key": undefined });
    expect(none.status).toBe(403);
    // The other Capability case, a Principal that lacks `orders.self.read`, cannot be built: the Capability is AUTHENTICATED
    // (packages/auth: a resolved, verified Principal with a Profile always has it), so these two are the 403s that remain.
    expect(await observeWorld(admin, scopeOf([order]))).toEqual(before);
    expect(unverified.closer.calls).toEqual([]);
    expect(noProfile.closer.calls).toEqual([]);
  });
});

describe("TC-API-IDM-006-005 a replay and a CANCELED Order (API-IDM-004, API-IDM-006, API-IDM-007, §30 Idempotency, INV-010-10)", () => {
  it("TC-API-IDM-006-005 (a) the same key and request again after a cancel: 200 with the item built from the current state (the same values as the first answer); the record is one row and is not rewritten (xmin); nothing is released twice (counters unchanged)", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const { order } = await seedUnpaid(me, eventId, "COMPOSITE");
    const r = appFor(me);
    const firstRes = await r.cancel(order.ref);
    expect(firstRes.status).toBe(200);
    const firstData = await dataOf(firstRes);
    const mid = await observe([order]);
    const second = await r.cancel(order.ref);
    expect(second.status).toBe(200);
    expect(await dataOf(second)).toEqual(firstData);
    const after = await observe([order]);
    expect(after).toEqual(mid);
    expect(after.recordRows).toHaveLength(1);
    expect(await counterMismatches(admin, scopeOf([order]))).toEqual([]);
    expect(r.closer.calls).toEqual([]);
  });

  it("TC-API-IDM-006-005 (b) an Order that is already CANCELED, with a key that was not used: 200 with the item; the NOOP minimal transaction writes one record (ORDER, [order_ref]); the Order, Allocations and counters are unchanged; the port is not called", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const { order } = await seedUnpaid(me, eventId, "COMPOSITE", { state: "CANCELED" });
    const before = await observe([order]);
    const r = appFor(me);
    const res = await r.cancel(order.ref);
    expect(res.status).toBe(200);
    expect(await dataOf(res)).toEqual(await CANCELED_ITEM(order));
    const after = await observe([order]);
    expectBusinessUnchanged(after, before);
    expect(after.records).toHaveLength(1);
    expect(after.records[0]).toMatchObject({
      operation_id: "API-ORD-002",
      key_digest: KEY_HEX,
      request_digest: requestHexOf(order.ref),
      result_ref_type: "ORDER",
      result_refs: [order.ref],
    });
    expect(r.closer.calls).toEqual([]);
    // The same key again is a replay of that record: one row, not rewritten.
    const again = await r.cancel(order.ref);
    expect(again.status).toBe(200);
    expect((await observe([order])).recordRows).toEqual(after.recordRows);
    // Another key for the same Order is a new request: its own record.
    expect((await r.cancel(order.ref, { "Idempotency-Key": OTHER_KEY })).status).toBe(200);
    expect(await recordsOf(admin, me.id)).toHaveLength(2);
  });
});

describe("TC-API-IDM-006-006 a key that another request used is 409 IDEMPOTENCY_KEY_REUSED whatever the State, before the State is judged and before the Provider is asked (SPEC-110 §30 step 1 and the second row of the table, §61 Acceptance 57, API-IDM-006 3)", () => {
  it("TC-API-IDM-006-006 the key of the cancel of Order A used for (a) a PREPARED Order with a PENDING Attempt (otherwise 424), (b) an EXPIRED Order (otherwise 409 STATE_CONFLICT), (c) an AWAITING_PAYMENT Order (otherwise the port is called) and (d) a CANCELED Order: each is 409 IDEMPOTENCY_KEY_REUSED; nothing of B to D changes, the port is not called, and the records are A's one row", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const { order: a } = await seedUnpaid(me, eventId, "ENTRY");
    const { order: b } = await seedUnpaid(me, eventId, "ENTRY", { attempts: ["PENDING"] });
    const { order: c } = await seedUnpaid(me, eventId, "ENTRY", { state: "EXPIRED" });
    const { order: d } = await seedUnpaid(me, eventId, "ENTRY", {
      state: "AWAITING_PAYMENT",
      attempts: ["SUCCEEDED"],
    });
    const { order: e } = await seedUnpaid(me, eventId, "ENTRY", { state: "CANCELED" });
    // Five requests of one Auth Subject are above the purchase_checkout Burst of 3 (SEC-ABU-013; the registry ceiling, which the
    // configuration cannot raise), and the Burst is not under test here. Each request therefore goes through its own app, whose
    // in-memory rate limit starts empty; the database, the repositories and the Provider port double are the same for all five,
    // so the record of A's key is the one every later request reads.
    const closer = createCheckoutClosureDouble();
    const appOnce = () => appFor(me, { closer });
    expect((await appOnce().cancel(a.ref)).status).toBe(200);
    const others = [b, c, d, e];
    const before = await observe(others);
    const recordsBefore = await observe([a]);
    for (const order of others) {
      const res = await appOnce().cancel(order.ref);
      expect(res.status, order.ref).toBe(409);
      const error = await errorOf(res);
      expect(error.code, order.ref).toBe("IDEMPOTENCY_KEY_REUSED");
      expect(error.details).toBeNull();
    }
    expect(await observe(others)).toEqual(before);
    expect((await observe([a])).recordRows).toEqual(recordsBefore.recordRows);
    expect(await recordsOf(admin, me.id)).toHaveLength(1);
    expect(closer.calls).toEqual([]);
  });
});

describe("TC-REL-DB-009-008 DB failure and an unknown COMMIT result (REL-DB-009, REL-DB-006, SPEC-110 §50, §51, API-IDM-004, SPEC-160 OBS-REC-007, OBS-DB-004)", () => {
  async function throughProxy() {
    const target = new URL(url as string);
    target.username = "app_api_runtime";
    target.password = "";
    const proxy = await startCommitAcknowledgementDropProxy(target, { mode: "drop_ack" });
    const lossy = new Pool({ connectionString: proxy.url, ssl: false, max: 1 });
    lossy.on("error", () => undefined);
    return { proxy, lossy };
  }

  it("TC-REL-DB-009-008 (a) the lookup and the record read are unavailable: 503 DATABASE_TEMPORARY_FAILURE; the port is not called, no record, nothing changes", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const { order } = await seedUnpaid(me, eventId, "ENTRY", {
      state: "AWAITING_PAYMENT",
      attempts: ["SUCCEEDED"],
    });
    const before = await observe([order]);
    const real = cancellationRepository(pool);
    const lookupDown = appFor(me, {
      store: { ...real, readCancellationContext: async () => ({ kind: "unavailable" as const }) },
    });
    const recordReadDown = appFor(me, {
      store: { ...real, readTransportRecord: async () => ({ status: "unavailable" as const }) },
    });
    for (const r of [lookupDown, recordReadDown]) {
      const res = await r.cancel(order.ref);
      expect(res.status).toBe(503);
      expect((await errorOf(res)).code).toBe("DATABASE_TEMPORARY_FAILURE");
      expect(r.closer.calls).toEqual([]);
    }
    expect(await observe([order])).toEqual(before);
  });

  it("TC-REL-DB-009-008 (b) the COMMIT answer of the step 2 record is lost (the commit is durable): 503 DATABASE_TEMPORARY_FAILURE and the port is not called; the same key then replays the record, asks the Provider and answers 200", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const { order } = await seedUnpaid(me, eventId, "ENTRY", {
      state: "AWAITING_PAYMENT",
      attempts: ["SUCCEEDED"],
    });
    const before = await observe([order]);
    const { proxy, lossy } = await throughProxy();
    const closer = createCheckoutClosureDouble();
    try {
      const lost = await appFor(me, { closer, pool: lossy }).cancel(order.ref);
      expect(lost.status).toBe(503);
      expect((await errorOf(lost)).code).toBe("DATABASE_TEMPORARY_FAILURE");
      expect(proxy.didDrop()).toBe(true);
    } finally {
      await lossy.end();
      await proxy.close();
    }
    expect(closer.calls).toEqual([]);
    const mid = await observe([order]);
    expectBusinessUnchanged(mid, before);
    expect(mid.recordRows).toHaveLength(1);
    const retry = await appFor(me, { closer }).cancel(order.ref);
    expect(retry.status).toBe(200);
    expect(await dataOf(retry)).toEqual(await CANCELED_ITEM(order));
    expect(closer.calls).toHaveLength(1);
    expect((await observe([order])).recordRows).toEqual(mid.recordRows);
  });

  it("TC-REL-DB-009-008 (c) the COMMIT answer of a release that opened a Case is lost: 503 DATABASE_TEMPORARY_FAILURE, no lifecycle line, one reliability.unknown_result.opened; the Case is committed; the same key then converges on it: 409 and one DEDUPE line", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const { order, offering } = await seedUnpaid(me, eventId, "ENTRY");
    await setOfferingHeld(admin, offering.id, 0);
    const { proxy, lossy } = await throughProxy();
    try {
      const r = appFor(me, { pool: lossy });
      r.observe(lossy);
      const lost = await r.cancel(order.ref);
      expect(lost.status).toBe(503);
      expect((await errorOf(lost)).code).toBe("DATABASE_TEMPORARY_FAILURE");
      expect(proxy.didDrop()).toBe(true);
      expect(lifecycleOf(r.records)).toEqual([]);
      expect(
        r.records.filter((record) => record.event_name === "reliability.unknown_result.opened"),
      ).toHaveLength(1);
    } finally {
      await lossy.end();
      await proxy.close();
    }
    expect((await observe([order])).cases).toHaveLength(1);
    const again = appFor(me);
    const res = await again.cancel(order.ref);
    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe("CONSISTENCY_REVIEW_REQUIRED");
    expect(lifecycleOf(again.records).map((line) => line.review_lifecycle_action)).toEqual([
      "DEDUPE",
    ]);
    expect((await observe([order])).cases).toHaveLength(1);
  });

  it("TC-REL-DB-009-008 (d) the Order read that builds the answer fails after the release committed: 503 DATABASE_TEMPORARY_FAILURE; the Order is CANCELED; the same key then answers 200", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const { order } = await seedUnpaid(me, eventId, "ENTRY");
    const real = createOwnerOrderReadRepository(pool);
    const broken = appFor(me, {
      owner: { ...real, readOwnerOrder: async () => ({ kind: "unavailable" as const }) },
    });
    const res = await broken.cancel(order.ref);
    expect(res.status).toBe(503);
    expect((await errorOf(res)).code).toBe("DATABASE_TEMPORARY_FAILURE");
    const mid = await observe([order]);
    expect(mid.orders[0]?.state).toBe("CANCELED");
    const retry = await appFor(me).cancel(order.ref);
    expect(retry.status).toBe(200);
    expect(await dataOf(retry)).toEqual(await CANCELED_ITEM(order));
    expect(await observe([order])).toEqual(mid);
  });
});

describe("TC-API-003-215 cancelling an Order whose created_at is out of range commits the release and answers 500 (API-ORD-002, API-IDM-004, DEV-API-003, SPEC-110 §21, §30)", () => {
  it("TC-API-003-215 the Order is CANCELED, its Allocations RELEASED, the counters lowered and one record kept; the same key again is 500 with the one record", async () => {
    const { eventId, people } = await world();
    const me = first(people);
    const { order } = await seedUnpaid(me, eventId, "COMPOSITE", { attempts: [] });
    await setInstant(admin, "orders.created_at", order.id, BC_INSTANT);
    const before = await observe([order]);
    const r = appFor(me);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const res = await r.cancel(order.ref);
      expect(res.status).toBe(500);
      const error = await errorOf(res);
      expect(error.code).toBe("INTERNAL_ERROR");
      expect(error.details).toBeNull();
      expect(res.headers.get("X-Request-Id")).toBeTruthy();
      expect(error).toMatchObject({ request_id: res.headers.get("X-Request-Id") });
      const after = await observe([order]);
      expectCancelled(after, before, order);
      expect(after.records).toHaveLength(1);
    }
    expect(r.closer.calls).toEqual([]);
    expect(await counterMismatches(admin, scopeOf([order]))).toEqual([]);
  });
});
