import type { WebhookEventSnapshot } from "@off-r39x/application";

// The minimal snapshot of a verified Stripe Event that a Receipt keeps (SPEC-100 section 22 Payload retention decision;
// SEC-PII-007, PAY-SEC-003, SEC-PAY-002, DEV-API-009). It is an allowlist: only the Event ID and type, object IDs, the
// status, the amount, the currency and provider timestamps are copied, one by one, into a new object. Nothing else of
// the Event (customer details, addresses, card data, metadata, URLs, expanded objects) can reach it. A value of an
// unexpected type or shape is omitted rather than coerced or rejected: the verifier has already checked the Event's
// own shape, and a snapshot only has to be minimal.

const MAX_ID_LENGTH = 255;
const OBJECT_ID = /^[a-z]+_[A-Za-z0-9_]+$/;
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
 * An Event's top-level `account` is absent (undefined or null). This system does not use Stripe Connect, so the verifier
 * refuses an Event with any other value, a well-formed acct_ ID included, before a Receipt exists (SPEC-070 section 8 and
 * section 17.1 step 3, SPEC-110 section 32 step 5, UCR-070-003; reviews of PR #157).
 */
export const isAccountAbsent = (value: unknown): boolean => value === undefined || value === null;
const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

export interface WebhookSnapshotSource {
  readonly id: string;
  readonly type: string;
  readonly created: number;
  readonly livemode: boolean;
  readonly data: { readonly object: unknown };
}

/**
 * The `account`, the object ID and the snapshot of an Event whose shape the verifier has already checked. `account` is
 * always null: an Event with an account never gets this far (isAccountAbsent), and stripe_account_id holds no value
 * (SPEC-070 section 8).
 */
export function snapshotOfWebhookEvent(event: WebhookSnapshotSource): {
  readonly account: null;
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
    account: null,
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
