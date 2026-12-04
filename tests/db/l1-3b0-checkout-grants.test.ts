import { copyFile, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, runMigrations } from "../../packages/db/src/index.ts";
import { catalogSatisfies } from "../../packages/db/src/readiness.ts";
import { catalogQuery } from "../../packages/db/src/schema-contract.ts";
import {
  CHECKOUT_API_INSERT_COLUMNS,
  CHECKOUT_API_SELECT_COLUMNS,
  CHECKOUT_API_UPDATE_COLUMNS,
  CHECKOUT_ATTEMPTS,
  CHECKOUT_TABLES,
  CHECKOUT_UNGRANTED_SELECT_SAMPLE,
  checkoutPrivilegeMismatches,
  expectCheckoutRuntimePoolBehavior,
  expectedCheckout0015AclAdditions,
  expectedCheckoutColumnAcl,
  liveColumns,
  PAYMENT_BINDINGS,
} from "../harness/db/checkout-runtime-grants.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { aclSnapshot } from "../harness/db/order-runtime-grants.ts";
import {
  columnAclEntries,
  RUNTIME_ROLE_SERVICES,
  tableAcl,
} from "../harness/db/purchase-runtime-grants.ts";

// PR-L1-3b-0 (TC-SEC-DB-001-013): migration 0015 gives app_api_runtime, and only it, the column privileges the Checkout
// Attempt repository needs on app.checkout_attempts and app.payment_bindings (plan 20261204-l1-3b, Q5 = A; SEC-DB-001..003,
// DB-PAY-001..004, SPEC-100 §21 / §53 / §57, SPEC-180 §22.2):
//   SELECT (id, stripe_idempotency_key, provider_request_started_at)        ON checkout_attempts
//   INSERT (order_id, attempt_no, stripe_idempotency_key, creation_result, provider_request_started_at) ON checkout_attempts
//   UPDATE (creation_result, provider_request_started_at, provider_response_at, last_error_code, updated_at) ON checkout_attempts
//   SELECT (checkout_attempt_id, stripe_checkout_session_id, payment_deadline_at, is_active)  ON payment_bindings
//   INSERT (order_id, checkout_attempt_id, stripe_checkout_session_id, checkout_session_created_at, amount_total, currency)
//                                                                           ON payment_bindings
// Real PostgreSQL 17 (TST-GEN-004, TST-DB-001, DEV-TST-003). The expected sets are the hand-written constants of
// tests/harness/db/checkout-runtime-grants.ts, never read from the live database or from the migration file. All data is
// synthetic. A role guards which columns may be written, not their values: the CHECKs and the repository decide the
// values, so no case claims that the role protects a state.
//
// The database is first built from a temporary copy of the migrations up to 0014 (the ACLs are snapshotted), then the
// 0015 file is applied from a second temporary copy with the production runner. Later migrations are ignored, so a
// migration that grants more later does not change what this file checks. The catalog after 0015 is compared with the
// 0010 fixture (fixtures/db/required-catalog-0010.json): 0011-0015 are GRANT-only and schema-contract.json records no ACL.

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

const REPO_MIGRATIONS = resolve(process.cwd(), "../packages/db/migrations");
const PREVIOUS_VERSION = "0014_order_release_case_grants";
const CATALOG_0010 = resolve(process.cwd(), "fixtures/db/required-catalog-0010.json");
const API = "app_api_runtime";
const SALES = {
  currency: "JPY",
  sales_starts_at: "2030-01-01T00:00:00Z",
  sales_ends_at: "2030-01-02T00:00:00Z",
};
const subject = (n: number) =>
  `00000000-0000-4000-8000-${(0x3b0000 + n).toString(16).padStart(12, "0")}`;
const sorted = (values: readonly string[]) => [...values].sort();

let admin: Client;
const runtimes = new Map<string, ReturnType<typeof createDatabase>>();
const poolOf = (role: string): Pool => {
  const runtime = runtimes.get(role);
  if (!runtime) throw new Error(`runtime pool ${role} is not open`);
  return runtime.pool;
};
const roots: string[] = [];
let grantFile: string | undefined;
let journal: string[] = [];
let outsideBefore: string[] = [];
let outsideAfter: string[] = [];
let aclBefore: string[] = [];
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
  const root = await mkdtemp(join(tmpdir(), "r39x-l13b0-grants-"));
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

