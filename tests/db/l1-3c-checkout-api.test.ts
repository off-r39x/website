// PR-L1-3c C1-c (G3 / G4 on a real PostgreSQL 17): API-CHK-001 (POST /api/v1/self/orders/{order_ref}/checkout, SPEC-110 §29, §18.1) and the
// Checkout activator of the Entry and Cart purchase start (SPEC-110 §28) from an HTTP request to the database and the Provider
// double. createApp with the production service over the real repositories (PR-L1-2c purchase, PR-L1-3b Checkout Attempt, the NOOP
// record of API-CHK-001, the owner Order read) on the app_api_runtime role over verified TLS, the production Stripe creator and lookup
// over the Stripe simulator double, one fake monotonic clock read by the repository, the creator and the service
// (tests/harness/db/checkout-api.ts), the in-memory rate limit, and a stub Principal source that names a real Business Profile row.
// Every Order, Attempt and Binding is written (when a state is seeded) and read back on the administrator connection (TST-CON "fresh
// connection"); each case owns its Event, Offerings and Profiles. The Provider side is evidence by a test double (TST-PRV-001), not a
// Provider contract (G9 is not executed). Expectations come from SPEC-110 §28, §29, §18.1, SPEC-070 §11-§13, SPEC-100 §20-§21,
// SPEC-150 §21, REL-PAY-013 and the Rule IDs named in each title, not from the implementation. The branches of
// SPEC-110 §29 "UCR-110-023" (SPEC-110 v2.24.0) say so. Needs TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them. Synthetic data only.
// Written before the route, the service and the NOOP repository exist: until PR-L1-3c C4 every case fails (the modules are missing).
import { readFile } from "node:fs/promises";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createCheckoutAttemptRepository } from "../../packages/db/src/index.ts";
import {
  bodyText,
  checkoutBody,
  dataOf,
  errorOf,
  expectedIdempotency,
  KEY,
  OTHER_KEY,
  returnUrlOf,
  WEB,
} from "../harness/api/checkout-continuation-rig.ts";
import { createFakeMonotonicClock } from "../harness/clock/monotonic.ts";
import {
  ageBinding,
  type DbCheckoutApp,
  dbCheckoutApp,
  installAttemptUpdateCanceledFault,
  installBindingQueryCanceledFault,
  ownerOf,
  runtimeBackendsNotIdle,
  unreachablePool,
  type Who,
} from "../harness/db/checkout-api.ts";
import {
  bindInput,
  checkoutState,
  forceAttempt,
  LIFETIME_SECONDS,
  MARGIN_SECONDS,
  nextSessionId,
  type PreparedOrder,
  pinAttemptStart,
  readAttempts,
  readBindings,
  readOrder,
  recordRowsOf,
  recordsOf,
  releaseAllocations,
  seedPreparedOrder,
  sessionFor,
  setOrderState,
  startAttempt,
  suspendSale,
} from "../harness/db/checkout-attempt-fixtures.ts";
import { startCommitAcknowledgementDropProxy } from "../harness/db/commit-proxy.ts";
import {
  runtimePool,
  seedEvent,
  seedOffering,
  seedProfiles,
} from "../harness/db/entry-purchase-fixtures.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { seedGoods } from "../harness/db/goods-purchase-fixtures.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

// A case seeds, requests and observes every table: well above the 5 s default on a loaded runner.
vi.setConfig({ testTimeout: 60000 });

const EVENT_UNKNOWN = "reliability.unknown_result.opened";

let admin: Client;
let ca: string;
let pool: Pool;

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  await installSyntheticDirectory(admin);
  ca = await readFile(caPath as string, "utf8");
  pool = runtimePool(url as string, ca, 8);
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

/** A PREPARED Order of a fresh Profile and the app signed in as that Profile. */
async function prepared(
  options: Parameters<typeof seedPreparedOrder>[2] = {},
  appOptions: Partial<Parameters<typeof dbCheckoutApp>[0]> = {},
): Promise<{ order: PreparedOrder; who: Who; app: DbCheckoutApp }> {
  const order = await seedPreparedOrder(admin, pool, options);
  const who = await ownerOf(admin, order.profile);
  const app = await dbCheckoutApp({ pool, who, ...appOptions });
  return { order, who, app };
}
const repo = () => createCheckoutAttemptRepository(pool);
const recordsOfProfile = (who: Who) => recordsOf(admin, who.id);

describe("TC-PAY-CHK-001-302 a purchase start reaches AWAITING_PAYMENT through the real activator (PAY-CHK-001, PAY-CHK-011, DB-PAY-003, API-PUR-ENTRY-001, API-PUR-CART-001, REL-PAY-001)", () => {
  /** What the Provider must have been asked for the Order: the Attempt's key, the expiry of UCR-070-001, the return URLs, the Snapshot lines. */
  async function expectProviderRequest(
    app: DbCheckoutApp,
    order: { orderRef: string; orderId: string },
  ) {
    const attempt = first(await readAttempts(admin, order.orderId));
    expect(app.double.requests).toHaveLength(1);
    const request = first(app.double.requests);
    expect(request.method).toBe("POST");
    expect(request.path).toBe("/v1/checkout/sessions");
    expect(request.idempotencyKey).toBe(attempt.key);
    expect(attempt.key.startsWith("r39x-checkout-")).toBe(true);
    expect(request.form.expires_at).toBe(
      String((attempt.startedSec ?? 0) + LIFETIME_SECONDS + MARGIN_SECONDS),
    );
    expect(request.form.client_reference_id).toBe(order.orderRef);
    expect(request.form.success_url).toBe(returnUrlOf(order.orderRef));
    expect(request.form.cancel_url).toBe(returnUrlOf(order.orderRef));
    expect(request.rawBody).not.toContain("{CHECKOUT_SESSION_ID}");
    const lines = (
      await admin.query(
        `SELECT item_name_snapshot AS name, unit_amount::text AS unit, quantity
           FROM app.order_items WHERE order_id = $1::bigint ORDER BY line_no`,
        [order.orderId],
      )
    ).rows as { name: string; unit: string; quantity: number }[];
    lines.forEach((line, index) => {
      expect(request.form[`line_items[${index}][price_data][product_data][name]`]).toBe(line.name);
      expect(request.form[`line_items[${index}][price_data][unit_amount]`]).toBe(line.unit);
      expect(request.form[`line_items[${index}][quantity]`]).toBe(String(line.quantity));
    });
    expect(request.form[`line_items[${lines.length}][quantity]`]).toBeUndefined();
  }

  it("TC-PAY-CHK-001-302 Entry purchase: 201, Order AWAITING_PAYMENT, one SUCCEEDED Attempt, one active Binding of the Session; the Provider got one request of the Attempt's key; the only record is the purchase's own", async () => {
    const eventId = await seedEvent(admin);
    const who = await ownerOf(admin, first(await seedProfiles(admin, 1)));
    const offering = await seedOffering(admin, eventId, {
      unitAmount: 3000,
      capacity: 10,
      purchaseLimit: 4,
    });
    const app = await dbCheckoutApp({ pool, who });
    const res = await app.postEntry({ offering_ref: offering.ref, quantity: 2 });
    expect(res.status).toBe(201);
    const data = await dataOf(res);
    const orderRef = data.order_ref as string;
    expect(data.state).toBe("AWAITING_PAYMENT");
    expect((data.checkout as { reused: boolean }).reused).toBe(false);
    const row = (
      await admin.query("SELECT id::text AS id FROM app.orders WHERE public_ref = $1::uuid", [
        orderRef,
      ])
    ).rows[0] as { id: string };
    const state = await checkoutState(admin, { orderRef, orderId: row.id });
    expect(state.order.state).toBe("AWAITING_PAYMENT");
    expect(state.attempts.map((attempt) => attempt.result)).toEqual(["SUCCEEDED"]);
    expect(state.bindings).toHaveLength(1);
    expect(first(state.bindings).active).toBe(true);
    expect(first(state.bindings).sessionId).toBe(first(app.double.sessions).id);
    expect(first(state.bindings).attemptRef).toBe(first(state.attempts).ref);
    await expectProviderRequest(app, { orderRef, orderId: row.id });
    const operations = (
      await admin.query(
        "SELECT operation_id FROM app.idempotency_records WHERE principal_profile_id = $1::bigint ORDER BY id",
        [who.id],
      )
    ).rows.map((record) => record.operation_id);
    expect(operations).toEqual(["API-PUR-ENTRY-001"]);
  });

  it("TC-PAY-CHK-001-302 Cart purchase (an Entry and a Goods line, ENTRY_GOODS_PURCHASE): the same, with both Snapshot lines in the Provider request", async () => {
    const eventId = await seedEvent(admin);
    const who = await ownerOf(admin, first(await seedProfiles(admin, 1)));
    const offering = await seedOffering(admin, eventId, {
      unitAmount: 3000,
      capacity: 10,
      purchaseLimit: 4,
    });
    const goods = await seedGoods(admin, eventId, {
      unitAmount: 1500,
      capacity: 10,
      purchaseLimit: 4,
    });
    const app = await dbCheckoutApp({ pool, who });
    const res = await app.send("/api/v1/self/purchases/cart", {
      method: "POST",
      headers: {
        Authorization: "Bearer e30.e30.c2ln",
        Origin: WEB,
        "Content-Type": "application/json",
        "Idempotency-Key": KEY,
      },
      body: JSON.stringify({
        items: [
          { kind: "ENTRY", offering_ref: offering.ref, quantity: 2 },
          { kind: "GOODS", goods_ref: goods.ref, quantity: 1 },
        ],
      }),
    });
    expect(res.status).toBe(201);
    const data = await dataOf(res);
    const orderRef = data.order_ref as string;
    expect(data.purpose).toBe("ENTRY_GOODS_PURCHASE");
    expect(data.state).toBe("AWAITING_PAYMENT");
    const row = (
      await admin.query("SELECT id::text AS id FROM app.orders WHERE public_ref = $1::uuid", [
        orderRef,
      ])
    ).rows[0] as { id: string };
    const state = await checkoutState(admin, { orderRef, orderId: row.id });
    expect(state.order.state).toBe("AWAITING_PAYMENT");
    expect(state.attempts.map((attempt) => attempt.result)).toEqual(["SUCCEEDED"]);
    expect(state.bindings.filter((binding) => binding.active)).toHaveLength(1);
    await expectProviderRequest(app, { orderRef, orderId: row.id });
    expect(first(app.double.requests).form["line_items[1][quantity]"]).toBe("1");
  });
});

