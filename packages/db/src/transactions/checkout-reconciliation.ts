// SPEC-150 §21.2 (scheduled reconciliation of a Checkout Attempt: UNKNOWN, or PENDING past 60 seconds), REL-PAY-013..015, REL-REC-020,
// REL-REC-010; SPEC-070 PAY-REC-001..002; SPEC-100 §20-§21, §43, §48; SPEC-110 §29 (transaction B); SPEC-160 OBS-AUD-009 (PR-L1-3d).
// The database work of the reconciliation of ONE Attempt, as four transactions the orchestration
// (packages/application/src/checkout-reconciliation.ts) calls in order, with the Provider called between them and never inside one:
//   claim      T1  lock Order -> Attempt; the 60 second conversion; the 30 minute judgement; the request snapshot
//   precheck   T2  REL-PAY-015 items 1 to 3 from the Provider's answer alone, before the lookup
//   markFailed T3  the lookup said expired + unpaid: Attempt FAILED (the Order and the Case are not changed)
//   bind       T4  transaction B for the reconciliation: items 1 to 3 again, item 4, the 15 second freshness, the Binding
// and R, the record of an unresolved outcome (Case, Order REVIEW_REQUIRED), which T1, T2 and T4 share.
//
// This is not `bindCheckoutAndAwaitPayment` of PR-L1-3b (checkout-attempt.ts), whose behaviour is unchanged: that bind judges the
// Order before the money (REL-PAY-015 wants items 1 to 3 first), merges the expiry and Session conditions of REL-REC-020 and marks the
// Attempt UNKNOWN on every refusal. The helpers that read the Order, the Attempt and the resources are shared with it.
//
// Lock order (SPEC-100 §48): Order FOR UPDATE -> Attempt FOR UPDATE, in every method. Time: every judgement reads clock_timestamp()
// once in a statement of its own, after the locks (a wait for a lock counts). The monotonic clock is read only for the 30 minute
// deadline handed to the orchestration, for the 15 second freshness of an `open` lookup (REL-PAY-014) and to turn the item's
// deadline into the transaction's (below).
//
// Every method takes the item's limits (REL-REC-002, SPEC-150 §9): the item's deadline on the monotonic clock and its signal. The
// transaction ends at the earlier of that deadline and its own 8 seconds, or when the signal aborts: before COMMIT nothing is
// written (unavailable), during COMMIT the result is commit_unknown (REL-TMO-003). A transaction never writes after the item has
// been given up.
//
// Business changes and the RECOVERY_EXECUTION Audit Event (OBS-AUD-009) share a transaction: an Audit INSERT that fails rolls the
// change back. An Audit Event is written for bound, FAILED and an Order moved to REVIEW_REQUIRED, never for the conversion alone,
// a no-op, a result found already settled or a Review that changes no Order (plan Q9). No Session ID, URL or key goes into the
// Audit Event, a Case or a result.
import type {
  CheckoutBindResult,
  CheckoutClaimResult,
  CheckoutMarkFailedResult,
  CheckoutPrecheckResult,
  CheckoutReconciliationExecution,
  CheckoutReconciliationLimits,
  CheckoutReconciliationSession,
  CheckoutReconciliationStore,
  CheckoutReviewAlreadyOpenFinding,
  CheckoutReviewCondition,
  CheckoutReviewReason,
  CheckoutReviewRequired,
} from "@off-r39x/application/checkout-reconciliation";
import { CHECKOUT_SESSION_LIFETIME_SECONDS, checkoutSessionExpiresAt } from "@off-r39x/domain";
import type { Pool, PoolClient } from "pg";
import { defineAuditChange, insertAuditEvent } from "../audit-events.ts";
import { recordCheckoutReconciliationCase } from "../consistency-review-cases.ts";
import { isDatabaseTemporaryFailure } from "../errors.ts";
import { transaction } from "../transaction.ts";
import {
  ATTEMPT_COLUMNS,
  type AttemptRow,
  isRecord,
  type Monotonic,
  ORDER_COLUMNS,
  type OrderRow,
  type Run,
  readMonotonic,
  remainingMs,
  requestSnapshot,
  requireConsistentTotal,
  requireExactKeys,
  requireSafeInteger,
  requireUuid,
  resourcesHeld,
  SERVED_PURPOSES,
  toMs,
} from "./checkout-attempt.ts";

