import { randomBytes, randomUUID } from "node:crypto";
import type { ProviderFailure } from "@off-r39x/application";
import type { ConfirmationReceipt } from "@off-r39x/application/entry-confirmation";
import {
  type CheckoutPaymentLookup,
  type CheckoutPaymentSession,
  createStripeEventSettlement,
  type StripeEventSettlementInput,
  type WebhookSettlementResult,
  type WebhookSettlementStore,
} from "@off-r39x/application/payment-webhook";
import type { Client } from "pg";
import {
  type ConfirmationOrder,
  type ConfirmationWorld,
  observeConfirmation,
  type Row,
  type Seeded,
  syntheticPayment,
} from "./entry-confirmation-fixtures.ts";
import { seedKaraokeOrder } from "./owner-order-fixtures.ts";

// PR-L1-4c-2 test harness for the settlement of a Stripe Checkout Event (SPEC-150 REL-PAY-018 / REL-PAY-019 / REL-WHK-010). The
// store under test runs as app_api_runtime against the Orders of entry-confirmation-fixtures.ts; Stripe is a scripted lookup.
// Synthetic values only. Nothing here is reachable from production code (production-no-tests).

export const COMPLETED = "checkout.session.completed";
export const EXPIRED = "checkout.session.expired";

export type SessionLike = { readonly kind: "FOUND" } & CheckoutPaymentSession;
export type Answer = SessionLike | ProviderFailure;

/** What Stripe returns for this Order's paid Session: everything REL-PAY-018 compares agrees with the Order. */
export async function paidSessionOf(
  admin: Client,
  order: ConfirmationOrder,
  overrides: Partial<CheckoutPaymentSession> = {},
): Promise<SessionLike> {
  const row = (
    await admin.query(
      `SELECT o.total_amount::text AS total, o.currency, a.public_ref::text AS attempt
         FROM app.payment_bindings b JOIN app.orders o ON o.id = b.order_id
         JOIN app.checkout_attempts a ON a.id = b.checkout_attempt_id
        WHERE b.id = $1::bigint`,
      [order.bindingId],
    )
  ).rows[0] as { total: string; currency: string; attempt: string };
  return {
    kind: "FOUND",
    id: order.sessionId,
    status: "complete",
    paymentStatus: "paid",
    mode: "payment",
    amountTotal: Number(row.total),
    currency: row.currency,
    clientReferenceId: order.ref,
    orderRef: order.ref,
    checkoutAttemptRef: row.attempt,
    payment: syntheticPayment(),
    ...overrides,
  };
}

/** The Session after its expiry without a payment. */
export const expiredSessionOf = (admin: Client, order: ConfirmationOrder): Promise<SessionLike> =>
  paidSessionOf(admin, order, { status: "expired", paymentStatus: "unpaid", payment: null });

export type ScriptedLookup = CheckoutPaymentLookup & {
  readonly calls: readonly { id: string; deadlineAt: number | undefined }[];
};
/** One answer for every call. `during` runs inside the call: what another request commits while Stripe is asked. */
export function lookupOf(answer: Answer | null, during?: () => Promise<void>): ScriptedLookup {
  const calls: { id: string; deadlineAt: number | undefined }[] = [];
  return {
    calls,
    async checkoutPayment(id, options) {
      calls.push({ id, deadlineAt: options?.deadlineAt });
      await during?.();
      if (answer === null) throw new Error("Stripe must not be asked here");
      return answer;
    },
  };
}

export function settlementInput(
  objectId: string | null,
  receipt: ConfirmationReceipt,
  eventType: string,
  overrides: Partial<StripeEventSettlementInput> = {},
): StripeEventSettlementInput {
  const start = performance.now();
  return {
    eventType,
    objectId,
    receipt,
    softDeadlineAt: start + 6000,
    hardDeadlineAt: start + 8000,
    ...overrides,
  };
}

export const settleWith = (
  store: WebhookSettlementStore,
  payments: CheckoutPaymentLookup,
  input: StripeEventSettlementInput,
): Promise<WebhookSettlementResult> => createStripeEventSettlement({ store, payments })(input);

/** The parts of the world a Review never changes (REL-PAY-018: no Allocation, counter, right, request or Binding). */
export function untouchedBy(world: ConfirmationWorld) {
  const { orders: _orders, cases: _cases, receipts: _receipts, ...rest } = world;
  return rest;
}

export const observeOne = (admin: Client, order: ConfirmationOrder): Promise<ConfirmationWorld> =>
  observeConfirmation(admin, [order]);

/** The Order row without the columns a move to REVIEW_REQUIRED writes. */
export function orderIdentity(row: Row | undefined): Row {
  const { state: _state, updated_at: _updated, ...rest } = row ?? {};
  return rest;
}

/** A Karaoke Order with its HELD Slot and an active Binding (its release is not implemented, PR-L1-4c Q6). */
export async function seedBoundKaraokeOrder(
  admin: Client,
  profile: Seeded,
): Promise<ConfirmationOrder> {
  const order = await seedKaraokeOrder(admin, { profile, state: "AWAITING_PAYMENT" });
  const row = (
    await admin.query(
      `WITH attempt AS (
         INSERT INTO app.checkout_attempts(order_id, attempt_no, stripe_idempotency_key, creation_result)
         VALUES ($1::bigint, 1, $2, 'SUCCEEDED') RETURNING id, public_ref)
       INSERT INTO app.payment_bindings(order_id, checkout_attempt_id, stripe_checkout_session_id,
                                        checkout_session_created_at, amount_total, currency)
       SELECT o.id, attempt.id, $3, now(), o.total_amount, o.currency FROM app.orders o, attempt WHERE o.id = $1::bigint
       RETURNING id::text AS id, stripe_checkout_session_id AS session,
                 (SELECT public_ref::text FROM attempt) AS attempt_ref`,
      [
        order.id,
        `synthetic-idempotency-${randomUUID()}`,
        `cs_test_${randomBytes(12).toString("hex")}`,
      ],
    )
  ).rows[0] as { id: string; session: string; attempt_ref: string };
  return {
    id: order.id,
    ref: order.ref,
    profile,
    entry: [],
    goods: [],
    attemptRefs: [row.attempt_ref],
    eventId: "",
    eventName: "",
    sessionId: row.session,
    bindingId: row.id,
  };
}

export async function karaokeState(admin: Client, orderId: string): Promise<Row[]> {
  return (
    await admin.query(
      `SELECT h.id::text AS id, h.state AS hold, s.state AS slot FROM app.karaoke_holds h
         JOIN app.karaoke_slots s ON s.id = h.slot_id WHERE h.order_id = $1::bigint ORDER BY h.id`,
      [orderId],
    )
  ).rows as Row[];
}