describe("TC-PAY-CHK-012-303 an Active Checkout is re-used by a read-only retrieve and a NOOP record (PAY-CHK-012, API-IDM-004, DB-IDM-001, SPEC-110 §29 step 3)", () => {
  it("TC-PAY-CHK-012-303 API-CHK-001 on an AWAITING_PAYMENT Order with another key: 200 reused:true with the Session's URL; no Attempt, Binding or Provider create; one retrieve; one record of the Order's reference only; the same key again is a replay that adds no row", async () => {
    const eventId = await seedEvent(admin);
    const who = await ownerOf(admin, first(await seedProfiles(admin, 1)));
    const offering = await seedOffering(admin, eventId, {
      unitAmount: 3000,
      capacity: 10,
      purchaseLimit: 4,
    });
    const app = await dbCheckoutApp({ pool, who });
    const started = await app.postEntry({ offering_ref: offering.ref, quantity: 2 });
    expect(started.status).toBe(201);
    const startedData = await dataOf(started);
    const orderRef = startedData.order_ref as string;
    const orderId = (
      await admin.query("SELECT id::text AS id FROM app.orders WHERE public_ref = $1::uuid", [
        orderRef,
      ])
    ).rows[0].id as string;
    const before = await checkoutState(admin, { orderRef, orderId });
    expect(await recordsOfProfile(who)).toEqual([]);

    const res = await app.post(orderRef, { "Idempotency-Key": OTHER_KEY });
    expect(res.status).toBe(200);
    const data = await dataOf(res);
    const sessionId = first(app.double.sessions).id;
    const checkout = data.checkout as { url: string; payment_deadline: string; reused: boolean };
    expect(data).toEqual(checkoutBody(orderRef, true, checkout.payment_deadline, checkout.url));
    expect(checkout.url).toBe(`https://checkout.stripe.com/c/pay/${sessionId}`);
    expect(Date.parse(checkout.payment_deadline)).toBe(first(before.bindings).deadlineMs);
    expect(await checkoutState(admin, { orderRef, orderId })).toEqual(before);
    expect(app.double.requests).toHaveLength(1);
    expect(app.double.retrieves.map((retrieve) => retrieve.id)).toEqual([sessionId]);

    const records = await recordsOfProfile(who);
    expect(records).toEqual([{ operationId: "API-CHK-001", type: "ORDER", refs: [orderRef] }]);
    const rows = await recordRowsOf(admin, who.id);
    const text = JSON.stringify(rows);
    for (const forbidden of ["cs_", "checkout.stripe.com", "r39x-checkout-", sessionId])
      expect(text, forbidden).not.toContain(forbidden);

    const again = await app.post(orderRef, { "Idempotency-Key": OTHER_KEY });
    expect(again.status).toBe(200);
    expect(await recordRowsOf(admin, who.id)).toEqual(rows);
    expect(await checkoutState(admin, { orderRef, orderId })).toEqual(before);
    expect(app.double.requests).toHaveLength(1);
  });

  it("TC-PAY-CHK-012-303 a Session that Stripe shows as expired is not re-used: 409 STATE_CONFLICT (details null), no record, nothing changed", async () => {
    const eventId = await seedEvent(admin);
    const who = await ownerOf(admin, first(await seedProfiles(admin, 1)));
    const offering = await seedOffering(admin, eventId, {
      unitAmount: 3000,
      capacity: 10,
      purchaseLimit: 4,
    });
    const app = await dbCheckoutApp({ pool, who });
    const orderRef = (
      await dataOf(await app.postEntry({ offering_ref: offering.ref, quantity: 1 }))
    ).order_ref as string;
    const orderId = (
      await admin.query("SELECT id::text AS id FROM app.orders WHERE public_ref = $1::uuid", [
        orderRef,
      ])
    ).rows[0].id as string;
    const before = await checkoutState(admin, { orderRef, orderId });
    app.double.setSessionStatus(first(app.double.sessions).id, "expired");
    const res = await app.post(orderRef, { "Idempotency-Key": OTHER_KEY });
    expect(res.status).toBe(409);
    const error = await errorOf(res);
    expect(error.code).toBe("STATE_CONFLICT");
    expect(error.details).toBeNull();
    expect(await recordsOfProfile(who)).toEqual([]);
    expect(await checkoutState(admin, { orderRef, orderId })).toEqual(before);
    expect(app.double.requests).toHaveLength(1);
  });
});

describe("TC-REL-PAY-013-303 a PENDING Attempt older than 60 seconds becomes UNKNOWN and the Provider is not called (REL-PAY-013, API-IDM-004, API-IDM-006, SPEC-110 §29 step 4, §50 case 6)", () => {
  async function stale(order: PreparedOrder, idempotency?: ReturnType<typeof expectedIdempotency>) {
    const start = expectStart(
      await repo().prepareCheckoutAttempt({
        orderRef: order.orderRef,
        principalProfileRef: order.profile.ref,
        ...(idempotency ? { idempotency } : {}),
      }),
    );
    await forceAttempt(admin, start.attemptRef, { startedSecondsAgo: 120 });
    return start;
  }
  function expectStart<T extends { status: string }>(result: T) {
    if (result.status !== "start") throw new Error(`a start was expected, got ${result.status}`);
    return result as Extract<T, { status: "start" }>;
  }

  it("TC-REL-PAY-013-303 (a) a new key: the Attempt is turned UNKNOWN, one record is written for the key, the answer is 424 STRIPE_TEMPORARY_FAILURE and the Provider got nothing", async () => {
    const { order, who, app } = await prepared();
    await stale(order);
    const res = await app.post(order.orderRef);
    expect(res.status).toBe(424);
    expect((await errorOf(res)).code).toBe("STRIPE_TEMPORARY_FAILURE");
    expect((await readAttempts(admin, order.orderId)).map((attempt) => attempt.result)).toEqual([
      "UNKNOWN",
    ]);
    expect(await recordsOfProfile(who)).toEqual([
      { operationId: "API-CHK-001", type: "ORDER", refs: [order.orderRef] },
    ]);
    expect(app.double.requests).toHaveLength(0);
    expect((await readOrder(admin, order.orderRef)).state).toBe("PREPARED");
    expect(await readBindings(admin, order.orderId)).toEqual([]);
    expect(app.eventsOf(EVENT_UNKNOWN)).toHaveLength(1);
  });

  it("TC-REL-PAY-013-303 (b) the key that started the Attempt, same request: the stored record is not touched (digests, result and time unchanged), the answer is 424; (c) the same key for another request is 409 IDEMPOTENCY_KEY_REUSED and its stale Attempt is not converted", async () => {
    const { order, who, app } = await prepared();
    await stale(order, expectedIdempotency(order.orderRef, KEY));
    const rowsBefore = await recordRowsOf(admin, who.id);
    expect(rowsBefore).toHaveLength(1);
    const res = await app.post(order.orderRef, { "Idempotency-Key": KEY });
    expect(res.status).toBe(424);
    expect(await recordRowsOf(admin, who.id)).toEqual(rowsBefore);
    expect((await readAttempts(admin, order.orderId)).map((attempt) => attempt.result)).toEqual([
      "UNKNOWN",
    ]);
    expect(app.double.requests).toHaveLength(0);

    // Another PREPARED Order of the same Profile, with its own stale Attempt: the key belongs to the first Order's request.
    const other = await seedPreparedOrder(admin, pool, { profile: order.profile });
    await stale(other);
    const blocked = await app.post(other.orderRef, { "Idempotency-Key": KEY });
    expect(blocked.status).toBe(409);
    expect((await errorOf(blocked)).code).toBe("IDEMPOTENCY_KEY_REUSED");
    expect((await readAttempts(admin, other.orderId)).map((attempt) => attempt.result)).toEqual([
      "PENDING",
    ]);
    expect(await recordRowsOf(admin, who.id)).toEqual(rowsBefore);
    expect(app.double.requests).toHaveLength(0);
  });
});

describe("TC-PAY-CHK-003-303 a Stripe success whose binding cannot be saved is never returned (PAY-CHK-003, DB-TXN-003, SPEC-110 §29 closing paragraph, §50 case 5)", () => {
  it("TC-PAY-CHK-003-303 (UCR-110-023) transaction B fails with a temporary database error: 503 DATABASE_TEMPORARY_FAILURE without a URL; Order PREPARED, no Binding, Attempt UNKNOWN; the same key again is 424 and sends nothing", async () => {
    const { order, who, app } = await prepared();
    const fault = await installBindingQueryCanceledFault(admin);
    try {
      const res = await app.post(order.orderRef);
      expect(res.status).toBe(503);
      expect((await errorOf(res)).code).toBe("DATABASE_TEMPORARY_FAILURE");
      expect(await fault.raised()).toBeGreaterThanOrEqual(1);
      const text = await bodyText(res);
      for (const forbidden of ["checkout.stripe.com", "cs_test", "r39x-checkout-"])
        expect(text, forbidden).not.toContain(forbidden);
    } finally {
      await fault.remove();
    }
    expect(app.double.requests).toHaveLength(1);
    expect(app.double.sessionsCreated).toBe(1);
    expect((await readOrder(admin, order.orderRef)).state).toBe("PREPARED");
    expect(await readBindings(admin, order.orderId)).toEqual([]);
    expect((await readAttempts(admin, order.orderId)).map((attempt) => attempt.result)).toEqual([
      "UNKNOWN",
    ]);

    const again = await app.post(order.orderRef);
    expect(again.status).toBe(424);
    expect(app.double.requests).toHaveLength(1);
    const rows = await recordsOfProfile(who);
    expect(rows).toHaveLength(1);
  });
});

