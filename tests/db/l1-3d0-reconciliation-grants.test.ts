import { copyFile, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createCheckoutAttemptRepository,
  createDatabase,
  insertAuditEvent,
  runMigrations,
  transaction,
} from "../../packages/db/src/index.ts";
import { catalogSatisfies } from "../../packages/db/src/readiness.ts";
import { catalogQuery } from "../../packages/db/src/schema-contract.ts";
import {
  bindInput,
  checkoutState,
  expectStatus,
  insertAttempt,
  type PreparedOrder,
  seedPreparedOrder,
  sessionFor,
  startAttempt,
} from "../harness/db/checkout-attempt-fixtures.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { aclSnapshot } from "../harness/db/order-runtime-grants.ts";
import { RUNTIME_ROLE_SERVICES } from "../harness/db/purchase-runtime-grants.ts";
import {
  AUDIT_EVENTS,
  expectedReconAclSnapshotAdditions,
  expectReconciliationPoolBehavior,
  RECON_COLUMN_ACL_ENTRY_COUNT,
  RECON_COLUMN_TABLES,
  RECON_INSERT_COLUMNS,
  RECON_MIGRATION_FILE,
  RECON_SELECT_COLUMNS,
  RECON_TABLES,
  RECON_UPDATE_COLUMNS,
  RECONCILIATION_ROLE,
  reconMigrationIndex,
  reconPrivilegeMismatches,
} from "../harness/db/reconciliation-runtime-grants.ts";

// PR-L1-3d-0 (TC-SEC-DB-001-015): migration 0018 gives app_reconciliation_runtime, and only it, the privileges the Checkout
// reconciliation (PR-L1-3d) runs on the Order, Checkout Attempt and Payment Binding tables, plus INSERT on the Audit
// Event table (plan 20261216-l1-3d, "C2: migration"; SEC-DB-001..003, SPEC-180 section 22.4, SPEC-100 section 53 /
// section 57, REL-PAY-004, REL-PAY-013, OBS-AUD-009). The expected sets are the hand-written constants of
// tests/harness/db/reconciliation-runtime-grants.ts, never read from the live database or from the migration file.
// The Consistency Review Case table is deliberately absent: its key and foreign keys wait for a revision of the
// specification that fixes the Case key and its foreign keys, and its privileges come with the migration of PR-L1-3d
// (that PR extends this file).
//
// Real PostgreSQL 17 (TST-GEN-004, TST-DB-001, DEV-TST-003). All data is synthetic. A role guards which columns may be
// written, not their values: the CHECKs and the repository decide the values, so no case claims that the role protects a
// state.
//
// The database is first built from a temporary copy of the migrations before the 0018 file (the ACLs are snapshotted),
// then the 0018 file is applied from a second temporary copy with the production runner. Later migrations are ignored,
// so a migration that grants more later does not change what this file checks. The catalog after 0018 is compared with
// the 0010 fixture (fixtures/db/required-catalog-0010.json): 0011-0018 are GRANT-only and schema-contract.json records
// no ACL. The file is found by its name after the number (RECON_MIGRATION_FILE), not by the number "0018", which depends
// on the merge order with the other grant migrations; renaming it to another number keeps every case below valid.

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
let world: {
  readonly statements: PreparedOrder;
  readonly statementsAttempt: string;
  readonly bound: PreparedOrder;
  readonly mismatch: PreparedOrder;
  readonly prepare: PreparedOrder;
};

async function inCwd<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const before = process.cwd();
  process.chdir(dir);
  try {
    return await fn();
  } finally {
    process.chdir(before);
  }
}

