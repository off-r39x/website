import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { LogEvent } from "@off-r39x/observability";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { INTERVAL_STYLE_OPTION } from "../../packages/db/src/database.ts";
import {
  checkReadiness,
  computeMigrationSetHash,
  createDatabase,
  runMigrations,
} from "../../packages/db/src/index.ts";
import { observeDatabase } from "../../packages/db/src/observability.ts";
import { catalogSatisfies, type ReadinessExpectations } from "../../packages/db/src/readiness.ts";
import { catalogQuery, requiredCatalog } from "../../packages/db/src/schema-contract.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { readinessFailures } from "../harness/db/readiness-events.ts";
import { SALE_LIMIT_CHECKS } from "../harness/db/sale-limit-faults.ts";
import {
  SALE_LIMIT_MIGRATION_FILE,
  saleLimitMigrationIndex,
} from "../harness/db/sale-limit-migration.ts";
import { testSessionOptions } from "../harness/db/session-options.ts";

// SPEC-180 INF-HLT-006, PR-SL-2 (TC-INF-HLT-006-025): the build released before the sale limit migration (0024) bundles
// every migration before that file and the required catalog of 0010 (schema-contract.json is unchanged by the
// migrations from 0011 up to the one before that file, which only GRANT, so the 0010 fixture is also the catalog of the
// build before 0024; the exact comparison against the live catalog below proves it). Migration 0024 only adds the ten named CHECKs of SPEC-100 DB-SAL-003 and DB-MNY-003,
// validated, to existing tables: no required table, column, constraint, index or sequence changes, which INF-HLT-006
// item 4 accepts when the journal is ahead of the bundled set (SPEC-170 section 22 item 9). Applying the real 0024 to the
// database of that build must leave it Ready for the setup, API and Reconciliation identities and keep every row written
// before (SPEC-170 section 22 item 8, INF-RBK-002), including names and amounts at the boundary of BR-SAL-010 and
// BR-SAL-011 (a name of 200 four-byte characters, a unit price, a line total and an Order total of 99,999,999), which
// the new CHECKs accept. Real PostgreSQL 17 (TST-GEN-004, TST-DB-001).
//
// The old build is reproduced without a production test hook, as in l1-3d0-old-build-readiness.test.ts: its migration
// set is a temporary copy of the repository migrations before the sale limit file (readiness runs with that directory as
// cwd) and its required catalog is the fixed fixture fixtures/db/required-catalog-0010.json. The next release applies
// the migrations up to that file only, from its own temporary copy, so a later migration does not change this scenario.
// The file is found by its name after the number (SALE_LIMIT_MIGRATION_FILE), not by the number "0024", which depends
// on the merge order with other migrations.

const OLD_FIXTURE = "fixtures/db/required-catalog-0010.json";

vi.mock("../../packages/db/src/schema-contract.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../packages/db/src/schema-contract.ts")>();
  const { readFileSync } = await import("node:fs");
  const { resolve: resolvePath } = await import("node:path");
  // cwd is tests/ (the backend runner), as REPO_MIGRATIONS below assumes.
  // The path is repeated here because vi.mock is hoisted above OLD_FIXTURE.
  const fixture = resolvePath(process.cwd(), "fixtures/db/required-catalog-0010.json");
  return { ...actual, requiredCatalog: JSON.parse(readFileSync(fixture, "utf8")) };
});

const sourceUrl = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!sourceUrl || !caPath)
  throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

const REPO_MIGRATIONS = resolve(process.cwd(), "../packages/db/migrations");
const READINESS_OPTIONS = testSessionOptions(
  `-c timezone=UTC ${INTERVAL_STYLE_OPTION} -c lock_timeout=1000`,
);
const TIMEOUT = 90_000;
const LIMIT = 99_999_999;

async function inCwd<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const before = process.cwd();
  process.chdir(dir);
  try {
    return await fn();
  } finally {
    process.chdir(before);
  }
}

function expectations(migrationSetHash: string): ReadinessExpectations {
  return {
    environment: "test",
    environmentMarkerSetting: "r39x.environment",
    migrationSetHash,
    directoryMapping: {
      deploymentConfirmed: true as const,
      providerSchemaVersion: "synthetic-test-v1",
      schema: "synthetic_provider",
      table: "identities",
      subjectColumn: "subject",
      emailColumn: "current_email",
      verifiedColumn: "verified",
    },
  };
}

