// SPEC-110 section 32 step 16 (REL-WHK-004, DB-PAY-005): the one conditional UPDATE that records what became of a Stripe
// Webhook Receipt. It runs last in the transaction that changed the domain, or alone. The condition is the processing state
// and the `updated_at` the request read when it created, took over or read the Receipt, at PostgreSQL's microseconds: a
// request whose Receipt was taken over updates no row, and its caller rolls the transaction back.

import type { ConfirmationReceipt } from "@off-r39x/application/entry-confirmation";
import type { WebhookLimits, WebhookRetryableCode } from "@off-r39x/application/payment-webhook";
import type { PoolClient } from "pg";

const EVENT_ID = /^evt_[A-Za-z0-9_]{1,250}$/;
const RECEIPT_VERSION = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Refuses a malformed Receipt reference before the database is touched. The error names no value. */
export function checkReceipt(value: unknown): ConfirmationReceipt {
  if (!isRecord(value)) throw new RangeError("receipt must be an object");
  const keys = Object.keys(value).sort().join();
  if (keys !== "expectedState,expectedUpdatedAt,stripeEventId")
    throw new RangeError("receipt has an unexpected or missing field");
  const { stripeEventId, expectedState, expectedUpdatedAt } = value;
  if (typeof stripeEventId !== "string" || !EVENT_ID.test(stripeEventId))
    throw new RangeError("stripeEventId has an invalid form");
  if (expectedState !== "RECEIVED" && expectedState !== "FAILED_RETRYABLE")
    throw new RangeError("expectedState is not RECEIVED or FAILED_RETRYABLE");
  if (typeof expectedUpdatedAt !== "string" || !RECEIPT_VERSION.test(expectedUpdatedAt))
    throw new RangeError("expectedUpdatedAt has an invalid form");
  return { stripeEventId, expectedState, expectedUpdatedAt };
}

/** The caller's limits as `transaction()` takes them; undefined when the caller has none. */
export function checkLimits(value: unknown): WebhookLimits | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new RangeError("limits must be an object");
  if (Object.keys(value).some((key) => key !== "deadlineAt" && key !== "signal"))
    throw new RangeError("limits has an unexpected field");
  const { deadlineAt, signal } = value;
  if (typeof deadlineAt !== "number" || !Number.isFinite(deadlineAt))
    throw new RangeError("deadlineAt must be a finite number");
  if (signal !== undefined && !(signal instanceof AbortSignal))
    throw new RangeError("signal must be an AbortSignal");
  return signal === undefined ? { deadlineAt } : { deadlineAt, signal };
}

/** True when it updated the row. False means another request owns the Receipt: the caller must roll everything back. */
export async function finishReceipt(
  client: PoolClient,
  receipt: ConfirmationReceipt,
  state: "PROCESSED" | "IGNORED" | "REVIEW_REQUIRED" | "FAILED_RETRYABLE",
  errorCode: WebhookRetryableCode | null = null,
): Promise<boolean> {
  const updated = await client.query(
    `UPDATE app.webhook_receipts
        SET processing_state = $4,
            processed_at = CASE WHEN $4 = 'PROCESSED' THEN transaction_timestamp() END,
            last_error_code = $5, updated_at = transaction_timestamp()
      WHERE stripe_event_id = $1 AND processing_state = $2 AND updated_at = $3::timestamptz`,
    [receipt.stripeEventId, receipt.expectedState, receipt.expectedUpdatedAt, state, errorCode],
  );
  return updated.rowCount === 1;
}
