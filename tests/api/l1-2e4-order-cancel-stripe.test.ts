import { describe, expect, it } from "vitest";
import {
  ATTEMPT_REF,
  awaitingContext,
  errorOf,
  ITEM_KEYS,
  KEY,
  OPERATION_ID,
  ORDER_REF,
  OTHER_KEY,
  orderCancelRig,
  PROFILE_REF,
  SESSION_ID,
} from "../harness/api/order-cancel-rig.ts";
import { createStripeClosureDouble } from "../harness/providers/stripe-closure-double.ts";
import {
  closerOn,
  EXPIRE_KEY_PREFIX,
  expireKeyOf,
} from "../harness/providers/stripe-closure-support.ts";

// PR-L1-2e-4 C1 (TC-API-003-211; no database): API-ORD-002 (POST /api/v1/self/orders/{order_ref}/cancel, SPEC-110 §30) with the
// production Stripe closure (createStripeCheckoutCloser, SPEC-150 REL-PAY-016) on the Stripe closure double instead of the scripted
// port double of PR-L1-2e-3, on createApp with the recording stand-in of the store and the recording owner Order read
// (tests/harness/api/order-cancel-rig.ts, `closerWith`). It fixes what the route and the service do with each of the three results
// the adapter gives (409 PAID, 200 UNPAID_AND_CLOSED, 424 UNRESOLVED), the order of the store calls and the first Provider call (the
// step 2 record is committed before Stripe is asked), the key of the expire for a replay and for another Transport key, and that the
// provider_call records are written inside the request's correlation before http.request.completed. The real-PostgreSQL proof is
// tests/db/l1-2e4-order-cancel-stripe-api.test.ts. SPEC-170 §32 (a)(b)(c)(f)(g). Written before the adapter exists: the closer is not
// exported, so every case fails until PR-L1-2e-4 C2. Synthetic data only.

const CALL = "payment.checkout.provider_call";
const CLOSED = { status: "expired", paymentStatus: "unpaid" } as const;

function rigWith(
  arrange: (double: ReturnType<typeof createStripeClosureDouble>) => void = () => {},
) {
  const double = createStripeClosureDouble();
  double.addSession(SESSION_ID);
  arrange(double);
  const r = orderCancelRig({ closerWith: (logger) => closerOn(double, logger).closer });
  r.store.respond("context", awaitingContext());
  return { r, double };
}
const calls = (double: ReturnType<typeof createStripeClosureDouble>) =>
  double.calls.map((call) => (call.expire ? "POST expire" : call.method));
const RELEASE = [
  {
    orderRef: ORDER_REF,
    actor: { kind: "CUSTOMER", principalProfileRef: PROFILE_REF },
    to: "CANCELED",
    from: ["AWAITING_PAYMENT"],
    paymentCheck: { kind: "PROVIDER_VERIFIED_UNPAID", checkoutAttemptRef: ATTEMPT_REF },
    idempotency: { kind: "RECORDED_BEFORE_PROVIDER" },
  },
];
const expectItem = async (res: Response) => {
  expect(res.status).toBe(200);
  const body = (await res.json()) as { data: Record<string, unknown> };
  expect(Object.keys(body.data).sort()).toEqual(ITEM_KEYS);
  expect(body.data.state).toBe("CANCELED");
};
const expectRefusal = async (res: Response, status: number, code: string, retryable: boolean) => {
  expect(res.status).toBe(status);
  const raw = await res.clone().text();
  const error = await errorOf(res);
  expect(error.code).toBe(code);
  expect(error.retryable).toBe(retryable);
  expect(error.details).toBeNull();
  return raw;
};
const headerEntries = (res: Response): [string, string][] => {
  const entries: [string, string][] = [];
  res.headers.forEach((value, name) => {
    entries.push([name, value]);
  });
  return entries;
};
/** Nothing of Stripe's side is in the answer: no Session ID, no key, no Secret. */
const expectNoLeak = (res: Response, raw: string) => {
  const text = `${raw}${JSON.stringify(headerEntries(res))}`;
  for (const forbidden of [SESSION_ID, EXPIRE_KEY_PREFIX, "sk_test_", "checkout.stripe.com"])
    expect(text).not.toContain(forbidden);
};

