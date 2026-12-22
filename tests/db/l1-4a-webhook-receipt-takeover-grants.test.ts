import { copyFile, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, runMigrations } from "../../packages/db/src/index.ts";
import { catalogSatisfies } from "../../packages/db/src/readiness.ts";
import { catalogQuery } from "../../packages/db/src/schema-contract.ts";
import { liveColumns } from "../harness/db/checkout-runtime-grants.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { aclSnapshot } from "../harness/db/order-runtime-grants.ts";
import {
  columnAclEntries,
  RUNTIME_ROLE_SERVICES,
  tableAcl,
} from "../harness/db/purchase-runtime-grants.ts";
import {
  expectedWebhookColumnAcl,
  expectWebhookRuntimePoolBehavior,
  WEBHOOK_GRANTS_0016,
  WEBHOOK_GRANTS_0017,
  WEBHOOK_RECEIPTS,
  webhookPrivilegeMismatches,
} from "../harness/db/webhook-receipt-runtime-grants.ts";

// PR-L1-4a (TC-SEC-DB-001-015): migration 0017 adds, for app_api_runtime only, SELECT (updated_at) and UPDATE (updated_at)
// on app.webhook_receipts: what the takeover of a stale RECEIVED Receipt needs (SPEC-110 section 32 step 9, decided by
// PR #158: the conditional UPDATE of updated_at with RETURNING updated_at; "the Business API's SELECT / INSERT / UPDATE" of
// SPEC-180 section 22.2) and the updated_at that the resolve returns for the finalisation of step 16. SEC-DB-001..003,
// SPEC-100 section 22 / section 53 / section 57. With an UPDATE privilege on one column PostgreSQL lets the role take row
// locks on the table; no other column becomes writable, so the processing state, the digest and the snapshot still cannot
// be changed by this role (the state transitions of PR-L1-4b get their own migration).
// Real PostgreSQL 17 (TST-GEN-004, TST-DB-001, DEV-TST-003). The expected sets are the hand-written constants of
// tests/harness/db/webhook-receipt-runtime-grants.ts, never read from the live database or from the migration file. All
// data is synthetic.
//
// The database is first built from a temporary copy of the migrations up to 0016 (the ACLs are snapshotted), then the
// 0017 file is applied from a second temporary copy with the production runner. Later migrations are ignored, so a
// migration that grants more later does not change what this file checks. The catalog after 0017 is compared with the
// 0010 fixture (fixtures/db/required-catalog-0010.json): 0011-0017 are GRANT-only and schema-contract.json records no ACL.

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