const OPERATION_ID = "RECON.CHECKOUT.UNKNOWN";
const QUERY_PREFIX = "checkout_reconciliation";
const BIND_SAVEPOINT = "checkout_reconciliation_bind";
const SESSION_ID = /^cs_[A-Za-z0-9_]+$/;
const CURRENCY = /^[A-Z]{3}$/;
const MAX_SESSION_ID_LENGTH = 255;
/** SPEC-150 REL-PAY-013: strictly longer than 60 seconds is an unknown result; exactly 60 is still in progress. */
const STALE_PENDING_SECONDS = 60;
/** SPEC-150 REL-PAY-005: the Provider is not called after 30 minutes from the request start (exactly 30 minutes is still reconciled). */
const RECONCILIATION_WINDOW_SECONDS = 30 * 60;
/** SPEC-150 §9: the freshness of an `open` lookup is the item's 15 seconds; exactly 15000 ms is fresh (REL-PAY-014). */
const LOOKUP_FRESHNESS_MS = 15_000;
const FAILED_ERROR_CODE = "CHECKOUT_SESSION_EXPIRED";
const WORKER_ACTOR_REF = "recovery-worker";

/** The Audit change spec of RECON.CHECKOUT.UNKNOWN (SPEC-160 §35: states and field names only; no free text, no Session ID). */
const RECOVERY_CHANGE = defineAuditChange({
  operationIds: [OPERATION_ID],
  states: ["UNKNOWN", "SUCCEEDED", "FAILED", "PREPARED", "AWAITING_PAYMENT", "REVIEW_REQUIRED"],
  fields: ["creation_result", "state"],
  summary: {
    recovery_kind: {
      kind: "enum",
      values: ["CHECKOUT_BOUND", "CHECKOUT_FAILED", "ORDER_REVIEW_REQUIRED"],
    },
  },
});

export type CheckoutReconciliationRepositoryDeps = {
  /** The process's monotonic clock in ms (default `performance.now`): the same function the orchestration and the creator read. */
  readonly monotonicNow?: () => number;
};

type Finding = {
  readonly reason: CheckoutReviewReason;
  readonly condition: CheckoutReviewCondition;
};
type Locked = { readonly order: OrderRow; readonly attempt: AttemptRow };
type ReviewOutcome = CheckoutReviewRequired | CheckoutReviewAlreadyOpenFinding;

// ---- input checks ----

function checkExecution(value: unknown): CheckoutReconciliationExecution {
  requireExactKeys(value, ["operationExecutionId", "recoveryExecutionId"], "execution");
  const execution = value as CheckoutReconciliationExecution;
  requireUuid(execution.operationExecutionId, "operationExecutionId");
  requireUuid(execution.recoveryExecutionId, "recoveryExecutionId");
  return execution;
}

function checkSession(value: unknown): CheckoutReconciliationSession {
  requireExactKeys(
    value,
    ["sessionId", "createdAt", "expiresAt", "amountTotal", "currency"],
    "session",
  );
  const session = value as CheckoutReconciliationSession;
  if (
    typeof session.sessionId !== "string" ||
    session.sessionId.length > MAX_SESSION_ID_LENGTH ||
    !SESSION_ID.test(session.sessionId)
  )
    throw new RangeError("sessionId must be a Checkout Session ID");
  requireSafeInteger(session.createdAt, "createdAt", 1);
  requireSafeInteger(session.expiresAt, "expiresAt", 1);
  requireSafeInteger(session.amountTotal, "amountTotal", 0);
  if (typeof session.currency !== "string" || !CURRENCY.test(session.currency))
    throw new RangeError("currency must be an upper case ISO 4217 code");
  return session;
}

type AttemptInput = {
  readonly checkoutAttemptRef: string;
  readonly execution: CheckoutReconciliationExecution;
};
function checkAttemptInput(input: unknown, extra: readonly string[] = []): AttemptInput {
  if (!isRecord(input)) throw new RangeError("input must be an object");
  requireExactKeys(input, ["checkoutAttemptRef", "execution", ...extra], "input");
  requireUuid(input.checkoutAttemptRef, "checkoutAttemptRef");
  checkExecution(input.execution);
  return input as unknown as AttemptInput;
}

function checkDeps(deps: unknown): Monotonic {
  if (deps === undefined) return () => performance.now();
  if (!isRecord(deps)) throw new RangeError("deps must be an object");
  const extra = Object.keys(deps).filter((key) => key !== "monotonicNow");
  if (extra.length > 0) throw new RangeError("deps has an unexpected field");
  const { monotonicNow } = deps;
  if (monotonicNow === undefined) return () => performance.now();
  if (typeof monotonicNow !== "function") throw new RangeError("monotonicNow must be a function");
  return monotonicNow as Monotonic;
}

