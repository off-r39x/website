// SPEC-110 §33 API-TKT-001 / API-TKT-002 (UCR-110-034), SPEC-100 §24 / §26: the signed-in owner's reads of their Entry
// Tickets. Database work only, and read only: no transaction, no lock, no write (AR-OWN-005). Each read is ONE
// autocommit statement, so one snapshot (DEV-DB-008).
//
// The owner is the Ticket's owner (BR-TKT-008) and, with the CONFIRMED Order condition (BR-TKT-007, TQR-TKT-002), is in
// the same WHERE (DB-SEC-001, AR-OWN-007): another Profile's Ticket, a Ticket of an unconfirmed Order and a missing one
// are all zero rows. The Offering is reached by the SPEC-100 §24 path only (Ticket, the Entry Allocation of the same
// Order Item, that Order Item's entry_offering_id) and is named by the purchase-time snapshot. The State is the stored
// one and nothing is derived from the clock; the Check-in is read as it is, whatever the State. No internal ID, issuance
// ordinal, validity or Staff column is selected.
//
// The list is `issued_at DESC, public_ref DESC` (SPEC-110 §12) and the next page is a keyset after the (microsecond
// issued_at, public_ref) position; `limit + 1` rows are read to know `hasMore`. A failure is logged here once under the
// statement's name, and a temporary one is `unavailable` (REL-DB-009). No reference or parameter is logged.

import { performance } from "node:perf_hooks";
import type { Pool, QueryResultRow } from "pg";
import { isDatabaseTemporaryFailure, typeDirectQueryFailure } from "../errors.ts";
import { logDirectQueryFailure } from "../observability.ts";
import { timestampMicrosecondSql, timestampWireSql } from "../updated-at.ts";

type OwnerEntryTicketRow = {
  ticketRef: string;
  state: "VALID" | "USED" | "CANCELED" | "EXPIRED";
  /** `YYYY-MM-DDTHH:mm:ss.sssZ` (SPEC-110 §10), or `out-of-range`. */
  issuedAt: string;
  orderRef: string;
  offering: { offeringRef: string; name: string };
};

export type OwnerEntryTicketListRow = OwnerEntryTicketRow & {
  /** `YYYY-MM-DDTHH:mm:ss.ffffffZ`: the microsecond position the next page continues from, or `out-of-range`. */
  sortKey: string;
};

export type OwnerEntryTicketDetailRow = OwnerEntryTicketRow & {
  /** The Entry Check-in of the Ticket (SPEC-100 §26), null when there is none. */
  checkIn: { checkedInAt: string } | null;
};

export type OwnerEntryTicketListInput = {
  /** The Public Reference of the verified Principal's Business Profile (lowercase UUID). */
  profileRef: string;
  /** Continue after this position (`issuedAt` is the microsecond sort key); undefined is the first page. */
  after: { issuedAt: string; ticketRef: string } | undefined;
  /** 1 to 100. */
  limit: number;
};

export type OwnerEntryTicketReadInput = {
  /** The Public Reference of the verified Principal's Business Profile (lowercase UUID). */
  profileRef: string;
  /** The Public Reference of the Ticket (lowercase UUID). */
  ticketRef: string;
};

export type OwnerEntryTicketList =
  | { kind: "listed"; tickets: OwnerEntryTicketListRow[]; hasMore: boolean }
  | { kind: "unavailable" };

export type OwnerEntryTicketRead =
  | { kind: "found"; ticket: OwnerEntryTicketDetailRow }
  | { kind: "not_found" }
  | { kind: "unavailable" };

const LIST_QUERY = "owner_tickets.list_tickets";
const READ_QUERY = "owner_tickets.read_ticket";

const TICKET_COLUMNS = `t.public_ref::text AS ticket_ref, t.state,
    ${timestampWireSql("t.issued_at")} AS issued_at,
    o.public_ref::text AS order_ref,
    eo.public_ref::text AS offering_ref,
    oi.item_name_snapshot AS offering_name`;
const TICKET_SOURCE = `
  FROM app.entry_tickets t
  JOIN app.business_profiles p ON p.id = t.owner_profile_id
  JOIN app.orders o ON o.id = t.order_id
  JOIN app.entry_sales_allocations a ON a.order_item_id = t.order_item_id
  JOIN app.order_items oi ON oi.id = a.order_item_id
  JOIN app.entry_ticket_offerings eo ON eo.id = oi.entry_offering_id`;

