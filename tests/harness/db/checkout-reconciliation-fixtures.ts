// PR-L1-3d test harness for the Checkout reconciliation (plan ref/planning/20261216-l1-3d-reconcile-checkout-attempt.md, "C1": fixtures
// and the rig). SPEC-150 section 21.2 / REL-PAY-013..015 / REL-REC-020, SPEC-070 PAY-CHK-007..011 / PAY-REC-001..002, SPEC-100
// sections 20, 43, 48, SPEC-170 section 50 item 10. Synthetic data only (Session IDs `cs_test_...`, `example.com`, `sk_test_synthetic`);
// nothing here is reachable from production code (production-no-tests, DEV-DB-016).
//
// What it builds
// - States on the administrator connection (the repositories of 3b / the reconciliation never make them): an UNKNOWN Attempt, a PENDING
//   Attempt older than 60 seconds, a terminal / REVIEW_REQUIRED Order, a Binding of another Order or of the Attempt itself with another
//   Session ID, an unresolved and a resolved Consistency Review Case (an Attempt that stays UNKNOWN after its Case was resolved is a
//   fixture-only state), and the readers that show what the reconciliation wrote (Order, Attempt, Binding, Case, Audit Event).
// This file imports nothing that PR-L1-3d has yet to write, so a test that only needs states (the grants test) fails for its own reason. The
// whole stack of one reconciliation (the rig) is in checkout-reconciliation-rig.ts.
import { randomUUID } from "node:crypto";
import type { Client, Pool } from "pg";
import type { CheckoutSessionRequest } from "../../../packages/application/src/index.ts";
import { createCheckoutAttemptRepository } from "../../../packages/db/src/index.ts";
import { createStripeCheckoutCreator } from "../../../packages/providers/stripe/src/index.ts";
import { SYNTHETIC_SECRET } from "../providers/stripe-checkout-support.ts";
import { createStripeDouble, type StripeDouble } from "../providers/stripe-double.ts";
import {
  auditEventCount,
  checkoutState,
  forceAttempt,
  insertAttempt,
  LIFETIME_SECONDS,
  MARGIN_SECONDS,
  nextSessionId,
  type PreparedOptions,
  type PreparedOrder,
  readAttempts,
  seedPreparedOrder,
  setOrderState,
  startAttempt,
} from "./checkout-attempt-fixtures.ts";

export const WEB_ORIGIN = "https://web.example.com";
/** The success and cancel URL of the Checkout the reconciliation re-sends (the same string 3c sends; Q8 `checkoutReturnUrl`). */
export const returnUrlOf = (orderRef: string): string =>
  `${WEB_ORIGIN}/purchase/orders/${orderRef}`;
export const OPERATION_ID = "RECON.CHECKOUT.UNKNOWN";
/** The Attempt must have started at least this long ago to be reconciled (REL-PAY-013). */
export const STALE_SECONDS = 120;
export const THIRTY_MINUTES_SECONDS = 1800;
/** The seeded `provider_status` values of REL-REC-020. */
export const CASE_TARGET_COLUMNS = [
  "payment_binding_id",
  "refund_record_id",
  "karaoke_slot_id",
  "karaoke_hold_id",
  "karaoke_reservation_id",
  "entry_ticket_id",
  "karaoke_ticket_id",
  "goods_order_item_id",
  "auth_subject",
] as const;

// ---- Attempts ---------------------------------------------------------------------------------------------------------

export type ReconAttempt = {
  readonly order: PreparedOrder;
  readonly ref: string;
  readonly id: string;
  /** The Stripe idempotency key of the Attempt (the same key the reconciliation re-sends). */
  readonly key: string;
  /** floor(epoch seconds) of provider_request_started_at; null when the Attempt never started. */
  readonly startedSec: number | null;
};

export type SeedAttemptOptions = {
  readonly result?: "PENDING" | "UNKNOWN" | "SUCCEEDED" | "FAILED";
  /** Seconds before the database's now(); null leaves `provider_request_started_at` NULL. Default 120 (older than REL-PAY-013's 60 s). */
  readonly startedSecondsAgo?: number | null;
  readonly order?: PreparedOrder;
  readonly orderOptions?: PreparedOptions;
};

