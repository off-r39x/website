import { describe, expect, it } from "vitest";
import {
  ATTEMPT_KEY,
  ATTEMPT_REF,
  activeResult,
  BUSINESS_CAUSE_REF,
  boundResult,
  type CheckoutRig,
  checkoutRig,
  failedCreation,
  foundSession,
  KEY,
  ORDER_REF,
  SESSION_ID,
  SYNTHETIC_CHECKOUT_URL,
  SYNTHETIC_PAYMENT_DEADLINE,
  startResult,
  URL_RETURN_DEADLINE_MS,
} from "../harness/api/checkout-continuation-rig.ts";
import { ENTRY_REF } from "../harness/api/purchase-eligibility.ts";

// PR-L1-3c C1-d (TC-OBS-GEN-002-301, TC-OBS-PAY-002-301, TC-OBS-PAY-003-301, G7 observability): the canonical events of the Checkout
// continuation on createApp with the production service over recording doubles and a recording logger (no database). SPEC-160 §25
// (`payment.checkout.attempt_created`, `payment.checkout.binding_completed`, OBS-PAY-001 / 002 / 003 / 004 / 010), §22
// (`reliability.unknown_result.opened`), §15 and OBS-GEN-002 (every record carries the request's `request_id` and the Operation's
// `operation_id` / `operation_execution_id`), §17 (levels), SPEC-110 §29. Plan Q5 (decided 2026-12-15, recommended): the four
// events attempt_created, binding_completed, unknown_result.opened and the amount / currency CONSISTENCY_FAILURE are written by this
// PR; the CONSISTENCY_FAILURE is `payment.checkout.binding_completed` with `result=FAILED`, level ERROR; no new field is created
// (the expected and observed amounts are written only if the event has a field for them). The creator and lookup provider_call
// records are written by the Stripe adapter (tests/integration/l1-3c-stripe-lookup-url.test.ts, TC-OBS-PAY-010-301), not by these
// doubles. Written before the service exists: the module is missing, and `payment.checkout.attempt_created` and
// `payment.checkout.binding_completed` are not in the observability event catalog until PR-L1-3c C4. Synthetic data only.

const CREATED = "payment.checkout.attempt_created";
const BOUND = "payment.checkout.binding_completed";
const UNKNOWN = "reliability.unknown_result.opened";
const FORBIDDEN = [
  SYNTHETIC_CHECKOUT_URL,
  "checkout.example.com",
  "checkout.stripe.com",
  SESSION_ID,
  "cs_test_",
  ATTEMPT_KEY,
  "r39x-checkout-",
  "sk_test_",
  KEY,
  "Bearer",
];

describe("TC-OBS-GEN-002-301 the events carry the request's correlation and the Operation (OBS-GEN-002, OBS-PAY-010, SPEC-160 §15, §25)", () => {
  it("TC-OBS-GEN-002-301 a started Checkout writes attempt_created and binding_completed (INFO) for the Attempt, with request_id, operation_id API-CHK-001 and an operation_execution_id; the target is the CHECKOUT_ATTEMPT and the cause is the Snapshot's", async () => {
    const r = await checkoutRig();
    expect((await r.post(ORDER_REF)).status).toBe(200);
    const completed = r.eventsOf("http.request.completed");
    expect(completed).toHaveLength(1);
    const requestId = (completed[0] as { request_id: string }).request_id;
    expect(requestId).toMatch(/\S/);
    for (const name of [CREATED, BOUND]) {
      const events = r.eventsOf(name);
      expect(events, name).toHaveLength(1);
      expect(events[0], name).toMatchObject({
        level: "INFO",
        request_id: requestId,
        operation_id: "API-CHK-001",
        target_type: "CHECKOUT_ATTEMPT",
        target_ref: ATTEMPT_REF,
        business_cause_ref: BUSINESS_CAUSE_REF,
      });
      expect(
        (events[0] as { operation_execution_id?: string }).operation_execution_id,
        name,
      ).toMatch(/\S/);
    }
    expect(r.eventsOf(BOUND)[0]).toMatchObject({ result: "SUCCESS" });
    expect(r.eventsOf(UNKNOWN)).toHaveLength(0);
    // The Attempt exists before the binding is completed.
    const names = r.trace.filter((entry) => entry === `log:${CREATED}` || entry === `log:${BOUND}`);
    expect(names).toEqual([`log:${CREATED}`, `log:${BOUND}`]);
  });

  it("TC-OBS-GEN-002-301 attempt_created is written when this request created an Attempt (created, new_attempt), not when it resumed one; binding_completed is written for a bind of this request, not for an already_bound answer", async () => {
    for (const [mode, expected] of [
      ["created", 1],
      ["new_attempt", 1],
      ["resumed", 0],
    ] as const) {
      const r = await checkoutRig();
      r.attempts.prepare.respond(startResult(mode));
      await r.post(ORDER_REF);
      expect(r.eventsOf(CREATED), mode).toHaveLength(expected);
    }
    const already = await checkoutRig();
    already.attempts.bind.respond({
      status: "already_bound",
      orderRef: ORDER_REF,
      paymentDeadline:
        boundResult().status === "bound"
          ? (boundResult() as { paymentDeadline: string }).paymentDeadline
          : "",
      urlReturnDeadlineMs: (boundResult() as { urlReturnDeadlineMs: number }).urlReturnDeadlineMs,
    });
    await already.post(ORDER_REF);
    expect(already.eventsOf(BOUND)).toHaveLength(0);
  });

  it("TC-OBS-GEN-002-301 the activator of a purchase start writes them under that Operation: operation_id API-PUR-ENTRY-001 and its own execution, the same request_id as the purchase's completion", async () => {
    const r = await checkoutRig();
    const res = await r.postEntry({ offering_ref: ENTRY_REF, quantity: 2 });
    expect(res.status).toBe(201);
    const requestId = (r.eventsOf("http.request.completed")[0] as { request_id: string })
      .request_id;
    for (const name of [CREATED, BOUND])
      expect(r.eventsOf(name)[0], name).toMatchObject({
        request_id: requestId,
        operation_id: "API-PUR-ENTRY-001",
        target_ref: ATTEMPT_REF,
      });
  });

  it("TC-OBS-GEN-002-301 an unknown outcome writes one reliability.unknown_result.opened (WARN, failure_class UNKNOWN_RESULT, provider STRIPE) for the Attempt, with the same correlation; a record that cannot be written adds none", async () => {
    const r = await checkoutRig();
    r.creator.create.respond(failedCreation("UNKNOWN_RESULT", "STRIPE_TIMEOUT", 3));
    await r.post(ORDER_REF);
    const events = r.eventsOf(UNKNOWN);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      level: "WARN",
      failure_class: "UNKNOWN_RESULT",
      provider: "STRIPE",
      operation_id: "API-CHK-001",
      target_type: "CHECKOUT_ATTEMPT",
      target_ref: ATTEMPT_REF,
    });
    expect((events[0] as { request_id: string }).request_id).toMatch(/\S/);
    expect(r.eventsOf(BOUND)).toHaveLength(0);

    const failedRecord = await checkoutRig();
    failedRecord.creator.create.respond(failedCreation("UNKNOWN_RESULT", "STRIPE_TIMEOUT", 3));
    failedRecord.attempts.record.respond({ status: "unavailable" });
    await failedRecord.post(ORDER_REF);
    expect(failedRecord.eventsOf(UNKNOWN)).toHaveLength(0);
  });
});

