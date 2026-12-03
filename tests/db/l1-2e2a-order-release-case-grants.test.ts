import { copyFile, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, runMigrations } from "../../packages/db/src/index.ts";
import { catalogSatisfies } from "../../packages/db/src/readiness.ts";
import { catalogQuery } from "../../packages/db/src/schema-contract.ts";
import { REVIEW_TARGETS } from "../harness/db/cross-functional-golden.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import {
  aclSnapshot,
  CASE_API_INSERT_COLUMNS,
  CASE_API_SELECT_COLUMNS,
  CASE_TABLE,
  expectedOrderColumnAcl,
  expectedOrderTableAclOthers,
  liveUngrantedUpdateColumns,
  ORDER_API_UNGRANTED_UPDATE_COLUMNS,
  ORDER_API_UPDATE_COLUMNS,
  orderPrivilegeMismatches,
} from "../harness/db/order-runtime-grants.ts";
import {
  ALL_RUNTIME_ROLES,
  COLUMN_PRIVILEGES,
  columnAclEntries,
  RUNTIME_ROLE_SERVICES,
  TABLE_PRIVILEGES,
  tableAcl,
} from "../harness/db/purchase-runtime-grants.ts";

// PR-L1-2e-2a (TC-SEC-DB-001-012): migration 0014 gives app_api_runtime, and only it, the three column privileges the
// release of an Order with a counter shortage and the cancel of a Goods Order Item need (UCR-150-006, UCR-030-003,
// plan B-6; SEC-DB-001..003, DB-FK-004, SPEC-100 §39 / §43 / §53, SPEC-140 §38-§39, SPEC-180 §22.2):
//   SELECT (order_id)           ON consistency_review_cases  the epoch count of resolved Cases of an Order (REL-REC-019)
//   INSERT (order_id, details)  ON consistency_review_cases  the Case names the Order and holds {"target_refs": [...]}
//   UPDATE (state, updated_at)  ON goods_order_items         PENDING_PAYMENT -> CANCELED with the release (and FOR UPDATE)
// Real PostgreSQL 17 (TST-GEN-004, TST-DB-001, DEV-TST-003). The expected sets are the hand-written constants of
// tests/harness/db/order-runtime-grants.ts, never read from the live database or from the migration file. All data is
// synthetic. A role guards which columns may be written, not their values: the CHECKs and the repository decide the
// values, so no case claims that the role protects a state.
//
// The database is first built from a temporary copy of the migrations up to 0013 (the ACLs are snapshotted), then the
// 0014 file is applied from a second temporary copy with the production runner. Later migrations are ignored, so a
// migration that grants more later does not change what this file checks. The catalog after 0014 is compared with the
// 0010 fixture (fixtures/db/required-catalog-0010.json): 0011-0014 are GRANT-only and schema-contract.json records no ACL.

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

const REPO_MIGRATIONS = resolve(process.cwd(), "../packages/db/migrations");
const PREVIOUS_VERSION = "0013_order_release_read_grants";
const CATALOG_0010 = resolve(process.cwd(), "fixtures/db/required-catalog-0010.json");
const API = "app_api_runtime";
const GOODS_ITEMS = "goods_order_items";
const CASE_TABLES = [CASE_TABLE, GOODS_ITEMS] as const;
const SALES = {
  currency: "JPY",
  sales_starts_at: "2030-01-01T00:00:00Z",
  sales_ends_at: "2030-01-02T00:00:00Z",
};
const REASON = "SYNTHETIC_COUNTER_SHORTAGE";
const TARGET_REF = "00000000-0000-4000-8000-0000002e2a01";
const subject = (n: number) =>
  `00000000-0000-4000-8000-${(0xe2a000 + n).toString(16).padStart(12, "0")}`;
const sorted = (values: readonly string[]) => [...values].sort();

let admin: Client;
const runtimes = new Map<string, ReturnType<typeof createDatabase>>();
const poolOf = (role: string): Pool => {
  const runtime = runtimes.get(role);
  if (!runtime) throw new Error(`runtime pool ${role} is not open`);
  return runtime.pool;
};
const roots: string[] = [];
let releaseFile: string | undefined;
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
  const root = await mkdtemp(join(tmpdir(), "r39x-l12e2a-grants-"));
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

