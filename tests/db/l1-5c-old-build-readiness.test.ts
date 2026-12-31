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
import {
  OWNER_TICKET_QR_MIGRATION_FILE,
  OWNER_TICKET_QR_SELECT_COLUMNS,
  ownerTicketQrColumns,
} from "../harness/db/owner-ticket-qr-runtime-grants.ts";
import { readinessFailures } from "../harness/db/readiness-events.ts";
import { testSessionOptions } from "../harness/db/session-options.ts";

// SPEC-180 INF-HLT-006, PR-L1-5c (TC-INF-HLT-006-032): the build released before the Entry QR display grants migration
// bundles every migration before that file and the required catalog of that time. The migrations 0025 and this one only
// GRANT, so that catalog is the fixed fixture fixtures/db/required-catalog-0024.json. That build stays Ready for the
// setup, API and Reconciliation identities and every row written before is kept (SPEC-170 §22 items 8 and 9,
// INF-RBK-002). The old build is reproduced as in l1-5b-old-build-readiness.test.ts.

const OLD_FIXTURE = "fixtures/db/required-catalog-0024.json";

vi.mock("../../packages/db/src/schema-contract.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../packages/db/src/schema-contract.ts")>();
  const { readFileSync } = await import("node:fs");
  const { resolve: resolvePath } = await import("node:path");
  // cwd is tests/ (the backend runner). The path is repeated because vi.mock is hoisted above OLD_FIXTURE.
  const fixture = resolvePath(process.cwd(), "fixtures/db/required-catalog-0024.json");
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

