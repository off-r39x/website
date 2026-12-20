// PR-L1-4a C1 (unit): the minimal snapshot a verified Stripe Event hands to the Receipt (SPEC-100 section 22 "Payload
// retention decision": only the Event ID and type, the object IDs, the status, the amount, the currency and the provider
// timestamps; SEC-PII-007, PAY-SEC-003, SEC-PAY-002, DEV-API-009). The allowlist is the one of plan 20261212-l1-4a
// (step C4a, confirmed with the user as Q4): every other key is absent by construction, and a value of the wrong type or
// shape is omitted rather than rejected. The snapshot is observed through the verifier, whose result carries `snapshot`,
// `objectId` and `account` (the plan fixes those three names; the helper's own name is not part of this contract).
// The clock is the Test Clock 2030-01-01T00:00:00Z (only Date is faked). Synthetic data only: the personal data in the
// input Event is plainly fictional. Written before the implementation: until the verifier returns the snapshot every case
// fails.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStripeWebhookVerifier } from "../../packages/providers/stripe/src/index.ts";
import { snapshotOfWebhookEvent } from "../../packages/providers/stripe/src/webhook-snapshot.ts";
import { SYNTHETIC_API_KEY } from "../harness/providers/stripe-log-rig.ts";
import {
  checkoutCompletedEvent,
  RAW_MARKERS,
  rawOf,
  sign,
  TEST_EVENT_ID,
  TEST_NOW,
  TEST_SESSION_ID,
  WEBHOOK_SECRET_CURRENT,
} from "../harness/providers/stripe-webhook-events.ts";

const ALLOWLIST = [
  "event_id",
  "event_type",
  "event_created",
  "livemode",
  "object_type",
  "object_id",
  "status",
  "payment_status",
  "amount_total",
  "amount",
  "currency",
  "object_created",
  "expires_at",
  "payment_intent_id",
  "charge_id",
] as const;

/** Names that must not be a key of the snapshot, nor appear anywhere inside it (plan C4a "入れないもの"). */
const EXCLUDED_NAMES = [
  "customer_details",
  "customer_email",
  "customer",
  "shipping_details",
  "shipping",
  "billing_details",
  "billing",
  "payment_method_details",
  "payment_method",
  "metadata",
  "client_reference_id",
  "line_items",
  "url",
  "receipt_url",
  "account",
  "api_version",
  "request",
  "previous_attributes",
  "email",
  "address",
  "phone",
  "last4",
  "card",
  "order_ref",
] as const;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(TEST_NOW * 1000));
});
afterEach(() => {
  vi.useRealTimers();
});

const verifier = createStripeWebhookVerifier(
  SYNTHETIC_API_KEY,
  { current: WEBHOOK_SECRET_CURRENT },
  "test",
);
function verified(raw: string) {
  const result = verifier.verify(Buffer.from(raw), sign(raw));
  expect(
    result,
    "the Event is verified (a shape the snapshot cannot hold is omitted, not refused)",
  ).not.toBeNull();
  return result as NonNullable<typeof result> & Record<string, unknown>;
}
const snapshotOf = (raw: string) => verified(raw).snapshot as unknown as Record<string, unknown>;
const withObject = (object: Record<string, unknown>) => rawOf(checkoutCompletedEvent({}, object));

