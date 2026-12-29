// PR-L1-3d-0 test harness: the privileges migration 0018 adds for app_reconciliation_runtime (plan
// 20261216-l1-3d, "C2: migration" and TC-SEC-DB-001-016; SEC-DB-001..003, SPEC-180 section 22.4, SPEC-100 section 53 /
// section 57, REL-PAY-004, REL-PAY-013, OBS-AUD-009). Written by hand from the plan and from the statements of
// packages/db/src/transactions/checkout-attempt.ts that the reconciliation runs as that role (S1 claim and the 60 second
// conversion, S3 bindCheckoutAndAwaitPayment, S5 FAILED, the Order half of S6), never read from the live database or
// from the migration, so a grant that is too wide or too narrow shows up as a difference. No database connection of its
// own: callers pass a pg client or pool.
//
// What 0018 grants (and nothing else). The Consistency Review Case table is NOT in this migration: its key and foreign
// keys wait for a revision of the specification that fixes the Case key and its foreign keys, and the Case privileges come
// with the PR-L1-3d migration.
//   orders                  SELECT (id, public_ref, state, purpose, currency, total_amount, purchase_cause_key)
//                           UPDATE (state, updated_at)       the REVIEW_REQUIRED move, the bind's AWAITING_PAYMENT move and FOR UPDATE
//   order_items             SELECT (order_id, line_no, quantity, unit_amount, line_total_amount, item_name_snapshot,
//                                   entry_offering_id, goods_id)
//   entry_sales_allocations SELECT (order_id, state)
//   goods_order_items       SELECT (order_item_id, order_id, state)
//   goods_sales_allocations SELECT (goods_order_item_id, state)
//   checkout_attempts       SELECT (id, public_ref, order_id, attempt_no, creation_result, stripe_idempotency_key,
//                                   provider_request_started_at)
//                           UPDATE (creation_result, provider_response_at, last_error_code, updated_at)
//   payment_bindings        SELECT (checkout_attempt_id, stripe_checkout_session_id, payment_deadline_at, is_active)
//                           INSERT (order_id, checkout_attempt_id, stripe_checkout_session_id, checkout_session_created_at,
//                                   amount_total, currency)
//   audit_events            INSERT, table level (as 0002 gives app_api_runtime; the Audit writer names many columns)
// Not granted, on purpose: checkout_attempts INSERT and provider_request_started_at UPDATE (the reconciliation never makes
// a new Attempt or a new request start), payment_bindings UPDATE, business_profiles, role_assignments, DELETE, TRUNCATE,
// the Webhook / Refund / Ticket tables, any sequence, the grant option, any other role.
import { expect } from "vitest";
import { COLUMN_PRIVILEGES, TABLE_PRIVILEGES } from "./purchase-runtime-grants.ts";

export const RECONCILIATION_ROLE = "app_reconciliation_runtime";
export const AUDIT_EVENTS = "audit_events";

/**
 * The file name of this migration with any four-digit number. The tests find the file by its name after the number, never
 * by the number: the number depends on the order in which this PR and the other grant migrations merge (0017 or 0018),
 * and a file of another PR that takes the same number must not be taken for this one.
 */
export const RECON_MIGRATION_FILE = /^\d{4}_checkout_reconciliation_grants\.sql$/;

/** The index of this migration among the sorted file names, or -1 when it is absent; two matching files are an error. */
export function reconMigrationIndex(names: readonly string[]): number {
  const found = names.flatMap((name, index) => (RECON_MIGRATION_FILE.test(name) ? [index] : []));
  if (found.length > 1)
    throw new Error(`more than one reconciliation grants migration: ${found.map((i) => names[i])}`);
  return found[0] ?? -1;
}

export const RECON_SELECT_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  orders: [
    "id",
    "public_ref",
    "state",
    "purpose",
    "currency",
    "total_amount",
    "purchase_cause_key",
  ],
  order_items: [
    "order_id",
    "line_no",
    "quantity",
    "unit_amount",
    "line_total_amount",
    "item_name_snapshot",
    "entry_offering_id",
    "goods_id",
  ],
  entry_sales_allocations: ["order_id", "state"],
  goods_order_items: ["order_item_id", "order_id", "state"],
  goods_sales_allocations: ["goods_order_item_id", "state"],
  checkout_attempts: [
    "id",
    "public_ref",
    "order_id",
    "attempt_no",
    "creation_result",
    "stripe_idempotency_key",
    "provider_request_started_at",
  ],
  payment_bindings: [
    "checkout_attempt_id",
    "stripe_checkout_session_id",
    "payment_deadline_at",
    "is_active",
  ],
};

