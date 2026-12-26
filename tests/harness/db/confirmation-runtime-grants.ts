// PR-L1-4b-0 test harness: the privileges the confirmation grants migration adds for app_api_runtime (plan
// 20261226-l1-4b-confirm-entry-purchase, section 3.7 "the confirmed list"; SEC-DB-001..003, SPEC-100 section 53 / section
// 57, SPEC-180 section 22.2, SPEC-110 section 32 step 15 (the Business Confirmation transaction of section 32.1) and step
// 16 (the Receipt result), DB-PAY-005, DB-ENT-001, DB-TQR-001, DB-XFN-001). Written by hand from the plan, never read from
// the live database or from the migration, so a grant that is too wide or too narrow shows up as a difference. No
// database connection of its own: callers pass a pg client or pool. "plan step n" below is a step of the plan's section
// 1.1: plan steps 1-8 run inside SPEC-110 section 32 step 15, and plan step 9 is SPEC-110 section 32 step 16.
//
// What the migration grants (and nothing else), to app_api_runtime only, column level, no grant option:
//   orders                   UPDATE (confirmed_at)                                     plan step 7, CONFIRMED
//   entry_sales_allocations  UPDATE (committed_at)                                     plan step 5, COMMITTED
//   entry_tickets            INSERT (order_id, order_item_id, order_purpose, owner_profile_id, issuance_ordinal, state)
//                                                                                      plan step 6, tickets
//   payment_bindings         SELECT (amount_total, currency)                           plan step 1, amount check
//   notification_requests    INSERT (business_cause_key, notification_type, recipient_profile_id, source_order_id,
//                                    state, render_context)
//                            SELECT (business_cause_key, recipient_profile_id, source_reservation_id, render_context)
//                                                                                      plan step 8 and the SPEC-120
//                                                                                      section 8.3 recheck
//   webhook_receipts         UPDATE (processing_state, processed_at, last_error_code)  plan step 9 (SPEC-110
//                                                                                      section 32 step 16)
// Not granted, on purpose: payment_bindings UPDATE and its Stripe identifier columns (plan Q6 / U-2), entry_tickets
// valid_from / valid_until (plan Q5: NULL) and every other Ticket column, notification_requests INSERT of
// source_reservation_id, sent_at and any UPDATE, consistency_review_cases (plan U-1: the PR-L1-4b migration), any other
// role or PUBLIC, DELETE and TRUNCATE, sequences, the grant option, and app_reconciliation_runtime (PR-L1-4d).
import { expect } from "vitest";
import { PURCHASE_API_ROLE } from "./purchase-runtime-grants.ts";

/**
 * The file name of this migration with any four-digit number. The tests find the file by its name after the number, never
 * by the number: the number depends on the order in which this PR and the other migrations merge (0020 at the time of
 * writing, after the sale limit migration of PR-SL-2), and a file of another PR that takes the same number must not be
 * taken for this one.
 */
export const CONFIRMATION_MIGRATION_FILE = /^\d{4}_confirmation_grants\.sql$/;

/** The index of this migration among the sorted file names, or -1 when it is absent; two matching files are an error. */
export function confirmationMigrationIndex(names: readonly string[]): number {
  const found = names.flatMap((name, index) =>
    CONFIRMATION_MIGRATION_FILE.test(name) ? [index] : [],
  );
  if (found.length > 1)
    throw new Error(`more than one confirmation grants migration: ${found.map((i) => names[i])}`);
  return found[0] ?? -1;
}

export const ORDERS = "orders";
export const ENTRY_ALLOCATIONS = "entry_sales_allocations";
export const ENTRY_TICKETS = "entry_tickets";
export const PAYMENT_BINDINGS = "payment_bindings";
export const NOTIFICATION_REQUESTS = "notification_requests";
export const WEBHOOK_RECEIPTS = "webhook_receipts";

/** The six tables whose privileges the migration changes, in the order of the plan's table. */
export const CONFIRMATION_TABLES = [
  ORDERS,
  ENTRY_ALLOCATIONS,
  ENTRY_TICKETS,
  PAYMENT_BINDINGS,
  NOTIFICATION_REQUESTS,
  WEBHOOK_RECEIPTS,
] as const;

/** SELECT the migration adds (the columns granted before it stay; see the other harness files). */
export const CONFIRMATION_SELECT_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  [PAYMENT_BINDINGS]: ["amount_total", "currency"],
  [NOTIFICATION_REQUESTS]: [
    "business_cause_key",
    "recipient_profile_id",
    "source_reservation_id",
    "render_context",
  ],
};