/** A temporary copy of the given repository migration files, laid out as migrationIdentities expects. */
async function copySet(files: readonly string[]): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "r39x-l3d0-grants-"));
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
  expect((await admin.query("SHOW TimeZone")).rows[0].TimeZone).toBe("UTC");
  expect((await admin.query("SHOW transaction_isolation")).rows[0].transaction_isolation).toBe(
    "read committed",
  );
  const names = (await readdir(REPO_MIGRATIONS)).filter((file) => file.endsWith(".sql")).sort();
  const grant = reconMigrationIndex(names);
  // The database as the build before 0018 leaves it (every migration before the reconciliation grants file, whatever its
  // number), then that file with the production runner. Until it exists the cases below fail on missing privileges.
  const previous = grant < 0 ? names : names.slice(0, grant);
  previousFile = previous.at(-1);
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
  // PREPARED Orders built by the real purchase repository as app_api_runtime (the privileges of the API do not change).
  const api = poolOf(API);
  const statements = await seedPreparedOrder(admin, api);
  world = {
    statements,
    statementsAttempt: await insertAttempt(admin, statements.orderId, {
      attemptNo: 1,
      result: "PENDING",
      startedSecondsAgo: 120,
    }),
    bound: await seedPreparedOrder(admin, api, { kind: "mixed" }),
    mismatch: await seedPreparedOrder(admin, api),
    prepare: await seedPreparedOrder(admin, api),
  };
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
    grantFile !== undefined && RECON_MIGRATION_FILE.test(grantFile),
    "migration NNNN_checkout_reconciliation_grants.sql exists (PR-L1-3d-0)",
  ).toBe(true);

