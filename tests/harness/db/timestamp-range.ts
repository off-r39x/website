import type { Client } from "pg";

// Issue #184 (TC-DB-TIM-004-005 / -006, TC-API-003-213..215, TC-API-ADM-ROL-*, TC-PAY-WHK-008-004): the stored instants outside
// the range SPEC-110 section 10 can express, and the one writer that positions a row at such an instant. It is used by the setup
// identity only, the table and column come from the allowlist below, and nothing here is reachable from production code.

/** BC (also the last microsecond before year 1), the year 10000 and both infinities. */
export const OUT_OF_RANGE_INSTANTS = [
  "0044-03-15 12:00:00+00 BC",
  "0001-12-31 23:59:59.999999+00 BC",
  "10000-01-01 00:00:00+00",
  "infinity",
  "-infinity",
] as const;

export const BC_INSTANT = OUT_OF_RANGE_INSTANTS[0];

const TARGETS = {
  "orders.created_at": ["app.orders", "created_at", "id"],
  "orders.terminal_at": ["app.orders", "terminal_at", "id"],
  "karaoke_slots.usage_start": ["app.karaoke_slots", "usage_start", "id"],
  "karaoke_slots.usage_end": ["app.karaoke_slots", "usage_end", "id"],
  "role_assignments.granted_at": ["app.role_assignments", "granted_at", "public_ref"],
  "role_assignments.revoked_at": ["app.role_assignments", "revoked_at", "public_ref"],
  // payment_deadline_at is generated from this column (+ 30 minutes) and cannot be written directly.
  "payment_bindings.created": ["app.payment_bindings", "checkout_session_created_at", "order_id"],
  "webhook_receipts.updated_at": ["app.webhook_receipts", "updated_at", "stripe_event_id"],
  "entry_tickets.issued_at": ["app.entry_tickets", "issued_at", "public_ref"],
  "entry_checkins.checked_in_at": ["app.entry_checkins", "checked_in_at", "entry_ticket_id"],
} as const;

export type InstantTarget = keyof typeof TARGETS;

/** Writes `instant` (a `timestamptz` literal) to the one row `key` names; a usage_end also moves cycle_end (usage_end <= cycle_end). */
export async function setInstant(
  admin: Client,
  target: InstantTarget,
  key: string,
  instant: string,
): Promise<void> {
  const [table, column, keyColumn] = TARGETS[target];
  const also = target === "karaoke_slots.usage_end" ? ", cycle_end = $1::timestamptz" : "";
  const result = await admin.query(
    `UPDATE ${table} SET ${column} = $1::timestamptz${also} WHERE ${keyColumn} = $2`,
    [instant, key],
  );
  if (result.rowCount !== 1)
    throw new Error(`setInstant: ${target} matched ${result.rowCount} rows`);
}