describe("TC-OBS-PAY-003-301 an amount or currency mismatch is a CONSISTENCY_FAILURE and is never bound (OBS-PAY-003, PAY-ORD-009, SPEC-160 §25)", () => {
  it("TC-OBS-PAY-003-301 a mismatch writes exactly one ERROR record with failure_class CONSISTENCY_FAILURE, on payment.checkout.binding_completed with result FAILED, for the Attempt; the unknown_result record is the other, separate one", async () => {
    for (const reason of ["AMOUNT_MISMATCH", "CURRENCY_MISMATCH"] as const) {
      const r = await checkoutRig();
      r.attempts.bind.respond({
        status: "not_bound",
        reason,
        attemptMarkedUnknown: true,
        expected: { amount: "6000", currency: "JPY" },
        observed: {
          amount: reason === "AMOUNT_MISMATCH" ? "6001" : "6000",
          currency: reason === "AMOUNT_MISMATCH" ? "JPY" : "USD",
        },
      });
      const res = await r.post(ORDER_REF);
      expect(res.status, reason).toBe(424);
      const failures = r.records.filter((record) => record.failure_class === "CONSISTENCY_FAILURE");
      expect(failures, reason).toHaveLength(1);
      expect(failures[0], reason).toMatchObject({
        event_name: BOUND,
        level: "ERROR",
        result: "FAILED",
        operation_id: "API-CHK-001",
        target_type: "CHECKOUT_ATTEMPT",
        target_ref: ATTEMPT_REF,
      });
      expect(r.eventsOf(UNKNOWN), reason).toHaveLength(1);
      for (const line of r.lines) {
        expect(line).not.toContain(SYNTHETIC_CHECKOUT_URL);
        expect(line).not.toContain(SESSION_ID);
      }
    }
  });

  it("TC-OBS-PAY-003-301 the other failures of the bind (a late deadline, resources no longer held, an Order that is not PREPARED) are an unknown result but not a money mismatch: no CONSISTENCY_FAILURE for them", async () => {
    for (const reason of [
      "DEADLINE_PASSED",
      "RESOURCES_NOT_HELD",
      "ORDER_NOT_PREPARED",
      "EXPIRY_MISMATCH",
    ] as const) {
      const r = await checkoutRig();
      r.attempts.bind.respond({ status: "not_bound", reason, attemptMarkedUnknown: true });
      await r.post(ORDER_REF);
      expect(
        r.records.filter((record) => record.failure_class === "CONSISTENCY_FAILURE"),
        reason,
      ).toHaveLength(0);
      expect(r.eventsOf(UNKNOWN), reason).toHaveLength(1);
    }
  });

  it("TC-OBS-PAY-003-301 UCR-110-023: a binding that is not the Attempt's own, or a Session ID of another Order (SESSION_MISMATCH), is an ERROR CONSISTENCY_FAILURE record as well (the answer is 500); a bind that throws is UNEXPECTED_INTERNAL_ERROR instead", async () => {
    const own = await checkoutRig();
    own.attempts.bind.respond({
      status: "not_bound",
      reason: "ATTEMPT_NOT_BINDABLE",
      attemptMarkedUnknown: false,
    });
    expect((await own.post(ORDER_REF)).status).toBe(500);
    expect(
      own.records.filter((record) => record.failure_class === "CONSISTENCY_FAILURE"),
    ).not.toHaveLength(0);
    const collided = await checkoutRig();
    collided.attempts.bind.respond({
      status: "not_bound",
      reason: "SESSION_MISMATCH",
      attemptMarkedUnknown: false,
    });
    expect((await collided.post(ORDER_REF)).status).toBe(500);
    expect(
      collided.records.filter((record) => record.failure_class === "CONSISTENCY_FAILURE"),
    ).toHaveLength(1);
    expect(collided.eventsOf(UNKNOWN)).toHaveLength(0);
    // A bind that throws is a defect, logged as what it is: UNEXPECTED_INTERNAL_ERROR, not a CONSISTENCY_FAILURE.
    const thrown = await checkoutRig();
    thrown.attempts.bind.throws(new Error("synthetic defect"));
    expect((await thrown.post(ORDER_REF)).status).toBe(500);
    expect(
      thrown.records.filter((record) => record.failure_class === "CONSISTENCY_FAILURE"),
    ).toHaveLength(0);
    expect(
      thrown.records.filter((record) => record.error_code === "UNEXPECTED_INTERNAL_ERROR"),
    ).toHaveLength(1);
  });
});

