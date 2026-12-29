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
import {
  CONFIRMATION_REVIEW_MIGRATION_FILE,
  confirmationReviewMigrationIndex,
} from "../harness/db/confirmation-review-runtime-grants.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { readinessFailures } from "../harness/db/readiness-events.ts";
import { testSessionOptions } from "../harness/db/session-options.ts";

// SPEC-180 INF-HLT-006, PR-L1-4b (TC-INF-HLT-006-027): the build released before the confirmation review grants
// migration bundles every migration before that file and the required catalog of that time, the fixed fixture
// fixtures/db/required-catalog-0010.json (the migrations from 0011 up to the one before this file only GRANT, which the
// exact comparison against the live catalog of the old migration set below proves). The file only GRANTs column
// privileges to app_api_runtime (SELECT and UPDATE on payment_bindings, INSERT on consistency_review_cases; no DDL), so
// applying it must leave that build Ready for the setup, API and Reconciliation identities and keep every row written
// before (SPEC-170 section 22 items 8 and 9, INF-RBK-002). Real PostgreSQL 17 (TST-GEN-004, TST-DB-001). The old build
// is reproduced as in l1-4b0-old-build-readiness.test.ts. If a migration with DDL is merged before this file, the PR
// merged later adds the fixture of the build before this file and points OLD_FIXTURE and the vi.mock path to it.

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