/**
 * A PREPARED Order (the real purchase repository as `api`), the Attempt the real 3b prepare made for it (PENDING, request started
 * now, a Stripe key), then moved to the state of the case by administrator writes.
 */
export async function seedReconAttempt(
  admin: Client,
  api: Pool,
  options: SeedAttemptOptions = {},
): Promise<ReconAttempt> {
  const order = options.order ?? (await seedPreparedOrder(admin, api, options.orderOptions));
  const start = await startAttempt(createCheckoutAttemptRepository(api), order);
  const startedSecondsAgo =
    options.startedSecondsAgo === undefined ? STALE_SECONDS : options.startedSecondsAgo;
  await forceAttempt(admin, start.attemptRef, {
    result: options.result ?? "UNKNOWN",
    startedSecondsAgo,
  });
  return readReconAttempt(admin, order, start.attemptRef);
}

export async function readReconAttempt(
  admin: Client,
  order: PreparedOrder,
  attemptRef: string,
): Promise<ReconAttempt> {
  const row = (await readAttempts(admin, order.orderId)).find((entry) => entry.ref === attemptRef);
  if (row === undefined) throw new Error("the Attempt was not found");
  return { order, ref: row.ref, id: row.id, key: row.key, startedSec: row.startedSec };
}

/** A second Attempt row written directly on a KARAOKE Order or any Order (a state the repositories cannot reach). */
export async function seedAttemptRow(
  admin: Client,
  order: Pick<PreparedOrder, "orderId">,
  result: "PENDING" | "UNKNOWN" | "SUCCEEDED" | "FAILED",
  startedSecondsAgo: number | null,
): Promise<string> {
  return insertAttempt(admin, order.orderId, { attemptNo: 1, result, startedSecondsAgo });
}

export { setOrderState };

// ---- the Session as the Provider reports it ---------------------------------------------------------------------------------

export type SessionFacts = {
  readonly sessionId: string;
  /** Epoch seconds (Stripe `created`). */
  readonly createdAt: number;
  /** Epoch seconds (the `expires_at` the request carried). */
  readonly expiresAt: number;
  readonly amountTotal: number;
  readonly currency: string;
};

/** The request the reconciliation re-sends, rebuilt from the Order and the Attempt as the original (3c) request was (same key, params, expires_at). */
export function originalRequest(attempt: ReconAttempt): CheckoutSessionRequest {
  if (attempt.startedSec === null)
    throw new Error("an Attempt that never started has no expires_at");
  const { order } = attempt;
  return {
    idempotencyKey: attempt.key,
    orderRef: order.orderRef,
    attemptRef: attempt.ref,
    currency: order.currency,
    lineItems: order.lines.map((line) => ({
      name: line.name,
      unitAmount: line.unitAmount,
      quantity: line.quantity,
    })),
    expiresAt: attempt.startedSec + LIFETIME_SECONDS + MARGIN_SECONDS,
    successUrl: returnUrlOf(order.orderRef),
    cancelUrl: returnUrlOf(order.orderRef),
    businessCauseRef: order.causeKey,
  };
}

/** The Session of a start the way the Provider answers it: created one second after the request started (the stored Session of the double). */
export function sessionFactsFor(
  attempt: ReconAttempt,
  overrides: Partial<SessionFacts> = {},
): SessionFacts {
  if (attempt.startedSec === null) throw new Error("an Attempt that never started has no Session");
  return {
    sessionId: nextSessionId(),
    createdAt: attempt.startedSec + 1,
    expiresAt: attempt.startedSec + LIFETIME_SECONDS + MARGIN_SECONDS,
    amountTotal: Number(attempt.order.total),
    currency: attempt.order.currency,
    ...overrides,
  };
}

/**
 * The original request had reached Stripe (and only its answer was lost): the double now stores a Session for the Attempt's key. The
 * reconciliation's same-key re-send must replay exactly it (PAY-CHK-008, REL-PAY-003). Returns the Session ID (only for the fixtures
 * and for assertions; it never goes into a result).
 */
