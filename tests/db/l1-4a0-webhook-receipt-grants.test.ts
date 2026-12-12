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
  WEBHOOK_API_INSERT_COLUMNS,
  WEBHOOK_API_SELECT_COLUMNS,
  WEBHOOK_API_UPDATE_COLUMNS,
  WEBHOOK_RECEIPTS,
  WEBHOOK_UNGRANTED_INSERT_SAMPLE,
  WEBHOOK_UNGRANTED_SELECT_SAMPLE,
  webhookPrivilegeMismatches,
} from "../harness/db/webhook-receipt-runtime-grants.ts";

// PR-L1-4a-0 (TC-SEC-DB-001-014): migration 0016 gives app_api_runtime, and only it, the column privileges the Stripe
// Webhook intake needs on app.webhook_receipts (plan 20261212-l1-4a, step C3a and the approval of 2026-12-12 for W-4;
// SEC-DB-001..003, SPEC-100 §22 / §53 / §57, SPEC-180 §22.2, PAY-WHK-007):
//   SELECT (stripe_event_id, processing_state, updated_at)
//   INSERT (stripe_event_id, event_type, stripe_object_id, stripe_account_id, livemode, processing_state, payload_sha256,
//           canonical_snapshot)
//   UPDATE (updated_at)
// updated_at is granted for the conditional takeover of a stale RECEIVED Receipt that UCR proposal W-4 recommends; the
// takeover is not implemented in PR-L1-4a (it waits for the specification PR), only its privilege is part of 0016.
// Real PostgreSQL 17 (TST-GEN-004, TST-DB-001, DEV-TST-003). The expected sets are the hand-written constants of
// tests/harness/db/webhook-receipt-runtime-grants.ts, never read from the live database or from the migration file. All
// data is synthetic. A role guards which columns may be written, not their values: the CHECKs and the repository decide the
// values, so no case claims that the role protects a state.
//
// The database is first built from a temporary copy of the migrations up to 0015 (the ACLs are snapshotted), then the
// 0016 file is applied from a second temporary copy with the production runner. Later migrations are ignored, so a
// migration that grants more later does not change what this file checks. The catalog after 0016 is compared with the
// 0010 fixture (fixtures/db/required-catalog-0010.json): 0011-0016 are GRANT-only and schema-contract.json records no ACL.

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

