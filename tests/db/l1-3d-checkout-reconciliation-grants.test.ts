import { copyFile, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, runMigrations, transaction } from "../../packages/db/src/index.ts";
import { catalogSatisfies } from "../../packages/db/src/readiness.ts";
import { catalogQuery } from "../../packages/db/src/schema-contract.ts";
import { type PreparedOrder, seedPreparedOrder } from "../harness/db/checkout-attempt-fixtures.ts";
import { seedReconAttempt } from "../harness/db/checkout-reconciliation-fixtures.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { aclSnapshot } from "../harness/db/order-runtime-grants.ts";
import { RUNTIME_ROLE_SERVICES } from "../harness/db/purchase-runtime-grants.ts";
import {
  expectedReconCaseAclSnapshotAdditions,
  expectReconciliationPoolBehavior,
  RECON_0019_ALLOWED_EXTRA_ACL_ENTRIES,
  RECON_CASE_ACL_ENTRY_COUNT,
  RECON_CASE_INSERT_COLUMNS,
  RECON_CASE_MIGRATION_FILE,
  RECON_CASE_SELECT_COLUMNS,
  RECON_CASES,
  RECON_GRANTS_AFTER_0019,
  RECON_MIGRATION_FILE,
  RECON_TABLES_AFTER_0019,
  RECONCILIATION_ROLE,
  type ReconGrants,
  reconPrivilegeMismatches,
} from "../harness/db/reconciliation-runtime-grants.ts";

// PR-L1-3d (TC-SEC-DB-001-017): migration 0019 gives app_reconciliation_runtime, and only it, the privileges the Checkout reconciliation needs on
// the Consistency Review Case table (REL-REC-020: the unresolved-Case check, the epoch count, the INSERT of the Case with its two target foreign
// keys and its `{condition, provider_status}` details, the re-select after a 23505), and nothing that lets it resolve, change or delete a Case
// (SEC-DB-001..003, SPEC-180 section 22.4, SPEC-100 section 43 / section 53 / section 57, REL-REC-008, REL-REC-020, DB-FK-004, SPEC-170 section 50
// item 10). Plan: ref/planning/20261216-l1-3d-reconcile-checkout-attempt.md (C2: migration). The expected sets are the hand-written constants of
// tests/harness/db/reconciliation-runtime-grants.ts (RECON_CASE_*), never read from the live database or from the migration file.
//
// What happens to TC-SEC-DB-001-016: it builds its database from the migrations up to and including the 0018 file only ("later migrations are
// ignored", so a later grant does not change what it checks) and therefore stays valid and unchanged after 0019. The privileges of the role as a
// whole after both migrations are RECON_GRANTS_AFTER_0019 of the same harness (the 0018 maps plus the Case table); this file checks them over the
// nine tables. Likewise the grant tests of the other roles (l1-2e2a, l2-1d, l1-3b0, l1-4a*) are pinned at their own migration, and
// l1-2e2-order-release-repository grants and revokes only the privileges app_reconciliation_runtime lacks, so 0019 does not affect them.
//
// Real PostgreSQL 17 (TST-GEN-004, TST-DB-001, DEV-TST-003). The database is built from a temporary copy of every migration before the 0019 file
// (the ACLs are snapshotted), then the 0019 file is applied with the production runner from a second copy (nothing after it). The 0019 file is found
// by its name after the number (RECON_CASE_MIGRATION_FILE). Written before the implementation: until it exists every case fails.

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

const REPO_MIGRATIONS = resolve(process.cwd(), "../packages/db/migrations");
const CATALOG_0010 = resolve(process.cwd(), "fixtures/db/required-catalog-0010.json");
const API = "app_api_runtime";
const TIMEOUT = 120_000;

let admin: Client;
const runtimes = new Map<string, ReturnType<typeof createDatabase>>();
const poolOf = (role: string): Pool => {
  const runtime = runtimes.get(role);
  if (!runtime) throw new Error(`runtime pool ${role} is not open`);
  return runtime.pool;
};
const roots: string[] = [];
let grantFile: string | undefined;
let previousFile: string | undefined;
let journal: string[] = [];
let aclBefore: string[] = [];
let aclAfter: string[] = [];
let catalogAfter: unknown;
let order: PreparedOrder;
let attempt: Awaited<ReturnType<typeof seedReconAttempt>>;

