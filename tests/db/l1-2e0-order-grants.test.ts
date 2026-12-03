import { copyFile, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, runMigrations } from "../../packages/db/src/index.ts";
import { catalogSatisfies } from "../../packages/db/src/readiness.ts";
import { catalogQuery } from "../../packages/db/src/schema-contract.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import {
  aclSnapshot,
  expectedOrderColumnAcl,
  expectedOrderTableAclOthers,
  liveUngrantedSelectColumns,
  liveUngrantedUpdateColumns,
  ORDER_0013_UNGRANTED_UPDATE_TABLES,
  ORDER_0013_UPDATE_COLUMNS,
  ORDER_API_SELECT_COLUMNS,
  ORDER_API_UNGRANTED_SELECT_COLUMNS,
  ORDER_API_UNGRANTED_UPDATE_COLUMNS,
  ORDER_API_UPDATE_COLUMNS,
  ORDER_GRANT_TABLES,
  orderPrivilegeMismatches,
} from "../harness/db/order-runtime-grants.ts";
import {
  ALL_RUNTIME_ROLES,
  columnAclEntries,
  RUNTIME_ROLE_SERVICES,
  TABLE_PRIVILEGES,
  tableAcl,
} from "../harness/db/purchase-runtime-grants.ts";

// PR-L1-2e-0: migration 0013 gives app_api_runtime, and only it, the privileges the Order release (releaseOrderResources)
// and the owner's Order read (API-ORD-001..003, Entitlements, receipt, notification summary) need: column-level UPDATE
// on three tables (state and its time only) and column-level SELECT on four tables that had no privilege at all
// (SEC-DB-001..003, DB-ORD-001, DB-FK-004, SPEC-100 §53, §16-§21, §43.1, SPEC-140 §38-§39, SPEC-180 §22.2). The
// goods_order_items UPDATE waits for UCR-030-003 (plan U-3) and is NOT granted by 0013; PR-L1-2e-2a (0014) grants it
// (state, updated_at). Real PostgreSQL 17 (TST-GEN-004,
// TST-DB-001, DEV-TST-003). The expected sets are the hand-written constants of tests/harness/db/order-runtime-grants.ts,
// never read from the live database or the migration. All data is synthetic. A role guards which columns may be
// written, not their values: the states written below are the repository's decision, so no case claims that the role
// protects a state.
//
// The database is first built from a temporary copy of the migrations up to 0012 (the ACLs are snapshotted), then the
// 0013 file is applied from a second temporary copy with the production runner (the checks of the 0013 file itself and
// the before/after ACL snapshot belong to that step), then 0014 (PR-L1-2e-2a) from a third copy. The live-privilege and
// runtime-behaviour cases check the state after 0014, which is the plan of the harness; later migrations are ignored,
// so a migration that grants more later does not change what this file checks. The catalog after 0014 is compared with
// the 0010 fixture (fixtures/db/required-catalog-0010.json): 0011-0014 are GRANT-only and schema-contract.json records no ACL.

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

const REPO_MIGRATIONS = resolve(process.cwd(), "../packages/db/migrations");
const PREVIOUS_VERSION = "0012_review_case_api_grants";
const CATALOG_0010 = resolve(process.cwd(), "fixtures/db/required-catalog-0010.json");
const API = "app_api_runtime";
const SALES = {
  currency: "JPY",
  sales_starts_at: "2030-01-01T00:00:00Z",
  sales_ends_at: "2030-01-02T00:00:00Z",
};
const subject = (n: number) =>
  `00000000-0000-4000-8000-${(0xe00000 + n).toString(16).padStart(12, "0")}`;
const sorted = (values: readonly string[]) => [...values].sort();

let admin: Client;
const runtimes = new Map<string, ReturnType<typeof createDatabase>>();
const poolOf = (role: string): Pool => {
  const runtime = runtimes.get(role);
  if (!runtime) throw new Error(`runtime pool ${role} is not open`);
  return runtime.pool;
};
const roots: string[] = [];
let nextFile: string | undefined;
let releaseFile: string | undefined;
let outsideBefore: string[] = [];
let outsideAfter: string[] = [];
let ids: Record<string, string> = {};

