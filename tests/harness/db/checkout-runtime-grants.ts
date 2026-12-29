// PR-L1-3b-0 test harness: the privileges migration 0015 adds for app_api_runtime on the two Checkout tables (plan
// 20261204-l1-3b, "PR-L1-3b-0"; SEC-DB-001..003, SPEC-100 §21 / §53 / §57, SPEC-180 §22.2, DB-PAY-001..004). Written by
// hand from the plan, never read from the live database or from the migration, so a grant that is too wide or too
// narrow shows up as a difference. The 0013 constants of order-runtime-grants.ts are reused, not edited, so that the
// tests of the other Order tables keep their expectations. No database connection of its own: callers pass a pg client.
import { expect } from "vitest";
import {
  expectedReviewColumnAclEntries,
  reviewColumns,
} from "./confirmation-review-runtime-grants.ts";
import {
  confirmationAnyColumnPrivilege,
  confirmationColumnPrivilege,
  confirmationColumns,
  expectedConfirmationColumnAclEntries,
} from "./confirmation-runtime-grants.ts";
import { ORDER_API_SELECT_COLUMNS } from "./order-runtime-grants.ts";
import {
  ALL_RUNTIME_ROLES,
  COLUMN_PRIVILEGES,
  PURCHASE_API_ROLE,
  RUNTIME_ROLE_SERVICES,
  TABLE_PRIVILEGES,
} from "./purchase-runtime-grants.ts";
import {
  expectedReconColumnAclEntries,
  expectReconciliationPoolBehavior,
  RECONCILIATION_ROLE,
  reconAnyColumnPrivilege,
  reconColumnPrivilege,
} from "./reconciliation-runtime-grants.ts";

// The `reconciliation` flag of the functions below is for the tests that run on the whole migration set: once 0018
// (PR-L1-3d-0) is in the set, app_reconciliation_runtime holds the privileges of reconciliation-runtime-grants.ts on these
// two tables. The tests that stop at an earlier migration (TC-SEC-DB-001-013) keep the default: the role holds nothing.
// The `confirmation` flag is the same for the confirmation grants migration (PR-L1-4b-0, confirmation-runtime-grants.ts):
// once it is in the set, app_api_runtime also reads payment_bindings.amount_total and currency.
// The `review` flag is the same for the confirmation review grants migration (PR-L1-4b,
// confirmation-review-runtime-grants.ts): SELECT of the Binding's id and Stripe identifiers, UPDATE of the four success
// Payment columns. The tests that stop before it keep the default.

export const CHECKOUT_ATTEMPTS = "checkout_attempts";
export const PAYMENT_BINDINGS = "payment_bindings";
export const CHECKOUT_TABLES = [CHECKOUT_ATTEMPTS, PAYMENT_BINDINGS] as const;

/** Column-level SELECT added by 0015 (the 0013 columns of ORDER_API_SELECT_COLUMNS stay). */
export const CHECKOUT_0015_SELECT_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  [CHECKOUT_ATTEMPTS]: ["id", "stripe_idempotency_key", "provider_request_started_at"],
  [PAYMENT_BINDINGS]: [
    "checkout_attempt_id",
    "stripe_checkout_session_id",
    "payment_deadline_at",
    "is_active",
  ],
};

/** Column-level INSERT of app_api_runtime on the Checkout tables once 0015 is applied (0011 and 0013 granted none). */
export const CHECKOUT_API_INSERT_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  [CHECKOUT_ATTEMPTS]: [
    "order_id",
    "attempt_no",
    "stripe_idempotency_key",
    "creation_result",
    "provider_request_started_at",
  ],
  [PAYMENT_BINDINGS]: [
    "order_id",
    "checkout_attempt_id",
    "stripe_checkout_session_id",
    "checkout_session_created_at",
    "amount_total",
    "currency",
  ],
};

/** Column-level UPDATE of app_api_runtime once 0015 is applied: the Attempt only; payment_bindings has none. */
export const CHECKOUT_API_UPDATE_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  [CHECKOUT_ATTEMPTS]: [
    "creation_result",
    "provider_request_started_at",
    "provider_response_at",
    "last_error_code",
    "updated_at",
  ],
};

/** SELECT of app_api_runtime once 0015 is applied: 0013 plus 0015. No table-level privilege on either table. */
export const CHECKOUT_API_SELECT_COLUMNS: Readonly<Record<string, readonly string[]>> =
  Object.fromEntries(
    CHECKOUT_TABLES.map((table) => [
      table,
      [...(ORDER_API_SELECT_COLUMNS[table] ?? []), ...(CHECKOUT_0015_SELECT_COLUMNS[table] ?? [])],
    ]),
  );