export async function originalReachedStripe(
  double: StripeDouble,
  attempt: ReconAttempt,
): Promise<string> {
  const creator = createStripeCheckoutCreator(
    SYNTHETIC_SECRET,
    "test",
    undefined,
    double.asFetch(),
  );
  const result = await creator.createCheckoutSession(originalRequest(attempt));
  if (result.kind !== "SUCCEEDED") throw new Error("the original creation was expected to succeed");
  return result.sessionId;
}

/** A double whose Sessions are created at `createdAtSec` (the Provider's clock), with a Session ID prefix of its own (one Order's only, DB-PAY-002). */
export function reconciliationDouble(createdAtSec: () => number): StripeDouble {
  return createStripeDouble({
    nowSeconds: createdAtSec,
    sessionIdPrefix: `cs_test_l3d${randomUUID().replaceAll("-", "").slice(0, 8)}_`,
  });
}

// ---- Bindings ---------------------------------------------------------------------------------------------------------------

export async function insertBinding(
  admin: Client,
  binding: {
    readonly orderId: string;
    readonly attemptId: string;
    readonly sessionId: string;
    readonly createdAtSec: number;
    readonly amount: string;
    readonly currency: string;
  },
): Promise<void> {
  await admin.query(
    `INSERT INTO app.payment_bindings (order_id, checkout_attempt_id, stripe_checkout_session_id,
                                      checkout_session_created_at, amount_total, currency)
     VALUES ($1::bigint, $2::bigint, $3, to_timestamp($4::float8), $5::bigint, $6)`,
    [
      binding.orderId,
      binding.attemptId,
      binding.sessionId,
      binding.createdAtSec,
      binding.amount,
      binding.currency,
    ],
  );
}

/** Another Order that already holds `sessionId` (a SUCCEEDED Attempt, an active Binding, AWAITING_PAYMENT): REL-PAY-015 item 2. */
export async function bindOtherOrder(
  admin: Client,
  api: Pool,
  sessionId: string,
): Promise<{ readonly order: PreparedOrder; readonly attemptId: string }> {
  const other = await seedReconAttempt(admin, api, { result: "SUCCEEDED" });
  await insertBinding(admin, {
    orderId: other.order.orderId,
    attemptId: other.id,
    sessionId,
    createdAtSec: (other.startedSec ?? 0) + 1,
    amount: other.order.total,
    currency: other.order.currency,
  });
  await setOrderState(admin, other.order.orderRef, "AWAITING_PAYMENT");
  return { order: other.order, attemptId: other.id };
}

/** The Attempt itself has a Binding of another Session ID (REL-PAY-015 item 3; a state the repositories cannot reach). */
export async function bindOwnAttemptElsewhere(
  admin: Client,
  attempt: ReconAttempt,
  sessionId = nextSessionId(),
): Promise<void> {
  await insertBinding(admin, {
    orderId: attempt.order.orderId,
    attemptId: attempt.id,
    sessionId,
    createdAtSec: (attempt.startedSec ?? 0) + 1,
    amount: attempt.order.total,
    currency: attempt.order.currency,
  });
}

// ---- Consistency Review Cases -------------------------------------------------------------------------------------------------

export type CaseRow = {
  readonly ref: string;
  readonly key: string;
  readonly reason: string;
  readonly orderId: string | null;
  readonly attemptId: string | null;
  readonly details: Record<string, unknown>;
  readonly resolved: boolean;
  /** True when no target column other than order_id and checkout_attempt_id is set (REL-REC-020's two FKs only). */
  readonly onlyOrderAndAttempt: boolean;
};

export async function readCases(
  admin: Client,
  attempt: Pick<ReconAttempt, "id">,
): Promise<CaseRow[]> {
  const nulls = CASE_TARGET_COLUMNS.map((column) => `${column} IS NULL`).join(" AND ");
  return (
    await admin.query(
      `SELECT public_ref::text AS ref, dedupe_key AS key, reason_code AS reason, order_id::text AS "orderId",
              checkout_attempt_id::text AS "attemptId", details, resolved_at IS NOT NULL AS resolved,
              (${nulls}) AS "onlyOrderAndAttempt"
         FROM app.consistency_review_cases WHERE checkout_attempt_id = $1::bigint ORDER BY id`,
      [attempt.id],
    )
  ).rows as CaseRow[];
}