/** A synthetic Goods Order awaiting payment with its Goods Order Item (PENDING_PAYMENT) and a resolved Case of an Order. */
async function seed(): Promise<Record<string, string>> {
  const profile = await insertAdmin("business_profiles", { auth_subject: subject(1) });
  const event = await insertAdmin("events", { name: "合成イベント" });
  const goods = await insertAdmin("goods", {
    ...SALES,
    event_id: event,
    name: "合成グッズ",
    unit_amount: 750,
    sale_control_state: "ENABLED",
    purchase_limit: 3,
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
    GOODS_ITEMS,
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
  await insertAdmin(CASE_TABLE, {
    dedupe_key: "synthetic-2e2a-resolved-1",
    reason_code: REASON,
    order_id: goodsOrder,
    resolved_at: "2030-01-01T03:00:00Z",
    resolution_note: "synthetic",
  });
  return { profile, goodsOrder, goodsItem };
}

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  expect((await admin.query("SHOW TimeZone")).rows[0].TimeZone).toBe("UTC");
  expect((await admin.query("SHOW transaction_isolation")).rows[0].transaction_isolation).toBe(
    "read committed",
  );
  // The database as the build before 0014 leaves it (migrations up to 0013), then 0014 with the production runner.
  const previousRoot = await migrationsThrough("0013_");
  await inCwd(previousRoot, () => prepareFoundationDatabase(admin));
  await installSyntheticDirectory(admin);
  outsideBefore = await aclSnapshot(admin, CASE_TABLES);
  aclBefore = await columnAclEntries(admin, CASE_TABLES);
  // 0014 is applied when it exists; until then the cases below fail on the missing privileges.
  const hasRelease = (await readdir(REPO_MIGRATIONS)).some((file) => file.startsWith("0014_"));
  if (hasRelease) {
    const nextRoot = await migrationsThrough("0014_");
    releaseFile = (await readdir(join(nextRoot, "packages/db/migrations"))).sort().at(-1);
    const migrator = new Client({ connectionString: url });
    await migrator.connect();
    try {
      await migrator.query("SET ROLE app_migrator");
      await inCwd(nextRoot, () => runMigrations(migrator));
    } finally {
      await migrator.end();
    }
  }
  outsideAfter = await aclSnapshot(admin, CASE_TABLES);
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

async function liveColumns(
  table: string,
): Promise<{ column: string; assignment: string; useDefault: boolean }[]> {
  const rows = (
    await admin.query(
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

const expectedCaseColumn = (role: string, column: string, privilege: string): boolean =>
  role === API &&
  ((privilege === "SELECT" && CASE_API_SELECT_COLUMNS.includes(column)) ||
    (privilege === "INSERT" && CASE_API_INSERT_COLUMNS.includes(column)));

const refused = (pool: Pool, statement: string) =>
  expect(pool.query(statement), statement).rejects.toMatchObject({ code: "42501" });

const countRows = async (table: string): Promise<number> =>
  Number((await admin.query(`SELECT count(*) AS n FROM app.${table}`)).rows[0].n);

// ---- TC-SEC-DB-001-012 --------------------------------------------------------------------------

describe("TC-SEC-DB-001-012 migration 0014 grants app_api_runtime exactly the release Case and Goods Order Item cancel privileges (SEC-DB-001..003, DB-FK-004, SPEC-100 §39 / §43 / §53, SPEC-180 §22.2, real PostgreSQL 17)", () => {
  it("TC-SEC-DB-001-012 the 0014 file is three column-level GRANT statements to app_api_runtime only (SELECT order_id and INSERT order_id, details on the Case table, UPDATE state, updated_at on goods_order_items) and follows 0013 in the journal", async () => {
    expect(releaseFile?.startsWith("0014_"), "migration 0014_*.sql exists (PR-L1-2e-2a)").toBe(
      true,
    );
    const files = (await readdir(REPO_MIGRATIONS)).filter((file) => file.endsWith(".sql")).sort();
    const release = files.findIndex((name) => name.startsWith("0014_"));
    expect(files[release - 1]).toBe(`${PREVIOUS_VERSION}.sql`);
    const version = (releaseFile as string).slice(0, -4);
    expect(journal.at(-2)).toBe(PREVIOUS_VERSION);
    expect(journal.at(-1)).toBe(version);

    const source = await readFile(resolve(REPO_MIGRATIONS, releaseFile as string), "utf8");
    const body = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/--[^\n]*/g, "");
    const statements = body
      .split(";")
      .map((part) => part.replace(/\s+/g, " ").trim())
      .filter(Boolean);
    expect(statements).toHaveLength(3);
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
      /notification_requests/,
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
      [`SELECT ${CASE_TABLE}`]: ["order_id"],
      [`INSERT ${CASE_TABLE}`]: ["details", "order_id"],
      [`UPDATE ${GOODS_ITEMS}`]: ["state", "updated_at"],
    });
  });

  it("TC-SEC-DB-001-012 the live privileges equal the plan on the Case table and goods_order_items (no difference): SELECT 0012 + order_id and INSERT 0012 + order_id, details on the Case table, 0011 SELECT / INSERT + UPDATE (state, updated_at) on goods_order_items; the other three roles and PUBLIC hold nothing, no grant option, no DELETE, TRUNCATE or Case UPDATE for anybody", async () => {
    expect(releaseFile?.startsWith("0014_"), "migration 0014_*.sql exists (PR-L1-2e-2a)").toBe(
      true,
    );
    const caseColumns = (await liveColumns(CASE_TABLE)).map((row) => row.column);
    // Every column the plan names exists (a typo cannot make the comparison vacuous).
    for (const column of [...CASE_API_SELECT_COLUMNS, ...CASE_API_INSERT_COLUMNS])
      expect(caseColumns, column).toContain(column);
    for (const column of ["details", "resolution_note", "opened_at", "goods_order_item_id"])
      expect(caseColumns, column).toContain(column);

    const roles = [...ALL_RUNTIME_ROLES, "public"];
    const mismatches: string[] = [];
    for (const role of roles) {
      for (const privilege of TABLE_PRIVILEGES)
        if (
          (
            await admin.query("SELECT has_table_privilege($1, $2, $3) AS allowed", [
              role,
              `app.${CASE_TABLE}`,
              privilege,
            ])
          ).rows[0].allowed !== false
        )
          mismatches.push(`${role} ${privilege} on ${CASE_TABLE} (table)`);
      for (const privilege of COLUMN_PRIVILEGES) {
        const anyColumn = (
          await admin.query("SELECT has_any_column_privilege($1, $2, $3) AS allowed", [
            role,
            `app.${CASE_TABLE}`,
            privilege,
          ])
        ).rows[0].allowed;
        const expectedAny = role === API && (privilege === "SELECT" || privilege === "INSERT");
        if (anyColumn !== expectedAny)
          mismatches.push(`${role} any-column ${privilege} on ${CASE_TABLE}: got ${anyColumn}`);
        for (const column of caseColumns) {
          const allowed = (
            await admin.query("SELECT has_column_privilege($1, $2, $3, $4) AS allowed", [
              role,
              `app.${CASE_TABLE}`,
              column,
              privilege,
            ])
          ).rows[0].allowed;
          if (allowed !== expectedCaseColumn(role, column, privilege))
            mismatches.push(`${role} ${privilege} on ${CASE_TABLE}.${column}: got ${allowed}`);
        }
      }
    }
    expect(mismatches).toEqual([]);
    // The column ACL of the Case table is exactly the eleven entries (0012's eight and 0014's three), none grantable.
    expect(await columnAclEntries(admin, [CASE_TABLE])).toEqual(
      sorted([
        ...CASE_API_SELECT_COLUMNS.map((c) => `${CASE_TABLE}.${c}:${API}:SELECT:false`),
        ...CASE_API_INSERT_COLUMNS.map((c) => `${CASE_TABLE}.${c}:${API}:INSERT:false`),
      ]),
    );
    expect(CASE_API_SELECT_COLUMNS).toHaveLength(6);
    expect(CASE_API_INSERT_COLUMNS).toHaveLength(5);
    const caseAcl = await tableAcl(admin, CASE_TABLE);
    expect(caseAcl.ownerPresent, `${CASE_TABLE}: owner`).toBe(true);
    expect(caseAcl.others, CASE_TABLE).toEqual([]);

    // goods_order_items: 0011's table-level SELECT and column INSERT, plus the 0014 UPDATE of state and updated_at.
    const goodsColumns = (await liveColumns(GOODS_ITEMS)).map((row) => row.column);
    expect(ORDER_API_UPDATE_COLUMNS[GOODS_ITEMS]).toEqual(["state", "updated_at"]);
    for (const column of ORDER_API_UNGRANTED_UPDATE_COLUMNS[GOODS_ITEMS] ?? [])
      expect(goodsColumns, column).toContain(column);
    expect(
      await orderPrivilegeMismatches(admin, [{ table: GOODS_ITEMS, columns: goodsColumns }]),
    ).toEqual([]);
    expect(await columnAclEntries(admin, [GOODS_ITEMS])).toEqual(
      expectedOrderColumnAcl([GOODS_ITEMS]),
    );
    const goodsAcl = await tableAcl(admin, GOODS_ITEMS);
    expect(goodsAcl.ownerPresent, `${GOODS_ITEMS}: owner`).toBe(true);
    expect(goodsAcl.others, GOODS_ITEMS).toEqual(expectedOrderTableAclOthers(GOODS_ITEMS));
  });

  it("TC-SEC-DB-001-012 0014 adds exactly the five column ACL entries of the plan (before 0014 vs after), no other table, column or sequence ACL changed, and the catalog after 0014 equals the 0010 required catalog exactly (0014 holds no DDL)", async () => {
    expect(releaseFile?.startsWith("0014_"), "migration 0014_*.sql exists (PR-L1-2e-2a)").toBe(
      true,
    );
    expect(outsideBefore.length, "the snapshot is not vacuous").toBeGreaterThan(0);
    expect(outsideAfter).toEqual(outsideBefore);
    const aclAfter = await columnAclEntries(admin, CASE_TABLES);
    expect(aclBefore.length, "the column ACL snapshot is not vacuous").toBeGreaterThan(0);
    expect(aclBefore.filter((entry) => !aclAfter.includes(entry))).toEqual([]);
    expect(aclAfter.filter((entry) => !aclBefore.includes(entry))).toEqual(
      sorted([
        `${CASE_TABLE}.order_id:${API}:SELECT:false`,
        `${CASE_TABLE}.order_id:${API}:INSERT:false`,
        `${CASE_TABLE}.details:${API}:INSERT:false`,
        `${GOODS_ITEMS}.state:${API}:UPDATE:false`,
        `${GOODS_ITEMS}.updated_at:${API}:UPDATE:false`,
      ]),
    );
    const catalog = (await admin.query(catalogQuery)).rows[0].catalog;
    const catalog0010 = JSON.parse(await readFile(CATALOG_0010, "utf8"));
    expect(catalogSatisfies(catalog, catalog0010, "exact")).toBe(true);
  });

  it("TC-SEC-DB-001-012 over the runtime TLS pool a Case naming the Order and holding target_refs is inserted (with ON CONFLICT DO NOTHING RETURNING public_ref), the epoch count by order_id reads, and a rolled back transaction leaves no Case", async () => {
    const pool = poolOf(API);
    const before = await countRows(CASE_TABLE);
    const dedupeKey = "synthetic-2e2a-rollback-1";
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      try {
        const insert = `INSERT INTO app.${CASE_TABLE} (dedupe_key, reason_code, order_id, details)
                        VALUES ($1, $2, $3, $4::jsonb) ON CONFLICT (dedupe_key) DO NOTHING RETURNING public_ref`;
        const values = [
          dedupeKey,
          REASON,
          ids.goodsOrder,
          JSON.stringify({ target_refs: [TARGET_REF] }),
        ];
        const first = await client.query(insert, values);
        expect(first.rows).toHaveLength(1);
        expect(String(first.rows[0].public_ref)).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        );
        // The converging path: the same key inserts nothing and the reselect by the granted columns finds the row.
        expect((await client.query(insert, values)).rows).toHaveLength(0);
        const reselect = await client.query(
          `SELECT public_ref, dedupe_key, reason_code, order_id, resolved_at IS NOT NULL AS resolved
             FROM app.${CASE_TABLE} WHERE dedupe_key = $1`,
          [dedupeKey],
        );
        expect(reselect.rows).toEqual([
          {
            public_ref: first.rows[0].public_ref,
            dedupe_key: dedupeKey,
            reason_code: REASON,
            order_id: ids.goodsOrder,
            resolved: false,
          },
        ]);
        // REL-REC-019: the epoch counts the resolved Cases of the same reason and Order (the seeded one, not the new one).
        const epoch = await client.query(
          `SELECT count(*)::integer AS resolved_cases FROM app.${CASE_TABLE}
            WHERE reason_code = $1 AND order_id = $2 AND resolved_at IS NOT NULL`,
          [REASON, ids.goodsOrder],
        );
        expect(epoch.rows).toEqual([{ resolved_cases: 1 }]);
      } finally {
        await client.query("ROLLBACK");
      }
    } finally {
      client.release();
    }
    expect(await countRows(CASE_TABLE)).toBe(before);
    expect(
      (await admin.query(`SELECT 1 FROM app.${CASE_TABLE} WHERE dedupe_key = $1`, [dedupeKey]))
        .rows,
    ).toEqual([]);
  });

  it("TC-SEC-DB-001-012 a committed runtime INSERT of the granted columns leaves the DB defaults and NULLs the plan expects (order_id and details as given, the other nine target FKs, auth_subject, resolved_at and resolution_note NULL, opened_at = the transaction time)", async () => {
    const pool = poolOf(API);
    const dedupeKey = "synthetic-2e2a-committed-1";
    const details = { target_refs: [TARGET_REF] };
    try {
      const runtime = await pool.connect();
      let inserted: { rows: { public_ref: string }[] };
      let txTimestamp: string;
      try {
        await runtime.query("BEGIN");
        txTimestamp = (await runtime.query("SELECT transaction_timestamp()::text AS ts")).rows[0]
          .ts;
        inserted = await runtime.query(
          `INSERT INTO app.${CASE_TABLE} (dedupe_key, reason_code, order_id, details)
           VALUES ($1, $2, $3, $4::jsonb) RETURNING public_ref`,
          [dedupeKey, REASON, ids.goodsOrder, JSON.stringify(details)],
        );
        await runtime.query("COMMIT");
      } catch (error) {
        await runtime.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        runtime.release();
      }
      expect(inserted.rows).toHaveLength(1);
      const row = (
        await admin.query(
          `SELECT to_jsonb(c) AS row FROM app.${CASE_TABLE} c WHERE dedupe_key = $1`,
          [dedupeKey],
        )
      ).rows[0].row as Record<string, unknown>;
      const otherTargets = REVIEW_TARGETS.map(([column]) => column).filter(
        (column) => column !== "order_id",
      );
      expect(otherTargets).toHaveLength(9);
      for (const column of [...otherTargets, "auth_subject", "resolved_at", "resolution_note"])
        expect(row[column], column).toBeNull();
      expect(row).toMatchObject({
        public_ref: inserted.rows[0]?.public_ref,
        dedupe_key: dedupeKey,
        reason_code: REASON,
        order_id: Number(ids.goodsOrder),
        details,
      });
      const opened = (
        await admin.query(
          `SELECT opened_at = $2::timestamptz AS same_instant
             FROM app.${CASE_TABLE} WHERE dedupe_key = $1`,
          [dedupeKey, txTimestamp],
        )
      ).rows[0];
      expect(opened).toEqual({ same_instant: true });
    } finally {
      await admin.query(`DELETE FROM app.${CASE_TABLE} WHERE dedupe_key = $1`, [dedupeKey]);
    }
    expect(
      (await admin.query(`SELECT 1 FROM app.${CASE_TABLE} WHERE dedupe_key = $1`, [dedupeKey]))
        .rows,
    ).toEqual([]);
  });

  it("TC-SEC-DB-001-012 every other Case column, any Case UPDATE, DELETE, TRUNCATE and every row lock are refused to app_api_runtime with 42501: SELECT of every live column but the six (details included) and SELECT *, INSERT naming any other column (resolved_at, resolution_note and the other target FKs included), UPDATE of every live column", async () => {
    const pool = poolOf(API);
    const live = await liveColumns(CASE_TABLE);
    const ungrantedSelect = live.filter(({ column }) => !CASE_API_SELECT_COLUMNS.includes(column));
    expect(ungrantedSelect.map((row) => row.column)).toContain("details");
    expect(ungrantedSelect.length, "ungranted SELECT columns found").toBeGreaterThan(9);
    for (const { column } of ungrantedSelect)
      await refused(pool, `SELECT "${column}" FROM app.${CASE_TABLE}`);
    await refused(pool, `SELECT * FROM app.${CASE_TABLE}`);
    // One ungranted column anywhere in the statement is 42501 (the granted ones do not carry it).
    await refused(pool, `SELECT order_id, details FROM app.${CASE_TABLE}`);
    // id is an identity column: naming it fails with 428C9 before it is a privilege case (as in l2-1d).
    const ungrantedInsert = live.filter(
      ({ column }) => column !== "id" && !CASE_API_INSERT_COLUMNS.includes(column),
    );
    expect(ungrantedInsert.map((row) => row.column)).toEqual(
      expect.arrayContaining(["resolved_at", "resolution_note", "goods_order_item_id"]),
    );
    for (const { column } of ungrantedInsert)
      await refused(
        pool,
        `INSERT INTO app.${CASE_TABLE} (dedupe_key, reason_code, order_id, "${column}") VALUES (NULL, NULL, NULL, NULL)`,
      );
    for (const { column, assignment } of live)
      await refused(pool, `UPDATE app.${CASE_TABLE} SET "${column}" = ${assignment} WHERE false`);
    await refused(
      pool,
      `UPDATE app.${CASE_TABLE} SET resolved_at = now(), resolution_note = 'synthetic' WHERE false`,
    );
    await refused(pool, `DELETE FROM app.${CASE_TABLE} WHERE false`);
    await refused(pool, `TRUNCATE app.${CASE_TABLE}`);
    for (const clause of ["FOR UPDATE", "FOR NO KEY UPDATE", "FOR SHARE", "FOR KEY SHARE"])
      for (const column of ["public_ref", "order_id"])
        await refused(pool, `SELECT ${column} FROM app.${CASE_TABLE} ${clause}`);
    // The refusals changed nothing.
    expect(await countRows(CASE_TABLE)).toBe(1);
  });

  it("TC-SEC-DB-001-012 over the runtime TLS pool a Goods Order Item takes FOR UPDATE and FOR NO KEY UPDATE and the UPDATE of state and updated_at (PENDING_PAYMENT -> CANCELED), a rollback leaves it as it was, and an UPDATE naming any other column, DELETE and TRUNCATE are 42501", async () => {
    const pool = poolOf(API);
    const stateOf = async () =>
      (
        await admin.query(
          `SELECT state, updated_at FROM app.${GOODS_ITEMS} WHERE order_item_id = $1`,
          [ids.goodsItem],
        )
      ).rows[0];
    const before = await stateOf();
    expect(before.state).toBe("PENDING_PAYMENT");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      try {
        for (const clause of ["FOR UPDATE", "FOR NO KEY UPDATE", "FOR SHARE", "FOR KEY SHARE"])
          expect(
            (
              await client.query(
                `SELECT order_item_id FROM app.${GOODS_ITEMS} WHERE order_item_id = $1 ${clause}`,
                [ids.goodsItem],
              )
            ).rows,
            clause,
          ).toHaveLength(1);
        const updated = await client.query(
          `UPDATE app.${GOODS_ITEMS} SET state = 'CANCELED', updated_at = transaction_timestamp()
            WHERE order_item_id = $1
        RETURNING state, updated_at = transaction_timestamp() AS updated_now, goods_id, customer_profile_id`,
          [ids.goodsItem],
        );
        expect(updated.rows).toHaveLength(1);
        expect(updated.rows[0]).toMatchObject({ state: "CANCELED", updated_now: true });
      } finally {
        await client.query("ROLLBACK");
      }
    } finally {
      client.release();
    }
    expect(await stateOf()).toEqual(before);

    // Every column apart from the two granted ones is refused, taken from the catalog and cross-checked with the plan.
    const ungranted = (await liveUngrantedUpdateColumns(admin))[GOODS_ITEMS] ?? [];
    expect(sorted(ungranted.map((row) => row.column))).toEqual(
      sorted(ORDER_API_UNGRANTED_UPDATE_COLUMNS[GOODS_ITEMS] ?? []),
    );
    for (const { column, assignment } of ungranted)
      await refused(pool, `UPDATE app.${GOODS_ITEMS} SET "${column}" = ${assignment} WHERE false`);
    await refused(
      pool,
      `UPDATE app.${GOODS_ITEMS} SET state = state, goods_id = goods_id WHERE false`,
    );
    const rows = await countRows(GOODS_ITEMS);
    await refused(pool, `DELETE FROM app.${GOODS_ITEMS} WHERE false`);
    await refused(pool, `TRUNCATE app.${GOODS_ITEMS}`);
    expect(await countRows(GOODS_ITEMS)).toBe(rows);
    expect(await stateOf()).toEqual(before);
  });

  it("TC-SEC-DB-001-012 app_email_runtime and app_reconciliation_runtime are refused every statement on the Case table and goods_order_items, including the columns granted to app_api_runtime", async () => {
    for (const role of ["app_email_runtime", "app_reconciliation_runtime"]) {
      const pool = poolOf(role);
      for (const [table, column] of [
        [CASE_TABLE, "order_id"],
        [GOODS_ITEMS, "state"],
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
