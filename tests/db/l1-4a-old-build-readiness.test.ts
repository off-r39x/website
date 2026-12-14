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
import { testSessionOptions } from "../harness/db/session-options.ts";

// SPEC-180 INF-HLT-006, PR-L1-4a (TC-INF-HLT-006-023): the build released before 0017 bundles the migrations up to 0016
// and the required catalog of 0010 (schema-contract.json is unchanged by 0011-0017, which only GRANT, so the 0010
// fixture is also the 0016 catalog; the exact comparison against the live catalog below proves it). Migration 0017 only
// GRANTs column privileges to app_api_runtime (SELECT and UPDATE of webhook_receipts.updated_at, for the takeover of
// SPEC-110 section 32 step 9; no DDL), so the required catalog, which records no ACL, does not change. Applying the real
// 0017 to the database of that build must leave it Ready for the setup, API and Reconciliation identities and keep every
// row written under 0016, the Webhook Receipts included (SPEC-170 §22 items 8 and 9, INF-RBK-002). Real PostgreSQL 17
// (TST-GEN-004, TST-DB-001).
//
// The old build is reproduced without a production test hook, as in l1-4a0-old-build-readiness.test.ts: its migration
// set is a temporary copy of the repository migrations up to 0016 (readiness runs with that directory as cwd) and its
// required catalog is the fixed fixture fixtures/db/required-catalog-0010.json. The next release applies the
// migrations up to 0017 only, from its own temporary copy, so a later migration does not change this scenario. The
// migration positions are found by the file name prefix.

const PREVIOUS_VERSION = "0016_webhook_receipt_grants";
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

