// PR-L1-2e-0 / PR-L1-2e-2a test harness: the privileges migrations 0013 and 0014 add for app_api_runtime (plan
// 20261201-l1-2e, "A. PR-L1-2e-0", "B-6"; SEC-DB-001..003, SPEC-140 §38-§39, SPEC-180 §22.2, SPEC-100 §53, DB-ORD-001). Written by hand from the plan, never
// read from the live database or from the migration, so a grant that is too wide or too narrow shows up as a
// difference. No database connection of its own: callers pass a pg client.
import { expect } from "vitest";
import {
  CONFIRMATION_INSERT_COLUMNS,
  CONFIRMATION_UNGRANTED_INSERT_PROBE,
  confirmationAnyColumnPrivilege,
  confirmationColumnPrivilege,
  confirmationColumns,
  expectedConfirmationColumnAclEntries,
} from "./confirmation-runtime-grants.ts";
import {
  expectedOwnerTicketColumnAclEntries,
  OWNER_TICKET_TABLES,
  ownerTicketColumns,
} from "./owner-ticket-runtime-grants.ts";
import {
  ALL_RUNTIME_ROLES,
  COLUMN_PRIVILEGES,
  PURCHASE_API_INSERT_COLUMNS,
  PURCHASE_API_ROLE,
  PURCHASE_API_SELECT_TABLES,
  RUNTIME_ROLE_SERVICES,
  TABLE_PRIVILEGES,
  ungrantedInsertStatement,
  ungrantedProbeColumn,
} from "./purchase-runtime-grants.ts";
import {
  expectedReconColumnAclEntries,
  RECON_SELECT_COLUMNS,
  RECON_UPDATE_COLUMNS,
  RECONCILIATION_ROLE,
  reconAnyColumnPrivilege,
  reconColumnPrivilege,
} from "./reconciliation-runtime-grants.ts";

// The `reconciliation` flag of the functions below is for the tests that run on the whole migration set: once 0018
// (PR-L1-3d-0) is in the set, app_reconciliation_runtime holds the privileges of reconciliation-runtime-grants.ts on some of
// these tables. The tests that stop at an earlier migration keep the default (the role holds nothing there).
// The `confirmation` flag is the same for the confirmation grants migration (PR-L1-4b-0, confirmation-runtime-grants.ts):
// once it is in the set, app_api_runtime also holds its columns on orders, entry_sales_allocations, entry_tickets and
// notification_requests. The tests that stop before it keep the default, so their expectations do not change.
// The `ownerTickets` flag is the same for the owner Entry Ticket grants migration (PR-L1-5b,
// owner-ticket-runtime-grants.ts): four more entry_tickets columns and two entry_checkins columns for SELECT. A change by
// the specification (SPEC-110 §33 API-TKT-001 / 002, UCR-110-034): the whole migration set now holds those columns.

/** Column-level UPDATE added by 0013 alone: the release transition only (order/allocation state and its time). */
export const ORDER_0013_UPDATE_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  orders: ["state", "terminal_at", "updated_at"],
  entry_sales_allocations: ["state", "released_at"],
  goods_sales_allocations: ["state", "released_at"],
};

/**
 * Column-level UPDATE of app_api_runtime once 0014 is applied (PR-L1-2e-2a, plan B-6, UCR-030-003): 0013 plus the Goods
 * Order Item cancel (PENDING_PAYMENT -> CANCELED with the release; state and its time only).
 */
export const ORDER_API_UPDATE_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  ...ORDER_0013_UPDATE_COLUMNS,
  goods_order_items: ["state", "updated_at"],
};