export const RECON_INSERT_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  payment_bindings: [
    "order_id",
    "checkout_attempt_id",
    "stripe_checkout_session_id",
    "checkout_session_created_at",
    "amount_total",
    "currency",
  ],
};

export const RECON_UPDATE_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  orders: ["state", "updated_at"],
  checkout_attempts: ["creation_result", "provider_response_at", "last_error_code", "updated_at"],
};

/** The tables that carry column-level grants; audit_events is the one table-level grant (INSERT). */
export const RECON_COLUMN_TABLES = Object.keys(RECON_SELECT_COLUMNS);
export const RECON_TABLES = [...RECON_COLUMN_TABLES, AUDIT_EVENTS];

/** The number of column ACL entries 0018 adds: 33 SELECT + 6 UPDATE + 6 INSERT; plus one table ACL entry on audit_events. */
export const RECON_COLUMN_ACL_ENTRY_COUNT = 45;

// ---- PR-L1-3d: migration 0021 (the Consistency Review Case privileges, REL-REC-020; plan C2) ---------------------------------------
// 0021 is found by its name, `NNNN_checkout_reconciliation_case_grants.sql` (RECON_CASE_MIGRATION_FILE), never by the number 0021: the
// number depends on the order in which this PR and the other grant migrations merge (#163 did the same for 0018). It was written as 0019
// and became 0021 once the confirmation grants (0020, PR-L1-4b-0) had merged: the journal is compared by position, so a file numbered
// before one an environment has already applied would not match it. It is GRANT-only
// (expand-only, schema-contract.json unchanged). What it grants app_reconciliation_runtime on app.consistency_review_cases, and nothing else:
//   SELECT (public_ref, dedupe_key, reason_code, checkout_attempt_id, resolved_at)
//       the unresolved-Case check (any reason, by Attempt), the epoch count (resolved Cases of the same reason and Attempt), the re-select
//       after a 23505, and the RETURNING of the INSERT;
//   INSERT (dedupe_key, reason_code, order_id, checkout_attempt_id, details)
//       REL-REC-020's two target foreign keys and the `{condition, provider_status}` snapshot; no other target FK, no auth_subject.
// Never granted: UPDATE of any column (resolving a Case is API-ADM-REC-007's; `details` of an existing Case is never changed, REL-REC-020),
// DELETE, TRUNCATE, the other FK columns, auth_subject, opened_at, resolution_note, the grant option, any other role.
// The plan allows 0021 to add a column that T2 / T4 need on a table 0018 already covers ("0018 で足りない列があれば足す"); the only column the
// tests accept is a SELECT of payment_bindings.order_id (RECON_0021_ALLOWED_EXTRA_ACL_ENTRIES). Anything else is a failure to be explained.
export const RECON_CASES = "consistency_review_cases";
export const RECON_CASE_MIGRATION_FILE = /^\d{4}_checkout_reconciliation_case_grants\.sql$/;
export const RECON_CASE_SELECT_COLUMNS: readonly string[] = [
  "public_ref",
  "dedupe_key",
  "reason_code",
  "checkout_attempt_id",
  "resolved_at",
];
export const RECON_CASE_INSERT_COLUMNS: readonly string[] = [
  "dedupe_key",
  "reason_code",
  "order_id",
  "checkout_attempt_id",
  "details",
];
/** 5 SELECT + 5 INSERT column entries (review F-8: no statement reads order_id of the Case table, so it is not granted). */
export const RECON_CASE_ACL_ENTRY_COUNT = 10;
/** ACL entries (aclSnapshot form) 0021 may add besides the Case entries. */
export const RECON_0021_ALLOWED_EXTRA_ACL_ENTRIES: readonly string[] = [
  `column:payment_bindings.order_id:${RECONCILIATION_ROLE}:SELECT:false`,
];

