// SPEC-070 PAY-WHK-007 / PAY-WHK-008 / PAY-IDM-003, SPEC-110 section 32 steps 6-10 (API-WHK-001), SPEC-100 section 22
// (webhook_receipts, uq_webhook_receipts_stripe_event_id), SEC-PAY-008, REL-WHK-002, DEV-DB-007, DEV-DB-010, DB-TXN-002:
// resolves the Receipt of a verified Stripe Event ID, and takes over a stale RECEIVED one. A new Event ID gets one
// RECEIVED row; a known one is reported with its current processing state and is not touched by resolve (no column,
// `updated_at` included, is written for an existing row). Database work only: no provider call is made here. It never
// receives a raw body: only the SHA-256 of the raw bytes and the minimal snapshot of the verified Event (SEC-PII-007,
// DEV-API-009).
//
// The unique index is the arbiter: INSERT ... ON CONFLICT (stripe_event_id) DO NOTHING never raises 23505, so a
// parallel delivery of the same Event ID is not a retried error but a second `existing` answer. takeOver is the
// conditional UPDATE of SPEC-110 section 32 step 9 in a transaction of its own: only the request whose statement updates
// the row continues as the same Event / Business Cause; PostgreSQL evaluates the condition again on the row a parallel
// takeover has just updated, so at most one of them wins. Moving a Receipt to PROCESSED / IGNORED / FAILED_RETRYABLE /
// REVIEW_REQUIRED belongs to webhook-result.ts (DB-PAY-005). Every input is checked before the database is touched, and a
// rejection names only a fixed field, never the offending value.
//
// Both methods report `updated_at` as UTC text with all six fractional digits (`ReceiptVersion`), never as a Date: a
// JavaScript Date keeps milliseconds only, and the finalisation of section 32 step 16 compares the value at
// PostgreSQL's precision (`updated_at = $4::timestamptz`). Step 16 only ever uses the version of a creation, of a takeover
// or of the read of a FAILED_RETRYABLE Receipt; the version of an `existing` RECEIVED (or PROCESSED / IGNORED /
// REVIEW_REQUIRED) row decides nothing and is null when the stored instant has no such form, so that it cannot turn the
// answer section 32 steps 7-9 define into a 500.

import type { WebhookEventSnapshot } from "@off-r39x/application";
import type { WebhookLimits } from "@off-r39x/application/payment-webhook";
import type { Pool } from "pg";
import { type TransactionResult, transaction } from "../transaction.ts";
import { timestampMicrosecondSql } from "../updated-at.ts";
import { checkLimits } from "./webhook-result.ts";

export type WebhookReceiptProcessingState =
  | "RECEIVED"
  | "PROCESSED"
  | "IGNORED"
  | "FAILED_RETRYABLE"
  | "REVIEW_REQUIRED";

export type ResolveWebhookReceiptInput = {
  /** The verified Event ID. */
  readonly stripeEventId: string;
  readonly eventType: string;
  readonly stripeObjectId: string | null;
  readonly stripeAccountId: string | null;
  readonly livemode: boolean;
  /** SHA-256 of the raw bytes that were verified (32 bytes). The body itself is never accepted. */
  readonly payloadSha256: Uint8Array;
  readonly canonicalSnapshot: WebhookEventSnapshot;
};

/**
 * A Receipt's `updated_at` as PostgreSQL holds it: `YYYY-MM-DDTHH:MM:SS.ffffffZ` (UTC, microseconds). Passed back as
 * `$n::timestamptz` it names exactly the same instant (SPEC-110 section 32 step 16). Only the version of a creation, of a
 * takeover or of a FAILED_RETRYABLE read is used there; an `existing` answer in another state may have none (null).
 */
export type ReceiptVersion = string;

export type WebhookReceiptResolution =
  | { readonly kind: "created"; readonly updatedAt: ReceiptVersion }
  | {
      readonly kind: "existing";
      readonly processingState: "FAILED_RETRYABLE";
      readonly updatedAt: ReceiptVersion;
    }
  | {
      readonly kind: "existing";
      readonly processingState: Exclude<WebhookReceiptProcessingState, "FAILED_RETRYABLE">;
      readonly updatedAt: ReceiptVersion | null;
    };

/** SPEC-110 section 32 step 9: `taken_over` only when this request's conditional UPDATE changed the row. */
export type WebhookReceiptTakeover =
  | { readonly kind: "taken_over"; readonly updatedAt: ReceiptVersion }
  | { readonly kind: "not_taken_over" };