async function inCwd<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const before = process.cwd();
  process.chdir(dir);
  try {
    return await fn();
  } finally {
    process.chdir(before);
  }
}

async function copySet(files: readonly string[]): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "r39x-l3d-case-grants-"));
  roots.push(root);
  const dir = join(root, "packages/db/migrations");
  await mkdir(dir, { recursive: true });
  for (const file of files) await copyFile(join(REPO_MIGRATIONS, file), join(dir, file));
  return root;
}

const countRows = async (table: string): Promise<number> =>
  Number((await admin.query(`SELECT count(*) AS n FROM app.${table}`)).rows[0].n);

const refused = (pool: Pool, statement: string, values?: unknown[]) =>
  expect(pool.query(statement, values), statement).rejects.toMatchObject({ code: "42501" });

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  const names = (await readdir(REPO_MIGRATIONS)).filter((file) => file.endsWith(".sql")).sort();
  const grant = names.findIndex((name) => RECON_CASE_MIGRATION_FILE.test(name));
  const previous = grant < 0 ? names : names.slice(0, grant);
  previousFile = previous.at(-1);
  expect(
    previous.some((name) => RECON_MIGRATION_FILE.test(name)),
    "0019 comes after the 0018 reconciliation grants",
  ).toBe(true);
  await inCwd(await copySet(previous), () => prepareFoundationDatabase(admin));
  await installSyntheticDirectory(admin);
  aclBefore = await aclSnapshot(admin, []);
  if (grant >= 0) {
    const nextRoot = await copySet(names.slice(0, grant + 1));
    grantFile = names[grant];
    const migrator = new Client({ connectionString: url });
    await migrator.connect();
    try {
      await migrator.query("SET ROLE app_migrator");
      await inCwd(nextRoot, () => runMigrations(migrator));
    } finally {
      await migrator.end();
    }
  }
  aclAfter = await aclSnapshot(admin, []);
  journal = (
    await admin.query('SELECT version FROM app.schema_migrations ORDER BY version COLLATE "C"')
  ).rows.map((row) => row.version as string);
  catalogAfter = (await admin.query(catalogQuery)).rows[0].catalog;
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
  order = await seedPreparedOrder(admin, poolOf(API));
  attempt = await seedReconAttempt(admin, poolOf(API), { order });
}, TIMEOUT);

afterAll(async () => {
  try {
    for (const runtime of runtimes.values()) await runtime.close();
    await admin?.end();
  } finally {
    for (const root of roots) await rm(root, { recursive: true, force: true });
  }
});

const expectGrantFile = () =>
  expect(
    grantFile !== undefined && RECON_CASE_MIGRATION_FILE.test(grantFile),
    "migration NNNN_checkout_reconciliation_case_grants.sql exists (PR-L1-3d)",
  ).toBe(true);

/** The 0019 ACL entries that are not the Case entries (the plan allows a column 0018 lacks; the allow-list names the only accepted one). */
const extraEntries = (): string[] => {
  const added = aclAfter.filter((entry) => !aclBefore.includes(entry));
  const caseEntries = expectedReconCaseAclSnapshotAdditions();
  return added.filter((entry) => !caseEntries.includes(entry));
};

/** RECON_GRANTS_AFTER_0019, plus the one SELECT column the allow-list accepts when 0019 added it. */
function grantsAfter(): ReconGrants {
  if (!extraEntries().includes(RECON_0019_ALLOWED_EXTRA_ACL_ENTRIES[0] as string))
    return RECON_GRANTS_AFTER_0019;
  return {
    ...RECON_GRANTS_AFTER_0019,
    select: {
      ...RECON_GRANTS_AFTER_0019.select,
      payment_bindings: [...(RECON_GRANTS_AFTER_0019.select.payment_bindings ?? []), "order_id"],
    },
  };
}