/** INSERT the migration adds. */
export const CONFIRMATION_INSERT_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  [ENTRY_TICKETS]: [
    "order_id",
    "order_item_id",
    "order_purpose",
    "owner_profile_id",
    "issuance_ordinal",
    "state",
  ],
  [NOTIFICATION_REQUESTS]: [
    "business_cause_key",
    "notification_type",
    "recipient_profile_id",
    "source_order_id",
    "state",
    "render_context",
  ],
};

/** UPDATE the migration adds. */
export const CONFIRMATION_UPDATE_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  [ORDERS]: ["confirmed_at"],
  [ENTRY_ALLOCATIONS]: ["committed_at"],
  [WEBHOOK_RECEIPTS]: ["processing_state", "processed_at", "last_error_code"],
};

/** The number of column ACL entries the migration adds: 6 SELECT + 12 INSERT + 5 UPDATE. It adds no table ACL entry. */
export const CONFIRMATION_COLUMN_ACL_ENTRY_COUNT = 23;

/**
 * A column of each INSERT table that stays closed for INSERT and that the plan names: the Ticket validity (Q5: NULL) and
 * the Reservation source of a Notification Request (the Entry confirmation never sets it).
 */
export const CONFIRMATION_UNGRANTED_INSERT_PROBE: Readonly<Record<string, string>> = {
  [ENTRY_TICKETS]: "valid_from",
  [NOTIFICATION_REQUESTS]: "source_reservation_id",
};

const MAPS = [
  ["SELECT", CONFIRMATION_SELECT_COLUMNS],
  ["INSERT", CONFIRMATION_INSERT_COLUMNS],
  ["UPDATE", CONFIRMATION_UPDATE_COLUMNS],
] as const;

const mapOf = (privilege: string): Readonly<Record<string, readonly string[]>> | undefined =>
  MAPS.find(([name]) => name === privilege)?.[1];

/** Whether the migration adds this column privilege for app_api_runtime (only the addition, not what was there before). */
export const confirmationColumnPrivilege = (
  table: string,
  column: string,
  privilege: string,
): boolean => mapOf(privilege)?.[table]?.includes(column) ?? false;

/** Whether the migration adds this privilege on some column of the table for app_api_runtime. */
export const confirmationAnyColumnPrivilege = (table: string, privilege: string): boolean =>
  (mapOf(privilege)?.[table]?.length ?? 0) > 0;

/** The columns of one table the migration adds for one privilege. */
export const confirmationColumns = (table: string, privilege: string): readonly string[] =>
  mapOf(privilege)?.[table] ?? [];

/** The column ACL entries (`table.column:grantee:PRIVILEGE:grantable`, the form of columnAclEntries) for these tables, unsorted. */
export function expectedConfirmationColumnAclEntries(tables: readonly string[]): string[] {
  const entries: string[] = [];
  for (const table of tables)
    for (const [privilege, map] of MAPS)
      for (const column of map[table] ?? [])
        entries.push(`${table}.${column}:${PURCHASE_API_ROLE}:${privilege}:false`);
  return entries;
}

/** Everything the migration adds, in the form of aclSnapshot (`column:` entries only), sorted. */
export function expectedConfirmationAclSnapshotAdditions(): string[] {
  return expectedConfirmationColumnAclEntries(CONFIRMATION_TABLES)
    .map((entry) => `column:${entry}`)
    .sort();
}

/** The column privileges app_api_runtime holds on one table once the migration is applied (earlier grants included). */
export interface ApiTableGrants {
  /** Table-level SELECT (0011); every column then reads and a column SELECT check is moot. */
  readonly tableSelect: boolean;
  readonly select: readonly string[];
  readonly insert: readonly string[];
  readonly update: readonly string[];
}

interface Queryable {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}
type PoolLike = { query(text: string): Promise<unknown> };

type LiveColumn = { column: string; useDefault: boolean };

async function liveColumnsOf(client: Queryable, table: string): Promise<LiveColumn[]> {
  const rows = (
    await client.query(
      `SELECT a.attname::text AS column_name, (a.attidentity <> '' OR a.attgenerated <> '') AS use_default
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
        WHERE n.nspname = 'app' AND c.relname = $1 ORDER BY a.attnum`,
      [table],
    )
  ).rows as { column_name: string; use_default: boolean }[];
  expect(rows.length, `${table}: live columns found`).toBeGreaterThan(0);
  return rows.map((row) => ({
    column: row.column_name,
    useDefault: row.use_default,
  }));
}

