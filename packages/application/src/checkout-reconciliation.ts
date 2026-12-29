// SPEC-150 section 21.2 (scheduled reconciliation of a Checkout Attempt that is UNKNOWN, or PENDING past 60 seconds: REL-PAY-013),
// REL-PAY-003..005, REL-PAY-014, REL-PAY-015, REL-REC-020, REL-RTY-006; SPEC-070 PAY-CHK-007..011, PAY-REC-001..002; SPEC-160
// OBS-PAY-001 / -003 / -010, OBS-REC-002 / -004..007, section 22.1 and section 25 (PR-L1-3d). The reconciliation of ONE Attempt:
// same-key result recovery, the read-only lookup before the bind, and the three convergences (bind, FAILED, an unresolved Case).
// This is the hand-off point to the reconciliation worker (PR L3-4: scan, cadence, advisory lock, batch): the argument is the
// Attempt's reference and the result is a discriminated union.
//
// Order of work, every store call closing its own transaction before the next one starts and no Provider call inside one
// (REL-PAY-001, REL-TMO-002):
//   claim (T1: lock Order -> Attempt, convert a PENDING Attempt past 60 seconds, the 30 minute judgement)
//   -> same-key creation, ONE invocation (P1) -> precheck (T2: REL-PAY-015 items 1 to 3, before any lookup)
//   -> ONE read-only lookup (P2) -> markFailed (T3) or bind (T4: transaction B of SPEC-110 section 29 for the reconciliation).
// A result that does not settle the Attempt is `still_unknown` and the Attempt stays UNKNOWN: the 1 minute cadence is the one retry
// layer (REL-RTY-006); no new Attempt and no new key is ever made (REL-PAY-004).
//
// Time. Every judgement that needs "now" is the store's, made with the database clock after the locks. This module reads the
// monotonic clock `monotonicNow` for the item's 15 second budget (REL-REC-002), the deadline it hands to the Provider calls, and the
// value read just before the lookup (the 15 second freshness of an `open` lookup, REL-PAY-014). The item's signal goes with every
// deadline it hands on: an abort ends a Provider call or a transaction in flight, not only the next step.
//
// What never leaves this module (a result, a log record, the Case): the Session ID, the Checkout URL, the Stripe key, a Secret, an amount.
// The observed amount or currency of a mismatch is not in a log either: the log schema has no field for it, so OBS-PAY-003's
// CONSISTENCY_FAILURE record names the condition only.
import { randomUUID } from "node:crypto";
import {
  currentLogCorrelation,
  type LogEvent,
  REVIEW_LIFECYCLE_TABLE,
  type ReviewLifecycleAction,
  withLogCorrelation,
} from "@off-r39x/observability";
import type { PaymentCheckoutCreator, PaymentLookup } from "./index.ts";

// ---- public result types (the contract with the reconciliation worker, plan "担当2と合意すべき型") --------------------------------

/** The Attempt's public_ref (a lowercase canonical UUID), found by the worker's scan. */
export type CheckoutReconciliationTarget = {
  readonly checkoutAttemptRef: string;
};

/** The context of one item. The worker makes it per item. */
export type CheckoutReconciliationContext = {
  /** SPEC-160 section 9.2: a new UUIDv4 for each item; the log's operation_execution_id and the Audit Event's correlation. */
  readonly operationExecutionId: string;
  /** Aborted at the item's 15 second budget (REL-REC-002). After it no new Provider call and no new transaction is started. */
  readonly signal: AbortSignal;
};

/**
 * The item's limits, handed to every store transaction (REL-REC-002, SPEC-150 section 9): `deadlineAt` is the item's deadline as an
 * absolute value on `monotonicNow`, `signal` the item's signal. A transaction still running at the deadline, or when the signal
 * aborts, ends there: before COMMIT it writes nothing and answers `unavailable`; during COMMIT the answer is `commit_unknown`
 * (REL-TMO-003). Without limits a transaction has only its own 8 seconds.
 */
export type CheckoutReconciliationLimits = {
  readonly deadlineAt: number;
  readonly signal?: AbortSignal;
};