/** The Case table (app.consistency_review_cases): column privileges of 0012 and what 0014 adds (plan B-6, UCR-150-006). */
export const CASE_TABLE = "consistency_review_cases";
export const CASE_0012_SELECT_COLUMNS = [
  "public_ref",
  "dedupe_key",
  "reason_code",
  "auth_subject",
  "resolved_at",
] as const;
export const CASE_0012_INSERT_COLUMNS = ["dedupe_key", "reason_code", "auth_subject"] as const;
/** 0014: the epoch count by Order (REL-REC-019) and the Case of a counter shortage (REL-REC-018). */
export const CASE_0014_SELECT_COLUMNS = ["order_id"] as const;
export const CASE_0014_INSERT_COLUMNS = ["order_id", "details"] as const;
/** SELECT / INSERT of app_api_runtime on the Case table once 0014 is applied. */
export const CASE_API_SELECT_COLUMNS: readonly string[] = [
  ...CASE_0012_SELECT_COLUMNS,
  ...CASE_0014_SELECT_COLUMNS,
];
export const CASE_API_INSERT_COLUMNS: readonly string[] = [
  ...CASE_0012_INSERT_COLUMNS,
  ...CASE_0014_INSERT_COLUMNS,
];

/** Column-level SELECT added by 0013 on tables that had no privilege at all (no table-level SELECT). */
export const ORDER_API_SELECT_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  checkout_attempts: ["order_id", "public_ref", "attempt_no", "creation_result"],
  entry_tickets: ["public_ref", "order_id", "order_item_id", "issuance_ordinal"],
  payment_bindings: ["order_id", "payment_completed_at", "stripe_receipt_url"],
  notification_requests: ["source_order_id", "notification_type", "state"],
};

/** Every table whose privileges 0013 may change or that the plan names as deliberately left alone. */
export const ORDER_GRANT_TABLES = [
  "orders",
  "entry_sales_allocations",
  "goods_sales_allocations",
  "goods_order_items",
  "checkout_attempts",
  "entry_tickets",
  "payment_bindings",
  "notification_requests",
] as const;

/** Not granted by 0013 on purpose: the Goods Order Item transition waits for UCR-030-003 (plan U-3); 0014 grants it. */
export const ORDER_0013_UNGRANTED_UPDATE_TABLES = ["goods_order_items"] as const;

/** Columns UPDATE must be refused (42501) on the tables 0013 and 0014 open for UPDATE; the granted columns stay writable. */
export const ORDER_API_UNGRANTED_UPDATE_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  orders: [
    "public_ref",
    "purchase_cause_key",
    "customer_profile_id",
    "purpose",
    "currency",
    "total_amount",
    "confirmed_at",
    "created_at",
  ],
  entry_sales_allocations: [
    "order_item_id",
    "order_id",
    "purpose",
    "offering_id",
    "quantity",
    "held_at",
    "committed_at",
  ],
  goods_sales_allocations: [
    "goods_order_item_id",
    "goods_id",
    "quantity",
    "held_at",
    "committed_at",
  ],
  // 0014 grants state and updated_at only; every other column stays refused (identity, Order link, owner, Goods, created_at).
  goods_order_items: [
    "order_item_id",
    "public_ref",
    "order_id",
    "order_purpose",
    "customer_profile_id",
    "goods_id",
    "created_at",
  ],
};

/** A named sample of ungranted columns per select-only table (Stripe IDs, recipients, bodies, owners). TC-SEC-DB-001-010 asserts they exist; the 42501 probes use every ungranted column, from liveUngrantedSelectColumns(). */
export const ORDER_API_UNGRANTED_SELECT_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  checkout_attempts: ["stripe_idempotency_key", "provider_request_started_at", "last_error_code"],
  entry_tickets: ["owner_profile_id", "state", "valid_from", "issued_at"],
  payment_bindings: [
    "stripe_checkout_session_id",
    "stripe_payment_intent_id",
    "stripe_charge_id",
    "amount_total",
    "is_active",
  ],
  notification_requests: [
    "business_cause_key",
    "recipient_profile_id",
    "render_context",
    "sent_at",
  ],
};