describe("TC-OBS-PAY-002-301 no log line of any path carries a Checkout URL, a Provider key, a Session ID or a Secret (OBS-PAY-001, OBS-PAY-002, OBS-LOG-004, SEC-API-029)", () => {
  type Setup = (r: CheckoutRig) => void;
  const paths: [string, Setup][] = [
    ["started", () => undefined],
    [
      "re-used",
      (r) => {
        r.attempts.prepare.respond(activeResult());
        r.lookup.lookups.respond(foundSession());
      },
    ],
    [
      "unknown result",
      (r) => r.creator.create.respond(failedCreation("UNKNOWN_RESULT", "STRIPE_SERVER_ERROR", 4)),
    ],
    [
      "rate limited (FAILED)",
      (r) =>
        r.creator.create.respond(failedCreation("TEMPORARY_FAILURE", "STRIPE_RATE_LIMITED", 3)),
    ],
    [
      "refused (BLOCKED)",
      (r) => r.creator.create.respond(failedCreation("BLOCKED", "STRIPE_AUTHENTICATION_FAILED", 1)),
    ],
    [
      "in progress",
      (r) => r.attempts.prepare.respond({ status: "in_progress", attemptRef: ATTEMPT_REF }),
    ],
    [
      "unresolved",
      (r) =>
        r.attempts.prepare.respond({
          status: "unresolved",
          attemptRef: ATTEMPT_REF,
          creationResult: "UNKNOWN",
          converted: true,
        }),
    ],
    [
      "amount mismatch",
      (r) =>
        r.attempts.bind.respond({
          status: "not_bound",
          reason: "AMOUNT_MISMATCH",
          attemptMarkedUnknown: true,
          expected: { amount: "6000", currency: "JPY" },
          observed: { amount: "1", currency: "JPY" },
        }),
    ],
    ["bind unavailable", (r) => r.attempts.bind.respond({ status: "unavailable" })],
    [
      "bind throws",
      (r) => r.attempts.bind.throws(new Error(`synthetic failure ${SESSION_ID} ${ATTEMPT_KEY}`)),
    ],
    [
      "creator throws",
      (r) =>
        r.creator.create.throws(
          new Error(`synthetic failure ${SYNTHETIC_CHECKOUT_URL} ${ATTEMPT_KEY}`),
        ),
    ],
    [
      "late URL",
      (r) =>
        r.attempts.bind.queue(() => {
          r.clock.set(Number.MAX_SAFE_INTEGER / 2);
          return boundResult();
        }),
    ],
  ];
  it.each(paths)("TC-OBS-PAY-002-301 %s: no line has a forbidden value", async (_name, setup) => {
    const r = await checkoutRig();
    setup(r);
    await r.post(ORDER_REF);
    expect(r.lines.length).toBeGreaterThan(0);
    for (const line of r.lines)
      for (const forbidden of FORBIDDEN) expect(line, forbidden).not.toContain(forbidden);
  });

  it("TC-OBS-PAY-002-301 the Stripe object is never logged whole and the card data fields of a Provider answer have no place in a record (no payment_method, card, cvc, client_secret key)", async () => {
    const r = await checkoutRig();
    await r.post(ORDER_REF);
    for (const record of r.records)
      for (const key of Object.keys(record))
        expect([
          "payment_method",
          "card",
          "cvc",
          "client_secret",
          "line_items",
          "metadata",
        ]).not.toContain(key);
  });
});