describe("TC-PAY-CHK-003-304 the URL is returned only before the Payment Deadline after the commit (SPEC-110 §29 step 12, SPEC-170 §32)", () => {
  it("TC-PAY-CHK-003-304 the clock passes the Payment Deadline after transaction B: 409 STATE_CONFLICT (details null), no URL; the Binding and AWAITING_PAYMENT stay committed; the same key again is 409 as well (the Active Checkout is past its deadline)", async () => {
    const clockHolder: { advance?: () => void } = {};
    const { order, app } = await prepared(
      {},
      { hooks: { afterBind: () => clockHolder.advance?.() } },
    );
    clockHolder.advance = () => app.clock.advance(31 * 60 * 1000);
    const res = await app.post(order.orderRef);
    expect(res.status).toBe(409);
    const error = await errorOf(res);
    expect(error.code).toBe("STATE_CONFLICT");
    expect(error.details).toBeNull();
    const text = await bodyText(res);
    for (const forbidden of ["checkout.stripe.com", "cs_test"])
      expect(text, forbidden).not.toContain(forbidden);
    expect((await readOrder(admin, order.orderRef)).state).toBe("AWAITING_PAYMENT");
    const bindings = await readBindings(admin, order.orderId);
    expect(bindings).toHaveLength(1);
    expect(first(bindings).active).toBe(true);
    expect((await readAttempts(admin, order.orderId)).map((attempt) => attempt.result)).toEqual([
      "SUCCEEDED",
    ]);

    // Time has really passed: the Payment Deadline of the Binding is behind the database clock too.
    await ageBinding(admin, order.orderId, 31);
    const again = await app.post(order.orderRef);
    expect(again.status).toBe(409);
    expect((await errorOf(again)).code).toBe("STATE_CONFLICT");
    expect(app.double.requests).toHaveLength(1);
  });
});

describe("TC-REL-PAY-003-302 only the same Attempt and the same key are ever sent, until the 30 seconds are used (REL-PAY-003, REL-PAY-004, PAY-CHK-008, SPEC-150 §21.1, SPEC-110 §50 case 1)", () => {
  it("TC-REL-PAY-003-302 two request timeouts, then success: one Session, one key on every request, the Binding is saved, 200", async () => {
    const { order, app } = await prepared();
    app.double.inject({ point: "status_408" }, 2);
    const res = await app.post(order.orderRef);
    expect(res.status).toBe(200);
    expect(app.double.requests).toHaveLength(3);
    expect(new Set(app.double.requests.map((request) => request.idempotencyKey)).size).toBe(1);
    expect(app.double.sessionsCreated).toBe(1);
    expect((await readOrder(admin, order.orderRef)).state).toBe("AWAITING_PAYMENT");
    expect(await readBindings(admin, order.orderId)).toHaveLength(1);
    const attempt = first(await readAttempts(admin, order.orderId));
    expect(attempt.result).toBe("SUCCEEDED");
    expect(first(app.double.requests).idempotencyKey).toBe(attempt.key);
  });

  it("TC-REL-PAY-003-302 a Provider that always answers 5xx: the Attempt is UNKNOWN, 424, the Order stays PREPARED, no Binding; every request carries the one key and no second Attempt appears", async () => {
    const { order, app } = await prepared();
    app.double.inject({ point: "status_5xx", status: 503 }, "always");
    const res = await app.post(order.orderRef);
    expect(res.status).toBe(424);
    expect((await errorOf(res)).code).toBe("STRIPE_TEMPORARY_FAILURE");
    expect(app.double.requests.length).toBeGreaterThanOrEqual(2);
    const attempts = await readAttempts(admin, order.orderId);
    expect(attempts).toHaveLength(1);
    expect(first(attempts).result).toBe("UNKNOWN");
    expect(new Set(app.double.requests.map((request) => request.idempotencyKey))).toEqual(
      new Set([first(attempts).key]),
    );
    expect((await readOrder(admin, order.orderRef)).state).toBe("PREPARED");
    expect(await readBindings(admin, order.orderId)).toEqual([]);
    expect(app.eventsOf(EVENT_UNKNOWN)).toHaveLength(1);
  });

  it("TC-REL-PAY-003-302 requests that Stripe did not accept (every call 429) mark the Attempt FAILED: 424, the Order stays PREPARED (PAY-CHK-010)", async () => {
    const { order, app } = await prepared();
    app.double.inject({ point: "rate_limited_429" }, "always");
    const res = await app.post(order.orderRef);
    expect(res.status).toBe(424);
    expect(first(await readAttempts(admin, order.orderId)).result).toBe("FAILED");
    expect((await readOrder(admin, order.orderRef)).state).toBe("PREPARED");
  });
});

describe("TC-API-IDM-004-301 which answers write the API-CHK-001 record and which write none (API-IDM-004, API-IDM-006, API-IDM-009, DB-IDM-001)", () => {
  it("TC-API-IDM-004-301 created writes one record; an in-progress 424, a terminal 409 and a past-deadline 409 write none; a re-used Checkout writes one; the key of another request is 409 IDEMPOTENCY_KEY_REUSED and changes nothing", async () => {
    // created: prepare writes the record with the Attempt.
    const created = await prepared();
    expect((await created.app.post(created.order.orderRef)).status).toBe(200);
    expect(await recordsOfProfile(created.who)).toEqual([
      { operationId: "API-CHK-001", type: "ORDER", refs: [created.order.orderRef] },
    ]);

    // in progress: a fresh PENDING Attempt (an earlier request that has not answered yet).
    const progress = await prepared();
    await startAttempt(repo(), progress.order);
    const waiting = await progress.app.post(progress.order.orderRef);
    expect(waiting.status).toBe(424);
    expect(await recordsOfProfile(progress.who)).toEqual([]);

    // terminal: the Order is already CONFIRMED.
    const terminal = await prepared();
    await setOrderState(admin, terminal.order.orderRef, "CONFIRMED");
    const done = await terminal.app.post(terminal.order.orderRef);
    expect(done.status).toBe(409);
    expect((await errorOf(done)).code).toBe("STATE_CONFLICT");
    expect(await recordsOfProfile(terminal.who)).toEqual([]);

    // past deadline: an Active Checkout whose Payment Deadline has passed.
    const late = await prepared();
    expect((await late.app.post(late.order.orderRef)).status).toBe(200);
    await ageBinding(admin, late.order.orderId, 31);
    const rowsBefore = await recordRowsOf(admin, late.who.id);
    const expired = await late.app.post(late.order.orderRef, { "Idempotency-Key": OTHER_KEY });
    expect(expired.status).toBe(409);
    expect(await recordRowsOf(admin, late.who.id)).toEqual(rowsBefore);

    // reused Checkout: one record; and the key of another request is refused without a change.
    const reuse = await prepared();
    expect((await reuse.app.post(reuse.order.orderRef)).status).toBe(200);
    const second = await reuse.app.post(reuse.order.orderRef, { "Idempotency-Key": OTHER_KEY });
    expect(second.status).toBe(200);
    expect((await recordsOfProfile(reuse.who)).map((row) => row.operationId)).toEqual([
      "API-CHK-001",
      "API-CHK-001",
    ]);
    const sibling = await seedPreparedOrder(admin, pool, { profile: reuse.order.profile });
    const rows = await recordRowsOf(admin, reuse.who.id);
    const stateBefore = await checkoutState(admin, sibling);
    const refused = await reuse.app.post(sibling.orderRef, { "Idempotency-Key": KEY });
    expect(refused.status).toBe(409);
    expect((await errorOf(refused)).code).toBe("IDEMPOTENCY_KEY_REUSED");
    expect(await recordRowsOf(admin, reuse.who.id)).toEqual(rows);
    expect(await checkoutState(admin, sibling)).toEqual(stateBefore);
  });
});

describe("TC-DB-TXN-003-301 no Provider call happens inside a database transaction (DB-TXN-003, DB-ARC-006, REL-PAY-001, REL-PAY-002, SPEC-110 §61 Acceptance 10)", () => {
  it("TC-DB-TXN-003-301 at the moment the creator is called, and again between its answer and transaction B, no backend of the runtime role is inside a transaction; and the Attempt is already committed (PENDING) with the Order PREPARED", async () => {
    const seen: {
      atCreate: unknown[];
      betweenCreateAndBind: unknown[];
      attemptAtCreate: string[];
      orderAtCreate: string[];
    } = {
      atCreate: [],
      betweenCreateAndBind: [],
      attemptAtCreate: [],
      orderAtCreate: [],
    };
    const orderHolder: { order?: PreparedOrder } = {};
    const { order, app } = await prepared(
      {},
      {
        hooks: {
          onCreate: async () => {
            seen.atCreate = await runtimeBackendsNotIdle(admin);
            const current = orderHolder.order as PreparedOrder;
            seen.attemptAtCreate = (await readAttempts(admin, current.orderId)).map(
              (attempt) => attempt.result,
            );
            seen.orderAtCreate = [(await readOrder(admin, current.orderRef)).state];
          },
          beforeBind: async () => {
            seen.betweenCreateAndBind = await runtimeBackendsNotIdle(admin);
          },
        },
      },
    );
    orderHolder.order = order;
    const res = await app.post(order.orderRef);
    expect(res.status).toBe(200);
    expect(seen.atCreate).toEqual([]);
    expect(seen.betweenCreateAndBind).toEqual([]);
    expect(seen.attemptAtCreate).toEqual(["PENDING"]);
    expect(seen.orderAtCreate).toEqual(["PREPARED"]);
    expect(app.double.requests).toHaveLength(1);
  });
});