/**
 * Every column of the four select-only tables that 0013 does not grant for SELECT, read from the live catalog (pg_attribute,
 * live columns minus the hand-written ORDER_API_SELECT_COLUMNS): the set a SELECT must be refused on (42501). Each table
 * must yield at least one column, so an empty catalog read cannot make the refusal checks vacuous.
 */
export async function liveUngrantedSelectColumns(
  client: Queryable,
  confirmation = false,
  ownerTickets = false,
): Promise<Record<string, string[]>> {
  const tables = [
    ...new Set([
      ...Object.keys(ORDER_API_SELECT_COLUMNS),
      ...(ownerTickets ? OWNER_TICKET_TABLES : []),
    ]),
  ];
  const rows = (
    await client.query(
      `SELECT c.relname::text AS table_name, a.attname::text AS column_name
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
        WHERE n.nspname = 'app' AND c.relname::text = ANY($1::text[]) ORDER BY c.relname, a.attnum`,
      [tables],
    )
  ).rows as { table_name: string; column_name: string }[];
  const result: Record<string, string[]> = {};
  for (const table of tables) {
    const granted = [
      ...(ORDER_API_SELECT_COLUMNS[table] ?? []),
      ...(confirmation ? confirmationColumns(table, "SELECT") : []),
      ...(ownerTickets ? ownerTicketColumns(table) : []),
    ];
    const live = rows.filter((row) => row.table_name === table).map((row) => row.column_name);
    for (const column of granted) expect(live, `${table}.${column} exists`).toContain(column);
    result[table] = live.filter((column) => !granted.includes(column));
    expect(result[table]?.length, `${table}: ungranted columns found`).toBeGreaterThan(0);
  }
  return result;
}

export type UngrantedUpdateColumn = { column: string; assignment: string };

/**
 * Every column of the four column-UPDATE tables (orders, the two Allocation tables and goods_order_items) that 0013/0014 do not grant for UPDATE,
 * read from the live catalog (pg_attribute live columns minus ORDER_API_UPDATE_COLUMNS), each with a statement body that
 * runs when written: identity and generated columns take `= DEFAULT` (a self-assignment is refused with 428C9 before it is
 * a privilege case), every other column `= "col"`. The privilege check precedes execution, so `WHERE false` still gives 42501.
 */
export async function liveUngrantedUpdateColumns(
  client: Queryable,
): Promise<Record<string, UngrantedUpdateColumn[]>> {
  const tables = Object.keys(ORDER_API_UPDATE_COLUMNS);
  const rows = (
    await client.query(
      `SELECT c.relname::text AS table_name, a.attname::text AS column_name,
              (a.attidentity <> '' OR a.attgenerated <> '') AS use_default
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
        WHERE n.nspname = 'app' AND c.relname::text = ANY($1::text[]) ORDER BY c.relname, a.attnum`,
      [tables],
    )
  ).rows as { table_name: string; column_name: string; use_default: boolean }[];
  const result: Record<string, UngrantedUpdateColumn[]> = {};
  for (const table of tables) {
    const granted = ORDER_API_UPDATE_COLUMNS[table] ?? [];
    const live = rows.filter((row) => row.table_name === table);
    for (const column of granted)
      expect(
        live.map((row) => row.column_name),
        `${table}.${column} exists`,
      ).toContain(column);
    result[table] = live
      .filter((row) => !granted.includes(row.column_name))
      .map((row) => ({
        column: row.column_name,
        assignment: row.use_default ? "DEFAULT" : `"${row.column_name}"`,
      }));
    expect(result[table]?.length, `${table}: ungranted UPDATE columns found`).toBeGreaterThan(0);
  }
  return result;
}

const hasTableSelect = (table: string) =>
  (PURCHASE_API_SELECT_TABLES as readonly string[]).includes(table);
const inMap = (map: Readonly<Record<string, readonly string[]>>, table: string, column: string) =>
  map[table]?.includes(column) ?? false;

export function expectedTablePrivilege(role: string, table: string, privilege: string): boolean {
  return role === PURCHASE_API_ROLE && privilege === "SELECT" && hasTableSelect(table);
}

