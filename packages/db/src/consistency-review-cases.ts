import {
  type LatePaymentCaseInput,
  latePaymentCaseInputSchema,
  type OrderReleaseCounterCaseInput,
  orderReleaseCounterCaseInputSchema,
  type PaymentConfirmationCaseInput,
  paymentConfirmationCaseInputSchema,
  type QrTokenCorrelationCaseInput,
  qrTokenCorrelationCaseInputSchema,
  type ReviewCaseOpenInput,
  reviewCaseOpenInputSchema,
} from "@off-r39x/application/review-case";
import { DrizzleQueryError, eq, type SQL, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { PgDialect } from "drizzle-orm/pg-core";
import type { PoolClient } from "pg";
import { consistencyReviewCases } from "./schema/cross-functional.ts";

// Consistency Review Case opening (SPEC-100 §43, SPEC-150 §43-§44; DB-XFN-002..004, REL-REC-007..009, REL-REC-013,
// REL-REC-016, REL-AUTH-009; UCR-100-004). The adapter of the PR-S0-5 port (packages/application/src/review-case.ts).
//
// It works on the caller's transaction, as `insertAuditEvent` and `claimTransportIdempotency` do: it never opens a
// connection or a transaction, never retries and never logs. The reselect is a Drizzle builder statement; the INSERT
// is an `sql` template over the table declaration's identifiers with only three columns (a DEV-DB-004 exception,
// explained in openConsistencyReviewCase). A failure from PostgreSQL is rethrown as the driver's own error so that
// `transaction()` can classify it by SQLSTATE. The input is checked before anything reaches the database, and a
// rejection names no value. The lifecycle event of SPEC-160 OBS-REC-004 is the caller's, after commit: the result says
// whether the Case was opened or already existed.
//
// Plan U-1: SPEC-150 REL-REC-007 fixes only the form of the dedupe key; the primary entity type and the cause
// discriminator of each reason are defined for AUTH_PROFILE_RELATION_INCONSISTENT alone (REL-REC-016). Every other
// reason is refused until UCR-150-004 defines its key, so that no caller invents one.

/**
 * `opened`: a new Case. `existing`: the Case of the same dedupe key, unresolved or resolved (REL-AUTH-009 converges
 * on it either way). `caseRef` is the Case Public Reference (SPEC-160 Consistency Review Reference); the Auth
 * Subject, the dedupe key and the Internal ID never leave this module (DB-XFN-004, DEV-TS-005).
 */
export type ConsistencyReviewCaseOpenResult = {
  readonly status: "opened" | "existing";
  readonly caseRef: string;
  readonly resolved: boolean;
};

const AUTH_PROFILE_REASON = "AUTH_PROFILE_RELATION_INCONSISTENT";

// drizzle-orm wraps driver errors in DrizzleQueryError (SQL text and bound values in its message, SQLSTATE on
// `cause`). Rethrow the driver's own error, as insertAuditEvent and the Profile repository do; the wrapper's message
// would carry the Auth Subject and the dedupe key.
function driverError(error: unknown): unknown {
  return error instanceof DrizzleQueryError && error.cause !== undefined ? error.cause : error;
}

/**
 * Opens the Case of `input` on the caller's transaction, or converges on the Case of the same dedupe key
 * (DB-XFN-002). REL-REC-016: `r150:AUTH_PROFILE_RELATION_INCONSISTENT:auth_subject:<auth_subject>:epoch-<n>`, where
 * the caller counts `<n>` (resolved Cases + 1) in the same statement as the 0-row reselect. REL-AUTH-009: the Case
 * names the Auth Subject only and details keep the column default {}. The INSERT ... ON CONFLICT DO NOTHING waits
 * for a concurrent transaction that holds the same key; the reselect is a separate statement, so under READ
 * COMMITTED it sees that transaction's committed Case. A reselect that finds nothing is an error, never a second
 * INSERT.
 */
export async function openConsistencyReviewCase(
  tx: PoolClient,
  input: ReviewCaseOpenInput,
): Promise<ConsistencyReviewCaseOpenResult> {
  const parsed = reviewCaseOpenInputSchema.safeParse(input);
  if (!parsed.success) throw new Error("Invalid consistency review case input");
  const checked = parsed.data;
  if (checked.reasonCode !== AUTH_PROFILE_REASON)
    throw new Error("Consistency review dedupe key is not specified for this reason (UCR-150-004)");
  const dedupeKey = `r150:${AUTH_PROFILE_REASON}:auth_subject:${checked.authSubject}:epoch-${checked.epoch}`;
  return insertOrReselect(tx, dedupeKey, AUTH_PROFILE_REASON, {
    column: "authSubject",
    value: checked.authSubject,
  });
}

type CaseTarget =
  | { readonly column: "authSubject"; readonly value: string }
  | { readonly column: "orderDetails"; readonly orderId: bigint; readonly details: string }
  | {
      readonly column: "orderBindingDetails";
      readonly orderId: bigint;
      readonly paymentBindingId: bigint;
      readonly details: string;
    }
  | {
      readonly column: "checkoutAttempt";
      readonly orderId: bigint;
      readonly checkoutAttemptId: bigint;
      readonly details: string;
    }
  | {
      readonly column: "entryTicketDetails";
      readonly entryTicketId: bigint;
      readonly details: string;
    };

// The INSERT and the reselect the two openers share. The INSERT is an `sql` template over the table declaration's
// identifiers (a DEV-DB-004 exception) naming only the columns app_api_runtime may write, and the reselect is a Drizzle
// builder statement; see openConsistencyReviewCase. A PostgreSQL failure is rethrown as the driver's own error.
async function insertOrReselect(
  tx: PoolClient,
  dedupeKey: string,
  reasonCode: string,
  target: CaseTarget,
): Promise<ConsistencyReviewCaseOpenResult> {
  const t = consistencyReviewCases;
  const db = drizzle(tx);
  try {
    // DEV-DB-004 exception: a raw `sql` INSERT. app_api_runtime holds INSERT on a few columns only (migrations 0012 and
    // 0014, SEC-DB-001), and Drizzle's insert lists every other column as `default`, which PostgreSQL refuses without a
    // privilege on it (42501); claimTransportIdempotency is the precedent (0005). Identifiers come from the table
    // declaration (the column list is unqualified, as INSERT requires) and values are bound. It is sent in array row
    // mode, as every Drizzle statement of the transaction is.
    let columns: SQL;
    let values: SQL;
    switch (target.column) {
      case "authSubject":
        columns = sql`${sql.identifier(t.authSubject.name)}`;
        values = sql`${target.value}`;
        break;
      case "orderDetails":
        columns = sql`${sql.identifier(t.orderId.name)}, ${sql.identifier(t.details.name)}`;
        values = sql`${target.orderId.toString()}::bigint, ${target.details}::jsonb`;
        break;
      case "checkoutAttempt":
        // REL-REC-020: the two target foreign keys of a Checkout Case, and the details snapshot.
        columns = sql`${sql.identifier(t.orderId.name)}, ${sql.identifier(t.checkoutAttemptId.name)}, ${sql.identifier(t.details.name)}`;
        values = sql`${target.orderId.toString()}::bigint, ${target.checkoutAttemptId.toString()}::bigint, ${target.details}::jsonb`;
        break;
      case "orderBindingDetails":
        // REL-REC-021: the Order and Payment Binding targets of a Business Confirmation Case, and the details snapshot.
        columns = sql`${sql.identifier(t.orderId.name)}, ${sql.identifier(t.paymentBindingId.name)}, ${sql.identifier(t.details.name)}`;
        values = sql`${target.orderId.toString()}::bigint, ${target.paymentBindingId.toString()}::bigint, ${target.details}::jsonb`;
        break;
      case "entryTicketDetails":
        // REL-REC-023: the Entry Ticket is the only target of a QR Token Case, and the details snapshot.
        columns = sql`${sql.identifier(t.entryTicketId.name)}, ${sql.identifier(t.details.name)}`;
        values = sql`${target.entryTicketId.toString()}::bigint, ${target.details}::jsonb`;
        break;
    }
    const insert = new PgDialect().sqlToQuery(
      sql`INSERT INTO ${t} (${sql.identifier(t.dedupeKey.name)}, ${sql.identifier(t.reasonCode.name)}, ${columns})
          VALUES (${dedupeKey}, ${reasonCode}, ${values})
          ON CONFLICT (${sql.identifier(t.dedupeKey.name)}) DO NOTHING
          RETURNING ${sql.identifier(t.publicRef.name)}`,
    );
    const inserted = (
      await tx.query<[string]>({ text: insert.sql, rowMode: "array" }, insert.params)
    ).rows;
    const opened = inserted[0];
    if (opened !== undefined) return { status: "opened", caseRef: opened[0], resolved: false };
    const existing = await db
      .select({ publicRef: t.publicRef, resolved: sql<boolean>`${t.resolvedAt} IS NOT NULL` })
      .from(t)
      .where(eq(t.dedupeKey, dedupeKey));
    const row = existing[0];
    if (existing.length !== 1 || row === undefined)
      throw new Error("Consistency review case reselect cardinality violation");
    return { status: "existing", caseRef: row.publicRef, resolved: row.resolved };
  } catch (error) {
    throw driverError(error);
  }
}

/**
 * REL-REC-018 / REL-REC-019 (UCR-150-006): opens the Case of an Order release that found a counter below the HELD
 * quantity, or converges on the Case of the same dedupe key, resolved or not. The key is
 * `r150:<reason>:order:<order_ref>:epoch-<n>`; the caller counts `<n>` (resolved Cases of the same reason and Order
 * plus one) under the Order lock. The only target is `order_id` and details are `{"target_refs": [...]}`: details
 * of an existing Case are never updated, so they stay the snapshot of its creation. Like openConsistencyReviewCase it
 * works on the caller's transaction and never retries or logs; the generic function keeps refusing these two reasons.
 */
export async function openOrderReleaseCounterCase(
  tx: PoolClient,
  input: OrderReleaseCounterCaseInput,
): Promise<ConsistencyReviewCaseOpenResult> {
  const parsed = orderReleaseCounterCaseInputSchema.safeParse(input);
  if (!parsed.success) throw new Error("Invalid consistency review case input");
  const checked = parsed.data;
  const dedupeKey = `r150:${checked.reasonCode}:order:${checked.orderRef}:epoch-${checked.epoch}`;
  return insertOrReselect(tx, dedupeKey, checked.reasonCode, {
    column: "orderDetails",
    orderId: checked.orderId,
    details: JSON.stringify({ target_refs: checked.targetRefs }),
  });
}

/**
 * REL-PAY-017 / REL-REC-021 (UCR-150-011): opens the Case of a Business Confirmation transaction whose precondition
 * does not hold, or converges on the Case of the same dedupe key, resolved or not, without aborting the transaction
 * (unlike REL-REC-020, a conflict is not a rollback: the Order and the Receipt are recorded next). The key is
 * `r150:PAY_CONFIRMATION_INCONSISTENT:order:<order_ref>:epoch-<n>`; the caller counts `<n>` under the Order lock. The
 * targets are order_id and payment_binding_id and details are `{"condition": ...}`: details of an existing Case are
 * never updated, so they stay the snapshot of its creation. Like the other openers it works on the caller's
 * transaction and never retries or logs.
 */
export async function openPaymentConfirmationCase(
  tx: PoolClient,
  input: PaymentConfirmationCaseInput,
): Promise<ConsistencyReviewCaseOpenResult> {
  const parsed = paymentConfirmationCaseInputSchema.safeParse(input);
  if (!parsed.success) throw new Error("Invalid consistency review case input");
  const checked = parsed.data;
  const reasonCode = "PAY_CONFIRMATION_INCONSISTENT";
  const dedupeKey = `r150:${reasonCode}:order:${checked.orderRef}:epoch-${checked.epoch}`;
  return insertOrReselect(tx, dedupeKey, reasonCode, {
    column: "orderBindingDetails",
    orderId: checked.orderId,
    paymentBindingId: checked.paymentBindingId,
    details: JSON.stringify({ condition: checked.condition }),
  });
}

/**
 * REL-PAY-018 / REL-REC-022 (UCR-150-012): opens the Case of a payment that succeeded for an Order already in an unpaid
 * terminal state, or converges on the Case of the same dedupe key, resolved or not, without aborting the transaction (the
 * Receipt is recorded next). The key is `r150:PAY_LATE_SUCCESS_RESOURCE_REUSED:order:<order_ref>:epoch-<n>`, the targets
 * are order_id and payment_binding_id, and details are `{}`. It works on the caller's transaction and never retries or logs.
 */
export async function openLatePaymentCase(
  tx: PoolClient,
  input: LatePaymentCaseInput,
): Promise<ConsistencyReviewCaseOpenResult> {
  const parsed = latePaymentCaseInputSchema.safeParse(input);
  if (!parsed.success) throw new Error("Invalid consistency review case input");
  const checked = parsed.data;
  const reasonCode = "PAY_LATE_SUCCESS_RESOURCE_REUSED";
  const dedupeKey = `r150:${reasonCode}:order:${checked.orderRef}:epoch-${checked.epoch}`;
  return insertOrReselect(tx, dedupeKey, reasonCode, {
    column: "orderBindingDetails",
    orderId: checked.orderId,
    paymentBindingId: checked.paymentBindingId,
    details: "{}",
  });
}

/**
 * REL-TQR-007 / REL-REC-023 (UCR-110-035): opens the Case of an ACTIVE QR Token that cannot be reopened, or converges on
 * the Case of the same dedupe key, resolved or not. The key is
 * `r150:TQR_TOKEN_CORRELATION_INCONSISTENT:entry_ticket:<ticket_ref>:epoch-<n>`; the caller counts `<n>` in the statement
 * that reads the Token again. The only target is entry_ticket_id and details are `{"condition": ...}`: details of an
 * existing Case are never updated. Like the other openers it works on the caller's transaction and never retries or logs;
 * the generic function keeps refusing this reason.
 */
export async function openQrTokenCorrelationCase(
  tx: PoolClient,
  input: QrTokenCorrelationCaseInput,
): Promise<ConsistencyReviewCaseOpenResult> {
  const parsed = qrTokenCorrelationCaseInputSchema.safeParse(input);
  if (!parsed.success) throw new Error("Invalid consistency review case input");
  const checked = parsed.data;
  const reasonCode = "TQR_TOKEN_CORRELATION_INCONSISTENT";
  const dedupeKey = `r150:${reasonCode}:entry_ticket:${checked.ticketRef}:epoch-${checked.epoch}`;
  return insertOrReselect(tx, dedupeKey, reasonCode, {
    column: "entryTicketDetails",
    entryTicketId: checked.entryTicketId,
    details: JSON.stringify({ condition: checked.condition }),
  });
}

/** SPEC-150 REL-REC-020: the two reasons and the conditions of a Checkout reconciliation Case, and the `provider_status` values. */
export const CHECKOUT_RECONCILIATION_REASONS = [
  "PAY_BINDING_INCONSISTENT",
  "PAY_CHECKOUT_RESULT_UNRESOLVED",
] as const;
export const CHECKOUT_RECONCILIATION_CONDITIONS = [
  "AMOUNT_MISMATCH",
  "CURRENCY_MISMATCH",
  "EXPIRES_AT_MISMATCH",
  "CREATED_EXPIRY_WINDOW_MISMATCH",
  "SESSION_BOUND_TO_OTHER_ORDER",
  "ATTEMPT_BINDING_SESSION_MISMATCH",
  "ORDER_NOT_PREPARED",
  "PAYMENT_DEADLINE_PASSED",
  "RESOURCES_NOT_HELD",
  "KARAOKE_TIME_CONDITION_FAILED",
  "UNRESOLVED_AFTER_30_MINUTES",
] as const;
export const CHECKOUT_RECONCILIATION_PROVIDER_STATUSES = [
  "open",
  "complete",
  "expired",
  "unavailable",
] as const;

export type CheckoutReconciliationCaseInput = {
  readonly orderId: bigint;
  readonly checkoutAttemptId: bigint;
  /** The Attempt's public_ref (a lowercase canonical UUID). */
  readonly checkoutAttemptRef: string;
  readonly reasonCode: (typeof CHECKOUT_RECONCILIATION_REASONS)[number];
  /** One of CHECKOUT_RECONCILIATION_CONDITIONS; checked at run time (a value outside the REL-REC-020 table is refused). */
  readonly condition: string;
  readonly providerStatus: (typeof CHECKOUT_RECONCILIATION_PROVIDER_STATUSES)[number];
  /** Resolved Cases of the same reason and Attempt + 1, counted by the caller under the Order -> Attempt locks. */
  readonly epoch: number;
};

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * REL-REC-020 (UCR-150-008): records the Case of a Checkout reconciliation that could not decide (REL-PAY-015), or converges
 * on the Case of the same dedupe key, resolved or not (REL-DB-002). The key is
 * `r150:<reason>:checkout_attempt:<attempt_public_ref>:epoch-<n>`; the caller counts `<n>` (resolved Cases of the same reason
 * and Attempt plus one) under the Order -> Attempt row locks. The targets are `order_id` and `checkout_attempt_id` only, and
 * `details` is `{condition, provider_status}` only: no Session ID, URL, amount or key. Details of an existing Case are never
 * updated. Like the other openers it works on the caller's transaction and never retries or logs.
 */
export async function recordCheckoutReconciliationCase(
  tx: PoolClient,
  input: CheckoutReconciliationCaseInput,
): Promise<ConsistencyReviewCaseOpenResult> {
  const checked = input as Partial<CheckoutReconciliationCaseInput> | null;
  if (
    typeof checked !== "object" ||
    checked === null ||
    typeof checked.orderId !== "bigint" ||
    typeof checked.checkoutAttemptId !== "bigint" ||
    typeof checked.checkoutAttemptRef !== "string" ||
    !CANONICAL_UUID.test(checked.checkoutAttemptRef) ||
    !(CHECKOUT_RECONCILIATION_REASONS as readonly unknown[]).includes(checked.reasonCode) ||
    !(CHECKOUT_RECONCILIATION_CONDITIONS as readonly unknown[]).includes(checked.condition) ||
    !(CHECKOUT_RECONCILIATION_PROVIDER_STATUSES as readonly unknown[]).includes(
      checked.providerStatus,
    ) ||
    typeof checked.epoch !== "number" ||
    !Number.isSafeInteger(checked.epoch) ||
    checked.epoch < 1
  )
    throw new Error("Invalid consistency review case input");
  const dedupeKey = `r150:${input.reasonCode}:checkout_attempt:${input.checkoutAttemptRef}:epoch-${input.epoch}`;
  return insertOrReselect(tx, dedupeKey, input.reasonCode, {
    column: "checkoutAttempt",
    orderId: input.orderId,
    checkoutAttemptId: input.checkoutAttemptId,
    details: JSON.stringify({
      condition: input.condition,
      provider_status: input.providerStatus,
    }),
  });
}