export type CheckoutReviewReason = "PAY_BINDING_INCONSISTENT" | "PAY_CHECKOUT_RESULT_UNRESOLVED";
export type CheckoutReviewCondition =
  | "AMOUNT_MISMATCH"
  | "CURRENCY_MISMATCH"
  | "EXPIRES_AT_MISMATCH"
  | "CREATED_EXPIRY_WINDOW_MISMATCH"
  | "SESSION_BOUND_TO_OTHER_ORDER"
  | "ATTEMPT_BINDING_SESSION_MISMATCH"
  | "ORDER_NOT_PREPARED"
  | "PAYMENT_DEADLINE_PASSED"
  | "RESOURCES_NOT_HELD"
  | "KARAOKE_TIME_CONDITION_FAILED"
  | "UNRESOLVED_AFTER_30_MINUTES";

export type CheckoutStillUnknownReason =
  | "PROVIDER_UNKNOWN"
  | "PROVIDER_REJECTED"
  | "PROVIDER_TEMPORARY"
  | "LOOKUP_FAILED"
  | "LOOKUP_UNSETTLED"
  | "STALE_LOOKUP"
  /**
   * The item's signal or a deadline (the item's 15 seconds, the request start + 30 minutes) stopped the item: before a step, or during a
   * Provider call or a transaction. A creation request it ended in flight may have reached Stripe; the Attempt stays UNKNOWN as always.
   */
  | "ITEM_DEADLINE";

export type CheckoutNotTargetReason =
  | "NOT_FOUND"
  | "NOT_STARTED"
  | "PENDING_IN_PROGRESS"
  | "UNSUPPORTED_PURPOSE";

/** An unresolved outcome that was recorded or converged on (REL-PAY-015, REL-REC-020). */
export type CheckoutReviewRequired = {
  readonly status: "review_required";
  readonly orderRef: string;
  readonly caseRef: string;
  readonly reason: CheckoutReviewReason;
  readonly condition: CheckoutReviewCondition;
  /** OPEN (epoch 1), RECURRENCE (epoch 2 or later), DEDUPE (a concurrent INSERT converged on the unique dedupe key). */
  readonly caseLifecycle: "OPEN" | "RECURRENCE" | "DEDUPE";
  /** Whether this call moved the Order to REVIEW_REQUIRED. */
  readonly orderMovedToReview: boolean;
};
/** Undecidable, but the Attempt already has an unresolved Case, so nothing was written (REL-PAY-015). */
export type CheckoutReviewAlreadyOpen = {
  readonly status: "review_already_open";
  readonly orderRef: string;
  readonly caseRef: string;
};

export type CheckoutReconciliationResult =
  /** The Session was bound: Attempt SUCCEEDED, an active Payment Binding, the Order AWAITING_PAYMENT. */
  | { readonly status: "bound"; readonly orderRef: string }
  /** Another path had already settled the Attempt. Nothing was written. */
  | { readonly status: "already_resolved"; readonly creationResult: "SUCCEEDED" | "FAILED" }
  /** REL-PAY-014: the lookup said expired and unpaid. The Attempt is FAILED; the Order and the Case are not changed. */
  | { readonly status: "failed"; readonly orderRef: string }
  | CheckoutReviewRequired
  | CheckoutReviewAlreadyOpen
  /** Not settled. The Attempt is still UNKNOWN; the next cadence evaluates it again. */
  | {
      readonly status: "still_unknown";
      /** Whether this call turned a PENDING Attempt into UNKNOWN (REL-PAY-013). */
      readonly converted: boolean;
      readonly reason: CheckoutStillUnknownReason;
    }
  /** Not a target of the reconciliation. Nothing was written. */
  | { readonly status: "not_target"; readonly reason: CheckoutNotTargetReason }
  /** Whether the COMMIT happened is not known. The next cadence evaluates the current state. */
  | { readonly status: "commit_unknown" }
  /** A temporary database failure. The next cadence evaluates it again. */
  | { readonly status: "unavailable" };

// ---- the store port (structurally satisfied by createCheckoutReconciliationRepository of @off-r39x/db) -----------------------------

/** The item's identifiers: the operation execution of the log, and the Recovery Execution of the Audit Event (one for the whole item). */
export type CheckoutReconciliationExecution = {
  readonly operationExecutionId: string;
  readonly recoveryExecutionId: string;
};