/** A synthetic PREPARED Entry Order with its line and HELD Allocation, and one Attempt the runtime can update. */
async function seed(): Promise<Record<string, string>> {
  const profile = await insertAdmin("business_profiles", { auth_subject: subject(1) });
  const event = await insertAdmin("events", { name: "合成イベント" });
  const offering = await insertAdmin("entry_ticket_offerings", {
    ...SALES,
    event_id: event,
    name: "合成入場券",
    unit_amount: 1000,
    sale_control_state: "ENABLED",
    sales_capacity: 100,
    purchase_limit: 4,
  });
  const order = await insertAdmin("orders", {
    purchase_cause_key: subject(11),
    customer_profile_id: profile,
    purpose: "ENTRY_TICKET_PURCHASE",
    state: "PREPARED",
    currency: "JPY",
    total_amount: 1000,
  });
  const item = await insertAdmin("order_items", {
    order_id: order,
    purpose: "ENTRY_TICKET_PURCHASE",
    line_no: 1,
    quantity: 1,
    unit_amount: 1000,
    currency: "JPY",
    item_name_snapshot: "合成明細",
    entry_offering_id: offering,
  });
  await insertAdmin("entry_sales_allocations", {
    order_item_id: item,
    order_id: order,
    purpose: "ENTRY_TICKET_PURCHASE",
    offering_id: offering,
    quantity: 1,
    state: "HELD",
  });
  const attempt = await insertAdmin(CHECKOUT_ATTEMPTS, {
    order_id: order,
    attempt_no: 1,
    stripe_idempotency_key: "synthetic-idempotency-l3b0-1",
    creation_result: "PENDING",
  });
  return { profile, order, attempt };
}

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  expect((await admin.query("SHOW TimeZone")).rows[0].TimeZone).toBe("UTC");
  expect((await admin.query("SHOW transaction_isolation")).rows[0].transaction_isolation).toBe(
    "read committed",
  );
  // The database as the build before 0015 leaves it (migrations up to 0014), then 0015 with the production runner.
  const previousRoot = await migrationsThrough("0014_");
  await inCwd(previousRoot, () => prepareFoundationDatabase(admin));
  await installSyntheticDirectory(admin);
  outsideBefore = await aclSnapshot(admin, CHECKOUT_TABLES);
  aclBefore = await columnAclEntries(admin, CHECKOUT_TABLES);
  // 0015 is applied when it exists; until then the cases below fail on the missing privileges.
  const hasGrant = (await readdir(REPO_MIGRATIONS)).some((file) => file.startsWith("0015_"));
  if (hasGrant) {
    const nextRoot = await migrationsThrough("0015_");
    grantFile = (await readdir(join(nextRoot, "packages/db/migrations"))).sort().at(-1);
    const migrator = new Client({ connectionString: url });
    await migrator.connect();
    try {
      await migrator.query("SET ROLE app_migrator");
      await inCwd(nextRoot, () => runMigrations(migrator));
    } finally {
      await migrator.end();
    }
  }
  outsideAfter = await aclSnapshot(admin, CHECKOUT_TABLES);
  journal = (
    await admin.query('SELECT version FROM app.schema_migrations ORDER BY version COLLATE "C"')
  ).rows.map((row) => row.version as string);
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

const expectGrantFile = () =>
  expect(grantFile?.startsWith("0015_"), "migration 0015_*.sql exists (PR-L1-3b-0)").toBe(true);

const refused = (pool: Pool, statement: string) =>
  expect(pool.query(statement), statement).rejects.toMatchObject({ code: "42501" });

const countRows = async (table: string): Promise<number> =>
  Number((await admin.query(`SELECT count(*) AS n FROM app.${table}`)).rows[0].n);

// ---- TC-SEC-DB-001-013 --------------------------------------------------------------------------

