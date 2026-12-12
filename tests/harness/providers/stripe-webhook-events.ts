// PR-L1-4a fixtures: synthetic Stripe Events and their signatures for the Webhook intake tests (SPEC-070 section 17,
// SPEC-110 section 32, SPEC-100 section 22, SEC-PII-007). Test only; nothing here is reachable from production code.
// Every value is synthetic: secrets are obvious dummies, mail addresses use the reserved example.com, addresses are
// plainly fictional, the card is last4 "0000" and brand "synthetic". Nothing is a real Stripe object.
import { createHash } from "node:crypto";
import { signedHeader } from "./stripe-log-rig.ts";

export const WEBHOOK_SECRET_CURRENT = "whsec_synthetic";
export const WEBHOOK_SECRET_PREVIOUS = "whsec_synthetic_previous";
export const WEBHOOK_SECRET_OTHER = "whsec_other";
/** The Test Clock instant of the PR-L1-4a cases: 2030-01-01T00:00:00Z in epoch seconds. */
export const TEST_NOW = 1_893_456_000;
export const TEST_EVENT_ID = "evt_synthetic_l14a_0001";
export const TEST_SESSION_ID = "cs_test_synthetic0001";
/** Marker values that must never reach a log, a response or a table (DEV-API-009, SEC-PII-007). */
export const RAW_MARKERS = [
  "buyer@example.com",
  "Synthetic Buyer",
  "1-2-3 Synthetic",
  "999-0001",
  "order_ref_synthetic0001",
  "https://checkout.stripe.test/c/pay/synthetic",
] as const;

/** A `checkout.session.completed` shaped Event that carries personal data, a card and metadata on purpose. */
export function checkoutCompletedEvent(
  overrides: Record<string, unknown> = {},
  object: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: TEST_EVENT_ID,
    object: "event",
    api_version: "2030-01-01.synthetic",
    created: TEST_NOW - 5,
    livemode: false,
    type: "checkout.session.completed",
    pending_webhooks: 1,
    request: { id: null, idempotency_key: null },
    data: {
      object: {
        id: TEST_SESSION_ID,
        object: "checkout.session",
        status: "complete",
        payment_status: "paid",
        amount_total: 1000,
        currency: "jpy",
        created: TEST_NOW - 60,
        expires_at: TEST_NOW + 3600,
        payment_intent: "pi_synthetic0001",
        customer: "cus_synthetic0001",
        customer_email: "buyer@example.com",
        client_reference_id: "client_ref_synthetic0001",
        customer_details: {
          email: "buyer@example.com",
          name: "Synthetic Buyer",
          phone: "+0-000-000-0000",
          address: {
            line1: "1-2-3 Synthetic",
            city: "Synthetic City",
            postal_code: "999-0001",
            country: "JP",
          },
        },
        shipping_details: {
          name: "Synthetic Buyer",
          address: { line1: "1-2-3 Synthetic", postal_code: "999-0001", country: "JP" },
        },
        billing_details: { name: "Synthetic Buyer" },
        payment_method_details: { card: { last4: "0000", brand: "synthetic" } },
        metadata: { order_ref: "order_ref_synthetic0001" },
        line_items: { data: [{ description: "Synthetic item", amount_total: 1000 }] },
        url: "https://checkout.stripe.test/c/pay/synthetic",
        receipt_url: "https://pay.stripe.test/receipts/synthetic",
        ...object,
      },
      previous_attributes: { status: "open", metadata: { order_ref: "order_ref_synthetic0001" } },
    },
    ...overrides,
  };
}

/** Indented on purpose, so that a re-serialized body differs from the raw bytes that were signed. */
export const rawOf = (event: unknown): string => JSON.stringify(event, null, 2);

/** A raw body of exactly `bytes` UTF-8 bytes (ASCII padding inside a metadata value). */
export function paddedRaw(
  bytes: number,
  event: Record<string, unknown> = checkoutCompletedEvent(),
) {
  const withPad = (pad: string) => {
    const data = event.data as { object: Record<string, unknown> };
    return rawOf({
      ...event,
      data: { ...data, object: { ...data.object, metadata: { pad } } },
    });
  };
  const base = Buffer.byteLength(withPad(""));
  if (bytes < base) throw new Error("padded body is smaller than the event itself");
  const raw = withPad("x".repeat(bytes - base));
  if (Buffer.byteLength(raw) !== bytes) throw new Error("padding did not reach the exact size");
  return raw;
}

export const sha256Of = (raw: string | Uint8Array): Buffer =>
  createHash("sha256").update(raw).digest();

/** The Stripe-Signature of `raw` signed with `secret` at epoch second `t`. */
export const sign = (raw: string, secret = WEBHOOK_SECRET_CURRENT, t = TEST_NOW): string =>
  signedHeader(raw, secret, t);

/** A header that carries the v1 values of two secrets (the rotation overlap, SPEC-140 section 46.1). */
export function signWithBoth(raw: string, first: string, second: string, t = TEST_NOW): string {
  const v1 = (secret: string) => /v1=([0-9a-f]+)/.exec(signedHeader(raw, secret, t))?.[1];
  return `t=${t},v1=${v1(first)},v1=${v1(second)}`;
}