/**
 * What the app_api_runtime pool sees on one table once the migration is applied, given every column privilege it holds
 * there (SQLSTATE 42501 for each refusal):
 * - SELECT: the granted columns read; on a table without table-level SELECT, `SELECT *`, each live column that is not
 *   granted and a granted column together with an ungranted one are refused;
 * - INSERT: the granted columns alone pass the privilege check and stop at the first NOT NULL (23502); an INSERT that
 *   adds any other live column (identity and generated ones take DEFAULT; the privilege check still comes first) is
 *   refused;
 * - UPDATE: each granted column passes the privilege check (`= DEFAULT WHERE false`), each live column outside the set is
 *   refused, and so is a granted column set together with an ungranted one; every UPDATE assigns DEFAULT, never the
 *   column itself, so it needs no SELECT privilege and a refusal is the missing UPDATE privilege, not a missing SELECT;
 *   the four row locks pass because some column is updatable (PostgreSQL ties them to the UPDATE privilege) and are
 *   refused where none is;
 * - DELETE and TRUNCATE: refused.
 * Nothing is written: every statement that passes the privilege check is `WHERE false` or fails on a constraint.
 */
export async function expectApiTableBehavior(
  pool: PoolLike,
  admin: Queryable,
  table: string,
  grants: ApiTableGrants,
): Promise<void> {
  const live = await liveColumnsOf(admin, table);
  const columns = live.map((row) => row.column);
  for (const column of [...grants.select, ...grants.insert, ...grants.update])
    expect(columns, `${table}.${column} exists`).toContain(column);
  const label = `${PURCHASE_API_ROLE} on ${table}`;
  const refuse = (statement: string) =>
    expect(pool.query(statement), `${label}: ${statement}`).rejects.toMatchObject({
      code: "42501",
    });
  const pass = (statement: string) =>
    expect(pool.query(statement), `${label}: ${statement}`).resolves.toBeDefined();
  await refuse(`DELETE FROM app.${table} WHERE false`);
  await refuse(`TRUNCATE app.${table}`);

  const select = grants.tableSelect ? columns : [...grants.select];
  expect(select.length, `${label}: some column reads`).toBeGreaterThan(0);
  await pass(`SELECT ${select.map((column) => `"${column}"`).join(", ")} FROM app.${table}`);
  if (!grants.tableSelect) {
    await refuse(`SELECT * FROM app.${table}`);
    const ungranted = live.filter(({ column }) => !select.includes(column));
    expect(ungranted.length, `${label}: ungranted SELECT columns found`).toBeGreaterThan(0);
    for (const { column } of ungranted) {
      await refuse(`SELECT "${column}" FROM app.${table}`);
      await refuse(`SELECT "${select[0]}", "${column}" FROM app.${table}`);
    }
  }

  const insert = [...grants.insert];
  const insertOf = (extra?: LiveColumn) => {
    const names = [...insert, ...(extra ? [extra.column] : [])];
    const values = [
      ...insert.map(() => "NULL"),
      ...(extra ? [extra.useDefault ? "DEFAULT" : "NULL"] : []),
    ];
    return `INSERT INTO app.${table} (${names.map((name) => `"${name}"`).join(", ")}) VALUES (${values.join(", ")})`;
  };
  if (insert.length === 0) await refuse(`INSERT INTO app.${table} DEFAULT VALUES`);
  else
    await expect(
      pool.query(insertOf()),
      `${label}: the granted INSERT columns reach NOT NULL`,
    ).rejects.toMatchObject({ code: "23502" });
  for (const row of live.filter(({ column }) => !insert.includes(column)))
    await refuse(insertOf(row));

  const update = [...grants.update];
  for (const { column } of live.filter((row) => !update.includes(row.column))) {
    await refuse(`UPDATE app.${table} SET "${column}" = DEFAULT WHERE false`);
    if (update.length > 0)
      await refuse(
        `UPDATE app.${table} SET "${update[0]}" = DEFAULT, "${column}" = DEFAULT WHERE false`,
      );
  }
  for (const column of update)
    await pass(`UPDATE app.${table} SET "${column}" = DEFAULT WHERE false`);
  for (const clause of ["FOR UPDATE", "FOR NO KEY UPDATE", "FOR SHARE", "FOR KEY SHARE"]) {
    const statement = `SELECT "${select[0]}" FROM app.${table} WHERE false ${clause}`;
    if (update.length > 0) await pass(statement);
    else await refuse(statement);
  }
}
