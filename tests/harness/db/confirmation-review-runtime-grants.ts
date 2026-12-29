// PR-L1-4b test harness: the privileges the confirmation review grants migration adds for app_api_runtime (plan
// 20261226-l1-4b-confirm-entry-purchase v2, section 3.7 "v2: the PR-L1-4b migration"; SEC-DB-001..003, SPEC-070
// PAY-CFM-015, SPEC-100 DB-PAY-008, SPEC-150 REL-PAY-017 / REL-REC-021). Written by hand from the plan, never read from
// the live database or from the migration, so a grant that is too wide or too narrow shows up as a difference. No
// database connection of its own.
//
// What the migration grants (and nothing else), to app_api_runtime only, column level, no grant option:
//   payment_bindings          SELECT (id, stripe_payment_intent_id, stripe_charge_id)
//                             UPDATE (stripe_payment_intent_id, stripe_charge_id, payment_completed_at, stripe_receipt_url)
//   consistency_review_cases  INSERT (payment_binding_id)

/** The file name of this migration with any four-digit number (it does not match the PR-L1-4b-0 file). */
export const CONFIRMATION_REVIEW_MIGRATION_FILE = /^\d{4}_confirmation_review_grants\.sql$/;

/** The index of this migration among the sorted file names, or -1 when it is absent; two matching files are an error. */
export function confirmationReviewMigrationIndex(names: readonly string[]): number {
  const found = names.flatMap((name, index) =>
    CONFIRMATION_REVIEW_MIGRATION_FILE.test(name) ? [index] : [],
  );
  if (found.length > 1)
    throw new Error(
      `more than one confirmation review grants migration: ${found.map((i) => names[i])}`,
    );
  return found[0] ?? -1;
}

export const REVIEW_BINDINGS_TABLE = "payment_bindings";
export const REVIEW_CASES_TABLE = "consistency_review_cases";

export const REVIEW_SELECT_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  [REVIEW_BINDINGS_TABLE]: ["id", "stripe_payment_intent_id", "stripe_charge_id"],
};
export const REVIEW_INSERT_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  [REVIEW_CASES_TABLE]: ["payment_binding_id"],
};
export const REVIEW_UPDATE_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  [REVIEW_BINDINGS_TABLE]: [
    "stripe_payment_intent_id",
    "stripe_charge_id",
    "payment_completed_at",
    "stripe_receipt_url",
  ],
};

/** 3 SELECT + 1 INSERT + 4 UPDATE column ACL entries. The migration adds no table ACL entry. */
export const REVIEW_COLUMN_ACL_ENTRY_COUNT = 8;

const MAPS = [
  ["SELECT", REVIEW_SELECT_COLUMNS],
  ["INSERT", REVIEW_INSERT_COLUMNS],
  ["UPDATE", REVIEW_UPDATE_COLUMNS],
] as const;

/** The columns of one table the migration adds for one privilege. */
export const reviewColumns = (table: string, privilege: string): readonly string[] =>
  MAPS.find(([name]) => name === privilege)?.[1][table] ?? [];

/** The column ACL entries (`table.column:grantee:PRIVILEGE:grantable`) for these tables, unsorted. */
export function expectedReviewColumnAclEntries(tables: readonly string[]): string[] {
  const entries: string[] = [];
  for (const table of tables)
    for (const [privilege, map] of MAPS)
      for (const column of map[table] ?? [])
        entries.push(`${table}.${column}:app_api_runtime:${privilege}:false`);
  return entries;
}
