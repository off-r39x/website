// G9 provider contract smoke for PR-L1-4c-1 (manual; AI sessions never receive the key). Run by the repository owner, before the
// Stripe Webhook endpoint is registered, as for l1-3a-stripe-checkout.test.ts:
//   $env:PROVIDER_CONTRACT_STRIPE_SECRET_KEY = Read-Host -Prompt "sk_test key" -MaskInput
//   pnpm test:provider-contract
// A dedicated test-mode Sandbox key only. A missing or non-test key FAILS (never skips); the value is never printed. NOT EXECUTED by
// AI sessions or CI: the double of TC-PAY-CFM-015-002 cannot show the form of the real expanded answer (SPEC-070 PAY-CFM-015).
// A hosted Checkout Session can only be paid in a browser, so the two halves are measured apart: (1) the real Session through the
// production lookup, open and unpaid, and (2) a real succeeded PaymentIntent with latest_charge expanded, read by the production
// reader in the place of that Session's payment_intent. A Session paid in a browser is part of the Webhook check of the
// environment (PR-L1-4c-4). Booleans and classes only reach an assertion, so a failure never prints an ID, a URL or a key.
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { checkoutPaymentOf } from "../../packages/providers/stripe/src/checkout-payment.ts";
import { client } from "../../packages/providers/stripe/src/client.ts";
import {
  createStripeCheckoutCreator,
  createStripeCheckoutPaymentLookup,
} from "../../packages/providers/stripe/src/index.ts";

const KEY_VARIABLE = "PROVIDER_CONTRACT_STRIPE_SECRET_KEY";

function requireTestKey(): string {
  const value = process.env[KEY_VARIABLE];
  if (typeof value !== "string" || !value.startsWith("sk_test_")) {
    throw new Error(`${KEY_VARIABLE} must be set to a Stripe test-mode secret key (sk_test_...)`);
  }
  return value;
}

it("TC-INF-PRV-002-004 the confirmation lookup reads a real test-mode Session with its correlation values, and a real succeeded PaymentIntent with latest_charge expanded is read as a proven payment (PAY-CFM-015, REL-PAY-018)", async () => {
  const key = requireTestKey();
  const orderRef = randomUUID();
  const attemptRef = randomUUID();
  const created = await createStripeCheckoutCreator(key, "test").createCheckoutSession({
    idempotencyKey: `l1-4c-contract-${randomUUID()}`,
    orderRef,
    attemptRef,
    currency: "JPY",
    lineItems: [{ name: "Provider contract item", unitAmount: 1000, quantity: 1 }],
    expiresAt: Math.floor(Date.now() / 1000) + 30 * 60 + 60,
    successUrl: "https://web.example.com/checkout/success",
    cancelUrl: "https://web.example.com/checkout/cancel",
  });
  expect(created.kind).toBe("SUCCEEDED");
  if (created.kind !== "SUCCEEDED") return;

  const read = await createStripeCheckoutPaymentLookup(key).checkoutPayment(created.sessionId);
  expect(read.kind).toBe("FOUND");
  if (read.kind !== "FOUND") return;
  expect({
    status: read.status,
    paymentStatus: read.paymentStatus,
    mode: read.mode,
    amountTotal: read.amountTotal,
    currency: read.currency,
    clientReference: read.clientReferenceId === orderRef,
    orderRef: read.orderRef === orderRef,
    attemptRef: read.checkoutAttemptRef === attemptRef,
    unproven: read.payment === null,
  }).toEqual({
    status: "open",
    paymentStatus: "unpaid",
    mode: "payment",
    amountTotal: 1000,
    currency: "JPY",
    clientReference: true,
    orderRef: true,
    attemptRef: true,
    unproven: true,
  });

  const sdk = client(key);
  const intent = await sdk.paymentIntents
    .create(
      {
        amount: 1000,
        currency: "jpy",
        confirm: true,
        payment_method: "pm_card_visa",
        automatic_payment_methods: { enabled: true, allow_redirects: "never" },
        expand: ["latest_charge"],
      },
      { idempotencyKey: `l1-4c-contract-${randomUUID()}` },
    )
    .catch(() => null);
  const session = await sdk.checkout.sessions.retrieve(created.sessionId).catch(() => null);
  const payment = checkoutPaymentOf(created.sessionId, {
    ...session,
    payment_intent: intent,
  })?.payment;
  expect({
    proven: payment != null,
    sameIntent: payment != null && payment.paymentIntentId === intent?.id,
    recent: payment != null && Math.abs(Date.now() - payment.chargeCreatedAt.getTime()) < 600_000,
    receiptUrl: payment?.receiptUrl?.startsWith("https://") === true,
  }).toEqual({ proven: true, sameIntent: true, recent: true, receiptUrl: true });
});