const REPO_MIGRATIONS = resolve(process.cwd(), "../packages/db/migrations");
const PREVIOUS_VERSION = "0016_webhook_receipt_grants";
const CATALOG_0010 = resolve(process.cwd(), "fixtures/db/required-catalog-0010.json");
const API = "app_api_runtime";
const DIGEST = Buffer.alloc(32, 9);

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
  const root = await mkdtemp(join(tmpdir(), "r39x-l14a-takeover-grants-"));
  roots.push(root);
  const dir = join(root, "packages/db/migrations");
  await mkdir(dir, { recursive: true });
  for (const file of names.slice(0, last + 1))
    await copyFile(join(REPO_MIGRATIONS, file), join(dir, file));
  return root;
}

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  expect((await admin.query("SHOW TimeZone")).rows[0].TimeZone).toBe("UTC");
  expect((await admin.query("SHOW transaction_isolation")).rows[0].transaction_isolation).toBe(
    "read committed",
  );
  // The database as the build before 0017 leaves it (migrations up to 0016), then 0017 with the production runner.
  const previousRoot = await migrationsThrough("0016_");
  await inCwd(previousRoot, () => prepareFoundationDatabase(admin));
  await installSyntheticDirectory(admin);
  outsideBefore = await aclSnapshot(admin, [WEBHOOK_RECEIPTS]);
  aclBefore = await columnAclEntries(admin, [WEBHOOK_RECEIPTS]);
  // 0017 is applied when it exists; until then the cases below fail on the missing privileges.
  const hasGrant = (await readdir(REPO_MIGRATIONS)).some((file) => file.startsWith("0017_"));
  if (hasGrant) {
    const nextRoot = await migrationsThrough("0017_");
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
  outsideAfter = await aclSnapshot(admin, [WEBHOOK_RECEIPTS]);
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
  expect(grantFile?.startsWith("0017_"), "migration 0017_*.sql exists (PR-L1-4a)").toBe(true);

const refused = (pool: Pool, statement: string) =>
  expect(pool.query(statement), statement).rejects.toMatchObject({ code: "42501" });

const countRows = async (table: string): Promise<number> =>
  Number((await admin.query(`SELECT count(*) AS n FROM app.${table}`)).rows[0].n);

const RESOLVE_INSERT = `INSERT INTO app.webhook_receipts
  (stripe_event_id, event_type, stripe_object_id, stripe_account_id, livemode, processing_state, payload_sha256, canonical_snapshot)
  VALUES ($1, 'checkout.session.completed', 'cs_test_synthetic4a0017', NULL, false, 'RECEIVED', $2, $3::jsonb)
  ON CONFLICT (stripe_event_id) DO NOTHING RETURNING processing_state, updated_at`;
// SPEC-110 section 32 step 9, word for word, with the RETURNING the repository adds.
const TAKEOVER = `UPDATE app.webhook_receipts
   SET updated_at = transaction_timestamp()
 WHERE stripe_event_id = $1
   AND processing_state = 'RECEIVED'
   AND updated_at <= transaction_timestamp() - interval '8 seconds'
 RETURNING updated_at`;

// ---- TC-SEC-DB-001-015 --------------------------------------------------------------------------

describe("TC-SEC-DB-001-015 migration 0017 adds for app_api_runtime exactly SELECT (updated_at) and UPDATE (updated_at) on webhook_receipts, the privileges of the takeover of a stale RECEIVED Receipt (SPEC-110 section 32 step 9, SEC-DB-001..003, SPEC-100 §22 / §53 / §57, SPEC-180 §22.2, real PostgreSQL 17)", () => {
  it("TC-SEC-DB-001-015 the 0017 file is two column-level GRANT statements on updated_at to app_api_runtime only (SELECT and UPDATE on webhook_receipts) and follows 0016 in the journal", async () => {
    expectGrantFile();
    const files = (await readdir(REPO_MIGRATIONS)).filter((file) => file.endsWith(".sql")).sort();
    const grant = files.findIndex((name) => name.startsWith("0017_"));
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
    expect(statements).toEqual([
      "GRANT SELECT (updated_at) ON app.webhook_receipts TO app_api_runtime",
      "GRANT UPDATE (updated_at) ON app.webhook_receipts TO app_api_runtime",
    ]);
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
      /processing_state|processed_at|last_error_code|payload_sha256|canonical_snapshot/,
      /consistency_review_cases|notification_requests|checkout_attempts|payment_bindings|refund_records|orders\b/,
    ])
      expect(body, String(forbidden)).not.toMatch(forbidden);
  });

  it("TC-SEC-DB-001-015 the live privileges equal the plan on webhook_receipts (no difference): SELECT of stripe_event_id, processing_state and updated_at, the eight INSERT columns of 0016 and UPDATE of updated_at only for app_api_runtime, no table-level privilege for anybody, the other three roles and PUBLIC hold nothing, no grant option and no sequence privilege", async () => {
    expectGrantFile();
    const live = (await liveColumns(admin, WEBHOOK_RECEIPTS)).map((row) => row.column);
    for (const column of [
      ...WEBHOOK_GRANTS_0017.select,
      ...WEBHOOK_GRANTS_0017.insert,
      ...WEBHOOK_GRANTS_0017.update,
    ])
      expect(live, `${WEBHOOK_RECEIPTS}.${column}`).toContain(column);
    expect(WEBHOOK_GRANTS_0017.select).toEqual([
      "stripe_event_id",
      "processing_state",
      "updated_at",
    ]);
    expect(WEBHOOK_GRANTS_0017.insert).toEqual(WEBHOOK_GRANTS_0016.insert);
    expect(WEBHOOK_GRANTS_0017.update).toEqual(["updated_at"]);
    expect(await webhookPrivilegeMismatches(admin, WEBHOOK_GRANTS_0017)).toEqual([]);
    expect(await columnAclEntries(admin, [WEBHOOK_RECEIPTS])).toEqual(
      expectedWebhookColumnAcl(WEBHOOK_GRANTS_0017),
    );
    const acl = await tableAcl(admin, WEBHOOK_RECEIPTS);
    expect(acl.ownerPresent, "owner").toBe(true);
    expect(acl.others).toEqual([]);
    const sequence = (
      await admin.query("SELECT pg_get_serial_sequence('app.webhook_receipts', 'id') AS name")
    ).rows[0].name as string;
    expect(sequence).toBeTruthy();
    for (const [role] of RUNTIME_ROLE_SERVICES)
      expect(
        (
          await admin.query(
            "SELECT has_sequence_privilege($1, $2, 'USAGE,SELECT,UPDATE') AS allowed",
            [role, sequence],
          )
        ).rows[0].allowed,
        `${role} ${sequence}`,
      ).toBe(false);
  });

  it("TC-SEC-DB-001-015 0017 adds exactly two column ACL entries to the ten of 0016 (updated_at SELECT and UPDATE for app_api_runtime), no other table, column or sequence ACL changed, and the catalog after 0017 equals the 0010 required catalog exactly (0017 holds no DDL)", async () => {
    expectGrantFile();
    expect(outsideBefore.length, "the snapshot is not vacuous").toBeGreaterThan(0);
    expect(outsideAfter).toEqual(outsideBefore);
    expect(aclBefore).toEqual(expectedWebhookColumnAcl(WEBHOOK_GRANTS_0016));
    const aclAfter = await columnAclEntries(admin, [WEBHOOK_RECEIPTS]);
    expect(aclAfter.filter((entry) => !aclBefore.includes(entry)).sort()).toEqual([
      "webhook_receipts.updated_at:app_api_runtime:SELECT:false",
      "webhook_receipts.updated_at:app_api_runtime:UPDATE:false",
    ]);
    expect(aclBefore.filter((entry) => !aclAfter.includes(entry))).toEqual([]);
    expect(aclAfter).toHaveLength(12);
    const catalog = (await admin.query(catalogQuery)).rows[0].catalog;
    const catalog0010 = JSON.parse(await readFile(CATALOG_0010, "utf8"));
    expect(catalogSatisfies(catalog, catalog0010, "exact")).toBe(true);
  });

  it("TC-SEC-DB-001-015 over the runtime TLS pool the statements of the intake pass: the resolve returns updated_at, and the takeover statement of step 9 updates no row on a fresh RECEIVED Receipt, one row on a stale one (returning the new updated_at), and no row on a stale Receipt in another state; a rollback leaves nothing", async () => {
    expectGrantFile();
    const pool = poolOf(API);
    const before = await countRows(WEBHOOK_RECEIPTS);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      try {
        const id = "evt_synthetic_4a_0017_0001";
        const snapshot = JSON.stringify({ event_id: id });
        const first = await client.query(RESOLVE_INSERT, [id, DIGEST, snapshot]);
        expect(first.rows).toHaveLength(1);
        expect(first.rows[0]?.processing_state).toBe("RECEIVED");
        expect(first.rows[0]?.updated_at).toBeDefined();
        const read = await client.query(
          "SELECT processing_state, updated_at FROM app.webhook_receipts WHERE stripe_event_id = $1",
          [id],
        );
        expect(read.rows).toHaveLength(1);
        // Same transaction: transaction_timestamp() equals the creation time, so the Receipt is not stale.
        expect((await client.query(TAKEOVER, [id])).rows).toEqual([]);
        await client.query("SAVEPOINT aged");
        await client.query(
          "UPDATE app.webhook_receipts SET updated_at = transaction_timestamp() - interval '9 seconds' WHERE stripe_event_id = $1",
          [id],
        );
        const taken = await client.query(TAKEOVER, [id]);
        expect(taken.rows).toHaveLength(1);
        expect(taken.rows[0]?.updated_at).toBeDefined();
        await client.query("ROLLBACK TO SAVEPOINT aged");
      } finally {
        await client.query("ROLLBACK");
      }
    } finally {
      client.release();
    }
    expect(await countRows(WEBHOOK_RECEIPTS)).toBe(before);

    // This role cannot change the state, so a stale Receipt in another state is written by the administrator.
    const id = "evt_synthetic_4a_0017_0002";
    await admin.query(
      `INSERT INTO app.webhook_receipts
         (stripe_event_id, event_type, stripe_object_id, stripe_account_id, livemode, processing_state, payload_sha256,
          canonical_snapshot, updated_at)
       VALUES ($1, 'checkout.session.completed', NULL, NULL, false, 'PROCESSED', $2, '{}'::jsonb,
               clock_timestamp() - interval '1 hour')`,
      [id, DIGEST],
    );
    const stateBefore = (
      await admin.query(
        "SELECT to_jsonb(r) AS row FROM app.webhook_receipts r WHERE stripe_event_id = $1",
        [id],
      )
    ).rows;
    expect((await pool.query(TAKEOVER, [id])).rows).toEqual([]);
    expect(
      (
        await admin.query(
          "SELECT to_jsonb(r) AS row FROM app.webhook_receipts r WHERE stripe_event_id = $1",
          [id],
        )
      ).rows,
    ).toEqual(stateBefore);
  });

  it("TC-SEC-DB-001-015 app_api_runtime is still refused with 42501: SELECT * and each column that is not granted (id, event_type, stripe_object_id, stripe_account_id, livemode, payload_sha256, canonical_snapshot, received_at, processed_at, last_error_code), UPDATE of every column but updated_at (processing_state, processed_at and last_error_code included), an UPDATE that sets updated_at together with processing_state, an INSERT naming updated_at, DELETE and TRUNCATE; the row locks now pass, because a column holds UPDATE", async () => {
    expectGrantFile();
    const pool = poolOf(API);
    const before = await countRows(WEBHOOK_RECEIPTS);
    await expectWebhookRuntimePoolBehavior((role) => poolOf(role), admin, WEBHOOK_GRANTS_0017);
    for (const column of [
      "id",
      "event_type",
      "stripe_object_id",
      "stripe_account_id",
      "livemode",
      "payload_sha256",
      "canonical_snapshot",
      "received_at",
      "processed_at",
      "last_error_code",
    ])
      await refused(pool, `SELECT ${column} FROM app.${WEBHOOK_RECEIPTS}`);
    for (const column of [
      "processing_state",
      "processed_at",
      "last_error_code",
      "payload_sha256",
      "canonical_snapshot",
      "stripe_event_id",
      "received_at",
    ])
      await refused(pool, `UPDATE app.${WEBHOOK_RECEIPTS} SET ${column} = ${column} WHERE false`);
    await refused(
      pool,
      `UPDATE app.${WEBHOOK_RECEIPTS} SET updated_at = now(), processing_state = 'PROCESSED' WHERE false`,
    );
    await refused(
      pool,
      `INSERT INTO app.${WEBHOOK_RECEIPTS} (${[...WEBHOOK_GRANTS_0017.insert, "updated_at"].join(", ")}) VALUES (${[...WEBHOOK_GRANTS_0017.insert, "updated_at"].map(() => "NULL").join(", ")})`,
    );
    for (const clause of ["FOR UPDATE", "FOR NO KEY UPDATE", "FOR SHARE", "FOR KEY SHARE"])
      await expect(
        pool.query(`SELECT stripe_event_id FROM app.${WEBHOOK_RECEIPTS} WHERE false ${clause}`),
        clause,
      ).resolves.toBeDefined();
    expect(await countRows(WEBHOOK_RECEIPTS)).toBe(before);
  });

  it("TC-SEC-DB-001-015 app_email_runtime and app_reconciliation_runtime are still refused every statement on webhook_receipts, updated_at and the row locks included", async () => {
    expectGrantFile();
    for (const role of ["app_email_runtime", "app_reconciliation_runtime"]) {
      const pool = poolOf(role);
      for (const statement of [
        `SELECT updated_at FROM app.${WEBHOOK_RECEIPTS}`,
        `UPDATE app.${WEBHOOK_RECEIPTS} SET updated_at = updated_at WHERE false`,
        `UPDATE app.${WEBHOOK_RECEIPTS} SET updated_at = transaction_timestamp() WHERE false`,
        `SELECT stripe_event_id FROM app.${WEBHOOK_RECEIPTS} WHERE false FOR UPDATE`,
        `DELETE FROM app.${WEBHOOK_RECEIPTS} WHERE false`,
        `TRUNCATE app.${WEBHOOK_RECEIPTS}`,
      ])
        await expect(pool.query(statement), `${role}: ${statement}`).rejects.toMatchObject({
          code: "42501",
        });
    }
  });
});
