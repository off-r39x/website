// SPEC-110 section 32 step 15 / section 32.1, SPEC-070 section 21-22 (PAY-CFM-001..007, PAY-CFM-015), SPEC-150
// REL-PAY-017: the input and the result of the Entry purchase Business Confirmation transaction (PR-L1-4b). The Webhook
// route (PR-L1-4c), the reconciliation of an unknown result (PR-L1-4d) and API-ADM-REC-004 call the same transaction
// with the same input: values the caller fetched again from Stripe, server to server, just before (PAY-CFM-015). No
// Browser return, Client input or Webhook payload alone is a value here (SEC-PAY-007). Provider-neutral: no Stripe SDK
// type. The transaction itself is the adapter's (packages/db/src/transactions/entry-confirmation.ts).

import type { PaymentConfirmationCondition } from "./review-case.ts";

/**
 * The success Payment of the Checkout Session, as the caller fetched it (SPEC-110 section 32 step 13: the Session with
 * `payment_intent.latest_charge` expanded). The caller calls the transaction only when the PaymentIntent and that
 * Charge both have status `succeeded` (PAY-CFM-015); the status is not passed.
 */
export type ConfirmedPayment = {
  /** The Session's PaymentIntent ID (`pi_...`). */
  readonly paymentIntentId: string;
  /** The PaymentIntent's `latest_charge` (`ch_...`). */
  readonly chargeId: string;
  /** The Charge's `created` (SPEC-100 DB-PAY-008: payment_completed_at). */
  readonly chargeCreatedAt: Date;
  /** The Charge's `receipt_url`, or null when Stripe returned none. Stored unchecked (SPEC-180 section 30.1). */
  readonly receiptUrl: string | null;
};

/**
 * SPEC-110 section 32 step 16: the Receipt the Webhook path started from, with the processing state and `updated_at`
 * it read when it created, took over or read the Receipt. Null for the reconciliation and API-ADM-REC-004 (no Receipt).
 */
export type ConfirmationReceipt = {
  readonly stripeEventId: string;
  readonly expectedState: "RECEIVED" | "FAILED_RETRYABLE";
  /** UTC text with six fractional digits, as the Receipt repository reports it (its `ReceiptVersion`). */
  readonly expectedUpdatedAt: string;
};

export type ConfirmEntryPurchaseInput = {
  /** The verified Checkout Session ID (`cs_...`) whose Payment Binding names the Order. */
  readonly checkoutSessionId: string;
  readonly payment: ConfirmedPayment;
  readonly receipt: ConfirmationReceipt | null;
};

/** Why nothing was changed and no Case was opened (plan section 3.3). */
export type EntryConfirmationRefusal =
  /** No Binding has the Session, or it is not active. */
  | "BINDING_NOT_ACTIVE"
  /** The Order is PAYMENT_FAILED, CANCELED or EXPIRED (PAY-WHK-013 is the caller's). */
  | "ORDER_TERMINAL"
  /** The Order is PREPARED (REL-PAY-017: no change and no Case; UCR-150-011 out-of-scope item 3 is the caller's). */
  | "ORDER_PREPARED";

export type ConfirmEntryPurchaseResult =
  /** Committed: Allocations, counters, Tickets, Order, Binding correlation, notification request and Receipt. */
  | { readonly status: "confirmed"; readonly orderRef: string; readonly ticketCount: number }
  /** The Order was CONFIRMED already (PAY-CFM-005): only the Receipt, if any, became PROCESSED. */
  | { readonly status: "already_confirmed"; readonly orderRef: string }
  /**
   * REL-PAY-017: a precondition does not hold. Committed: the Order (REVIEW_REQUIRED), the Case and the Receipt
   * (REVIEW_REQUIRED), nothing else. `caseRef` is the Case Public Reference; `epoch` the `<n>` of its key.
   */
  | {
      readonly status: "review_required";
      readonly orderRef: string;
      readonly caseRef: string;
      readonly caseStatus: "opened" | "existing";
      readonly epoch: number;
      readonly condition: PaymentConfirmationCondition;
      /** True when this transaction moved the Order to REVIEW_REQUIRED (false: it was there already). */
      readonly orderMoved: boolean;
    }
  /** Nothing changed (plan section 3.3). */
  | { readonly status: "not_confirmable"; readonly reason: EntryConfirmationRefusal }
  /** SPEC-110 section 32 step 16 updated no row: everything was rolled back, the Receipt is another worker's. */
  | { readonly status: "receipt_superseded" }
  /**
   * REL-PAY-017 / DB-PAY-008: the Binding UPDATE hit a unique constraint (23505) after the read found no other
   * Binding. Everything was rolled back and no Case was opened; the caller records the failure (plan Q12).
   */
  | { readonly status: "payment_reference_race" }
  /** The COMMIT answer was lost: call again with the same input. */
  | { readonly status: "commit_unknown" }
  /** A temporary database failure. */
  | { readonly status: "unavailable" };