const REPO_MIGRATIONS = resolve(process.cwd(), "../packages/db/migrations");
const PREVIOUS_VERSION = "0015_checkout_attempt_grants";
const CATALOG_0010 = resolve(process.cwd(), "fixtures/db/required-catalog-0010.json");
const API = "app_api_runtime";
const sorted = (values: readonly string[]) => [...values].sort();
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
  const root = await mkdtemp(join(tmpdir(), "r39x-l14a0-grants-"));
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
  // The database as the build before 0016 leaves it (migrations up to 0015), then 0016 with the production runner.
  const previousRoot = await migrationsThrough("0015_");
  await inCwd(previousRoot, () => prepareFoundationDatabase(admin));
  await installSyntheticDirectory(admin);
  outsideBefore = await aclSnapshot(admin, [WEBHOOK_RECEIPTS]);
  aclBefore = await columnAclEntries(admin, [WEBHOOK_RECEIPTS]);
  // 0016 is applied when it exists; until then the cases below fail on the missing privileges.
  const hasGrant = (await readdir(REPO_MIGRATIONS)).some((file) => file.startsWith("0016_"));
  if (hasGrant) {
    const nextRoot = await migrationsThrough("0016_");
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
  expect(grantFile?.startsWith("0016_"), "migration 0016_*.sql exists (PR-L1-4a-0)").toBe(true);

const refused = (pool: Pool, statement: string) =>
  expect(pool.query(statement), statement).rejects.toMatchObject({ code: "42501" });

const countRows = async (table: string): Promise<number> =>
  Number((await admin.query(`SELECT count(*) AS n FROM app.${table}`)).rows[0].n);

const RESOLVE_INSERT = `INSERT INTO app.webhook_receipts
  (stripe_event_id, event_type, stripe_object_id, stripe_account_id, livemode, processing_state, payload_sha256, canonical_snapshot)
  VALUES ($1, 'checkout.session.completed', 'cs_test_synthetic4a0001', NULL, false, 'RECEIVED', $2, $3::jsonb)
  ON CONFLICT (stripe_event_id) DO NOTHING RETURNING processing_state`;

// ---- TC-SEC-DB-001-014 --------------------------------------------------------------------------

describe("TC-SEC-DB-001-014 migration 0016 grants app_api_runtime exactly the webhook_receipts column privileges of the Stripe Webhook intake (SEC-DB-001..003, SPEC-100 §22 / §53 / §57, SPEC-180 §22.2, PAY-WHK-007, real PostgreSQL 17)", () => {
  it("TC-SEC-DB-001-014 the 0016 file is three column-level GRANT statements to app_api_runtime only (SELECT, INSERT and UPDATE on webhook_receipts) and follows 0015 in the journal", async () => {
    expectGrantFile();
    const files = (await readdir(REPO_MIGRATIONS)).filter((file) => file.endsWith(".sql")).sort();
    const grant = files.findIndex((name) => name.startsWith("0016_"));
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
      /consistency_review_cases|notification_requests|checkout_attempts|payment_bindings|refund_records|orders\b/,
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
      [`SELECT ${WEBHOOK_RECEIPTS}`]: sorted(["stripe_event_id", "processing_state", "updated_at"]),
      [`INSERT ${WEBHOOK_RECEIPTS}`]: sorted([
        "stripe_event_id",
        "event_type",
        "stripe_object_id",
        "stripe_account_id",
        "livemode",
        "processing_state",
        "payload_sha256",
        "canonical_snapshot",
      ]),
      [`UPDATE ${WEBHOOK_RECEIPTS}`]: ["updated_at"],
    });
  });

  it("TC-SEC-DB-001-014 the live privileges equal the plan on webhook_receipts (no difference): column-level SELECT, INSERT and UPDATE for app_api_runtime only, no table-level privilege for anybody, the other three roles and PUBLIC hold nothing, no grant option, no DELETE or TRUNCATE, and no sequence privilege", async () => {
    expectGrantFile();
    const live = (await liveColumns(admin, WEBHOOK_RECEIPTS)).map((row) => row.column);
    // Every column the plan names exists (a typo cannot make the comparison vacuous).
    for (const column of [
      ...WEBHOOK_API_SELECT_COLUMNS,
      ...WEBHOOK_API_INSERT_COLUMNS,
      ...WEBHOOK_API_UPDATE_COLUMNS,
      ...WEBHOOK_UNGRANTED_SELECT_SAMPLE,
      ...WEBHOOK_UNGRANTED_INSERT_SAMPLE,
    ])
      expect(live, `${WEBHOOK_RECEIPTS}.${column}`).toContain(column);
    expect(WEBHOOK_API_SELECT_COLUMNS).toHaveLength(3);
    expect(WEBHOOK_API_INSERT_COLUMNS).toHaveLength(8);
    expect(WEBHOOK_API_UPDATE_COLUMNS).toHaveLength(1);
    expect(await webhookPrivilegeMismatches(admin)).toEqual([]);
    expect(await columnAclEntries(admin, [WEBHOOK_RECEIPTS])).toEqual(expectedWebhookColumnAcl());
    expect(expectedWebhookColumnAcl()).toHaveLength(3 + 8 + 1);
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

  it("TC-SEC-DB-001-014 0016 adds exactly the 12 column ACL entries of the plan (before 0016 there were none on webhook_receipts), no other table, column or sequence ACL changed, and the catalog after 0016 equals the 0010 required catalog exactly (0016 holds no DDL)", async () => {
    expectGrantFile();
    expect(outsideBefore.length, "the snapshot is not vacuous").toBeGreaterThan(0);
    expect(outsideAfter).toEqual(outsideBefore);
    expect(aclBefore).toEqual([]);
    const aclAfter = await columnAclEntries(admin, [WEBHOOK_RECEIPTS]);
    expect(aclAfter).toEqual(expectedWebhookColumnAcl());
    expect(aclAfter).toHaveLength(12);
    const catalog = (await admin.query(catalogQuery)).rows[0].catalog;
    const catalog0010 = JSON.parse(await readFile(CATALOG_0010, "utf8"));
    expect(catalogSatisfies(catalog, catalog0010, "exact")).toBe(true);
  });

  it("TC-SEC-DB-001-014 over the runtime TLS pool the statements of the intake pass: INSERT ... ON CONFLICT (stripe_event_id) DO NOTHING RETURNING processing_state creates a row and then returns no row, the following SELECT reads the existing state, the conditional updated_at statement of UCR proposal W-4 and every row lock are accepted, and a rollback leaves nothing", async () => {
    expectGrantFile();
    const pool = poolOf(API);
    const before = await countRows(WEBHOOK_RECEIPTS);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      try {
        const snapshot = JSON.stringify({ event_id: "evt_synthetic_4a0_0001" });
        const first = await client.query(RESOLVE_INSERT, [
          "evt_synthetic_4a0_0001",
          DIGEST,
          snapshot,
        ]);
        expect(first.rows).toEqual([{ processing_state: "RECEIVED" }]);
        // The second delivery: ON CONFLICT DO NOTHING returns no row and does not fail with 23505.
        const second = await client.query(RESOLVE_INSERT, [
          "evt_synthetic_4a0_0001",
          DIGEST,
          snapshot,
        ]);
        expect(second.rows).toEqual([]);
        const read = await client.query(
          "SELECT processing_state FROM app.webhook_receipts WHERE stripe_event_id = $1",
          ["evt_synthetic_4a0_0001"],
        );
        expect(read.rows).toEqual([{ processing_state: "RECEIVED" }]);
        // W-4: the conditional update of updated_at (privilege only; the intake does not run it in PR-L1-4a).
        const takeover = await client.query(
          `UPDATE app.webhook_receipts SET updated_at = transaction_timestamp()
            WHERE stripe_event_id = $1 AND processing_state = 'RECEIVED'
              AND updated_at <= transaction_timestamp() - interval '8 seconds' RETURNING stripe_event_id`,
          ["evt_synthetic_4a0_0001"],
        );
        expect(takeover.rows, "a fresh row is not stale, so nothing is taken over").toEqual([]);
        for (const clause of ["FOR UPDATE", "FOR NO KEY UPDATE", "FOR SHARE", "FOR KEY SHARE"]) {
          const locked = await client.query(
            `SELECT stripe_event_id, processing_state, updated_at FROM app.webhook_receipts WHERE stripe_event_id = $1 ${clause}`,
            ["evt_synthetic_4a0_0001"],
          );
          expect(locked.rows, clause).toHaveLength(1);
        }
      } finally {
        await client.query("ROLLBACK");
      }
    } finally {
      client.release();
    }
    expect(await countRows(WEBHOOK_RECEIPTS)).toBe(before);
  });

  it("TC-SEC-DB-001-014 every other column and statement is refused to app_api_runtime with 42501: SELECT of every live column but the three granted (id, event_type, stripe_object_id, stripe_account_id, livemode, payload_sha256, canonical_snapshot, received_at, processed_at, last_error_code) and SELECT *, an INSERT naming any other column (processed_at, received_at, last_error_code, updated_at, id), UPDATE of every column but updated_at (processing_state included), DELETE and TRUNCATE", async () => {
    expectGrantFile();
    const pool = poolOf(API);
    const before = await countRows(WEBHOOK_RECEIPTS);
    await expectWebhookRuntimePoolBehavior((role) => poolOf(role), admin);
    for (const column of WEBHOOK_UNGRANTED_SELECT_SAMPLE)
      await refused(pool, `SELECT ${column} FROM app.${WEBHOOK_RECEIPTS}`);
    for (const column of WEBHOOK_UNGRANTED_INSERT_SAMPLE)
      await refused(
        pool,
        `INSERT INTO app.${WEBHOOK_RECEIPTS} (${[...WEBHOOK_API_INSERT_COLUMNS, column].join(", ")}) VALUES (${[...WEBHOOK_API_INSERT_COLUMNS, column].map(() => "NULL").join(", ")})`,
      );
    // The state moves by PR-L1-4b with its own grant: this role cannot change it, nor the digest or the snapshot.
    for (const column of [
      "processing_state",
      "processed_at",
      "last_error_code",
      "payload_sha256",
      "canonical_snapshot",
      "stripe_event_id",
    ])
      await refused(pool, `UPDATE app.${WEBHOOK_RECEIPTS} SET ${column} = ${column} WHERE false`);
    await refused(
      pool,
      `UPDATE app.${WEBHOOK_RECEIPTS} SET updated_at = now(), processing_state = 'PROCESSED' WHERE false`,
    );
    expect(await countRows(WEBHOOK_RECEIPTS)).toBe(before);
  });

  it("TC-SEC-DB-001-014 app_email_runtime and app_reconciliation_runtime are refused every statement on webhook_receipts, including the columns granted to app_api_runtime and every row lock", async () => {
    expectGrantFile();
    for (const role of ["app_email_runtime", "app_reconciliation_runtime"]) {
      const pool = poolOf(role);
      for (const column of ["stripe_event_id", "processing_state", "updated_at"])
        for (const statement of [
          `SELECT ${column} FROM app.${WEBHOOK_RECEIPTS}`,
          `SELECT * FROM app.${WEBHOOK_RECEIPTS}`,
          `INSERT INTO app.${WEBHOOK_RECEIPTS} (${column}) VALUES (NULL)`,
          `UPDATE app.${WEBHOOK_RECEIPTS} SET ${column} = ${column} WHERE false`,
          `DELETE FROM app.${WEBHOOK_RECEIPTS} WHERE false`,
          `TRUNCATE app.${WEBHOOK_RECEIPTS}`,
          `SELECT ${column} FROM app.${WEBHOOK_RECEIPTS} FOR UPDATE`,
        ])
          await expect(pool.query(statement), `${role}: ${statement}`).rejects.toMatchObject({
            code: "42501",
          });
    }
  });
});
