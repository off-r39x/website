import type {
  CheckoutPaymentLookup,
  CheckoutPaymentSession,
} from "@off-r39x/application/payment-webhook";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withLogCorrelation } from "../../packages/observability/src/index.ts";
import {
  createStripeCheckoutPaymentLookup,
  createStripeLookup,
} from "../../packages/providers/stripe/src/index.ts";
import {
  createStripeLogRig,
  refusingLogger,
  type StripeLogger,
  SYNTHETIC_API_KEY,
  SYNTHETIC_EXECUTION_ID,
  SYNTHETIC_REQUEST_ID,
} from "../harness/providers/stripe-log-rig.ts";
import {
  LOOKUP_ATTEMPT_REF,
  LOOKUP_CHARGE_CREATED,
  LOOKUP_CHARGE_ID,
  LOOKUP_ORDER_REF,
  LOOKUP_PAYMENT_INTENT_ID,
  LOOKUP_PII_MARKERS,
  LOOKUP_RECEIPT_URL,
  LOOKUP_SESSION_ID,
  paidSession,
  type SessionOverrides,
} from "../harness/providers/stripe-payment-session.ts";

// PR-L1-4c-1 (G1): the confirmation lookup of the Stripe Webhook (SPEC-070 PAY-CFM-015, SPEC-150 REL-PAY-018 /
// REL-PAY-019 / REL-RTY-006, SPEC-160 OBS-PAY-002 / OBS-PAY-010, plan "値の欠落と形の違いの扱い"). One retrieve with the
// expanded PaymentIntent and Charge returns only what confirmation needs. What a later step judges as a mismatch (mode,
// amount, currency, correlation) is returned as a value; a response that cannot be trusted is a failed lookup; a
// PaymentIntent or Charge that does not prove a successful payment is `payment: null`. Synthetic data only.

const PROVIDER_CALL = "payment.checkout.provider_call";
const TIMEOUT_EVENT = "reliability.timeout.occurred";

const PAYMENT = {
  paymentIntentId: LOOKUP_PAYMENT_INTENT_ID,
  chargeId: LOOKUP_CHARGE_ID,
  chargeCreatedAt: new Date(LOOKUP_CHARGE_CREATED * 1000),
  receiptUrl: LOOKUP_RECEIPT_URL,
};
const PAID: CheckoutPaymentSession = {
  id: LOOKUP_SESSION_ID,
  status: "complete",
  paymentStatus: "paid",
  mode: "payment",
  amountTotal: 3000,
  currency: "JPY",
  clientReferenceId: LOOKUP_ORDER_REF,
  orderRef: LOOKUP_ORDER_REF,
  checkoutAttemptRef: LOOKUP_ATTEMPT_REF,
  payment: PAYMENT,
};
const FOUND = { kind: "FOUND", ...PAID } as const;
const TEMPORARY = { kind: "TEMPORARY_FAILURE" } as const;

afterEach(() => {
  vi.restoreAllMocks();
});

function rigFor(respond: () => Response | Promise<Response>) {
  const log = createStripeLogRig();
  const transport = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => respond());
  const lookup: CheckoutPaymentLookup = createStripeCheckoutPaymentLookup(
    SYNTHETIC_API_KEY,
    log.logger,
    transport as typeof fetch,
  );
  return { log, transport, lookup };
}
const answering = (overrides: SessionOverrides = {}) =>
  rigFor(() => Response.json(paidSession(overrides)));

function expectNoPersonalData(value: unknown, lines: readonly string[], label: string): void {
  const returned = JSON.stringify(value);
  for (const marker of LOOKUP_PII_MARKERS) {
    expect(returned, `${label}: ${marker}`).not.toContain(marker);
    for (const line of lines) expect(line, `${label}: ${marker}`).not.toContain(marker);
  }
  for (const line of lines)
    for (const forbidden of [SYNTHETIC_API_KEY, LOOKUP_RECEIPT_URL, "stripe.test"])
      expect(line, `${label}: ${forbidden}`).not.toContain(forbidden);
}