export function expectedColumnPrivilege(
  role: string,
  table: string,
  column: string,
  privilege: string,
  reconciliation = false,
  confirmation = false,
): boolean {
  if (reconciliation && role === RECONCILIATION_ROLE)
    return reconColumnPrivilege(table, column, privilege);
  if (role !== PURCHASE_API_ROLE) return false;
  if (confirmation && confirmationColumnPrivilege(table, column, privilege)) return true;
  if (privilege === "SELECT")
    return hasTableSelect(table) || inMap(ORDER_API_SELECT_COLUMNS, table, column);
  if (privilege === "INSERT") return inMap(PURCHASE_API_INSERT_COLUMNS, table, column);
  if (privilege === "UPDATE") return inMap(ORDER_API_UPDATE_COLUMNS, table, column);
  return false;
}

export function expectedAnyColumnPrivilege(
  role: string,
  table: string,
  privilege: string,
  reconciliation = false,
  confirmation = false,
): boolean {
  if (reconciliation && role === RECONCILIATION_ROLE)
    return reconAnyColumnPrivilege(table, privilege);
  if (role !== PURCHASE_API_ROLE) return false;
  if (confirmation && confirmationAnyColumnPrivilege(table, privilege)) return true;
  if (privilege === "SELECT") return hasTableSelect(table) || table in ORDER_API_SELECT_COLUMNS;
  if (privilege === "INSERT") return table in PURCHASE_API_INSERT_COLUMNS;
  if (privilege === "UPDATE") return table in ORDER_API_UPDATE_COLUMNS;
  return false;
}

