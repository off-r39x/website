// The database side of a verified Stripe Checkout Event (PR-L1-4c-2; SPEC-150 REL-PAY-018, REL-PAY-019, REL-WHK-004, REL-WHK-010,
// REL-REC-018..022, SPEC-110 section 32 steps 11-16, SPEC-070 PAY-FLR-003 / PAY-FLR-004). Database work only: the caller made the
// Stripe lookup before the transaction and passes what it showed.
//
// Lock order: Order, then (expiry only) every Allocation, Offering, Inventory and Goods Order Item in the order of order-release.ts,
// and the Receipt last. The Binding is read again under the Order lock, because it changes only there (DB-PAY-008). Whatever the
// caller read before the transaction decides nothing here: the Order state and `is_active` are those read under the lock.
//
// Every write ends with the conditional Receipt update of step 16. When it updates no row, everything goes back to the savepoint
// taken first and `receipt_superseded` is returned.

import type { ConfirmationReceipt } from "@off-r39x/application/entry-confirmation";
import type {
  WebhookExpiryResult,
  WebhookReview,
  WebhookReviewRecorded,
  WebhookSettlementStore,
  WebhookStateChanged,
  WebhookWriteFailure,
} from "@off-r39x/application/payment-webhook";
import {
  COMPLETED_SESSION_CONDITIONS,
  type OrderId,
  type PaymentBindingId,
  type WebhookReviewCondition,
} from "@off-r39x/application/review-case";
import type { Pool, PoolClient } from "pg";
import { openLatePaymentCase, openPaymentConfirmationCase } from "../consistency-review-cases.ts";
import { isDatabaseTemporaryFailure, sqlState } from "../errors.ts";
import { type TransactionOptions, transaction } from "../transaction.ts";
import { createEntryConfirmationRepository } from "./entry-confirmation.ts";
import { openCounterCases, releaseHeldResources } from "./order-release.ts";
import { checkLimits, checkReceipt, finishReceipt } from "./webhook-result.ts";

const SAVEPOINT = "webhook_settlement";
const SESSION_ID = /^cs_[A-Za-z0-9_]{1,250}$/;
const TERMINAL: readonly string[] = ["PAYMENT_FAILED", "CANCELED", "EXPIRED"];
/** The purposes whose resources releaseHeldResources knows. A Karaoke Hold / Slot is released by a later PR. */
const RELEASABLE: readonly string[] = [
  "ENTRY_TICKET_PURCHASE",
  "GOODS_PURCHASE",
  "ENTRY_GOODS_PURCHASE",
];

type Locked = {
  readonly order: {
    readonly id: string;
    readonly ref: string;
    readonly purpose: string;
    readonly state: string;
  };
  readonly binding: { readonly id: string; readonly attempt: string; readonly active: boolean };
};

const sessionIdOf = (value: unknown): string => {
  if (typeof value !== "string" || !SESSION_ID.test(value))
    throw new RangeError("checkoutSessionId has an invalid form");
  return value;
};

/** The Order of the Session's Binding FOR UPDATE, then the Binding again under it. Null when no Binding has the Session. */
async function lockOrder(client: PoolClient, sessionId: string): Promise<Locked | null> {
  const found = (
    await client.query<{ order_id: string }>(
      "SELECT order_id::text AS order_id FROM app.payment_bindings WHERE stripe_checkout_session_id = $1",
      [sessionId],
    )
  ).rows[0];
  if (found === undefined) return null;
  const order = (
    await client.query<Locked["order"]>(
      `SELECT id::text AS id, public_ref::text AS ref, purpose, state FROM app.orders
        WHERE id = $1::bigint FOR UPDATE`,
      [found.order_id],
    )
  ).rows[0];
  if (order === undefined) throw new Error("The Order of a Payment Binding vanished");
  const binding = (
    await client.query<{ id: string; order_id: string; attempt: string; active: boolean }>(
      `SELECT id::text AS id, order_id::text AS order_id, checkout_attempt_id::text AS attempt, is_active AS active
         FROM app.payment_bindings WHERE stripe_checkout_session_id = $1`,
      [sessionId],
    )
  ).rows[0];
  if (binding === undefined || binding.order_id !== order.id)
    throw new Error("A Payment Binding moved between Orders");
  return { order, binding };
}