/** The Session as the Provider answered (epoch seconds). No URL. */
export type CheckoutReconciliationSession = {
  readonly sessionId: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly amountTotal: number;
  readonly currency: string;
};

/** What the creator sends, as the Attempt stored it (the 3b snapshot, without the redirect URLs). */
export type CheckoutReconciliationRequest = {
  readonly idempotencyKey: string;
  readonly orderRef: string;
  readonly attemptRef: string;
  readonly currency: string;
  readonly lineItems: readonly {
    readonly name: string;
    readonly unitAmount: number;
    readonly quantity: number;
  }[];
  readonly expiresAt: number;
  readonly businessCauseRef: string;
};

type AttemptInput = {
  readonly checkoutAttemptRef: string;
  readonly execution: CheckoutReconciliationExecution;
};
type SessionInput = AttemptInput & { readonly session: CheckoutReconciliationSession };

type Settled = {
  readonly status: "already_resolved";
  readonly creationResult: "SUCCEEDED" | "FAILED";
};
/**
 * The store's `review_already_open`: `moneyMismatch` is internal (this call found an amount or currency that differs from the Order,
 * which OBS-PAY-003 logs whether or not a Case is open); it is not in the public result.
 */
export type CheckoutReviewAlreadyOpenFinding = CheckoutReviewAlreadyOpen & {
  readonly moneyMismatch?: "AMOUNT_MISMATCH" | "CURRENCY_MISMATCH";
};
type Review = CheckoutReviewRequired | CheckoutReviewAlreadyOpenFinding;
type Unsure = { readonly status: "commit_unknown" } | { readonly status: "unavailable" };

/**
 * A Review answered by claim. Both extra fields are internal and not in the public result: `converted` (the PENDING -> UNKNOWN
 * conversion committed in the same transaction) and `businessCauseRef` (the Order's purchase cause, which the log records of the
 * item carry, OBS-REC-002; without a `proceed` there is no request to read it from).
 */
type ClaimReview = Review & { readonly converted: boolean; readonly businessCauseRef: string };

export type CheckoutClaimResult =
  | {
      readonly status: "proceed";
      readonly converted: boolean;
      readonly orderRef: string;
      readonly request: CheckoutReconciliationRequest;
      /** The monotonic value of the request start + 30 minutes: no Provider call at or after it (REL-PAY-005). */
      readonly providerCallDeadlineMs: number;
    }
  | { readonly status: "not_target"; readonly reason: CheckoutNotTargetReason }
  | Settled
  | ClaimReview
  | Unsure;
export type CheckoutPrecheckResult = { readonly status: "continue" } | Settled | Review | Unsure;
export type CheckoutMarkFailedResult =
  | { readonly status: "failed"; readonly orderRef: string }
  | Settled
  | Unsure;
export type CheckoutBindResult =
  | { readonly status: "bound"; readonly orderRef: string }
  | Settled
  | Review
  | { readonly status: "stale_lookup" }
  | Unsure;

/**
 * Port. T1 `claim`, T2 `precheck`, T3 `markFailed`, T4 `bind`: each is one transaction that locks the Order and then the Attempt
 * (SPEC-100 section 48) and judges with the database clock.
 */
export interface CheckoutReconciliationStore {
  claim(input: AttemptInput, limits?: CheckoutReconciliationLimits): Promise<CheckoutClaimResult>;
  precheck(
    input: SessionInput,
    limits?: CheckoutReconciliationLimits,
  ): Promise<CheckoutPrecheckResult>;
  markFailed(
    input: AttemptInput,
    limits?: CheckoutReconciliationLimits,
  ): Promise<CheckoutMarkFailedResult>;
  bind(
    input: SessionInput & {
      /** The lookup's status; `open` is only bound when the lookup is fresh (15 seconds, REL-PAY-014). */
      readonly lookup: { readonly status: "open" | "complete" };
      /** The monotonic value read BEFORE the lookup was sent. */
      readonly lookupStartedAtMs: number;
    },
    limits?: CheckoutReconciliationLimits,
  ): Promise<CheckoutBindResult>;
}

