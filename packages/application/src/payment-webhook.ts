// The port of the Stripe Webhook's confirmation lookup (SPEC-070 PAY-CFM-015, SPEC-150 REL-PAY-018 / REL-PAY-019,
// SPEC-110 section 32.1). No Provider SDK type and no personal data crosses it.
import type {
  ConfirmationReceipt,
  ConfirmEntryPurchaseInput,
  EntryConfirmationRefusal,
} from "./entry-confirmation.ts";
import type { ProviderFailure } from "./index.ts";
import type {
  CompletedSessionCondition,
  OrderReleaseCounterReasonCode,
  PaymentConfirmationCondition,
  WebhookReviewCondition,
} from "./review-case.ts";

/**
 * What confirmation needs from one Checkout Session. A value that differs from the Order (mode, amount, currency,
 * correlation), null included, is returned as it is: the caller judges it (REL-PAY-018), before it looks at `payment`.
 */
export interface CheckoutPaymentSession {
  readonly id: string;
  readonly status: string | null;
  readonly paymentStatus: string;
  readonly mode: string;
  readonly amountTotal: number | null;
  /** Upper case, as the Order stores it. */
  readonly currency: string | null;
  readonly clientReferenceId: string | null;
  readonly orderRef: string | null;
  readonly checkoutAttemptRef: string | null;
  /** Null unless a succeeded PaymentIntent with a succeeded Charge was returned: the payment is not proven (PAY-CFM-015). */
  readonly payment: {
    readonly paymentIntentId: string;
    readonly chargeId: string;
    readonly chargeCreatedAt: Date;
    /** Not checked against the allowed hosts here. Never logged. */
    readonly receiptUrl: string | null;
  } | null;
}
export interface CheckoutPaymentLookup {
  /**
   * One read-only call, never retried here (REL-RTY-006). `options` as `PaymentLookup.checkout`: an absolute deadline on the clock of
   * `performance.now()`, and a signal that ends a call in flight. A response whose shape cannot be trusted is a temporary failure.
   */
  checkoutPayment(
    id: string,
    options?: { readonly deadlineAt?: number; readonly signal?: AbortSignal },
  ): Promise<({ readonly kind: "FOUND" } & CheckoutPaymentSession) | ProviderFailure>;
}

// ---- the settlement of a verified Checkout Event (PR-L1-4c-2; SPEC-150 REL-PAY-018 / REL-PAY-019 / REL-WHK-004..010) ----

/** Absolute limits on the clock of `performance.now()`. A deadline that has passed starts nothing. */
export interface WebhookLimits {
  readonly deadlineAt: number;
  readonly signal?: AbortSignal;
}

/** The Order of a Session's Payment Binding, read without a lock: only for the checks made before a transaction. */
export interface CheckoutSettlementContext {
  readonly orderRef: string;
  readonly orderState: string;
  /** A decimal bigint string (DEV-DB-006). */
  readonly orderTotal: string;
  readonly orderCurrency: string;
  readonly checkoutAttemptRef: string;
  readonly bindingActive: boolean;
}

/** One Case the transaction opened or converged on; its lifecycle event is the caller's, after COMMIT (OBS-REC-004..007). */
export interface WebhookReview {
  readonly reasonCode:
    | "PAY_CONFIRMATION_INCONSISTENT"
    | "PAY_LATE_SUCCESS_RESOURCE_REUSED"
    | OrderReleaseCounterReasonCode;
  /** Null for a reason without a condition. */
  readonly condition: PaymentConfirmationCondition | WebhookReviewCondition | null;
  readonly caseRef: string;
  readonly caseStatus: "opened" | "existing";
  readonly epoch: number;
}

/** What every store write can end with besides its own results. Nothing of it was committed, except `commit_unknown`. */
export type WebhookWriteFailure =
  /** SPEC-110 section 32 step 16 updated no row: everything was rolled back (REL-WHK-004). */
  | { readonly status: "receipt_superseded" }
  /** The COMMIT answer was lost. */
  | { readonly status: "commit_unknown" }
  /** A temporary database failure, the deadline included. */
  | { readonly status: "unavailable" }
  /** A constraint SQLSTATE (class 23): a consistency failure (REL-DB-002). */
  | { readonly status: "constraint_violation" };

