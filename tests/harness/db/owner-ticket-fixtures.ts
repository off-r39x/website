import type { Client } from "pg";
import { MICRO_FORMAT } from "./owner-order-fixtures.ts";
import { setInstant } from "./timestamp-range.ts";

// PR-L1-5b test harness for API-TKT-001 / 002 (SPEC-110 §33, UCR-110-034; SPEC-100 §24, §26). Synthetic rows only,
// written by the setup identity (the administrator connection); the repository under test runs as app_api_runtime.
// Nothing here is reachable from production code (production-no-tests). The Orders, Offerings and Tickets come from the
// Order release and owner Order harnesses; this file adds the instants and the Check-ins a Ticket read looks at.

const MICRO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

/**
 * Writes a Ticket's `issued_at` (the application never does) to an instant given to the microsecond, so that a test can
 * make Tickets tie or differ by microseconds only.
 */
export async function setTicketIssuedAt(
  admin: Client,
  ticketRef: string,
  isoMicros: string,
): Promise<void> {
  if (!MICRO.test(isoMicros)) throw new Error("issued_at must be given to the microsecond");
  await setInstant(admin, "entry_tickets.issued_at", ticketRef, isoMicros);
}

/**
 * The Entry Check-in of a Ticket (SPEC-100 §26), with a synthetic Staff Profile and Role Assignment of its own. The
 * Ticket's State is not touched: a test sets it as it needs (a mismatch of State and Check-in is a case). Returns the
 * stored `checked_in_at` truncated to milliseconds, as the API shows it, and the Staff identifiers that no answer may
 * show.
 */
export async function seedEntryCheckin(
  admin: Client,
  ticketRef: string,
  seed: { checkedInAt: string },
): Promise<{ checkedInAt: string; staffRef: string; assignmentRef: string }> {
  if (!MICRO.test(seed.checkedInAt))
    throw new Error("checked_in_at must be given to the microsecond");
  const staff = (
    await admin.query(
      `INSERT INTO app.business_profiles(auth_subject) VALUES (gen_random_uuid())
       RETURNING id::text AS id, public_ref::text AS ref`,
    )
  ).rows[0] as { id: string; ref: string };
  const assignment = (
    await admin.query(
      `INSERT INTO app.role_assignments(profile_id, role, state) VALUES ($1::bigint, 'STAFF', 'ACTIVE')
       RETURNING id::text AS id, public_ref::text AS ref`,
      [staff.id],
    )
  ).rows[0] as { id: string; ref: string };
  const row = (
    await admin.query(
      `INSERT INTO app.entry_checkins(entry_ticket_id, staff_profile_id, staff_role_assignment_id, checked_in_at)
       SELECT t.id, $2::bigint, $3::bigint, $4::timestamptz FROM app.entry_tickets t WHERE t.public_ref = $1::uuid
       RETURNING to_char(checked_in_at AT TIME ZONE 'UTC', ${MICRO_FORMAT}) AS at`,
      [ticketRef, staff.id, assignment.id, seed.checkedInAt],
    )
  ).rows[0] as { at: string } | undefined;
  if (row === undefined) throw new Error("no Ticket with that reference");
  return {
    checkedInAt: `${row.at.slice(0, 23)}Z`,
    staffRef: staff.ref,
    assignmentRef: assignment.ref,
  };
}

export type TicketKey = { ref: string; sortKey: string };

/** The Tickets of a Profile whose Order is CONFIRMED, as the database holds them. */
export async function confirmedTicketsOf(admin: Client, profileId: string): Promise<TicketKey[]> {
  const rows = (
    await admin.query(
      `SELECT t.public_ref::text AS ref, to_char(t.issued_at AT TIME ZONE 'UTC', ${MICRO_FORMAT}) AS sort_key
         FROM app.entry_tickets t JOIN app.orders o ON o.id = t.order_id
        WHERE t.owner_profile_id = $1::bigint AND o.state = 'CONFIRMED'`,
      [profileId],
    )
  ).rows as { ref: string; sort_key: string }[];
  return rows.map((row) => ({ ref: row.ref, sortKey: row.sort_key }));
}

/** SPEC-110 §12 (Owner Entry Ticket list): `issued_at DESC, public_ref DESC`, computed independently of the server. */
export function expectedTicketOrder(rows: readonly TicketKey[]): string[] {
  return [...rows]
    .sort((a, b) =>
      a.sortKey === b.sortKey ? (a.ref < b.ref ? 1 : -1) : a.sortKey < b.sortKey ? 1 : -1,
    )
    .map((row) => row.ref);
}