// The first page and the next page are two constant texts.
const LIST_SELECT = `
  SELECT ${TICKET_COLUMNS},
    ${timestampMicrosecondSql("t.issued_at")} AS sort_key${TICKET_SOURCE}
  WHERE p.public_ref = $1::uuid AND o.state = 'CONFIRMED'`;
const LIST_FIRST_PAGE_STATEMENT = `${LIST_SELECT}
  ORDER BY t.issued_at DESC, t.public_ref DESC LIMIT $2::int`;
const LIST_NEXT_PAGE_STATEMENT = `${LIST_SELECT}
    AND (t.issued_at, t.public_ref) < ($2::timestamptz, $3::uuid)
  ORDER BY t.issued_at DESC, t.public_ref DESC LIMIT $4::int`;

// entry_checkins.entry_ticket_id is UNIQUE, so the subquery is zero or one row.
const DETAIL_STATEMENT = `
  SELECT ${TICKET_COLUMNS},
    (SELECT ${timestampWireSql("c.checked_in_at")} FROM app.entry_checkins c
      WHERE c.entry_ticket_id = t.id) AS checked_in_at${TICKET_SOURCE}
  WHERE t.public_ref = $1::uuid AND p.public_ref = $2::uuid AND o.state = 'CONFIRMED'`;

type TicketStatementRow = {
  ticket_ref: string;
  state: OwnerEntryTicketRow["state"];
  issued_at: string;
  order_ref: string;
  offering_ref: string;
  offering_name: string;
};

const ticketOf = (row: TicketStatementRow): OwnerEntryTicketRow => ({
  ticketRef: row.ticket_ref,
  state: row.state,
  issuedAt: row.issued_at,
  orderRef: row.order_ref,
  offering: { offeringRef: row.offering_ref, name: row.offering_name },
});

export function createOwnerTicketReadRepository(pool: Pool) {
  // The rows, or null for a temporary failure; any other failure is thrown (500). Nothing else records it: the HTTP
  // boundary keeps only the status (SPEC-160 §23, OBS-DB-001 / 002).
  const read = async <R extends QueryResultRow>(
    queryName: string,
    statement: string,
    values: unknown[],
  ): Promise<R[] | null> => {
    const startedAt = performance.now();
    try {
      return (await pool.query<R>(statement, values)).rows;
    } catch (error) {
      const typed = typeDirectQueryFailure(error);
      logDirectQueryFailure(pool, typed, { queryName, startedAt });
      if (isDatabaseTemporaryFailure(typed)) return null;
      throw error;
    }
  };

  return {
    /** API-TKT-001. One page of the owner's Tickets, newest first. */
    async listOwnerEntryTickets(input: OwnerEntryTicketListInput): Promise<OwnerEntryTicketList> {
      if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100)
        throw new RangeError("limit must be an integer from 1 to 100");
      const rows = await read<TicketStatementRow & { sort_key: string }>(
        LIST_QUERY,
        input.after ? LIST_NEXT_PAGE_STATEMENT : LIST_FIRST_PAGE_STATEMENT,
        input.after
          ? [input.profileRef, input.after.issuedAt, input.after.ticketRef, input.limit + 1]
          : [input.profileRef, input.limit + 1],
      );
      if (rows === null) return { kind: "unavailable" };
      return {
        kind: "listed",
        hasMore: rows.length > input.limit,
        tickets: rows
          .slice(0, input.limit)
          .map((row) => ({ ...ticketOf(row), sortKey: row.sort_key })),
      };
    },

    /** API-TKT-002. */
    async readOwnerEntryTicket(input: OwnerEntryTicketReadInput): Promise<OwnerEntryTicketRead> {
      const rows = await read<TicketStatementRow & { checked_in_at: string | null }>(
        READ_QUERY,
        DETAIL_STATEMENT,
        [input.ticketRef, input.profileRef],
      );
      if (rows === null) return { kind: "unavailable" };
      const row = rows[0];
      if (row === undefined) return { kind: "not_found" };
      return {
        kind: "found",
        ticket: {
          ...ticketOf(row),
          checkIn: row.checked_in_at === null ? null : { checkedInAt: row.checked_in_at },
        },
      };
    },
  };
}