/** The transaction committed with the Receipt REVIEW_REQUIRED. */
export interface WebhookReviewRecorded {
  readonly status: "review_required";
  readonly orderRef: string;
  /** True when this transaction moved the Order to REVIEW_REQUIRED. */
  readonly orderMoved: boolean;
  /** One, or two for the counters of an Entry and Goods Order (Entry first). */
  readonly reviews: readonly WebhookReview[];
}

/** Nothing was changed and the Receipt is untouched: the values read before the lock no longer hold (REL-PAY-018 item 3). */
export interface WebhookStateChanged {
  readonly status: "state_changed";
}

export type WebhookConfirmResult =
  | { readonly status: "confirmed"; readonly orderRef: string; readonly ticketCount: number }
  | { readonly status: "already_confirmed"; readonly orderRef: string }
  | WebhookReviewRecorded
  | { readonly status: "not_confirmable"; readonly reason: EntryConfirmationRefusal }
  | WebhookWriteFailure;

/**
 * What the read-only lookup of an expired Event's Session showed. `NO_VERDICT` when none was made (the Order was not
 * AWAITING_PAYMENT in the read without a lock, or the Binding was not active), when it failed, and when it proves neither: the
 * State under the lock decides all the same, and only an Order that still is AWAITING_PAYMENT waits for the next delivery.
 */
export type ExpiredSessionObservation = "EXPIRED_UNPAID" | "COMPLETE_PAID" | "NO_VERDICT";

export type WebhookExpiryResult =
  /** The Order became EXPIRED, its resources were released and the Receipt is PROCESSED. */
  | { readonly status: "expired"; readonly orderRef: string }
  /** Nothing was changed but the Receipt, now IGNORED. */
  | { readonly status: "ignored" }
  | WebhookReviewRecorded
  | WebhookStateChanged
  /** A Karaoke Order: its release is not implemented; nothing was changed and the Receipt is untouched. */
  | { readonly status: "release_unsupported" }
  | WebhookWriteFailure;

export type WebhookFinalizeResult = { readonly status: "finalized" } | WebhookWriteFailure;

/** The database side (packages/db). Every write ends with the conditional Receipt update of SPEC-110 section 32 step 16. */
export interface WebhookSettlementStore {
  /** `not_found`: no Payment Binding has the Session (REL-WHK-010). */
  readContext(
    checkoutSessionId: string,
    limits: WebhookLimits,
  ): Promise<
    | { readonly status: "found"; readonly context: CheckoutSettlementContext }
    | { readonly status: "not_found" }
    | { readonly status: "unavailable" }
  >;
  /** The Entry confirmation transaction (SPEC-110 section 32.1). */
  confirm(
    input: ConfirmEntryPurchaseInput & { readonly receipt: ConfirmationReceipt },
    limits: WebhookLimits,
  ): Promise<WebhookConfirmResult>;
  /**
   * The Review transaction of a `completed` Event (REL-PAY-018). `condition` is the one that held before the transaction, or null
   * when the confirmation read a PREPARED or terminal Order. An inactive Binding under the lock is BINDING_NOT_ACTIVE. An unknown
   * COMMIT names the condition chosen under the lock, null when there was none.
   */
  recordCompletedReview(
    input: {
      readonly checkoutSessionId: string;
      readonly condition: CompletedSessionCondition | null;
      readonly receipt: ConfirmationReceipt;
    },
    limits: WebhookLimits,
  ): Promise<
    | WebhookReviewRecorded
    | WebhookStateChanged
    | Exclude<WebhookWriteFailure, { readonly status: "commit_unknown" }>
    | { readonly status: "commit_unknown"; readonly condition: WebhookReviewCondition | null }
  >;
  /** The one transaction of an `expired` Event (REL-PAY-019), decided by the Order and the Binding under the Order lock. */
  settleExpired(
    input: {
      readonly checkoutSessionId: string;
      readonly observation: ExpiredSessionObservation;
      readonly receipt: ConfirmationReceipt;
    },
    limits: WebhookLimits,
  ): Promise<WebhookExpiryResult>;
  /** The Receipt alone. `errorCode` is stored in last_error_code, and only for FAILED_RETRYABLE. */
  finalize(
    input:
      | {
          readonly receipt: ConfirmationReceipt;
          readonly state: "IGNORED" | "REVIEW_REQUIRED";
          readonly errorCode: null;
        }
      | {
          readonly receipt: ConfirmationReceipt;
          readonly state: "FAILED_RETRYABLE";
          readonly errorCode: WebhookRetryableCode;
        },
    limits: WebhookLimits,
  ): Promise<WebhookFinalizeResult>;
}