describe("TC-SEC-PII-007-001 the snapshot of a verified Event is a fixed allowlist of IDs, status, amount, currency and timestamps, and holds no address, card, mail address, metadata or other payload (SEC-PII-007, PAY-SEC-003, SEC-PAY-002, DEV-API-009, SPEC-100 section 22)", () => {
  it("TC-SEC-PII-007-001 a checkout.session.completed Event full of personal data yields exactly the allowlisted items with the Event's values, and objectId and account", () => {
    const result = verified(rawOf(checkoutCompletedEvent()));
    expect(result.snapshot).toEqual({
      event_id: TEST_EVENT_ID,
      event_type: "checkout.session.completed",
      event_created: TEST_NOW - 5,
      livemode: false,
      object_type: "checkout.session",
      object_id: TEST_SESSION_ID,
      status: "complete",
      payment_status: "paid",
      amount_total: 1000,
      currency: "jpy",
      object_created: TEST_NOW - 60,
      expires_at: TEST_NOW + 3600,
      payment_intent_id: "pi_synthetic0001",
    });
    expect(result.objectId).toBe(TEST_SESSION_ID);
    expect(result.account).toBeNull();
    expect(result.secretSlot).toBe("current");
  });

  it("TC-SEC-PII-007-001 no key outside the allowlist, no excluded name and no personal value appears anywhere in the snapshot, whatever the input carries", () => {
    const raw = rawOf(checkoutCompletedEvent({}, { charge: "ch_synthetic0001", amount: 1000 }));
    const snapshot = snapshotOf(raw);
    for (const key of Object.keys(snapshot)) expect(ALLOWLIST).toContain(key);
    const text = JSON.stringify(snapshot);
    for (const name of EXCLUDED_NAMES) expect(text, name).not.toContain(name);
    for (const value of [
      ...RAW_MARKERS,
      "Synthetic",
      "example.com",
      "0000",
      "acct_synthetic0001",
      "cus_synthetic0001",
      "client_ref_synthetic0001",
    ])
      expect(text, value).not.toContain(value);
    // The snapshot is not the body: it is a flat object of scalars.
    for (const value of Object.values(snapshot))
      expect(["string", "number", "boolean"]).toContain(typeof value);
    expect(snapshot.charge_id).toBe("ch_synthetic0001");
    expect(snapshot.amount).toBe(1000);
  });

  it("TC-SEC-PII-007-001 `account` (for the stripe_account_id column) is null for an Event whose account is absent or null and never enters the snapshot; an Event whose account is present, well-formed or not, is refused (SPEC-070 section 8, UCR-070-003 in PR #158, TC-PAY-WHK-003-001)", () => {
    const accountOf = (account: unknown) =>
      verified(rawOf(checkoutCompletedEvent({ account }))).account;
    expect(accountOf(null)).toBeNull();
    expect(verified(rawOf(checkoutCompletedEvent())).account).toBeNull();
    expect(verified(rawOf(checkoutCompletedEvent({ account: null }))).snapshot).not.toHaveProperty(
      "account",
    );
    // This system does not use Stripe Connect: any account but absent or null refuses the Event, so neither a
    // connected account's Event nor a malformed account can look like an Event of this system's own account.
    for (const bad of [
      "acct_synthetic0001",
      "acct_1SyntheticAccount0002",
      "ACCT_x",
      "acct_",
      "synthetic",
      "",
      5,
      {},
      ["acct_x"],
      `acct_${"x".repeat(300)}`,
    ]) {
      const raw = rawOf(checkoutCompletedEvent({ account: bad }));
      expect(verifier.verify(Buffer.from(raw), sign(raw)), JSON.stringify(bad)).toBeNull();
    }
  });

  it("TC-SEC-PII-007-001 charge_id takes a ch_ or py_ ID that is a string, and objectId follows the same type-prefix shape as object_id", () => {
    expect(snapshotOf(withObject({ charge: "ch_synthetic0001" })).charge_id).toBe(
      "ch_synthetic0001",
    );
    expect(snapshotOf(withObject({ charge: "py_synthetic0001" })).charge_id).toBe(
      "py_synthetic0001",
    );
    for (const bad of ["pi_synthetic0001", "xx_1", { id: "ch_synthetic0001" }, 5, null])
      expect(snapshotOf(withObject({ charge: bad })), JSON.stringify(bad)).not.toHaveProperty(
        "charge_id",
      );
    for (const bad of ["synthetic", "Cs_synthetic", `cs_${"x".repeat(300)}`, 7, null, ""]) {
      const result = verified(withObject({ id: bad }));
      expect(result.objectId, JSON.stringify(bad)).toBeNull();
      expect(result.snapshot, JSON.stringify(bad)).not.toHaveProperty("object_id");
    }
  });

  const wrongShapes: [string, Record<string, unknown>, string][] = [
    ["amount_total as a string", { amount_total: "1000" }, "amount_total"],
    ["a negative amount_total", { amount_total: -5 }, "amount_total"],
    ["a fractional amount_total", { amount_total: 1.5 }, "amount_total"],
    ["a null amount_total", { amount_total: null }, "amount_total"],
    ["a negative amount", { amount: -1 }, "amount"],
    ["an upper-case currency", { currency: "JPY" }, "currency"],
    ["a two-letter currency", { currency: "jp" }, "currency"],
    ["a numeric currency", { currency: 392 }, "currency"],
    ["an upper-case status", { status: "Complete" }, "status"],
    ["a status that is too long", { status: `a${"b".repeat(64)}` }, "status"],
    ["an upper-case payment_status", { payment_status: "PAID" }, "payment_status"],
    [
      "an object_type that is not a lower-case token",
      { object: "Checkout.Session" },
      "object_type",
    ],
    [
      "a payment_intent that is an expanded object",
      { payment_intent: { id: "pi_synthetic0001", customer: "cus_x" } },
      "payment_intent_id",
    ],
    [
      "a payment_intent without the pi_ prefix",
      { payment_intent: "xx_synthetic0001" },
      "payment_intent_id",
    ],
    [
      "a payment_intent that is too long",
      { payment_intent: `pi_${"x".repeat(300)}` },
      "payment_intent_id",
    ],
    ["a negative expires_at", { expires_at: -1 }, "expires_at"],
    ["expires_at as a string", { expires_at: String(TEST_NOW) }, "expires_at"],
    ["a fractional created", { created: 1.5 }, "object_created"],
  ];

  it.each(wrongShapes)(
    "TC-SEC-PII-007-001 %s is omitted from the snapshot, not rejected, and the other items stay",
    (_name, object, key) => {
      const snapshot = snapshotOf(withObject(object));
      expect(snapshot).not.toHaveProperty(key);
      expect(snapshot.event_id).toBe(TEST_EVENT_ID);
      expect(snapshot.object_id).toBe(TEST_SESSION_ID);
    },
  );

  it("TC-SEC-PII-007-001 snapshotOfWebhookEvent leaves its input object unchanged (deep equal to a copy taken before the call)", () => {
    const event = JSON.parse(rawOf(checkoutCompletedEvent({ account: "acct_synthetic0001" })));
    const before = structuredClone(event);
    const result = snapshotOfWebhookEvent(event);
    expect(result.snapshot.event_id).toBe(TEST_EVENT_ID);
    expect(event).toEqual(before);
    // The snapshot is a new object: changing it does not reach the input.
    (result.snapshot as unknown as Record<string, unknown>).status = "changed";
    expect(event).toEqual(before);
  });

  it("TC-SEC-PII-007-001 a number that JSON reads as Infinity is not a safe integer and is omitted", () => {
    const raw = withObject({}).replace('"amount_total": 1000', '"amount_total": 1e999');
    expect(raw).toContain("1e999");
    const snapshot = snapshotOf(raw);
    expect(snapshot).not.toHaveProperty("amount_total");
    expect(snapshot.event_id).toBe(TEST_EVENT_ID);
  });
});