async function inCwd<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const before = process.cwd();
  process.chdir(dir);
  try {
    return await fn();
  } finally {
    process.chdir(before);
  }
}

/** A temporary copy of the repository migrations whose last file starts with `lastPrefix`, laid out as migrationIdentities expects. */
async function migrationsThrough(lastPrefix: string): Promise<string> {
  const names = (await readdir(REPO_MIGRATIONS)).filter((file) => file.endsWith(".sql")).sort();
  const last = names.findIndex((file) => file.startsWith(lastPrefix));
  if (last < 0) throw new Error(`migration ${lastPrefix}*.sql is missing`);
  const root = await mkdtemp(join(tmpdir(), "r39x-l12e0-grants-"));
  roots.push(root);
  const dir = join(root, "packages/db/migrations");
  await mkdir(dir, { recursive: true });
  for (const file of names.slice(0, last + 1))
    await copyFile(join(REPO_MIGRATIONS, file), join(dir, file));
  return root;
}

async function insertAdmin(table: string, row: Record<string, unknown>, key = "id") {
  const columns = Object.keys(row);
  const statement = `INSERT INTO app.${table}(${columns.join(", ")}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING ${key}`;
  return String((await admin.query(statement, Object.values(row))).rows[0][key]);
}

/** Synthetic Entry order (with a payment, a ticket and a notification) and Goods order, committed by the administrator. */
async function seed(): Promise<Record<string, string>> {
  const profile = await insertAdmin("business_profiles", { auth_subject: subject(1) });
  const event = await insertAdmin("events", { name: "合成イベント" });
  const offering = await insertAdmin("entry_ticket_offerings", {
    ...SALES,
    event_id: event,
    name: "合成入場券",
    unit_amount: 750,
    sale_control_state: "ENABLED",
    sales_capacity: 100,
    purchase_limit: 4,
  });
  const goods = await insertAdmin("goods", {
    ...SALES,
    event_id: event,
    name: "合成グッズ",
    unit_amount: 750,
    sale_control_state: "ENABLED",
    purchase_limit: 3,
  });
  const entryOrder = await insertAdmin("orders", {
    purchase_cause_key: subject(10),
    customer_profile_id: profile,
    purpose: "ENTRY_TICKET_PURCHASE",
    state: "AWAITING_PAYMENT",
    currency: "JPY",
    total_amount: 1500,
  });
  const entryItem = await insertAdmin("order_items", {
    order_id: entryOrder,
    purpose: "ENTRY_TICKET_PURCHASE",
    line_no: 1,
    quantity: 2,
    unit_amount: 750,
    currency: "JPY",
    item_name_snapshot: "合成明細",
    entry_offering_id: offering,
  });
  const entryAllocation = await insertAdmin("entry_sales_allocations", {
    order_item_id: entryItem,
    order_id: entryOrder,
    purpose: "ENTRY_TICKET_PURCHASE",
    offering_id: offering,
    quantity: 2,
    state: "HELD",
  });
  const attempt = await insertAdmin("checkout_attempts", {
    order_id: entryOrder,
    attempt_no: 1,
    stripe_idempotency_key: "synthetic-idempotency-2e0",
    creation_result: "SUCCEEDED",
  });
  const binding = await insertAdmin("payment_bindings", {
    order_id: entryOrder,
    checkout_attempt_id: attempt,
    stripe_checkout_session_id: "cs_test_synthetic2e0",
    checkout_session_created_at: "2030-01-01T00:00:00Z",
    amount_total: 1500,
    currency: "JPY",
    payment_completed_at: "2030-01-01T00:10:00Z",
    stripe_receipt_url: "https://receipt.example.com/synthetic-2e0",
  });
  const ticket = await insertAdmin("entry_tickets", {
    order_id: entryOrder,
    order_item_id: entryItem,
    order_purpose: "ENTRY_TICKET_PURCHASE",
    owner_profile_id: profile,
    issuance_ordinal: 1,
    state: "VALID",
  });
  const notification = await insertAdmin("notification_requests", {
    business_cause_key: subject(20),
    notification_type: "ORDER_CONFIRMATION",
    recipient_profile_id: profile,
    source_order_id: entryOrder,
    state: "PENDING",
  });
  const goodsOrder = await insertAdmin("orders", {
    purchase_cause_key: subject(11),
    customer_profile_id: profile,
    purpose: "GOODS_PURCHASE",
    state: "AWAITING_PAYMENT",
    currency: "JPY",
    total_amount: 750,
  });
  const goodsItem = await insertAdmin("order_items", {
    order_id: goodsOrder,
    purpose: "GOODS_PURCHASE",
    line_no: 1,
    quantity: 1,
    unit_amount: 750,
    currency: "JPY",
    item_name_snapshot: "合成グッズ明細",
    goods_id: goods,
  });
  await insertAdmin(
    "goods_order_items",
    {
      order_item_id: goodsItem,
      order_id: goodsOrder,
      order_purpose: "GOODS_PURCHASE",
      customer_profile_id: profile,
      goods_id: goods,
      state: "PENDING_PAYMENT",
    },
    "order_item_id",
  );
  const goodsAllocation = await insertAdmin("goods_sales_allocations", {
    goods_order_item_id: goodsItem,
    goods_id: goods,
    quantity: 1,
    state: "HELD",
  });
  return {
    profile,
    entryOrder,
    entryItem,
    entryAllocation,
    attempt,
    binding,
    ticket,
    notification,
    goodsOrder,
    goodsItem,
    goodsAllocation,
  };
}

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  expect((await admin.query("SHOW TimeZone")).rows[0].TimeZone).toBe("UTC");
  expect((await admin.query("SHOW transaction_isolation")).rows[0].transaction_isolation).toBe(
    "read committed",
  );
  // The database as the build before 0013 leaves it (migrations up to 0012), then 0013 with the production runner.
  const previousRoot = await migrationsThrough("0012_");
  const nextRoot = await migrationsThrough("0013_");
  const files = (await readdir(join(nextRoot, "packages/db/migrations"))).sort();
  nextFile = files.at(-1);
  // PR-L1-2e-2a: 0014 is applied on top when it exists; until then the live-privilege cases below fail.
  const releaseRoot = (await readdir(REPO_MIGRATIONS)).some((file) => file.startsWith("0014_"))
    ? await migrationsThrough("0014_")
    : undefined;
  if (releaseRoot)
    releaseFile = (await readdir(join(releaseRoot, "packages/db/migrations"))).sort().at(-1);
  await inCwd(previousRoot, () => prepareFoundationDatabase(admin));
  await installSyntheticDirectory(admin);
  outsideBefore = await aclSnapshot(admin, ORDER_GRANT_TABLES);
  const migrator = new Client({ connectionString: url });
  await migrator.connect();
  try {
    await migrator.query("SET ROLE app_migrator");
    await inCwd(nextRoot, () => runMigrations(migrator));
  } finally {
    await migrator.end();
  }
  outsideAfter = await aclSnapshot(admin, ORDER_GRANT_TABLES);
  if (releaseRoot) {
    const releaseMigrator = new Client({ connectionString: url });
    await releaseMigrator.connect();
    try {
      await releaseMigrator.query("SET ROLE app_migrator");
      await inCwd(releaseRoot, () => runMigrations(releaseMigrator));
    } finally {
      await releaseMigrator.end();
    }
  }
  const ca = await readFile(caPath as string, "utf8");
  for (const [role, service] of RUNTIME_ROLE_SERVICES) {
    const runtimeUrl = new URL(url as string);
    runtimeUrl.username = role;
    runtimeUrl.password = "";
    runtimeUrl.search = "";
    runtimes.set(
      role,
      createDatabase({ connectionString: runtimeUrl.href, environment: "test", service, ca }),
    );
  }
  ids = await seed();
});

