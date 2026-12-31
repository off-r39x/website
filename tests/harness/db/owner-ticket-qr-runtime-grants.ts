// PR-L1-5c test harness: the privileges the Entry QR display grants migration adds for app_api_runtime (plan
// 20261231-l1-5c-entry-qr-display, step C2; SPEC-110 §33 API-TKT-003, SPEC-150 REL-REC-023; SEC-DB-001, SEC-DB-003,
// SPEC-140 §39, SPEC-180 §22.2, SPEC-100 §53, DB-TQR-002). Written by hand from the plan, never read from the live
// database or from the migration, so a grant that is too wide or too narrow shows up as a difference. No database
// connection of its own.
//
//   qr_tokens                 SELECT (entry_ticket_id, lifecycle_state, lookup_digest, protected_token_material,
//                                     protection_key_version)
//                             INSERT (format_version, purpose, entry_ticket_id, lifecycle_state, lookup_digest,
//                                     protected_token_material, protection_key_version)
//   consistency_review_cases  SELECT (entry_ticket_id), INSERT (entry_ticket_id)
// Not granted: id, karaoke_ticket_id, issued_at, revoked_at, SELECT of format_version and purpose, any UPDATE / DELETE,
// any table-level privilege, any other role or PUBLIC, the grant option.
import { PURCHASE_API_ROLE } from "./purchase-runtime-grants.ts";

/**
 * The provisional file name of the migration. The number depends on the merge order: change it here only (the tests of
 * this PR find the file and the old build through this constant).
 */
export const OWNER_TICKET_QR_MIGRATION_FILE = "0026_entry_qr_display_grants.sql";

export const OWNER_TICKET_QR_SELECT_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  qr_tokens: [
    "entry_ticket_id",
    "lifecycle_state",
    "lookup_digest",
    "protected_token_material",
    "protection_key_version",
  ],
  consistency_review_cases: ["entry_ticket_id"],
};

export const OWNER_TICKET_QR_INSERT_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  qr_tokens: [
    "format_version",
    "purpose",
    "entry_ticket_id",
    "lifecycle_state",
    "lookup_digest",
    "protected_token_material",
    "protection_key_version",
  ],
  consistency_review_cases: ["entry_ticket_id"],
};

export const OWNER_TICKET_QR_TABLES = ["qr_tokens", "consistency_review_cases"] as const;

export const ownerTicketQrColumns = (table: string, privilege: "SELECT" | "INSERT") =>
  (privilege === "SELECT" ? OWNER_TICKET_QR_SELECT_COLUMNS : OWNER_TICKET_QR_INSERT_COLUMNS)[
    table
  ] ?? [];

/** The column ACL entries (`table.column:grantee:PRIVILEGE:grantable`, the form of columnAclEntries) for these tables. */
export function expectedOwnerTicketQrColumnAclEntries(tables: readonly string[]): string[] {
  return tables.flatMap((table) =>
    (["SELECT", "INSERT"] as const).flatMap((privilege) =>
      ownerTicketQrColumns(table, privilege).map(
        (column) => `${table}.${column}:${PURCHASE_API_ROLE}:${privilege}:false`,
      ),
    ),
  );
}

/** Everything the migration adds, in the form of aclSnapshot, sorted. */
export function expectedOwnerTicketQrAclSnapshotAdditions(): string[] {
  return expectedOwnerTicketQrColumnAclEntries(OWNER_TICKET_QR_TABLES)
    .map((entry) => `column:${entry}`)
    .sort();
}