function checkLimits(value: unknown): CheckoutReconciliationLimits | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new RangeError("limits must be an object");
  const keys = Object.keys(value);
  if (keys.some((key) => key !== "deadlineAt" && key !== "signal") || !keys.includes("deadlineAt"))
    throw new RangeError("limits has an unexpected or missing field");
  const { deadlineAt, signal } = value;
  if (typeof deadlineAt !== "number" || !Number.isFinite(deadlineAt))
    throw new RangeError("deadlineAt must be a finite number");
  if (signal !== undefined && !(signal instanceof AbortSignal))
    throw new RangeError("signal must be an AbortSignal");
  return value as CheckoutReconciliationLimits;
}

// ---- shared steps ----

const runOn =
  (client: PoolClient): Run =>
  async (text, values) =>
    (await client.query(text, values)).rows;

/** Order FOR UPDATE, then the Attempt FOR UPDATE (SPEC-100 §48). The Order is found through the Attempt without a lock (an Attempt never changes its Order). */
async function lockOrderAndAttempt(run: Run, attemptRef: string): Promise<Locked | undefined> {
  const found = (
    await run<{ order_id: string }>(
      "SELECT order_id::text AS order_id FROM app.checkout_attempts WHERE public_ref = $1::uuid",
      [attemptRef],
    )
  )[0];
  if (found === undefined) return undefined;
  const order = (
    await run<OrderRow>(
      `SELECT ${ORDER_COLUMNS} FROM app.orders o WHERE o.id = $1::bigint FOR UPDATE`,
      [found.order_id],
    )
  )[0];
  if (order === undefined) throw new Error("Order of the Checkout Attempt not found");
  const attempt = (
    await run<AttemptRow>(
      `SELECT ${ATTEMPT_COLUMNS} FROM app.checkout_attempts
        WHERE public_ref = $1::uuid AND order_id = $2::bigint FOR UPDATE`,
      [attemptRef, order.id],
    )
  )[0];
  if (attempt === undefined) throw new Error("Checkout Attempt not found for its Order");
  return { order, attempt };
}

const isServedPurpose = (order: OrderRow): boolean => SERVED_PURPOSES.includes(order.purpose);

/** The Attempt was settled by another path: nothing is written (REL-REC-010, UCR-110-023). */
function settledOf(
  attempt: AttemptRow,
): { status: "already_resolved"; creationResult: "SUCCEEDED" | "FAILED" } | undefined {
  return attempt.creation_result === "SUCCEEDED" || attempt.creation_result === "FAILED"
    ? { status: "already_resolved", creationResult: attempt.creation_result }
    : undefined;
}

/** A defect: T2, T3 and T4 are only called for an Attempt that claim let through, and a PENDING one was converted by claim. */
function requireUnknown(attempt: AttemptRow): void {
  if (attempt.creation_result !== "UNKNOWN")
    throw new Error("Checkout Attempt is not UNKNOWN in a reconciliation step after claim");
}

type RecoveryAudit = {
  readonly execution: CheckoutReconciliationExecution;
  readonly order: OrderRow;
  readonly attempt: AttemptRow;
  readonly target: "ORDER" | "CHECKOUT_ATTEMPT";
  readonly kind: "CHECKOUT_BOUND" | "CHECKOUT_FAILED" | "ORDER_REVIEW_REQUIRED";
  readonly beforeState: "UNKNOWN" | "PREPARED" | "AWAITING_PAYMENT";
  readonly afterState: "SUCCEEDED" | "FAILED" | "AWAITING_PAYMENT" | "REVIEW_REQUIRED";
  readonly changedFields: readonly ("creation_result" | "state")[];
  readonly caseRef?: string;
};

/** OBS-AUD-009: a RECOVERY_EXECUTION Audit Event by SYSTEM_WORKER in the same transaction as the business change. */
async function writeRecoveryAudit(client: PoolClient, audit: RecoveryAudit): Promise<void> {
  await insertAuditEvent(client, {
    auditEventType: "RECOVERY_EXECUTION",
    actorType: "SYSTEM_WORKER",
    actorRef: WORKER_ACTOR_REF,
    operationId: OPERATION_ID,
    operationExecutionId: audit.execution.operationExecutionId,
    recoveryExecutionId: audit.execution.recoveryExecutionId,
    preconditionResult: "PASSED",
    auditResult: "COMMITTED",
    targetType: audit.target,
    targetRef: audit.target === "ORDER" ? audit.order.public_ref : audit.attempt.public_ref,
    businessCauseRef: audit.order.purchase_cause_key,
    ...(audit.caseRef === undefined ? {} : { consistencyReviewRef: audit.caseRef }),
    change: RECOVERY_CHANGE.change({
      beforeState: audit.beforeState,
      afterState: audit.afterState,
      changedFields: [...audit.changedFields],
      summary: { recovery_kind: audit.kind },
    }),
  });
}