const MAX_ID_LENGTH = 255;
const EVENT_ID = /^evt_[A-Za-z0-9_]+$/;
const EVENT_TYPE = /^[a-z][a-z0-9_.]{1,127}$/;
const OBJECT_ID = /^[a-z]+_[A-Za-z0-9_]+$/;
const ACCOUNT_ID = /^acct_[A-Za-z0-9_]+$/;
const PAYLOAD_DIGEST_LENGTH = 32;
const PROCESSING_STATES: readonly string[] = [
  "RECEIVED",
  "PROCESSED",
  "IGNORED",
  "FAILED_RETRYABLE",
  "REVIEW_REQUIRED",
];

// The snapshot allowlist (SPEC-100 section 22 Payload retention decision): key -> accepted value.
const SNAPSHOT_TEXT: Readonly<Record<string, RegExp>> = {
  event_id: EVENT_ID,
  event_type: EVENT_TYPE,
  object_type: /^[a-z][a-z0-9_.]{0,63}$/,
  object_id: OBJECT_ID,
  status: /^[a-z][a-z0-9_]{0,63}$/,
  payment_status: /^[a-z][a-z0-9_]{0,63}$/,
  currency: /^[a-z]{3}$/,
  payment_intent_id: /^pi_[A-Za-z0-9_]+$/,
  charge_id: /^(?:ch|py)_[A-Za-z0-9_]+$/,
};
const SNAPSHOT_COUNTS: readonly string[] = [
  "event_created",
  "amount_total",
  "amount",
  "object_created",
  "expires_at",
];
const SNAPSHOT_REQUIRED: readonly string[] = [
  "event_id",
  "event_type",
  "event_created",
  "livemode",
];

// UTC with six fractional digits whatever the session's DateStyle / TimeZone; read with the same statement as the row.
const VERSION_SQL = timestampMicrosecondSql("updated_at");
const VERSION = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

const refuse = (field: string): never => {
  throw new Error(`Invalid webhook receipt input: ${field}`);
};
const matches = (value: unknown, pattern: RegExp): boolean =>
  typeof value === "string" && value.length <= MAX_ID_LENGTH && pattern.test(value);

function checkSnapshot(snapshot: unknown): void {
  if (typeof snapshot !== "object" || snapshot === null || Array.isArray(snapshot))
    refuse("canonicalSnapshot");
  const record = snapshot as Record<string, unknown>;
  for (const key of SNAPSHOT_REQUIRED) if (!(key in record)) refuse("canonicalSnapshot");
  for (const [key, value] of Object.entries(record)) {
    const pattern = SNAPSHOT_TEXT[key];
    if (pattern !== undefined) {
      if (!matches(value, pattern)) refuse("canonicalSnapshot");
    } else if (SNAPSHOT_COUNTS.includes(key)) {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
        refuse("canonicalSnapshot");
    } else if (key === "livemode") {
      if (typeof value !== "boolean") refuse("canonicalSnapshot");
    } else refuse("canonicalSnapshot");
  }
}

function check(input: ResolveWebhookReceiptInput): void {
  if (!matches(input.stripeEventId, EVENT_ID)) refuse("stripeEventId");
  if (!matches(input.eventType, EVENT_TYPE)) refuse("eventType");
  if (input.stripeObjectId !== null && !matches(input.stripeObjectId, OBJECT_ID))
    refuse("stripeObjectId");
  if (input.stripeAccountId !== null && !matches(input.stripeAccountId, ACCOUNT_ID))
    refuse("stripeAccountId");
  if (typeof input.livemode !== "boolean") refuse("livemode");
  if (
    !(input.payloadSha256 instanceof Uint8Array) ||
    input.payloadSha256.length !== PAYLOAD_DIGEST_LENGTH
  )
    refuse("payloadSha256");
  checkSnapshot(input.canonicalSnapshot);
}

const isVersion = (value: unknown): value is ReceiptVersion =>
  typeof value === "string" && VERSION.test(value);

const versionOf = (value: unknown): ReceiptVersion => {
  if (!isVersion(value)) throw new Error("Webhook receipt invariant violated");
  return value;
};

