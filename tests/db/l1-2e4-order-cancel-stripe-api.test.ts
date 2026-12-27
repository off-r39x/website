// PR-L1-2e-4 C1 (TC-PAY-FLR-002-203; G3 / G4 on a real PostgreSQL 17): API-ORD-002 (POST /api/v1/self/orders/{order_ref}/cancel,
// SPEC-110 §30) of an AWAITING_PAYMENT Order with the production Stripe closure (createStripeCheckoutCloser, SPEC-150 REL-PAY-016) on
// the Stripe closure double, from an HTTP request to the database: createApp with the real order cancellation repository and the real
// owner Order read repository on the app_api_runtime role over verified TLS (migrations 0013 and 0015 only), the in-memory rate limit
// and a stub Principal source that names a real Business Profile row. The Provider side is a test double of Stripe
// (tests/harness/providers/stripe-closure-double.ts, SPEC-170 §17.1 `checkout.expire` / `checkout.expire rejected`), so it is evidence
// by a double (TST-PRV-001); the contract with the real Stripe is the G9 case TC-INF-PRV-002-003, which is not executed. SPEC-170 §32:
// (a) the first lookup decides, (b) an open Session is expired once and the answer confirms it, (c) a failed expire is followed by one
// lookup, (h) a Webhook that expired the Order first. (h) is simulated: the Webhook processing (PAY-FLR-003) is PR-L1-4c, so a
// decorator of the closure expires the Order with the SYSTEM release of PR-L1-2e-2 after the Provider confirmed the Session closed and
// before the service releases (plan D-5; the case is to be run through the real Webhook path then, plan O-1). Every Order, Attempt and
// Binding is written, and every result is read back, on the administrator connection; the double's hook looks at the database from
// that connection at every Stripe call: no backend of app_api_runtime is inside a transaction (REL-TMO-002, DB-TXN-003) and the step 2
// record is committed (SPEC-110 §30 step 2). The expectations come from SPEC-110 §30 and the Specifications named above. Needs
// TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them. Written before the adapter exists: every case
// fails until PR-L1-2e-4 C2 (createStripeCheckoutCloser is not exported). Synthetic data only.
import { readFile } from "node:fs/promises";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { keyDigest } from "../../apps/api/src/api/middleware/idempotency.ts";
import {
  createOrderReleaseRepository,
  createOwnerOrderReadRepository,
} from "../../packages/db/src/index.ts";
import {
  errorOf,
  KEY,
  type OrderCancelRig,
  orderCancelRig,
} from "../harness/api/order-cancel-rig.ts";
import { principalFor } from "../harness/api/purchase-start-rig.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import {
  activeBindingOf,
  cancellationRepository,
  recordsOf,
  seedOwners,
  type Who,
} from "../harness/db/order-cancel-fixtures.ts";
import {
  closureWithBetween,
  observeStripeCalls,
  xminsOf,
} from "../harness/db/order-cancel-stripe-fixtures.ts";
import {
  counterMismatches,
  hex,
  type OrderSpec,
  observeWorld,
  type ReleaseWorld,
  runtimePool,
  type SeededOrder,
  scopeOf,
  seedEvent,
  seedGoods,
  seedOffering,
  seedOrder,
  systemExpiry,
} from "../harness/db/order-release-fixtures.ts";
import {
  createStripeClosureDouble,
  type SessionState,
} from "../harness/providers/stripe-closure-double.ts";
import { closerOn, expireKeyOf } from "../harness/providers/stripe-closure-support.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

// A case seeds, requests and observes every table: well above the 5 s default on a loaded runner.
vi.setConfig({ testTimeout: 60000 });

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
const KEY_HEX = hex(keyDigest(KEY));
const OPEN: SessionState = { status: "open", paymentStatus: "unpaid" };
const CLOSED: SessionState = { status: "expired", paymentStatus: "unpaid" };
const PAID: SessionState = { status: "complete", paymentStatus: "paid" };
const observe = (orders: readonly SeededOrder[]) => observeWorld(admin, scopeOf(orders));
const dataOf = async (res: Response) => ((await res.json()) as { data: unknown }).data;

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

/** What a release of an unpaid Order writes (SPEC-110 §30 step 6, SPEC-070 §27): the Order, its Allocations, counters and Items. */
function expectReleased(
  after: ReleaseWorld,
  before: ReleaseWorld,
  order: SeededOrder,
  state: "CANCELED" | "EXPIRED",
) {
  const row = after.orders.find((candidate) => candidate.id === order.id);
  expect(row?.state).toBe(state);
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
  // The Payment Binding is not deactivated by a cancellation (plan O-7).
  expect(after.bindings).toEqual(before.bindings);
}
/** Nothing of the business changed (records are judged separately): every column and every row version. */
function expectBusinessUnchanged(after: ReleaseWorld, before: ReleaseWorld) {
  expect({ ...after, records: [], recordRows: [] }).toEqual({
    ...before,
    records: [],
    recordRows: [],
  });
}