/** A named sample of columns that stay closed for SELECT (Stripe IDs and the Attempt's error and response fields). */
export const CHECKOUT_UNGRANTED_SELECT_SAMPLE: Readonly<Record<string, readonly string[]>> = {
  [CHECKOUT_ATTEMPTS]: ["provider_response_at", "last_error_code", "created_at", "updated_at"],
  [PAYMENT_BINDINGS]: [
    "stripe_payment_intent_id",
    "stripe_charge_id",
    "checkout_session_created_at",
    "amount_total",
    "currency",
    "bound_at",
    "deactivated_at",
  ],
};

/** A column app_api_runtime has no INSERT privilege on, per Checkout table. */
export const CHECKOUT_UNGRANTED_INSERT_PROBE: Readonly<Record<string, string>> = {
  [CHECKOUT_ATTEMPTS]: "provider_response_at",
  [PAYMENT_BINDINGS]: "stripe_payment_intent_id",
};

interface Queryable {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

const inMap = (map: Readonly<Record<string, readonly string[]>>, table: string, column: string) =>
  map[table]?.includes(column) ?? false;

export function expectedCheckoutColumnPrivilege(
  role: string,
  table: string,
  column: string,
  privilege: string,
  reconciliation = false,
  confirmation = false,
  review = false,
): boolean {
  if (reconciliation && role === RECONCILIATION_ROLE)
    return reconColumnPrivilege(table, column, privilege);
  if (role !== PURCHASE_API_ROLE) return false;
  if (review && reviewColumns(table, privilege).includes(column)) return true;
  if (confirmation && confirmationColumnPrivilege(table, column, privilege)) return true;
  if (privilege === "SELECT") return inMap(CHECKOUT_API_SELECT_COLUMNS, table, column);
  if (privilege === "INSERT") return inMap(CHECKOUT_API_INSERT_COLUMNS, table, column);
  if (privilege === "UPDATE") return inMap(CHECKOUT_API_UPDATE_COLUMNS, table, column);
  return false;
}

export function expectedCheckoutAnyColumnPrivilege(
  role: string,
  table: string,
  privilege: string,
  reconciliation = false,
  confirmation = false,
  review = false,
): boolean {
  if (reconciliation && role === RECONCILIATION_ROLE)
    return reconAnyColumnPrivilege(table, privilege);
  if (role !== PURCHASE_API_ROLE) return false;
  if (review && reviewColumns(table, privilege).length > 0) return true;
  if (confirmation && confirmationAnyColumnPrivilege(table, privilege)) return true;
  if (privilege === "SELECT") return table in CHECKOUT_API_SELECT_COLUMNS;
  if (privilege === "INSERT") return table in CHECKOUT_API_INSERT_COLUMNS;
  if (privilege === "UPDATE") return table in CHECKOUT_API_UPDATE_COLUMNS;
  return false;
}

/** The column ACL (`table.column:grantee:PRIVILEGE:grantable`) the plan expects on the Checkout tables, sorted. */
export function expectedCheckoutColumnAcl(
  reconciliation = false,
  confirmation = false,
  review = false,
): string[] {
  const entries: string[] = [
    ...(reconciliation ? expectedReconColumnAclEntries(CHECKOUT_TABLES) : []),
    ...(confirmation ? expectedConfirmationColumnAclEntries(CHECKOUT_TABLES) : []),
    ...(review ? expectedReviewColumnAclEntries(CHECKOUT_TABLES) : []),
  ];
  for (const table of CHECKOUT_TABLES)
    for (const [privilege, map] of [
      ["SELECT", CHECKOUT_API_SELECT_COLUMNS],
      ["INSERT", CHECKOUT_API_INSERT_COLUMNS],
      ["UPDATE", CHECKOUT_API_UPDATE_COLUMNS],
    ] as const)
      for (const column of map[table] ?? [])
        entries.push(`${table}.${column}:${PURCHASE_API_ROLE}:${privilege}:false`);
  return entries.sort();
}

/** Only what 0015 adds to the 0013 column ACL, sorted. */
export function expectedCheckout0015AclAdditions(): string[] {
  const entries: string[] = [];
  for (const table of CHECKOUT_TABLES)
    for (const [privilege, map] of [
      ["SELECT", CHECKOUT_0015_SELECT_COLUMNS],
      ["INSERT", CHECKOUT_API_INSERT_COLUMNS],
      ["UPDATE", CHECKOUT_API_UPDATE_COLUMNS],
    ] as const)
      for (const column of map[table] ?? [])
        entries.push(`${table}.${column}:${PURCHASE_API_ROLE}:${privilege}:false`);
  return entries.sort();
}

export type LiveColumn = { column: string; assignment: string; useDefault: boolean };

/** Live columns of a table from the catalog; identity and generated columns take `= DEFAULT` in an UPDATE probe. */
export async function liveColumns(client: Queryable, table: string): Promise<LiveColumn[]> {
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
 * Every difference between the live privileges and the plan on the two Checkout tables, as readable strings (empty =
 * identical): table, any-column and per-column privileges of the four runtime roles and PUBLIC.
 */
export async function checkoutPrivilegeMismatches(
  client: Queryable,
  reconciliation = false,
  confirmation = false,
  review = false,
): Promise<string[]> {
  const roles = [...ALL_RUNTIME_ROLES, "public"];
  const columnTables: string[] = [];
  const columnNames: string[] = [];
  for (const table of CHECKOUT_TABLES)
    for (const { column } of await liveColumns(client, table)) {
      columnTables.push(table);
      columnNames.push(column);
    }
  // One round trip for the whole matrix (same shape as orderPrivilegeMismatches in order-runtime-grants.ts).
  const rows = (
    await client.query(
      `SELECT 'table' AS kind, r.role, p.privilege, t.name AS tbl, NULL::text AS col,
              has_table_privilege(r.role, 'app.' || t.name, p.privilege) AS allowed
         FROM unnest($1::text[]) t(name), unnest($2::text[]) r(role), unnest($3::text[]) p(privilege)
       UNION ALL
       SELECT 'any', r.role, p.privilege, t.name, NULL,
              has_any_column_privilege(r.role, 'app.' || t.name, p.privilege)
         FROM unnest($1::text[]) t(name), unnest($2::text[]) r(role), unnest($4::text[]) p(privilege)
       UNION ALL
       SELECT 'column', r.role, p.privilege, c.name, c.column_name,
              has_column_privilege(r.role, 'app.' || c.name, c.column_name, p.privilege)
         FROM unnest($5::text[], $6::text[]) c(name, column_name), unnest($2::text[]) r(role),
              unnest($4::text[]) p(privilege)`,
      [
        [...CHECKOUT_TABLES],
        roles,
        [...TABLE_PRIVILEGES],
        [...COLUMN_PRIVILEGES],
        columnTables,
        columnNames,
      ],
    )
  ).rows as {
    kind: string;
    role: string;
    privilege: string;
    tbl: string;
    col: string | null;
    allowed: boolean | null;
  }[];
  const expectedCount =
    CHECKOUT_TABLES.length * roles.length * TABLE_PRIVILEGES.length +
    CHECKOUT_TABLES.length * roles.length * COLUMN_PRIVILEGES.length +
    columnNames.length * roles.length * COLUMN_PRIVILEGES.length;
  const mismatches: string[] = [];
  if (rows.length !== expectedCount)
    mismatches.push(`privilege matrix rows: expected ${expectedCount}, got ${rows.length}`);
  for (const { kind, role, privilege, tbl, col, allowed } of rows) {
    if (kind === "table") {
      if (allowed !== false) mismatches.push(`${role} ${privilege} on ${tbl} (table): ${allowed}`);
    } else if (kind === "any") {
      if (
        allowed !==
        expectedCheckoutAnyColumnPrivilege(
          role,
          tbl,
          privilege,
          reconciliation,
          confirmation,
          review,
        )
      )
        mismatches.push(`${role} any-column ${privilege} on ${tbl}: ${allowed}`);
    } else if (
      allowed !==
      expectedCheckoutColumnPrivilege(
        role,
        tbl,
        col as string,
        privilege,
        reconciliation,
        confirmation,
        review,
      )
    )
      mismatches.push(`${role} ${privilege} on ${tbl}.${col}: ${allowed}`);
  }
  return mismatches;
}

type PoolLike = { query(text: string): Promise<unknown> };

/**
 * What the three runtime pools see on the Checkout tables once 0015 is applied (SQLSTATE 42501 for each refusal):
 * - app_email_runtime and app_reconciliation_runtime: every statement, `SELECT 1` and INSERT DEFAULT VALUES included;
 * - app_api_runtime: the granted SELECT columns read; `SELECT *` and each live column that is not granted are refused;
 *   an INSERT that adds any other live column (identity and generated ones take DEFAULT) is refused while the granted columns alone reach NOT NULL (23502); an UPDATE
 *   of a live column that is not granted is refused (every column on payment_bindings) while a granted one is accepted;
 *   row locks follow the UPDATE privilege; DELETE and TRUNCATE are refused.
 */
export async function expectCheckoutRuntimePoolBehavior(
  poolOf: (role: string) => PoolLike,
  admin: Queryable,
  reconciliation = false,
  confirmation = false,
  review = false,
): Promise<void> {
  for (const [role] of RUNTIME_ROLE_SERVICES) {
    const pool = poolOf(role);
    for (const table of CHECKOUT_TABLES) {
      if (reconciliation && role === RECONCILIATION_ROLE) {
        await expectReconciliationPoolBehavior(pool, admin, table);
        continue;
      }
      const live = await liveColumns(admin, table);
      const refuse = (statement: string) =>
        expect(pool.query(statement), `${role}: ${statement}`).rejects.toMatchObject({
          code: "42501",
        });
      await refuse(`DELETE FROM app.${table} WHERE false`);
      await refuse(`TRUNCATE app.${table}`);
      if (role !== PURCHASE_API_ROLE) {
        await refuse(`SELECT 1 FROM app.${table}`);
        await refuse(`SELECT * FROM app.${table}`);
        await refuse(`INSERT INTO app.${table} DEFAULT VALUES`);
        await refuse(`UPDATE app.${table} SET ${live[1]?.column} = ${live[1]?.column} WHERE false`);
        continue;
      }
      const select = [
        ...(CHECKOUT_API_SELECT_COLUMNS[table] ?? []),
        ...(confirmation ? confirmationColumns(table, "SELECT") : []),
        ...(review ? reviewColumns(table, "SELECT") : []),
      ];
      await expect(
        pool.query(`SELECT ${select.join(", ")} FROM app.${table}`),
        `${role}: SELECT granted columns of ${table}`,
      ).resolves.toBeDefined();
      await refuse(`SELECT * FROM app.${table}`);
      const ungrantedSelect = live.filter(({ column }) => !select.includes(column));
      expect(ungrantedSelect.length, `${table}: ungranted SELECT columns found`).toBeGreaterThan(0);
      for (const { column } of ungrantedSelect)
        await refuse(`SELECT "${column}" FROM app.${table}`);

      const insert = CHECKOUT_API_INSERT_COLUMNS[table] ?? [];
      const probe = CHECKOUT_UNGRANTED_INSERT_PROBE[table] as string;
      await expect(
        pool.query(
          `INSERT INTO app.${table} (${insert.join(", ")}) VALUES (${insert.map(() => "NULL").join(", ")})`,
        ),
        `${role}: granted INSERT columns of ${table} reach NOT NULL`,
      ).rejects.toMatchObject({ code: "23502" });
      // Every live column that is not granted, identity and generated ones included (those take DEFAULT, the only
      // value an INSERT may give them; the privilege check still comes first).
      for (const { column, useDefault } of live.filter((row) => !insert.includes(row.column)))
        await refuse(
          `INSERT INTO app.${table} (${[...insert, column].join(", ")}) VALUES (${[...insert.map(() => "NULL"), useDefault ? "DEFAULT" : "NULL"].join(", ")})`,
        );
      expect(
        live.map((row) => row.column),
        table,
      ).toContain(probe);

      const update = [
        ...(CHECKOUT_API_UPDATE_COLUMNS[table] ?? []),
        ...(review ? reviewColumns(table, "UPDATE") : []),
      ];
      for (const { column, assignment } of live.filter((row) => !update.includes(row.column)))
        await refuse(`UPDATE app.${table} SET "${column}" = ${assignment} WHERE false`);
      for (const column of update)
        await expect(
          pool.query(`UPDATE app.${table} SET "${column}" = DEFAULT WHERE false`),
          `${role}: granted UPDATE of ${table}.${column}`,
        ).resolves.toBeDefined();
      if (update.length === 0)
        for (const clause of ["FOR UPDATE", "FOR NO KEY UPDATE", "FOR SHARE", "FOR KEY SHARE"])
          await refuse(`SELECT ${select[0]} FROM app.${table} ${clause}`);
    }
  }
}