export function createWebhookReceiptRepository(pool: Pool) {
  return {
    /**
     * The Receipt of a verified Event ID: `created` when this call inserted the RECEIVED row, `existing` with the state of
     * the row that was already there otherwise, each with the row's `updated_at` (null for an existing row that is not
     * FAILED_RETRYABLE and whose instant is outside the years 0001-9999). An existing row is never updated. A
     * temporary failure and an unknown COMMIT outcome reach the caller as `transaction()` reports them. `limits` ends
     * the transaction earlier than its own 8 s (the hard deadline of the Webhook handler, SPEC-150 section 9).
     */
    async resolve(
      input: ResolveWebhookReceiptInput,
      rawLimits?: WebhookLimits,
    ): Promise<TransactionResult<WebhookReceiptResolution>> {
      check(input);
      const limits = checkLimits(rawLimits);
      return await transaction(
        pool,
        async (client): Promise<WebhookReceiptResolution> => {
          const inserted = await client.query(
            `INSERT INTO app.webhook_receipts
               (stripe_event_id, event_type, stripe_object_id, stripe_account_id, livemode,
                processing_state, payload_sha256, canonical_snapshot)
             VALUES ($1, $2, $3, $4, $5, 'RECEIVED', $6, $7::jsonb)
             ON CONFLICT (stripe_event_id) DO NOTHING
             RETURNING processing_state, ${VERSION_SQL} AS version`,
            [
              input.stripeEventId,
              input.eventType,
              input.stripeObjectId,
              input.stripeAccountId,
              input.livemode,
              Buffer.from(input.payloadSha256),
              JSON.stringify(input.canonicalSnapshot),
            ],
          );
          if (inserted.rows.length > 0)
            return { kind: "created", updatedAt: versionOf(inserted.rows[0]?.version) };
          // READ COMMITTED: this statement takes a new snapshot, so the row the conflicting request committed is visible.
          const found = await client.query<{ processing_state: string; version: string }>(
            `SELECT processing_state, ${VERSION_SQL} AS version FROM app.webhook_receipts WHERE stripe_event_id = $1`,
            [input.stripeEventId],
          );
          const state = found.rows[0]?.processing_state;
          if (found.rows.length !== 1 || state === undefined || !PROCESSING_STATES.includes(state))
            throw new Error("Webhook receipt invariant violated");
          const processingState = state as WebhookReceiptProcessingState;
          const version = found.rows[0]?.version;
          // Step 10 dispatches with this version, so a FAILED_RETRYABLE row without one fails (500).
          if (processingState === "FAILED_RETRYABLE")
            return { kind: "existing", processingState, updatedAt: versionOf(version) };
          return {
            kind: "existing",
            processingState,
            updatedAt: isVersion(version) ? version : null,
          };
        },
        { queryName: "webhook_receipt.resolve", ...limits },
      );
    },

    /**
     * SPEC-110 section 32 step 9: the conditional UPDATE of `updated_at` of a RECEIVED Receipt whose last update is at
     * least 8 seconds (the Stripe Webhook handler hard deadline, SPEC-150 section 9) before this transaction, as the only
     * statement of its transaction. `taken_over` with the new `updated_at` when it updated the row; `not_taken_over`
     * when it did not (updated too recently, taken over by a parallel request, in another state, or absent), and then
     * nothing was changed. The processing state is never changed here.
     */
    async takeOver(
      stripeEventId: string,
      rawLimits?: WebhookLimits,
    ): Promise<TransactionResult<WebhookReceiptTakeover>> {
      if (!matches(stripeEventId, EVENT_ID)) refuse("stripeEventId");
      const limits = checkLimits(rawLimits);
      return await transaction(
        pool,
        async (client): Promise<WebhookReceiptTakeover> => {
          const updated = await client.query<{ version: string }>(
            `UPDATE app.webhook_receipts
                SET updated_at = transaction_timestamp()
              WHERE stripe_event_id = $1
                AND processing_state = 'RECEIVED'
                AND updated_at <= transaction_timestamp() - interval '8 seconds'
             RETURNING ${VERSION_SQL} AS version`,
            [stripeEventId],
          );
          if (updated.rows.length === 0) return { kind: "not_taken_over" };
          if (updated.rows.length !== 1) throw new Error("Webhook receipt invariant violated");
          return { kind: "taken_over", updatedAt: versionOf(updated.rows[0]?.version) };
        },
        { queryName: "webhook_receipt.take_over", ...limits },
      );
    },
  };
}