/** The privileges of the role as a set of maps; the default of every function below is what 0018 gave (the PR-L1-3d-0 test pins it). */
export type ReconGrants = {
  readonly select: Readonly<Record<string, readonly string[]>>;
  readonly insert: Readonly<Record<string, readonly string[]>>;
  readonly update: Readonly<Record<string, readonly string[]>>;
  /** Tables with a table-level INSERT. */
  readonly tableInsert: readonly string[];
};
export const RECON_GRANTS_0018: ReconGrants = {
  select: RECON_SELECT_COLUMNS,
  insert: RECON_INSERT_COLUMNS,
  update: RECON_UPDATE_COLUMNS,
  tableInsert: [AUDIT_EVENTS],
};
/** After 0018 and 0021: the Case table is added, nothing else changes. */
export const RECON_GRANTS_AFTER_0021: ReconGrants = {
  select: { ...RECON_SELECT_COLUMNS, [RECON_CASES]: RECON_CASE_SELECT_COLUMNS },
  insert: { ...RECON_INSERT_COLUMNS, [RECON_CASES]: RECON_CASE_INSERT_COLUMNS },
  update: RECON_UPDATE_COLUMNS,
  tableInsert: [AUDIT_EVENTS],
};
/** The nine tables of RECON_GRANTS_AFTER_0021. */
export const RECON_TABLES_AFTER_0021 = [...RECON_TABLES, RECON_CASES];

/** The ACL entries (aclSnapshot form, sorted) 0021 adds for the Case table. */
export function expectedReconCaseAclSnapshotAdditions(): string[] {
  const entries: string[] = [];
  for (const column of RECON_CASE_SELECT_COLUMNS)
    entries.push(`column:${RECON_CASES}.${column}:${RECONCILIATION_ROLE}:SELECT:false`);
  for (const column of RECON_CASE_INSERT_COLUMNS)
    entries.push(`column:${RECON_CASES}.${column}:${RECONCILIATION_ROLE}:INSERT:false`);
  return entries.sort();
}

const inMap = (map: Readonly<Record<string, readonly string[]>>, table: string, column: string) =>
  map[table]?.includes(column) ?? false;

/** has_table_privilege of app_reconciliation_runtime: only INSERT on audit_events. */
export const reconTablePrivilege = (
  table: string,
  privilege: string,
  grants: ReconGrants = RECON_GRANTS_0018,
): boolean => privilege === "INSERT" && grants.tableInsert.includes(table);

/** has_column_privilege (the table-level INSERT on audit_events covers each column). */
export function reconColumnPrivilege(
  table: string,
  column: string,
  privilege: string,
  grants: ReconGrants = RECON_GRANTS_0018,
): boolean {
  if (reconTablePrivilege(table, privilege, grants)) return true;
  if (privilege === "SELECT") return inMap(grants.select, table, column);
  if (privilege === "INSERT") return inMap(grants.insert, table, column);
  if (privilege === "UPDATE") return inMap(grants.update, table, column);
  return false;
}

/** has_any_column_privilege. */
export function reconAnyColumnPrivilege(
  table: string,
  privilege: string,
  grants: ReconGrants = RECON_GRANTS_0018,
): boolean {
  if (reconTablePrivilege(table, privilege, grants)) return true;
  if (privilege === "SELECT") return table in grants.select;
  if (privilege === "INSERT") return table in grants.insert;
  if (privilege === "UPDATE") return table in grants.update;
  return false;
}

/** The column ACL entries (`table.column:grantee:PRIVILEGE:grantable`, the form of columnAclEntries) for these tables, unsorted. */
export function expectedReconColumnAclEntries(tables: readonly string[]): string[] {
  const entries: string[] = [];
  for (const table of tables)
    for (const [privilege, map] of [
      ["SELECT", RECON_SELECT_COLUMNS],
      ["INSERT", RECON_INSERT_COLUMNS],
      ["UPDATE", RECON_UPDATE_COLUMNS],
    ] as const)
      for (const column of map[table] ?? [])
        entries.push(`${table}.${column}:${RECONCILIATION_ROLE}:${privilege}:false`);
  return entries;
}

/** Everything 0018 adds, in the form of aclSnapshot (`table:` and `column:` entries), sorted. */
export function expectedReconAclSnapshotAdditions(): string[] {
  const entries = [`table:${AUDIT_EVENTS}:${RECONCILIATION_ROLE}:INSERT:false`];
  for (const table of RECON_COLUMN_TABLES)
    for (const [privilege, map] of [
      ["SELECT", RECON_SELECT_COLUMNS],
      ["INSERT", RECON_INSERT_COLUMNS],
      ["UPDATE", RECON_UPDATE_COLUMNS],
    ] as const)
      for (const column of map[table] ?? [])
        entries.push(`column:${table}.${column}:${RECONCILIATION_ROLE}:${privilege}:false`);
  return entries.sort();
}