/**
 * R (REL-PAY-015 "判定不能のとき", REL-REC-020), under the Order -> Attempt locks the caller holds and with the Attempt UNKNOWN: an
 * unresolved Case of the Attempt, of any reason, means nothing is written (and no lifecycle event follows); a money mismatch found by
 * this call is still handed back, for the log (OBS-PAY-003, PR #175 review 4). Otherwise an Order that
 * is PREPARED or AWAITING_PAYMENT becomes REVIEW_REQUIRED (PAY-REC-001; any other State is not changed, PAY-REC-002), the Case is
 * recorded with the epoch counted here (resolved Cases of the same reason and Attempt + 1), and the Audit Event is written only when
 * the Order moved. The Attempt stays UNKNOWN (recovery is SPEC-150 §46).
 */
async function recordReview(
  client: PoolClient,
  run: Run,
  locked: Locked,
  execution: CheckoutReconciliationExecution,
  finding: Finding & { readonly providerStatus: "open" | "complete" | "expired" | "unavailable" },
): Promise<ReviewOutcome> {
  const { order, attempt } = locked;
  const open = (
    await run<{ public_ref: string }>(
      `SELECT public_ref::text AS public_ref FROM app.consistency_review_cases
        WHERE checkout_attempt_id = $1::bigint AND resolved_at IS NULL
        ORDER BY dedupe_key LIMIT 1`,
      [attempt.id],
    )
  )[0];
  if (open !== undefined)
    return {
      status: "review_already_open",
      orderRef: order.public_ref,
      caseRef: open.public_ref,
      ...(finding.condition === "AMOUNT_MISMATCH" || finding.condition === "CURRENCY_MISMATCH"
        ? { moneyMismatch: finding.condition }
        : {}),
    };

  let moved = false;
  if (order.state === "PREPARED" || order.state === "AWAITING_PAYMENT") {
    const updated = await run(
      `UPDATE app.orders SET state = 'REVIEW_REQUIRED', updated_at = transaction_timestamp()
        WHERE id = $1::bigint AND state = $2 RETURNING id`,
      [order.id, order.state],
    );
    if (updated.length !== 1) throw new Error("Order state change matched no row");
    moved = true;
  }

  const resolved = (
    await run<{ n: number }>(
      `SELECT count(*)::int AS n FROM app.consistency_review_cases
        WHERE checkout_attempt_id = $1::bigint AND reason_code = $2 AND resolved_at IS NOT NULL`,
      [attempt.id, finding.reason],
    )
  )[0];
  if (resolved === undefined) throw new Error("Epoch count returned no row");
  const epoch = resolved.n + 1;
  const recorded = await recordCheckoutReconciliationCase(client, {
    orderId: BigInt(order.id),
    checkoutAttemptId: BigInt(attempt.id),
    checkoutAttemptRef: attempt.public_ref,
    reasonCode: finding.reason,
    condition: finding.condition,
    providerStatus: finding.providerStatus,
    epoch,
  });
  // OBS-REC-005: a new Case is OPEN, or RECURRENCE from epoch 2 (REL-REC-013); one that converged on the unique key is DEDUPE.
  const caseLifecycle =
    recorded.status === "existing" ? "DEDUPE" : epoch >= 2 ? "RECURRENCE" : "OPEN";

  if (moved)
    await writeRecoveryAudit(client, {
      execution,
      order,
      attempt,
      target: "ORDER",
      kind: "ORDER_REVIEW_REQUIRED",
      beforeState: order.state === "AWAITING_PAYMENT" ? "AWAITING_PAYMENT" : "PREPARED",
      afterState: "REVIEW_REQUIRED",
      changedFields: ["state"],
      caseRef: recorded.caseRef,
    });
  return {
    status: "review_required",
    orderRef: order.public_ref,
    caseRef: recorded.caseRef,
    reason: finding.reason,
    condition: finding.condition,
    caseLifecycle,
    orderMovedToReview: moved,
  };
}

/**
 * REL-PAY-015 items 1 to 3, in the order of the REL-REC-020 condition table, from the Provider's answer and the Payment Bindings only:
 * 1. amount, currency, the `expires_at` sent, `created` + 30 minutes within it; 2. the Session ID is another Order's; 3. this Attempt's
 * Binding names another Session. The Order's own state is not looked at (items 1 to 3 win over item 4). No Binding of this Attempt
 * with this very Session can exist for an UNKNOWN Attempt (3b writes both together): that is a defect, not an outcome.
 */
