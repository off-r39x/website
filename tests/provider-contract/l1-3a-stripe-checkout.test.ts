// G9 provider contract smoke for PR-L1-3a (manual; AI sessions never receive the key). Run by the repository owner:
//   $env:PROVIDER_CONTRACT_STRIPE_SECRET_KEY = Read-Host -Prompt "sk_test key" -MaskInput
//   pnpm test:provider-contract
// A dedicated test-mode Sandbox key only. A missing or non-test key FAILS (never skips); the value is never printed.
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { client } from "../../packages/providers/stripe/src/client.ts";
import {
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

it("TC-INF-PRV-002-001 creates a test-mode Checkout Session that offers card, reads its URL back with the re-use lookup, replays the same key to the same Session and rejects a changed payload under the same key", async () => {
  const key = requireTestKey();
  const creator = createStripeCheckoutCreator(key, "test");
  const nowSeconds = () => Math.floor(Date.now() / 1000);
  const base = {
    idempotencyKey: `l1-3a-contract-${randomUUID()}`,
    orderRef: randomUUID(),
    attemptRef: randomUUID(),
    currency: "JPY",
    lineItems: [{ name: "Provider contract item", unitAmount: 1000, quantity: 1 }],
    expiresAt: nowSeconds() + 30 * 60 + 60,
    successUrl: "https://web.example.com/checkout/success",
    cancelUrl: "https://web.example.com/checkout/cancel",
  };

  const first = await creator.createCheckoutSession(base);
  expect(first.kind).toBe("SUCCEEDED");
  if (first.kind !== "SUCCEEDED") return;
  expect(first.livemode).toBe(false);
  expect(first.amountTotal).toBe(1000);
  expect(first.currency).toBe("JPY");
  // Stripe drops allowed_payment_method_types this account cannot use; the resolved list must be card alone.
  // A retrieve failure is replaced by a fixed message: the SDK's message may name the Sandbox Session ID.
  const created = await client(key)
    .checkout.sessions.retrieve(first.sessionId)
    .catch(() => {
      throw new Error("Checkout Session retrieve failed");
    });
  expect(created.payment_method_types).toEqual(["card"]);
  // adaptive_pricing.enabled=false was accepted: no buyer is charged in another currency.
  expect(created.adaptive_pricing?.enabled === true).toBe(false);

  // PR-L1-3c (SPEC-110 section 29 step 3): re-using an Active Checkout reads the open Session back with the lookup and
  // returns its url. The real retrieve must give an open Session whose url passes the lookup's Checkout URL rule (the same
  // as a created one) and is the URL the creation returned. Booleans only, so a failure never prints the Session ID or URL.
  const read = await createStripeLookup(key).checkout(first.sessionId);
  expect({
    kind: read.kind,
    open: read.kind === "FOUND" && read.status === "open",
    url: read.kind === "FOUND" && typeof read.url === "string" && read.url.startsWith("https://"),
    sameUrl: read.kind === "FOUND" && read.url === first.url,
  }).toEqual({ kind: "FOUND", open: true, url: true, sameUrl: true });

  const replay = await creator.createCheckoutSession(base);
  expect(replay.kind).toBe("SUCCEEDED");
  // Compare as a boolean so a contract failure never prints the Sandbox Session IDs.
  expect(replay.kind === "SUCCEEDED" && replay.sessionId === first.sessionId).toBe(true);

  const changed = await creator.createCheckoutSession({ ...base, expiresAt: base.expiresAt + 1 });
  // Only these fields reach the assertion, so a wrongly accepted change never prints the Session ID or URL.
  expect({
    kind: changed.kind,
    errorCode: changed.kind === "SUCCEEDED" ? null : changed.errorCode,
    invocations: changed.invocations,
  }).toEqual({
    kind: "UNKNOWN_RESULT",
    errorCode: "STRIPE_IDEMPOTENCY_MISMATCH",
    invocations: 1,
  });

  // OI-3 measurement: is a 29 minute expires_at accepted? Either answer is recorded, neither fails the test.
  const short = await creator.createCheckoutSession({
    ...base,
    idempotencyKey: `l1-3a-contract-${randomUUID()}`,
    attemptRef: randomUUID(),
    expiresAt: nowSeconds() + 29 * 60,
  });
  process.stdout.write(
    `OI-3 29-minute expires_at: kind=${short.kind} errorCode=${"errorCode" in short ? short.errorCode : "none"}
`,
  );
});
