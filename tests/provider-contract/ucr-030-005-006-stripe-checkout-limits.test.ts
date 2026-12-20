// G9 provider contract smoke for UCR-030-005 / UCR-030-006 (manual; AI sessions never receive the key). Run by the
// repository owner, as for l1-3a-stripe-checkout.test.ts:
//   $env:PROVIDER_CONTRACT_STRIPE_SECRET_KEY = Read-Host -Prompt "sk_test key" -MaskInput
//   pnpm test:provider-contract
// A dedicated test-mode Sandbox key only. A missing or non-test key FAILS (never skips); the value is never printed.
// SPEC-070 section 8: the Adapter must not refuse a name that meets BR-SAL-010 or an amount that meets BR-SAL-011. The
// doubles of TC-BR-SAL-010-002 / TC-BR-SAL-011-002 cannot show that Stripe itself accepts the boundary values; this case
// does. If Stripe refuses them, that is a conflict with SPEC-070 section 8 and needs a UCR, not a narrower Adapter.
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { client } from "../../packages/providers/stripe/src/client.ts";
import { createStripeCheckoutCreator } from "../../packages/providers/stripe/src/index.ts";

const KEY_VARIABLE = "PROVIDER_CONTRACT_STRIPE_SECRET_KEY";

function requireTestKey(): string {
  const value = process.env[KEY_VARIABLE];
  if (typeof value !== "string" || !value.startsWith("sk_test_")) {
    throw new Error(`${KEY_VARIABLE} must be set to a Stripe test-mode secret key (sk_test_...)`);
  }
  return value;
}

// 200 Unicode code points (BR-SAL-010 upper bound), 400 UTF-16 code units: supplementary-plane characters with an
// inner space, synthetic text only.
const BOUNDARY_NAME = `${"\u{20BB7}".repeat(99)} ${"\u{1F600}".repeat(100)}`;
const LIMIT = 99_999_999; // BR-SAL-011

it("TC-INF-PRV-002-002 Stripe test mode accepts a line item name of 200 code points (supplementary characters) and a unit price and total of exactly 99,999,999, and keeps the name as sent (BR-SAL-010, BR-SAL-011, SPEC-070 section 8)", async () => {
  expect([...BOUNDARY_NAME].length).toBe(200);
  expect(BOUNDARY_NAME.length).toBe(399);
  const key = requireTestKey();
  const creator = createStripeCheckoutCreator(key, "test");
  const nowSeconds = Math.floor(Date.now() / 1000);
  const result = await creator.createCheckoutSession({
    idempotencyKey: `ucr-030-006-contract-${randomUUID()}`,
    orderRef: randomUUID(),
    attemptRef: randomUUID(),
    currency: "JPY",
    lineItems: [{ name: BOUNDARY_NAME, unitAmount: LIMIT, quantity: 1 }],
    expiresAt: nowSeconds + 30 * 60 + 60,
    successUrl: "https://web.example.com/checkout/success",
    cancelUrl: "https://web.example.com/checkout/cancel",
  });
  // Only these fields reach the assertion, so a failure never prints the Session ID or URL.
  expect({
    kind: result.kind,
    errorCode: result.kind === "SUCCEEDED" ? null : result.errorCode,
    livemode: result.kind === "SUCCEEDED" ? result.livemode : null,
    amountTotal: result.kind === "SUCCEEDED" ? result.amountTotal : null,
    currency: result.kind === "SUCCEEDED" ? result.currency : null,
  }).toEqual({
    kind: "SUCCEEDED",
    errorCode: null,
    livemode: false,
    amountTotal: LIMIT,
    currency: "JPY",
  });
  if (result.kind !== "SUCCEEDED") return;

  // The line item Stripe stored keeps the name, the unit price and the quantity as sent (no truncation or repair).
  const items = await client(key)
    .checkout.sessions.listLineItems(result.sessionId)
    .catch(() => {
      throw new Error("Checkout Session line items retrieve failed");
    });
  expect(items.data.length).toBe(1);
  const [item] = items.data;
  expect({
    nameKept: item?.description === BOUNDARY_NAME,
    unitAmount: item?.price?.unit_amount ?? null,
    quantity: item?.quantity ?? null,
    amountTotal: item?.amount_total ?? null,
  }).toEqual({ nameKept: true, unitAmount: LIMIT, quantity: 1, amountTotal: LIMIT });
});