/** SPEC-160 section 30.2 OBS-WHK-007: the log's error_code of a FAILED_RETRYABLE result (never a response code). */
export type WebhookRetryableCode =
  | "PROCESSING_BUDGET_EXCEEDED"
  | "STRIPE_TEMPORARY_FAILURE"
  | "DATABASE_TEMPORARY_FAILURE"
  | "PAYMENT_STATE_UNCONFIRMED"
  | "ORDER_STATE_CHANGED"
  | "DATABASE_CONSTRAINT_VIOLATION"
  | "UNEXPECTED_INTERNAL_ERROR";

/** The compared values of SESSION_AMOUNT_MISMATCH / SESSION_CURRENCY_MISMATCH: for the log only (OBS-PAY-003). */
export interface SessionMoneyMismatch {
  readonly expectedAmount: string;
  readonly observedAmount: number | null;
  readonly expectedCurrency: string;
  readonly observedCurrency: string | null;
}

/** What became of the Event. The HTTP answer (SPEC-110 section 32.2) and the logs are the route's. */
export type WebhookSettlementOutcome =
  | {
      readonly receipt: "PROCESSED";
      readonly effect:
        | { readonly kind: "confirmed"; readonly ticketCount: number }
        | { readonly kind: "already_confirmed" }
        | { readonly kind: "expired" };
    }
  | { readonly receipt: "IGNORED" }
  | {
      readonly receipt: "REVIEW_REQUIRED";
      /** REL-WHK-010: a `completed` Event whose Session no Payment Binding has. No Case. */
      readonly cause: "PAYMENT_BINDING_UNRESOLVED";
    }
  | {
      readonly receipt: "REVIEW_REQUIRED";
      readonly cause: "CASE_RECORDED";
      readonly orderMoved: boolean;
      readonly reviews: readonly WebhookReview[];
      readonly money: SessionMoneyMismatch | null;
    }
  | { readonly receipt: "FAILED_RETRYABLE"; readonly errorCode: WebhookRetryableCode }
  /** Another request owns the Receipt now; nothing of this one was committed. */
  | { readonly receipt: null; readonly kind: "superseded" }
  /** The Receipt could not be written: a temporary database failure, or another failure (`unexpected`). */
  | { readonly receipt: null; readonly kind: "unavailable"; readonly unexpected: boolean }
  /**
   * A COMMIT whose outcome stayed unknown. `superseded`: the conditional update that asked again updated no row.
   * `correlation`: what that transaction would have recorded as a correlation failure (OBS-WHK-007 logs it either way).
   */
  | {
      readonly receipt: null;
      readonly kind: "unknown_result";
      readonly superseded: boolean;
      readonly correlation: WebhookCorrelationFailure | null;
    };
export type WebhookCorrelationFailure =
  | "PAYMENT_BINDING_UNRESOLVED"
  | "SESSION_CORRELATION_MISMATCH";

export interface WebhookSettlementResult {
  /** The Order of the Session's Payment Binding, or null when none was resolved. */
  readonly orderRef: string | null;
  readonly outcome: WebhookSettlementOutcome;
}