/** A response that answers: exactly one call, one INFO SUCCESS provider_call, the expected value and nothing else. */
async function expectFound(
  overrides: SessionOverrides,
  expected: Record<string, unknown>,
  label: string,
): Promise<void> {
  const rig = answering(overrides);
  const result = await rig.lookup.checkoutPayment(LOOKUP_SESSION_ID);
  expect(result, label).toStrictEqual({ ...FOUND, ...expected });
  expect(rig.transport, label).toHaveBeenCalledTimes(1);
  expect(rig.log.records, label).toHaveLength(1);
  expect(rig.log.of(PROVIDER_CALL)[0], label).toMatchObject({
    level: "INFO",
    result: "SUCCESS",
    failure_class: "SUCCESS",
    provider: "STRIPE",
    is_retry: false,
  });
  expectNoPersonalData(result, rig.log.lines, label);
}

/** A response that cannot be trusted: a failed lookup, one call, one WARN STRIPE_INVALID_RESPONSE provider_call. */
async function expectInvalid(overrides: SessionOverrides, label: string): Promise<void> {
  const rig = answering(overrides);
  const result = await rig.lookup.checkoutPayment(LOOKUP_SESSION_ID);
  expect(result, label).toStrictEqual(TEMPORARY);
  expect(rig.transport, label).toHaveBeenCalledTimes(1);
  expect(rig.log.records, label).toHaveLength(1);
  expect(rig.log.of(PROVIDER_CALL)[0], label).toMatchObject({
    level: "WARN",
    result: "FAILED",
    failure_class: "TEMPORARY_FAILURE",
    error_code: "STRIPE_INVALID_RESPONSE",
  });
  expectNoPersonalData(result, rig.log.lines, label);
}

