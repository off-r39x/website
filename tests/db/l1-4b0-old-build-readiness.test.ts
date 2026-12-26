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
  CONFIRMATION_MIGRATION_FILE,
  confirmationMigrationIndex,
} from "../harness/db/confirmation-runtime-grants.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { readinessFailures } from "../harness/db/readiness-events.ts";
import { testSessionOptions } from "../harness/db/session-options.ts";

// SPEC-180 INF-HLT-006, PR-L1-4b-0 (TC-INF-HLT-006-026): the build released before the confirmation grants migration
// bundles every migration before that file and the required catalog of that time, the fixed fixture
// fixtures/db/required-catalog-0010.json. The migrations from 0011 up to the one before this file only GRANT, so
// schema-contract.json at that build is still the catalog of 0010 (byte for byte at the time of writing; the exact
// comparison against the live catalog of the old migration set below proves it). The confirmation grants migration only
// GRANTs column privileges to app_api_runtime (UPDATE on orders, entry_sales_allocations and webhook_receipts, INSERT on
// entry_tickets and notification_requests, SELECT on payment_bindings and notification_requests; no DDL), so the required
// catalog, which records no ACL, does not change. Applying the real file to the database of that build must leave it
// Ready for the setup, API and Reconciliation identities (the API identity is the one whose privileges change, and the
// readiness runtime-privilege check must still accept it: no DELETE, no DDL) and keep every row written before
// (SPEC-170 section 22 items 8 and 9, INF-RBK-002). Real PostgreSQL 17 (TST-GEN-004, TST-DB-001).
//
// The old build is reproduced without a production test hook, as in l1-3d0-old-build-readiness.test.ts: its migration
// set is a temporary copy of the repository migrations before the confirmation grants file (readiness runs with that
// directory as cwd) and its required catalog is the fixed fixture above (vi.mock below), not the current
// schema-contract.json, which a later migration with DDL (PR-L3-1, for example) changes. The next release applies the
// migrations up to that file only, from its own temporary copy, so a later migration does not change this scenario. The
// file is found by its name after the number (CONFIRMATION_MIGRATION_FILE), not by the number "0020", which depends on
// the merge order with the other migrations.
//
// Merge order: if a migration with DDL is merged before this file (the sale limit CHECKs of PR-SL-2, for example), the
// catalog of the build before this file is no longer the 0010 fixture and the first case below fails. The PR merged
// later then adds the fixture of the build before this file (fixtures/db/required-catalog-<that migration's number>.json,
// the schema-contract.json of that time) and points OLD_FIXTURE and the vi.mock path to it.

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

describe("the build before the confirmation grants stays Ready after they are applied, and the earlier history is kept (real PostgreSQL 17)", () => {
  const name = `r39x_l4b0_old_${randomUUID().replaceAll("-", "")}`;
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

  // Synthetic history before the confirmation grants: Business Profiles, a Role Assignment, a confirmed Entry Order with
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
    const next = confirmationMigrationIndex(names);
    // The old build: every migration before the confirmation grants file, whatever its number.
    const oldNames = next < 0 ? names : names.slice(0, next);
    if (oldNames.length < 18)
      throw new Error(
        "the old build must hold at least 0001-0010 and the grant migrations up to 0018",
      );
    oldVersions = oldNames.map((file) => file.slice(0, -4));
    const copySet = async (prefix: string, files: readonly string[]) => {
      const root = await mkdtemp(join(tmpdir(), prefix));
      const dir = join(root, "packages/db/migrations");
      await mkdir(dir, { recursive: true });
      for (const file of files) await copyFile(join(REPO_MIGRATIONS, file), join(dir, file));
      return root;
    };
    oldRoot = await copySet("r39x-l4b0-old-", oldNames);
    // The next release is the one that brings the confirmation grants, and nothing after it. Until the file exists the
    // second case fails.
    if (next >= 0) {
      nextVersion = names[next]?.slice(0, -4);
      nextRoot = await copySet("r39x-l4b0-next-", names.slice(0, next + 1));
    }
    setup = new Client({ connectionString: url });
    await setup.connect();
    await expectUtcReadCommitted(setup);
    // The database as the old build left it: only the migrations before the confirmation grants.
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
    "TC-INF-HLT-006-026 INF-HLT-006 the old build's required catalog (the fixed fixture of the build before the confirmation grants) is exactly a database of the migrations before them, and that build is Ready on it",
    async () => {
      expect(await journal()).toEqual(oldVersions);
      expect(
        oldVersions.some((version) => CONFIRMATION_MIGRATION_FILE.test(`${version}.sql`)),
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
    "TC-INF-HLT-006-026 INF-HLT-006 INF-RBK-002 after the real confirmation grants are applied the earlier history is kept row for row, no table is added, and the old build stays Ready for the setup, API and Reconciliation identities",
    async () => {
      expect(nextRoot, "migration NNNN_confirmation_grants.sql exists").toBeDefined();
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
        ["orders", "confirmed_at", "UPDATE"],
        ["entry_sales_allocations", "committed_at", "UPDATE"],
        ["entry_tickets", "owner_profile_id", "INSERT"],
        ["payment_bindings", "amount_total", "SELECT"],
        ["notification_requests", "business_cause_key", "INSERT"],
        ["notification_requests", "render_context", "SELECT"],
        ["webhook_receipts", "processing_state", "UPDATE"],
      ] as const;
      const apiProbes = async () =>
        Promise.all(probes.map(([table, column, privilege]) => apiHas(table, column, privilege)));
      // Before the grants the API role holds none of the confirmation privileges.
      expect(await apiProbes()).toEqual(probes.map(() => false));

      // The next release applies the confirmation grants (and nothing after them) with the production runner.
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
      expect(await apiHas("payment_bindings", "stripe_payment_intent_id", "UPDATE")).toBe(false);
      expect(await apiHas("entry_tickets", "valid_from", "INSERT")).toBe(false);
      expect(await apiHas("notification_requests", "source_reservation_id", "INSERT")).toBe(false);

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
