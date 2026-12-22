// PR-L1-3a security: the amount authority and the Stripe params allow-list (SEC-PAY-003, PAY-ORD-005..007,
// SPEC-070 §8/§10) and log redaction (OBS-PAY-002, OBS-LOG-004, SPEC-160 §11).
import type { CheckoutSessionRequest } from "@off-r39x/application";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ATTEMPT_REF,
  BUSINESS_CAUSE_REF,
  CANCEL_URL,
  createHarness,
  EXPIRES_AT,
  IDEMPOTENCY_KEY,
  ORDER_REF,
  run,
  SUCCESS_URL,
  SYNTHETIC_SECRET,
  validRequest,
} from "../harness/providers/stripe-checkout-support.ts";

beforeEach(() => {
  vi.useFakeTimers({
    now: 0,
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
});
afterEach(() => {
  vi.useRealTimers();
});

type Mutable = ReturnType<typeof validRequest>;
const asRequest = (value: unknown): CheckoutSessionRequest => value as CheckoutSessionRequest;

describe("PR-L1-3a Checkout Session params", () => {
  it("TC-SEC-PAY-003-001 sends exactly the allow-listed params, all derived from the request", async () => {
    const harness = createHarness();
    const request = validRequest();
    const { result } = await run(vi, harness, request);
    expect(result).toMatchObject({
      kind: "SUCCEEDED",
      currency: "JPY",
      amountTotal: 7500,
      livemode: false,
      invocations: 1,
    });
    expect(harness.double.requests).toHaveLength(1);
    const sent = harness.double.requests[0];
    expect(sent?.idempotencyKey).toBe(IDEMPOTENCY_KEY);
    expect(sent?.authorization).toBe("test");
    expect(Object.keys(sent?.form ?? {}).sort()).toEqual(
      [
        "mode",
        "allowed_payment_method_types[0]",
        "adaptive_pricing[enabled]",
        "line_items[0][quantity]",
        "line_items[0][price_data][currency]",
        "line_items[0][price_data][unit_amount]",
        "line_items[0][price_data][product_data][name]",
        "line_items[1][quantity]",
        "line_items[1][price_data][currency]",
        "line_items[1][price_data][unit_amount]",
        "line_items[1][price_data][product_data][name]",
        "expires_at",
        "success_url",
        "cancel_url",
        "client_reference_id",
        "metadata[order_ref]",
        "metadata[checkout_attempt_ref]",
      ].sort(),
    );
    expect(sent?.form).toEqual({
      mode: "payment",
      "allowed_payment_method_types[0]": "card",
      // Adaptive Pricing would charge some buyers in a local currency the Order Snapshot never priced.
      "adaptive_pricing[enabled]": "false",
      "line_items[0][quantity]": "2",
      "line_items[0][price_data][currency]": "jpy",
      "line_items[0][price_data][unit_amount]": "3000",
      "line_items[0][price_data][product_data][name]": "Synthetic Ticket Alpha",
      "line_items[1][quantity]": "1",
      "line_items[1][price_data][currency]": "jpy",
      "line_items[1][price_data][unit_amount]": "1500",
      "line_items[1][price_data][product_data][name]": "Synthetic Goods Beta",
      expires_at: String(EXPIRES_AT),
      success_url: SUCCESS_URL,
      cancel_url: CANCEL_URL,
      client_reference_id: ORDER_REF,
      "metadata[order_ref]": ORDER_REF,
      "metadata[checkout_attempt_ref]": ATTEMPT_REF,
    });
  });
});

describe("PR-L1-3a input validation", () => {
  const cases: [string, (r: Mutable) => unknown, ("live" | "test")?][] = [
    ["unitAmount 1.5", (r) => with0(r, { unitAmount: 1.5 })],
    ["unitAmount -1", (r) => with0(r, { unitAmount: -1 })],
    // The next two stay refused, now also as amounts above BR-SAL-011 (TC-BR-SAL-011-002 holds the limit's own boundary).
    ["unitAmount above MAX_SAFE_INTEGER", (r) => with0(r, { unitAmount: 2 ** 53 })],
    ["unitAmount NaN", (r) => with0(r, { unitAmount: Number.NaN })],
    ["unitAmount as a string", (r) => with0(r, { unitAmount: "3000" })],
    ["quantity 0", (r) => with0(r, { quantity: 0 })],
    ["quantity 1.5", (r) => with0(r, { quantity: 1.5 })],
    ["quantity as a string", (r) => with0(r, { quantity: "2" })],
    [
      "total overflows the safe integer range",
      (r) => with0(r, { unitAmount: 2 ** 52, quantity: 4 }),
    ],
    ["currency lower case", (r) => ({ ...r, currency: "jpy" })],
    ["currency two letters", (r) => ({ ...r, currency: "JP" })],
    ["currency four letters", (r) => ({ ...r, currency: "JPYY" })],
    ["no line items", (r) => ({ ...r, lineItems: [] })],
    [
      "101 line items",
      (r) => ({
        ...r,
        lineItems: Array.from({ length: 101 }, () => ({ name: "A", unitAmount: 1, quantity: 1 })),
      }),
    ],
    ["name empty", (r) => with0(r, { name: "" })],
    ["name blank", (r) => with0(r, { name: "   " })],
    ["name with a control character", (r) => with0(r, { name: "Bad\u0007Name" })],
    ["name with a newline", (r) => with0(r, { name: "Bad\nName" })],
    // UCR-030-005 (SPEC-030 BR-SAL-010, SPEC-070 section 8): the limit is 200 Unicode code points, not 250 UTF-16 units.
    ["name 201 characters (code points)", (r) => with0(r, { name: "あ".repeat(201) })],
    ["name not a string", (r) => with0(r, { name: 7 })],
    ["orderRef not a UUID", (r) => ({ ...r, orderRef: "order-1" })],
    ["attemptRef not a UUID", (r) => ({ ...r, attemptRef: "not-a-uuid" })],
    ["idempotencyKey empty", (r) => ({ ...r, idempotencyKey: "" })],
    ["idempotencyKey 256 characters", (r) => ({ ...r, idempotencyKey: "k".repeat(256) })],
    ["idempotencyKey with a space", (r) => ({ ...r, idempotencyKey: "has space" })],
    ["idempotencyKey non-ASCII", (r) => ({ ...r, idempotencyKey: "キー" })],
    ["expiresAt 0", (r) => ({ ...r, expiresAt: 0 })],
    ["expiresAt 1.5", (r) => ({ ...r, expiresAt: 1.5 })],
    ["expiresAt negative", (r) => ({ ...r, expiresAt: -5 })],
    ["successUrl relative", (r) => ({ ...r, successUrl: "/checkout/success" })],
    ["successUrl with userinfo", (r) => ({ ...r, successUrl: "https://u:p@web.example.com/s" })],
    ["successUrl not a URL", (r) => ({ ...r, successUrl: "not a url" })],
    ["successUrl javascript:", (r) => ({ ...r, successUrl: "javascript:alert(1)" })],
    ["cancelUrl http on a public host", (r) => ({ ...r, cancelUrl: "http://web.example.com/c" })],
    ["cancelUrl relative", (r) => ({ ...r, cancelUrl: "cancel" })],
    ["successUrl with CRLF", (r) => ({ ...r, successUrl: "https://web.example.com/success\r\nx" })],
    ["successUrl with a tab", (r) => ({ ...r, successUrl: "https://web.example.com/success\tx" })],
    [
      "successUrl with a newline",
      (r) => ({ ...r, successUrl: "https://web.example.com/success\nx" }),
    ],
    ["cancelUrl with CRLF", (r) => ({ ...r, cancelUrl: "https://web.example.com/cancel\r\nx" })],
    ["cancelUrl with a tab", (r) => ({ ...r, cancelUrl: "https://web.example.com/cancel\tx" })],
    ["cancelUrl with a newline", (r) => ({ ...r, cancelUrl: "https://web.example.com/cancel\nx" })],
    [
      "successUrl http://localhost in live mode",
      (r) => ({ ...r, successUrl: "http://localhost:5173/s" }),
      "live",
    ],
    [
      "cancelUrl http://127.0.0.1 in live mode",
      (r) => ({ ...r, cancelUrl: "http://127.0.0.1:5173/c" }),
      "live",
    ],
    ["line item name with a lone high surrogate", (r) => with0(r, { name: "Ticket \uD800" })],
    ["line item name with a lone low surrogate", (r) => with0(r, { name: "\uDC00 Ticket" })],
    [
      "successUrl with a lone surrogate",
      (r) => ({ ...r, successUrl: "https://web.example.com/s\uD800" }),
    ],
    [
      "cancelUrl with a lone surrogate",
      (r) => ({ ...r, cancelUrl: "https://web.example.com/c\uDFFF" }),
    ],
    ["businessCauseRef that is not a UUID", (r) => ({ ...r, businessCauseRef: "cause-0001" })],
    ["businessCauseRef null", (r) => ({ ...r, businessCauseRef: null })],
    ["businessCauseRef as a number", (r) => ({ ...r, businessCauseRef: 1 })],
    [
      "businessCauseRef with a trailing newline",
      (r) => ({ ...r, businessCauseRef: `${BUSINESS_CAUSE_REF}\n` }),
    ],
    ["extra top-level property", (r) => ({ ...r, customerEmail: "buyer@example.com" })],
    ["extra property allowDiscounts", (r) => ({ ...r, allowPromotionCodes: true })],
    ["line item with an extra currency property", (r) => with0(r, { currency: "USD" })],
    ["line item with an extra property", (r) => with0(r, { discountable: true })],
    ["missing property attemptRef", ({ attemptRef: _a, ...rest }) => rest],
    ["request is null", () => null],
    ["lineItems is not an array", (r) => ({ ...r, lineItems: "none" })],
  ];
  for (const [name, mutate, mode] of cases) {
    it(`TC-SEC-PAY-003-002 rejects ${name} with BLOCKED INPUT_INVALID without calling Stripe`, async () => {
      const harness = createHarness({ expectedMode: mode ?? "test" });
      const request = asRequest(mutate(validRequest()));
      const { result } = await run(vi, harness, request);
      expect(result).toMatchObject({ kind: "BLOCKED", errorCode: "INPUT_INVALID", invocations: 0 });
      expect(harness.transport.calls).toBe(0);
      expect(harness.double.requests).toHaveLength(0);
      expect(harness.double.sessionsCreated).toBe(0);
    });
  }

  it("TC-SEC-PAY-003-002 a hostile getter is treated as invalid input instead of escaping as an exception", async () => {
    const harness = createHarness();
    const request = validRequest();
    Object.defineProperty(request, "currency", {
      enumerable: true,
      get() {
        throw new Error("synthetic getter failure");
      },
    });
    const { result } = await run(vi, harness, asRequest(request));
    expect(result).toMatchObject({ kind: "BLOCKED", errorCode: "INPUT_INVALID", invocations: 0 });
    expect(harness.transport.calls).toBe(0);
  });

  it("TC-SEC-PAY-003-002 accepts the boundary values (zero amount, 200-code-point name of four-byte characters, 100 items, 255-character key, upper-case UUID, loopback http in test mode)", async () => {
    const harness = createHarness();
    const request = validRequest();
    request.idempotencyKey = "k".repeat(255);
    request.orderRef = "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA";
    request.successUrl = "http://localhost:5173/checkout/success";
    request.cancelUrl = "http://127.0.0.1:5173/checkout/cancel";
    request.lineItems = Array.from({ length: 100 }, (_, i) => ({
      // 200 code points of four bytes each (400 UTF-16 units): the UTF-16 length of the old 250 limit would refuse it.
      name: i === 0 ? "\u{1F600}".repeat(200) : `Synthetic item ${i}`,
      unitAmount: i === 0 ? 0 : 1,
      quantity: 1,
    }));
    const { result } = await run(vi, harness, request);
    expect(result).toMatchObject({ kind: "SUCCEEDED", invocations: 1, amountTotal: 99 });
    expect(harness.double.requests[0]?.idempotencyKey).toBe("k".repeat(255));
  });

  it("TC-SEC-PAY-003-002 a valid businessCauseRef is accepted but never reaches Stripe (it is a log reference only)", async () => {
    const harness = createHarness();
    const { result } = await run(vi, harness, {
      ...validRequest(),
      businessCauseRef: BUSINESS_CAUSE_REF,
    });
    expect(result).toMatchObject({ kind: "SUCCEEDED", invocations: 1 });
    const form = harness.double.requests[0]?.form ?? {};
    expect(Object.values(form).some((v) => v.includes(BUSINESS_CAUSE_REF))).toBe(false);
    expect(Object.keys(form).some((k) => k.includes("cause"))).toBe(false);
  });

  it("TC-SEC-PAY-003-002 never trusts the caller for Stripe-side extras: no property outside the request reaches the form", async () => {
    const harness = createHarness();
    const request = validRequest();
    await run(vi, harness, request);
    const keys = Object.keys(harness.double.requests[0]?.form ?? {});
    for (const forbidden of [
      "customer_email",
      "allow_promotion_codes",
      "discounts",
      "payment_intent_data",
      "customer",
      "shipping_address_collection",
      "automatic_tax",
    ]) {
      expect(keys.some((k) => k === forbidden || k.startsWith(`${forbidden}[`))).toBe(false);
    }
  });
});

function with0(request: Mutable, patch: Record<string, unknown>): unknown {
  const first = request.lineItems[0];
  return { ...request, lineItems: [{ ...first, ...patch }, ...request.lineItems.slice(1)] };
}

describe("PR-L1-3a log redaction", () => {
  const LEAK = `Synthetic leak ${IDEMPOTENCY_KEY} ${SYNTHETIC_SECRET} ${SUCCESS_URL} ${CANCEL_URL}`;
  const FORBIDDEN = [
    IDEMPOTENCY_KEY,
    SYNTHETIC_SECRET,
    SUCCESS_URL,
    CANCEL_URL,
    "web.example.com",
    "checkout.stripe.com",
    "cs_test_synthetic",
    "Synthetic Ticket Alpha",
    "Synthetic Goods Beta",
    "Synthetic leak",
    "Synthetic server error",
    "Bearer",
    "provider_idempotency_fp",
  ];
  const parse = (lines: string[]) => lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  const named = (records: Record<string, unknown>[], name: string) =>
    records.filter((r) => r.event_name === name);

  it("TC-OBS-PAY-002-001 a 5xx, a timeout and then a success log one provider_call each and nothing sensitive", async () => {
    const harness = createHarness({ withLogger: true });
    harness.double.inject({ point: "status_5xx", status: 503, message: LEAK }, 1);
    harness.double.inject({ point: "stall_before_processing" }, 1);
    const { result } = await run(vi, harness, validRequest());
    expect(result).toMatchObject({ kind: "SUCCEEDED", invocations: 3 });

    const records = parse(harness.logLines);
    const calls = named(records, "payment.checkout.provider_call");
    expect(calls).toHaveLength(3);
    expect(calls.map((c) => c.attempt_number)).toEqual([1, 2, 3]);
    expect(calls.map((c) => c.is_retry)).toEqual([false, true, true]);
    expect(calls.map((c) => c.failure_class)).toEqual([
      "UNKNOWN_RESULT",
      "UNKNOWN_RESULT",
      "SUCCESS",
    ]);
    expect(calls.map((c) => c.error_code ?? null)).toEqual([
      "STRIPE_SERVER_ERROR",
      "STRIPE_TIMEOUT",
      null,
    ]);
    expect(calls.map((c) => c.result)).toEqual(["PENDING", "PENDING", "SUCCESS"]);
    for (const call of calls) {
      expect(call).toMatchObject({
        provider: "STRIPE",
        target_type: "CHECKOUT_ATTEMPT",
        target_ref: ATTEMPT_REF,
      });
      expect(Number.isInteger(call.duration_ms)).toBe(true);
    }

    const scheduled = named(records, "reliability.retry.scheduled");
    expect(scheduled.map((c) => c.attempt_number)).toEqual([2, 3]);
    expect(scheduled.map((c) => c.error_code)).toEqual(["STRIPE_SERVER_ERROR", "STRIPE_TIMEOUT"]);
    const attempted = named(records, "reliability.retry.attempted");
    expect(attempted.map((c) => c.attempt_number)).toEqual([2, 3]);
    for (const row of attempted) expect(row.is_retry).toBe(true);
    const timeouts = named(records, "reliability.timeout.occurred");
    expect(timeouts).toHaveLength(1);
    expect(timeouts[0]).toMatchObject({ provider: "STRIPE", failure_class: "UNKNOWN_RESULT" });
    expect(timeouts[0]?.duration_ms as number).toBeGreaterThanOrEqual(10000);
    expect(named(records, "reliability.retry.exhausted")).toHaveLength(0);

    const text = harness.logLines.join("\n");
    for (const value of FORBIDDEN) expect(text).not.toContain(value);
  });

  it("TC-OBS-PAY-002-001 a businessCauseRef is logged as business_cause_ref on retry.scheduled and every other provider event", async () => {
    const harness = createHarness({ withLogger: true });
    harness.double.inject({ point: "status_5xx", status: 503, message: LEAK }, 1);
    harness.double.inject({ point: "stall_before_processing" }, 1);
    const { result } = await run(vi, harness, {
      ...validRequest(),
      businessCauseRef: BUSINESS_CAUSE_REF,
    });
    expect(result).toMatchObject({ kind: "SUCCEEDED", invocations: 3 });
    const records = parse(harness.logLines);
    expect(named(records, "reliability.retry.scheduled")).toHaveLength(2);
    expect(named(records, "reliability.timeout.occurred")).toHaveLength(1);
    expect(records.length).toBeGreaterThanOrEqual(8);
    for (const record of records) expect(record.business_cause_ref).toBe(BUSINESS_CAUSE_REF);
  });

  it("TC-OBS-PAY-002-001 retry.exhausted carries business_cause_ref, and an upper-case reference is logged in lower case", async () => {
    const harness = createHarness({ withLogger: true });
    harness.double.inject({ point: "status_5xx", status: 500, message: LEAK }, "always");
    const { result } = await run(vi, harness, {
      ...validRequest(),
      businessCauseRef: BUSINESS_CAUSE_REF.toUpperCase(),
    });
    expect(result).toMatchObject({ kind: "UNKNOWN_RESULT", invocations: 5 });
    const records = parse(harness.logLines);
    expect(named(records, "reliability.retry.exhausted")).toHaveLength(1);
    for (const record of records) expect(record.business_cause_ref).toBe(BUSINESS_CAUSE_REF);
    expect(harness.logLines.join("\n")).not.toContain(BUSINESS_CAUSE_REF.toUpperCase());
  });

  it("TC-OBS-PAY-002-001 without a businessCauseRef, retry.scheduled records business_cause_ref as null", async () => {
    const harness = createHarness({ withLogger: true });
    harness.double.inject({ point: "status_5xx", status: 503, message: LEAK }, 1);
    const { result } = await run(vi, harness, validRequest());
    expect(result).toMatchObject({ kind: "SUCCEEDED", invocations: 2 });
    const scheduled = named(parse(harness.logLines), "reliability.retry.scheduled");
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]).toHaveProperty("business_cause_ref", null);
  });

  it("TC-OBS-PAY-002-001 an upper-case attemptRef is logged as a lower-case target_ref", async () => {
    const harness = createHarness({ withLogger: true });
    const request = validRequest();
    request.attemptRef = "22222222-2222-4222-8222-22222222222A";
    const { result } = await run(vi, harness, asRequest(request));
    expect(result.kind).toBe("SUCCEEDED");
    const calls = named(parse(harness.logLines), "payment.checkout.provider_call");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.target_ref).toBe("22222222-2222-4222-8222-22222222222a");
    expect(harness.logLines.join(" ")).not.toContain("22222222222A");
  });

  it("TC-OBS-PAY-002-001 a definitive 400 whose message embeds the key, the secret and the URLs logs a bounded error code only", async () => {
    const harness = createHarness({ withLogger: true });
    harness.double.inject({ point: "definitive_4xx", status: 400, message: LEAK }, "always");
    const { result } = await run(vi, harness, validRequest());
    expect(result).toMatchObject({ kind: "BLOCKED", errorCode: "STRIPE_REQUEST_REJECTED" });
    const records = parse(harness.logLines);
    const calls = named(records, "payment.checkout.provider_call");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      attempt_number: 1,
      is_retry: false,
      level: "WARN",
      result: "FAILED",
      failure_class: "PERMANENT_FAILURE",
      error_code: "STRIPE_REQUEST_REJECTED",
      target_type: "CHECKOUT_ATTEMPT",
      target_ref: ATTEMPT_REF,
    });
    expect(named(records, "reliability.retry.scheduled")).toHaveLength(0);
    const text = harness.logLines.join("\n");
    for (const value of FORBIDDEN) expect(text).not.toContain(value);
  });

  it("TC-OBS-PAY-002-001 exhausting five 5xx invocations logs retry.exhausted once with the last attempt number and the final classification", async () => {
    const harness = createHarness({ withLogger: true });
    harness.double.inject({ point: "status_5xx", status: 500, message: LEAK }, "always");
    const { result } = await run(vi, harness, validRequest());
    expect(result).toMatchObject({ kind: "UNKNOWN_RESULT", invocations: 5 });
    const records = parse(harness.logLines);
    expect(named(records, "payment.checkout.provider_call")).toHaveLength(5);
    expect(named(records, "reliability.retry.scheduled")).toHaveLength(4);
    expect(named(records, "reliability.retry.attempted")).toHaveLength(4);
    const exhausted = named(records, "reliability.retry.exhausted");
    expect(exhausted).toHaveLength(1);
    expect(exhausted[0]).toMatchObject({ attempt_number: 5, failure_class: "UNKNOWN_RESULT" });
    const text = harness.logLines.join("\n");
    for (const value of FORBIDDEN) expect(text).not.toContain(value);
  });

  it("TC-OBS-PAY-002-001 a logger that throws never changes the classification", async () => {
    const harness = createHarness();
    const logger = {
      log() {
        throw new Error("synthetic logger failure");
      },
    };
    const { createStripeCheckoutCreator } = await import(
      "../../packages/providers/stripe/src/index.ts"
    );
    const creator = createStripeCheckoutCreator(
      SYNTHETIC_SECRET,
      "test",
      logger,
      harness.double.asFetch(),
      { now: () => Date.now(), random: () => 0 },
    );
    const result = await creator.createCheckoutSession(validRequest());
    expect(result).toMatchObject({ kind: "SUCCEEDED", invocations: 1 });
  });
});
