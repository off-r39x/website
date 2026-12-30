// PR-L1-5b test harness: the privileges the owner Entry Ticket grants migration adds for app_api_runtime (plan
// 20261230-l1-5b-owner-ticket-read, step C2; SEC-DB-001, SEC-DB-003, SPEC-140 §39, SPEC-180 §22.2, SPEC-100 §53,
// DB-TQR-002). Written by hand from the plan, never read from the live database or from the migration, so a grant that
// is too wide or too narrow shows up as a difference. No database connection of its own.
//
//   entry_tickets   SELECT (id, owner_profile_id, state, issued_at)   API-TKT-001 / 002 (id: the Check-in correlation)
//   entry_checkins  SELECT (entry_ticket_id, checked_in_at)           API-TKT-002 check_in summary
// Not granted: valid_from, valid_until, state_changed_at, order_purpose (unused), the Staff and Role Assignment columns,
// created_at and id of entry_checkins, any INSERT / UPDATE / DELETE, anything on qr_tokens, any other role or PUBLIC, the
// grant option.
import { PURCHASE_API_ROLE } from "./purchase-runtime-grants.ts";

/**
 * The provisional file name of the migration. The number depends on the merge order: change it here only (the tests of
 * this PR find the file and the old build through this constant).
 */
export const OWNER_TICKET_MIGRATION_FILE = "0025_owner_ticket_read_grants.sql";

export const OWNER_TICKET_SELECT_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  entry_tickets: ["id", "owner_profile_id", "state", "issued_at"],
  entry_checkins: ["entry_ticket_id", "checked_in_at"],
};

export const OWNER_TICKET_TABLES = Object.keys(OWNER_TICKET_SELECT_COLUMNS);

export const ownerTicketColumns = (table: string): readonly string[] =>
  OWNER_TICKET_SELECT_COLUMNS[table] ?? [];

/** The column ACL entries (`table.column:grantee:PRIVILEGE:grantable`, the form of columnAclEntries) for these tables. */
export function expectedOwnerTicketColumnAclEntries(tables: readonly string[]): string[] {
  return tables.flatMap((table) =>
    ownerTicketColumns(table).map(
      (column) => `${table}.${column}:${PURCHASE_API_ROLE}:SELECT:false`,
    ),
  );
}

/** Everything the migration adds, in the form of aclSnapshot, sorted. */
export function expectedOwnerTicketAclSnapshotAdditions(): string[] {
  return expectedOwnerTicketColumnAclEntries(OWNER_TICKET_TABLES)
    .map((entry) => `column:${entry}`)
    .sort();
}