export interface CheckoutReconciliationDeps {
  readonly store: CheckoutReconciliationStore;
  readonly creator: PaymentCheckoutCreator;
  /** The read-only Session retrieve; called at most once per item. */
  readonly lookup: Pick<PaymentLookup, "checkout">;
  /** PUBLIC_WEB_ORIGIN (an exact origin): the success and the cancel URL are `checkoutReturnUrl(webOrigin, orderRef)`. */
  readonly webOrigin: string;
  /**
   * The process's monotonic clock in ms: the same clock as `performance.now()` (absolute values, not durations). Every `deadlineAt`
   * this module hands to the creator and to `PaymentLookup.checkout` is an absolute value on this clock, and the store and the
   * creator read the same function.
   */
  readonly monotonicNow: () => number;
  readonly logger: { log(event: LogEvent): void };
}

/** The success and the cancel URL of a Checkout (SPEC-110 section 29): the one string both the first request and the re-send carry. */
export function checkoutReturnUrl(webOrigin: string, orderRef: string): string {
  return `${webOrigin}/purchase/orders/${orderRef}`;
}

// ---- the orchestration ------------------------------------------------------------------------------------------------------

const OPERATION_ID = "RECON.CHECKOUT.UNKNOWN";
/** SPEC-150 section 9 `generic reconciliation item processing`: the item's budget, from the first read of the monotonic clock. */
const ITEM_BUDGET_MS = 15_000;

type CorrelatedKey = "request_id" | "operation_id" | "operation_execution_id";
type Still = Extract<CheckoutReconciliationResult, { status: "still_unknown" }>;

/**
 * Reconciles one Checkout Attempt. Safe for any reference and any number of concurrent calls: every judgement is made under the
 * Order -> Attempt row locks (INF-WRK-003: the worker's advisory lock is not the last defence). It throws only for a defect (an
 * unexpected database constraint violation, an impossible state); a Provider or a database temporary failure is a result.
 */
export function reconcileCheckoutAttempt(
  deps: CheckoutReconciliationDeps,
  target: CheckoutReconciliationTarget,
  context: CheckoutReconciliationContext,
): Promise<CheckoutReconciliationResult> {
  // The Operation and its execution are the log correlation of everything the item does, the Provider adapter's records included
  // (SPEC-160 section 9.1, 9.2; OBS-GEN-002, OBS-PAY-010, OBS-COR-008).
  return withLogCorrelation(
    () => ({
      operation_id: OPERATION_ID,
      operation_execution_id: context.operationExecutionId,
    }),
    () => reconcile(deps, target.checkoutAttemptRef, context),
  );
}