async function immediateFinding(
  run: Run,
  locked: Locked,
  session: CheckoutReconciliationSession,
): Promise<Finding | undefined> {
  const { order, attempt } = locked;
  await requireConsistentTotal(run, order);
  const inconsistent = (condition: CheckoutReviewCondition): Finding => ({
    reason: "PAY_BINDING_INCONSISTENT",
    condition,
  });
  if (String(session.amountTotal) !== order.total_amount) return inconsistent("AMOUNT_MISMATCH");
  if (session.currency !== order.currency) return inconsistent("CURRENCY_MISMATCH");
  if (
    session.expiresAt !==
    checkoutSessionExpiresAt(toMs(attempt.started_ms, "provider_request_started_at"))
  )
    return inconsistent("EXPIRES_AT_MISMATCH");
  if (session.createdAt + CHECKOUT_SESSION_LIFETIME_SECONDS > session.expiresAt)
    return inconsistent("CREATED_EXPIRY_WINDOW_MISMATCH");

  // The Order of a Binding is read through its Attempt (app.checkout_attempts.order_id, which migration 0018 lets the role read).
  const bindings = await run<{ attempt_id: string; session_id: string; order_id: string }>(
    `SELECT b.checkout_attempt_id::text AS attempt_id, b.stripe_checkout_session_id AS session_id,
            a.order_id::text AS order_id
       FROM app.payment_bindings b
       JOIN app.checkout_attempts a ON a.id = b.checkout_attempt_id
      WHERE b.stripe_checkout_session_id = $1 OR b.checkout_attempt_id = $2::bigint`,
    [session.sessionId, attempt.id],
  );
  // A Session ID is one Order's only (DB-PAY-002): a row of this Session whose Attempt belongs to another Order is another Order's.
  if (bindings.some((row) => row.session_id === session.sessionId && row.order_id !== order.id))
    return inconsistent("SESSION_BOUND_TO_OTHER_ORDER");
  const own = bindings.find((row) => row.attempt_id === attempt.id);
  if (own !== undefined) {
    if (own.session_id !== session.sessionId)
      return inconsistent("ATTEMPT_BINDING_SESSION_MISMATCH");
    throw new Error("UNKNOWN Checkout Attempt has a Payment Binding of the same Session");
  }
  return undefined;
}

/**
 * REL-PAY-015 item 4 (SPEC-110 §29 steps 7 and 9), reported in the order of the specification: the Order's State, the Payment
 * Deadline, the resources. The resources are read first and the Payment Deadline last: its clock_timestamp() is the last statement
 * before the writes, so time spent on the resource check (a wait, a stall) is not left out of the judgement (§29 step 9, PR #175
 * review 2). A Payment Deadline that has passed still wins over resources that are not held.
 */
async function bindBlocker(
  run: Run,
  locked: Locked,
  session: CheckoutReconciliationSession,
): Promise<Finding | undefined> {
  const { order } = locked;
  const unresolved = (condition: CheckoutReviewCondition): Finding => ({
    reason: "PAY_CHECKOUT_RESULT_UNRESOLVED",
    condition,
  });
  if (order.state !== "PREPARED") return unresolved("ORDER_NOT_PREPARED");
  const held = await resourcesHeld(run, order.id);
  // bind_now: clock_timestamp() read once, after every lock and every other read, directly before the writes.
  const deadline = (
    await run<{ ahead: boolean }>(
      `WITH n AS MATERIALIZED (SELECT clock_timestamp() AS now),
            d AS (SELECT to_timestamp($1::double precision) + make_interval(secs => $2::double precision) AS deadline)
       SELECT (d.deadline > n.now) AS ahead FROM n CROSS JOIN d`,
      [session.createdAt, CHECKOUT_SESSION_LIFETIME_SECONDS],
    )
  )[0];
  if (deadline === undefined) throw new Error("Deadline check returned no row");
  if (!deadline.ahead) return unresolved("PAYMENT_DEADLINE_PASSED");
  if (!held) return unresolved("RESOURCES_NOT_HELD");
  return undefined;
}