describe("TC-REL-PAY-013-304 a recorded origin decides 424 and a missing one 409, whether or not the Allocation is held (REL-PAY-013, PAY-CHK-013, SPEC-110 §29 step 4 and the branch 1 of UCR-110-023)", () => {
  async function releasedOrder(startedSecondsAgo: number | null, label: string) {
    const { order, who, app } = await prepared();
    const start = await startAttempt(repo(), order);
    await forceAttempt(admin, start.attemptRef, { startedSecondsAgo });
    await releaseAllocations(admin, order);
    return { order, who, app, label };
  }

  it("TC-REL-PAY-013-304 a PENDING Attempt older than 60 seconds with a recorded origin and a RELEASED Allocation becomes UNKNOWN: 424, the Provider is not called, one unknown_result record", async () => {
    const { order, app } = await releasedOrder(120, "stale");
    const res = await app.post(order.orderRef);
    expect(res.status).toBe(424);
    expect((await errorOf(res)).code).toBe("STRIPE_TEMPORARY_FAILURE");
    expect((await readAttempts(admin, order.orderId)).map((attempt) => attempt.result)).toEqual([
      "UNKNOWN",
    ]);
    expect(app.double.requests).toHaveLength(0);
    expect(app.eventsOf(EVENT_UNKNOWN)).toHaveLength(1);
    expect((await readOrder(admin, order.orderRef)).state).toBe("PREPARED");
  });

  it("TC-REL-PAY-013-304 a PENDING Attempt within 60 seconds and an UNKNOWN Attempt with a RELEASED Allocation are 424 as well and change nothing", async () => {
    const fresh = await releasedOrder(5, "fresh");
    const freshRes = await fresh.app.post(fresh.order.orderRef);
    expect(freshRes.status).toBe(424);
    expect(
      (await readAttempts(admin, fresh.order.orderId)).map((attempt) => attempt.result),
    ).toEqual(["PENDING"]);

    const unknown = await releasedOrder(120, "unknown");
    await forceAttempt(admin, first(await readAttempts(admin, unknown.order.orderId)).ref, {
      result: "UNKNOWN",
    });
    const unknownRes = await unknown.app.post(unknown.order.orderRef);
    expect(unknownRes.status).toBe(424);
    expect(
      (await readAttempts(admin, unknown.order.orderId)).map((attempt) => attempt.result),
    ).toEqual(["UNKNOWN"]);
    for (const { app } of [fresh, unknown]) expect(app.double.requests).toHaveLength(0);
  });

  it("TC-REL-PAY-013-304 a PENDING Attempt whose origin is NULL with a RELEASED Allocation is 409 STATE_CONFLICT (details null): no origin recorded, no Provider call, no record, the Attempt stays PENDING", async () => {
    const { order, who, app } = await releasedOrder(null, "no origin");
    const res = await app.post(order.orderRef);
    expect(res.status).toBe(409);
    const error = await errorOf(res);
    expect(error.code).toBe("STATE_CONFLICT");
    expect(error.details).toBeNull();
    const attempts = await readAttempts(admin, order.orderId);
    expect(attempts.map((attempt) => attempt.result)).toEqual(["PENDING"]);
    expect(first(attempts).startedSec).toBeNull();
    expect(app.double.requests).toHaveLength(0);
    expect(await recordsOfProfile(who)).toEqual([]);
    expect((await readOrder(admin, order.orderRef)).state).toBe("PREPARED");
  });

  it("TC-REL-PAY-013-304 no Attempt and a RELEASED Allocation, and a FAILED latest Attempt and a RELEASED Allocation, are 409 STATE_CONFLICT: no Attempt is created", async () => {
    const none = await prepared();
    await releaseAllocations(admin, none.order);
    expect((await none.app.post(none.order.orderRef)).status).toBe(409);
    expect(await readAttempts(admin, none.order.orderId)).toEqual([]);

    const failed = await prepared();
    const start = await startAttempt(repo(), failed.order);
    await forceAttempt(admin, start.attemptRef, { result: "FAILED" });
    await releaseAllocations(admin, failed.order);
    expect((await failed.app.post(failed.order.orderRef)).status).toBe(409);
    expect(
      (await readAttempts(admin, failed.order.orderId)).map((attempt) => attempt.result),
    ).toEqual(["FAILED"]);
    for (const { app } of [none, failed]) expect(app.double.requests).toHaveLength(0);
  });
});

describe("TC-PAY-CHK-010-302 a Provider refusal marks the Attempt FAILED (500) and the same key again starts a new Attempt (PAY-CHK-010, PAY-CHK-011, API-IDM-006, SPEC-110 §29 'FAILED の後のreplay', UCR-110-023)", () => {
  it("TC-PAY-CHK-010-302 a definitive 401: 500 INTERNAL_ERROR (retryable false, details null), Attempt FAILED, Order PREPARED; the same key and body then reach 200 with a second Attempt and one Binding; the stored record is unchanged", async () => {
    const { order, who, app } = await prepared();
    app.double.inject({ point: "definitive_4xx", status: 401 }, 1);
    const refused = await app.post(order.orderRef, { "Idempotency-Key": KEY });
    expect(refused.status).toBe(500);
    const error = await errorOf(refused);
    expect(error.code).toBe("INTERNAL_ERROR");
    expect(error.retryable).toBe(false);
    expect(error.details).toBeNull();
    expect((await readAttempts(admin, order.orderId)).map((attempt) => attempt.result)).toEqual([
      "FAILED",
    ]);
    expect((await readOrder(admin, order.orderRef)).state).toBe("PREPARED");
    expect(await readBindings(admin, order.orderId)).toEqual([]);
    const rows = await recordRowsOf(admin, who.id);
    expect(rows).toHaveLength(1);

    const again = await app.post(order.orderRef, { "Idempotency-Key": KEY });
    expect(again.status).toBe(200);
    const attempts = await readAttempts(admin, order.orderId);
    expect(attempts.map((attempt) => attempt.result)).toEqual(["FAILED", "SUCCEEDED"]);
    expect(new Set(attempts.map((attempt) => attempt.key)).size).toBe(2);
    expect(await readBindings(admin, order.orderId)).toHaveLength(1);
    expect((await readOrder(admin, order.orderRef)).state).toBe("AWAITING_PAYMENT");
    expect(await recordRowsOf(admin, who.id)).toEqual(rows);
  });

  it("TC-PAY-CHK-010-302 a refusal after an earlier call of the same key whose Session may exist is not definitive: the Attempt is UNKNOWN and the answer 424", async () => {
    const { order, app } = await prepared();
    app.double.inject({ point: "status_408" }, 1);
    app.double.inject({ point: "definitive_4xx", status: 401 }, 1);
    const res = await app.post(order.orderRef);
    expect(res.status).toBe(424);
    expect((await errorOf(res)).code).toBe("STRIPE_TEMPORARY_FAILURE");
    expect((await readAttempts(admin, order.orderId)).map((attempt) => attempt.result)).toEqual([
      "UNKNOWN",
    ]);
    expect((await readOrder(admin, order.orderRef)).state).toBe("PREPARED");
  });

  it("TC-PAY-CHK-010-302 a failure to record FAILED (the Attempt update is canceled) is 503 DATABASE_TEMPORARY_FAILURE: no URL, Order PREPARED", async () => {
    const { order, app } = await prepared();
    app.double.inject({ point: "definitive_4xx", status: 401 }, 1);
    const fault = await installAttemptUpdateCanceledFault(admin);
    try {
      const res = await app.post(order.orderRef);
      expect(res.status).toBe(503);
      expect((await errorOf(res)).code).toBe("DATABASE_TEMPORARY_FAILURE");
    } finally {
      await fault.remove();
    }
    expect((await readOrder(admin, order.orderRef)).state).toBe("PREPARED");
    expect(await readBindings(admin, order.orderId)).toEqual([]);
  });
});

describe("TC-PAY-CHK-003-305 a Session ID that already belongs to another Order is 500 and never bound (PAY-CHK-003, DB-PAY-002, SPEC-110 §29 branch 5, UCR-110-023)", () => {
  async function otherOrderWith(sessionId: string) {
    const other = await seedPreparedOrder(admin, pool);
    const start = await startAttempt(repo(), other);
    const session = await sessionFor(admin, other, start, { sessionId });
    const bound = await repo().bindCheckoutAndAwaitPayment(bindInput(other, start, session));
    expect(bound.status).toBe("bound");
    return other;
  }

  it("TC-PAY-CHK-003-305 found when transaction B reads: 500 INTERNAL_ERROR (retryable false, details null), no URL; no Binding for this Order, Order PREPARED, Attempt UNKNOWN; the other Order keeps its Binding; one CONSISTENCY_FAILURE log; the same key then is 424", async () => {
    const holder: { other?: PreparedOrder } = {};
    let sessionId = "";
    const { order, app } = await prepared(
      {},
      {
        hooks: {
          beforeBind: async (input) => {
            sessionId = input.session.sessionId;
            holder.other = await otherOrderWith(sessionId);
          },
        },
      },
    );
    const res = await app.post(order.orderRef);
    expect(res.status).toBe(500);
    const error = await errorOf(res);
    expect(error.code).toBe("INTERNAL_ERROR");
    expect(error.retryable).toBe(false);
    expect(error.details).toBeNull();
    expect(await bodyText(res)).not.toContain(sessionId);
    expect(await readBindings(admin, order.orderId)).toEqual([]);
    expect((await readOrder(admin, order.orderRef)).state).toBe("PREPARED");
    expect((await readAttempts(admin, order.orderId)).map((attempt) => attempt.result)).toEqual([
      "UNKNOWN",
    ]);
    expect(await readBindings(admin, (holder.other as PreparedOrder).orderId)).toHaveLength(1);
    expect(
      app.records.filter((record) => record.failure_class === "CONSISTENCY_FAILURE"),
    ).toHaveLength(1);
    expect((await app.post(order.orderRef)).status).toBe(424);
  });

  it("TC-PAY-CHK-003-305 found when transaction B reads after a continuation made the Attempt UNKNOWN: 500, the UNKNOWN Attempt is kept as it is (error code and updated_at), no second unknown_result.opened", async () => {
    const reached = deferred();
    const release = deferred();
    let sessionId = "";
    const { order, app } = await prepared(
      {},
      {
        hooks: {
          beforeBind: async (input) => {
            sessionId = input.session.sessionId;
            reached.resolve();
            await release.promise;
          },
        },
      },
    );
    const pending = app.post(order.orderRef, { "Idempotency-Key": KEY });
    await reached.promise;
    await otherOrderWith(sessionId);
    await forceAttempt(admin, first(await readAttempts(admin, order.orderId)).ref, {
      startedSecondsAgo: 90,
    });
    expect((await app.post(order.orderRef, { "Idempotency-Key": OTHER_KEY })).status).toBe(424);
    const converted = first(await readAttempts(admin, order.orderId));
    expect(converted.result).toBe("UNKNOWN");
    release.resolve();
    const res = await pending;
    expect(res.status).toBe(500);
    expect((await errorOf(res)).code).toBe("INTERNAL_ERROR");
    await noUrl(res);
    expect(await readBindings(admin, order.orderId)).toEqual([]);
    expect(await readAttempts(admin, order.orderId)).toEqual([converted]);
    expect(app.eventsOf(EVENT_UNKNOWN)).toHaveLength(1);
    expect(consistencyFailures(app)).toHaveLength(1);
  });
});