export interface StripeEventSettlementInput {
  /** The verified Event type; one that is not subscribed is IGNORED (PAY-WHK-001). */
  readonly eventType: string;
  /** The Event's Checkout Session ID, or null when the verified Event had none that could be read. */
  readonly objectId: string | null;
  readonly receipt: ConfirmationReceipt;
  /** SPEC-150 section 9: the soft budget bounds the lookup and the business transaction, the hard deadline the Receipt. */
  readonly softDeadlineAt: number;
  readonly hardDeadlineAt: number;
  readonly signal?: AbortSignal;
}

const COMPLETED_EVENT = "checkout.session.completed";
const EXPIRED_EVENT = "checkout.session.expired";
const REFUND_EVENTS: readonly string[] = ["refund.created", "refund.updated", "refund.failed"];

export interface StripeEventSettlementDeps {
  readonly store: WebhookSettlementStore;
  readonly payments: CheckoutPaymentLookup;
  /** The clock of the deadlines; `performance.now()` unless a test replaces it. */
  readonly monotonicNow?: () => number;
}

/** SPEC-150 REL-PAY-018, table order: the first condition the Session does not meet, or null. */
export function completedSessionCondition(
  context: CheckoutSettlementContext,
  session: CheckoutPaymentSession,
): CompletedSessionCondition | null {
  if (!context.bindingActive) return "BINDING_NOT_ACTIVE";
  if (session.mode !== "payment") return "SESSION_MODE_MISMATCH";
  if (session.amountTotal === null || BigInt(session.amountTotal) !== BigInt(context.orderTotal))
    return "SESSION_AMOUNT_MISMATCH";
  if (session.currency !== context.orderCurrency) return "SESSION_CURRENCY_MISMATCH";
  if (
    session.clientReferenceId !== context.orderRef ||
    session.orderRef !== context.orderRef ||
    session.checkoutAttemptRef !== context.checkoutAttemptRef
  )
    return "SESSION_CORRELATION_MISMATCH";
  return null;
}

type Attempted = {
  readonly money?: SessionMoneyMismatch;
  readonly correlation?: WebhookCorrelationFailure;
};

/**
 * Settles one verified Event whose Receipt this request owns (SPEC-110 section 32 steps 11-16). At most one Stripe lookup, outside
 * every transaction, and the values it and the read without a lock give decide only whether a transaction is tried. It never
 * throws and never retries: whatever fails is recorded as FAILED_RETRYABLE within the hard deadline (REL-WHK-004), and the
 * same Event comes back.
 */