async function reconcile(
  deps: CheckoutReconciliationDeps,
  attemptRef: string,
  context: CheckoutReconciliationContext,
): Promise<CheckoutReconciliationResult> {
  const { store, creator, lookup, monotonicNow, logger, webOrigin } = deps;
  const { signal } = context;
  const itemDeadlineMs = monotonicNow() + ITEM_BUDGET_MS;
  const execution: CheckoutReconciliationExecution = {
    operationExecutionId: context.operationExecutionId,
    recoveryExecutionId: randomUUID(),
  };
  let converted = false;
  let cause: string | undefined;
  let defect: string | undefined;

  /** A record carrying the item's correlation; a logger failure never changes the outcome (OBS-GEN-003). */
  const emit = (event: Omit<LogEvent, CorrelatedKey>): void => {
    try {
      logger.log({ ...event, ...correlationOf() } as LogEvent);
    } catch {
      /* observability never changes the outcome of the call it describes */
    }
  };
  const subject = () => ({
    target_type: "CHECKOUT_ATTEMPT",
    target_ref: attemptRef,
    ...(cause === undefined ? {} : { business_cause_ref: cause }),
  });

  /** No new Provider call or transaction once the item's signal aborted or its 15 seconds are used (REL-REC-002). */
  const outOfTime = (): boolean => signal.aborted || itemDeadlineMs - monotonicNow() < 1;
  /** Every transaction of the item ends at the item's deadline or when its signal aborts (REL-REC-002, PR #175 review 2). */
  const limits: CheckoutReconciliationLimits = { deadlineAt: itemDeadlineMs, signal };
  /**
   * A transaction that answered `unavailable` once the item is out of time was stopped by the item's deadline (or its signal): the
   * item's deadline, not a database failure. `commit_unknown` is never turned into this (REL-TMO-003).
   */
  const stoppedByDeadline = (result: { readonly status: string }): boolean =>
    result.status === "unavailable" && outOfTime();
  /** REL-PAY-005: no Provider call at or after the request start + 30 minutes (`providerCallDeadlineMs`, set once claim has answered). */
  let providerDeadlineMs = Number.POSITIVE_INFINITY;
  const pastProviderDeadline = (): boolean => providerDeadlineMs - monotonicNow() < 1;
  const still = (reason: CheckoutStillUnknownReason): Still => ({
    status: "still_unknown",
    converted,
    reason,
  });

  // ---- what is logged for a result, after the store has answered (OBS-REC-007) ----
  /** OBS-PAY-003, PAY-ORD-009: the money of the Session is not the Order's. The observed values are not a log field. */
  const reportMoneyMismatch = (condition: "AMOUNT_MISMATCH" | "CURRENCY_MISMATCH"): void =>
    emit({
      event_name: "payment.checkout.binding_completed",
      level: "ERROR",
      result: "FAILED",
      failure_class: "CONSISTENCY_FAILURE",
      error_code: condition,
      is_retry: false,
      ...subject(),
    });
  /** Logs a Review and answers its public form. */
  const reportReview = (result: Review): CheckoutReviewRequired | CheckoutReviewAlreadyOpen => {
    if (result.status === "review_already_open") {
      // Nothing was written, so no Case event (REL-PAY-015); the mismatch this call found is logged all the same (PR #175 review 4).
      const { moneyMismatch, ...publicResult } = result;
      if (moneyMismatch !== undefined) reportMoneyMismatch(moneyMismatch);
      return publicResult;
    }
    if (result.condition === "AMOUNT_MISMATCH" || result.condition === "CURRENCY_MISMATCH")
      reportMoneyMismatch(result.condition);
    const action: ReviewLifecycleAction = result.caseLifecycle;
    const row = REVIEW_LIFECYCLE_TABLE[action];
    emit({
      event_name: "consistency_review.lifecycle.changed",
      review_lifecycle_action: action,
      level: row.level,
      result: row.result,
      failure_class: row.failure_class,
      error_code: result.reason,
      target_type: "CONSISTENCY_REVIEW",
      target_ref: result.caseRef,
      consistency_review_ref: result.caseRef,
      is_retry: false,
    });
    if (result.orderMovedToReview) {
      // WARN / SUCCESS with no failure_class: SPEC-160 section 25 does not define this event's level, so these values are chosen
      // here (user decision, plan v2.3). The ERROR for the same incident is the Case lifecycle record above (OBS-REC-006).
      emit({
        event_name: "payment.order.review_required",
        level: "WARN",
        result: "SUCCESS",
        error_code: result.reason,
        target_type: "ORDER",
        target_ref: result.orderRef,
        is_retry: false,
      });
      emit({
        event_name: "recovery.automatic.completed",
        level: "INFO",
        result: "SUCCESS",
        failure_class: "SUCCESS",
        recovery_execution_id: execution.recoveryExecutionId,
        consistency_review_ref: result.caseRef,
        is_retry: false,
        ...subject(),
      });
    }
    return result;
  };
  /** OBS-REC-002: once for every call in which the PENDING -> UNKNOWN conversion committed, whatever the result. */
  const reportOpened = (): void =>
    emit({
      event_name: "reliability.unknown_result.opened",
      level: "WARN",
      result: "PENDING",
      failure_class: "UNKNOWN_RESULT",
      provider: "STRIPE",
      is_retry: false,
      ...subject(),
    });
  /**
   * SPEC-160 section 22 `recovery.automatic.completed` for a repair (T3 or T4) that was attempted and did not commit, or whose COMMIT
   * is not known (PR #175 review 6). Never SUCCESS, and no `reliability.unknown_result.resolved`: the Attempt is not known to be settled.
   */
  const reportUnfinishedRepair = (
    outcome: "ITEM_DEADLINE" | "COMMIT_UNKNOWN" | "DATABASE_TEMPORARY_FAILURE",
  ): void =>
    emit({
      event_name: "recovery.automatic.completed",
      level: "WARN",
      ...(outcome === "COMMIT_UNKNOWN"
        ? { result: "PENDING", failure_class: "UNKNOWN_RESULT" }
        : { result: "FAILED", failure_class: "TEMPORARY_FAILURE" }),
      error_code: outcome,
      recovery_execution_id: execution.recoveryExecutionId,
      is_retry: false,
      ...subject(),
    });
  const reportResolved = (): void => {
    emit({
      event_name: "reliability.unknown_result.resolved",
      level: "INFO",
      result: "SUCCESS",
      failure_class: "SUCCESS",
      provider: "STRIPE",
      is_retry: false,
      ...subject(),
    });
    emit({
      event_name: "recovery.automatic.completed",
      level: "INFO",
      result: "SUCCESS",
      failure_class: "SUCCESS",
      recovery_execution_id: execution.recoveryExecutionId,
      is_retry: false,
      ...subject(),
    });
  };

  /** One reconciliation.item.completed for every result the item returns (SPEC-160 section 22). */
  const done = (result: CheckoutReconciliationResult): CheckoutReconciliationResult => {
    emit({ ...itemCompleted(result, defect), ...subject() });
    return result;
  };
  const unexpected = (method: string, status: unknown): never => {
    throw new Error(
      `The reconciliation store answered an unexpected status to ${method}: ${String(status)}`,
    );
  };

  if (outOfTime()) return done(still("ITEM_DEADLINE"));

  // ---- T1: claim ----
  const claimed = await store.claim({ checkoutAttemptRef: attemptRef, execution }, limits);
  if (stoppedByDeadline(claimed)) return done(still("ITEM_DEADLINE"));
  switch (claimed.status) {
    case "proceed":
      break;
    case "not_target":
    case "already_resolved":
    case "commit_unknown":
    case "unavailable":
      return done(claimed);
    case "review_required":
    case "review_already_open": {
      const { converted: wasConverted, businessCauseRef, ...review } = claimed;
      converted = wasConverted;
      cause = businessCauseRef;
      if (wasConverted) reportOpened();
      return done(reportReview(review));
    }
    default:
      return unexpected("claim", (claimed as { status?: unknown }).status);
  }
  converted = claimed.converted;
  cause = claimed.request.businessCauseRef;
  providerDeadlineMs = claimed.providerCallDeadlineMs;
  if (converted) reportOpened();

  // ---- P1: the same-key result recovery, one invocation, outside any transaction (REL-PAY-001, REL-RTY-006) ----
  if (outOfTime()) return done(still("ITEM_DEADLINE"));
  const returnUrl = checkoutReturnUrl(webOrigin, claimed.orderRef);
  const created = await creator.createCheckoutSession(
    { ...claimed.request, successUrl: returnUrl, cancelUrl: returnUrl },
    {
      deadlineAt: Math.min(claimed.providerCallDeadlineMs, itemDeadlineMs),
      maxInvocations: 1,
      // REL-REC-002: the item's abort ends the request in flight too, not only the next step (PR #175 review 3).
      signal,
    },
  );
  if (created.kind !== "SUCCEEDED") {
    // Not a proof that no Session exists: 400, 401/403 and an idempotency mismatch included (SPEC-150 section 21.2). Never FAILED.
    if (created.errorCode === "STRIPE_IDEMPOTENCY_MISMATCH") {
      // The re-send differs from the original request: a defect of the reconstruction, logged at ERROR.
      defect = created.errorCode;
      return done(still("PROVIDER_REJECTED"));
    }
    if (created.kind === "BLOCKED") return done(still("PROVIDER_REJECTED"));
    if (created.kind === "UNKNOWN_RESULT")
      // A request the item's own limit ended while it waited (STRIPE_TIMEOUT) is the item's deadline, as for the lookup (PR #175
      // review 7). Any other code is what Stripe or the connection answered, also when the time is over by now.
      return done(
        still(
          created.errorCode === "STRIPE_TIMEOUT" && (outOfTime() || pastProviderDeadline())
            ? "ITEM_DEADLINE"
            : "PROVIDER_UNKNOWN",
        ),
      );
    return done(
      still(
        created.invocations === 0 && (outOfTime() || pastProviderDeadline())
          ? "ITEM_DEADLINE"
          : "PROVIDER_TEMPORARY",
      ),
    );
  }
  if (outOfTime()) return done(still("ITEM_DEADLINE"));
  const session: CheckoutReconciliationSession = {
    sessionId: created.sessionId,
    createdAt: created.createdAt,
    expiresAt: created.expiresAt,
    amountTotal: created.amountTotal,
    currency: created.currency,
  };

  // ---- T2: REL-PAY-015 items 1 to 3, judged from the answer alone, before the lookup ----
  const checked = await store.precheck(
    { checkoutAttemptRef: attemptRef, execution, session },
    limits,
  );
  if (stoppedByDeadline(checked)) return done(still("ITEM_DEADLINE"));
  switch (checked.status) {
    case "continue":
      break;
    case "already_resolved":
    case "commit_unknown":
    case "unavailable":
      return done(checked);
    case "review_required":
    case "review_already_open":
      return done(reportReview(checked));
    default:
      return unexpected("precheck", (checked as { status?: unknown }).status);
  }

  // ---- P2: one read-only lookup (REL-PAY-014). The monotonic clock is read before it is sent. ----
  // REL-PAY-005, SPEC-150 section 21.2: the lookup is a Provider call too, so it is bounded by the item's 15 seconds and by the
  // request start + 30 minutes: past either, nothing is sent.
  if (outOfTime() || pastProviderDeadline()) return done(still("ITEM_DEADLINE"));
  const lookupStartedAtMs = monotonicNow();
  const read = await lookup.checkout(session.sessionId, {
    deadlineAt: Math.min(providerDeadlineMs, itemDeadlineMs),
    signal,
  });
  // REL-REC-002: no new transaction (T3, T4) starts once the item's 15 seconds are over on the monotonic clock, even when the
  // abort has not been delivered yet (the lookup answered just before the deadline and the item then fell behind).
  if (outOfTime()) return done(still("ITEM_DEADLINE"));
  if (read.kind !== "FOUND")
    // A lookup the deadline stopped (also one never sent) is the item's deadline, not a failure of the Provider.
    return done(still(outOfTime() || pastProviderDeadline() ? "ITEM_DEADLINE" : "LOOKUP_FAILED"));

  // ---- T3: the Session is over for good (PAY-CHK-007): only expired and unpaid ends the Attempt ----
  if (read.status === "expired" && read.paymentStatus === "unpaid") {
    const failed = await store.markFailed({ checkoutAttemptRef: attemptRef, execution }, limits);
    if (stoppedByDeadline(failed)) {
      reportUnfinishedRepair("ITEM_DEADLINE");
      return done(still("ITEM_DEADLINE"));
    }
    switch (failed.status) {
      case "failed":
        reportResolved();
        return done(failed);
      case "already_resolved":
        return done(failed);
      case "commit_unknown":
        reportUnfinishedRepair("COMMIT_UNKNOWN");
        return done(failed);
      case "unavailable":
        reportUnfinishedRepair("DATABASE_TEMPORARY_FAILURE");
        return done(failed);
      default:
        return unexpected("markFailed", (failed as { status?: unknown }).status);
    }
  }
  if (read.status !== "open" && read.status !== "complete") return done(still("LOOKUP_UNSETTLED"));

  // ---- T4: transaction B for the reconciliation ----
  const bound = await store.bind(
    {
      checkoutAttemptRef: attemptRef,
      execution,
      session,
      lookup: { status: read.status },
      lookupStartedAtMs,
    },
    limits,
  );
  if (stoppedByDeadline(bound)) {
    reportUnfinishedRepair("ITEM_DEADLINE");
    return done(still("ITEM_DEADLINE"));
  }
  switch (bound.status) {
    case "bound":
      emit({
        event_name: "payment.checkout.binding_completed",
        level: "INFO",
        result: "SUCCESS",
        failure_class: "SUCCESS",
        is_retry: false,
        ...subject(),
      });
      reportResolved();
      return done(bound);
    case "stale_lookup":
      // REL-PAY-014: an `open` result older than 15 seconds is not bound and not FAILED; the item is deferred.
      return done(still("STALE_LOOKUP"));
    case "already_resolved":
      return done(bound);
    case "commit_unknown":
      reportUnfinishedRepair("COMMIT_UNKNOWN");
      return done(bound);
    case "unavailable":
      reportUnfinishedRepair("DATABASE_TEMPORARY_FAILURE");
      return done(bound);
    case "review_required":
    case "review_already_open":
      return done(reportReview(bound));
    default:
      return unexpected("bind", (bound as { status?: unknown }).status);
  }
}