type Variant = "ENTRY" | "GOODS" | "COMPOSITE";
const VARIANTS: Variant[] = ["ENTRY", "GOODS", "COMPOSITE"];

/** An AWAITING_PAYMENT Order (one SUCCEEDED Attempt with its active Binding), a Stripe double that knows its Session, and an app on the real repositories. */
async function awaiting(
  variant: Variant,
  options: {
    session?: SessionState | null;
    wrap?: (
      inner: ReturnType<typeof closerOn>["closer"],
      world: { order: SeededOrder },
    ) => ReturnType<typeof closerOn>["closer"];
    spec?: Partial<OrderSpec>;
  } = {},
) {
  const eventId = await seedEvent(admin);
  const me: Who = first(await seedOwners(admin, 1));
  const offering = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 6 });
  const goods = await seedGoods(admin, eventId, { capacity: 10, purchaseLimit: 6 });
  const order = await seedOrder(admin, {
    profile: me,
    state: "AWAITING_PAYMENT",
    attempts: ["SUCCEEDED"],
    ...(variant !== "GOODS" ? { entry: [{ offering, quantity: 2 }] } : {}),
    ...(variant !== "ENTRY" ? { goods: [{ goods, quantity: 1 }] } : {}),
    ...options.spec,
  });
  const binding = await activeBindingOf(admin, order.id);
  if (binding === undefined) throw new Error("fixture: no active Binding");
  const double = createStripeClosureDouble();
  if (options.session !== null) double.addSession(binding.sessionId, options.session ?? OPEN);
  const probe = observeStripeCalls(admin, me.id, KEY_HEX, order.ref);
  double.beforeCall(probe.hook);
  const r: OrderCancelRig = orderCancelRig({
    store: cancellationRepository(pool),
    owner: createOwnerOrderReadRepository(pool),
    closerWith: (logger) => {
      const { closer } = closerOn(double, logger);
      return options.wrap ? options.wrap(closer, { order }) : closer;
    },
    subject: me.subject,
    profileRef: me.ref,
    principal: () => principalFor(me.subject, me.ref, me.id),
  });
  return { me, order, binding, double, probe, r };
}
const sequence = (double: ReturnType<typeof createStripeClosureDouble>) =>
  double.calls.map((call) => (call.expire ? "POST expire" : call.method));
/** No API transaction is open at any Stripe call, and the step 2 record is committed before the first one (REL-TMO-002, DB-TXN-003). */
const expectOutsideTransaction = (probe: ReturnType<typeof observeStripeCalls>, calls: number) => {
  expect(probe.observations).toHaveLength(calls);
  for (const seen of probe.observations) {
    expect(seen.runtimeTransactions, "no API transaction is open during a Stripe call").toBe(0);
    expect(seen.recordVisible, "the step 2 record is committed before Stripe is asked").toBe(true);
  }
};

