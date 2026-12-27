// PR-L1-4a-0 / PR-L1-4a test harness: the privileges migrations 0016 and 0017 give app_api_runtime on app.webhook_receipts
// (plan 20261212-l1-4a, step C3a; SEC-DB-001..003, SPEC-100 section 22 / section 53 / section 57, SPEC-180 section 22.2,
// PAY-WHK-007, SPEC-110 section 32 step 9). Written by hand from the plan and the specification, never read from the live
// database or from the migrations, so a grant that is too wide or too narrow shows up as a difference. No database
// connection of its own: callers pass a pg client. Every check takes the grant set it expects, because the 0016 case
// stops at 0016 while the other cases run on the whole migration set.
//
// What 0016 grants (and nothing else): SELECT (stripe_event_id, processing_state) and INSERT (the eight columns of the
// intake's resolve). No UPDATE of any column, so no row lock either (PostgreSQL ties row locks to the UPDATE privilege).
// What 0017 adds (and nothing else): SELECT (updated_at) and UPDATE (updated_at), for the takeover of a stale RECEIVED
// Receipt (SPEC-110 section 32 step 9: the conditional UPDATE of updated_at, with RETURNING updated_at) and the
// updated_at the resolve returns for the finalisation of step 16. With an UPDATE privilege on one column the role can
// take row locks (FOR UPDATE and the others); the intake takes none. The state transitions of PR-L1-4b get their
// privileges from the migration of that change.
// What the confirmation grants migration (PR-L1-4b-0) adds (and nothing else): UPDATE (processing_state, processed_at,
// last_error_code), for the finalisation of SPEC-110 section 32 step 16 in the confirmation transaction (DB-PAY-005). The
// tests that run on the whole migration set use WEBHOOK_GRANTS_CONFIRMATION; the 0016 and 0017 cases stop before it.
import { expect } from "vitest";
import { liveColumns } from "./checkout-runtime-grants.ts";
import { CONFIRMATION_UPDATE_COLUMNS } from "./confirmation-runtime-grants.ts";
import {
  ALL_RUNTIME_ROLES,
  COLUMN_PRIVILEGES,
  PURCHASE_API_ROLE,
  RUNTIME_ROLE_SERVICES,
  TABLE_PRIVILEGES,
} from "./purchase-runtime-grants.ts";

export const WEBHOOK_RECEIPTS = "webhook_receipts";
/** 0016: SELECT (stripe_event_id, processing_state). */
export const WEBHOOK_API_SELECT_COLUMNS = ["stripe_event_id", "processing_state"] as const;
export const WEBHOOK_API_INSERT_COLUMNS = [
  "stripe_event_id",
  "event_type",
  "stripe_object_id",
  "stripe_account_id",
  "livemode",
  "processing_state",
  "payload_sha256",
  "canonical_snapshot",
] as const;
/** 0016 grants no UPDATE on webhook_receipts. */
export const WEBHOOK_API_UPDATE_COLUMNS: readonly string[] = [];
/** 0017 adds SELECT (updated_at) and UPDATE (updated_at), and nothing else. */
export const WEBHOOK_TAKEOVER_COLUMNS = ["updated_at"] as const;

/** The column privileges app_api_runtime is expected to hold on webhook_receipts after a given migration. */
export interface WebhookGrantSet {
  readonly label: string;
  readonly select: readonly string[];
  readonly insert: readonly string[];
  readonly update: readonly string[];
}
export const WEBHOOK_GRANTS_0016: WebhookGrantSet = {
  label: "0016",
  select: WEBHOOK_API_SELECT_COLUMNS,
  insert: WEBHOOK_API_INSERT_COLUMNS,
  update: WEBHOOK_API_UPDATE_COLUMNS,
};
export const WEBHOOK_GRANTS_0017: WebhookGrantSet = {
  label: "0017",
  select: [...WEBHOOK_API_SELECT_COLUMNS, ...WEBHOOK_TAKEOVER_COLUMNS],
  insert: WEBHOOK_API_INSERT_COLUMNS,
  update: WEBHOOK_TAKEOVER_COLUMNS,
};
/** The confirmation grants migration adds UPDATE (processing_state, processed_at, last_error_code) to 0017, nothing else. */
export const WEBHOOK_CONFIRMATION_UPDATE_COLUMNS: readonly string[] =
  CONFIRMATION_UPDATE_COLUMNS[WEBHOOK_RECEIPTS] ?? [];
export const WEBHOOK_GRANTS_CONFIRMATION: WebhookGrantSet = {
  label: "confirmation",
  select: WEBHOOK_GRANTS_0017.select,
  insert: WEBHOOK_GRANTS_0017.insert,
  update: [...WEBHOOK_GRANTS_0017.update, ...WEBHOOK_CONFIRMATION_UPDATE_COLUMNS],
};
/** A named sample of columns that stay closed for SELECT after 0016 (the live-catalog loop covers every other column). */
export const WEBHOOK_UNGRANTED_SELECT_SAMPLE = [
  "id",
  "event_type",
  "stripe_object_id",
  "stripe_account_id",
  "livemode",
  "payload_sha256",
  "canonical_snapshot",
  "received_at",
  "processed_at",
  "last_error_code",
  "updated_at",
] as const;
/** Columns an INSERT of app_api_runtime must refuse (id is identity; the others are defaults or later transitions). */
export const WEBHOOK_UNGRANTED_INSERT_SAMPLE = [
  "received_at",
  "processed_at",
  "last_error_code",
  "updated_at",
] as const;

