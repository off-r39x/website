// PR-L1-4a-0 test harness: the privileges migration 0016 adds for app_api_runtime on app.webhook_receipts (plan
// 20261212-l1-4a, step C3a and the approval of 2026-12-12 for UCR proposal W-4; SEC-DB-001..003, SPEC-100 section 22 /
// section 53 / section 57, SPEC-180 section 22.2, PAY-WHK-007). Written by hand from the plan, never read from the live
// database or from the migration, so a grant that is too wide or too narrow shows up as a difference. No database
// connection of its own: callers pass a pg client.
//
// What 0016 grants (and nothing else): SELECT (stripe_event_id, processing_state, updated_at), INSERT (the eight
// columns of the intake's resolve) and UPDATE (updated_at). updated_at is granted for SELECT and UPDATE because the
// decision for W-4 lets one request take over a stale RECEIVED Receipt with a conditional update of updated_at; the
// takeover itself is not implemented here (it waits for the specification PR), only its privilege is. A column-level
// UPDATE also lets the role take row locks (FOR UPDATE and the others), which PostgreSQL ties to the UPDATE privilege.
import { expect } from "vitest";
import { liveColumns } from "./checkout-runtime-grants.ts";
import {
  ALL_RUNTIME_ROLES,
  COLUMN_PRIVILEGES,
  PURCHASE_API_ROLE,
  RUNTIME_ROLE_SERVICES,
  TABLE_PRIVILEGES,
} from "./purchase-runtime-grants.ts";

export const WEBHOOK_RECEIPTS = "webhook_receipts";
export const WEBHOOK_API_SELECT_COLUMNS = [
  "stripe_event_id",
  "processing_state",
  "updated_at",
] as const;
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
export const WEBHOOK_API_UPDATE_COLUMNS = ["updated_at"] as const;
/** A named sample of columns that stay closed for SELECT (the live-catalog loop covers every other column). */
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
  role: string,
  column: string,
  privilege: string,
): boolean {
  if (role !== PURCHASE_API_ROLE) return false;
  if (privilege === "SELECT") return has(WEBHOOK_API_SELECT_COLUMNS, column);
  if (privilege === "INSERT") return has(WEBHOOK_API_INSERT_COLUMNS, column);
  if (privilege === "UPDATE") return has(WEBHOOK_API_UPDATE_COLUMNS, column);
  return false;
}

/** has_any_column_privilege: app_api_runtime has SELECT, INSERT and UPDATE on some column; REFERENCES on none. */
export const expectedWebhookAnyColumnPrivilege = (role: string, privilege: string): boolean =>
  role === PURCHASE_API_ROLE && ["SELECT", "INSERT", "UPDATE"].includes(privilege);

/** The column ACL (`table.column:grantee:PRIVILEGE:grantable`) the plan expects on webhook_receipts, sorted. */
export function expectedWebhookColumnAcl(): string[] {
  const entries: string[] = [];
  for (const [privilege, columns] of [
    ["SELECT", WEBHOOK_API_SELECT_COLUMNS],
    ["INSERT", WEBHOOK_API_INSERT_COLUMNS],
    ["UPDATE", WEBHOOK_API_UPDATE_COLUMNS],
  ] as const)
    for (const column of columns)
      entries.push(`${WEBHOOK_RECEIPTS}.${column}:${PURCHASE_API_ROLE}:${privilege}:false`);
  return entries.sort();
}

/**
 * Every difference between the live privileges and the plan on webhook_receipts, as readable strings (empty =
 * identical): table, any-column and per-column privileges of the four runtime roles and PUBLIC.
 */
export async function webhookPrivilegeMismatches(client: Queryable): Promise<string[]> {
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
      if (allowed !== expectedWebhookAnyColumnPrivilege(role, privilege))
        mismatches.push(`${role} any-column ${privilege} on webhook_receipts: ${allowed}`);
    } else if (allowed !== expectedWebhookColumnPrivilege(role, col as string, privilege))
      mismatches.push(`${role} ${privilege} on webhook_receipts.${col}: ${allowed}`);
  }
  return mismatches;
}

type PoolLike = { query(text: string): Promise<unknown> };

/**
 * What the three runtime pools see on webhook_receipts once 0016 is applied (SQLSTATE 42501 for each refusal):
 * - app_email_runtime and app_reconciliation_runtime: every statement, `SELECT 1` and INSERT DEFAULT VALUES included;
 * - app_api_runtime: the granted SELECT columns read; `SELECT *` and each live column that is not granted are refused;
 *   an INSERT that adds any other live column is refused while the granted columns alone reach NOT NULL (23502); an
 *   UPDATE of a live column other than updated_at is refused while updated_at is accepted; row locks are accepted (they
 *   follow the UPDATE privilege); DELETE and TRUNCATE are refused.
 */
export async function expectWebhookRuntimePoolBehavior(
  poolOf: (role: string) => PoolLike,
  admin: Queryable,
): Promise<void> {
  const live = await liveColumns(admin, WEBHOOK_RECEIPTS);
  for (const [role] of RUNTIME_ROLE_SERVICES) {
    const pool = poolOf(role);
    const refuse = (statement: string) =>
      expect(pool.query(statement), `${role}: ${statement}`).rejects.toMatchObject({
        code: "42501",
      });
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
    const select: string[] = [...WEBHOOK_API_SELECT_COLUMNS];
    await expect(
      pool.query(`SELECT ${select.join(", ")} FROM app.${WEBHOOK_RECEIPTS}`),
      `${role}: SELECT granted columns`,
    ).resolves.toBeDefined();
    await refuse(`SELECT * FROM app.${WEBHOOK_RECEIPTS}`);
    const ungrantedSelect = live.filter(({ column }) => !select.includes(column));
    expect(ungrantedSelect.length, "ungranted SELECT columns found").toBeGreaterThan(0);
    for (const { column } of ungrantedSelect)
      await refuse(`SELECT "${column}" FROM app.${WEBHOOK_RECEIPTS}`);
    await refuse(`SELECT stripe_event_id, payload_sha256 FROM app.${WEBHOOK_RECEIPTS}`);

    const insert: string[] = [...WEBHOOK_API_INSERT_COLUMNS];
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

    const update: string[] = [...WEBHOOK_API_UPDATE_COLUMNS];
    for (const { column, assignment } of live.filter((row) => !update.includes(row.column)))
      await refuse(`UPDATE app.${WEBHOOK_RECEIPTS} SET "${column}" = ${assignment} WHERE false`);
    for (const column of update)
      await expect(
        pool.query(`UPDATE app.${WEBHOOK_RECEIPTS} SET "${column}" = DEFAULT WHERE false`),
        `${role}: granted UPDATE of ${column}`,
      ).resolves.toBeDefined();
    // Row locks follow the UPDATE privilege: with UPDATE (updated_at) granted they are accepted on the SELECT columns.
    for (const clause of ["FOR UPDATE", "FOR NO KEY UPDATE", "FOR SHARE", "FOR KEY SHARE"])
      await expect(
        pool.query(`SELECT stripe_event_id FROM app.${WEBHOOK_RECEIPTS} ${clause}`),
        `${role}: ${clause}`,
      ).resolves.toBeDefined();
  }
}