/** The item's correlation (set by withLogCorrelation in reconcileCheckoutAttempt), read when a record is emitted, after any await. */
function correlationOf(): Pick<LogEvent, CorrelatedKey> {
  const { request_id, operation_id, operation_execution_id } = currentLogCorrelation();
  const operation = operation_id && operation_execution_id;
  return {
    ...(request_id ? { request_id } : {}),
    ...(operation ? { operation_id, operation_execution_id } : {}),
  };
}

const STILL_UNKNOWN_CLASS: Readonly<
  Record<
    CheckoutStillUnknownReason,
    "UNKNOWN_RESULT" | "TEMPORARY_FAILURE" | "PERMANENT_FAILURE" | "CONSISTENCY_FAILURE" | null
  >
> = {
  PROVIDER_UNKNOWN: "UNKNOWN_RESULT",
  PROVIDER_REJECTED: "PERMANENT_FAILURE",
  PROVIDER_TEMPORARY: "TEMPORARY_FAILURE",
  LOOKUP_FAILED: "TEMPORARY_FAILURE",
  LOOKUP_UNSETTLED: "UNKNOWN_RESULT",
  STALE_LOOKUP: "TEMPORARY_FAILURE",
  ITEM_DEADLINE: "TEMPORARY_FAILURE",
};

