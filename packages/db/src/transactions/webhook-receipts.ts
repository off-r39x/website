// SPEC-070 PAY-WHK-007 / PAY-WHK-008, SPEC-110 section 32 steps 5-7 (API-WHK-001), SPEC-100 section 22 (webhook_receipts,
// uq_webhook_receipts_stripe_event_id), SEC-PAY-008, REL-WHK-002, DEV-DB-007, DEV-DB-010, DB-TXN-002: resolves the
// Receipt of a verified Stripe Event ID. A new Event ID gets one RECEIVED row; a known one is reported with its current
// processing state and is not touched (no column, `updated_at` included, is written for an existing row). Database work
// only: no provider call is made here. It never receives a raw body: only the SHA-256 of the raw bytes and the minimal
// snapshot of the verified Event (SEC-PII-007, DEV-API-009).
//
// The unique index is the arbiter: INSERT ... ON CONFLICT (stripe_event_id) DO NOTHING never raises 23505, so a
// parallel delivery of the same Event ID is not a retried error but a second `existing` answer. Moving a Receipt to
// PROCESSED / IGNORED / FAILED_RETRYABLE / REVIEW_REQUIRED belongs to PR-L1-4b (DB-PAY-005). Every input is checked
// before the database is touched, and a rejection names only a fixed field, never the offending value.

import type { WebhookEventSnapshot } from "@off-r39x/application";
import type { Pool } from "pg";
import { type TransactionResult, transaction } from "../transaction.ts";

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

export type WebhookReceiptResolution =
  | { readonly kind: "created" }
  | { readonly kind: "existing"; readonly processingState: WebhookReceiptProcessingState };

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

export function createWebhookReceiptRepository(pool: Pool) {
  return {
    /**
     * The Receipt of a verified Event ID: `created` when this call inserted the RECEIVED row, `existing` with the state of
     * the row that was already there otherwise. An existing row is never updated. A temporary failure and an unknown
     * COMMIT outcome reach the caller as `transaction()` reports them.
     */
    async resolve(
      input: ResolveWebhookReceiptInput,
    ): Promise<TransactionResult<WebhookReceiptResolution>> {
      check(input);
      return await transaction(
        pool,
        async (client): Promise<WebhookReceiptResolution> => {
          const inserted = await client.query(
            `INSERT INTO app.webhook_receipts
               (stripe_event_id, event_type, stripe_object_id, stripe_account_id, livemode,
                processing_state, payload_sha256, canonical_snapshot)
             VALUES ($1, $2, $3, $4, $5, 'RECEIVED', $6, $7::jsonb)
             ON CONFLICT (stripe_event_id) DO NOTHING
             RETURNING processing_state`,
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
          if (inserted.rows.length > 0) return { kind: "created" };
          // READ COMMITTED: this statement takes a new snapshot, so the row the conflicting request committed is visible.
          const found = await client.query<{ processing_state: string }>(
            "SELECT processing_state FROM app.webhook_receipts WHERE stripe_event_id = $1",
            [input.stripeEventId],
          );
          const state = found.rows[0]?.processing_state;
          if (found.rows.length !== 1 || state === undefined || !PROCESSING_STATES.includes(state))
            throw new Error("Webhook receipt invariant violated");
          return { kind: "existing", processingState: state as WebhookReceiptProcessingState };
        },
        { queryName: "webhook_receipt.resolve" },
      );
    },
  };
}
