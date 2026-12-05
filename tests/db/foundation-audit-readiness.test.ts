import { readFile } from "node:fs/promises";
import type { LogEvent } from "@off-r39x/observability";
import { Pool } from "pg";
import { expect, it } from "vitest";
import {
  checkReadiness,
  computeMigrationSetHash,
  createDatabase,
} from "../../packages/db/src/index.ts";
import { observeDatabase } from "../../packages/db/src/observability.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";

it("TC-DB-AUDIT-001 records fixed readiness failure names", async () => {
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const events: LogEvent[] = [];
  observeDatabase(pool, { log: (event) => events.push(event) });
  try {
    const result = await checkReadiness(pool, {
      environment: "test",
      environmentMarkerSetting: "r39x.environment",
    });
    expect(result.failures).toContain("directory_mapping_unconfirmed");
    expect(events).toContainEqual(
      // SPEC-160 v2.8.0 OBS-SEC-013 (a revision of this case, not an adaptation to the implementation): the item is
      // the error_code of a security item, no longer a query_name.
      expect.objectContaining({
        event_name: "security.fail_closed.triggered",
        control_category: "security_configuration",
        operation_id: "READINESS.SECURITY_CONFIGURATION",
        error_code: "READINESS_DIRECTORY_MAPPING_UNCONFIRMED",
      }),
    );
  } finally {
    await pool.end();
  }
  events.length = 0;
  const unavailable = await checkReadiness(pool, {
    environment: "test",
    environmentMarkerSetting: "r39x.environment",
  });
  expect(unavailable.failures).toContain("database_unavailable");
  expect(events).toContainEqual(
    expect.objectContaining({
      event_name: "db.availability.failed",
      query_name: "readiness.database_unavailable",
    }),
  );
});

it("TC-DB-AUDIT-001 detects missing and altered release schema, constraints and indexes even with an intact journal", async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("Real PG17 required");
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1 });
  const client = await pool.connect();
  try {
    await prepareFoundationDatabase(client);
    await installSyntheticDirectory(client);
    await client.query("SET r39x.environment='test'");
  } finally {
    client.release();
  }
  const expected = {
    environment: "test",
    environmentMarkerSetting: "r39x.environment",
    migrationSetHash: await computeMigrationSetHash(),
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
  try {
    expect(await checkReadiness(pool, expected)).toEqual({ ready: true, failures: [] });
    for (const injection of [
      "ALTER TABLE app.business_profiles DROP CONSTRAINT uq_business_profiles_auth_subject",
      "ALTER TABLE app.business_profiles DROP CONSTRAINT ck_business_profiles_display_name; ALTER TABLE app.business_profiles ADD CONSTRAINT ck_business_profiles_display_name CHECK (true)",
      "ALTER TABLE app.role_assignments DROP CONSTRAINT fk_role_assignments_profile",
      "DROP INDEX app.ux_role_assignments_profile_role_active",
      "DROP INDEX app.ux_role_assignments_profile_role_active; CREATE INDEX ux_role_assignments_profile_role_active ON app.role_assignments(profile_id,role)",
      "ALTER TABLE app.business_profiles ALTER COLUMN auth_subject DROP NOT NULL",
      "ALTER TABLE app.business_profiles ALTER COLUMN created_at DROP DEFAULT",
      "ALTER TABLE app.role_assignments RENAME TO missing_role_assignments",
      "ALTER SCHEMA app RENAME TO missing_app",
      // CASCADE: from migration 0004 the Karaoke exclusion constraint depends on btree_gist, so a plain DROP is refused (2BP01).
      "DROP EXTENSION btree_gist CASCADE",
      "ALTER TABLE synthetic_provider.identities DROP CONSTRAINT identities_pkey",
      "ALTER TABLE synthetic_provider.identities ALTER COLUMN verified DROP NOT NULL",
      "CREATE OR REPLACE VIEW auth_read.identity_directory WITH (security_barrier=true) AS SELECT subject AS auth_subject,current_email AS email,NOT verified AS email_verified FROM synthetic_provider.identities",
    ]) {
      // A single real backend connection; every fault is reverted without modifying migration sources/journal.
      await pool.query("BEGIN");
      try {
        await pool.query(injection);
        const readiness = await checkReadiness(pool, expected);
        expect(readiness.ready, injection).toBe(false);
        // The extension check itself must notice the missing extension, not only the contract diff that CASCADE causes.
        if (injection.startsWith("DROP EXTENSION btree_gist")) {
          expect(readiness.failures, injection).toContain("extensions");
        }
      } finally {
        await pool.query("ROLLBACK");
      }
      expect((await checkReadiness(pool, expected)).ready, injection).toBe(true);
    }
    // Provider-owned table names may be SQL keywords (e.g. neon_auth."user").
    // Do not guess quoting from an ASCII identifier regex.
    await pool.query("BEGIN");
    try {
      await pool.query('ALTER TABLE synthetic_provider.identities RENAME TO "user"');
      expect(
        await checkReadiness(pool, {
          ...expected,
          directoryMapping: { ...expected.directoryMapping, table: "user" },
        }),
      ).toEqual({ ready: true, failures: [] });
    } finally {
      await pool.query("ROLLBACK");
    }
    // Readiness must inspect catalog metadata without granting Recon access to
    // the auth Directory's rows. Exercise both least-privilege worker identities.
    const ca = await readFile(process.env.TEST_DATABASE_CA as string, "utf8");
    for (const [service, role] of [
      ["api", "app_api_runtime"],
      ["email-worker", "app_email_runtime"],
      ["reconciliation-worker", "app_reconciliation_runtime"],
    ] as const) {
      const url = new URL(process.env.TEST_DATABASE_URL);
      url.username = role;
      url.password = "";
      url.search = "";
      const events: LogEvent[] = [];
      const runtime = createDatabase({
        connectionString: url.href,
        environment: "test",
        service,
        ca,
        logger: { log: (event) => events.push(event) },
      });
      try {
        await runtime.pool.query("SET r39x.environment='test'");
        expect(await checkReadiness(runtime.pool, expected), service).toEqual({
          ready: true,
          failures: [],
        });
        const { migrationSetHash: _migrationSetHash, ...withoutHash } = expected;
        expect((await checkReadiness(runtime.pool, withoutHash)).ready).toBe(false);
        // OBS-SEC-013 / SPEC-160 section 22.3: a missing release migration hash is an "other" item, so it is
        // health.readiness.failed with its READINESS_* error_code (it was a security.fail_closed.triggered event).
        expect(events, service).toContainEqual(
          expect.objectContaining({
            event_name: "health.readiness.failed",
            error_code: "READINESS_RELEASE_MIGRATION_HASH_MISSING",
          }),
        );
        if (service === "reconciliation-worker")
          await expect(
            runtime.pool.query("SELECT auth_subject FROM auth_read.identity_directory"),
          ).rejects.toMatchObject({ code: "42501" });
      } finally {
        await runtime.close();
      }
    }
  } finally {
    await pool.end();
  }
});