/** The item's own record (SPEC-160 section 22 `reconciliation.item.completed`): target, result and, for an unfinished item, the reason. */
function itemCompleted(
  result: CheckoutReconciliationResult,
  defect: string | undefined,
): Omit<LogEvent, CorrelatedKey> {
  const base = { event_name: "reconciliation.item.completed" as const, is_retry: false };
  switch (result.status) {
    case "bound":
    case "failed":
      return { ...base, level: "INFO", result: "SUCCESS", failure_class: "SUCCESS" };
    case "already_resolved":
      return { ...base, level: "INFO", result: "NOOP", failure_class: "SUCCESS" };
    case "not_target":
      return result.reason === "UNSUPPORTED_PURPOSE"
        ? // A Karaoke purchase has no Checkout Operation yet: an Attempt of one is not expected to exist (ERROR, not retried by this item).
          {
            ...base,
            level: "ERROR",
            result: "REJECTED",
            failure_class: "PERMANENT_FAILURE",
            error_code: "UNSUPPORTED_PURPOSE",
          }
        : { ...base, level: "INFO", result: "NOOP", failure_class: "SUCCESS" };
    case "review_required":
      return { ...base, level: "WARN", result: "SUCCESS", error_code: result.reason };
    case "review_already_open":
      return { ...base, level: "INFO", result: "NOOP", failure_class: "SUCCESS" };
    case "still_unknown":
      return {
        ...base,
        level: defect === undefined ? "WARN" : "ERROR",
        result: "PENDING",
        failure_class: STILL_UNKNOWN_CLASS[result.reason],
        error_code: defect ?? result.reason,
      };
    case "commit_unknown":
      return {
        ...base,
        level: "WARN",
        result: "PENDING",
        failure_class: "UNKNOWN_RESULT",
        error_code: "COMMIT_UNKNOWN",
      };
    case "unavailable":
      return {
        ...base,
        level: "WARN",
        result: "FAILED",
        failure_class: "TEMPORARY_FAILURE",
        error_code: "DATABASE_TEMPORARY_FAILURE",
      };
  }
}