/**
 * REL-PAY-018: the Case and the Order. With a condition the Case is PAY_CONFIRMATION_INCONSISTENT (REL-REC-021), without one it is
 * PAY_LATE_SUCCESS_RESOURCE_REUSED (REL-REC-022). AWAITING_PAYMENT and PREPARED become REVIEW_REQUIRED; no other state changes.
 */
async function recordReview(
  client: PoolClient,
  { order, binding }: Locked,
  condition: WebhookReviewCondition | null,
): Promise<WebhookReviewRecorded> {
  const reasonCode =
    condition === null ? "PAY_LATE_SUCCESS_RESOURCE_REUSED" : "PAY_CONFIRMATION_INCONSISTENT";
  // <n> = resolved Cases of the same reason and Order + 1, counted under the Order lock.
  const resolved = (
    await client.query<{ resolved: number }>(
      `SELECT count(*)::int AS resolved FROM app.consistency_review_cases
        WHERE order_id = $1::bigint AND reason_code = $2 AND resolved_at IS NOT NULL`,
      [order.id, reasonCode],
    )
  ).rows[0];
  const epoch = (resolved?.resolved ?? 0) + 1;
  const target = {
    orderId: BigInt(order.id) as OrderId,
    paymentBindingId: BigInt(binding.id) as PaymentBindingId,
    orderRef: order.ref,
    epoch,
  };
  const opened =
    condition === null
      ? await openLatePaymentCase(client, target)
      : await openPaymentConfirmationCase(client, { ...target, condition });
  const orderMoved = order.state === "AWAITING_PAYMENT" || order.state === "PREPARED";
  if (orderMoved) {
    const moved = await client.query(
      `UPDATE app.orders SET state = 'REVIEW_REQUIRED', updated_at = transaction_timestamp()
        WHERE id = $1::bigint AND state = $2`,
      [order.id, order.state],
    );
    if (moved.rowCount !== 1) throw new Error("Order REVIEW_REQUIRED UPDATE mismatch");
  }
  const review: WebhookReview = {
    reasonCode,
    condition,
    caseRef: opened.caseRef,
    caseStatus: opened.status,
    epoch,
  };
  return { status: "review_required", orderRef: order.ref, orderMoved, reviews: [review] };
}

const CHANGED: WebhookStateChanged = { status: "state_changed" };

type ExpiryWork = Exclude<WebhookExpiryResult, WebhookWriteFailure>;

