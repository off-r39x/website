// PR-L1-4b (plan v2.1, section 3.2; re-review F-1): the entry point on the caller's transaction checks its input before
// it touches the database and takes no Receipt (SPEC-190 DEV-AI-002), and isPaymentReferenceRace tells the 23505 of the
// Binding correlation apart from every other error (SPEC-150 REL-PAY-017, REL-DB-002). No database: the client only
// records that it was never called. Synthetic values only.
import type { PoolClient } from "pg";
import { describe, expect, it } from "vitest";
import {
  confirmEntryPurchaseOnTransaction,
  isPaymentReferenceRace,
} from "../../packages/db/src/transactions/entry-confirmation.ts";

function recordingClient(): { client: PoolClient; calls: unknown[] } {
  const calls: unknown[] = [];
  const client = {
    query: (...args: unknown[]) => {
      calls.push(args);
      return Promise.reject(new Error("the database must not be touched"));
    },
  } as unknown as PoolClient;
  return { client, calls };
}

const payment = {
  paymentIntentId: "pi_test_0001",
  chargeId: "ch_test_0001",
  chargeCreatedAt: new Date("2026-01-02T03:04:05.000Z"),
  receiptUrl: "https://receipt.example.com/r/0001",
};
const valid = { checkoutSessionId: "cs_test_0001", payment, receipt: null };

describe("TC-DB-PAY-008-003 the caller's-transaction entry point refuses a malformed input or a Receipt before any statement, and isPaymentReferenceRace is true only for the 23505 of the two Binding reference constraints (DEV-AI-002, REL-PAY-017, REL-DB-002)", () => {
  const refused: ReadonlyArray<readonly [string, unknown]> = [
    [
      "a Receipt (only the Webhook path has one, through the repository)",
      {
        ...valid,
        receipt: {
          stripeEventId: "evt_test_0001",
          expectedState: "RECEIVED",
          expectedUpdatedAt: "2026-01-02T03:04:05.000000Z",
        },
      },
    ],
    ["a Session ID of another form", { ...valid, checkoutSessionId: "sess_0001" }],
    ["an unknown key", { ...valid, extra: 1 }],
    ["a missing receipt key", { checkoutSessionId: valid.checkoutSessionId, payment }],
    [
      "a PaymentIntent ID of another form",
      { ...valid, payment: { ...payment, paymentIntentId: "ch_test_0001" } },
    ],
    [
      "an invalid chargeCreatedAt",
      { ...valid, payment: { ...payment, chargeCreatedAt: new Date(Number.NaN) } },
    ],
    ["an empty receiptUrl", { ...valid, payment: { ...payment, receiptUrl: "" } }],
    ["not an object", null],
  ];
  for (const [name, input] of refused)
    it(`TC-DB-PAY-008-003 ${name}: RangeError, no statement`, async () => {
      const { client, calls } = recordingClient();
      await expect(
        confirmEntryPurchaseOnTransaction(client, input as never),
      ).rejects.toBeInstanceOf(RangeError);
      expect(calls).toEqual([]);
    });

  it("TC-DB-PAY-008-003 a valid input without a Receipt reaches the database (the first statement is sent)", async () => {
    const { client, calls } = recordingClient();
    await expect(confirmEntryPurchaseOnTransaction(client, valid as never)).rejects.toThrow(
      "the database must not be touched",
    );
    expect(calls.length).toBe(1);
  });

  it("TC-DB-PAY-008-003 a receiptUrl longer than 2,048 characters is not refused: it is recorded as Stripe returned it and checked only when shown (PAY-CFM-015, DB-PAY-008, SEC-PAY-017)", async () => {
    const { client, calls } = recordingClient();
    const longUrl = `https://receipt.example.com/r/${"a".repeat(4096)}`;
    await expect(
      confirmEntryPurchaseOnTransaction(client, {
        ...valid,
        payment: { ...payment, receiptUrl: longUrl },
      } as never),
    ).rejects.toThrow("the database must not be touched");
    expect(calls.length).toBe(1);
  });

  it("TC-DB-PAY-008-003 isPaymentReferenceRace: true for 23505 on the PaymentIntent or Charge unique constraint only", () => {
    expect(
      isPaymentReferenceRace({
        code: "23505",
        constraint: "uq_payment_bindings_stripe_payment_intent_id",
      }),
    ).toBe(true);
    expect(
      isPaymentReferenceRace({ code: "23505", constraint: "uq_payment_bindings_stripe_charge_id" }),
    ).toBe(true);
    for (const other of [
      { code: "23505", constraint: "uq_payment_bindings_stripe_checkout_session_id" },
      { code: "23505", constraint: "uq_notification_requests_business_cause_key" },
      { code: "23505" },
      { code: "23P01", constraint: "uq_payment_bindings_stripe_charge_id" },
      { code: "40001", constraint: "uq_payment_bindings_stripe_payment_intent_id" },
      new Error("uq_payment_bindings_stripe_charge_id"),
      null,
      undefined,
      "23505",
    ])
      expect(isPaymentReferenceRace(other), JSON.stringify(other)).toBe(false);
  });
});