describe("TC-PAY-CHK-003-306 an Attempt that is already resolved when transaction B runs (PAY-CHK-003, SPEC-110 §29 branch 6, UCR-110-023)", () => {
  it("TC-PAY-CHK-003-306 the same Session is already bound to this Attempt (a reconciliation did it) and the Order is AWAITING_PAYMENT: 200 reused:true with this request's URL, nothing written", async () => {
    const holder: { before?: Awaited<ReturnType<typeof checkoutState>> } = {};
    const { order, app } = await prepared(
      {},
      {
        hooks: {
          beforeBind: async (input) => {
            // The same Session, bound to the same Attempt by another path before this request's transaction B (a reconciliation).
            const bound = await repo().bindCheckoutAndAwaitPayment(input);
            expect(bound.status).toBe("bound");
            holder.before = await checkoutState(admin, {
              orderRef: order.orderRef,
              orderId: order.orderId,
            });
          },
        },
      },
    );
    const res = await app.post(order.orderRef);
    expect(res.status).toBe(200);
    const data = await dataOf(res);
    expect((data.checkout as { reused: boolean }).reused).toBe(true);
    expect((data.checkout as { url: string }).url).toContain(first(app.double.sessions).id);
    expect(
      await checkoutState(admin, { orderRef: order.orderRef, orderId: order.orderId }),
    ).toEqual(holder.before);
  });
});

// ---- PR-L1-3c v1.3 (reviewer F-6): the branches of SPEC-110 section 29 and SPEC-170 section 32 (1)-(10) --------------------

/** A promise that is settled from outside (a hook that holds a request until the test lets it go). */
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const noUrl = async (res: Response) => {
  const text = await bodyText(res);
  expect(text).not.toContain('"checkout"');
  expect(text).not.toContain('"url"');
  expect(text).not.toContain("checkout.stripe.com");
};
const consistencyFailures = (app: DbCheckoutApp) =>
  app.records.filter((record) => record.failure_class === "CONSISTENCY_FAILURE");

describe("TC-REL-PAY-013-304 (v1.3) a FAILED latest Attempt whose sales Rule no longer holds is 409 (PAY-CHK-010, REL-PAY-013, SPEC-110 section 29 branch 1, SPEC-170 section 32 (1))", () => {
  it("TC-REL-PAY-013-304 the sale is suspended and the Allocation is still held: 409 STATE_CONFLICT (details null), no Attempt, no Binding, no create, no record for the key", async () => {
    const { order, who, app } = await prepared();
    const start = await startAttempt(repo(), order);
    await forceAttempt(admin, start.attemptRef, { result: "FAILED" });
    await suspendSale(admin, { kind: "entry", id: (order.offering as { id: string }).id });
    const before = await checkoutState(admin, order);
    const rows = await recordRowsOf(admin, who.id);
    const res = await app.post(order.orderRef, { "Idempotency-Key": OTHER_KEY });
    expect(res.status).toBe(409);
    const error = await errorOf(res);
    expect(error.code).toBe("STATE_CONFLICT");
    expect(error.details).toBeNull();
    await noUrl(res);
    expect(await checkoutState(admin, order)).toEqual(before);
    expect(before.order.state).toBe("PREPARED");
    expect(before.bindings).toEqual([]);
    expect(app.double.requests).toHaveLength(0);
    expect(await recordRowsOf(admin, who.id)).toEqual(rows);
  });
});

describe("TC-PAY-CHK-003-307 transaction B revalidation that fails: 424, Attempt UNKNOWN, no Binding, Order unchanged (PAY-CHK-003, PAY-ORD-009, OBS-PAY-003, PAY-CHK-013, REL-PAY-013, SPEC-110 section 29 branch 3, SPEC-170 section 32 (3))", () => {
  type Mutation = "amount" | "resources";
  async function run(change: Mutation, convertedFirst: boolean) {
    const reached = deferred();
    const release = deferred();
    const { order, who, app } = await prepared(
      {},
      {
        hooks: {
          beforeBind: async (input) => {
            reached.resolve();
            await release.promise;
            // Stripe answered with another amount than the Order's total: the Session of the request is changed, not the Order
            // (skewing the Order's total is the DB-ORD-003 integrity defect, which bind throws for: TC-DB-ORD-003-002).
            if (change === "amount") (input.session as { amountTotal: number }).amountTotal += 1;
          },
        },
      },
    );
    const pending = app.post(order.orderRef, { "Idempotency-Key": KEY });
    await reached.promise;
    const attemptRef = first(await readAttempts(admin, order.orderId)).ref;
    const originalRows = await recordRowsOf(admin, who.id);
    let converted: Awaited<ReturnType<typeof readAttempts>>[number] | undefined;
    if (convertedFirst) {
      // A purchase continuation while the request is held: the Attempt is older than 60 seconds, so it becomes UNKNOWN.
      await forceAttempt(admin, attemptRef, { startedSecondsAgo: 90 });
      const continued = await app.post(order.orderRef, { "Idempotency-Key": OTHER_KEY });
      expect(continued.status).toBe(424);
      converted = first(await readAttempts(admin, order.orderId));
      expect(converted.result).toBe("UNKNOWN");
    }
    if (change === "resources") await releaseAllocations(admin, order);
    release.resolve();
    const res = await pending;
    return { order, who, app, res, originalRows, converted };
  }

  it.each([
    ["PENDING, amount", "amount", false],
    ["PENDING, resources", "resources", false],
    ["UNKNOWN (converted while held), amount", "amount", true],
    ["UNKNOWN (converted while held), resources", "resources", true],
  ] as const)("TC-PAY-CHK-003-307 %s", async (_name, change, convertedFirst) => {
    const { order, who, app, res, originalRows, converted } = await run(change, convertedFirst);
    expect(res.status).toBe(424);
    expect((await errorOf(res)).code).toBe("STRIPE_TEMPORARY_FAILURE");
    await noUrl(res);
    expect(await readBindings(admin, order.orderId)).toEqual([]);
    expect((await readAttempts(admin, order.orderId)).map((attempt) => attempt.result)).toEqual([
      "UNKNOWN",
    ]);
    const orderRow = await readOrder(admin, order.orderRef);
    expect(orderRow.state).toBe("PREPARED");
    expect(orderRow.total).toBe(order.total);
    expect(app.double.requests).toHaveLength(1);
    expect(consistencyFailures(app)).toHaveLength(change === "amount" ? 1 : 0);
    const rows = await recordRowsOf(admin, who.id);
    expect(rows.slice(0, originalRows.length)).toEqual(originalRows);
    expect(rows).toHaveLength(originalRows.length + (convertedFirst ? 1 : 0));
    // Branch 3: an Attempt that is already UNKNOWN stays as it is (its error code and updated_at too), and the unknown
    // result opens once, by whichever request moved the Attempt from PENDING (the review of #161).
    if (converted !== undefined) {
      const after = first(await readAttempts(admin, order.orderId));
      expect(after.errorCode).toBe(converted.errorCode);
      expect(after.updatedAt).toBe(converted.updatedAt);
    }
    expect(app.eventsOf(EVENT_UNKNOWN)).toHaveLength(1);
  });
});

describe("TC-PAY-CHK-003-308 an unknown COMMIT of transaction B and a failed UNKNOWN record: 503 (PAY-CHK-003, DB-TXN-003, REL-DB-006, REL-DB-008, SPEC-110 section 29 branch 4, SPEC-170 section 32 (4))", () => {
  it("TC-PAY-CHK-003-308 (a) the COMMIT of transaction B is made but its acknowledgement is lost: 503, the Attempt stays SUCCEEDED (record(UNKNOWN) is unchanged), one active Binding, AWAITING_PAYMENT; the same key again is 200 reused true with no new create", async () => {
    const target = new URL(url as string);
    target.username = "app_api_runtime";
    target.password = "";
    const proxy = await startCommitAcknowledgementDropProxy(target, { mode: "drop_ack" });
    const lossy = new Pool({ connectionString: proxy.url, ssl: false, max: 1 });
    lossy.on("error", () => undefined);
    try {
      const { order, who, app } = await prepared({}, { bindPool: lossy });
      const res = await app.post(order.orderRef, { "Idempotency-Key": KEY });
      expect(res.status).toBe(503);
      expect((await errorOf(res)).code).toBe("DATABASE_TEMPORARY_FAILURE");
      await noUrl(res);
      expect(proxy.didDrop()).toBe(true);
      const state = await checkoutState(admin, order);
      expect(state.order.state).toBe("AWAITING_PAYMENT");
      expect(state.attempts.map((attempt) => attempt.result)).toEqual(["SUCCEEDED"]);
      expect(first(state.attempts).errorCode).toBeNull();
      expect(state.bindings.filter((binding) => binding.active)).toHaveLength(1);
      expect(app.seen.record).toBe(1);
      expect(app.eventsOf(EVENT_UNKNOWN)).toHaveLength(0);
      const rows = await recordRowsOf(admin, who.id);
      expect(rows).toHaveLength(1);

      const again = await app.post(order.orderRef, { "Idempotency-Key": KEY });
      expect(again.status).toBe(200);
      const data = await dataOf(again);
      expect((data.checkout as { reused: boolean }).reused).toBe(true);
      expect((data.checkout as { url: string }).url).toContain(first(app.double.sessions).id);
      expect(app.double.requests).toHaveLength(1);
      expect(app.double.retrieves).toHaveLength(1);
      expect(await readAttempts(admin, order.orderId)).toHaveLength(1);
      expect(await recordRowsOf(admin, who.id)).toEqual(rows);
    } finally {
      await lossy.end().catch(() => undefined);
      await proxy.close();
    }
  });

  it("TC-PAY-CHK-003-308 (b) the update that records UNKNOWN fails (57014): 503, the Attempt stays PENDING, the Order PREPARED, no Binding, the record rows are unchanged", async () => {
    const { order, who, app } = await prepared();
    app.double.inject({ point: "status_5xx", status: 503 }, "always");
    const fault = await installAttemptUpdateCanceledFault(admin, { result: "UNKNOWN" });
    try {
      const res = await app.post(order.orderRef, { "Idempotency-Key": KEY });
      expect(res.status).toBe(503);
      expect((await errorOf(res)).code).toBe("DATABASE_TEMPORARY_FAILURE");
      await noUrl(res);
      expect(await fault.raised()).toBeGreaterThanOrEqual(1);
    } finally {
      await fault.remove();
    }
    expect((await readAttempts(admin, order.orderId)).map((attempt) => attempt.result)).toEqual([
      "PENDING",
    ]);
    expect((await readOrder(admin, order.orderRef)).state).toBe("PREPARED");
    expect(await readBindings(admin, order.orderId)).toEqual([]);
    expect(await recordRowsOf(admin, who.id)).toHaveLength(1);
  });
});