afterAll(async () => {
  try {
    for (const runtime of runtimes.values()) await runtime.close();
    await admin?.end();
  } finally {
    for (const root of roots) await rm(root, { recursive: true, force: true });
  }
});

async function liveColumns(): Promise<{ table: string; columns: string[] }[]> {
  const rows = (
    await admin.query(
      `SELECT c.relname AS table_name,
              array_agg(a.attname::text ORDER BY a.attnum) AS columns
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
        WHERE n.nspname = 'app' AND c.relname = ANY($1) GROUP BY c.relname`,
      [[...ORDER_GRANT_TABLES]],
    )
  ).rows as { table_name: string; columns: string[] }[];
  return rows.map((row) => ({ table: row.table_name, columns: row.columns }));
}

// ---- TC-SEC-DB-001-010 --------------------------------------------------------------------------

describe("TC-SEC-DB-001-010 migration 0013 grants app_api_runtime exactly the order release and owner read privileges (SEC-DB-001..003, real PostgreSQL 17)", () => {
  it("TC-SEC-DB-001-010 the 0013 file is seven column-level GRANT statements to app_api_runtime only (UPDATE on three tables, SELECT on four) and follows 0012 in the journal", async () => {
    expect(nextFile, "migration 0013_*.sql exists").toMatch(/^0013_/);
    const journal = (
      await admin.query('SELECT version FROM app.schema_migrations ORDER BY version COLLATE "C"')
    ).rows.map((row) => row.version as string);
    const position = journal.indexOf((nextFile as string).slice(0, -4));
    expect(position, "0013 is applied").toBeGreaterThan(0);
    expect(journal[position - 1]).toBe(PREVIOUS_VERSION);

    const source = await readFile(resolve(REPO_MIGRATIONS, nextFile as string), "utf8");
    const body = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/--[^\n]*/g, "");
    const statements = body
      .split(";")
      .map((part) => part.replace(/\s+/g, " ").trim())
      .filter(Boolean);
    expect(statements).toHaveLength(7);
    for (const statement of statements) {
      expect(statement, statement).toMatch(/^GRANT (SELECT|UPDATE) \(/);
      expect(statement, statement).toMatch(/ TO app_api_runtime$/);
    }
    for (const forbidden of [
      /\bPUBLIC\b/i,
      /app_email_runtime|app_reconciliation_runtime|app_runtime\b|app_migrator/,
      /\bSEQUENCE\b/i,
      /\bALL\b/i,
      /WITH GRANT OPTION/i,
      /\bINSERT\b/i,
      /\bDELETE\b/i,
      /\bTRUNCATE\b/i,
      /\bCREATE\b/i,
      /\bALTER\b/i,
      /\bDROP\b/i,
      /\bREVOKE\b/i,
    ])
      expect(body, String(forbidden)).not.toMatch(forbidden);

    const parsed: Record<string, Record<string, string[]>> = { SELECT: {}, UPDATE: {} };
    for (const statement of statements) {
      const match = /^GRANT (SELECT|UPDATE) \(([^)]*)\) ON app\.([a-z_]+) TO app_api_runtime$/.exec(
        statement,
      );
      if (!match) throw new Error(`unexpected grant: ${statement}`);
      (parsed[match[1] as string] as Record<string, string[]>)[match[3] as string] = (
        match[2] as string
      )
        .split(",")
        .map((column) => column.trim())
        .sort();
    }
    expect(Object.keys(parsed.UPDATE as object).sort()).toEqual(
      Object.keys(ORDER_0013_UPDATE_COLUMNS).sort(),
    );
    expect(Object.keys(parsed.SELECT as object).sort()).toEqual(
      Object.keys(ORDER_API_SELECT_COLUMNS).sort(),
    );
    for (const [table, columns] of Object.entries(ORDER_0013_UPDATE_COLUMNS))
      expect(parsed.UPDATE?.[table], `UPDATE ${table}`).toEqual(sorted(columns));
    for (const [table, columns] of Object.entries(ORDER_API_SELECT_COLUMNS))
      expect(parsed.SELECT?.[table], `SELECT ${table}`).toEqual(sorted(columns));
    // The Goods Order Item UPDATE waits for UCR-030-003 (plan U-3): the 0013 file never names the table (0014 does).
    for (const table of ORDER_0013_UNGRANTED_UPDATE_TABLES)
      expect(body, table).not.toMatch(new RegExp(`\\b${table}\\b`));
  });

  it("TC-SEC-DB-001-010 the live privileges after 0014 equal the plan on the eight tables (no difference): the other three roles and PUBLIC hold nothing, no grant option, no DELETE or TRUNCATE for anybody", async () => {
    expect(releaseFile?.startsWith("0014_"), "migration 0014_*.sql exists (PR-L1-2e-2a)").toBe(
      true,
    );
    const live = await liveColumns();
    expect(live.map((row) => row.table).sort()).toEqual([...ORDER_GRANT_TABLES].sort());
    // Every column the plan names exists (a typo cannot make the comparison vacuous).
    for (const map of [
      ORDER_API_UPDATE_COLUMNS,
      ORDER_API_SELECT_COLUMNS,
      ORDER_API_UNGRANTED_UPDATE_COLUMNS,
      ORDER_API_UNGRANTED_SELECT_COLUMNS,
    ])
      for (const [table, columns] of Object.entries(map))
        for (const column of columns)
          expect(live.find((row) => row.table === table)?.columns, `${table}.${column}`).toContain(
            column,
          );
    expect(await orderPrivilegeMismatches(admin, live)).toEqual([]);
    expect(await columnAclEntries(admin, ORDER_GRANT_TABLES)).toEqual(
      expectedOrderColumnAcl(ORDER_GRANT_TABLES),
    );
    for (const table of ORDER_GRANT_TABLES) {
      const acl = await tableAcl(admin, table);
      expect(acl.ownerPresent, `${table}: owner`).toBe(true);
      expect(acl.others, table).toEqual(expectedOrderTableAclOthers(table));
    }
    // The goods_order_items UPDATE is granted by 0014 to app_api_runtime only, on state and updated_at only.
    for (const table of ORDER_0013_UNGRANTED_UPDATE_TABLES)
      for (const role of [...ALL_RUNTIME_ROLES, "public"])
        expect(
          (
            await admin.query("SELECT has_any_column_privilege($1, $2, 'UPDATE') AS allowed", [
              role,
              `app.${table}`,
            ])
          ).rows[0].allowed,
          `${role} UPDATE ${table}`,
        ).toBe(role === "app_api_runtime");
    // The three other tables the plan grants SELECT columns on had nothing before: no table-level privilege for anybody.
    for (const table of Object.keys(ORDER_API_SELECT_COLUMNS))
      for (const role of [...ALL_RUNTIME_ROLES, "public"])
        for (const privilege of TABLE_PRIVILEGES)
          expect(
            (
              await admin.query("SELECT has_table_privilege($1, $2, $3) AS allowed", [
                role,
                `app.${table}`,
                privilege,
              ])
            ).rows[0].allowed,
            `${role} ${privilege} ${table}`,
          ).toBe(false);
  });

  it("TC-SEC-DB-001-010 no other table, column or sequence ACL changed (before 0013 equals after), and the catalog after 0014 equals the 0010 required catalog exactly (0013 and 0014 hold no DDL)", async () => {
    expect(outsideBefore.length, "the snapshot is not vacuous").toBeGreaterThan(0);
    expect(outsideAfter).toEqual(outsideBefore);
    const catalog = (await admin.query(catalogQuery)).rows[0].catalog;
    const catalog0010 = JSON.parse(await readFile(CATALOG_0010, "utf8"));
    expect(catalogSatisfies(catalog, catalog0010, "exact")).toBe(true);
  });
});