describe("the build before the confirmation review grants stays Ready after they are applied, and the earlier history is kept (real PostgreSQL 17)", () => {
  const name = `r39x_l4b_old_${randomUUID().replaceAll("-", "")}`;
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

  // Synthetic history before the confirmation review grants: Business Profiles, a Role Assignment, a confirmed Entry Order with
  // its committed Allocation, two Entry Tickets and its Order Confirmation request, an Entry Order awaiting payment with
  // its held Allocation, Checkout Attempt and payment binding, two Webhook Receipts (PROCESSED and RECEIVED), and a
  // Consistency Review Case naming the Order.
  async function writeHistory(): Promise<void> {
    const subject = (n: number) =>
      `00000000-0000-4000-8000-${(0x4b0100 + n).toString(16).padStart(12, "0")}`;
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
    const entryOrder = async (n: number, state: string, quantity: number) => {
      const order = await insert("orders", {
        purchase_cause_key: subject(n),
        customer_profile_id: profile,
        purpose: "ENTRY_TICKET_PURCHASE",
        state,
        currency: "JPY",
        total_amount: 1000 * quantity,
        confirmed_at: state === "CONFIRMED" ? "2030-01-01T01:00:00Z" : null,
      });
      const item = await insert("order_items", {
        order_id: order,
        purpose: "ENTRY_TICKET_PURCHASE",
        line_no: 1,
        quantity,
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
        quantity,
        state: state === "CONFIRMED" ? "COMMITTED" : "HELD",
        committed_at: state === "CONFIRMED" ? "2030-01-01T01:00:00Z" : null,
      });
      return { order, item };
    };
    const confirmed = await entryOrder(3, "CONFIRMED", 2);
    for (const ordinal of [1, 2])
      await insert("entry_tickets", {
        order_id: confirmed.order,
        order_item_id: confirmed.item,
        order_purpose: "ENTRY_TICKET_PURCHASE",
        owner_profile_id: profile,
        issuance_ordinal: ordinal,
        state: "VALID",
      });
    await insert("notification_requests", {
      business_cause_key: subject(30),
      notification_type: "ENTRY_PURCHASE_CONFIRMED",
      recipient_profile_id: profile,
      source_order_id: confirmed.order,
      state: "PENDING",
      render_context: JSON.stringify({ order_ref: "synthetic" }),
    });
    const awaiting = await entryOrder(4, "AWAITING_PAYMENT", 1);
    const attempt = await insert("checkout_attempts", {
      order_id: awaiting.order,
      attempt_no: 1,
      stripe_idempotency_key: "synthetic-idempotency-l4b0-old",
      creation_result: "SUCCEEDED",
    });
    await insert("payment_bindings", {
      order_id: awaiting.order,
      checkout_attempt_id: attempt,
      stripe_checkout_session_id: "cs_test_synthetic4b0old01",
      checkout_session_created_at: "2030-01-01T00:00:00Z",
      amount_total: 1000,
      currency: "JPY",
    });
    for (const [id, state] of [
      ["evt_synthetic_4b0_old_1", "PROCESSED"],
      ["evt_synthetic_4b0_old_2", "RECEIVED"],
    ] as const)
      await insert("webhook_receipts", {
        stripe_event_id: id,
        event_type: "checkout.session.completed",
        stripe_object_id: "cs_test_synthetic4b0old01",
        livemode: false,
        processing_state: state,
        payload_sha256: Buffer.alloc(32, 4),
        canonical_snapshot: JSON.stringify({ event_id: id }),
        processed_at: state === "PROCESSED" ? "2030-01-01T01:00:00Z" : null,
      });
    await insert("consistency_review_cases", {
      dedupe_key: "synthetic-l4b0-case-1",
      reason_code: "SYNTHETIC_REVIEW",
      order_id: awaiting.order,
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
    const next = confirmationReviewMigrationIndex(names);
    // The old build: every migration before the confirmation review grants file, whatever its number.
    const oldNames = next < 0 ? names : names.slice(0, next);
    if (oldNames.length < 19)
      throw new Error(
        "the old build must hold at least 0001-0010 and the grant migrations up to 0020",
      );
    oldVersions = oldNames.map((file) => file.slice(0, -4));
    const copySet = async (prefix: string, files: readonly string[]) => {
      const root = await mkdtemp(join(tmpdir(), prefix));
      const dir = join(root, "packages/db/migrations");
      await mkdir(dir, { recursive: true });
      for (const file of files) await copyFile(join(REPO_MIGRATIONS, file), join(dir, file));
      return root;
    };
    oldRoot = await copySet("r39x-l4b-old-", oldNames);
    // The next release is the one that brings the confirmation review grants, and nothing after it. Until the file exists the
    // second case fails.
    if (next >= 0) {
      nextVersion = names[next]?.slice(0, -4);
      nextRoot = await copySet("r39x-l4b-next-", names.slice(0, next + 1));
    }
    setup = new Client({ connectionString: url });
    await setup.connect();
    await expectUtcReadCommitted(setup);
    // The database as the old build left it: only the migrations before the confirmation review grants.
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
    "TC-INF-HLT-006-027 INF-HLT-006 the old build's required catalog (the fixed fixture of the build before the confirmation review grants) is exactly a database of the migrations before them, and that build is Ready on it",
    async () => {
      expect(await journal()).toEqual(oldVersions);
      expect(
        oldVersions.some((version) => CONFIRMATION_REVIEW_MIGRATION_FILE.test(`${version}.sql`)),
      ).toBe(false);
      // requiredCatalog is the mocked fixture, not the current schema-contract.json.
      const fixtureTuples = Object.values(requiredCatalog as Record<string, unknown[][]>).flat();
      expect(fixtureTuples.length, OLD_FIXTURE).toBeGreaterThan(0);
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
    "TC-INF-HLT-006-027 INF-HLT-006 INF-RBK-002 after the real confirmation review grants are applied the earlier history is kept row for row, no table is added, and the old build stays Ready for the setup, API and Reconciliation identities",
    async () => {
      expect(nextRoot, "migration NNNN_confirmation_review_grants.sql exists").toBeDefined();
      // SPEC-170 §22 item 8: history written before the grants (committed before the migration runs).
      await writeHistory();
      const oldTables = await appTables();
      const before = await history(oldTables);
      for (const table of [
        "business_profiles",
        "role_assignments",
        "orders",
        "order_items",
        "entry_sales_allocations",
        "entry_tickets",
        "checkout_attempts",
        "payment_bindings",
        "notification_requests",
        "webhook_receipts",
        "consistency_review_cases",
      ])
        expect(before[table]?.length, `${table} history rows`).toBeGreaterThan(0);
      const apiHas = async (table: string, column: string, privilege: string) =>
        (
          await setup.query(
            "SELECT has_column_privilege('app_api_runtime', $1, $2, $3) AS allowed",
            [`app.${table}`, column, privilege],
          )
        ).rows[0].allowed as boolean;
      const probes = [
        ["payment_bindings", "id", "SELECT"],
        ["payment_bindings", "stripe_payment_intent_id", "SELECT"],
        ["payment_bindings", "stripe_payment_intent_id", "UPDATE"],
        ["payment_bindings", "stripe_charge_id", "UPDATE"],
        ["payment_bindings", "payment_completed_at", "UPDATE"],
        ["payment_bindings", "stripe_receipt_url", "UPDATE"],
        ["consistency_review_cases", "payment_binding_id", "INSERT"],
      ] as const;
      const apiProbes = async () =>
        Promise.all(probes.map(([table, column, privilege]) => apiHas(table, column, privilege)));
      // Before the grants the API role holds none of the confirmation review privileges.
      expect(await apiProbes()).toEqual(probes.map(() => false));

      // The next release applies the confirmation review grants (and nothing after them) with the production runner.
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
      // Every table keeps exactly its rows, ids and values (generated columns included); the grants add no table.
      expect(await history(oldTables)).toEqual(before);
      expect(await appTables()).toEqual(oldTables);
      // The grants hold no DDL: the catalog is still exactly the old build's fixture, so only the longer journal makes
      // INF-HLT-006 item 4 judge the old build.
      expect(catalogSatisfies(await liveCatalog(), requiredCatalog, "exact")).toBe(true);
      // The scenario is not vacuous: the grants really took effect, and still nothing the plan leaves out.
      expect(await apiProbes()).toEqual(probes.map(() => true));
      expect(await apiHas("payment_bindings", "is_active", "UPDATE")).toBe(false);
      expect(await apiHas("payment_bindings", "amount_total", "UPDATE")).toBe(false);
      expect(await apiHas("consistency_review_cases", "entry_ticket_id", "INSERT")).toBe(false);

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