/** TST-DB-002: setup and migration sessions run in UTC and READ COMMITTED. */
async function expectUtcReadCommitted(client: Client): Promise<void> {
  expect((await client.query("SHOW TimeZone")).rows[0].TimeZone).toBe("UTC");
  expect((await client.query("SHOW transaction_isolation")).rows[0].transaction_isolation).toBe(
    "read committed",
  );
}

describe("the build before 0024 stays Ready after the sale limit CHECKs are added, and the earlier history is kept (real PostgreSQL 17)", () => {
  const name = `r39x_sl2_old_${randomUUID().replaceAll("-", "")}`;
  let admin: Client;
  let setup: Client;
  let url: string;
  let oldRoot: string;
  let nextRoot: string | undefined;
  let oldVersions: string[];
  let nextVersion: string | undefined;

  async function oldBuildReadiness(pool: Pool) {
    const hash = await computeMigrationSetHash(oldRoot);
    return inCwd(oldRoot, () => checkReadiness(pool, expectations(hash)));
  }

  async function liveCatalog(): Promise<unknown> {
    return (await setup.query(catalogQuery)).rows[0].catalog;
  }

  async function insert(table: string, row: Record<string, unknown>, key = "id"): Promise<string> {
    const columns = Object.keys(row);
    const statement = `INSERT INTO app.${table}(${columns.join(", ")}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING ${key}`;
    return (await setup.query(statement, Object.values(row))).rows[0][key] as string;
  }

  // Synthetic history before 0024 that satisfies the new CHECKs, at their boundaries: an Entry Ticket Offering, a Karaoke
  // Sales Configuration and a Goods (names of 200 four-byte characters, inner spaces, a unit price of 99,999,999), an
  // Entry Order with its line, an Entry Allocation and a Checkout Attempt with its payment binding, and a Goods Order
  // with its Goods Order Item and Allocation (line total and Order total of 99,999,999).
  async function writeHistory(): Promise<void> {
    const subject = (n: number) =>
      `00000000-0000-4000-8000-${(0x5120100 + n).toString(16).padStart(12, "0")}`;
    const longName = "\u{1F600}".repeat(200);
    const profile = await insert("business_profiles", { auth_subject: subject(1) });
    const event = await insert("events", { name: "合成イベント" });
    const period = {
      event_id: event,
      currency: "JPY",
      sales_starts_at: "2030-01-01T00:00:00Z",
      sales_ends_at: "2030-01-02T00:00:00Z",
      sale_control_state: "ENABLED",
    };
    const offering = await insert("entry_ticket_offerings", {
      ...period,
      name: longName,
      unit_amount: LIMIT,
      sales_capacity: 100,
      purchase_limit: 4,
    });
    await insert("karaoke_sales_configurations", {
      ...period,
      name: "合成 カラオケ\u3000枠",
      unit_amount: LIMIT,
      purchase_limit: 2,
    });
    const goods = await insert("goods", {
      ...period,
      name: "合成グッズ",
      unit_amount: 33_333_333,
      purchase_limit: 3,
    });
    const order = await insert("orders", {
      purchase_cause_key: subject(3),
      customer_profile_id: profile,
      purpose: "ENTRY_TICKET_PURCHASE",
      state: "AWAITING_PAYMENT",
      currency: "JPY",
      total_amount: LIMIT,
    });
    const item = await insert("order_items", {
      order_id: order,
      purpose: "ENTRY_TICKET_PURCHASE",
      line_no: 1,
      quantity: 1,
      unit_amount: LIMIT,
      currency: "JPY",
      item_name_snapshot: longName,
      entry_offering_id: offering,
    });
    await insert("entry_sales_allocations", {
      order_item_id: item,
      order_id: order,
      purpose: "ENTRY_TICKET_PURCHASE",
      offering_id: offering,
      quantity: 1,
      state: "HELD",
    });
    const attempt = await insert("checkout_attempts", {
      order_id: order,
      attempt_no: 1,
      stripe_idempotency_key: "synthetic-idempotency-sl2",
      creation_result: "SUCCEEDED",
    });
    await insert("payment_bindings", {
      order_id: order,
      checkout_attempt_id: attempt,
      stripe_checkout_session_id: "cs_test_synthetic_sl2_0000",
      checkout_session_created_at: "2030-01-01T00:00:00Z",
      amount_total: LIMIT,
      currency: "JPY",
    });
    const goodsOrder = await insert("orders", {
      purchase_cause_key: subject(4),
      customer_profile_id: profile,
      purpose: "GOODS_PURCHASE",
      state: "AWAITING_PAYMENT",
      currency: "JPY",
      total_amount: LIMIT,
    });
    const goodsItem = await insert("order_items", {
      order_id: goodsOrder,
      purpose: "GOODS_PURCHASE",
      line_no: 1,
      quantity: 3,
      unit_amount: 33_333_333,
      currency: "JPY",
      item_name_snapshot: "合成グッズ",
      goods_id: goods,
    });
    await insert(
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
    await insert("goods_sales_allocations", {
      goods_order_item_id: goodsItem,
      goods_id: goods,
      quantity: 3,
      state: "HELD",
    });
  }

  /** The ten constraints of 0024 as they exist, with their validation state. */
  async function saleLimitConstraints(): Promise<[string, boolean][]> {
    return (
      await setup.query(
        `SELECT conname, convalidated FROM pg_constraint
          WHERE connamespace = 'app'::regnamespace AND conname = ANY($1::text[]) ORDER BY conname COLLATE "C"`,
        [SALE_LIMIT_CHECKS.map((check) => check.name)],
      )
    ).rows.map((row) => [row.conname as string, row.convalidated as boolean]);
  }

  /** Every row of the given app tables, as jsonb, in a stable order. */
  async function history(tables: readonly string[]): Promise<Record<string, unknown[]>> {
    const result: Record<string, unknown[]> = {};
    for (const table of tables) {
      result[table] = (
        await setup.query(
          `SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text), '[]'::jsonb) AS rows FROM app.${table} t`,
        )
      ).rows[0].rows;
    }
    return result;
  }

  async function appTables(): Promise<string[]> {
    return (
      await setup.query(
        `SELECT tablename FROM pg_tables WHERE schemaname = 'app' AND tablename <> 'schema_migrations'
          ORDER BY tablename COLLATE "C"`,
      )
    ).rows.map((row) => row.tablename as string);
  }

  async function journal(): Promise<string[]> {
    return (
      await setup.query('SELECT version FROM app.schema_migrations ORDER BY version COLLATE "C"')
    ).rows.map((row) => row.version);
  }

  beforeAll(async () => {
    admin = new Client({ connectionString: sourceUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
    await admin.query(`ALTER DATABASE "${name}" SET r39x.environment TO 'test'`);
    const scenarioUrl = new URL(sourceUrl as string);
    scenarioUrl.pathname = `/${name}`;
    url = scenarioUrl.href;
    const names = (await readdir(REPO_MIGRATIONS)).filter((file) => file.endsWith(".sql")).sort();
    const next = saleLimitMigrationIndex(names);
    // The old build: every migration before the sale limit file, whatever its number.
    const oldNames = next < 0 ? names : names.slice(0, next);
    if (oldNames.length < 11)
      throw new Error("the old build must hold at least 0001-0010 and the grant migrations");
    if (!oldNames.includes("0023_confirmation_review_grants.sql"))
      throw new Error("the old build must hold 0023, a migration released before 0024");
    oldVersions = oldNames.map((file) => file.slice(0, -4));
    const copySet = async (prefix: string, files: readonly string[]) => {
      const root = await mkdtemp(join(tmpdir(), prefix));
      const dir = join(root, "packages/db/migrations");
      await mkdir(dir, { recursive: true });
      for (const file of files) await copyFile(join(REPO_MIGRATIONS, file), join(dir, file));
      return root;
    };
    oldRoot = await copySet("r39x-sl2-old-", oldNames);
    // The next release is the one that brings 0024, and nothing after it. Until 0024 exists the second case fails.
    if (next >= 0) {
      nextVersion = names[next]?.slice(0, -4);
      nextRoot = await copySet("r39x-sl2-next-", names.slice(0, next + 1));
    }
    setup = new Client({ connectionString: url });
    await setup.connect();
    await expectUtcReadCommitted(setup);
    // The database as the old build left it: only the migrations before 0024.
    await inCwd(oldRoot, () => prepareFoundationDatabase(setup));
    await installSyntheticDirectory(setup);
  }, TIMEOUT);

  afterAll(async () => {
    await setup?.end().catch(() => undefined);
    try {
      await admin?.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    } finally {
      await admin?.end();
      for (const root of [oldRoot, nextRoot])
        if (root) await rm(root, { recursive: true, force: true });
    }
  }, TIMEOUT);

  it(
    `TC-INF-HLT-006-025 INF-HLT-006 the old build's required catalog (${OLD_FIXTURE}) is exactly a database of the migrations before 0024, and that build is Ready on it`,
    async () => {
      expect(await journal()).toEqual(oldVersions);
      expect(oldVersions.some((version) => SALE_LIMIT_MIGRATION_FILE.test(`${version}.sql`))).toBe(
        false,
      );
      expect(await saleLimitConstraints()).toEqual([]);
      const fixtureTuples = Object.values(requiredCatalog as Record<string, unknown[][]>).flat();
      expect(fixtureTuples.length).toBeGreaterThan(0);
      expect(catalogSatisfies(await liveCatalog(), requiredCatalog, "exact")).toBe(true);

      const pool = new Pool({ connectionString: url, max: 1, options: READINESS_OPTIONS });
      const events: LogEvent[] = [];
      observeDatabase(pool, { log: (event) => events.push(event) });
      try {
        expect(await oldBuildReadiness(pool)).toEqual({ ready: true, failures: [] });
        expect(readinessFailures(events)).toEqual([]);
      } finally {
        await pool.end();
      }
    },
    TIMEOUT,
  );

  it(
    "TC-INF-HLT-006-025 INF-HLT-006 INF-RBK-002 after the real 0024 is applied the earlier history is kept row for row, no table is added, the ten CHECKs exist validated, and the old build stays Ready for the setup, API and Reconciliation identities",
    async () => {
      expect(nextRoot, "migration NNNN_sale_name_amount_limits.sql exists").toBeDefined();
      // SPEC-170 section 22 item 8: history written before 0024 (committed before the migration runs).
      await writeHistory();
      const oldTables = await appTables();
      const before = await history(oldTables);
      for (const table of [
        "entry_ticket_offerings",
        "karaoke_sales_configurations",
        "goods",
        "orders",
        "order_items",
        "entry_sales_allocations",
        "goods_order_items",
        "goods_sales_allocations",
        "checkout_attempts",
        "payment_bindings",
      ])
        expect(before[table]?.length, `${table} history rows`).toBeGreaterThan(0);

      // The next release applies 0024 (and nothing after it) with the production runner.
      const migrator = new Client({ connectionString: url });
      await migrator.connect();
      try {
        await migrator.query("SET ROLE app_migrator");
        await expectUtcReadCommitted(migrator);
        await inCwd(nextRoot as string, () => runMigrations(migrator));
      } finally {
        await migrator.end();
      }
      expect(await journal()).toEqual([...oldVersions, nextVersion]);
      // Every table keeps exactly its rows, ids and values (generated columns included); 0024 adds no table.
      expect(await history(oldTables)).toEqual(before);
      expect(await appTables()).toEqual(oldTables);
      // The scenario is not vacuous: 0024 really added the ten constraints, validated, so the catalog is no longer the
      // old fixture exactly (an exact comparison would make the old build Not Ready); it still contains it.
      expect(await saleLimitConstraints()).toEqual(
        SALE_LIMIT_CHECKS.map((check): [string, boolean] => [check.name, true]).sort((a, b) =>
          Buffer.compare(Buffer.from(a[0]), Buffer.from(b[0])),
        ),
      );
      const catalog = await liveCatalog();
      expect(catalogSatisfies(catalog, requiredCatalog, "exact")).toBe(false);
      expect(catalogSatisfies(catalog, requiredCatalog, "contains")).toBe(true);

      const pool = new Pool({ connectionString: url, max: 1, options: READINESS_OPTIONS });
      const events: LogEvent[] = [];
      observeDatabase(pool, { log: (event) => events.push(event) });
      try {
        expect(await oldBuildReadiness(pool)).toEqual({ ready: true, failures: [] });
        expect(readinessFailures(events)).toEqual([]);
      } finally {
        await pool.end();
      }

      // 0024 adds CHECKs only and changes no runtime privilege: the old build's runtime-privilege checks (no DELETE,
      // no DDL; INF-HLT-006 known constraint (d)) still pass for each runtime identity.
      const ca = await readFile(caPath as string, "utf8");
      for (const [service, role] of [
        ["api", "app_api_runtime"],
        ["reconciliation-worker", "app_reconciliation_runtime"],
      ] as const) {
        const runtimeUrl = new URL(url);
        runtimeUrl.username = role;
        runtimeUrl.password = "";
        runtimeUrl.search = "";
        const runtimeEvents: LogEvent[] = [];
        const runtime = createDatabase({
          connectionString: runtimeUrl.href,
          environment: "test",
          service,
          ca,
          logger: { log: (event) => runtimeEvents.push(event) },
        });
        try {
          expect(await oldBuildReadiness(runtime.pool), service).toEqual({
            ready: true,
            failures: [],
          });
          expect(readinessFailures(runtimeEvents), service).toEqual([]);
        } finally {
          await runtime.close();
        }
      }
    },
    TIMEOUT,
  );
});