describe("TC-PAY-CHK-003-310 an Attempt that is already resolved when transaction B runs: 409 past the Deadline, 500 otherwise, nothing written (PAY-CHK-003, PAY-CHK-012, SPEC-110 section 29 branch 6 and step 12, SPEC-170 section 32 (6))", () => {
  type Resolve = (ctx: {
    app: DbCheckoutApp;
    order: PreparedOrder;
    input: Parameters<DbCheckoutApp["real"]["bindCheckoutAndAwaitPayment"]>[0];
  }) => Promise<void>;
  const cases: [string, 409 | 500, Resolve][] = [
    [
      "(a) the same Session is bound and the Payment Deadline has passed",
      409,
      async ({ app, order, input }) => {
        expect((await app.real.bindCheckoutAndAwaitPayment(input)).status).toBe("bound");
        await ageBinding(admin, order.orderId, 31);
      },
    ],
    [
      "(b) the Attempt is bound to a different Session ID",
      500,
      async ({ app, input }) => {
        const other = { ...input, session: { ...input.session, sessionId: nextSessionId() } };
        expect((await app.real.bindCheckoutAndAwaitPayment(other)).status).toBe("bound");
      },
    ],
    [
      "(c) the Binding is there and the Order is not AWAITING_PAYMENT",
      500,
      async ({ app, order, input }) => {
        expect((await app.real.bindCheckoutAndAwaitPayment(input)).status).toBe("bound");
        await setOrderState(admin, order.orderRef, "CANCELED");
      },
    ],
    [
      "(d) the Binding is no longer active",
      500,
      async ({ app, order, input }) => {
        expect((await app.real.bindCheckoutAndAwaitPayment(input)).status).toBe("bound");
        await admin.query(
          "UPDATE app.payment_bindings SET is_active = false, deactivated_at = now() WHERE order_id = $1::bigint",
          [order.orderId],
        );
      },
    ],
    [
      "(e) the Attempt is SUCCEEDED and has no Binding",
      500,
      async ({ order }) => {
        await forceAttempt(admin, first(await readAttempts(admin, order.orderId)).ref, {
          result: "SUCCEEDED",
          responded: true,
        });
      },
    ],
    [
      "(f) the Attempt is FAILED and has no Binding",
      500,
      async ({ order }) => {
        await forceAttempt(admin, first(await readAttempts(admin, order.orderId)).ref, {
          result: "FAILED",
        });
      },
    ],
  ];
  it.each(cases)("TC-PAY-CHK-003-310 %s", async (_name, status, resolveIt) => {
    const reached = deferred();
    const release = deferred();
    const seenState: { value?: Awaited<ReturnType<typeof checkoutState>>; rows?: unknown[] } = {};
    let handle: DbCheckoutApp | undefined;
    let held: PreparedOrder | undefined;
    const { order, who, app } = await prepared(
      {},
      {
        hooks: {
          beforeBind: async (input) => {
            await resolveIt({
              app: handle as DbCheckoutApp,
              order: held as PreparedOrder,
              input,
            });
            seenState.value = await checkoutState(admin, held as PreparedOrder);
            seenState.rows = await recordRowsOf(admin, (handle as unknown as { who: Who }).who.id);
            reached.resolve();
            await release.promise;
          },
        },
      },
    );
    handle = Object.assign(app, { who });
    held = order;
    const pending = app.post(order.orderRef, { "Idempotency-Key": KEY });
    await reached.promise;
    release.resolve();
    const res = await pending;
    expect(res.status).toBe(status);
    const error = await errorOf(res);
    expect(error.code).toBe(status === 409 ? "STATE_CONFLICT" : "INTERNAL_ERROR");
    expect(error.details).toBeNull();
    if (status === 500) expect(error.retryable).toBe(false);
    await noUrl(res);
    expect(consistencyFailures(app)).toHaveLength(status === 409 ? 0 : 1);
    expect(await checkoutState(admin, order)).toEqual(seenState.value);
    expect(await recordRowsOf(admin, who.id)).toEqual(seenState.rows);
    expect(app.double.requests).toHaveLength(1);
  });
});

describe("TC-PAY-CHK-012-304 re-use with the real lookup: one read-only retrieve, no automatic retry, no record on a failure (PAY-CHK-012, REL-RTY-012, API-IDM-004, DB-IDM-001, SPEC-110 section 29 step 3, SPEC-170 section 32 (8))", () => {
  async function active(appOptions: Partial<Parameters<typeof dbCheckoutApp>[0]> = {}) {
    const made = await prepared({}, appOptions);
    expect((await made.app.post(made.order.orderRef, { "Idempotency-Key": KEY })).status).toBe(200);
    return made;
  }
  const untouched = async (
    made: Awaited<ReturnType<typeof active>>,
    before: unknown,
    rows: unknown,
  ) => {
    expect(await checkoutState(admin, made.order)).toEqual(before);
    expect(await recordRowsOf(admin, made.who.id)).toEqual(rows);
    expect(made.app.double.requests).toHaveLength(1);
  };

  it.each([
    [
      "(a) a temporary failure",
      424,
      "STRIPE_TEMPORARY_FAILURE",
      (made: Awaited<ReturnType<typeof active>>) => made.app.double.injectRetrieveFault(503, 1),
    ],
    [
      "(b) a definitive failure",
      500,
      "INTERNAL_ERROR",
      (made: Awaited<ReturnType<typeof active>>) => made.app.double.injectRetrieveFault(404, 1),
    ],
    [
      "(c) a Session that is not open",
      409,
      "STATE_CONFLICT",
      (made: Awaited<ReturnType<typeof active>>) =>
        made.app.double.setSessionStatus(first(made.app.double.sessions).id, "complete"),
    ],
    [
      "(e) an open Session whose url is not a Checkout URL (http, as the review of #161 found)",
      424,
      "STRIPE_TEMPORARY_FAILURE",
      (made: Awaited<ReturnType<typeof active>>) =>
        made.app.double.setSessionUrl(
          first(made.app.double.sessions).id,
          "http://checkout.stripe.test/c/pay/synthetic",
        ),
    ],
  ] as const)(
    "TC-PAY-CHK-012-304 %s: %i, no URL, one retrieve, no record, nothing changed",
    async (_name, status, code, arrange) => {
      const made = await active();
      const before = await checkoutState(admin, made.order);
      const rows = await recordRowsOf(admin, made.who.id);
      arrange(made);
      const res = await made.app.post(made.order.orderRef, { "Idempotency-Key": OTHER_KEY });
      expect(res.status).toBe(status);
      const error = await errorOf(res);
      expect(error.code).toBe(code);
      if (status === 500) expect(error.retryable).toBe(false);
      if (status === 409) expect(error.details).toBeNull();
      await noUrl(res);
      expect(made.app.double.retrieves).toHaveLength(1);
      await untouched(made, before, rows);
    },
  );

  it("TC-PAY-CHK-012-304 (d) the retrieve answers after the Payment Deadline (the clocks move in the hook): 409, the NOOP record stays (ORDER, the Order reference only), the same key again is 409 with no new retrieve", async () => {
    const clock = createFakeMonotonicClock();
    const armed = { value: false };
    const made = await active({
      clock,
      hooks: {
        onRetrieve: async () => {
          if (!armed.value) return;
          await ageBinding(admin, held.order.orderId, 31);
          clock.advance(31 * 60 * 1000);
        },
      },
    });
    const held = made;
    const rowsBefore = await recordRowsOf(admin, made.who.id);
    armed.value = true;
    const res = await made.app.post(made.order.orderRef, { "Idempotency-Key": OTHER_KEY });
    expect(res.status).toBe(409);
    const error = await errorOf(res);
    expect(error.code).toBe("STATE_CONFLICT");
    expect(error.details).toBeNull();
    await noUrl(res);
    expect(made.app.double.retrieves).toHaveLength(1);
    const rows = await recordRowsOf(admin, made.who.id);
    expect(rows).toHaveLength(rowsBefore.length + 1);
    expect(await recordsOfProfile(made.who)).toEqual([
      { operationId: "API-CHK-001", type: "ORDER", refs: [made.order.orderRef] },
      { operationId: "API-CHK-001", type: "ORDER", refs: [made.order.orderRef] },
    ]);
    expect(JSON.stringify(rows.slice(-1))).not.toContain(first(made.app.double.sessions).id);
    const state = await checkoutState(admin, made.order);
    expect(state.order.state).toBe("AWAITING_PAYMENT");
    expect(state.bindings.filter((binding) => binding.active)).toHaveLength(1);

    const again = await made.app.post(made.order.orderRef, { "Idempotency-Key": OTHER_KEY });
    expect(again.status).toBe(409);
    expect(made.app.double.retrieves).toHaveLength(1);
    expect(await recordRowsOf(admin, made.who.id)).toEqual(rows);
  });
});