describe("TC-PAY-CFM-015-002 the Webhook's confirmation lookup returns only the values confirmation needs (PAY-CFM-015, REL-PAY-018, OBS-PAY-002, OBS-PAY-010)", () => {
  it("TC-PAY-CFM-015-002 reads the Session once with payment_intent.latest_charge expanded and returns the values, without personal data, card or Session URL", async () => {
    const rig = answering();
    const result = await rig.lookup.checkoutPayment(LOOKUP_SESSION_ID);
    expect(result).toStrictEqual(FOUND);
    expect(rig.transport).toHaveBeenCalledTimes(1);
    const [url, init] = rig.transport.mock.calls[0] ?? [];
    const request = new URL(String(url));
    expect(init?.method ?? "GET").toBe("GET");
    expect(request.pathname).toBe(`/v1/checkout/sessions/${LOOKUP_SESSION_ID}`);
    expect([...request.searchParams].filter(([key]) => key.startsWith("expand"))).toEqual([
      [expect.stringContaining("expand"), "payment_intent.latest_charge"],
    ]);
    expect(rig.log.of(PROVIDER_CALL)).toHaveLength(1);
    expectNoPersonalData(result, rig.log.lines, "paid");
  });

  it("TC-PAY-CFM-015-002 an open, unpaid Session without a PaymentIntent is returned as it is, without its URL", async () => {
    await expectFound(
      { session: { status: "open", payment_status: "unpaid", payment_intent: null } },
      { status: "open", paymentStatus: "unpaid", payment: null },
      "open unpaid",
    );
    await expectFound(
      { session: { status: "expired", payment_status: "unpaid", payment_intent: null } },
      { status: "expired", paymentStatus: "unpaid", payment: null },
      "expired unpaid",
    );
    await expectFound(
      { session: { payment_status: "no_payment_required", payment_intent: null } },
      { paymentStatus: "no_payment_required", payment: null },
      "no payment required",
    );
    await expectFound({ session: { status: null } }, { status: null }, "status null");
  });

  it("TC-PAY-CFM-015-002 a mode other than payment, a null amount or currency and missing correlation values are returned, not failed", async () => {
    await expectFound({ session: { mode: "setup" } }, { mode: "setup" }, "mode setup");
    await expectFound(
      { session: { mode: "subscription" } },
      { mode: "subscription" },
      "mode subscription",
    );
    await expectFound({ session: { amount_total: null } }, { amountTotal: null }, "amount null");
    await expectFound({ session: { amount_total: 1 } }, { amountTotal: 1 }, "another amount");
    await expectFound({ session: { currency: null } }, { currency: null }, "currency null");
    await expectFound({ session: { currency: "usd" } }, { currency: "USD" }, "another currency");
    for (const value of [null, undefined]) {
      const kind = value === null ? "null" : "absent";
      await expectFound(
        { session: { client_reference_id: value } },
        { clientReferenceId: null },
        `client_reference_id ${kind}`,
      );
      await expectFound(
        { session: { metadata: value } },
        { orderRef: null, checkoutAttemptRef: null },
        `metadata ${kind}`,
      );
    }
    await expectFound(
      { session: { metadata: { checkout_attempt_ref: LOOKUP_ATTEMPT_REF } } },
      { orderRef: null },
      "order_ref absent",
    );
    await expectFound(
      { session: { metadata: { order_ref: LOOKUP_ORDER_REF, checkout_attempt_ref: null } } },
      { checkoutAttemptRef: null },
      "checkout_attempt_ref null",
    );
    await expectFound(
      { session: { client_reference_id: "other-reference" } },
      { clientReferenceId: "other-reference" },
      "another client_reference_id",
    );
  });

  const UNTRUSTED: readonly (readonly [string, Record<string, unknown>])[] = [
    ["another Session ID", { id: "cs_test_other0001" }],
    ["no Session ID", { id: undefined }],
    ["an unknown status", { status: "synthetic_unknown" }],
    ["a status that is a number", { status: 1 }],
    ["an unknown payment_status", { payment_status: "synthetic_unknown" }],
    ["no payment_status", { payment_status: undefined }],
    ["a mode that is null", { mode: null }],
    ["a mode that is absent", { mode: undefined }],
    ["a mode that is a number", { mode: 1 }],
    ["an amount_total that is a string", { amount_total: "3000" }],
    ["an amount_total with a fraction", { amount_total: 3000.5 }],
    // Null is a value the caller judges; an absent key is not an answer.
    ["an amount_total that is absent", { amount_total: undefined }],
    ["a currency that is absent", { currency: undefined }],
    ["a status that is absent", { status: undefined }],
    ["a currency that is a number", { currency: 392 }],
    ["a client_reference_id that is a number", { client_reference_id: 1 }],
    ["metadata that is a string", { metadata: "synthetic" }],
    ["a metadata order_ref that is a number", { metadata: { order_ref: 1 } }],
    [
      "a metadata checkout_attempt_ref that is an object",
      { metadata: { order_ref: LOOKUP_ORDER_REF, checkout_attempt_ref: {} } },
    ],
  ];
  it.each(UNTRUSTED)("TC-PAY-CFM-015-002 %s is a failed lookup", async (name, session) => {
    await expectInvalid({ session }, name);
  });

  const NO_PAYMENT: readonly (readonly [string, SessionOverrides])[] = [
    ["a null PaymentIntent", { session: { payment_intent: null } }],
    ["an absent PaymentIntent", { session: { payment_intent: undefined } }],
    [
      "a PaymentIntent that is not expanded",
      { session: { payment_intent: LOOKUP_PAYMENT_INTENT_ID } },
    ],
    ["a PaymentIntent that is processing", { intent: { status: "processing" } }],
    [
      "a PaymentIntent that needs a payment method",
      { intent: { status: "requires_payment_method" } },
    ],
    ["a PaymentIntent without a status", { intent: { status: undefined } }],
    ["a PaymentIntent ID of another form", { intent: { id: "synthetic0001" } }],
    ["a PaymentIntent without an ID", { intent: { id: undefined } }],
    ["a null latest_charge", { intent: { latest_charge: null } }],
    ["an absent latest_charge", { intent: { latest_charge: undefined } }],
    ["a latest_charge that is not expanded", { intent: { latest_charge: LOOKUP_CHARGE_ID } }],
    ["a Charge that is pending", { charge: { status: "pending" } }],
    ["a Charge that failed", { charge: { status: "failed" } }],
    ["a Charge without a status", { charge: { status: undefined } }],
    ["a PaymentIntent ID that is too long", { intent: { id: `pi_${"a".repeat(251)}` } }],
    ["a Charge ID that is too long", { charge: { id: `ch_${"a".repeat(251)}` } }],
    ["a Charge ID of another form", { charge: { id: "py_synthetic0001" } }],
    ["a Charge without an ID", { charge: { id: undefined } }],
    ["a Charge without created", { charge: { created: undefined } }],
    ["a created that is a string", { charge: { created: String(LOOKUP_CHARGE_CREATED) } }],
    ["a created with a fraction", { charge: { created: LOOKUP_CHARGE_CREATED + 0.5 } }],
    ["a negative created", { charge: { created: -1 } }],
    ["a created after the year 9999", { charge: { created: 253_402_300_800 } }],
    ["a created that is no date", { charge: { created: 1e15 } }],
    ["a Receipt URL that is a number", { charge: { receipt_url: 1 } }],
  ];
  it.each(NO_PAYMENT)(
    "TC-PAY-CFM-015-002 %s leaves the lookup successful with payment null",
    async (name, overrides) => {
      await expectFound(overrides, { payment: null }, name);
    },
  );

  it("TC-PAY-CFM-015-002 a Charge without a Receipt URL is still a payment, with receiptUrl null", async () => {
    for (const receipt_url of [null, undefined, ""])
      await expectFound(
        { charge: { receipt_url } },
        { payment: { ...PAYMENT, receiptUrl: null } },
        `receipt_url ${JSON.stringify(receipt_url)}`,
      );
  });

  it.each([
    { status: 404, kind: "BLOCKED", error_code: "STRIPE_REQUEST_REJECTED" },
    { status: 401, kind: "BLOCKED", error_code: "STRIPE_AUTHENTICATION_FAILED" },
    { status: 429, kind: "TEMPORARY_FAILURE", error_code: "STRIPE_RATE_LIMITED" },
    { status: 503, kind: "TEMPORARY_FAILURE", error_code: "STRIPE_SERVER_ERROR" },
  ])(
    "TC-PAY-CFM-015-002 a Stripe $status is classified as the Checkout lookup classifies it, with one call and no retry",
    async ({ status, kind, error_code }) => {
      const rig = rigFor(() =>
        Response.json({ error: { type: "api_error", message: "buyer@example.com" } }, { status }),
      );
      const result = await rig.lookup.checkoutPayment(LOOKUP_SESSION_ID);
      expect(result).toStrictEqual({ kind });
      expect(rig.transport).toHaveBeenCalledTimes(1);
      expect(rig.log.records).toHaveLength(1);
      expect(rig.log.of(PROVIDER_CALL)[0]).toMatchObject({ result: "FAILED", error_code });
      expectNoPersonalData(result, rig.log.lines, String(status));
    },
  );

  it("TC-PAY-CFM-015-002 an ID that is not a Checkout Session ID is never sent", async () => {
    for (const id of ["../../emails", "pi_synthetic0001", ""]) {
      const rig = answering();
      expect(await rig.lookup.checkoutPayment(id), id).toStrictEqual({ kind: "BLOCKED" });
      expect(rig.transport, id).not.toHaveBeenCalled();
      expect(rig.log.records, id).toEqual([]);
    }
  });

  it("TC-PAY-CFM-015-002 the provider_call carries the calling request and Operation", async () => {
    const rig = answering();
    const ids = {
      request_id: SYNTHETIC_REQUEST_ID,
      operation_id: "API-WHK-001",
      operation_execution_id: SYNTHETIC_EXECUTION_ID,
    };
    await withLogCorrelation(
      () => ids,
      () => rig.lookup.checkoutPayment(LOOKUP_SESSION_ID),
    );
    expect(rig.log.of(PROVIDER_CALL)).toHaveLength(1);
    expect(rig.log.of(PROVIDER_CALL)[0]).toMatchObject(ids);
  });

  it("TC-PAY-CFM-015-002 a failing logger changes no answer", async () => {
    const transport = (async () => Response.json(paidSession())) as typeof fetch;
    const loggers: StripeLogger[] = [
      createStripeLogRig({ throwAlways: true }).logger,
      refusingLogger,
    ];
    for (const logger of loggers) {
      const lookup = createStripeCheckoutPaymentLookup(SYNTHETIC_API_KEY, logger, transport);
      expect(await lookup.checkoutPayment(LOOKUP_SESSION_ID)).toStrictEqual(FOUND);
    }
  });

  it("TC-PAY-CFM-015-002 with no time left or an aborted signal nothing is sent", async () => {
    const aborted = new AbortController();
    aborted.abort();
    for (const options of [
      { deadlineAt: performance.now() - 1 },
      { deadlineAt: Number.NaN },
      { signal: aborted.signal },
      { signal: {} as AbortSignal },
    ]) {
      const rig = answering();
      expect(await rig.lookup.checkoutPayment(LOOKUP_SESSION_ID, options)).toStrictEqual(TEMPORARY);
      expect(rig.transport).not.toHaveBeenCalled();
      expect(rig.log.records).toEqual([]);
    }
  });

  it("TC-PAY-CFM-015-002 a call that outlives deadlineAt is given up at the deadline, well before the 10 second request limit", async () => {
    const rig = rigFor(() => new Promise<Response>(() => {}));
    const started = performance.now();
    const result = await rig.lookup.checkoutPayment(LOOKUP_SESSION_ID, {
      deadlineAt: started + 200,
    });
    expect(result).toStrictEqual(TEMPORARY);
    expect(performance.now() - started).toBeLessThan(4_000);
    expect(rig.transport).toHaveBeenCalledTimes(1);
    expect(rig.log.of(PROVIDER_CALL)).toHaveLength(1);
    expect(rig.log.of(PROVIDER_CALL)[0]).toMatchObject({ error_code: "STRIPE_TIMEOUT" });
    expect(rig.log.of(TIMEOUT_EVENT)).toHaveLength(1);
  });

  it("TC-PAY-CFM-015-002 an abort ends a call in flight", async () => {
    const controller = new AbortController();
    const rig = rigFor(() => {
      queueMicrotask(() => controller.abort());
      return new Promise<Response>(() => {});
    });
    expect(
      await rig.lookup.checkoutPayment(LOOKUP_SESSION_ID, { signal: controller.signal }),
    ).toStrictEqual(TEMPORARY);
    expect(rig.transport).toHaveBeenCalledTimes(1);
    expect(rig.log.of(PROVIDER_CALL)).toHaveLength(1);
  });

  it("TC-PAY-CFM-015-002 the existing Checkout lookup is unchanged: no expansion and the same four values", async () => {
    const transport = vi.fn(async (_url: string | URL | Request) => Response.json(paidSession()));
    const lookup = createStripeLookup(SYNTHETIC_API_KEY, undefined, transport as typeof fetch);
    expect(await lookup.checkout(LOOKUP_SESSION_ID)).toStrictEqual({
      kind: "FOUND",
      id: LOOKUP_SESSION_ID,
      status: "complete",
      paymentStatus: "paid",
      url: null,
    });
    expect(String(transport.mock.calls[0]?.[0])).not.toContain("expand");
  });
});