export const caseKey = (
  reason: "PAY_BINDING_INCONSISTENT" | "PAY_CHECKOUT_RESULT_UNRESOLVED",
  attemptRef: string,
  epoch: number,
): string => `r150:${reason}:checkout_attempt:${attemptRef}:epoch-${epoch}`;

/** A Case row of an earlier incident, resolved or not (administrator write; resolving is API-ADM-REC-007's, not this PR's). */
export async function insertCase(
  admin: Client,
  attempt: ReconAttempt,
  options: {
    readonly reason: "PAY_BINDING_INCONSISTENT" | "PAY_CHECKOUT_RESULT_UNRESOLVED";
    readonly epoch: number;
    readonly resolved: boolean;
    readonly condition?: string;
  },
): Promise<string> {
  return (
    await admin.query(
      `INSERT INTO app.consistency_review_cases (dedupe_key, reason_code, order_id, checkout_attempt_id, details, resolved_at)
       VALUES ($1, $2, $3::bigint, $4::bigint, $5::jsonb, CASE WHEN $6::boolean THEN now() END)
       RETURNING public_ref::text AS ref`,
      [
        caseKey(options.reason, attempt.ref, options.epoch),
        options.reason,
        attempt.order.orderId,
        attempt.id,
        JSON.stringify({
          condition: options.condition ?? "AMOUNT_MISMATCH",
          provider_status: "open",
        }),
        options.resolved,
      ],
    )
  ).rows[0].ref as string;
}

/** Resolves every Case of the Attempt (the state after API-ADM-REC-007; the Attempt and the Order are not touched). */
export async function resolveCases(
  admin: Client,
  attempt: Pick<ReconAttempt, "id">,
): Promise<void> {
  await admin.query(
    "UPDATE app.consistency_review_cases SET resolved_at = now() WHERE checkout_attempt_id = $1::bigint AND resolved_at IS NULL",
    [attempt.id],
  );
}

// ---- Audit Events ---------------------------------------------------------------------------------------------------------------

export type AuditRow = {
  readonly type: string;
  readonly actorType: string;
  readonly operationId: string;
  readonly executionId: string;
  readonly recoveryId: string | null;
  /** consistency_review_ref: the Case the Audit Event refers to (SPEC-160 section 37 "repaired target + Case when present"), or null. */
  readonly reviewRef: string | null;
  readonly preconditionResult: string;
  readonly auditResult: string;
  readonly beforeState: string | null;
  readonly afterState: string | null;
  readonly summary: string;
};

/** The recovery Audit Events written under one operation execution (each call of the reconciliation has an execution ID of its own). */
export async function readAudits(admin: Client, executionId: string): Promise<AuditRow[]> {
  return (
    await admin.query(
      `SELECT audit_event_type AS type, actor_type AS "actorType", operation_id AS "operationId",
              operation_execution_id::text AS "executionId", recovery_execution_id::text AS "recoveryId",
              consistency_review_ref::text AS "reviewRef",
              precondition_result AS "preconditionResult", audit_result AS "auditResult",
              before_state AS "beforeState", after_state AS "afterState", safe_change_summary::text AS summary
         FROM app.audit_events WHERE operation_execution_id = $1::uuid ORDER BY id`,
      [executionId],
    )
  ).rows as AuditRow[];
}

/** Everything the reconciliation can write for one Attempt, to compare "nothing was written" with toEqual. */
export async function reconState(admin: Client, attempt: ReconAttempt) {
  return {
    checkout: await checkoutState(admin, attempt.order),
    cases: await readCases(admin, attempt),
    audits: await auditEventCount(admin),
  };
}

/** Every key and every string of a value, to assert that no Session ID, URL or Provider value is in a result, a Case or a log. */
export { keysOf, stringsOf } from "./checkout-attempt-fixtures.ts";