/** REL-PAY-019, by the state under the lock. `finish` is what the Receipt becomes, null when it must stay as it is. */
async function expire(
  client: PoolClient,
  sessionId: string,
  observation: "EXPIRED_UNPAID" | "COMPLETE_PAID" | "NO_VERDICT",
): Promise<{
  result: ExpiryWork;
  finish: "PROCESSED" | "IGNORED" | "REVIEW_REQUIRED" | null;
}> {
  const review = async (locked: Locked, condition: WebhookReviewCondition | null) =>
    ({
      result: await recordReview(client, locked, condition),
      finish: "REVIEW_REQUIRED",
    }) as const;
  const locked = await lockOrder(client, sessionId);
  if (locked === null) return { result: CHANGED, finish: null };
  const { order, binding } = locked;
  if (!binding.active) return { result: { status: "ignored" }, finish: "IGNORED" };
  if (order.state === "PREPARED") return review(locked, "ORDER_PREPARED");
  if (order.state !== "AWAITING_PAYMENT") {
    // PAY-WHK-013: the lookup proved a payment of an Order that ended unpaid.
    if (TERMINAL.includes(order.state) && observation === "COMPLETE_PAID")
      return review(locked, null);
    return { result: { status: "ignored" }, finish: "IGNORED" };
  }
  if (observation === "COMPLETE_PAID") return review(locked, "EXPIRED_EVENT_SESSION_PAID");
  if (observation === "NO_VERDICT") return { result: CHANGED, finish: null };
  if (!RELEASABLE.includes(order.purpose))
    return { result: { status: "release_unsupported" }, finish: null };
  // PAY-FLR-003: the verdict is about this Session. A later Attempt may still be paid. Attempts are created under the Order lock.
  const latest = (
    await client.query<{ id: string }>(
      `SELECT id::text AS id FROM app.checkout_attempts WHERE order_id = $1::bigint
        ORDER BY attempt_no DESC LIMIT 1`,
      [order.id],
    )
  ).rows[0];
  if (latest?.id !== binding.attempt) return { result: CHANGED, finish: null };
  const outcome = await releaseHeldResources(client, order, "EXPIRED", ["AWAITING_PAYMENT"]);
  if (outcome.status === "released")
    return { result: { status: "expired", orderRef: order.ref }, finish: "PROCESSED" };
  // REL-REC-018: nothing was changed. The Cases do not abort the transaction, so the Receipt is recorded with them.
  const opened = await openCounterCases(client, order, outcome.shortages);
  return {
    result: {
      status: "review_required",
      orderRef: order.ref,
      orderMoved: false,
      reviews: opened.map(({ reasonCode, epoch, caseRef, status }) => ({
        reasonCode,
        condition: null,
        caseRef,
        caseStatus: status,
        epoch,
      })),
    },
    finish: "REVIEW_REQUIRED",
  };
}

/** A failed write as a value; a defect (every other error) is rethrown. */
function failureOf(error: unknown): WebhookWriteFailure {
  if (isDatabaseTemporaryFailure(error)) return { status: "unavailable" };
  if (sqlState(error)?.startsWith("23")) return { status: "constraint_violation" };
  throw error;
}

