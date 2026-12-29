import { randomUUID } from "node:crypto";
import { readdir, readFile, rm } from "node:fs/promises";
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
  copyMigrationSet,
  EVENT_NAME_CHECK,
  EVENT_NAME_MIGRATION_FILE,
  eventNameMigrationIndex,
  inCwd,
  REPO_MIGRATIONS,
} from "../harness/db/event-name-migration.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { readinessFailures } from "../harness/db/readiness-events.ts";
import { testSessionOptions } from "../harness/db/session-options.ts";

// SPEC-180 INF-HLT-006, UCR-030-008 (TC-INF-HLT-006-028): the build released before the Event name migration
// (NNNN_event_name_single_line.sql) bundles every migration before that file and the required catalog of that time.
// The migration only adds the named CHECK ck_events_name_single_line of SPEC-100 section 13.1, validated, to the existing
// table app.events: no required table, column, constraint, index or sequence changes (ck_events_name included), which
// INF-HLT-006 item 4 accepts when the journal is ahead of the bundled set (SPEC-170 section 22 item 9). Applying the real
// migration to the database of that build must leave it Ready for the setup, API and Reconciliation identities and keep
// every row written before (SPEC-170 section 22 item 8, INF-RBK-002), including Event names that the new CHECK accepts
// (inner spaces, a tab, U+0085, U+2028) and a line break in another Event text. Real PostgreSQL 17 (TST-GEN-004,
// TST-DB-001).
//
// The old build is reproduced without a production test hook: its migration set is a temporary copy of the repository
// migrations before the Event name file (readiness runs with that directory as cwd), and its required catalog is the
// current one without the new constraint row (catalogBeforeEventNameMigration). It is derived rather than a fixed
// fixture so that the scenario holds whichever other open migration numbered before it merges first; the first case
// proves that it equals a database migrated up to the file before exactly. A later migration that changes the schema
// contract breaks that equality, and its PR replaces the derivation with the fixed fixture of the build before this file. The next release applies the migrations up to that file only, from
// its own temporary copy. The file is found by its name after the number, not by the number "0025".

vi.mock("../../packages/db/src/schema-contract.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../packages/db/src/schema-contract.ts")>();
  const { catalogBeforeEventNameMigration } = await import("../harness/db/event-name-migration.ts");
  return {
    ...actual,
    requiredCatalog: catalogBeforeEventNameMigration(
      actual.requiredCatalog as unknown as Record<string, unknown[][]>,
    ),
  };
});

const sourceUrl = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!sourceUrl || !caPath)
  throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

const READINESS_OPTIONS = testSessionOptions(
  `-c timezone=UTC ${INTERVAL_STYLE_OPTION} -c lock_timeout=1000`,
);
const TIMEOUT = 90_000;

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

describe("the build before the Event name migration stays Ready after ck_events_name_single_line is added, and the earlier history is kept (real PostgreSQL 17)", () => {
  const name = `r39x_evtname_old_${randomUUID().replaceAll("-", "")}`;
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

  async function newConstraint(): Promise<[string, boolean][]> {
    return (
      await setup.query(
        `SELECT conname, convalidated FROM pg_constraint
          WHERE connamespace = 'app'::regnamespace AND conname = $1`,
        [EVENT_NAME_CHECK],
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
    const next = eventNameMigrationIndex(names);
    // The old build: every migration before the Event name file, whatever its number.
    const oldNames = next < 0 ? names : names.slice(0, next);
    // The guard names migrations released before this one (0023 grants only; 0024 adds the sale limit CHECKs, so the
    // derived old catalog includes them); it is not a claim that either is the last one.
    for (const released of [
      "0023_confirmation_review_grants.sql",
      "0024_sale_name_amount_limits.sql",
    ])
      if (!oldNames.includes(released))
        throw new Error(
          `the old build must hold ${released}, a migration released before this one`,
        );
    oldVersions = oldNames.map((file) => file.slice(0, -4));
    oldRoot = await copyMigrationSet("r39x-evtname-old-", oldNames);
    // The next release is the one that brings the Event name migration, and nothing after it. Until it exists the
    // second case fails.
    if (next >= 0) {
      nextVersion = names[next]?.slice(0, -4);
      nextRoot = await copyMigrationSet("r39x-evtname-next-", names.slice(0, next + 1));
    }
    setup = new Client({ connectionString: url });
    await setup.connect();
    await expectUtcReadCommitted(setup);
    // The database as the old build left it: only the migrations before the Event name file.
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
    "TC-INF-HLT-006-028 INF-HLT-006 the old build's required catalog (the current one without ck_events_name_single_line) is exactly a database of the migrations before the Event name file, and that build is Ready on it",
    async () => {
      expect(await journal()).toEqual(oldVersions);
      expect(oldVersions.some((version) => EVENT_NAME_MIGRATION_FILE.test(`${version}.sql`))).toBe(
        false,
      );
      expect(await newConstraint()).toEqual([]);
      const tuples = Object.values(requiredCatalog as Record<string, unknown[][]>).flat();
      expect(tuples.length).toBeGreaterThan(0);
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
    "TC-INF-HLT-006-028 INF-HLT-006 INF-RBK-002 after the real Event name migration is applied the earlier history is kept row for row, no table is added, the CHECK exists validated, and the old build stays Ready for the setup, API and Reconciliation identities",
    async () => {
      expect(nextRoot, "migration NNNN_event_name_single_line.sql exists").toBeDefined();
      // SPEC-170 section 22 item 8: history written before the migration (committed before it runs): Event names the
      // new CHECK accepts, and a line break in another Event text, which the rule does not cover.
      for (const [eventName, summary] of [
        ["合成イベント", "合成データ 概要\n二行目"],
        ["合成 イベント\t二\u0085三\u2028四", null],
        ["  合成イベント  ", "合成データ\r\n概要"],
      ])
        await setup.query("INSERT INTO app.events(name, summary) VALUES ($1, $2)", [
          eventName,
          summary,
        ]);
      const oldTables = await appTables();
      const before = await history(oldTables);
      expect(before.events?.length, "events history rows").toBe(3);

      // The next release applies the Event name migration (and nothing after it) with the production runner.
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
      // Every table keeps exactly its rows, ids and values; the migration adds no table.
      expect(await history(oldTables)).toEqual(before);
      expect(await appTables()).toEqual(oldTables);
      // The scenario is not vacuous: the migration really added the CHECK, validated, so the catalog is no longer the
      // old build's exactly (an exact comparison would make the old build Not Ready); it still contains it.
      expect(await newConstraint()).toEqual([[EVENT_NAME_CHECK, true]]);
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

      // The migration adds a CHECK only and changes no runtime privilege: the old build's runtime-privilege checks (no
      // DELETE, no DDL; INF-HLT-006 known constraint (d)) still pass for each runtime identity.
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