describe("TC-SEC-DB-001-015 migration 0018 grants app_reconciliation_runtime exactly the Checkout reconciliation privileges (SEC-DB-001..003, SPEC-180 section 22.4, REL-PAY-004, REL-PAY-013, OBS-AUD-009, real PostgreSQL 17)", () => {
  it("TC-SEC-DB-001-015 the 0018 file is eleven GRANT statements to app_reconciliation_runtime only (column-level SELECT on seven tables, UPDATE on two, INSERT on payment_bindings, and the table-level INSERT on audit_events) and follows the previous migration in the journal", async () => {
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
    expect(statements).toHaveLength(11);
    const columnGrant = new RegExp(
      `^GRANT (SELECT|INSERT|UPDATE) \\(([^)]*)\\) ON app\\.([a-z_]+) TO ${RECONCILIATION_ROLE}$`,
    );
    const auditGrant = `GRANT INSERT ON app.${AUDIT_EVENTS} TO ${RECONCILIATION_ROLE}`;
    for (const statement of statements)
      expect(statement === auditGrant || columnGrant.test(statement), statement).toBe(true);
    for (const forbidden of [
      /\bPUBLIC\b/i,
      /app_api_runtime|app_email_runtime|app_runtime\b|app_migrator/,
      /\bSEQUENCE\b/i,
      /\bALL\b/i,
      /WITH GRANT OPTION/i,
      /\bDELETE\b/i,
      /\bTRUNCATE\b/i,
      /\bCREATE\b/i,
      /\bALTER\b/i,
      /\bDROP\b/i,
      /\bREVOKE\b/i,
      /consistency_review_cases|business_profiles|role_assignments|webhook_receipts|refund_records/,
      /entry_tickets|notification_requests|karaoke_|goods_handoffs/,
    ])
      expect(body, String(forbidden)).not.toMatch(forbidden);
    // Every column-level statement names the columns of the plan, no table-level privilege besides audit_events.
    const parsed: Record<string, string[]> = {};
    for (const statement of statements) {
      if (statement === auditGrant) continue;
      const match = columnGrant.exec(statement);
      if (!match) throw new Error(`unexpected grant: ${statement}`);
      parsed[`${match[1]} ${match[3]}`] = (match[2] as string)
        .split(",")
        .map((column) => column.trim())
        .sort();
    }
    const expected: Record<string, string[]> = {};
    for (const [privilege, map] of [
      ["SELECT", RECON_SELECT_COLUMNS],
      ["INSERT", RECON_INSERT_COLUMNS],
      ["UPDATE", RECON_UPDATE_COLUMNS],
    ] as const)
      for (const [table, columns] of Object.entries(map))
        expected[`${privilege} ${table}`] = [...columns].sort();
    expect(Object.keys(expected)).toHaveLength(10);
    expect(parsed).toEqual(expected);
    // The two things the reconciliation never does (REL-PAY-004, REL-PAY-013).
    expect(parsed["INSERT checkout_attempts"]).toBeUndefined();
    expect(parsed["UPDATE checkout_attempts"]).not.toContain("provider_request_started_at");
    expect(parsed["UPDATE payment_bindings"]).toBeUndefined();
  });

  it("TC-SEC-DB-001-015 0018 adds exactly the 46 ACL entries of the plan (45 column entries and INSERT on audit_events; none grantable, none for any other role, no sequence), changes no other ACL, and the catalog after 0018 equals the 0010 required catalog exactly (0018 holds no DDL)", async () => {
    expectGrantFile();
    expect(aclBefore.length, "the ACL snapshot is not vacuous").toBeGreaterThan(0);
    // Nothing is taken away (the role already reads app.schema_migrations for the readiness check, and keeps it).
    expect(aclBefore.filter((entry) => !aclAfter.includes(entry))).toEqual([]);
    const added = aclAfter.filter((entry) => !aclBefore.includes(entry));
    expect(added).toEqual(expectedReconAclSnapshotAdditions());
    expect(added).toHaveLength(RECON_COLUMN_ACL_ENTRY_COUNT + 1);
    expect(added.every((entry) => entry.endsWith(":false"))).toBe(true);
    expect(added.some((entry) => entry.startsWith("table:") && !entry.includes(AUDIT_EVENTS))).toBe(
      false,
    );
    // The role had no entry on any of the eight tables before.
    expect(
      aclBefore.filter(
        (entry) =>
          entry.includes(`:${RECONCILIATION_ROLE}:`) &&
          RECON_TABLES.some(
            (table) => entry.startsWith(`table:${table}:`) || entry.startsWith(`column:${table}.`),
          ),
      ),
    ).toEqual([]);
    // Every ACL entry of every other role (and PUBLIC) is identical before and after.
    const others = (acl: string[]) =>
      acl.filter((entry) => !entry.includes(`:${RECONCILIATION_ROLE}:`));
    expect(aclAfter.filter((entry) => entry.includes(`:${RECONCILIATION_ROLE}:`)).length).toBe(
      aclBefore.filter((entry) => entry.includes(`:${RECONCILIATION_ROLE}:`)).length + added.length,
    );
    expect(others(aclAfter)).toEqual(others(aclBefore));
    const catalog0010 = JSON.parse(await readFile(CATALOG_0010, "utf8"));
    expect(catalogSatisfies(catalogAfter, catalog0010, "exact")).toBe(true);
  });

  it("TC-SEC-DB-001-015 the live table, any-column and per-column privileges of app_reconciliation_runtime and PUBLIC equal the plan on the eight tables (no difference): PUBLIC holds nothing, the role holds the plan's columns and INSERT on audit_events, no DELETE or TRUNCATE, no table-level privilege besides that INSERT", async () => {
    expectGrantFile();
    expect(RECON_COLUMN_TABLES).toHaveLength(7);
    expect(RECON_TABLES).toHaveLength(8);
    expect(await reconPrivilegeMismatches(admin, RECON_TABLES)).toEqual([]);
    expect(
      Object.values(RECON_SELECT_COLUMNS).flat().length +
        Object.values(RECON_INSERT_COLUMNS).flat().length +
        Object.values(RECON_UPDATE_COLUMNS).flat().length,
    ).toBe(RECON_COLUMN_ACL_ENTRY_COUNT);
    // The identity sequences stay unusable for every runtime role (the INSERTs fill identity columns without them).
    const sequences = (
      await admin.query(
        `SELECT c.relname::text AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'app' AND c.relkind = 'S'`,
      )
    ).rows.map((row) => row.name as string);
    expect(sequences.length).toBeGreaterThan(0);
    for (const sequence of sequences)
      expect(
        (
          await admin.query(
            "SELECT has_sequence_privilege($1, $2, 'USAGE,SELECT,UPDATE') AS allowed",
            [RECONCILIATION_ROLE, `app.${sequence}`],
          )
        ).rows[0].allowed,
        sequence,
      ).toBe(false);
  });

  it(
    "TC-SEC-DB-001-015 over the reconciliation TLS pool the statements of the claim (S1), the 60 second conversion, FAILED (S5) and the Order half of REVIEW_REQUIRED (S6) pass: the Order and the Attempt take FOR UPDATE, the snapshot, the total and the resource reads run, the Attempt moves PENDING -> UNKNOWN -> FAILED with the granted columns, the Order moves to REVIEW_REQUIRED, a Binding is inserted and read back, an Audit Event is appended, and a rollback leaves nothing",
    async () => {
      expectGrantFile();
      const pool = poolOf(RECONCILIATION_ROLE);
      const { statements: order, statementsAttempt: attemptRef } = world;
      const before = await checkoutState(admin, order);
      const audits = await countRows(AUDIT_EVENTS);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        try {
          // S1: the Order, then the Attempt, both locked, found from the Attempt's public reference.
          const locked = await client.query(
            `SELECT o.id::text AS id, o.public_ref::text AS public_ref, o.state, o.purpose, o.currency,
                  o.total_amount::text AS total_amount, o.purchase_cause_key::text AS purchase_cause_key
             FROM app.checkout_attempts a JOIN app.orders o ON o.id = a.order_id
            WHERE a.public_ref = $1::uuid FOR UPDATE OF o`,
            [attemptRef],
          );
          expect(locked.rows).toHaveLength(1);
          expect(locked.rows[0]).toMatchObject({ id: order.orderId, state: "PREPARED" });
          const attempt = await client.query(
            `SELECT id::text AS id, public_ref::text AS public_ref, attempt_no, creation_result, stripe_idempotency_key,
                  floor(extract(epoch FROM provider_request_started_at) * 1000)::text AS started_ms
             FROM app.checkout_attempts WHERE public_ref = $1::uuid AND order_id = $2::bigint FOR UPDATE`,
            [attemptRef, order.orderId],
          );
          expect(attempt.rows).toHaveLength(1);
          expect(attempt.rows[0]).toMatchObject({ attempt_no: 1, creation_result: "PENDING" });
          const attemptId = String(attempt.rows[0].id);
          // The judgement of the 60 second rule: a statement of its own that reads the clock and the request start.
          const stale = await client.query(
            `WITH n AS MATERIALIZED (SELECT clock_timestamp() AS now)
           SELECT (a.provider_request_started_at < n.now - make_interval(secs => 60)) AS stale,
                  (a.provider_request_started_at + make_interval(mins => 30) < n.now) AS past_thirty_minutes
             FROM app.checkout_attempts a CROSS JOIN n WHERE a.id = $1::bigint`,
            [attemptId],
          );
          expect(stale.rows).toEqual([{ stale: true, past_thirty_minutes: false }]);
          // The conditional conversion of a PENDING Attempt older than 60 seconds.
          const converted = await client.query(
            `UPDATE app.checkout_attempts SET creation_result = 'UNKNOWN', updated_at = transaction_timestamp()
            WHERE id = $1::bigint AND creation_result = 'PENDING' RETURNING id::text AS id, creation_result`,
            [attemptId],
          );
          expect(converted.rows).toEqual([{ id: attemptId, creation_result: "UNKNOWN" }]);
          // The request snapshot, the money and the resources (what S1 and the bind read).
          const lines = await client.query(
            `SELECT item_name_snapshot AS name, unit_amount::text AS unit_amount, quantity
             FROM app.order_items WHERE order_id = $1::bigint ORDER BY line_no`,
            [order.orderId],
          );
          expect(lines.rows).toHaveLength(order.lines.length);
          const sum = await client.query(
            `SELECT sum(line_total_amount)::text AS total, count(*)::int AS items
             FROM app.order_items WHERE order_id = $1::bigint`,
            [order.orderId],
          );
          expect(sum.rows).toEqual([{ total: order.total, items: order.lines.length }]);
          const held = await client.query(
            `SELECT (entry_items = entry_allocations AND entry_items = entry_held
                   AND goods_items = goods_lines AND goods_items = goods_pending
                   AND goods_items = goods_allocations AND goods_items = goods_allocations_held) AS held
             FROM (SELECT
               (SELECT count(*) FROM app.order_items WHERE order_id = $1::bigint AND entry_offering_id IS NOT NULL) AS entry_items,
               (SELECT count(*) FROM app.entry_sales_allocations WHERE order_id = $1::bigint) AS entry_allocations,
               (SELECT count(*) FROM app.entry_sales_allocations WHERE order_id = $1::bigint AND state = 'HELD') AS entry_held,
               (SELECT count(*) FROM app.order_items WHERE order_id = $1::bigint AND goods_id IS NOT NULL) AS goods_lines,
               (SELECT count(*) FROM app.goods_order_items WHERE order_id = $1::bigint) AS goods_items,
               (SELECT count(*) FROM app.goods_order_items WHERE order_id = $1::bigint AND state = 'PENDING_PAYMENT') AS goods_pending,
               (SELECT count(*) FROM app.goods_sales_allocations a
                  JOIN app.goods_order_items i ON i.order_item_id = a.goods_order_item_id
                 WHERE i.order_id = $1::bigint) AS goods_allocations,
               (SELECT count(*) FROM app.goods_sales_allocations a
                  JOIN app.goods_order_items i ON i.order_item_id = a.goods_order_item_id
                 WHERE i.order_id = $1::bigint AND a.state = 'HELD') AS goods_allocations_held
             ) counts`,
            [order.orderId],
          );
          expect(held.rows).toEqual([{ held: true }]);
          // The Binding reads (a Session already bound; this Attempt's own Binding) and the Binding INSERT with RETURNING.
          const taken = await client.query(
            "SELECT 1 FROM app.payment_bindings WHERE stripe_checkout_session_id = $1",
            ["cs_test_synthetic3d0001"],
          );
          expect(taken.rows).toHaveLength(0);
          const bound = await client.query(
            `INSERT INTO app.payment_bindings (order_id, checkout_attempt_id, stripe_checkout_session_id,
                                             checkout_session_created_at, amount_total, currency)
           VALUES ($1::bigint, $2::bigint, 'cs_test_synthetic3d0001', transaction_timestamp(), $3::bigint, $4)
           RETURNING checkout_attempt_id::text AS attempt, stripe_checkout_session_id, is_active,
                     payment_deadline_at IS NOT NULL AS has_deadline`,
            [order.orderId, attemptId, order.total, order.currency],
          );
          expect(bound.rows).toEqual([
            {
              attempt: attemptId,
              stripe_checkout_session_id: "cs_test_synthetic3d0001",
              is_active: true,
              has_deadline: true,
            },
          ]);
          const own = await client.query(
            `SELECT stripe_checkout_session_id, is_active, payment_deadline_at
             FROM app.payment_bindings WHERE checkout_attempt_id = $1::bigint`,
            [attemptId],
          );
          expect(own.rows).toHaveLength(1);
          // S5: an UNKNOWN Attempt becomes FAILED (never FAILED -> PENDING here: no INSERT, no request start).
          const failed = await client.query(
            `UPDATE app.checkout_attempts
              SET creation_result = 'FAILED', provider_response_at = transaction_timestamp(),
                  last_error_code = 'SYNTHETIC_EXPIRED', updated_at = transaction_timestamp()
            WHERE id = $1::bigint AND creation_result = 'UNKNOWN' RETURNING creation_result`,
            [attemptId],
          );
          expect(failed.rows).toEqual([{ creation_result: "FAILED" }]);
          // The Order half of S6: a conditional move to REVIEW_REQUIRED, and the bind's AWAITING_PAYMENT move.
          const review = await client.query(
            `UPDATE app.orders SET state = 'REVIEW_REQUIRED', updated_at = transaction_timestamp()
            WHERE id = $1::bigint AND state IN ('PREPARED', 'AWAITING_PAYMENT') RETURNING state`,
            [order.orderId],
          );
          expect(review.rows).toEqual([{ state: "REVIEW_REQUIRED" }]);
          // OBS-AUD-009: the recovery Audit Event is appended inside the same transaction (no RETURNING: no SELECT).
          const audit = await client.query(
            `INSERT INTO app.${AUDIT_EVENTS} (audit_event_type, actor_type, operation_id, operation_execution_id,
                                            precondition_result, audit_result)
           VALUES ('RECOVERY_EXECUTION', 'SYSTEM_WORKER', 'synthetic_probe', gen_random_uuid(), 'PASSED', 'COMMITTED')`,
          );
          expect(audit.rowCount).toBe(1);
        } finally {
          await client.query("ROLLBACK");
        }
      } finally {
        client.release();
      }
      // The rollback left nothing: the Order, the Attempt, the Bindings and the Audit Events are as seeded.
      expect(await checkoutState(admin, order)).toEqual(before);
      expect(before.order.state).toBe("PREPARED");
      expect(before.attempts).toHaveLength(1);
      expect(before.attempts[0]).toMatchObject({
        result: "PENDING",
        errorCode: null,
        responseAt: null,
      });
      expect(before.bindings).toEqual([]);
      expect(await countRows(AUDIT_EVENTS)).toBe(audits);
    },
    TIMEOUT,
  );

  it(
    "TC-SEC-DB-001-015 the production Audit writer (insertAuditEvent of packages/db) runs inside a transaction() of the reconciliation pool and appends its RECOVERY_EXECUTION row (OBS-AUD-009); the transaction is rolled back and leaves no Audit Event",
    async () => {
      expectGrantFile();
      const audits = await countRows(AUDIT_EVENTS);
      const executionId = "00000000-0000-4000-8000-0000003d0001";
      const recoveryId = "00000000-0000-4000-8000-0000003d0002";
      const rollback = new Error("synthetic rollback");
      let appended = false;
      const outcome = await transaction(poolOf(RECONCILIATION_ROLE), async (client) => {
        await insertAuditEvent(client, {
          auditEventType: "RECOVERY_EXECUTION",
          actorType: "SYSTEM_WORKER",
          actorRef: "reconciliation-worker",
          operationId: "RECON.CHECKOUT.UNKNOWN",
          operationExecutionId: executionId,
          recoveryExecutionId: recoveryId,
          preconditionResult: "PASSED",
          auditResult: "COMMITTED",
        });
        appended = true;
        throw rollback;
      }).catch((error: unknown) => error);
      // The writer succeeded under the role (no 42501) and the callback's own error rolled the transaction back.
      expect(appended).toBe(true);
      expect(outcome).toBe(rollback);
      expect(await countRows(AUDIT_EVENTS)).toBe(audits);
      expect(
        (
          await admin.query(
            "SELECT count(*) AS n FROM app.audit_events WHERE operation_execution_id = $1",
            [executionId],
          )
        ).rows[0].n,
      ).toBe("0");
    },
    TIMEOUT,
  );

  it(
    "TC-SEC-DB-001-015 the bindCheckoutAndAwaitPayment of PR-L1-3b, run on the reconciliation pool, binds a Session (S3): a mixed Entry and Goods Order is bound, the Attempt completes, the Order moves to AWAITING_PAYMENT in one commit, the same input again is already_bound, and a refusal (AMOUNT_MISMATCH) commits the Attempt as UNKNOWN with its reason code and nothing else",
    async () => {
      expectGrantFile();
      const api = createCheckoutAttemptRepository(poolOf(API));
      const recon = createCheckoutAttemptRepository(poolOf(RECONCILIATION_ROLE));
      const audits = await countRows(AUDIT_EVENTS);

      // The Attempt and its request start come from the API (the reconciliation never makes them); the bind runs as the worker.
      const { bound } = world;
      const start = await startAttempt(api, bound);
      const session = await sessionFor(admin, bound, start);
      const result = expectStatus(
        await recon.bindCheckoutAndAwaitPayment(bindInput(bound, start, session)),
        "bound",
      );
      expect(result.orderRef).toBe(bound.orderRef);
      const after = await checkoutState(admin, bound);
      expect(after.order.state).toBe("AWAITING_PAYMENT");
      expect(after.attempts).toHaveLength(1);
      expect(after.attempts[0]).toMatchObject({ ref: start.attemptRef, result: "SUCCEEDED" });
      expect(after.attempts[0]?.responseAt).not.toBeNull();
      expect(after.bindings).toHaveLength(1);
      expect(after.bindings[0]).toMatchObject({
        attemptRef: start.attemptRef,
        sessionId: session.sessionId,
        amount: bound.total,
        currency: bound.currency,
        active: true,
      });
      expect(
        expectStatus(
          await recon.bindCheckoutAndAwaitPayment(bindInput(bound, start, session)),
          "already_bound",
        ).orderRef,
      ).toBe(bound.orderRef);
      expect(await checkoutState(admin, bound)).toEqual(after);

      // A refusal writes the Attempt only (the reason code and the UNKNOWN result).
      const { mismatch } = world;
      const mismatchStart = await startAttempt(api, mismatch);
      const wrong = await sessionFor(admin, mismatch, mismatchStart, {
        amountTotal: Number(mismatch.total) + 1,
      });
      const refusal = expectStatus(
        await recon.bindCheckoutAndAwaitPayment(bindInput(mismatch, mismatchStart, wrong)),
        "not_bound",
      );
      expect(refusal).toMatchObject({ reason: "AMOUNT_MISMATCH", attemptMarkedUnknown: true });
      const afterRefusal = await checkoutState(admin, mismatch);
      expect(afterRefusal.order.state).toBe("PREPARED");
      expect(afterRefusal.bindings).toEqual([]);
      expect(afterRefusal.attempts).toHaveLength(1);
      expect(afterRefusal.attempts[0]).toMatchObject({
        result: "UNKNOWN",
        errorCode: "AMOUNT_MISMATCH",
      });
      // 3b's bind writes no Audit Event; the Audit input of PR-L1-3d is a later change (the INSERT privilege is only granted here).
      expect(await countRows(AUDIT_EVENTS)).toBe(audits);
    },
    TIMEOUT,
  );

  it(
    "TC-SEC-DB-001-015 every other statement is refused to app_reconciliation_runtime with 42501: on each of the eight tables SELECT of every ungranted column and SELECT *, INSERT naming any other column (identity and generated ones with DEFAULT), UPDATE of every ungranted column, row locks where no column is updatable, DELETE and TRUNCATE; named: no new Attempt, no request start, no Binding UPDATE, no INSERT with RETURNING on audit_events",
    async () => {
      expectGrantFile();
      const pool = poolOf(RECONCILIATION_ROLE);
      const attempts = await countRows("checkout_attempts");
      const bindings = await countRows("payment_bindings");
      const audits = await countRows(AUDIT_EVENTS);
      for (const table of RECON_TABLES) await expectReconciliationPoolBehavior(pool, admin, table);
      // REL-PAY-004: a new Attempt (and so a new Stripe idempotency key) is never made by the reconciliation.
      await refused(
        pool,
        `INSERT INTO app.checkout_attempts (order_id, attempt_no, stripe_idempotency_key, creation_result)
       VALUES (1, 99, 'synthetic-key-l3d0', 'PENDING')`,
      );
      await refused(
        pool,
        `INSERT INTO app.checkout_attempts (order_id, attempt_no, stripe_idempotency_key, creation_result,
                                          provider_request_started_at)
       VALUES (1, 99, 'synthetic-key-l3d0', 'PENDING', transaction_timestamp())`,
      );
      // REL-PAY-013: nor is the request start set, moved or cleared.
      await refused(
        pool,
        "UPDATE app.checkout_attempts SET provider_request_started_at = now() WHERE false",
      );
      await refused(
        pool,
        "UPDATE app.checkout_attempts SET provider_request_started_at = NULL WHERE false",
      );
      await refused(
        pool,
        "UPDATE app.checkout_attempts SET creation_result = 'PENDING', provider_request_started_at = now() WHERE false",
      );
      // The Attempt's identity and Order link stay fixed.
      for (const column of [
        "id",
        "public_ref",
        "order_id",
        "attempt_no",
        "stripe_idempotency_key",
        "created_at",
      ])
        await refused(
          pool,
          `UPDATE app.checkout_attempts SET "${column}" = ${column === "id" ? "DEFAULT" : `"${column}"`} WHERE false`,
        );
      // A Binding is deactivated, completed and receipted by L1-4 and the cancel PR, never by the reconciliation.
      await refused(
        pool,
        "UPDATE app.payment_bindings SET is_active = false, deactivated_at = now() WHERE false",
      );
      await refused(
        pool,
        "UPDATE app.payment_bindings SET payment_completed_at = now() WHERE false",
      );
      await refused(
        pool,
        "UPDATE app.payment_bindings SET stripe_payment_intent_id = 'pi_test_synthetic' WHERE false",
      );
      await refused(
        pool,
        "SELECT stripe_payment_intent_id, stripe_charge_id FROM app.payment_bindings",
      );
      // Money and identity of the Order are the database's, not the worker's.
      for (const column of [
        "total_amount",
        "currency",
        "purpose",
        "customer_profile_id",
        "terminal_at",
        "confirmed_at",
      ])
        await refused(pool, `UPDATE app.orders SET "${column}" = "${column}" WHERE false`);
      await refused(pool, "SELECT customer_profile_id, confirmed_at, terminal_at FROM app.orders");
      // Not granted by 0018 at all: the Profile and Role tables (0001), the Webhook, Refund and Ticket tables, and the Case
      // table (its privileges come with PR-L1-3d, after the specification revision that fixes the Case key and foreign keys).
      for (const table of [
        "business_profiles",
        "role_assignments",
        "webhook_receipts",
        "refund_records",
        "entry_tickets",
        "notification_requests",
        "consistency_review_cases",
        "idempotency_records",
      ]) {
        await refused(pool, `SELECT 1 FROM app.${table}`);
        await refused(pool, `INSERT INTO app.${table} DEFAULT VALUES`);
        await refused(pool, `DELETE FROM app.${table} WHERE false`);
      }
      // The refusals changed nothing.
      expect(await countRows("checkout_attempts")).toBe(attempts);
      expect(await countRows("payment_bindings")).toBe(bindings);
      expect(await countRows(AUDIT_EVENTS)).toBe(audits);
    },
    TIMEOUT,
  );

  it(
    "TC-SEC-DB-001-015 the other runtime roles keep their privileges: app_api_runtime still prepares a Checkout Attempt (INSERT, request start) and still has INSERT on audit_events, app_email_runtime and app_runtime hold nothing on the eight tables, and the reconciliation role cannot run the prepare statement of PR-L1-3b (it reads business_profiles)",
    async () => {
      expectGrantFile();
      for (const role of ["app_email_runtime", "app_runtime", "public"])
        for (const table of RECON_TABLES) {
          for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"])
            expect(
              (
                await admin.query("SELECT has_table_privilege($1, $2, $3) AS allowed", [
                  role,
                  `app.${table}`,
                  privilege,
                ])
              ).rows[0].allowed,
              `${role} ${privilege} ${table}`,
            ).toBe(false);
          for (const privilege of ["SELECT", "INSERT", "UPDATE"])
            expect(
              (
                await admin.query("SELECT has_any_column_privilege($1, $2, $3) AS allowed", [
                  role,
                  `app.${table}`,
                  privilege,
                ])
              ).rows[0].allowed,
              `${role} any-column ${privilege} ${table}`,
            ).toBe(false);
        }
      expect(
        (
          await admin.query(
            `SELECT has_table_privilege('app_api_runtime', 'app.${AUDIT_EVENTS}', 'INSERT') AS audit,
                  has_column_privilege('app_api_runtime', 'app.checkout_attempts', 'provider_request_started_at', 'INSERT') AS started,
                  has_column_privilege('app_api_runtime', 'app.checkout_attempts', 'attempt_no', 'INSERT') AS attempt_no`,
          )
        ).rows[0],
      ).toEqual({ audit: true, started: true, attempt_no: true });

      // The prepare path stays with the API: on the reconciliation pool it stops at the Profile join and writes nothing.
      const { prepare } = world;
      const before = await checkoutState(admin, prepare);
      await expect(
        createCheckoutAttemptRepository(poolOf(RECONCILIATION_ROLE)).prepareCheckoutAttempt({
          orderRef: prepare.orderRef,
          principalProfileRef: prepare.profile.ref,
        }),
      ).rejects.toMatchObject({ code: "42501" });
      expect(await checkoutState(admin, prepare)).toEqual(before);
      expect(before.attempts).toEqual([]);
      // The same call as the API starts the Attempt (the control: the privileges of the API are intact).
      const start = await startAttempt(createCheckoutAttemptRepository(poolOf(API)), prepare);
      expect((await checkoutState(admin, prepare)).attempts).toHaveLength(1);
      expect(start.mode).toBe("created");
    },
    TIMEOUT,
  );
});