interface Queryable {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

export interface TableColumns {
  table: string;
  columns: readonly string[];
}

/**
 * Every difference between the live privileges and the plan, as readable strings (empty = identical): table, any-column
 * and per-column privileges of the four runtime roles and PUBLIC on each given table. One query covers every
 * combination; a combination the query did not return shows up as `got undefined`.
 */
export async function orderPrivilegeMismatches(
  client: Queryable,
  tables: readonly TableColumns[],
  reconciliation = false,
  confirmation = false,
): Promise<string[]> {
  const roles = [...ALL_RUNTIME_ROLES, "public"];
  const columnTables = tables.flatMap(({ table, columns }) => columns.map(() => table));
  const columnNames = tables.flatMap(({ columns }) => [...columns]);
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
        tables.map(({ table }) => table),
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
  for (const { table, columns } of tables)
    for (const role of roles) {
      for (const privilege of TABLE_PRIVILEGES)
        check(`${role} ${privilege} on ${table}`, expectedTablePrivilege(role, table, privilege));
      for (const privilege of COLUMN_PRIVILEGES) {
        check(
          `${role} any-column ${privilege} on ${table}`,
          expectedAnyColumnPrivilege(role, table, privilege, reconciliation, confirmation),
        );
        for (const column of columns)
          check(
            `${role} ${privilege} on ${table}.${column}`,
            expectedColumnPrivilege(role, table, column, privilege, reconciliation, confirmation),
          );
      }
    }
  return mismatches;
}

/**
 * The column ACL the plan expects on the given tables: 0011 INSERT + 0013/0014 UPDATE + 0013 SELECT, none grantable, plus
 * the reconciliation (0018) and confirmation (PR-L1-4b-0) columns when the flags say the set holds them.
 */
export function expectedOrderColumnAcl(
  tables: readonly string[],
  reconciliation = false,
  confirmation = false,
  ownerTickets = false,
): string[] {
  const entries: string[] = [
    ...(ownerTickets ? expectedOwnerTicketColumnAclEntries(tables) : []),
    ...(reconciliation ? expectedReconColumnAclEntries(tables) : []),
    ...(confirmation ? expectedConfirmationColumnAclEntries(tables) : []),
  ];
  for (const table of tables)
    for (const [privilege, map] of [
      ["INSERT", PURCHASE_API_INSERT_COLUMNS],
      ["UPDATE", ORDER_API_UPDATE_COLUMNS],
      ["SELECT", ORDER_API_SELECT_COLUMNS],
    ] as const)
      for (const column of map[table] ?? [])
        entries.push(`${table}.${column}:${PURCHASE_API_ROLE}:${privilege}:false`);
  return entries.sort();
}

/** The table ACL the plan expects apart from the owner (0011 table-level SELECT only; 0013 adds no table-level grant). */
export const expectedOrderTableAclOthers = (table: string): string[] =>
  hasTableSelect(table) ? [`${PURCHASE_API_ROLE}:SELECT:false`] : [];

/**
 * Every ACL entry of every app table, column and sequence (`kind:object:grantee:PRIVILEGE:grantable`), sorted, for the
 * tables not in `except`: a before/after snapshot proves a migration changed no privilege outside the plan's tables.
 */
export async function aclSnapshot(client: Queryable, except: readonly string[]): Promise<string[]> {
  const rows = (
    await client.query(
      `SELECT 'table:' || c.relname || ':' || CASE WHEN e.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(e.grantee) END
              || ':' || e.privilege_type || ':' || e.is_grantable AS entry
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace, aclexplode(c.relacl) e
        WHERE n.nspname = 'app' AND c.relkind IN ('r', 'S') AND c.relname::text <> ALL($1::text[])
       UNION ALL
       SELECT 'column:' || c.relname || '.' || a.attname || ':' ||
              CASE WHEN e.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(e.grantee) END
              || ':' || e.privilege_type || ':' || e.is_grantable
         FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace,
              aclexplode(a.attacl) e
        WHERE n.nspname = 'app' AND c.relname::text <> ALL($1::text[]) AND a.attnum > 0 AND NOT a.attisdropped`,
      [[...except]],
    )
  ).rows;
  return rows.map((row) => row.entry as string).sort();
}

type PoolLike = { query(text: string): Promise<unknown> };

/**
 * The refusals a runtime pool must see (SQLSTATE 42501) after migration 0013, on each table, and the SELECT that must
 * succeed. Like expectRuntimePoolBehavior of purchase-runtime-grants.ts, but aware of the 0013 column grants:
 * - a role or table without any privilege: `SELECT 1`, INSERT DEFAULT VALUES, UPDATE, DELETE and TRUNCATE are refused;
 * - app_api_runtime on a table with table-level SELECT: SELECT succeeds; UPDATE of a column that is not granted, DELETE,
 *   TRUNCATE and an INSERT naming an ungranted column are refused;
 * - app_api_runtime on a select-only table (column grants only): the granted columns read; `SELECT *` (a partial column
 *   grant lets `SELECT 1` through, so `SELECT *` is used only here), a SELECT naming each ungranted column (`ungrantedSelect`, from liveUngrantedSelectColumns), INSERT,
 *   UPDATE, DELETE and TRUNCATE are refused.
 * `updateColumn` must be a column 0013 does not open for UPDATE (nor the confirmation grants, when `confirmation` is set).
 */
export async function expectOrderRuntimePoolBehavior(
  poolOf: (role: string) => PoolLike,
  tables: readonly { table: string; updateColumn: string }[],
  ungrantedSelect: Readonly<Record<string, readonly string[]>>,
  reconciliation = false,
  confirmation = false,
): Promise<void> {
  for (const [role] of RUNTIME_ROLE_SERVICES) {
    const pool = poolOf(role);
    for (const { table, updateColumn } of tables) {
      if (reconciliation && role === RECONCILIATION_ROLE && table in RECON_SELECT_COLUMNS) {
        // 0018 gives the reconciliation role column grants here; the full matrix is TC-SEC-DB-001-016's. This keeps the
        // refusals that do not depend on them: nothing of an ungranted column, no DELETE or TRUNCATE.
        if (inMap(RECON_UPDATE_COLUMNS, table, updateColumn))
          throw new Error(
            `${table}.${updateColumn} is a granted UPDATE column of the reconciliation`,
          );
        for (const statement of [
          `UPDATE app.${table} SET ${updateColumn} = ${updateColumn} WHERE false`,
          `DELETE FROM app.${table} WHERE false`,
          `TRUNCATE app.${table}`,
          `SELECT * FROM app.${table}`,
        ])
          await expect(pool.query(statement), `${role}: ${statement}`).rejects.toMatchObject({
            code: "42501",
          });
        await expect(
          pool.query(`SELECT ${(RECON_SELECT_COLUMNS[table] ?? []).join(", ")} FROM app.${table}`),
          `${role}: SELECT granted columns of ${table}`,
        ).resolves.toBeDefined();
        continue;
      }
      if (
        inMap(ORDER_API_UPDATE_COLUMNS, table, updateColumn) ||
        (confirmation && confirmationColumnPrivilege(table, updateColumn, "UPDATE"))
      )
        throw new Error(`${table}.${updateColumn} is a granted UPDATE column`);
      const api = role === PURCHASE_API_ROLE;
      const tableSelect = api && hasTableSelect(table);
      const columnSelect = api
        ? [
            ...(ORDER_API_SELECT_COLUMNS[table] ?? []),
            ...(confirmation ? confirmationColumns(table, "SELECT") : []),
          ]
        : [];
      // The confirmation grants open INSERT columns on two select-only tables (entry_tickets, notification_requests):
      // there INSERT DEFAULT VALUES passes the "any column" privilege check (23502), so an INSERT of the granted columns
      // plus the plan's ungranted probe column is the refusal instead. The full matrix is TC-SEC-DB-001-017's.
      const confirmationInsert =
        api && confirmation ? (CONFIRMATION_INSERT_COLUMNS[table] ?? []) : [];
      const confirmationProbe = CONFIRMATION_UNGRANTED_INSERT_PROBE[table];
      if (confirmationInsert.length > 0 && !confirmationProbe)
        throw new Error(`no ungranted INSERT probe column for ${table}`);
      const probe = ungrantedProbeColumn(table);
      const refused = [
        `UPDATE app.${table} SET ${updateColumn} = ${updateColumn} WHERE false`,
        `DELETE FROM app.${table} WHERE false`,
        `TRUNCATE app.${table}`,
        ...(tableSelect
          ? [probe ? ungrantedInsertStatement(table, probe) : ""].filter(Boolean)
          : confirmationInsert.length > 0
            ? [
                `INSERT INTO app.${table} (${[...confirmationInsert, confirmationProbe].join(", ")}) VALUES (${[...confirmationInsert, confirmationProbe].map(() => "NULL").join(", ")})`,
              ]
            : [`INSERT INTO app.${table} DEFAULT VALUES`]),
        ...(tableSelect
          ? []
          : columnSelect.length > 0
            ? [
                `SELECT * FROM app.${table}`,
                ...(ungrantedSelect[table] ?? []).map(
                  (column) => `SELECT "${column}" FROM app.${table}`,
                ),
              ]
            : [`SELECT 1 FROM app.${table}`]),
      ];
      if (tableSelect && !probe) throw new Error(`no ungranted INSERT probe column for ${table}`);
      for (const statement of refused)
        await expect(pool.query(statement), `${role}: ${statement}`).rejects.toMatchObject({
          code: "42501",
        });
      if (tableSelect)
        await expect(
          pool.query(`SELECT 1 FROM app.${table}`),
          `${role}: SELECT ${table}`,
        ).resolves.toBeDefined();
      if (columnSelect.length > 0)
        await expect(
          pool.query(`SELECT ${columnSelect.join(", ")} FROM app.${table}`),
          `${role}: SELECT granted columns of ${table}`,
        ).resolves.toBeDefined();
    }
  }
}