describe("the build before the Entry QR display grants stays Ready after they are applied, and the earlier history is kept (real PostgreSQL 17)", () => {
  const name = `r39x_l5c_old_${randomUUID().replaceAll("-", "")}`;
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

  // Synthetic history before the grants: a confirmed Entry Order with two Tickets, one of them checked in.
  async function writeHistory(): Promise<void> {
    const profile = await insert("business_profiles", {
      auth_subject: "00000000-0000-4000-8000-0000005c0001",
    });
    const staff = await insert("business_profiles", {
      auth_subject: "00000000-0000-4000-8000-0000005c0002",
    });
    const assignment = await insert("role_assignments", {
      profile_id: staff,
      role: "STAFF",
      state: "ACTIVE",
    });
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
      purchase_cause_key: "00000000-0000-4000-8000-0000005c0003",
      customer_profile_id: profile,
      purpose: "ENTRY_TICKET_PURCHASE",
      state: "CONFIRMED",
      currency: "JPY",
      total_amount: 2000,
      confirmed_at: "2030-01-01T01:00:00Z",
    });
    const item = await insert("order_items", {
      order_id: order,
      purpose: "ENTRY_TICKET_PURCHASE",
      line_no: 1,
      quantity: 2,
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
      quantity: 2,
      state: "COMMITTED",
      committed_at: "2030-01-01T01:00:00Z",
    });
    for (const [ordinal, state] of [
      [1, "VALID"],
      [2, "USED"],
    ] as const) {
      const ticket = await insert("entry_tickets", {
        order_id: order,
        order_item_id: item,
        order_purpose: "ENTRY_TICKET_PURCHASE",
        owner_profile_id: profile,
        issuance_ordinal: ordinal,
        state,
      });
      await insert("qr_tokens", {
        format_version: "r39x1",
        purpose: "ENTRY",
        entry_ticket_id: ticket,
        lifecycle_state: "ACTIVE",
        lookup_digest: Buffer.alloc(32, ordinal),
        protected_token_material: Buffer.alloc(61, ordinal),
        protection_key_version: 1,
      });
      if (state === "USED")
        await insert("entry_checkins", {
          entry_ticket_id: ticket,
          staff_profile_id: staff,
          staff_role_assignment_id: assignment,
        });
    }
    await insert("consistency_review_cases", {
      dedupe_key: "synthetic-l1-5c-old-build-case",
      reason_code: "PAY_CONFIRMATION_INCONSISTENT",
      order_id: order,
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
    const next = names.indexOf(OWNER_TICKET_QR_MIGRATION_FILE);
    const oldNames = next < 0 ? names : names.slice(0, next);
    if (oldNames.length < 23) throw new Error("the old build must hold the migrations up to 0025");
    oldVersions = oldNames.map((file) => file.slice(0, -4));
    const copySet = async (prefix: string, files: readonly string[]) => {
      const root = await mkdtemp(join(tmpdir(), prefix));
      const dir = join(root, "packages/db/migrations");
      await mkdir(dir, { recursive: true });
      for (const file of files) await copyFile(join(REPO_MIGRATIONS, file), join(dir, file));
      return root;
    };
    oldRoot = await copySet("r39x-l5c-old-", oldNames);
    // The next release brings the grants and nothing after it. Until the file exists the second case fails.
    if (next >= 0) {
      nextVersion = names[next]?.slice(0, -4);
      nextRoot = await copySet("r39x-l5c-next-", names.slice(0, next + 1));
    }
    setup = new Client({ connectionString: url });
    await setup.connect();
    await expectUtcReadCommitted(setup);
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
    "TC-INF-HLT-006-032 INF-HLT-006 the fixed fixture of the build before the Entry QR display grants is exactly a database of the migrations before them, and that build is Ready on it",
    async () => {
      expect(await journal()).toEqual(oldVersions);
      expect(oldVersions).not.toContain(OWNER_TICKET_QR_MIGRATION_FILE.slice(0, -4));
      const tuples = Object.values(requiredCatalog as Record<string, unknown[][]>).flat();
      expect(tuples.length, OLD_FIXTURE).toBeGreaterThan(0);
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
    "TC-INF-HLT-006-032 INF-HLT-006 INF-RBK-002 after the real Entry QR display grants are applied the history is kept row for row, no table is added, and the old build stays Ready for the setup, API and Reconciliation identities",
    async () => {
      expect(nextRoot, `migration ${OWNER_TICKET_QR_MIGRATION_FILE} exists`).toBeDefined();
      await writeHistory();
      const oldTables = await appTables();
      const before = await history(oldTables);
      for (const table of ["entry_tickets", "qr_tokens", "consistency_review_cases", "orders"])
        expect(before[table]?.length, `${table} history rows`).toBeGreaterThan(0);
      const probes = Object.keys(OWNER_TICKET_QR_SELECT_COLUMNS).flatMap((table) =>
        (["SELECT", "INSERT"] as const).flatMap((privilege) =>
          ownerTicketQrColumns(table, privilege).map(
            (column) => [table, column, privilege] as const,
          ),
        ),
      );
      expect(probes).toHaveLength(14);
      const apiHas = async (table: string, column: string, privilege: string) =>
        (
          await setup.query(
            "SELECT has_column_privilege('app_api_runtime', $1, $2, $3) AS allowed",
            [`app.${table}`, column, privilege],
          )
        ).rows[0].allowed as boolean;
      const all = async () => Promise.all(probes.map(([t, c, p]) => apiHas(t, c, p)));
      expect(await all()).toEqual(probes.map(() => false));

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
      expect(await history(oldTables)).toEqual(before);
      expect(await appTables()).toEqual(oldTables);
      expect(catalogSatisfies(await liveCatalog(), requiredCatalog, "exact")).toBe(true);
      expect(await all()).toEqual(probes.map(() => true));
      expect(await apiHas("qr_tokens", "id", "SELECT")).toBe(false);
      expect(await apiHas("qr_tokens", "karaoke_ticket_id", "INSERT")).toBe(false);

      const pool = new Pool({ connectionString: url, max: 1, options: READINESS_OPTIONS });
      const events: LogEvent[] = [];
      observeDatabase(pool, { log: (event) => events.push(event) });
      try {
        expect(await oldBuildReadiness(pool)).toEqual({ ready: true, failures: [] });
        expect(readinessFailures(events)).toEqual([]);
      } finally {
        await pool.end();
      }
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