describe("TC-PAY-CHK-009-301 the Attempt changed between the Provider's answer and the recording of the result: 424, the changed Attempt is kept (PAY-CHK-009, REL-PAY-004, REL-PAY-013, PAY-CHK-010, DB-TXN-003, SPEC-110 section 29 branch 7, SPEC-170 section 32 (9))", () => {
  type Provider = "FAILED" | "UNKNOWN_5XX" | "UNKNOWN_LOST";
  type Change = "continued" | "reconciled_bound" | "reconciled_failed";
  async function held(provider: Provider, change: Change) {
    const reached = deferred();
    const release = deferred();
    const { order, who, app } = await prepared(
      {},
      {
        hooks: {
          beforeRecord: async () => {
            reached.resolve();
            await release.promise;
          },
        },
      },
    );
    if (provider === "FAILED") app.double.inject({ point: "definitive_4xx", status: 401 }, 1);
    else if (provider === "UNKNOWN_5XX")
      app.double.inject({ point: "status_5xx", status: 503 }, "always");
    else app.double.inject({ point: "accepted_then_response_lost", mode: "reset" }, "always");
    const pending = app.post(order.orderRef, { "Idempotency-Key": KEY });
    await reached.promise;
    // Stripe has answered and the result is not recorded yet: no transaction is open.
    expect(await runtimeBackendsNotIdle(admin)).toEqual([]);
    const attempt = first(await readAttempts(admin, order.orderId));
    if (change === "continued") {
      await forceAttempt(admin, attempt.ref, { startedSecondsAgo: 90 });
      expect((await app.post(order.orderRef, { "Idempotency-Key": OTHER_KEY })).status).toBe(424);
      expect(first(await readAttempts(admin, order.orderId)).result).toBe("UNKNOWN");
    } else if (change === "reconciled_bound") {
      const startedSec = Number(attempt.startedSec);
      const sessionId =
        app.double.sessions.length > 0 ? first(app.double.sessions).id : nextSessionId();
      const bound = await app.real.bindCheckoutAndAwaitPayment({
        orderRef: order.orderRef,
        attemptRef: attempt.ref,
        session: {
          sessionId,
          createdAt: startedSec + 1,
          expiresAt: startedSec + LIFETIME_SECONDS + MARGIN_SECONDS,
          amountTotal: Number(order.total),
          currency: order.currency,
        },
      });
      expect(bound.status).toBe("bound");
    } else {
      const recorded = await app.real.recordCheckoutAttemptResult({
        orderRef: order.orderRef,
        attemptRef: attempt.ref,
        result: "FAILED",
        errorCode: "SYNTHETIC_RECONCILED",
      });
      expect(recorded.status).toBe("recorded");
    }
    const snapshot = await checkoutState(admin, order);
    const rows = await recordRowsOf(admin, who.id);
    const unknownOpenedBefore = app.eventsOf(EVENT_UNKNOWN).length;
    release.resolve();
    const res = await pending;
    expect(res.status).toBe(424);
    expect((await errorOf(res)).code).toBe("STRIPE_TEMPORARY_FAILURE");
    await noUrl(res);
    expect(app.seen.record).toBe(1);
    expect(consistencyFailures(app)).toHaveLength(0);
    return { order, who, app, snapshot, rows, unknownOpenedBefore };
  }

  it("TC-PAY-CHK-009-301 (a) a continuation made it UNKNOWN, Stripe refused: record is unchanged{UNKNOWN}; later continuations and the same key stay 424 and create no Attempt", async () => {
    const { order, who, app, snapshot } = await held("FAILED", "continued");
    const state = await checkoutState(admin, order);
    expect(state.attempts.map((attempt) => attempt.result)).toEqual(["UNKNOWN"]);
    expect(first(state.attempts).errorCode).toBe(first(snapshot.attempts).errorCode);
    expect(state.order.state).toBe("PREPARED");
    expect(state.bindings).toEqual([]);
    const created = app.double.requests.length;
    for (const key of ["synthetic-key-third-00001", KEY]) {
      expect((await app.post(order.orderRef, { "Idempotency-Key": key })).status).toBe(424);
    }
    expect(await readAttempts(admin, order.orderId)).toHaveLength(1);
    expect(app.double.requests).toHaveLength(created);
    expect(who.id).toBeTruthy();
  });

  it("TC-PAY-CHK-009-301 (b) a continuation made it UNKNOWN, Stripe was unknown too: the Attempt stays UNKNOWN, 424, the same key does not call the Provider", async () => {
    const { order, app, snapshot, unknownOpenedBefore } = await held("UNKNOWN_5XX", "continued");
    // The continuation opened the unknown result; the later record of the Provider's unknown result opens none (SPEC-160
    // section 22, the review of #161).
    expect(unknownOpenedBefore).toBe(1);
    expect(app.eventsOf(EVENT_UNKNOWN)).toHaveLength(1);
    const state = await checkoutState(admin, order);
    expect(state.attempts.map((attempt) => attempt.result)).toEqual(["UNKNOWN"]);
    // The recording was allowed (recorded, not refused): the error code is the one of the Provider's unknown result now (F-12).
    const code = first(state.attempts).errorCode;
    expect(code).not.toBeNull();
    expect(code).not.toBe(first(snapshot.attempts).errorCode);
    expect(state.order.state).toBe("PREPARED");
    expect(state.bindings).toEqual([]);
    const created = app.double.requests.length;
    expect((await app.post(order.orderRef, { "Idempotency-Key": KEY })).status).toBe(424);
    expect(app.double.requests).toHaveLength(created);
  });

  it("TC-PAY-CHK-009-301 (c1) a reconciliation bound the Session (the answer was lost): record is unchanged{SUCCEEDED}, 424, nothing changes; the same key then converges to 200 reused true with no create", async () => {
    const { order, who, app, snapshot, rows } = await held("UNKNOWN_LOST", "reconciled_bound");
    expect(await checkoutState(admin, order)).toEqual(snapshot);
    expect(snapshot.order.state).toBe("AWAITING_PAYMENT");
    expect(snapshot.bindings.filter((binding) => binding.active)).toHaveLength(1);
    const created = app.double.requests.length;
    const again = await app.post(order.orderRef, { "Idempotency-Key": KEY });
    expect(again.status).toBe(200);
    expect(((await dataOf(again)).checkout as { reused: boolean }).reused).toBe(true);
    expect(app.double.requests).toHaveLength(created);
    expect(app.double.retrieves).toHaveLength(1);
    expect(await recordRowsOf(admin, who.id)).toEqual(rows);
  });

  it("TC-PAY-CHK-009-301 (c2) a reconciliation bound a Session while Stripe had refused: record is unchanged{SUCCEEDED}, 424, nothing changes", async () => {
    const { order, snapshot } = await held("FAILED", "reconciled_bound");
    expect(await checkoutState(admin, order)).toEqual(snapshot);
    expect(first(snapshot.attempts).result).toBe("SUCCEEDED");
  });

  it.each([
    ["(d1) Stripe was unknown", "UNKNOWN_5XX"],
    ["(d2) Stripe refused", "FAILED"],
  ] as const)(
    "TC-PAY-CHK-009-301 %s and a reconciliation made the Attempt FAILED: record is unchanged{FAILED}, 424, the Attempt, Order and Binding are as the reconciliation left them",
    async (_name, provider) => {
      const { order, snapshot } = await held(provider, "reconciled_failed");
      expect(await checkoutState(admin, order)).toEqual(snapshot);
      expect(first(snapshot.attempts).result).toBe("FAILED");
      expect(snapshot.order.state).toBe("PREPARED");
      expect(snapshot.bindings).toEqual([]);
    },
  );

  it("TC-PAY-CHK-009-301 (d2) the same key after a reconciled FAILED starts a new Attempt (PAY-CHK-010): 200 reused false, a second Attempt of another Stripe key, the record unchanged", async () => {
    const { order, who, app, rows } = await held("FAILED", "reconciled_failed");
    const created = app.double.requests.length;
    const again = await app.post(order.orderRef, { "Idempotency-Key": KEY });
    expect(again.status).toBe(200);
    expect(((await dataOf(again)).checkout as { reused: boolean }).reused).toBe(false);
    const attempts = await readAttempts(admin, order.orderId);
    expect(attempts.map((attempt) => attempt.attemptNo)).toEqual([1, 2]);
    expect(new Set(attempts.map((attempt) => attempt.key)).size).toBe(2);
    expect(app.double.requests).toHaveLength(created + 1);
    expect(await recordRowsOf(admin, who.id)).toEqual(rows);
  });
});

