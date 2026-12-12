import type { WebhookEventSnapshot } from "@off-r39x/application";

// The minimal snapshot of a verified Stripe Event that a Receipt keeps (SPEC-100 section 22 Payload retention decision;
// SEC-PII-007, PAY-SEC-003, SEC-PAY-002, DEV-API-009). It is an allowlist: only the Event ID and type, object IDs, the
// status, the amount, the currency and provider timestamps are copied, one by one, into a new object. Nothing else of
// the Event (customer details, addresses, card data, metadata, URLs, expanded objects) can reach it. A value of an
// unexpected type or shape is omitted rather than coerced or rejected: the verifier has already checked the Event's
// own shape, and a snapshot only has to be minimal.

const MAX_ID_LENGTH = 255;
const OBJECT_ID = /^[a-z]+_[A-Za-z0-9_]+$/;
const ACCOUNT_ID = /^acct_[A-Za-z0-9_]+$/;
const PAYMENT_INTENT_ID = /^pi_[A-Za-z0-9_]+$/;
const CHARGE_ID = /^(?:ch|py)_[A-Za-z0-9_]+$/;
const OBJECT_TYPE = /^[a-z][a-z0-9_.]{0,63}$/;
const STATUS = /^[a-z][a-z0-9_]{0,63}$/;
const CURRENCY = /^[a-z]{3}$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown, pattern: RegExp): string | undefined =>
  typeof value === "string" && value.length <= MAX_ID_LENGTH && pattern.test(value)
    ? value
    : undefined;
/**
 * An Event's `account` is absent (undefined or null) or an acct_ ID. The verifier refuses an Event with any other value as
 * an Event of the wrong shape, so a malformed account never looks like an absent one (review of PR #157).
 */
export const isAbsentOrAccountId = (value: unknown): boolean =>
  value === undefined || value === null || text(value, ACCOUNT_ID) !== undefined;
const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

export interface WebhookSnapshotSource {
  readonly id: string;
  readonly type: string;
  readonly created: number;
  readonly livemode: boolean;
  readonly account?: unknown;
  readonly data: { readonly object: unknown };
}

/** The `account`, the object ID and the snapshot of an Event whose shape the verifier has already checked. */
export function snapshotOfWebhookEvent(event: WebhookSnapshotSource): {
  readonly account: string | null;
  readonly objectId: string | null;
  readonly snapshot: WebhookEventSnapshot;
} {
  const object = isRecord(event.data.object) ? event.data.object : {};
  const objectId = text(object.id, OBJECT_ID);
  const optional: Record<string, string | number | undefined> = {
    object_type: text(object.object, OBJECT_TYPE),
    object_id: objectId,
    status: text(object.status, STATUS),
    payment_status: text(object.payment_status, STATUS),
    amount_total: count(object.amount_total),
    amount: count(object.amount),
    currency: text(object.currency, CURRENCY),
    object_created: count(object.created),
    expires_at: count(object.expires_at),
    payment_intent_id: text(object.payment_intent, PAYMENT_INTENT_ID),
    charge_id: text(object.charge, CHARGE_ID),
  };
  const present = Object.fromEntries(Object.entries(optional).filter(([, v]) => v !== undefined));
  return {
    account: text(event.account, ACCOUNT_ID) ?? null,
    objectId: objectId ?? null,
    snapshot: {
      event_id: event.id,
      event_type: event.type,
      event_created: event.created,
      livemode: event.livemode,
      ...present,
    },
  };
}