describe("TC-SEC-DB-001-017 migration 0019 grants app_reconciliation_runtime exactly the Case privileges of the Checkout reconciliation (SEC-DB-001..003, SPEC-180 section 22.4, REL-REC-008, REL-REC-020, DB-FK-004, real PostgreSQL 17)", () => {
  it("TC-SEC-DB-001-017 the 0019 file is GRANT statements to app_reconciliation_runtime only, column-level SELECT and INSERT on consistency_review_cases with the plan's columns; no UPDATE, DELETE, TRUNCATE, PUBLIC, other role, sequence, grant option or DDL; it follows the previous migration in the journal", async () => {
    expectGrantFile();
    const version = (grantFile as string).slice(0, -4);
    expect(journal.at(-1)).toBe(version);
    expect(journal.at(-2)).toBe((previousFile as string).slice(0, -4));

    const source = await readFile(resolve(REPO_MIGRATIONS, grantFile as string), "utf8");
    const body = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/--[^\n]*/g, "");
    const statements = body
      .split(";")
      .map((part) => part.replace(/\s+/g, " ").trim())
      .filter(Boolean);
    const columnGrant = new RegExp(
      `^GRANT (SELECT|INSERT) \\(([^)]*)\\) ON app\\.([a-z_]+) TO ${RECONCILIATION_ROLE}$`,
    );
    for (const statement of statements) expect(columnGrant.test(statement), statement).toBe(true);
    for (const forbidden of [
      /\bPUBLIC\b/i,
      /app_api_runtime|app_email_runtime|app_runtime\b|app_migrator/,
      /\bSEQUENCE\b/i,
      /\bALL\b/i,
      /WITH GRANT OPTION/i,
      /\bUPDATE\b/i,
      /\bDELETE\b/i,
      /\bTRUNCATE\b/i,
      /\bCREATE\b/i,
      /\bALTER\b/i,
      /\bDROP\b/i,
      /\bREVOKE\b/i,
      /business_profiles|role_assignments|webhook_receipts|refund_records|entry_tickets/,
      /\bauth_subject\b|\bresolution_note\b|\bopened_at\b/,
    ])
      expect(body, String(forbidden)).not.toMatch(forbidden);
    const parsed: Record<string, string[]> = {};
    for (const statement of statements) {
      const match = columnGrant.exec(statement);
      if (!match) throw new Error(`unexpected grant: ${statement}`);
      parsed[`${match[1]} ${match[3]}`] = (match[2] as string)
        .split(",")
        .map((column) => column.trim())
        .sort();
    }
    expect(parsed[`SELECT ${RECON_CASES}`]).toEqual([...RECON_CASE_SELECT_COLUMNS].sort());
    expect(parsed[`INSERT ${RECON_CASES}`]).toEqual([...RECON_CASE_INSERT_COLUMNS].sort());
    // Anything else is a column of another table that T2 / T4 need and 0018 lacks: only the allow-list's SELECT.
    const others = Object.keys(parsed).filter((key) => !key.endsWith(` ${RECON_CASES}`));
    for (const key of others) expect(key, "an extra grant of 0019").toBe("SELECT payment_bindings");
    if (parsed["SELECT payment_bindings"] !== undefined)
      expect(parsed["SELECT payment_bindings"]).toEqual(["order_id"]);
  });

  it("TC-SEC-DB-001-017 0019 adds exactly the 10 Case column ACL entries of the plan (5 SELECT and 5 INSERT, no SELECT of order_id: no statement reads it (review F-8), none grantable, none for another role, no table-level entry, no sequence), changes no other ACL, and the catalog after 0019 equals the 0010 required catalog exactly (0019 holds no DDL)", async () => {
    expectGrantFile();
    expect(aclBefore.length, "the ACL snapshot is not vacuous").toBeGreaterThan(0);
    expect(aclBefore.filter((entry) => !aclAfter.includes(entry))).toEqual([]);
    const added = aclAfter.filter((entry) => !aclBefore.includes(entry));
    const caseEntries = expectedReconCaseAclSnapshotAdditions();
    expect(caseEntries).toHaveLength(RECON_CASE_ACL_ENTRY_COUNT);
    expect(added.filter((entry) => caseEntries.includes(entry)).sort()).toEqual(caseEntries);
    for (const entry of extraEntries())
      expect(RECON_0019_ALLOWED_EXTRA_ACL_ENTRIES, `an unplanned ACL entry: ${entry}`).toContain(
        entry,
      );
    expect(added.every((entry) => entry.endsWith(":false"))).toBe(true);
    expect(added.every((entry) => entry.includes(`:${RECONCILIATION_ROLE}:`))).toBe(true);
    expect(added.some((entry) => entry.startsWith("table:"))).toBe(false);
    // The role held nothing on the Case table before.
    expect(
      aclBefore.filter(
        (entry) =>
          entry.includes(`:${RECONCILIATION_ROLE}:`) &&
          (entry.startsWith(`table:${RECON_CASES}:`) || entry.startsWith(`column:${RECON_CASES}.`)),
      ),
    ).toEqual([]);
    // Every ACL entry of every other role (app_api_runtime's Case grants of 0012 and 0014 included) and PUBLIC is identical before and after.
    const others = (acl: string[]) =>
      acl.filter((entry) => !entry.includes(`:${RECONCILIATION_ROLE}:`));
    expect(others(aclAfter)).toEqual(others(aclBefore));
    const catalog0010 = JSON.parse(await readFile(CATALOG_0010, "utf8"));
    expect(catalogSatisfies(catalogAfter, catalog0010, "exact")).toBe(true);
  });

  it("TC-SEC-DB-001-017 the live table, any-column and per-column privileges of app_reconciliation_runtime and PUBLIC equal the plan on the nine tables (the eight of 0018 and the Case table) with no difference; the identity sequences stay unusable", async () => {
    expectGrantFile();
    expect(RECON_TABLES_AFTER_0019).toHaveLength(9);
    expect(await reconPrivilegeMismatches(admin, RECON_TABLES_AFTER_0019, grantsAfter())).toEqual(
      [],
    );
    const sequences = (
      await admin.query(
        `SELECT c.relname::text AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'app' AND c.relkind = 'S'`,
      )
    ).rows.map((row) => row.name as string);
    for (const sequence of sequences)
      expect(
        (
          await admin.query("SELECT has_sequence_privilege($1, $2, 'USAGE,SELECT,UPDATE') AS ok", [
            RECONCILIATION_ROLE,
            `app.${sequence}`,
          ])
        ).rows[0].ok,
        sequence,
      ).toBe(false);
  });

  it(
    "TC-SEC-DB-001-017 over the reconciliation TLS pool the statements of R pass: the unresolved-Case check by Attempt (any reason), the epoch count of resolved Cases of one reason and Attempt, the INSERT of the Case with RETURNING public_ref, the ON CONFLICT DO NOTHING and the re-select; a rollback leaves nothing",
    async () => {
      expectGrantFile();
      const pool = poolOf(RECONCILIATION_ROLE);
      const before = await countRows(RECON_CASES);
      const key = `r150:PAY_CHECKOUT_RESULT_UNRESOLVED:checkout_attempt:${attempt.ref}:epoch-1`;
      const outcome = await transaction(pool, async (client) => {
        const open = await client.query(
          `SELECT public_ref FROM app.${RECON_CASES}
            WHERE checkout_attempt_id = $1::bigint AND resolved_at IS NULL`,
          [attempt.id],
        );
        expect(open.rows).toEqual([]);
        const epoch = await client.query(
          `SELECT count(*)::int AS n FROM app.${RECON_CASES}
            WHERE checkout_attempt_id = $1::bigint AND reason_code = $2 AND resolved_at IS NOT NULL`,
          [attempt.id, "PAY_CHECKOUT_RESULT_UNRESOLVED"],
        );
        expect(epoch.rows).toEqual([{ n: 0 }]);
        const inserted = await client.query(
          `INSERT INTO app.${RECON_CASES} (dedupe_key, reason_code, order_id, checkout_attempt_id, details)
           VALUES ($1, 'PAY_CHECKOUT_RESULT_UNRESOLVED', $2::bigint, $3::bigint, $4::jsonb)
           ON CONFLICT (dedupe_key) DO NOTHING RETURNING public_ref`,
          [
            key,
            attempt.order.orderId,
            attempt.id,
            JSON.stringify({ condition: "ORDER_NOT_PREPARED", provider_status: "open" }),
          ],
        );
        expect(inserted.rows).toHaveLength(1);
        const again = await client.query(
          `INSERT INTO app.${RECON_CASES} (dedupe_key, reason_code, order_id, checkout_attempt_id, details)
           VALUES ($1, 'PAY_CHECKOUT_RESULT_UNRESOLVED', $2::bigint, $3::bigint, '{}'::jsonb)
           ON CONFLICT (dedupe_key) DO NOTHING RETURNING public_ref`,
          [key, attempt.order.orderId, attempt.id],
        );
        expect(again.rows).toEqual([]);
        const reselect = await client.query(
          `SELECT public_ref, resolved_at IS NOT NULL AS resolved FROM app.${RECON_CASES} WHERE dedupe_key = $1`,
          [key],
        );
        expect(reselect.rows).toHaveLength(1);
        throw new Error("synthetic rollback");
      }).catch((error: unknown) => error);
      expect((outcome as Error).message).toBe("synthetic rollback");
      expect(await countRows(RECON_CASES)).toBe(before);
    },
    TIMEOUT,
  );

  it(
    "TC-SEC-DB-001-017 every other statement on the Case table is refused with 42501: SELECT of an ungranted column and SELECT *, INSERT naming another column (auth_subject and every other target foreign key, opened_at, resolved_at, resolution_note, the identity), any UPDATE (resolve and details), the row locks, DELETE and TRUNCATE; the granted INSERT columns alone reach NOT NULL (23502); and on the other eight tables the refusals of 0018 still hold",
    async () => {
      expectGrantFile();
      const pool = poolOf(RECONCILIATION_ROLE);
      const cases = await countRows(RECON_CASES);
      for (const table of RECON_TABLES_AFTER_0019)
        await expectReconciliationPoolBehavior(pool, admin, table, grantsAfter());
      // Named: no Case is ever resolved, rewritten or removed by the reconciliation (resolving is API-ADM-REC-007's; REL-REC-020 keeps `details`).
      await refused(pool, `UPDATE app.${RECON_CASES} SET resolved_at = now() WHERE false`);
      await refused(pool, `UPDATE app.${RECON_CASES} SET details = '{}'::jsonb WHERE false`);
      await refused(pool, `UPDATE app.${RECON_CASES} SET resolution_note = 'x' WHERE false`);
      await refused(pool, `SELECT public_ref FROM app.${RECON_CASES} FOR UPDATE`);
      await refused(pool, `DELETE FROM app.${RECON_CASES} WHERE false`);
      await refused(pool, `TRUNCATE app.${RECON_CASES}`);
      // The two target foreign keys are the only ones it can name (REL-REC-020); the Auth Subject Case belongs to the Profile path.
      for (const column of [
        "auth_subject",
        "payment_binding_id",
        "refund_record_id",
        "entry_ticket_id",
        "goods_order_item_id",
      ])
        await refused(
          pool,
          `INSERT INTO app.${RECON_CASES} (dedupe_key, reason_code, order_id, ${column}) VALUES ('synthetic-key', 'PAY_BINDING_INCONSISTENT', NULL, NULL)`,
        );
      await refused(pool, `SELECT order_id FROM app.${RECON_CASES}`);
      await refused(pool, `SELECT details FROM app.${RECON_CASES}`);
      await refused(pool, `SELECT opened_at, auth_subject FROM app.${RECON_CASES}`);
      expect(await countRows(RECON_CASES)).toBe(cases);
    },
    TIMEOUT,
  );

  it("TC-SEC-DB-001-017 the other runtime roles keep their Case privileges: app_api_runtime holds the columns of 0012 and 0014 (the same as before), app_email_runtime and app_runtime hold nothing on the Case table, PUBLIC nothing", async () => {
    expectGrantFile();
    for (const role of ["app_email_runtime", "app_runtime", "public"]) {
      for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"])
        expect(
          (
            await admin.query("SELECT has_table_privilege($1, $2, $3) AS allowed", [
              role,
              `app.${RECON_CASES}`,
              privilege,
            ])
          ).rows[0].allowed,
          `${role} ${privilege}`,
        ).toBe(false);
      for (const privilege of ["SELECT", "INSERT", "UPDATE"])
        expect(
          (
            await admin.query("SELECT has_any_column_privilege($1, $2, $3) AS allowed", [
              role,
              `app.${RECON_CASES}`,
              privilege,
            ])
          ).rows[0].allowed,
          `${role} any-column ${privilege}`,
        ).toBe(false);
    }
    const api = (acl: string[]) =>
      acl.filter((entry) => entry.includes(`:${API}:`) && entry.includes(RECON_CASES));
    expect(api(aclAfter)).toEqual(api(aclBefore));
    expect(api(aclAfter).length, "app_api_runtime's Case grants exist").toBeGreaterThan(0);
  });
});