describe("TC-PAY-CHK-003-311 transaction B fails after another continuation (and a reconciliation) changed the Attempt: 503, the Attempt is as they left it (PAY-CHK-003, DB-TXN-003, REL-PAY-013, SPEC-110 section 29 branch 4, SPEC-170 section 32 (4))", () => {
  type Change = "continued" | "reconciled_bound" | "reconciled_failed";
  /**
   * Holds the request between Stripe's answer and transaction B, applies the change, then lets transaction B fail. The Attempt's
   * start is moved back 90 seconds only for the continuation and is put back after it: the expiry that was sent derives from it.
   */
  async function failAfter(change: Change, bindPool?: Pool) {
    const reached = deferred();
    const release = deferred();
    const sent: { input?: Parameters<DbCheckoutApp["real"]["bindCheckoutAndAwaitPayment"]>[0] } =
      {};
    const { order, who, app } = await prepared(
      {},
      {
        ...(bindPool ? { bindPool } : {}),
        hooks: {
          beforeBind: async (input) => {
            sent.input = input;
            reached.resolve();
            await release.promise;
          },
        },
      },
    );
    const pending = app.post(order.orderRef, { "Idempotency-Key": KEY });
    await reached.promise;
    const attempt = first(await readAttempts(admin, order.orderId));
    expect(attempt.result).toBe("PENDING");
    await forceAttempt(admin, attempt.ref, { startedSecondsAgo: 90 });
    expect((await app.post(order.orderRef, { "Idempotency-Key": OTHER_KEY })).status).toBe(424);
    await pinAttemptStart(admin, attempt.ref, attempt.startedAt as string);
    expect(first(await readAttempts(admin, order.orderId)).result).toBe("UNKNOWN");
    if (change === "reconciled_bound") {
      const bound = await app.real.bindCheckoutAndAwaitPayment(
        sent.input as NonNullable<typeof sent.input>,
      );
      expect(bound.status).toBe("bound");
    } else if (change === "reconciled_failed") {
      await forceAttempt(admin, attempt.ref, {
        result: "FAILED",
        errorCode: "SYNTHETIC_RECONCILED",
        responded: true,
      });
    }
    const before = await checkoutState(admin, order);
    const rows = await recordRowsOf(admin, who.id);
    release.resolve();
    const res = await pending;
    expect(res.status).toBe(503);
    expect((await errorOf(res)).code).toBe("DATABASE_TEMPORARY_FAILURE");
    await noUrl(res);
    // Identical rows, updated_at and the error code too: only a PENDING Attempt may be recorded UNKNOWN after transaction B failed.
    expect(await checkoutState(admin, order)).toEqual(before);
    expect(await recordRowsOf(admin, who.id)).toEqual(rows);
    expect(app.double.requests).toHaveLength(1);
    expect(consistencyFailures(app)).toHaveLength(0);
    // The unknown result was opened once, by the continuation.
    expect(app.eventsOf(EVENT_UNKNOWN)).toHaveLength(1);
    return before;
  }

  it("TC-PAY-CHK-003-311 (a) a continuation made it UNKNOWN, then the Binding INSERT fails (57014): 503, after the rollback the Attempt stays UNKNOWN and is not written again", async () => {
    const fault = await installBindingQueryCanceledFault(admin);
    try {
      const before = await failAfter("continued");
      expect(await fault.raised()).toBeGreaterThanOrEqual(1);
      expect(first(before.attempts).result).toBe("UNKNOWN");
      expect(before.order.state).toBe("PREPARED");
      expect(before.bindings).toEqual([]);
    } finally {
      await fault.remove();
    }
  });

  it.each([
    ["(b) a reconciliation then bound the same Session", "reconciled_bound", "SUCCEEDED"],
    ["(c) a reconciliation then settled it as not created", "reconciled_failed", "FAILED"],
  ] as const)(
    "TC-PAY-CHK-003-311 %s and transaction B fails before its locks (no connection): 503, the Attempt, Binding and Order stay as resolved",
    async (_name, change, result) => {
      const broken = await unreachablePool();
      try {
        const before = await failAfter(change, broken);
        expect(first(before.attempts).result).toBe(result);
        expect(before.order.state).toBe(
          change === "reconciled_bound" ? "AWAITING_PAYMENT" : "PREPARED",
        );
        expect(before.bindings.filter((binding) => binding.active)).toHaveLength(
          change === "reconciled_bound" ? 1 : 0,
        );
      } finally {
        await broken.end();
      }
    },
  );
});

describe("TC-PAY-CHK-010-303 the replay of a purchase start whose latest Attempt is FAILED (PAY-CHK-010, PAY-CHK-013, API-IDM-006, API-PUR-ENTRY-001, API-PUR-CART-001, SPEC-110 section 28, SPEC-170 section 32 (7))", () => {
  type Kind = "entry" | "cart";
  /** A purchase start whose Checkout Stripe refused: the Order is PREPARED, its only Attempt FAILED. */
  async function refusedPurchase(kind: Kind) {
    const eventId = await seedEvent(admin);
    const who = await ownerOf(admin, first(await seedProfiles(admin, 1)));
    const offering = await seedOffering(admin, eventId, {
      unitAmount: 3000,
      capacity: 10,
      purchaseLimit: 4,
    });
    const goods = await seedGoods(admin, eventId, {
      unitAmount: 1500,
      capacity: 10,
      purchaseLimit: 4,
    });
    const app = await dbCheckoutApp({ pool, who });
    const buy = () =>
      kind === "entry"
        ? app.postEntry({ offering_ref: offering.ref, quantity: 2 }, { "Idempotency-Key": KEY })
        : app.send("/api/v1/self/purchases/cart", {
            method: "POST",
            headers: {
              Authorization: "Bearer e30.e30.c2ln",
              Origin: WEB,
              "Content-Type": "application/json",
              "Idempotency-Key": KEY,
            },
            body: JSON.stringify({
              items: [
                { kind: "ENTRY", offering_ref: offering.ref, quantity: 2 },
                { kind: "GOODS", goods_ref: goods.ref, quantity: 1 },
              ],
            }),
          });
    app.double.inject({ point: "definitive_4xx", status: 401 }, 1);
    const refused = await buy();
    expect(refused.status).toBe(500);
    const orders = (
      await admin.query(
        `SELECT o.id::text AS "orderId", o.public_ref::text AS "orderRef"
           FROM app.orders o WHERE o.customer_profile_id = $1::bigint`,
        [who.id],
      )
    ).rows as { orderId: string; orderRef: string }[];
    expect(orders).toHaveLength(1);
    const order = first(orders);
    const state = await checkoutState(admin, order);
    expect(state.order.state).toBe("PREPARED");
    expect(state.attempts.map((attempt) => attempt.result)).toEqual(["FAILED"]);
    return { app, who, offering, order, buy };
  }
  /** What a replay must not add to or change: the Orders, Allocations and counters, and every record of the Profile. */
  const resourcesOf = async (who: Who, orderId: string) =>
    (
      await admin.query(
        `SELECT (SELECT count(*)::int FROM app.orders WHERE customer_profile_id = $1::bigint) AS orders,
                (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id) FROM app.entry_sales_allocations a WHERE a.order_id = $2::bigint) AS entry,
                (SELECT jsonb_agg(to_jsonb(g) ORDER BY g.id) FROM app.goods_sales_allocations g
                   JOIN app.goods_order_items i ON i.order_item_id = g.goods_order_item_id WHERE i.order_id = $2::bigint) AS goods,
                (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM app.idempotency_records r
                  WHERE r.principal_profile_id = $1::bigint) AS records`,
        [who.id, orderId],
      )
    ).rows[0] as unknown;

  it.each(["entry", "cart"] as const)(
    "TC-PAY-CHK-010-303 %s: the same key and body start a second Attempt of the same Order and reach the Checkout; no new Order, Allocation or record",
    async (kind) => {
      const { app, who, order, buy } = await refusedPurchase(kind);
      const before = await resourcesOf(who, order.orderId);
      const res = await buy();
      expect(res.status).toBe(200);
      const data = await dataOf(res);
      expect(data.order_ref).toBe(order.orderRef);
      expect(data.state).toBe("AWAITING_PAYMENT");
      expect((data.checkout as { reused: boolean }).reused).toBe(false);
      const state = await checkoutState(admin, order);
      expect(state.order.state).toBe("AWAITING_PAYMENT");
      expect(state.attempts.map((attempt) => attempt.result)).toEqual(["FAILED", "SUCCEEDED"]);
      expect(new Set(state.attempts.map((attempt) => attempt.key)).size).toBe(2);
      expect(state.bindings.filter((binding) => binding.active)).toHaveLength(1);
      expect(app.double.requests).toHaveLength(2);
      expect(app.double.sessionsCreated).toBe(1);
      expect(await resourcesOf(who, order.orderId)).toEqual(before);
    },
  );

  it.each([
    ["the Allocation is released", "released"],
    ["the sale is suspended", "suspended"],
  ] as const)(
    "TC-PAY-CHK-010-303 entry, %s: 409 STATE_CONFLICT (details null), no Attempt, no Provider call, nothing changed",
    async (_name, change) => {
      const { app, who, offering, order, buy } = await refusedPurchase("entry");
      if (change === "released") await releaseAllocations(admin, order as PreparedOrder);
      else await suspendSale(admin, { kind: "entry", id: offering.id });
      const before = await checkoutState(admin, order);
      const resources = await resourcesOf(who, order.orderId);
      const res = await buy();
      expect(res.status).toBe(409);
      const error = await errorOf(res);
      expect(error.code).toBe("STATE_CONFLICT");
      expect(error.details).toBeNull();
      await noUrl(res);
      expect(await checkoutState(admin, order)).toEqual(before);
      expect(await resourcesOf(who, order.orderId)).toEqual(resources);
      expect(app.double.requests).toHaveLength(1);
    },
  );
});

describe("TC-REL-PAY-013-305 PREPARED, the latest Attempt SUCCEEDED, no Binding: 500 and nothing is touched (REL-PAY-013, PAY-CHK-003, TST-CON-001, SPEC-110 section 29 branch 8, SPEC-170 section 32 (10))", () => {
  it("TC-REL-PAY-013-305 500 INTERNAL_ERROR (retryable false, details null), no create and no retrieve, the Attempt, Order and Binding are identical (updated_at too), no record for the key, one CONSISTENCY_FAILURE and no unknown_result.opened", async () => {
    const { order, who, app } = await prepared();
    const start = await startAttempt(repo(), order);
    await forceAttempt(admin, start.attemptRef, { result: "SUCCEEDED", responded: true });
    const before = await checkoutState(admin, order);
    expect(before.order.state).toBe("PREPARED");
    expect(before.bindings).toEqual([]);
    const rows = await recordRowsOf(admin, who.id);
    const res = await app.post(order.orderRef, { "Idempotency-Key": OTHER_KEY });
    expect(res.status).toBe(500);
    const error = await errorOf(res);
    expect(error.code).toBe("INTERNAL_ERROR");
    expect(error.retryable).toBe(false);
    expect(error.details).toBeNull();
    await noUrl(res);
    expect(app.double.requests).toHaveLength(0);
    expect(app.double.retrieves).toHaveLength(0);
    expect(await checkoutState(admin, order)).toEqual(before);
    expect(await recordRowsOf(admin, who.id)).toEqual(rows);
    expect(consistencyFailures(app)).toHaveLength(1);
    expect(app.eventsOf(EVENT_UNKNOWN)).toHaveLength(0);
  });
});