export function createWebhookSettlementRepository(pool: Pool): WebhookSettlementStore {
  const confirmation = createEntryConfirmationRepository(pool);

  /**
   * One write transaction: `work`, then the Receipt. `finish` null commits nothing (the work changed nothing). A Receipt update of
   * no row is the result whatever became of the COMMIT: there was nothing left to commit.
   */
  async function write<T extends { readonly status: string }>(
    receipt: ConfirmationReceipt,
    options: TransactionOptions,
    work: (client: PoolClient) => Promise<{
      result: T;
      finish: "PROCESSED" | "IGNORED" | "REVIEW_REQUIRED" | null;
    }>,
  ): Promise<T | WebhookWriteFailure> {
    let superseded = false;
    try {
      const done = await transaction<T | WebhookWriteFailure>(
        pool,
        async (client) => {
          superseded = false;
          await client.query(`SAVEPOINT ${SAVEPOINT}`);
          const { result, finish } = await work(client);
          if (finish === null || (await finishReceipt(client, receipt, finish))) return result;
          await client.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`);
          superseded = true;
          return { status: "receipt_superseded" };
        },
        options,
      );
      if (done.status === "committed") return done.value;
      return { status: superseded ? "receipt_superseded" : "commit_unknown" };
    } catch (error) {
      return failureOf(error);
    }
  }

  return {
    async readContext(checkoutSessionId, rawLimits) {
      const limits = checkLimits(rawLimits);
      // A value that cannot be a Session ID has no Binding (REL-WHK-010).
      if (!SESSION_ID.test(checkoutSessionId)) return { status: "not_found" };
      try {
        const read = await transaction(
          pool,
          async (client) =>
            (
              await client.query<{
                order_ref: string;
                state: string;
                total: string;
                currency: string;
                attempt_ref: string;
                active: boolean;
              }>(
                `SELECT o.public_ref::text AS order_ref, o.state, o.total_amount::text AS total, o.currency,
                        a.public_ref::text AS attempt_ref, b.is_active AS active
                   FROM app.payment_bindings b
                   JOIN app.orders o ON o.id = b.order_id
                   JOIN app.checkout_attempts a ON a.id = b.checkout_attempt_id
                  WHERE b.stripe_checkout_session_id = $1`,
                [checkoutSessionId],
              )
            ).rows[0],
          { queryName: "webhook_settlement.read_context", ...limits },
        );
        if (read.status !== "committed") return { status: "unavailable" };
        const row = read.value;
        if (row === undefined) return { status: "not_found" };
        return {
          status: "found",
          context: {
            orderRef: row.order_ref,
            orderState: row.state,
            orderTotal: row.total,
            orderCurrency: row.currency,
            checkoutAttemptRef: row.attempt_ref,
            bindingActive: row.active,
          },
        };
      } catch (error) {
        if (isDatabaseTemporaryFailure(error)) return { status: "unavailable" };
        throw error;
      }
    },

    async confirm(input, limits) {
      try {
        const result = await confirmation.confirmEntryPurchase(input, limits);
        // REL-PAY-017: the 23505 of the Binding correlation is a consistency failure (REL-DB-002).
        if (result.status === "payment_reference_race") return { status: "constraint_violation" };
        if (result.status !== "review_required") return result;
        const { orderRef, orderMoved, caseRef, caseStatus, epoch, condition } = result;
        const reasonCode = "PAY_CONFIRMATION_INCONSISTENT";
        return {
          status: "review_required",
          orderRef,
          orderMoved,
          reviews: [{ reasonCode, condition, caseRef, caseStatus, epoch }],
        };
      } catch (error) {
        return failureOf(error);
      }
    },

    async recordCompletedReview(input, rawLimits) {
      const sessionId = sessionIdOf(input.checkoutSessionId);
      const receipt = checkReceipt(input.receipt);
      if (input.condition !== null && !COMPLETED_SESSION_CONDITIONS.includes(input.condition))
        throw new RangeError("condition is not one of a completed Session");
      let chosen: WebhookReviewCondition | null = null;
      const done = await write<WebhookReviewRecorded | WebhookStateChanged>(
        receipt,
        { queryName: "webhook_settlement.record_review", ...checkLimits(rawLimits) },
        async (client) => {
          chosen = null;
          const locked = await lockOrder(client, sessionId);
          if (locked === null) return { result: CHANGED, finish: null };
          const { state } = locked.order;
          const condition = !locked.binding.active
            ? "BINDING_NOT_ACTIVE"
            : (input.condition ?? (state === "PREPARED" ? "ORDER_PREPARED" : null));
          if (condition === null && !TERMINAL.includes(state))
            return { result: CHANGED, finish: null };
          chosen = condition;
          return {
            result: await recordReview(client, locked, condition),
            finish: "REVIEW_REQUIRED",
          };
        },
      );
      return done.status === "commit_unknown" ? { ...done, condition: chosen } : done;
    },

    async settleExpired(input, rawLimits) {
      const sessionId = sessionIdOf(input.checkoutSessionId);
      const receipt = checkReceipt(input.receipt);
      const { observation } = input;
      if (!["EXPIRED_UNPAID", "COMPLETE_PAID", "NO_VERDICT"].includes(observation))
        throw new RangeError("observation is unknown");
      return write<ExpiryWork>(
        receipt,
        { queryName: "webhook_settlement.settle_expired", ...checkLimits(rawLimits) },
        (client) => expire(client, sessionId, observation),
      );
    },

    async finalize(input, rawLimits) {
      const receipt = checkReceipt(input.receipt);
      const limits = checkLimits(rawLimits);
      if ((input.state === "FAILED_RETRYABLE") !== (input.errorCode !== null))
        throw new RangeError("errorCode belongs to FAILED_RETRYABLE only");
      let updated = true;
      try {
        const done = await transaction(
          pool,
          async (client) => {
            updated = await finishReceipt(client, receipt, input.state, input.errorCode);
          },
          { queryName: "webhook_receipt.finalize", ...limits },
        );
        // No row updated: nothing to commit, so the COMMIT does not matter.
        if (!updated) return { status: "receipt_superseded" };
        return { status: done.status === "committed" ? "finalized" : "commit_unknown" };
      } catch (error) {
        return failureOf(error);
      }
    },
  };
}