interface Queryable {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}
type PoolLike = { query(text: string): Promise<unknown> };

export type LiveColumn = { column: string; assignment: string; useDefault: boolean };

/** Live columns of an app table from the catalog; identity and generated columns take `DEFAULT` where a value is written. */
export async function reconLiveColumns(client: Queryable, table: string): Promise<LiveColumn[]> {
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
    assignment: row.use_default ? "DEFAULT" : `"${row.column_name}"`,
  }));
}

/**
 * Every difference between the live privileges and the plan for app_reconciliation_runtime, app_api_runtime stays out of
 * it (its own constants judge it): table, any-column and per-column privileges of the reconciliation role and of PUBLIC
 * on the given tables. PUBLIC must hold nothing at all.
 */
export async function reconPrivilegeMismatches(
  client: Queryable,
  tables: readonly string[],
  grants: ReconGrants = RECON_GRANTS_0018,
): Promise<string[]> {
  const roles = [RECONCILIATION_ROLE, "public"];
  const columnTables: string[] = [];
  const columnNames: string[] = [];
  for (const table of tables)
    for (const { column } of await reconLiveColumns(client, table)) {
      columnTables.push(table);
      columnNames.push(column);
    }
  const rows = (
    await client.query(
      `SELECT r.role || ' ' || p.privilege || ' on ' || t.name AS label,
              has_table_privilege(r.role, 'app.' || t.name, p.privilege) AS allowed
         FROM unnest($1::text[]) t(name), unnest($2::text[]) r(role), unnest($3::text[]) p(privilege)
       UNION ALL
       SELECT r.role || ' any-column ' || p.privilege || ' on ' || t.name,
              has_any_column_privilege(r.role, 'app.' || t.name, p.privilege)
         FROM unnest($1::text[]) t(name), unnest($2::text[]) r(role), unnest($4::text[]) p(privilege)
       UNION ALL
       SELECT r.role || ' ' || p.privilege || ' on ' || c.name || '.' || c.column_name,
              has_column_privilege(r.role, 'app.' || c.name, c.column_name, p.privilege)
         FROM unnest($5::text[], $6::text[]) c(name, column_name), unnest($2::text[]) r(role),
              unnest($4::text[]) p(privilege)`,
      [
        [...tables],
        roles,
        [...TABLE_PRIVILEGES],
        [...COLUMN_PRIVILEGES],
        columnTables,
        columnNames,
      ],
    )
  ).rows;
  const live = new Map(rows.map((row) => [row.label as string, row.allowed]));
  const mismatches: string[] = [];
  const check = (label: string, expected: boolean) => {
    const actual = live.get(label);
    if (actual !== expected) mismatches.push(`${label}: expected ${expected}, got ${actual}`);
  };
  const names = new Map<string, string[]>();
  columnTables.forEach((table, i) => {
    names.set(table, [...(names.get(table) ?? []), columnNames[i] as string]);
  });
  for (const table of tables)
    for (const role of roles) {
      const recon = role === RECONCILIATION_ROLE;
      for (const privilege of TABLE_PRIVILEGES)
        check(
          `${role} ${privilege} on ${table}`,
          recon && reconTablePrivilege(table, privilege, grants),
        );
      for (const privilege of COLUMN_PRIVILEGES) {
        check(
          `${role} any-column ${privilege} on ${table}`,
          recon && reconAnyColumnPrivilege(table, privilege, grants),
        );
        for (const column of names.get(table) ?? [])
          check(
            `${role} ${privilege} on ${table}.${column}`,
            recon && reconColumnPrivilege(table, column, privilege, grants),
          );
      }
    }
  return mismatches;
}

/**
 * What the app_reconciliation_runtime pool sees on one table once 0018 is applied (SQLSTATE 42501 for each refusal):
 * - DELETE and TRUNCATE: refused everywhere;
 * - a column-granted table: the granted SELECT columns read; `SELECT *`, each live column that is not granted, and a
 *   granted column together with an ungranted one are refused; every INSERT that names a column outside the granted
 *   INSERT set (identity and generated columns with DEFAULT: the privilege check still comes first) is refused, and an
 *   INSERT of the granted columns alone reaches NOT NULL (23502); UPDATE of each live column outside the granted set is
 *   refused while a granted one passes the privilege check; the four row locks pass exactly when some column is
 *   updatable (PostgreSQL ties them to the UPDATE privilege) and are refused otherwise;
 * - audit_events (table-level INSERT only): SELECT, `SELECT 1`, UPDATE, locks, DELETE and TRUNCATE are refused, and so
 *   is an INSERT with RETURNING (the role has no SELECT).
 * Nothing is written: every statement that passes the privilege check is `WHERE false` or fails on a constraint.
 */