interface Queryable {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}
const has = (columns: readonly string[], column: string) => columns.includes(column);

export function expectedWebhookColumnPrivilege(
  grants: WebhookGrantSet,
  role: string,
  column: string,
  privilege: string,
): boolean {
  if (role !== PURCHASE_API_ROLE) return false;
  if (privilege === "SELECT") return has(grants.select, column);
  if (privilege === "INSERT") return has(grants.insert, column);
  if (privilege === "UPDATE") return has(grants.update, column);
  return false;
}

/** has_any_column_privilege: app_api_runtime has a privilege on some column exactly where the set names a column. */
export const expectedWebhookAnyColumnPrivilege = (
  grants: WebhookGrantSet,
  role: string,
  privilege: string,
): boolean =>
  role === PURCHASE_API_ROLE &&
  ((privilege === "SELECT" && grants.select.length > 0) ||
    (privilege === "INSERT" && grants.insert.length > 0) ||
    (privilege === "UPDATE" && grants.update.length > 0));

/** The column ACL (`table.column:grantee:PRIVILEGE:grantable`) the plan expects on webhook_receipts, sorted. */
export function expectedWebhookColumnAcl(grants: WebhookGrantSet): string[] {
  const entries: string[] = [];
  for (const [privilege, columns] of [
    ["SELECT", grants.select],
    ["INSERT", grants.insert],
    ["UPDATE", grants.update],
  ] as const)
    for (const column of columns)
      entries.push(`${WEBHOOK_RECEIPTS}.${column}:${PURCHASE_API_ROLE}:${privilege}:false`);
  return entries.sort();
}

/**
 * Every difference between the live privileges and the plan on webhook_receipts, as readable strings (empty =
 * identical): table, any-column and per-column privileges of the four runtime roles and PUBLIC.
 */
export async function webhookPrivilegeMismatches(
  client: Queryable,
  grants: WebhookGrantSet,
): Promise<string[]> {
  const roles = [...ALL_RUNTIME_ROLES, "public"];
  const columns = (await liveColumns(client, WEBHOOK_RECEIPTS)).map((row) => row.column);
  const rows = (
    await client.query(
      `SELECT 'table' AS kind, r.role, p.privilege, NULL::text AS col,
              has_table_privilege(r.role, 'app.webhook_receipts', p.privilege) AS allowed
         FROM unnest($1::text[]) r(role), unnest($2::text[]) p(privilege)
       UNION ALL
       SELECT 'any', r.role, p.privilege, NULL,
              has_any_column_privilege(r.role, 'app.webhook_receipts', p.privilege)
         FROM unnest($1::text[]) r(role), unnest($3::text[]) p(privilege)
       UNION ALL
       SELECT 'column', r.role, p.privilege, c.column_name,
              has_column_privilege(r.role, 'app.webhook_receipts', c.column_name, p.privilege)
         FROM unnest($4::text[]) c(column_name), unnest($1::text[]) r(role), unnest($3::text[]) p(privilege)`,
      [roles, [...TABLE_PRIVILEGES], [...COLUMN_PRIVILEGES], columns],
    )
  ).rows as {
    kind: string;
    role: string;
    privilege: string;
    col: string | null;
    allowed: boolean | null;
  }[];
  const expectedCount =
    roles.length * TABLE_PRIVILEGES.length +
    roles.length * COLUMN_PRIVILEGES.length +
    columns.length * roles.length * COLUMN_PRIVILEGES.length;
  const mismatches: string[] = [];
  if (rows.length !== expectedCount)
    mismatches.push(`privilege matrix rows: expected ${expectedCount}, got ${rows.length}`);
  for (const { kind, role, privilege, col, allowed } of rows) {
    if (kind === "table") {
      if (allowed !== false)
        mismatches.push(`${role} ${privilege} on webhook_receipts (table): ${allowed}`);
    } else if (kind === "any") {
      if (allowed !== expectedWebhookAnyColumnPrivilege(grants, role, privilege))
        mismatches.push(`${role} any-column ${privilege} on webhook_receipts: ${allowed}`);
    } else if (allowed !== expectedWebhookColumnPrivilege(grants, role, col as string, privilege))
      mismatches.push(`${role} ${privilege} on webhook_receipts.${col}: ${allowed}`);
  }
  return mismatches;
}

type PoolLike = { query(text: string): Promise<unknown> };