describe("the build before 0017 stays Ready after 0017 is applied, and the 0016 history is kept (real PostgreSQL 17)", () => {
  const name = `r39x_l4a_old_${randomUUID().replaceAll("-", "")}`;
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

  // Synthetic history under 0016: Business Profiles, a Role Assignment, an Entry Order with its line, a Checkout Attempt
  // with its payment binding, a Goods Order with its Goods Order Item and Allocation, a Notification Request and
  // Consistency Review Cases (one naming an Order, resolved or not, and a resolved one of the Auth Subject kind).
  async function writeHistory(): Promise<void> {
    const subject = (n: number) =>
      `00000000-0000-4000-8000-${(0x4a0100 + n).toString(16).padStart(12, "0")}`;
    const profile = await insert("business_profiles", { auth_subject: subject(1) });
    const staff = await insert("business_profiles", { auth_subject: subject(2) });
    await insert("role_assignments", { profile_id: staff, role: "STAFF", state: "ACTIVE" });
    const event = await insert("events", { name: "合成イベント" });
    const offering = await insert("entry_ticket_offerings", {
      event_id: event,
      currency: "JPY",
      sales_starts_at: "2030-01-01T00:00:00Z",
      sales_ends_at: "2030-01-02T00:00:00Z",
      name: "合成入場券",
      unit_amount: 1000,
      sale_control_state: "ENABLED",
      sales_capacity: 100,
      purchase_limit: 4,
    });
    const order = await insert("orders", {
      purchase_cause_key: subject(3),
      customer_profile_id: profile,
      purpose: "ENTRY_TICKET_PURCHASE",
      state: "AWAITING_PAYMENT",
      currency: "JPY",
      total_amount: 1000,
    });
    const item = await insert("order_items", {
      order_id: order,
      purpose: "ENTRY_TICKET_PURCHASE",
      line_no: 1,
      quantity: 1,
      unit_amount: 1000,
      currency: "JPY",
      item_name_snapshot: "合成明細",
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
      stripe_idempotency_key: "synthetic-idempotency-l4a0",
      creation_result: "SUCCEEDED",
    });
    await insert("payment_bindings", {
      order_id: order,
      checkout_attempt_id: attempt,
      stripe_checkout_session_id: "cs_test_synthetic4a0000",
      checkout_session_created_at: "2030-01-01T00:00:00Z",
      amount_total: 1000,
      currency: "JPY",
    });
    await insert("webhook_receipts", {
      stripe_event_id: "evt_synthetic_4a_old_1",
      event_type: "checkout.session.completed",
      stripe_object_id: "cs_test_synthetic4a0000",
      livemode: false,
      processing_state: "PROCESSED",
      payload_sha256: Buffer.alloc(32, 7),
      canonical_snapshot: JSON.stringify({ event_id: "evt_synthetic_4a_old_1" }),
    });
    await insert("webhook_receipts", {
      stripe_event_id: "evt_synthetic_4a_old_2",
      event_type: "checkout.session.expired",
      livemode: false,
      processing_state: "RECEIVED",
      payload_sha256: Buffer.alloc(32, 8),
      canonical_snapshot: JSON.stringify({ event_id: "evt_synthetic_4a_old_2" }),
    });
    await insert("notification_requests", {
      business_cause_key: subject(30),
      notification_type: "ORDER_CONFIRMATION",
      recipient_profile_id: profile,
      source_order_id: order,
      state: "PENDING",
    });
    const goods = await insert("goods", {
      event_id: event,
      currency: "JPY",
      sales_starts_at: "2030-01-01T00:00:00Z",
      sales_ends_at: "2030-01-02T00:00:00Z",
      name: "合成グッズ",
      unit_amount: 750,
      sale_control_state: "ENABLED",
      purchase_limit: 3,
    });
    const goodsOrder = await insert("orders", {
      purchase_cause_key: subject(4),
      customer_profile_id: profile,
      purpose: "GOODS_PURCHASE",
      state: "AWAITING_PAYMENT",
      currency: "JPY",
      total_amount: 750,
    });
    const goodsItem = await insert("order_items", {
      order_id: goodsOrder,
      purpose: "GOODS_PURCHASE",
      line_no: 1,
      quantity: 1,
      unit_amount: 750,
      currency: "JPY",
      item_name_snapshot: "合成グッズ明細",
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
      quantity: 1,
      state: "HELD",
    });
    await insert("consistency_review_cases", {
      dedupe_key: "synthetic-l4a0-case-resolved",
      reason_code: "SYNTHETIC_COUNTER_SHORTAGE",
      order_id: goodsOrder,
      resolved_at: "2030-01-01T04:00:00Z",
      resolution_note: "synthetic",
    });
    await insert("consistency_review_cases", {
      dedupe_key: "synthetic-l4a0-case-1",
      reason_code: "SYNTHETIC_REVIEW",
      order_id: order,
    });
    await insert("consistency_review_cases", {
      dedupe_key: `r150:AUTH_PROFILE_RELATION_INCONSISTENT:auth_subject:${subject(9)}:epoch-1`,
      reason_code: "AUTH_PROFILE_RELATION_INCONSISTENT",
      auth_subject: subject(9),
      resolved_at: "2030-01-01T03:00:00Z",
      resolution_note: "synthetic",
    });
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
    const previous = names.indexOf(`${PREVIOUS_VERSION}.sql`);
    if (previous < 10) throw new Error(`${PREVIOUS_VERSION}.sql must follow 0001-0010`);
    const oldNames = names.slice(0, previous + 1);
    oldVersions = oldNames.map((file) => file.slice(0, -4));
    const next = names.findIndex((file) => file.startsWith("0017_"));
    const copySet = async (prefix: string, files: readonly string[]) => {
      const root = await mkdtemp(join(tmpdir(), prefix));
      const dir = join(root, "packages/db/migrations");
      await mkdir(dir, { recursive: true });
      for (const file of files) await copyFile(join(REPO_MIGRATIONS, file), join(dir, file));
      return root;
    };
    oldRoot = await copySet("r39x-l4a-old-", oldNames);
    // The next release is the one that brings 0017, and nothing after it. Until 0017 exists the second case fails.
    if (next >= 0) {
      nextVersion = names[next]?.slice(0, -4);
      nextRoot = await copySet("r39x-l4a-next-", names.slice(0, next + 1));
    }
    setup = new Client({ connectionString: url });
    await setup.connect();
    await expectUtcReadCommitted(setup);
    // The database as the old build left it: only the migrations up to 0016.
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
    `TC-INF-HLT-006-023 INF-HLT-006 the old build's required catalog (${OLD_FIXTURE}) is exactly a database of the migrations up to 0016, and that build is Ready on it`,
    async () => {
      expect(await journal()).toEqual(oldVersions);
      expect(oldVersions.at(-1)).toBe(PREVIOUS_VERSION);
      expect(oldVersions.some((version) => version.startsWith("0017_"))).toBe(false);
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
    "TC-INF-HLT-006-023 INF-HLT-006 INF-RBK-002 after the real 0017 is applied the 0016 history is kept row for row, no table is added, and the old build stays Ready for the setup, API and Reconciliation identities",
    async () => {
      expect(nextRoot, "migration 0017_*.sql exists").toBeDefined();
      // SPEC-170 §22 item 8: history written under 0016 (committed before the migration runs).
      await writeHistory();
      const oldTables = await appTables();
      const before = await history(oldTables);
      for (const table of [
        "business_profiles",
        "role_assignments",
        "orders",
        "order_items",
        "entry_sales_allocations",
        "goods_order_items",
        "goods_sales_allocations",
        "checkout_attempts",
        "payment_bindings",
        "webhook_receipts",
        "notification_requests",
        "consistency_review_cases",
      ])
        expect(before[table]?.length, `${table} history rows`).toBeGreaterThan(0);
      const apiHas = async (table: string, column: string, privilege: string) =>
        (
          await setup.query(
            "SELECT has_column_privilege('app_api_runtime', $1, $2, $3) AS allowed",
            [`app.${table}`, column, privilege],
          )
        ).rows[0].allowed;
      const apiMayInsertReceipt = () => apiHas("webhook_receipts", "stripe_event_id", "INSERT");
      const apiMayReadReceiptState = () => apiHas("webhook_receipts", "processing_state", "SELECT");
      const apiMayUpdateReceiptTime = () => apiHas("webhook_receipts", "updated_at", "UPDATE");
      const apiMayReadReceiptTime = () => apiHas("webhook_receipts", "updated_at", "SELECT");
      // Under 0016 the API role creates Receipts and reads their state, but neither reads nor updates updated_at.
      expect(await apiMayInsertReceipt()).toBe(true);
      expect(await apiMayReadReceiptState()).toBe(true);
      expect(await apiMayReadReceiptTime()).toBe(false);
      expect(await apiMayUpdateReceiptTime()).toBe(false);

      // The next release applies 0017 (and nothing after it) with the production runner.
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
      // Every table keeps exactly its rows, ids and values (generated columns included); 0017 adds no table.
      expect(await history(oldTables)).toEqual(before);
      expect(await appTables()).toEqual(oldTables);
      // 0017 holds no DDL: the catalog is still exactly the old build's fixture, so only the longer journal makes
      // INF-HLT-006 item 4 judge the old build.
      expect(catalogSatisfies(await liveCatalog(), requiredCatalog, "exact")).toBe(true);
      // The scenario is not vacuous: 0017 really took effect, and only on updated_at.
      expect(await apiMayReadReceiptTime()).toBe(true);
      expect(await apiMayUpdateReceiptTime()).toBe(true);
      expect(await apiHas("webhook_receipts", "processing_state", "UPDATE")).toBe(false);
      expect(await apiMayInsertReceipt()).toBe(true);
      expect(await apiMayReadReceiptState()).toBe(true);

      const pool = new Pool({ connectionString: url, max: 1, options: READINESS_OPTIONS });
      const events: LogEvent[] = [];
      observeDatabase(pool, { log: (event) => events.push(event) });
      try {
        expect(await oldBuildReadiness(pool)).toEqual({ ready: true, failures: [] });
        expect(readinessFailures(events)).toEqual([]);
      } finally {
        await pool.end();
      }

      // The new column grants must not break the old build's runtime-privilege checks (no DELETE, no DDL; INF-HLT-006
      // known constraint (d)) for each runtime identity.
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