export async function expectReconciliationPoolBehavior(
  pool: PoolLike,
  admin: Queryable,
  table: string,
  grants: ReconGrants = RECON_GRANTS_0018,
): Promise<void> {
  const live = await reconLiveColumns(admin, table);
  const refuse = (statement: string) =>
    expect(pool.query(statement), `${RECONCILIATION_ROLE}: ${statement}`).rejects.toMatchObject({
      code: "42501",
    });
  await refuse(`DELETE FROM app.${table} WHERE false`);
  await refuse(`TRUNCATE app.${table}`);

  if (table === AUDIT_EVENTS) {
    await refuse(`SELECT 1 FROM app.${table}`);
    await refuse(`SELECT * FROM app.${table}`);
    for (const { column } of live) await refuse(`SELECT "${column}" FROM app.${table}`);
    for (const { column, assignment } of live)
      await refuse(`UPDATE app.${table} SET "${column}" = ${assignment} WHERE false`);
    for (const clause of ["FOR UPDATE", "FOR NO KEY UPDATE", "FOR SHARE", "FOR KEY SHARE"])
      await refuse(`SELECT id FROM app.${table} ${clause}`);
    await refuse(
      `INSERT INTO app.${table} (audit_event_type, actor_type, operation_id, operation_execution_id, precondition_result, audit_result)
       VALUES ('RECOVERY_EXECUTION', 'SYSTEM_WORKER', 'synthetic_probe', gen_random_uuid(), 'PASSED', 'COMMITTED') RETURNING id`,
    );
    return;
  }

  const select = [...(grants.select[table] ?? [])];
  const insert = [...(grants.insert[table] ?? [])];
  const update = [...(grants.update[table] ?? [])];
  const columns = live.map((row) => row.column);
  for (const column of [...select, ...insert, ...update])
    expect(columns, `${table}.${column} exists`).toContain(column);

  await expect(
    pool.query(`SELECT ${select.join(", ")} FROM app.${table}`),
    `${RECONCILIATION_ROLE}: SELECT granted columns of ${table}`,
  ).resolves.toBeDefined();
  await refuse(`SELECT * FROM app.${table}`);
  const ungrantedSelect = live.filter(({ column }) => !select.includes(column));
  expect(ungrantedSelect.length, `${table}: ungranted SELECT columns found`).toBeGreaterThan(0);
  for (const { column } of ungrantedSelect) {
    await refuse(`SELECT "${column}" FROM app.${table}`);
    await refuse(`SELECT ${select[0]}, "${column}" FROM app.${table}`);
  }

  const insertTarget = (extra: string, value: string) =>
    `INSERT INTO app.${table} (${[...insert, extra].join(", ")}) VALUES (${[...insert.map(() => "NULL"), value].join(", ")})`;
  for (const { column, useDefault } of live.filter((row) => !insert.includes(row.column)))
    await refuse(insertTarget(column, useDefault ? "DEFAULT" : "NULL"));
  if (insert.length === 0) await refuse(`INSERT INTO app.${table} DEFAULT VALUES`);
  else
    await expect(
      pool.query(
        `INSERT INTO app.${table} (${insert.join(", ")}) VALUES (${insert.map(() => "NULL").join(", ")})`,
      ),
      `${RECONCILIATION_ROLE}: granted INSERT columns of ${table} reach NOT NULL`,
    ).rejects.toMatchObject({ code: "23502" });

  for (const { column, assignment } of live.filter((row) => !update.includes(row.column)))
    await refuse(`UPDATE app.${table} SET "${column}" = ${assignment} WHERE false`);
  for (const column of update)
    await expect(
      pool.query(`UPDATE app.${table} SET "${column}" = DEFAULT WHERE false`),
      `${RECONCILIATION_ROLE}: granted UPDATE of ${table}.${column}`,
    ).resolves.toBeDefined();

  for (const clause of ["FOR UPDATE", "FOR NO KEY UPDATE", "FOR SHARE", "FOR KEY SHARE"]) {
    const statement = `SELECT ${select[0]} FROM app.${table} ${clause}`;
    if (update.length === 0) await refuse(statement);
    else await expect(pool.query(statement), statement).resolves.toBeDefined();
  }
}