/**
 * What the three runtime pools see on webhook_receipts under a grant set (SQLSTATE 42501 for each refusal):
 * - app_email_runtime and app_reconciliation_runtime: every statement, `SELECT 1` and INSERT DEFAULT VALUES included;
 * - app_api_runtime: the granted SELECT columns read, and so does `SELECT 1` (a SELECT naming no column passes on any
 *   column privilege); `SELECT *` and each live column that is not granted are refused;
 *   an INSERT that adds any other live column is refused while the granted columns alone reach NOT NULL (23502); an
 *   UPDATE of each granted column passes and an UPDATE of every other live column is refused; the row locks pass when
 *   some column is granted UPDATE (0017) and are refused when none is (0016); DELETE and TRUNCATE are refused.
 */
export async function expectWebhookRuntimePoolBehavior(
  poolOf: (role: string) => PoolLike,
  admin: Queryable,
  grants: WebhookGrantSet,
): Promise<void> {
  const live = await liveColumns(admin, WEBHOOK_RECEIPTS);
  for (const [role] of RUNTIME_ROLE_SERVICES) {
    const pool = poolOf(role);
    const refuse = (statement: string) =>
      expect(pool.query(statement), `${role}: ${statement}`).rejects.toMatchObject({
        code: "42501",
      });
    const pass = (statement: string) =>
      expect(pool.query(statement), `${role}: ${statement}`).resolves.toBeDefined();
    await refuse(`DELETE FROM app.${WEBHOOK_RECEIPTS} WHERE false`);
    await refuse(`TRUNCATE app.${WEBHOOK_RECEIPTS}`);
    if (role !== PURCHASE_API_ROLE) {
      await refuse(`SELECT 1 FROM app.${WEBHOOK_RECEIPTS}`);
      await refuse(`SELECT * FROM app.${WEBHOOK_RECEIPTS}`);
      await refuse(`INSERT INTO app.${WEBHOOK_RECEIPTS} DEFAULT VALUES`);
      await refuse(`UPDATE app.${WEBHOOK_RECEIPTS} SET updated_at = updated_at WHERE false`);
      await refuse(`SELECT stripe_event_id FROM app.${WEBHOOK_RECEIPTS} FOR UPDATE`);
      continue;
    }
    const select: string[] = [...grants.select];
    await pass(`SELECT ${select.join(", ")} FROM app.${WEBHOOK_RECEIPTS}`);
    // A SELECT that names no column needs a SELECT privilege on any one column, so it is not a refusal here (review of
    // PR #156); only `SELECT *` and the ungranted columns are.
    await pass(`SELECT 1 FROM app.${WEBHOOK_RECEIPTS}`);
    await refuse(`SELECT * FROM app.${WEBHOOK_RECEIPTS}`);
    const ungrantedSelect = live.filter(({ column }) => !select.includes(column));
    expect(ungrantedSelect.length, "ungranted SELECT columns found").toBeGreaterThan(0);
    for (const { column } of ungrantedSelect)
      await refuse(`SELECT "${column}" FROM app.${WEBHOOK_RECEIPTS}`);
    await refuse(`SELECT stripe_event_id, payload_sha256 FROM app.${WEBHOOK_RECEIPTS}`);

    const insert: string[] = [...grants.insert];
    await expect(
      pool.query(
        `INSERT INTO app.${WEBHOOK_RECEIPTS} (${insert.join(", ")}) VALUES (${insert.map(() => "NULL").join(", ")})`,
      ),
      `${role}: granted INSERT columns reach NOT NULL`,
    ).rejects.toMatchObject({ code: "23502" });
    // Every live column that is not granted, the identity id included (it takes DEFAULT, the only value an INSERT may
    // give it; the privilege check still comes first).
    for (const { column, useDefault } of live.filter((row) => !insert.includes(row.column)))
      await refuse(
        `INSERT INTO app.${WEBHOOK_RECEIPTS} (${[...insert, column].join(", ")}) VALUES (${[...insert.map(() => "NULL"), useDefault ? "DEFAULT" : "NULL"].join(", ")})`,
      );

    for (const { column, assignment } of live) {
      // A self-assignment reads the column, which needs SELECT on it too: a granted column that is not readable
      // (processed_at and last_error_code of the confirmation grants) takes DEFAULT, so only UPDATE is checked.
      const value =
        grants.update.includes(column) && !grants.select.includes(column) ? "DEFAULT" : assignment;
      const statement = `UPDATE app.${WEBHOOK_RECEIPTS} SET "${column}" = ${value} WHERE false`;
      if (grants.update.includes(column)) await pass(statement);
      else await refuse(statement);
    }
    // Row locks follow the UPDATE privilege on any one column (PostgreSQL): refused without it, allowed with it.
    for (const clause of ["FOR UPDATE", "FOR NO KEY UPDATE", "FOR SHARE", "FOR KEY SHARE"]) {
      const statement = `SELECT stripe_event_id FROM app.${WEBHOOK_RECEIPTS} WHERE false ${clause}`;
      if (grants.update.length > 0) await pass(statement);
      else await refuse(statement);
    }
  }
}