export function createStripeEventSettlement(deps: StripeEventSettlementDeps) {
  const { store, payments } = deps;
  const now = deps.monotonicNow ?? (() => performance.now());

  return async function settle(
    input: StripeEventSettlementInput,
  ): Promise<WebhookSettlementResult> {
    const { receipt, signal } = input;
    const limitsAt = (deadlineAt: number): WebhookLimits =>
      signal === undefined ? { deadlineAt } : { deadlineAt, signal };
    const soft = limitsAt(input.softDeadlineAt);
    let orderRef: string | null = null;

    const save = async (errorCode: WebhookRetryableCode): Promise<WebhookSettlementOutcome> => {
      const saved = await store.finalize(
        { receipt, state: "FAILED_RETRYABLE", errorCode },
        limitsAt(input.hardDeadlineAt),
      );
      switch (saved.status) {
        case "finalized":
          return { receipt: "FAILED_RETRYABLE", errorCode };
        case "receipt_superseded":
          return { receipt: null, kind: "superseded" };
        case "commit_unknown":
          return { receipt: null, kind: "unknown_result", superseded: false, correlation: null };
        case "unavailable":
          return { receipt: null, kind: "unavailable", unexpected: false };
        case "constraint_violation":
          return { receipt: null, kind: "unavailable", unexpected: true };
      }
    };
    // SPEC-160 OBS-WHK-007: the budget is the first row of the table of temporary failures.
    const temporary = (errorCode: WebhookRetryableCode) =>
      save(now() >= input.softDeadlineAt ? "PROCESSING_BUDGET_EXCEEDED" : errorCode);

    /** The failures every write shares. After an unknown COMMIT the conditional update asks again: one row means it had not committed. */
    const failed = async (
      failure: WebhookWriteFailure,
      attempted: Attempted = {},
      code: WebhookRetryableCode = "DATABASE_TEMPORARY_FAILURE",
    ): Promise<WebhookSettlementOutcome> => {
      switch (failure.status) {
        case "receipt_superseded":
          return { receipt: null, kind: "superseded" };
        case "unavailable":
          return temporary(code);
        case "constraint_violation":
          return save("DATABASE_CONSTRAINT_VIOLATION");
        case "commit_unknown": {
          const correlation = attempted.correlation ?? null;
          const unknown = (superseded: boolean) =>
            ({ receipt: null, kind: "unknown_result", superseded, correlation }) as const;
          try {
            const saved = await temporary(code);
            if (saved.receipt === "FAILED_RETRYABLE") return saved;
            return unknown(saved.receipt === null && saved.kind === "superseded");
          } catch {
            return unknown(false);
          }
        }
      }
    };
    const ignore = async (): Promise<WebhookSettlementOutcome> => {
      const done = await store.finalize({ receipt, state: "IGNORED", errorCode: null }, soft);
      return done.status === "finalized" ? { receipt: "IGNORED" } : failed(done);
    };
    const recorded = (
      { orderMoved, reviews }: WebhookReviewRecorded,
      money: SessionMoneyMismatch | undefined,
    ): WebhookSettlementOutcome => ({
      receipt: "REVIEW_REQUIRED",
      cause: "CASE_RECORDED",
      orderMoved,
      reviews,
      // Under the lock the condition can have become BINDING_NOT_ACTIVE, which compares no money.
      money:
        money !== undefined &&
        (reviews[0]?.condition === "SESSION_AMOUNT_MISMATCH" ||
          reviews[0]?.condition === "SESSION_CURRENCY_MISMATCH")
          ? money
          : null,
    });

    const reviewCompleted = async (
      checkoutSessionId: string,
      condition: CompletedSessionCondition | null,
      money?: SessionMoneyMismatch,
    ): Promise<WebhookSettlementOutcome> => {
      const done = await store.recordCompletedReview(
        { checkoutSessionId, condition, receipt },
        soft,
      );
      if (done.status === "review_required") return recorded(done, money);
      if (done.status === "state_changed") return temporary("ORDER_STATE_CHANGED");
      return failed(
        done,
        // Of the condition chosen under the lock: it can have become BINDING_NOT_ACTIVE (OBS-WHK-007).
        done.status === "commit_unknown" && done.condition === "SESSION_CORRELATION_MISMATCH"
          ? { correlation: done.condition }
          : {},
      );
    };

    const completed = async (
      sessionId: string,
      context: CheckoutSettlementContext,
    ): Promise<WebhookSettlementOutcome> => {
      const session = await payments.checkoutPayment(sessionId, soft);
      if (session.kind !== "FOUND") return temporary("STRIPE_TEMPORARY_FAILURE");
      if (session.status !== "complete" || session.paymentStatus !== "paid")
        return temporary("PAYMENT_STATE_UNCONFIRMED");
      // The conditions come before the PaymentIntent and the Charge (REL-PAY-018 item 2).
      const condition = completedSessionCondition(context, session);
      if (condition !== null)
        return reviewCompleted(sessionId, condition, {
          expectedAmount: context.orderTotal,
          observedAmount: session.amountTotal,
          expectedCurrency: context.orderCurrency,
          observedCurrency: session.currency,
        });
      if (session.payment === null) return temporary("PAYMENT_STATE_UNCONFIRMED");
      const done = await store.confirm(
        { checkoutSessionId: sessionId, payment: session.payment, receipt },
        soft,
      );
      switch (done.status) {
        case "confirmed":
          return {
            receipt: "PROCESSED",
            effect: { kind: "confirmed", ticketCount: done.ticketCount },
          };
        case "already_confirmed":
          return { receipt: "PROCESSED", effect: { kind: "already_confirmed" } };
        case "review_required":
          return recorded(done, undefined);
        case "not_confirmable":
          return done.reason === "BINDING_NOT_ACTIVE"
            ? temporary("ORDER_STATE_CHANGED")
            : reviewCompleted(sessionId, null);
        default:
          return failed(done);
      }
    };

    const expired = async (
      sessionId: string,
      context: CheckoutSettlementContext,
    ): Promise<WebhookSettlementOutcome> => {
      let observation: ExpiredSessionObservation = "NO_VERDICT";
      // Why there is no verdict. It is the result only while the Order still waits for the payment under the lock.
      let undecided: WebhookRetryableCode = "ORDER_STATE_CHANGED";
      if (context.bindingActive && context.orderState === "AWAITING_PAYMENT") {
        const session = await payments.checkoutPayment(sessionId, soft);
        if (session.kind !== "FOUND") undecided = "STRIPE_TEMPORARY_FAILURE";
        else if (session.status === "expired" && session.paymentStatus === "unpaid")
          observation = "EXPIRED_UNPAID";
        else if (session.status === "complete" && session.paymentStatus === "paid")
          observation = "COMPLETE_PAID";
        else undecided = "PAYMENT_STATE_UNCONFIRMED";
        // The budget is spent: no transaction can start any more.
        if (now() >= input.softDeadlineAt) return temporary(undecided);
      }
      const done = await store.settleExpired(
        { checkoutSessionId: sessionId, observation, receipt },
        soft,
      );
      switch (done.status) {
        case "expired":
          return { receipt: "PROCESSED", effect: { kind: "expired" } };
        case "ignored":
          return { receipt: "IGNORED" };
        case "review_required":
          return recorded(done, undefined);
        case "state_changed":
          return temporary(undecided);
        case "release_unsupported":
          // Never a terminal result: the Order would keep its Hold with nothing left to release it.
          return save("UNEXPECTED_INTERNAL_ERROR");
        default:
          // SPEC-160 OBS-WHK-007: the failure of Stripe comes before the one of the database.
          return undecided === "STRIPE_TEMPORARY_FAILURE"
            ? failed(done, {}, undecided)
            : failed(done);
      }
    };

    const dispatch = async (): Promise<WebhookSettlementOutcome> => {
      const { eventType, objectId } = input;
      // REL-WHK-011 is added with PR-L1-4c-3. Until then a Refund Event must not end in a terminal result.
      if (REFUND_EVENTS.includes(eventType)) return save("UNEXPECTED_INTERNAL_ERROR");
      if (eventType !== COMPLETED_EVENT && eventType !== EXPIRED_EVENT) return ignore();
      if (objectId !== null) {
        const read = await store.readContext(objectId, soft);
        if (read.status === "unavailable") return temporary("DATABASE_TEMPORARY_FAILURE");
        if (read.status === "found") {
          orderRef = read.context.orderRef;
          return eventType === COMPLETED_EVENT
            ? await completed(objectId, read.context)
            : await expired(objectId, read.context);
        }
      }
      // REL-WHK-010: no Binding. Stripe is not asked, and there is no Case.
      if (eventType === EXPIRED_EVENT) return ignore();
      const done = await store.finalize(
        { receipt, state: "REVIEW_REQUIRED", errorCode: null },
        soft,
      );
      return done.status === "finalized"
        ? { receipt: "REVIEW_REQUIRED", cause: "PAYMENT_BINDING_UNRESOLVED" }
        : failed(done, { correlation: "PAYMENT_BINDING_UNRESOLVED" });
    };

    let outcome: WebhookSettlementOutcome;
    try {
      outcome = await dispatch();
    } catch {
      try {
        outcome = await save("UNEXPECTED_INTERNAL_ERROR");
      } catch {
        outcome = { receipt: null, kind: "unavailable", unexpected: true };
      }
    }
    return { orderRef, outcome };
  };
}