describe("TC-SEC-DB-001-013 migration 0015 grants app_api_runtime exactly the Checkout Attempt and payment binding column privileges (SEC-DB-001..003, DB-PAY-001, DB-PAY-003, SPEC-100 §21 / §53 / §57, SPEC-180 §22.2, real PostgreSQL 17)", () => {
  it("TC-SEC-DB-001-013 the 0015 file is five column-level GRANT statements to app_api_runtime only (the Attempt's SELECT, INSERT and UPDATE and the binding's SELECT and INSERT) and follows 0014 in the journal", async () => {
    expectGrantFile();
    const files = (await readdir(REPO_MIGRATIONS)).filter((file) => file.endsWith(".sql")).sort();
    const grant = files.findIndex((name) => name.startsWith("0015_"));
    expect(files[grant - 1]).toBe(`${PREVIOUS_VERSION}.sql`);
    const version = (grantFile as string).slice(0, -4);
    expect(journal.at(-2)).toBe(PREVIOUS_VERSION);
    expect(journal.at(-1)).toBe(version);

    const source = await readFile(resolve(REPO_MIGRATIONS, grantFile as string), "utf8");
    const body = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/--[^\n]*/g, "");
    const statements = body
      .split(";")
      .map((part) => part.replace(/\s+/g, " ").trim())
      .filter(Boolean);
    expect(statements).toHaveLength(5);
    for (const statement of statements) {
      expect(statement, statement).toMatch(/^GRANT (SELECT|INSERT|UPDATE) \(/);
      expect(statement, statement).toMatch(/ TO app_api_runtime$/);
    }
    for (const forbidden of [
      /\bPUBLIC\b/i,
      /app_email_runtime|app_reconciliation_runtime|app_runtime\b|app_migrator/,
      /\bSEQUENCE\b/i,
      /\bALL\b/i,
      /WITH GRANT OPTION/i,
      /\bDELETE\b/i,
      /\bTRUNCATE\b/i,
      /\bCREATE\b/i,
      /\bALTER\b/i,
      /\bDROP\b/i,
      /\bREVOKE\b/i,
      /consistency_review_cases|notification_requests|webhook_receipts|refund_records/,
    ])
      expect(body, String(forbidden)).not.toMatch(forbidden);

    const parsed: Record<string, string[]> = {};
    for (const statement of statements) {
      const match =
        /^GRANT (SELECT|INSERT|UPDATE) \(([^)]*)\) ON app\.([a-z_]+) TO app_api_runtime$/.exec(
          statement,
        );
      if (!match) throw new Error(`unexpected grant: ${statement}`);
      parsed[`${match[1]} ${match[3]}`] = (match[2] as string)
        .split(",")
        .map((column) => column.trim())
        .sort();
    }
    expect(parsed).toEqual({
      [`SELECT ${CHECKOUT_ATTEMPTS}`]: sorted([
        "id",
        "stripe_idempotency_key",
        "provider_request_started_at",
      ]),
      [`INSERT ${CHECKOUT_ATTEMPTS}`]: sorted([
        "order_id",
        "attempt_no",
        "stripe_idempotency_key",
        "creation_result",
        "provider_request_started_at",
      ]),
      [`UPDATE ${CHECKOUT_ATTEMPTS}`]: sorted([
        "creation_result",
        "provider_request_started_at",
        "provider_response_at",
        "last_error_code",
        "updated_at",
      ]),
      [`SELECT ${PAYMENT_BINDINGS}`]: sorted([
        "checkout_attempt_id",
        "stripe_checkout_session_id",
        "payment_deadline_at",
        "is_active",
      ]),
      [`INSERT ${PAYMENT_BINDINGS}`]: sorted([
        "order_id",
        "checkout_attempt_id",
        "stripe_checkout_session_id",
        "checkout_session_created_at",
        "amount_total",
        "currency",
      ]),
    });
  });

  it("TC-SEC-DB-001-013 the live privileges equal the plan on checkout_attempts and payment_bindings (no difference): column-level SELECT 0013 + 0015, INSERT and UPDATE on the Attempt, INSERT on the binding and no binding UPDATE; the other three roles and PUBLIC hold nothing, no table-level privilege, no grant option, no DELETE or TRUNCATE for anybody", async () => {
    expectGrantFile();
    for (const table of CHECKOUT_TABLES) {
      const live = (await liveColumns(admin, table)).map((row) => row.column);
      // Every column the plan names exists (a typo cannot make the comparison vacuous).
      for (const column of [
        ...(CHECKOUT_API_SELECT_COLUMNS[table] ?? []),
        ...(CHECKOUT_API_INSERT_COLUMNS[table] ?? []),
        ...(CHECKOUT_API_UPDATE_COLUMNS[table] ?? []),
        ...(CHECKOUT_UNGRANTED_SELECT_SAMPLE[table] ?? []),
      ])
        expect(live, `${table}.${column}`).toContain(column);
    }
    expect(CHECKOUT_API_SELECT_COLUMNS[CHECKOUT_ATTEMPTS]).toHaveLength(7);
    expect(CHECKOUT_API_SELECT_COLUMNS[PAYMENT_BINDINGS]).toHaveLength(7);
    expect(await checkoutPrivilegeMismatches(admin)).toEqual([]);
    // The column ACL of the two tables is exactly the plan's entries, none grantable.
    expect(await columnAclEntries(admin, CHECKOUT_TABLES)).toEqual(expectedCheckoutColumnAcl());
    expect(expectedCheckoutColumnAcl()).toHaveLength(7 + 5 + 5 + 7 + 6);
    for (const table of CHECKOUT_TABLES) {
      const acl = await tableAcl(admin, table);
      expect(acl.ownerPresent, `${table}: owner`).toBe(true);
      expect(acl.others, table).toEqual([]);
    }
  });

  it("TC-SEC-DB-001-013 0015 adds exactly the 23 column ACL entries of the plan (before 0015 vs after), no other table, column or sequence ACL changed, and the catalog after 0015 equals the 0010 required catalog exactly (0015 holds no DDL)", async () => {
    expectGrantFile();
    expect(outsideBefore.length, "the snapshot is not vacuous").toBeGreaterThan(0);
    expect(outsideAfter).toEqual(outsideBefore);
    const aclAfter = await columnAclEntries(admin, CHECKOUT_TABLES);
    expect(aclBefore.length, "the column ACL snapshot is not vacuous").toBeGreaterThan(0);
    expect(aclBefore.filter((entry) => !aclAfter.includes(entry))).toEqual([]);
    const added = aclAfter.filter((entry) => !aclBefore.includes(entry));
    expect(added).toEqual(expectedCheckout0015AclAdditions());
    expect(added).toHaveLength(23);
    const catalog = (await admin.query(catalogQuery)).rows[0].catalog;
    const catalog0010 = JSON.parse(await readFile(CATALOG_0010, "utf8"));
    expect(catalogSatisfies(catalog, catalog0010, "exact")).toBe(true);
  });

  it("TC-SEC-DB-001-013 over the runtime TLS pool the statements of the Checkout repository pass: the Order and the Attempt take FOR UPDATE, the other statements of prepare and bind (owner-joined Order lock, line, Allocation, Goods Order Item and sales-window reads, the PREPARED to AWAITING_PAYMENT UPDATE, the binding-Attempt join) are not 42501, an Attempt is inserted and read back by its granted columns, updated (PENDING -> UNKNOWN with last_error_code and updated_at), a binding is inserted and read by its granted columns (payment_deadline_at generated, is_active default), and a rollback leaves nothing", async () => {
    expectGrantFile();
    const pool = poolOf(API);
    const attempts = await countRows(CHECKOUT_ATTEMPTS);
    const bindings = await countRows(PAYMENT_BINDINGS);
    const audits = await countRows("audit_events");
    const orderRow = async () =>
      (
        await admin.query(
          `SELECT o.state, o.updated_at, o.total_amount::text, (SELECT count(*) FROM app.order_items WHERE order_id = o.id)::int AS items,
                  (SELECT count(*) FROM app.entry_sales_allocations WHERE order_id = o.id)::int AS allocations
             FROM app.orders o WHERE o.id = $1`,
          [ids.order],
        )
      ).rows;
    const orderBefore = await orderRow();
    expect(orderBefore).toHaveLength(1);
    const refs = (
      await admin.query(
        `SELECT o.public_ref::text AS "orderRef", p.public_ref::text AS "profileRef"
           FROM app.orders o JOIN app.business_profiles p ON p.id = o.customer_profile_id WHERE o.id = $1`,
        [ids.order],
      )
    ).rows[0] as { orderRef: string; profileRef: string };
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      try {
        // The Order is locked first (it is read by granted columns of 0011 and locked by the 0013 UPDATE privilege).
        const order = await client.query(
          "SELECT id, state, currency, total_amount FROM app.orders WHERE id = $1 FOR UPDATE",
          [ids.order],
        );
        expect(order.rows).toHaveLength(1);
        // The existing Attempt: read by id, key and the request start, then locked.
        const existing = await client.query(
          `SELECT id, stripe_idempotency_key, provider_request_started_at
             FROM app.${CHECKOUT_ATTEMPTS} WHERE order_id = $1 AND attempt_no = 1 FOR UPDATE`,
          [ids.order],
        );
        expect(existing.rows).toHaveLength(1);
        expect(String(existing.rows[0].id)).toBe(ids.attempt);
        expect(existing.rows[0].stripe_idempotency_key).toBe("synthetic-idempotency-l3b0-1");
        expect(existing.rows[0].provider_request_started_at).toBeNull();
        // A second Attempt with the five granted INSERT columns; RETURNING reads only granted columns.
        const inserted = await client.query(
          `INSERT INTO app.${CHECKOUT_ATTEMPTS}
             (order_id, attempt_no, stripe_idempotency_key, creation_result, provider_request_started_at)
           VALUES ($1, 2, 'synthetic-idempotency-l3b0-2', 'PENDING', transaction_timestamp())
           RETURNING id, stripe_idempotency_key, provider_request_started_at = transaction_timestamp() AS started_now`,
          [ids.order],
        );
        expect(inserted.rows).toHaveLength(1);
        expect(inserted.rows[0]).toMatchObject({
          stripe_idempotency_key: "synthetic-idempotency-l3b0-2",
          started_now: true,
        });
        const secondId = String(inserted.rows[0].id);
        // The transition of the plan (Q2): the stale PENDING becomes UNKNOWN with the writable columns only.
        const updated = await client.query(
          `UPDATE app.${CHECKOUT_ATTEMPTS}
              SET creation_result = 'UNKNOWN', provider_response_at = NULL,
                  last_error_code = 'SYNTHETIC_UNKNOWN', updated_at = transaction_timestamp()
            WHERE id = $1 RETURNING id, creation_result`,
          [ids.attempt],
        );
        expect(updated.rows).toEqual([{ id: ids.attempt, creation_result: "UNKNOWN" }]);
        const started = await client.query(
          `UPDATE app.${CHECKOUT_ATTEMPTS}
              SET provider_request_started_at = transaction_timestamp(), updated_at = transaction_timestamp()
            WHERE id = $1 RETURNING id`,
          [secondId],
        );
        expect(started.rows).toHaveLength(1);
        // The binding of the bound Attempt: the six granted INSERT columns; RETURNING reads granted SELECT columns.
        const bound = await client.query(
          `INSERT INTO app.${PAYMENT_BINDINGS}
             (order_id, checkout_attempt_id, stripe_checkout_session_id, checkout_session_created_at, amount_total, currency)
           VALUES ($1, $2, 'cs_test_synthetic3b0001', transaction_timestamp(), 1000, 'JPY')
           RETURNING checkout_attempt_id, stripe_checkout_session_id, is_active,
                     payment_deadline_at IS NOT NULL AS has_deadline`,
          [ids.order, secondId],
        );
        expect(bound.rows).toEqual([
          {
            checkout_attempt_id: secondId,
            stripe_checkout_session_id: "cs_test_synthetic3b0001",
            is_active: true,
            has_deadline: true,
          },
        ]);
        const read = await client.query(
          `SELECT checkout_attempt_id, stripe_checkout_session_id, payment_deadline_at, is_active
             FROM app.${PAYMENT_BINDINGS} WHERE order_id = $1`,
          [ids.order],
        );
        expect(read.rows).toHaveLength(1);
        // The other statements of prepare and bind (plan PR-L1-3b (1) and (3)) pass under the existing grants: none is
        // 42501. The Goods rows do not exist in this Entry Order, so those reads return no row (the privilege is the point).
        const owned = await client.query(
          `SELECT o.id::text, o.public_ref::text, o.state, o.purpose, o.currency, o.total_amount::text, o.purchase_cause_key::text
             FROM app.orders o JOIN app.business_profiles p ON p.id = o.customer_profile_id
            WHERE o.public_ref = $1::uuid AND p.public_ref = $2::uuid FOR UPDATE OF o`,
          [refs.orderRef, refs.profileRef],
        );
        expect(owned.rows).toHaveLength(1);
        expect(owned.rows[0]).toMatchObject({ state: "PREPARED", total_amount: "1000" });
        const lines = await client.query(
          `SELECT line_no, item_name_snapshot, unit_amount::text, quantity, line_total_amount::text
             FROM app.order_items WHERE order_id = $1 ORDER BY line_no`,
          [ids.order],
        );
        expect(lines.rows).toHaveLength(1);
        expect(lines.rows[0]).toMatchObject({ line_no: 1, quantity: 1, line_total_amount: "1000" });
        const entryAllocations = await client.query(
          "SELECT state FROM app.entry_sales_allocations WHERE order_id = $1",
          [ids.order],
        );
        expect(entryAllocations.rows).toEqual([{ state: "HELD" }]);
        const goodsAllocations = await client.query(
          `SELECT a.state FROM app.goods_sales_allocations a
             JOIN app.goods_order_items g ON g.order_item_id = a.goods_order_item_id WHERE g.order_id = $1`,
          [ids.order],
        );
        expect(goodsAllocations.rows).toEqual([]);
        const goodsItems = await client.query(
          "SELECT state FROM app.goods_order_items WHERE order_id = $1",
          [ids.order],
        );
        expect(goodsItems.rows).toEqual([]);
        const entrySales = await client.query(
          `SELECT e.sales_starts_at, e.sales_ends_at, e.sale_control_state
             FROM app.order_items i JOIN app.entry_ticket_offerings e ON e.id = i.entry_offering_id
            WHERE i.order_id = $1`,
          [ids.order],
        );
        expect(entrySales.rows).toHaveLength(1);
        expect(entrySales.rows[0]).toMatchObject({ sale_control_state: "ENABLED" });
        const goodsSales = await client.query(
          `SELECT g.sales_starts_at, g.sales_ends_at, g.sale_control_state
             FROM app.order_items i JOIN app.goods g ON g.id = i.goods_id WHERE i.order_id = $1`,
          [ids.order],
        );
        expect(goodsSales.rows).toEqual([]);
        const joined = await client.query(
          `SELECT b.is_active, b.payment_deadline_at, a.public_ref::text
             FROM app.payment_bindings b JOIN app.checkout_attempts a ON a.id = b.checkout_attempt_id
            WHERE b.order_id = $1 AND b.is_active`,
          [ids.order],
        );
        expect(joined.rows).toHaveLength(1);
        const awaiting = await client.query(
          `UPDATE app.orders SET state = 'AWAITING_PAYMENT', updated_at = transaction_timestamp()
            WHERE id = $1 AND state = 'PREPARED' RETURNING state`,
          [ids.order],
        );
        expect(awaiting.rows).toEqual([{ state: "AWAITING_PAYMENT" }]);
      } finally {
        await client.query("ROLLBACK");
      }
    } finally {
      client.release();
    }
    // The rollback left nothing, and the Attempt is as the administrator seeded it. No Audit Event is written here.
    expect(await countRows(CHECKOUT_ATTEMPTS)).toBe(attempts);
    expect(await countRows(PAYMENT_BINDINGS)).toBe(bindings);
    expect(await countRows("audit_events")).toBe(audits);
    // The Order is as seeded: still PREPARED, same updated_at, same lines and Allocations.
    expect(await orderRow()).toEqual(orderBefore);
    expect(orderBefore[0]).toMatchObject({ state: "PREPARED", items: 1, allocations: 1 });
    expect(
      (
        await admin.query(
          `SELECT creation_result, last_error_code, provider_request_started_at FROM app.${CHECKOUT_ATTEMPTS} WHERE id = $1`,
          [ids.attempt],
        )
      ).rows,
    ).toEqual([
      { creation_result: "PENDING", last_error_code: null, provider_request_started_at: null },
    ]);
  });

  it("TC-SEC-DB-001-013 every other column, the binding's UPDATE, DELETE, TRUNCATE and the binding's row locks are refused to app_api_runtime with 42501: SELECT of every live column but the granted ones (last_error_code, provider_response_at, stripe_payment_intent_id, stripe_charge_id, amount_total and the rest) and SELECT *, INSERT naming any other column, UPDATE of every live column that is not granted", async () => {
    expectGrantFile();
    const pool = poolOf(API);
    const attempts = await countRows(CHECKOUT_ATTEMPTS);
    const bindings = await countRows(PAYMENT_BINDINGS);
    await expectCheckoutRuntimePoolBehavior((role) => poolOf(role), admin);
    // The named samples are refused too (the catalog-driven loop above covers every ungranted column).
    for (const table of CHECKOUT_TABLES)
      for (const column of CHECKOUT_UNGRANTED_SELECT_SAMPLE[table] ?? [])
        await refused(pool, `SELECT ${column} FROM app.${table}`);
    // One ungranted column anywhere in the statement is 42501 (the granted ones do not carry it).
    await refused(pool, `SELECT id, last_error_code FROM app.${CHECKOUT_ATTEMPTS}`);
    await refused(
      pool,
      `SELECT checkout_attempt_id, stripe_payment_intent_id FROM app.${PAYMENT_BINDINGS}`,
    );
    // The binding has no UPDATE of any column (deactivation, payment completion and the receipt wait for L1-4).
    for (const { column, assignment } of await liveColumns(admin, PAYMENT_BINDINGS))
      await refused(
        pool,
        `UPDATE app.${PAYMENT_BINDINGS} SET "${column}" = ${assignment} WHERE false`,
      );
    await refused(
      pool,
      `UPDATE app.${PAYMENT_BINDINGS} SET is_active = false, deactivated_at = now() WHERE false`,
    );
    // Row locks follow the UPDATE privilege: the Attempt can be locked, the binding cannot.
    for (const clause of ["FOR UPDATE", "FOR NO KEY UPDATE", "FOR SHARE", "FOR KEY SHARE"]) {
      await refused(pool, `SELECT checkout_attempt_id FROM app.${PAYMENT_BINDINGS} ${clause}`);
      await expect(
        pool.query(`SELECT id FROM app.${CHECKOUT_ATTEMPTS} ${clause}`),
        clause,
      ).resolves.toBeDefined();
    }
    // The Attempt's identity and Order link stay fixed after the INSERT.
    for (const column of [
      "id",
      "public_ref",
      "order_id",
      "attempt_no",
      "stripe_idempotency_key",
      "created_at",
    ]) {
      const assignment = column === "id" ? "DEFAULT" : `"${column}"`;
      await refused(
        pool,
        `UPDATE app.${CHECKOUT_ATTEMPTS} SET "${column}" = ${assignment} WHERE false`,
      );
    }
    // The refusals changed nothing.
    expect(await countRows(CHECKOUT_ATTEMPTS)).toBe(attempts);
    expect(await countRows(PAYMENT_BINDINGS)).toBe(bindings);
  });

  it("TC-SEC-DB-001-013 app_email_runtime and app_reconciliation_runtime are refused every statement on checkout_attempts and payment_bindings, including the columns granted to app_api_runtime", async () => {
    expectGrantFile();
    for (const role of ["app_email_runtime", "app_reconciliation_runtime"]) {
      const pool = poolOf(role);
      for (const [table, column] of [
        [CHECKOUT_ATTEMPTS, "creation_result"],
        [PAYMENT_BINDINGS, "stripe_checkout_session_id"],
        [PAYMENT_BINDINGS, "is_active"],
      ] as const)
        for (const statement of [
          `SELECT ${column} FROM app.${table}`,
          `SELECT * FROM app.${table}`,
          `INSERT INTO app.${table} (${column}) VALUES (NULL)`,
          `UPDATE app.${table} SET ${column} = ${column} WHERE false`,
          `DELETE FROM app.${table} WHERE false`,
          `TRUNCATE app.${table}`,
          `SELECT ${column} FROM app.${table} FOR UPDATE`,
        ])
          await expect(pool.query(statement), `${role}: ${statement}`).rejects.toMatchObject({
            code: "42501",
          });
    }
  });
});