export function createCheckoutReconciliationRepository(
  pool: Pool,
  deps?: CheckoutReconciliationRepositoryDeps,
): CheckoutReconciliationStore {
  const monotonic = checkDeps(deps);

  /** The item's deadline (monotonic) as a `performance.now()` value for `transaction()`: the time left to it, from now on that clock. */
  const transactionLimits = (limits: CheckoutReconciliationLimits | undefined) =>
    limits === undefined
      ? {}
      : {
          deadlineAt: performance.now() + (limits.deadlineAt - readMonotonic(monotonic)),
          ...(limits.signal === undefined ? {} : { signal: limits.signal }),
        };

  async function single<T extends { status: string }>(
    name: string,
    limits: CheckoutReconciliationLimits | undefined,
    work: (client: PoolClient, run: Run) => Promise<T>,
  ): Promise<T | { status: "commit_unknown" } | { status: "unavailable" }> {
    try {
      const done = await transaction(pool, (client) => work(client, runOn(client)), {
        queryName: `${QUERY_PREFIX}.${name}`,
        ...transactionLimits(limits),
      });
      return done.status === "committed" ? done.value : { status: "commit_unknown" };
    } catch (error) {
      if (isDatabaseTemporaryFailure(error)) return { status: "unavailable" };
      throw error;
    }
  }

  async function claimWork(
    client: PoolClient,
    run: Run,
    input: AttemptInput,
  ): Promise<CheckoutClaimResult> {
    const locked = await lockOrderAndAttempt(run, input.checkoutAttemptRef);
    if (locked === undefined) return { status: "not_target", reason: "NOT_FOUND" };
    const { order, attempt } = locked;
    // A Karaoke purchase has no Checkout Operation yet (API-PUR-KRK-001 is not registered): it is not a target.
    if (!isServedPurpose(order)) return { status: "not_target", reason: "UNSUPPORTED_PURPOSE" };
    const settled = settledOf(attempt);
    if (settled !== undefined) return settled;
    if (attempt.started_ms === null) {
      if (attempt.creation_result === "PENDING")
        return { status: "not_target", reason: "NOT_STARTED" };
      throw new Error("UNKNOWN Checkout Attempt has no request start");
    }

    // The monotonic clock is read directly before the statement that reads clock_timestamp(), after the locks: the 30 minute
    // deadline handed back is this value plus the time left to it on the database clock (the pair of SPEC-110 §29 steps 3 and 12).
    const mono = readMonotonic(monotonic);
    const timing = (
      await run<{ stale: boolean; past_limit: boolean; remaining_ms: string }>(
        `WITH n AS MATERIALIZED (SELECT clock_timestamp() AS now)
         SELECT (a.provider_request_started_at < n.now - make_interval(secs => ${STALE_PENDING_SECONDS})) AS stale,
                (n.now > a.provider_request_started_at + make_interval(secs => ${RECONCILIATION_WINDOW_SECONDS})) AS past_limit,
                ${remainingMs(`(a.provider_request_started_at + make_interval(secs => ${RECONCILIATION_WINDOW_SECONDS}))`)} AS remaining_ms
           FROM app.checkout_attempts a CROSS JOIN n WHERE a.id = $1::bigint`,
        [attempt.id],
      )
    )[0];
    if (timing === undefined) throw new Error("Timing judgement returned no row");

    let converted = false;
    if (attempt.creation_result === "PENDING") {
      // REL-PAY-013: exactly 60 seconds is still in progress. The conversion is the reconciliation's own, in this transaction.
      if (!timing.stale) return { status: "not_target", reason: "PENDING_IN_PROGRESS" };
      const done = await run(
        `UPDATE app.checkout_attempts
            SET creation_result = 'UNKNOWN', updated_at = transaction_timestamp()
          WHERE id = $1::bigint AND creation_result = 'PENDING' RETURNING id`,
        [attempt.id],
      );
      if (done.length !== 1) throw new Error("Checkout Attempt conversion matched no row");
      converted = true;
    }

    const unknown: Locked = { order, attempt: { ...attempt, creation_result: "UNKNOWN" } };
    if (timing.past_limit)
      // REL-PAY-005 / REL-PAY-015: past 30 minutes the Provider is not called; the result is unresolved.
      return {
        ...(await recordReview(client, run, unknown, input.execution, {
          reason: "PAY_CHECKOUT_RESULT_UNRESOLVED",
          condition: "UNRESOLVED_AFTER_30_MINUTES",
          providerStatus: "unavailable",
        })),
        converted,
        businessCauseRef: order.purchase_cause_key,
      };
    return {
      status: "proceed",
      converted,
      orderRef: order.public_ref,
      request: await requestSnapshot(run, order, {
        publicRef: attempt.public_ref,
        key: attempt.stripe_idempotency_key,
        startedMs: toMs(attempt.started_ms, "provider_request_started_at"),
      }),
      providerCallDeadlineMs: mono + toMs(timing.remaining_ms, "remaining_ms"),
    };
  }

  async function precheckWork(
    client: PoolClient,
    run: Run,
    input: AttemptInput & { readonly session: CheckoutReconciliationSession },
  ): Promise<CheckoutPrecheckResult> {
    const locked = await lockOrderAndAttempt(run, input.checkoutAttemptRef);
    if (locked === undefined) throw new Error("Checkout Attempt not found");
    if (!isServedPurpose(locked.order))
      throw new Error("Checkout is not supported for this Order purpose");
    const settled = settledOf(locked.attempt);
    if (settled !== undefined) return settled;
    requireUnknown(locked.attempt);
    const finding = await immediateFinding(run, locked, input.session);
    if (finding === undefined) return { status: "continue" };
    // REL-PAY-015 items 1 to 3 judged before the lookup: the Session's status is the answer's, which the creator accepts only as `open`.
    return recordReview(client, run, locked, input.execution, {
      ...finding,
      providerStatus: "open",
    });
  }

  async function markFailedWork(
    client: PoolClient,
    run: Run,
    input: AttemptInput,
  ): Promise<CheckoutMarkFailedResult> {
    const locked = await lockOrderAndAttempt(run, input.checkoutAttemptRef);
    if (locked === undefined) throw new Error("Checkout Attempt not found");
    const { order, attempt } = locked;
    if (!isServedPurpose(order))
      throw new Error("Checkout is not supported for this Order purpose");
    const settled = settledOf(attempt);
    if (settled !== undefined) return settled;
    requireUnknown(attempt);
    // REL-PAY-014: only the Attempt changes. The Order (it may be REVIEW_REQUIRED, or terminal) and the Case stay as they are.
    const done = await run(
      `UPDATE app.checkout_attempts
          SET creation_result = 'FAILED', provider_response_at = transaction_timestamp(),
              last_error_code = $2, updated_at = transaction_timestamp()
        WHERE id = $1::bigint AND creation_result = 'UNKNOWN' RETURNING id`,
      [attempt.id, FAILED_ERROR_CODE],
    );
    if (done.length !== 1) throw new Error("Checkout Attempt FAILED update matched no row");
    // SPEC-160 section 37: an unresolved Case of the Attempt (REL-PAY-014 leaves it as it is) is named in the Audit Event.
    const openCase = (
      await run<{ public_ref: string }>(
        `SELECT public_ref::text AS public_ref FROM app.consistency_review_cases
          WHERE checkout_attempt_id = $1::bigint AND resolved_at IS NULL
          ORDER BY dedupe_key LIMIT 1`,
        [attempt.id],
      )
    )[0];
    await writeRecoveryAudit(client, {
      execution: input.execution,
      order,
      attempt,
      ...(openCase === undefined ? {} : { caseRef: openCase.public_ref }),
      target: "CHECKOUT_ATTEMPT",
      kind: "CHECKOUT_FAILED",
      beforeState: "UNKNOWN",
      afterState: "FAILED",
      changedFields: ["creation_result"],
    });
    return { status: "failed", orderRef: order.public_ref };
  }

  async function bindWork(
    client: PoolClient,
    run: Run,
    input: AttemptInput & {
      readonly session: CheckoutReconciliationSession;
      readonly lookup: { readonly status: "open" | "complete" };
      readonly lookupStartedAtMs: number;
    },
  ): Promise<CheckoutBindResult> {
    const locked = await lockOrderAndAttempt(run, input.checkoutAttemptRef);
    if (locked === undefined) throw new Error("Checkout Attempt not found");
    const { order, attempt } = locked;
    if (!isServedPurpose(order))
      throw new Error("Checkout is not supported for this Order purpose");
    const settled = settledOf(attempt);
    if (settled !== undefined) return settled;
    requireUnknown(attempt);
    const { session } = input;
    const providerStatus = input.lookup.status;

    // Items 1 to 3 again (a Binding can appear after the pre-check): they follow from the answer and the Bindings, not from the
    // lookup, so a stale lookup does not hide them; the Case carries the lookup's status (SPEC-150 section 43 provider_status).
    const immediate = await immediateFinding(run, locked, session);
    if (immediate !== undefined)
      return recordReview(client, run, locked, input.execution, { ...immediate, providerStatus });

    // REL-PAY-014: an `open` lookup is used only within 15 seconds of the monotonic value read before it was sent, judged after
    // every lock and before anything else is written. A stale one writes nothing: the item is deferred (not FAILED, not a Case).
    // This comes before item 4, which rests on the lookup's current status (PR #175 review, plan v2.4).
    if (
      providerStatus === "open" &&
      readMonotonic(monotonic) - input.lookupStartedAtMs > LOOKUP_FRESHNESS_MS
    )
      return { status: "stale_lookup" };

    // Item 4: the Order, the Payment Deadline or the resources no longer allow the bind of a Session the lookup says is open or complete.
    const blocker = await bindBlocker(run, locked, session);
    if (blocker !== undefined)
      return recordReview(client, run, locked, input.execution, { ...blocker, providerStatus });

    // The Binding, the Attempt and the Order change together. A Session ID another Order took after the reads is the last
    // defence of uq_payment_bindings_stripe_checkout_session_id (REL-PAY-015 item 2, REL-DB-002): an outcome, never a throw.
    await client.query(`SAVEPOINT ${BIND_SAVEPOINT}`);
    try {
      await run(
        `INSERT INTO app.payment_bindings (order_id, checkout_attempt_id, stripe_checkout_session_id,
                                           checkout_session_created_at, amount_total, currency)
         VALUES ($1::bigint, $2::bigint, $3, to_timestamp($4::double precision), $5::bigint, $6)`,
        [
          order.id,
          attempt.id,
          session.sessionId,
          session.createdAt,
          order.total_amount,
          order.currency,
        ],
      );
    } catch (error) {
      const failure = error as { code?: unknown; constraint?: unknown };
      if (
        failure.code === "23505" &&
        failure.constraint === "uq_payment_bindings_stripe_checkout_session_id"
      ) {
        await client.query(`ROLLBACK TO SAVEPOINT ${BIND_SAVEPOINT}`);
        return recordReview(client, run, locked, input.execution, {
          reason: "PAY_BINDING_INCONSISTENT",
          condition: "SESSION_BOUND_TO_OTHER_ORDER",
          providerStatus,
        });
      }
      throw error;
    }
    const completed = await run(
      `UPDATE app.checkout_attempts
          SET creation_result = 'SUCCEEDED', provider_response_at = transaction_timestamp(),
              updated_at = transaction_timestamp()
        WHERE id = $1::bigint AND creation_result = 'UNKNOWN' RETURNING id`,
      [attempt.id],
    );
    if (completed.length !== 1) throw new Error("Checkout Attempt completion matched no row");
    const moved = await run(
      `UPDATE app.orders SET state = 'AWAITING_PAYMENT', updated_at = transaction_timestamp()
        WHERE id = $1::bigint AND state = 'PREPARED' RETURNING id`,
      [order.id],
    );
    if (moved.length !== 1) throw new Error("Order state change matched no row");
    await writeRecoveryAudit(client, {
      execution: input.execution,
      order,
      attempt,
      target: "CHECKOUT_ATTEMPT",
      kind: "CHECKOUT_BOUND",
      beforeState: "UNKNOWN",
      afterState: "SUCCEEDED",
      changedFields: ["creation_result", "state"],
    });
    return { status: "bound", orderRef: order.public_ref };
  }

  return {
    /** T1: see the header. Defects (a missing privilege, an UNKNOWN Attempt without a request start) throw. */
    async claim(rawInput, rawLimits) {
      const input = checkAttemptInput(rawInput);
      const limits = checkLimits(rawLimits);
      return single("claim", limits, (client, run) => claimWork(client, run, input));
    },

    /** T2: REL-PAY-015 items 1 to 3 on the Provider's answer, before the lookup. */
    async precheck(rawInput, rawLimits) {
      const input = checkAttemptInput(rawInput, ["session"]) as AttemptInput & {
        session: CheckoutReconciliationSession;
      };
      checkSession(input.session);
      const limits = checkLimits(rawLimits);
      return single("precheck", limits, (client, run) => precheckWork(client, run, input));
    },

    /** T3: the lookup said expired + unpaid (REL-PAY-014): the Attempt is FAILED, nothing else changes. */
    async markFailed(rawInput, rawLimits) {
      const input = checkAttemptInput(rawInput);
      const limits = checkLimits(rawLimits);
      return single("mark_failed", limits, (client, run) => markFailedWork(client, run, input));
    },

    /** T4: transaction B for the reconciliation. `lookupStartedAtMs` is the monotonic value read before the lookup was sent. */
    async bind(rawInput, rawLimits) {
      const input = checkAttemptInput(rawInput, [
        "session",
        "lookup",
        "lookupStartedAtMs",
      ]) as AttemptInput & {
        session: CheckoutReconciliationSession;
        lookup: { status: "open" | "complete" };
        lookupStartedAtMs: number;
      };
      checkSession(input.session);
      requireExactKeys(input.lookup, ["status"], "lookup");
      if (input.lookup.status !== "open" && input.lookup.status !== "complete")
        throw new RangeError("lookup status must be open or complete");
      if (typeof input.lookupStartedAtMs !== "number" || !Number.isFinite(input.lookupStartedAtMs))
        throw new RangeError("lookupStartedAtMs must be a finite number");
      const limits = checkLimits(rawLimits);
      return single("bind", limits, (client, run) => bindWork(client, run, input));
    },
  };
}