describe("TC-API-003-211 API-ORD-002 with the Stripe closure: 409 for a payment, 200 for a closed Session, 424 for an unresolved one (SPEC-110 §30 steps 3-6, REL-PAY-016, PAY-FLR-002, REL-TMO-002, OBS-PAY-010)", () => {
  it("TC-API-003-211 (a) the first lookup shows a Session that is complete and paid: 409 STATE_CONFLICT (details null); the step 2 record was written, Stripe was asked once (GET), nothing was released", async () => {
    const { r, double } = rigWith((d) =>
      d.setSession(SESSION_ID, { status: "complete", paymentStatus: "paid" }),
    );
    const res = await r.cancel(ORDER_REF);
    expectNoLeak(res, await expectRefusal(res, 409, "STATE_CONFLICT", false));
    expect(calls(double)).toEqual(["GET"]);
    expect(r.store.calls.record).toHaveLength(1);
    expect(r.store.calls.release).toEqual([]);
    expect(r.store.sequence).toEqual(["context", "readRecord", "record"]);
  });

  it("TC-API-003-211 (a) the first lookup shows a Session that is expired and unpaid: 200 with the cancelled item; one release with PROVIDER_VERIFIED_UNPAID of the Binding's Attempt after the step 2 record; Stripe was asked once (GET)", async () => {
    const { r, double } = rigWith((d) => d.setSession(SESSION_ID, CLOSED));
    await expectItem(await r.cancel(ORDER_REF));
    expect(calls(double)).toEqual(["GET"]);
    expect(r.store.calls.release).toEqual(RELEASE);
    expect(r.store.sequence).toEqual(["context", "readRecord", "record", "release"]);
  });

  it("TC-API-003-211 (b) an open Session: Stripe is asked to expire it once and the answer shows it expired and unpaid: 200; one release; calls GET, POST expire; the key of the expire is checkout-expire:<Attempt ref>", async () => {
    const { r, double } = rigWith();
    await expectItem(await r.cancel(ORDER_REF));
    expect(calls(double)).toEqual(["GET", "POST expire"]);
    expect(double.expires[0]).toMatchObject({
      sessionId: SESSION_ID,
      idempotencyKey: expireKeyOf(ATTEMPT_REF),
      rawBody: "",
    });
    expect(r.store.calls.release).toEqual(RELEASE);
    // The step 2 record is committed before Stripe is asked: the record, then the port, and the first provider_call after both.
    const order = r.order;
    expect(order.indexOf("store:record")).toBeGreaterThan(order.indexOf("store:read-record"));
    expect(order.indexOf("port")).toBeGreaterThan(order.indexOf("store:record"));
    expect(order.indexOf(`log:${CALL}`)).toBeGreaterThan(order.indexOf("port"));
    expect(order.indexOf("store:release")).toBeGreaterThan(order.lastIndexOf(`log:${CALL}`));
  });

  const REFUSALS: [string, Parameters<ReturnType<typeof createStripeClosureDouble>["queue"]>[1]][] =
    [
      [
        "409 idempotency_key_in_use (the same key is being processed)",
        {
          kind: "stripe_error",
          status: 409,
          type: "idempotency_error",
          code: "idempotency_key_in_use",
          message: "Synthetic",
        },
      ],
      [
        "400 (the Session is not open)",
        { kind: "stripe_error", status: 400, type: "invalid_request_error", message: "Synthetic" },
      ],
      ["500", { kind: "stripe_error", status: 500, type: "api_error", message: "Synthetic" }],
      ["a lost answer that left the Session open", { kind: "connection_error" }],
      ["a body that is not a Session", { kind: "json_scalar" }],
    ];
  it.each(REFUSALS)(
    "TC-API-003-211 (c) the expire answers %s and the last lookup finds the Session still open: 424 STRIPE_TEMPORARY_FAILURE (retryable, details null); calls GET, POST expire, GET; the step 2 record stays, nothing was released",
    async (_name, fault) => {
      const { r, double } = rigWith((d) => d.queue("POST", fault));
      const res = await r.cancel(ORDER_REF);
      expectNoLeak(res, await expectRefusal(res, 424, "STRIPE_TEMPORARY_FAILURE", true));
      expect(calls(double)).toEqual(["GET", "POST expire", "GET"]);
      expect(r.store.calls.record).toHaveLength(1);
      expect(r.store.calls.release).toEqual([]);
    },
  );

  it("TC-API-003-211 (c) the expire is not answered for 10 seconds (the Provider call is ended at its deadline), the last lookup finds the Session open: 424 STRIPE_TEMPORARY_FAILURE; the expire was sent once", async () => {
    const { r, double } = rigWith((d) => d.queue("POST", { kind: "hang" }));
    const res = await r.cancel(ORDER_REF);
    expectNoLeak(res, await expectRefusal(res, 424, "STRIPE_TEMPORARY_FAILURE", true));
    expect(calls(double)).toEqual(["GET", "POST expire", "GET"]);
    expect(r.store.calls.release).toEqual([]);
  }, 40000);

  it("TC-API-003-211 (c) the expire is refused but the Session was closed meanwhile (the last lookup shows it expired and unpaid): 200; one release", async () => {
    const { r, double } = rigWith((d) => {
      d.queue("POST", {
        kind: "stripe_error",
        status: 400,
        type: "invalid_request_error",
        message: "Synthetic",
      });
      d.afterCall((info) => {
        if (info.expire) d.setSession(SESSION_ID, CLOSED);
      });
    });
    await expectItem(await r.cancel(ORDER_REF));
    expect(calls(double)).toEqual(["GET", "POST expire", "GET"]);
    expect(r.store.calls.release).toEqual(RELEASE);
  });

  it("TC-API-003-211 (c) the expire answers 500 and the last lookup shows the Session paid: 409 STATE_CONFLICT; nothing was released", async () => {
    const { r, double } = rigWith((d) => {
      d.queue("POST", {
        kind: "stripe_error",
        status: 500,
        type: "api_error",
        message: "Synthetic",
      });
      d.afterCall((info) => {
        if (info.expire) d.setSession(SESSION_ID, { status: "complete", paymentStatus: "paid" });
      });
    });
    await expectRefusal(await r.cancel(ORDER_REF), 409, "STATE_CONFLICT", false);
    expect(calls(double)).toEqual(["GET", "POST expire", "GET"]);
    expect(r.store.calls.release).toEqual([]);
  });

  it("TC-API-003-211 (f) the key of the expire is the same for a first request, a replay of its Transport key and a request with another Transport key", async () => {
    // Three requests only: a fourth request on the same Order would reach the stage 3 resource rate limit of the owner's
    // cancellation (429, SPEC-110 section 30 Rate limit), which is the specified behaviour and not what this case is about.
    // The first two expires fail (500, the Session stays open); the third succeeds.
    const { r, double } = rigWith((d) =>
      d.queue(
        "POST",
        { kind: "stripe_error", status: 500, type: "api_error", message: "Synthetic" },
        2,
      ),
    );
    expect((await r.cancel(ORDER_REF)).status).toBe(424);
    // A replay of the Transport key: the stored record is found, and the closure starts again with the same Attempt.
    r.store.respond("readRecord", { status: "replay" });
    r.store.respond("record", { status: "replay", result: null });
    expect((await r.cancel(ORDER_REF, { "Idempotency-Key": KEY })).status).toBe(424);
    // Another Transport key: a new record, and the closure starts again with the same Attempt (this expire succeeds).
    r.store.respond("readRecord", { status: "none" });
    r.store.respond("record", { status: "recorded" });
    expect((await r.cancel(ORDER_REF, { "Idempotency-Key": OTHER_KEY })).status).toBe(200);
    const keys = double.expires.map((call) => call.idempotencyKey);
    expect(keys).toHaveLength(3);
    expect(keys).toEqual(Array(3).fill(expireKeyOf(ATTEMPT_REF)));
  });

  it("TC-API-003-211 (g) every Provider call of the request is one payment.checkout.provider_call with the request's request_id and API-ORD-002, written before http.request.completed; the expire's record names the Attempt, not the Session", async () => {
    const { r } = rigWith((d) =>
      d.queue("POST", {
        kind: "stripe_error",
        status: 409,
        type: "idempotency_error",
        code: "idempotency_key_in_use",
        message: "Synthetic",
      }),
    );
    const res = await r.cancel(ORDER_REF);
    expect(res.status).toBe(424);
    const requestId = res.headers.get("X-Request-Id");
    const records = r.records.filter((record) => record.event_name === CALL);
    expect(records).toHaveLength(3);
    for (const record of records)
      expect(record).toMatchObject({
        request_id: requestId,
        operation_id: OPERATION_ID,
        provider: "STRIPE",
      });
    expect(records[1]).toMatchObject({
      failure_class: "UNKNOWN_RESULT",
      error_code: "STRIPE_IDEMPOTENCY_IN_USE",
      target_type: "CHECKOUT_ATTEMPT",
      target_ref: ATTEMPT_REF,
    });
    expect(records[2]).toMatchObject({ failure_class: "SUCCESS" });
    const completed = r.order.indexOf("log:http.request.completed");
    expect(completed).toBeGreaterThan(r.order.lastIndexOf(`log:${CALL}`));
    for (const line of r.lines)
      for (const forbidden of [SESSION_ID, EXPIRE_KEY_PREFIX, "sk_test_", "Synthetic"])
        expect(line).not.toContain(forbidden);
  });
});