describe("TC-PAY-FLR-002-203 cancelling an AWAITING_PAYMENT Order with the Stripe closure (SPEC-110 §30, SPEC-150 REL-PAY-016 / REL-PAY-008 / REL-TMO-002, SPEC-070 §27 PAY-FLR-002 / PAY-FLR-003, SPEC-170 §32, INV-010-07)", () => {
  for (const variant of VARIANTS) {
    it(`TC-PAY-FLR-002-203 (a)(b) ${variant} Order, open Session: Stripe is asked GET then POST expire once (key checkout-expire:<Attempt ref>); 200 with the cancelled item; Order CANCELED, HELD Allocations RELEASED, each counter lowered once, PENDING_PAYMENT Items CANCELED, Binding unchanged; one replay record written by step 2 (ORDER, [order_ref]); no API transaction is open at either call`, async () => {
      const { me, order, binding, double, probe, r } = await awaiting(variant);
      const before = await observe([order]);
      const res = await r.cancel(order.ref);
      expect(res.status).toBe(200);
      expect(await dataOf(res)).toEqual(await CANCELED_ITEM(order));
      const after = await observe([order]);
      expectReleased(after, before, order, "CANCELED");
      expect(after.records).toHaveLength(1);
      expect(after.records[0]).toMatchObject({
        operation_id: "API-ORD-002",
        key_digest: KEY_HEX,
        result_ref_type: "ORDER",
        result_refs: [order.ref],
      });
      expect(sequence(double)).toEqual(["GET", "POST expire"]);
      expect(double.expires[0]).toMatchObject({
        sessionId: binding.sessionId,
        idempotencyKey: expireKeyOf(binding.attemptRef),
      });
      expect(double.sessionOf(binding.sessionId)).toMatchObject(CLOSED);
      expectOutsideTransaction(probe, 2);
      expect(await recordsOf(admin, me.id)).toHaveLength(1);
      expect(await counterMismatches(admin, scopeOf([order]))).toEqual([]);
    });

    it(`TC-PAY-FLR-002-203 (a) ${variant} Order, the Session is already expired and unpaid at Stripe: 200 and the Order is cancelled; Stripe was asked once (GET), nothing was expired`, async () => {
      const { order, double, probe, r } = await awaiting(variant, { session: CLOSED });
      const before = await observe([order]);
      const res = await r.cancel(order.ref);
      expect(res.status).toBe(200);
      expectReleased(await observe([order]), before, order, "CANCELED");
      expect(sequence(double)).toEqual(["GET"]);
      expectOutsideTransaction(probe, 1);
    });

    it(`TC-PAY-FLR-002-203 (a) ${variant} Order, the Session is complete and paid: 409 STATE_CONFLICT (details null); the Order stays AWAITING_PAYMENT (not REVIEW_REQUIRED); Allocations, counters, Items, Attempts and Binding are unchanged in every column and row version; the step 2 record stays; Stripe was asked once`, async () => {
      const { me, order, double, probe, r } = await awaiting(variant, { session: PAID });
      const before = await observe([order]);
      const versions = await xminsOf(admin, scopeOf([order]));
      const res = await r.cancel(order.ref);
      expect(res.status).toBe(409);
      const error = await errorOf(res);
      expect(error.code).toBe("STATE_CONFLICT");
      expect(error.details).toBeNull();
      const after = await observe([order]);
      expectBusinessUnchanged(after, before);
      expect(after.orders[0]?.state).toBe("AWAITING_PAYMENT");
      expect(await xminsOf(admin, scopeOf([order]))).toEqual(versions);
      expect(after.records).toHaveLength(1);
      expect(sequence(double)).toEqual(["GET"]);
      expectOutsideTransaction(probe, 1);
      expect(await recordsOf(admin, me.id)).toHaveLength(1);
    });

    it(`TC-PAY-FLR-002-203 (c) ${variant} Order, the expire answers 500 and the last lookup finds the Session still open: 424 STRIPE_TEMPORARY_FAILURE (retryable, details null); nothing changes (every column and row version), the Order is not REVIEW_REQUIRED; the step 2 record stays; GET, POST expire, GET and no API transaction at any of them; then the same key with a Session that is now closed is 200 (the closure starts again from the first lookup) and the record row is not rewritten`, async () => {
      const { me, order, binding, double, probe, r } = await awaiting(variant);
      double.queue("POST", {
        kind: "stripe_error",
        status: 500,
        type: "api_error",
        message: "Synthetic",
      });
      const before = await observe([order]);
      const versions = await xminsOf(admin, scopeOf([order]));
      const unknown = await r.cancel(order.ref);
      expect(unknown.status).toBe(424);
      const error = await errorOf(unknown);
      expect(error.code).toBe("STRIPE_TEMPORARY_FAILURE");
      expect(error.retryable).toBe(true);
      expect(error.details).toBeNull();
      const mid = await observe([order]);
      expectBusinessUnchanged(mid, before);
      expect(mid.orders[0]?.state).toBe("AWAITING_PAYMENT");
      expect(await xminsOf(admin, scopeOf([order]))).toEqual(versions);
      expect(mid.recordRows).toHaveLength(1);
      expect(sequence(double)).toEqual(["GET", "POST expire", "GET"]);
      expectOutsideTransaction(probe, 3);

      // The Session is closed at Stripe now (the owner's earlier request took effect, or Stripe's own expiry came): the same key again.
      double.setSession(binding.sessionId, CLOSED);
      const retry = await r.cancel(order.ref);
      expect(retry.status).toBe(200);
      expect(await dataOf(retry)).toEqual(await CANCELED_ITEM(order));
      const after = await observe([order]);
      expectReleased(after, before, order, "CANCELED");
      expect(after.recordRows).toEqual(mid.recordRows);
      expect(double.expires).toHaveLength(1);
      expectOutsideTransaction(probe, 4);
      expect(await recordsOf(admin, me.id)).toHaveLength(1);
    });
  }

  it("TC-PAY-FLR-002-203 (c) the first lookup fails (a 500), and an open Session whose URL is not a Checkout URL (Q-3): 424 STRIPE_TEMPORARY_FAILURE with nothing changed, the record kept and no expire sent", async () => {
    for (const arrange of [
      (double: ReturnType<typeof createStripeClosureDouble>) =>
        double.queue("GET", {
          kind: "stripe_error",
          status: 500,
          type: "api_error",
          message: "Synthetic",
        }),
      (double: ReturnType<typeof createStripeClosureDouble>) =>
        double.queue("GET", {
          kind: "state",
          state: { status: "open", paymentStatus: "unpaid", url: "http://checkout.example.test/x" },
        }),
    ]) {
      const { order, double, probe, r } = await awaiting("COMPOSITE");
      arrange(double);
      const before = await observe([order]);
      const versions = await xminsOf(admin, scopeOf([order]));
      const res = await r.cancel(order.ref);
      expect(res.status).toBe(424);
      expect((await errorOf(res)).code).toBe("STRIPE_TEMPORARY_FAILURE");
      const after = await observe([order]);
      expectBusinessUnchanged(after, before);
      expect(await xminsOf(admin, scopeOf([order]))).toEqual(versions);
      expect(after.records).toHaveLength(1);
      expect(sequence(double)).toEqual(["GET"]);
      expectOutsideTransaction(probe, 1);
    }
  });

  it("TC-PAY-FLR-002-203 (c) the expire is refused (the Session is not open) but the Session was closed meanwhile: the last lookup shows it expired and unpaid, so 200 and the Order is cancelled; GET, POST expire, GET, each outside a transaction", async () => {
    const { order, double, probe, r } = await awaiting("COMPOSITE");
    double.queue("POST", {
      kind: "stripe_error",
      status: 400,
      type: "invalid_request_error",
      message: "Synthetic",
    });
    double.afterCall((info) => {
      if (info.expire) double.setSession(info.sessionId, CLOSED);
    });
    const before = await observe([order]);
    const res = await r.cancel(order.ref);
    expect(res.status).toBe(200);
    expectReleased(await observe([order]), before, order, "CANCELED");
    expect(sequence(double)).toEqual(["GET", "POST expire", "GET"]);
    expectOutsideTransaction(probe, 3);
  });

  it("TC-PAY-FLR-002-203 (h) the Order became EXPIRED (a Webhook's expiry, simulated by the SYSTEM release of PR-L1-2e-2) after the Provider confirmed the Session closed and before the release: 409 STATE_CONFLICT (details null); the Order stays EXPIRED; Allocations were released once and each counter lowered once, by that expiry (the cancellation changes nothing); the step 2 record stays; the same key again is 409 from the first step and Stripe is not called", async () => {
    const { me, order, binding, double, r } = await awaiting("COMPOSITE", {
      wrap: (inner, { order: seeded }) =>
        closureWithBetween(inner, async (result, request) => {
          if (result.kind !== "UNPAID_AND_CLOSED") return;
          const released = await createOrderReleaseRepository(pool).releaseOrderResources(
            systemExpiry(seeded, {
              from: ["AWAITING_PAYMENT"],
              paymentCheck: {
                kind: "PROVIDER_VERIFIED_UNPAID",
                checkoutAttemptRef: request.checkoutAttemptRef,
              },
            }) as unknown as Parameters<
              ReturnType<typeof createOrderReleaseRepository>["releaseOrderResources"]
            >[0],
          );
          expect(released.status).toBe("released");
        }),
    });
    const before = await observe([order]);
    const res = await r.cancel(order.ref);
    expect(res.status).toBe(409);
    const error = await errorOf(res);
    expect(error.code).toBe("STATE_CONFLICT");
    expect(error.details).toBeNull();
    const after = await observe([order]);
    expectReleased(after, before, order, "EXPIRED");
    // Released once: every Allocation was HELD before and RELEASED after, every counter was lowered by exactly the held quantity.
    for (const allocation of before.entryAllocations) expect(allocation.state).toBe("HELD");
    expect(after.offerings.map((row) => row.held)).toEqual(before.offerings.map(() => 0));
    expect(after.records).toHaveLength(1);
    expect(after.records[0]).toMatchObject({
      key_digest: KEY_HEX,
      result_ref_type: "ORDER",
      result_refs: [order.ref],
    });
    expect(await counterMismatches(admin, scopeOf([order]))).toEqual([]);
    expect(sequence(double)).toEqual(["GET", "POST expire"]);

    // The same key again: the Order is EXPIRED, a terminal State: 409 before Stripe is asked, nothing changes.
    const calls = double.calls.length;
    const versions = await xminsOf(admin, scopeOf([order]));
    const again = await r.cancel(order.ref);
    expect(again.status).toBe(409);
    expect((await errorOf(again)).code).toBe("STATE_CONFLICT");
    expect(double.calls).toHaveLength(calls);
    expect(await xminsOf(admin, scopeOf([order]))).toEqual(versions);
    expect(await recordsOf(admin, me.id)).toHaveLength(1);
    expect(double.sessionOf(binding.sessionId)).toMatchObject(CLOSED);
  });
});
