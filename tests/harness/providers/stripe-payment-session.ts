// PR-L1-4c-1 fixtures: a synthetic answer of `checkout.sessions.retrieve(id, {expand:
// ["payment_intent.latest_charge"]})` for the Webhook's confirmation lookup. Test only; nothing here is reachable from
// production code. Every personal value is synthetic (reserved example.com, plainly fictional address, card last4
// "0000") and is there on purpose: none of it may leave the adapter (OBS-PAY-002).

export const LOOKUP_SESSION_ID = "cs_test_synthetic0001";
export const LOOKUP_ORDER_REF = "00000000-0000-4000-8000-0000000004c1";
export const LOOKUP_ATTEMPT_REF = "00000000-0000-4000-8000-0000000004c2";
export const LOOKUP_PAYMENT_INTENT_ID = "pi_synthetic0001";
export const LOOKUP_CHARGE_ID = "ch_synthetic0001";
export const LOOKUP_CHARGE_CREATED = 1_893_456_000;
export const LOOKUP_RECEIPT_URL = "https://pay.stripe.test/receipts/synthetic";
/** Values that must not be in the returned value or in a log (the Receipt URL is returned, never logged). */
export const LOOKUP_PII_MARKERS = [
  "buyer@example.com",
  "Synthetic Buyer",
  "1-2-3 Synthetic",
  "999-0001",
  "+0-000-000-0000",
  "last4",
  "cus_synthetic0001",
  "pm_synthetic0001",
  "checkout.stripe.test",
  "web.example.test",
  "synthetic_client_value",
] as const;

type Fields = Record<string, unknown>;
/** An override of `undefined` removes the key (JSON drops it). */
export interface SessionOverrides {
  readonly session?: Fields;
  readonly intent?: Fields;
  readonly charge?: Fields;
}

const PERSON = {
  email: "buyer@example.com",
  name: "Synthetic Buyer",
  phone: "+0-000-000-0000",
  address: { line1: "1-2-3 Synthetic", postal_code: "999-0001", country: "JP" },
};

export function paidSession(overrides: SessionOverrides = {}): Fields {
  const charge = {
    id: LOOKUP_CHARGE_ID,
    object: "charge",
    status: "succeeded",
    created: LOOKUP_CHARGE_CREATED,
    receipt_url: LOOKUP_RECEIPT_URL,
    receipt_email: "buyer@example.com",
    billing_details: PERSON,
    customer: "cus_synthetic0001",
    payment_method: "pm_synthetic0001",
    payment_method_details: { card: { last4: "0000", brand: "synthetic" } },
    ...overrides.charge,
  };
  const intent = {
    id: LOOKUP_PAYMENT_INTENT_ID,
    object: "payment_intent",
    status: "succeeded",
    client_secret: "synthetic_client_value",
    receipt_email: "buyer@example.com",
    shipping: PERSON,
    latest_charge: charge,
    ...overrides.intent,
  };
  return {
    id: LOOKUP_SESSION_ID,
    object: "checkout.session",
    status: "complete",
    payment_status: "paid",
    mode: "payment",
    amount_total: 3000,
    currency: "jpy",
    client_reference_id: LOOKUP_ORDER_REF,
    metadata: { order_ref: LOOKUP_ORDER_REF, checkout_attempt_ref: LOOKUP_ATTEMPT_REF },
    customer: "cus_synthetic0001",
    customer_email: "buyer@example.com",
    customer_details: PERSON,
    shipping_details: PERSON,
    url: "https://checkout.stripe.test/c/pay/synthetic",
    success_url: "https://web.example.test/success",
    cancel_url: "https://web.example.test/cancel",
    payment_intent: intent,
    ...overrides.session,
  };
}