// ---- TC-SEC-DB-001-011 --------------------------------------------------------------------------

type Q = (text: string, values?: unknown[]) => Promise<Record<string, unknown>[]>;

/** Runs `work` on an app_api_runtime connection inside a transaction that is always rolled back. */
async function inRuntimeTransaction<T>(work: (q: Q) => Promise<T>): Promise<T> {
  const client = await poolOf(API).connect();
  try {
    await client.query("BEGIN");
    try {
      return await work(async (text, values) => (await client.query(text, values)).rows);
    } finally {
      await client.query("ROLLBACK");
    }
  } finally {
    client.release();
  }
}

const refused = (pool: Pool, statement: string) =>
  expect(pool.query(statement), statement).rejects.toMatchObject({ code: "42501" });

describe("TC-SEC-DB-001-011 app_api_runtime can release an Order and read the owner columns, and nothing wider, over a real TLS connection (SEC-DB-001..003, DB-ORD-001)", () => {
  it("TC-SEC-DB-001-011 the granted UPDATE columns and FOR UPDATE / FOR NO KEY UPDATE work on orders, entry_sales_allocations and goods_sales_allocations, and a rollback leaves the rows as they were", async () => {
    await inRuntimeTransaction(async (q) => {
      const locked = [
        ["orders", ids.entryOrder],
        ["entry_sales_allocations", ids.entryAllocation],
        ["goods_sales_allocations", ids.goodsAllocation],
      ] as const;
      for (const [table, id] of locked) {
        for (const clause of ["FOR UPDATE", "FOR NO KEY UPDATE", "FOR SHARE", "FOR KEY SHARE"])
          expect(
            await q(`SELECT id FROM app.${table} WHERE id = $1 ${clause}`, [id]),
            `${table} ${clause}`,
          ).toHaveLength(1);
      }
      const [order] = await q(
        `UPDATE app.orders SET state = 'CANCELED', terminal_at = transaction_timestamp(), updated_at = transaction_timestamp()
          WHERE id = $1 RETURNING state, terminal_at = transaction_timestamp() AS terminal_now, confirmed_at`,
        [ids.entryOrder],
      );
      expect(order).toEqual({ state: "CANCELED", terminal_now: true, confirmed_at: null });
      const [entry] = await q(
        `UPDATE app.entry_sales_allocations SET state = 'RELEASED', released_at = transaction_timestamp()
          WHERE id = $1 RETURNING state, released_at = transaction_timestamp() AS released_now, committed_at`,
        [ids.entryAllocation],
      );
      expect(entry).toEqual({ state: "RELEASED", released_now: true, committed_at: null });
      const [goods] = await q(
        `UPDATE app.goods_sales_allocations SET state = 'RELEASED', released_at = transaction_timestamp()
          WHERE id = $1 RETURNING state, released_at = transaction_timestamp() AS released_now, committed_at`,
        [ids.goodsAllocation],
      );
      expect(goods).toEqual({ state: "RELEASED", released_now: true, committed_at: null });
    });
    const after = await admin.query(
      `SELECT (SELECT state FROM app.orders WHERE id = $1) AS order_state,
              (SELECT state FROM app.entry_sales_allocations WHERE id = $2) AS entry_state,
              (SELECT state FROM app.goods_sales_allocations WHERE id = $3) AS goods_state`,
      [ids.entryOrder, ids.entryAllocation, ids.goodsAllocation],
    );
    expect(after.rows[0]).toEqual({
      order_state: "AWAITING_PAYMENT",
      entry_state: "HELD",
      goods_state: "HELD",
    });
  });

  it("TC-SEC-DB-001-011 the granted SELECT columns of checkout_attempts, entry_tickets, payment_bindings and notification_requests read the seeded rows, selecting by the granted columns only", async () => {
    const pool = poolOf(API);
    expect(
      (
        await pool.query(
          "SELECT order_id, public_ref, attempt_no, creation_result FROM app.checkout_attempts WHERE order_id = $1",
          [ids.entryOrder],
        )
      ).rows[0],
    ).toMatchObject({ order_id: ids.entryOrder, attempt_no: 1, creation_result: "SUCCEEDED" });
    expect(
      (
        await pool.query(
          "SELECT public_ref, order_id, order_item_id, issuance_ordinal FROM app.entry_tickets WHERE order_item_id = $1",
          [ids.entryItem],
        )
      ).rows[0],
    ).toMatchObject({
      order_id: ids.entryOrder,
      order_item_id: ids.entryItem,
      issuance_ordinal: 1,
    });
    const [binding] = (
      await pool.query(
        "SELECT order_id, payment_completed_at, stripe_receipt_url FROM app.payment_bindings WHERE order_id = $1",
        [ids.entryOrder],
      )
    ).rows;
    expect(binding).toMatchObject({
      order_id: ids.entryOrder,
      stripe_receipt_url: "https://receipt.example.com/synthetic-2e0",
    });
    expect(binding.payment_completed_at).toEqual(new Date("2030-01-01T00:10:00Z"));
    expect(
      (
        await pool.query(
          "SELECT source_order_id, notification_type, state FROM app.notification_requests WHERE source_order_id = $1",
          [ids.entryOrder],
        )
      ).rows[0],
    ).toMatchObject({
      source_order_id: ids.entryOrder,
      notification_type: "ORDER_CONFIRMATION",
      state: "PENDING",
    });
  });

  it("TC-SEC-DB-001-011 every ungranted column is refused with 42501: UPDATE of every live column of the four updatable tables that 0013 and 0014 do not grant (catalog minus granted, identity columns via DEFAULT, non-empty per table), SELECT of every live column of the four tables that 0013 does not grant (catalog minus granted, non-empty per table), and SELECT * on the four tables", async () => {
    const pool = poolOf(API);
    // Every UPDATE column the plan does not grant, from the live catalog (id included: identity columns take DEFAULT).
    const ungrantedUpdate = await liveUngrantedUpdateColumns(admin);
    expect(Object.keys(ungrantedUpdate).sort()).toEqual(
      Object.keys(ORDER_API_UPDATE_COLUMNS).sort(),
    );
    for (const [table, columns] of Object.entries(ungrantedUpdate)) {
      expect(columns.length, `${table}: ungranted UPDATE columns`).toBeGreaterThan(0);
      for (const { column, assignment } of columns)
        await refused(pool, `UPDATE app.${table} SET "${column}" = ${assignment} WHERE false`);
    }
    // Every column the plan does not grant, taken from the live catalog (live columns minus the granted ones), not a sample.
    const ungrantedSelect = await liveUngrantedSelectColumns(admin);
    expect(Object.keys(ungrantedSelect).sort()).toEqual(
      Object.keys(ORDER_API_SELECT_COLUMNS).sort(),
    );
    for (const [table, columns] of Object.entries(ungrantedSelect)) {
      expect(columns.length, `${table}: ungranted columns`).toBeGreaterThan(0);
      for (const column of columns) await refused(pool, `SELECT "${column}" FROM app.${table}`);
      await refused(pool, `SELECT * FROM app.${table}`);
    }
    // The granted columns do not make a mixed statement pass: one ungranted column anywhere is 42501.
    await refused(
      pool,
      "UPDATE app.orders SET state = state, total_amount = total_amount WHERE false",
    );
    await refused(pool, "SELECT order_id, stripe_checkout_session_id FROM app.payment_bindings");
  });

  it("TC-SEC-DB-001-011 goods_order_items takes UPDATE of state and updated_at and FOR UPDATE / FOR NO KEY UPDATE (0014, UCR-030-003) and a rollback leaves the row; no UPDATE, INSERT, DELETE, TRUNCATE, FOR UPDATE or FOR NO KEY UPDATE exists on the four select-only tables", async () => {
    const pool = poolOf(API);
    await inRuntimeTransaction(async (q) => {
      for (const clause of ["FOR UPDATE", "FOR NO KEY UPDATE"])
        expect(
          await q(
            `SELECT order_item_id FROM app.goods_order_items WHERE order_item_id = $1 ${clause}`,
            [ids.goodsItem],
          ),
          clause,
        ).toHaveLength(1);
      const [item] = await q(
        `UPDATE app.goods_order_items SET state = 'CANCELED', updated_at = transaction_timestamp()
          WHERE order_item_id = $1 RETURNING state, updated_at = transaction_timestamp() AS updated_now`,
        [ids.goodsItem],
      );
      expect(item).toEqual({ state: "CANCELED", updated_now: true });
    });
    expect(
      (
        await admin.query("SELECT state FROM app.goods_order_items WHERE order_item_id = $1", [
          ids.goodsItem,
        ])
      ).rows[0].state,
    ).toBe("PENDING_PAYMENT");
    // One ungranted column anywhere in the statement is 42501 (the granted ones do not carry it).
    await refused(
      pool,
      "UPDATE app.goods_order_items SET state = state, goods_id = goods_id WHERE false",
    );
    await refused(
      pool,
      "UPDATE app.goods_order_items SET customer_profile_id = customer_profile_id WHERE false",
    );
    for (const [table, columns] of Object.entries(ORDER_API_SELECT_COLUMNS)) {
      const first = columns[0] as string;
      await refused(pool, `UPDATE app.${table} SET ${first} = ${first} WHERE false`);
      await refused(pool, `INSERT INTO app.${table} (${first}) VALUES (NULL)`);
      await refused(pool, `SELECT ${first} FROM app.${table} FOR UPDATE`);
      await refused(pool, `SELECT ${first} FROM app.${table} FOR NO KEY UPDATE`);
    }
  });

  it("TC-SEC-DB-001-011 DELETE and TRUNCATE are 42501 on all eight tables, and the rows survive", async () => {
    const pool = poolOf(API);
    const before = await admin.query(
      `SELECT (SELECT count(*) FROM app.orders) AS orders, (SELECT count(*) FROM app.payment_bindings) AS bindings,
              (SELECT count(*) FROM app.goods_order_items) AS goods_items`,
    );
    for (const table of ORDER_GRANT_TABLES) {
      await refused(pool, `DELETE FROM app.${table} WHERE false`);
      await refused(pool, `TRUNCATE app.${table}`);
    }
    const after = await admin.query(
      `SELECT (SELECT count(*) FROM app.orders) AS orders, (SELECT count(*) FROM app.payment_bindings) AS bindings,
              (SELECT count(*) FROM app.goods_order_items) AS goods_items`,
    );
    expect(after.rows[0]).toEqual(before.rows[0]);
  });

  it("TC-SEC-DB-001-011 app_email_runtime and app_reconciliation_runtime are refused every statement on the eight tables, including the columns granted to app_api_runtime", async () => {
    for (const role of ["app_email_runtime", "app_reconciliation_runtime"]) {
      const pool = poolOf(role);
      for (const table of ORDER_GRANT_TABLES) {
        const column = (ORDER_API_UPDATE_COLUMNS[table] ??
          ORDER_API_SELECT_COLUMNS[table] ?? ["order_id"])[0] as string;
        for (const statement of [
          `SELECT ${column} FROM app.${table}`,
          `SELECT * FROM app.${table}`,
          `UPDATE app.${table} SET ${column} = ${column} WHERE false`,
          `DELETE FROM app.${table} WHERE false`,
          `TRUNCATE app.${table}`,
        ])
          await expect(pool.query(statement), `${role}: ${statement}`).rejects.toMatchObject({
            code: "42501",
          });
      }
    }
  });
});
