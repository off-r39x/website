import type { Client } from "pg";

// UCR-030-005 / UCR-030-006 test harness: the stored-data defence of BR-SAL-010 and BR-SAL-011 (SPEC-100 DB-SAL-003 and
// DB-MNY-003) is a set of CHECK constraints (migration 0019, PR-SL-2), a last line of defence. The purchase-start
// transaction must not wait for their 23514 (SPEC-110 section 28), and a name or an amount that breaks the rule can only
// reach it when a row that already breaks the rule is stored. A test therefore needs a test database in which those
// constraints are absent, so that it can store such a row and watch the transaction refuse it. dropSaleLimitChecks
// removes them from the one isolated test database the file works on, through the setup identity (administrator
// connection). It first asserts that every targeted constraint exists, so a drop is never vacuous (a renamed or missing
// constraint fails the test instead of passing it), and then reports the targeted names left afterwards (always none).
// Called inside a transaction that the test rolls back, the drop lasts only for that transaction. Test only; nothing here
// is reachable from production code (production-no-tests), and a test never calls it on a database it does not own.

/** The ten constraints of DB-SAL-003 (four) and DB-MNY-003 (six), by table. */
export const SALE_LIMIT_CHECKS: readonly { readonly table: string; readonly name: string }[] = [
  { table: "app.entry_ticket_offerings", name: "ck_entry_ticket_offerings_name" },
  { table: "app.entry_ticket_offerings", name: "ck_entry_ticket_offerings_unit_amount_limit" },
  { table: "app.karaoke_sales_configurations", name: "ck_karaoke_sales_configurations_name" },
  {
    table: "app.karaoke_sales_configurations",
    name: "ck_karaoke_sales_configurations_unit_amount_limit",
  },
  { table: "app.goods", name: "ck_goods_name" },
  { table: "app.goods", name: "ck_goods_unit_amount_limit" },
  { table: "app.order_items", name: "ck_order_items_item_name_snapshot" },
  { table: "app.order_items", name: "ck_order_items_unit_amount_limit" },
  { table: "app.order_items", name: "ck_order_items_line_total_amount_limit" },
  { table: "app.orders", name: "ck_orders_total_amount_limit" },
];

/**
 * Drops the sale name and amount CHECKs (all of them, or only `only`) from the database `admin` is connected to, after
 * asserting that each of them exists. Returns the names that exist after the call (always empty), so a test can assert
 * that the defence is really absent.
 */
export async function dropSaleLimitChecks(
  admin: Client,
  only?: readonly string[],
): Promise<string[]> {
  const targets = SALE_LIMIT_CHECKS.filter(
    (check) => only === undefined || only.includes(check.name),
  );
  if (only !== undefined && targets.length !== only.length)
    throw new Error("dropSaleLimitChecks: a name outside the sale limit CHECKs was given");
  const present = await existing(admin, targets);
  const missing = targets.filter((check) => !present.includes(check.name));
  if (missing.length > 0)
    throw new Error(
      `dropSaleLimitChecks: the CHECKs to drop do not exist: ${missing.map((check) => check.name).join(", ")}`,
    );
  for (const { table, name } of targets)
    await admin.query(`ALTER TABLE ${table} DROP CONSTRAINT ${name}`);
  return existing(admin, targets);
}

async function existing(
  admin: Client,
  targets: readonly { readonly table: string; readonly name: string }[],
): Promise<string[]> {
  const rows = await admin.query(
    `SELECT conname FROM pg_constraint
      WHERE conname = ANY($1::text[]) AND connamespace = 'app'::regnamespace AND contype = 'c' ORDER BY conname`,
    [targets.map((check) => check.name)],
  );
  return rows.rows.map((row) => row.conname as string);
}
