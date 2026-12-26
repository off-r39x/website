// G9 provider contract smoke for PR-L1-2e-4 (manual; AI sessions never receive the key). Run by the repository owner, as for
// l1-3a-stripe-checkout.test.ts:
//   $env:PROVIDER_CONTRACT_STRIPE_SECRET_KEY = Read-Host -Prompt "sk_test key" -MaskInput
//   pnpm test:provider-contract
// A dedicated test-mode Sandbox key only. A missing or non-test key FAILS (never skips); the value is never printed. NOT EXECUTED by
// AI sessions or CI: the doubles of TC-REL-PAY-016-001 / 002 / 003 and TC-OBS-PAY-010-201 cannot show what the real Stripe answers
// to an expire request (SPEC-170 §18 "Stripe Checkout Session expire", SPEC-150 REL-PAY-016, SPEC-070 §30). This case measures
// that the real Stripe (1) expires an open Session and shows it expired and unpaid, (2) answers the same Idempotency-Key with the
// first result, (3) refuses to expire a Session that is no longer open under another key with a 4xx, and (4) is closed by the
// production closure as UNPAID_AND_CLOSED. Booleans and classes only reach an assertion, so a failure never prints a Session ID,
// a URL, a key or a Provider message.
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { client } from "../../packages/providers/stripe/src/client.ts";
import {
  createStripeCheckoutCloser,
  createStripeCheckoutCreator,
  createStripeLookup,
} from "../../packages/providers/stripe/src/index.ts";

const KEY_VARIABLE = "PROVIDER_CONTRACT_STRIPE_SECRET_KEY";

function requireTestKey(): string {
  const value = process.env[KEY_VARIABLE];
  if (typeof value !== "string" || !value.startsWith("sk_test_")) {
    throw new Error(`${KEY_VARIABLE} must be set to a Stripe test-mode secret key (sk_test_...)`);
  }
  return value;
}

async function openSession(key: string): Promise<{ sessionId: string; attemptRef: string }> {
  const creator = createStripeCheckoutCreator(key, "test");
  const attemptRef = randomUUID();
  const result = await creator.createCheckoutSession({
    idempotencyKey: `l1-2e4-contract-${randomUUID()}`,
    orderRef: randomUUID(),
    attemptRef,
    currency: "JPY",
    lineItems: [{ name: "Provider contract item", unitAmount: 1000, quantity: 1 }],
    expiresAt: Math.floor(Date.now() / 1000) + 30 * 60 + 60,
    successUrl: "https://web.example.com/checkout/success",
    cancelUrl: "https://web.example.com/checkout/cancel",
  });
  expect(result.kind).toBe("SUCCEEDED");
  if (result.kind !== "SUCCEEDED") throw new Error("Checkout Session creation failed");
  return { sessionId: result.sessionId, attemptRef };
}

/** The status of a failed Stripe call, or null; never the message (it may name the Session ID). */
const statusOf = (error: unknown): number | null =>
  typeof error === "object" &&
  error !== null &&
  typeof (error as { statusCode?: unknown }).statusCode === "number"
    ? (error as { statusCode: number }).statusCode
    : null;

it("TC-INF-PRV-002-003 Stripe test mode expires an open Checkout Session under checkout-expire:<uuid> (the answer is expired and unpaid), answers the same key with the first result, refuses to expire the closed Session under another key with a 4xx, and the closure answers UNPAID_AND_CLOSED (REL-PAY-016, SPEC-070 §30, SPEC-170 §18)", async () => {
  const key = requireTestKey();
  const sdk = client(key);
  const { sessionId, attemptRef } = await openSession(key);
  const idempotencyKey = `checkout-expire:${attemptRef}`;

  const expired = await sdk.checkout.sessions
    .expire(sessionId, undefined, { idempotencyKey })
    .catch(() => null);
  expect({
    answered: expired !== null,
    sameSession: expired?.id === sessionId,
    status: expired?.status,
    paymentStatus: expired?.payment_status,
  }).toEqual({ answered: true, sameSession: true, status: "expired", paymentStatus: "unpaid" });

  // The same key again is answered with the first result (Stripe's stored answer), not refused because the Session is closed.
  const replay = await sdk.checkout.sessions
    .expire(sessionId, undefined, { idempotencyKey })
    .catch(() => null);
  expect({
    answered: replay !== null,
    sameSession: replay?.id === sessionId,
    status: replay?.status,
    paymentStatus: replay?.payment_status,
  }).toEqual({ answered: true, sameSession: true, status: "expired", paymentStatus: "unpaid" });

  // Another key for a Session that is not open is refused with a 4xx (the rule REL-PAY-016 reads as "closed or not ours": it decides by the lookup).
  let refusedStatus: number | null = null;
  await sdk.checkout.sessions
    .expire(sessionId, undefined, { idempotencyKey: `checkout-expire:${randomUUID()}` })
    .catch((error: unknown) => {
      refusedStatus = statusOf(error);
    });
  expect({
    refused4xx: refusedStatus !== null && refusedStatus >= 400 && refusedStatus < 500,
  }).toEqual({ refused4xx: true });

  // The lookup shows it expired and unpaid, and the production closure decides the same, with no further expire.
  const lookup = createStripeLookup(key);
  const read = await lookup.checkout(sessionId);
  expect({
    kind: read.kind,
    status: read.kind === "FOUND" ? read.status : null,
    paymentStatus: read.kind === "FOUND" ? read.paymentStatus : null,
  }).toEqual({ kind: "FOUND", status: "expired", paymentStatus: "unpaid" });
  const closer = createStripeCheckoutCloser(key, lookup);
  const closed = await closer.closeUnpaidCheckout({
    orderRef: randomUUID(),
    checkoutAttemptRef: attemptRef,
    checkoutSessionId: sessionId,
  });
  expect(closed.kind).toBe("UNPAID_AND_CLOSED");
});

it("TC-INF-PRV-002-003 the production closure expires an open Checkout Session itself: UNPAID_AND_CLOSED, and the Session is expired and unpaid at Stripe afterwards", async () => {
  const key = requireTestKey();
  const { sessionId, attemptRef } = await openSession(key);
  const closer = createStripeCheckoutCloser(key, createStripeLookup(key));
  const closed = await closer.closeUnpaidCheckout({
    orderRef: randomUUID(),
    checkoutAttemptRef: attemptRef,
    checkoutSessionId: sessionId,
  });
  expect(closed.kind).toBe("UNPAID_AND_CLOSED");
  const read = await createStripeLookup(key).checkout(sessionId);
  expect({
    kind: read.kind,
    status: read.kind === "FOUND" ? read.status : null,
    paymentStatus: read.kind === "FOUND" ? read.paymentStatus : null,
  }).toEqual({ kind: "FOUND", status: "expired", paymentStatus: "unpaid" });
});
