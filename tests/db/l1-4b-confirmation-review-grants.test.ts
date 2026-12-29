// SPEC-070 PAY-CFM-015, SPEC-100 DB-PAY-008 / DB-PAY-002 / section 53 / section 57, SPEC-150 REL-PAY-017 / REL-REC-021,
// SPEC-180 section 22.2, PR-L1-4b (plan 20261226-l1-4b-confirm-entry-purchase v2, section 3.7; TC-SEC-DB-001-019): the
// privileges of the confirmation review grants migration. app_api_runtime gets SELECT (id, stripe_payment_intent_id,
// stripe_charge_id) and UPDATE (the four success Payment columns) on payment_bindings and INSERT (payment_binding_id) on
// consistency_review_cases, and nothing else. Real PostgreSQL 17 (TST-GEN-004, TST-DB-001). Synthetic data only.
//
// The same method as l1-4b0-confirmation-grants.test.ts: the database is built from a temporary copy of the migrations
// before the file (ACLs and catalog snapshotted), then the file is applied from a second temporary copy with the
// production runner. Later migrations are ignored; the file is found by its name after the number.
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, runMigrations } from "../../packages/db/src/index.ts";
import { catalogQuery } from "../../packages/db/src/schema-contract.ts";
import {
  CHECKOUT_API_INSERT_COLUMNS,
  CHECKOUT_API_SELECT_COLUMNS,
  checkoutPrivilegeMismatches,
} from "../harness/db/checkout-runtime-grants.ts";
import {
  CONFIRMATION_REVIEW_MIGRATION_FILE,
  confirmationReviewMigrationIndex,
  REVIEW_BINDINGS_TABLE,
  REVIEW_CASES_TABLE,
  REVIEW_COLUMN_ACL_ENTRY_COUNT,
  REVIEW_INSERT_COLUMNS,
  REVIEW_SELECT_COLUMNS,
  REVIEW_UPDATE_COLUMNS,
  reviewColumns,
} from "../harness/db/confirmation-review-runtime-grants.ts";
import {
  confirmationColumns,
  expectApiTableBehavior,
} from "../harness/db/confirmation-runtime-grants.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import {
  seedEvent,
  seedOffering,
  seedOrder,
  seedProfiles,
} from "../harness/db/order-release-fixtures.ts";
import {
  aclSnapshot,
  CASE_API_INSERT_COLUMNS,
  CASE_API_SELECT_COLUMNS,
  ORDER_API_SELECT_COLUMNS,
} from "../harness/db/order-runtime-grants.ts";
import { PURCHASE_API_ROLE, RUNTIME_ROLE_SERVICES } from "../harness/db/purchase-runtime-grants.ts";
import { RECONCILIATION_ROLE } from "../harness/db/reconciliation-runtime-grants.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

const REPO_MIGRATIONS = resolve(process.cwd(), "../packages/db/migrations");
const API = PURCHASE_API_ROLE;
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
let catalogBefore: unknown;
let catalogAfter: unknown;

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
  const root = await mkdtemp(join(tmpdir(), "r39x-l4b-grants-"));
  roots.push(root);
  const dir = join(root, "packages/db/migrations");
  await mkdir(dir, { recursive: true });
  for (const file of files) await copyFile(join(REPO_MIGRATIONS, file), join(dir, file));
  return root;
}

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  const names = (await readdir(REPO_MIGRATIONS)).filter((file) => file.endsWith(".sql")).sort();
  const grant = confirmationReviewMigrationIndex(names);
  const previous = grant < 0 ? names : names.slice(0, grant);
  previousFile = previous.at(-1);
  await inCwd(await copySet(previous), () => prepareFoundationDatabase(admin));
  await installSyntheticDirectory(admin);
  aclBefore = await aclSnapshot(admin, []);
  catalogBefore = (await admin.query(catalogQuery)).rows[0].catalog;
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
    grantFile !== undefined && CONFIRMATION_REVIEW_MIGRATION_FILE.test(grantFile),
    "migration NNNN_confirmation_review_grants.sql exists (PR-L1-4b)",
  ).toBe(true);

const union = (...lists: (readonly string[] | undefined)[]): string[] => [
  ...new Set(lists.flatMap((list) => [...(list ?? [])])),
];

describe("TC-SEC-DB-001-019 the confirmation review grants give app_api_runtime exactly the Payment Binding correlation and the Case's payment_binding_id (SEC-DB-001..003, DB-PAY-008, PAY-CFM-015, REL-PAY-017, REL-REC-021, SPEC-180 section 22.2, real PostgreSQL 17)", () => {
  it("TC-SEC-DB-001-019 the file is three column-level GRANT statements to app_api_runtime only and follows the previous migration in the journal", async () => {
    expectGrantFile();
    expect(journal.at(-1)).toBe((grantFile as string).slice(0, -4));
    expect(journal.at(-2)).toBe((previousFile as string).slice(0, -4));
    const source = await readFile(resolve(REPO_MIGRATIONS, grantFile as string), "utf8");
    const body = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/--[^\n]*/g, "");
    const statements = body
      .split(";")
      .map((part) => part.replace(/\s+/g, " ").trim())
      .filter(Boolean);
    expect(statements).toHaveLength(3);
    const columnGrant = new RegExp(
      `^GRANT (SELECT|INSERT|UPDATE) \\(([^)]*)\\) ON app\\.([a-z_]+) TO ${API}$`,
    );
    const parsed: Record<string, string[]> = {};
    for (const statement of statements) {
      const match = columnGrant.exec(statement);
      if (!match) throw new Error(`unexpected statement: ${statement}`);
      parsed[`${match[1]} ${match[3]}`] = (match[2] as string)
        .split(",")
        .map((column) => column.trim())
        .sort();
    }
    const expected: Record<string, string[]> = {};
    for (const [privilege, map] of [
      ["SELECT", REVIEW_SELECT_COLUMNS],
      ["INSERT", REVIEW_INSERT_COLUMNS],
      ["UPDATE", REVIEW_UPDATE_COLUMNS],
    ] as const)
      for (const [table, columns] of Object.entries(map))
        expected[`${privilege} ${table}`] = [...columns].sort();
    expect(parsed).toEqual(expected);
  });

  it("TC-SEC-DB-001-019 the file adds exactly the eight column ACL entries (none grantable), takes none away and holds no DDL", async () => {
    expectGrantFile();
    expect(aclBefore.length).toBeGreaterThan(0);
    expect(aclBefore.filter((entry) => !aclAfter.includes(entry))).toEqual([]);
    const added = aclAfter.filter((entry) => !aclBefore.includes(entry));
    const expected: string[] = [];
    for (const [privilege, map] of [
      ["SELECT", REVIEW_SELECT_COLUMNS],
      ["INSERT", REVIEW_INSERT_COLUMNS],
      ["UPDATE", REVIEW_UPDATE_COLUMNS],
    ] as const)
      for (const [table, columns] of Object.entries(map))
        for (const column of columns)
          expected.push(`column:${table}.${column}:${API}:${privilege}:false`);
    expect(added).toEqual(expected.sort());
    expect(added).toHaveLength(REVIEW_COLUMN_ACL_ENTRY_COUNT);
    expect(catalogAfter).toEqual(catalogBefore);
  });

  it("TC-SEC-DB-001-019 the live privileges on payment_bindings and the Case table equal the plan for every runtime role, and the runtime pools see exactly them (42501 for everything else)", async () => {
    expectGrantFile();
    expect(await checkoutPrivilegeMismatches(admin, true, true, true)).toEqual([]);
    const api = poolOf(API);
    await expectApiTableBehavior(api, admin, REVIEW_BINDINGS_TABLE, {
      tableSelect: false,
      select: union(
        ORDER_API_SELECT_COLUMNS[REVIEW_BINDINGS_TABLE],
        CHECKOUT_API_SELECT_COLUMNS[REVIEW_BINDINGS_TABLE],
        confirmationColumns(REVIEW_BINDINGS_TABLE, "SELECT"),
        reviewColumns(REVIEW_BINDINGS_TABLE, "SELECT"),
      ),
      insert: CHECKOUT_API_INSERT_COLUMNS[REVIEW_BINDINGS_TABLE] ?? [],
      update: reviewColumns(REVIEW_BINDINGS_TABLE, "UPDATE"),
    });
    await expectApiTableBehavior(api, admin, REVIEW_CASES_TABLE, {
      tableSelect: false,
      select: CASE_API_SELECT_COLUMNS,
      insert: union(CASE_API_INSERT_COLUMNS, reviewColumns(REVIEW_CASES_TABLE, "INSERT")),
      update: [],
    });
  });

  it("TC-SEC-DB-001-019 over the API TLS pool the statements of the confirmation's Binding and Case steps pass: the read of the Binding's id and Stripe identifiers, the read for another Binding with the same identifiers, the UPDATE of the four columns, the Case INSERT with payment_binding_id (ON CONFLICT DO NOTHING) and its reselect; a rollback leaves nothing", async () => {
    expectGrantFile();
    const eventId = await seedEvent(admin);
    const [profile] = await seedProfiles(admin, 1);
    if (!profile) throw new Error("fixture");
    const offering = await seedOffering(admin, eventId);
    const order = await seedOrder(admin, {
      profile,
      state: "AWAITING_PAYMENT",
      entry: [{ offering, quantity: 1 }],
      attempts: ["SUCCEEDED"],
    });
    const binding = async () =>
      (
        await admin.query(
          "SELECT to_jsonb(b) AS row FROM app.payment_bindings b WHERE order_id = $1",
          [order.id],
        )
      ).rows[0].row;
    const before = await binding();
    const client = await poolOf(API).connect();
    try {
      await client.query("BEGIN");
      try {
        const read = (
          await client.query(
            `SELECT id::text AS id, stripe_payment_intent_id, stripe_charge_id FROM app.payment_bindings
              WHERE order_id = $1::bigint`,
            [order.id],
          )
        ).rows[0];
        expect(read).toMatchObject({ stripe_payment_intent_id: null, stripe_charge_id: null });
        const duplicates = await client.query(
          `SELECT id FROM app.payment_bindings
            WHERE id <> $1::bigint AND (stripe_payment_intent_id = $2 OR stripe_charge_id = $3)`,
          [read.id, "pi_test_synthetic4bgrant", "ch_test_synthetic4bgrant"],
        );
        expect(duplicates.rows).toEqual([]);
        const updated = await client.query(
          `UPDATE app.payment_bindings
              SET stripe_payment_intent_id = $2, stripe_charge_id = $3, payment_completed_at = $4,
                  stripe_receipt_url = $5
            WHERE id = $1::bigint`,
          [
            read.id,
            "pi_test_synthetic4bgrant",
            "ch_test_synthetic4bgrant",
            new Date("2026-01-02T03:04:05.000Z"),
            "https://receipt.example.com/r/grant",
          ],
        );
        expect(updated.rowCount).toBe(1);
        const key = `r150:PAY_CONFIRMATION_INCONSISTENT:order:${order.ref}:epoch-1`;
        const insert = () =>
          client.query(
            `INSERT INTO app.consistency_review_cases (dedupe_key, reason_code, order_id, payment_binding_id, details)
             VALUES ($1, 'PAY_CONFIRMATION_INCONSISTENT', $2::bigint, $3::bigint, $4::jsonb)
             ON CONFLICT (dedupe_key) DO NOTHING RETURNING public_ref::text AS ref`,
            [key, order.id, read.id, JSON.stringify({ condition: "ALLOCATION_NOT_HELD" })],
          );
        expect((await insert()).rows).toHaveLength(1);
        expect((await insert()).rows).toEqual([]);
        const reselect = await client.query(
          "SELECT public_ref FROM app.consistency_review_cases WHERE dedupe_key = $1",
          [key],
        );
        expect(reselect.rows).toHaveLength(1);
      } finally {
        await client.query("ROLLBACK");
      }
    } finally {
      client.release();
    }
    expect(await binding()).toEqual(before);
    expect(
      (
        await admin.query(
          "SELECT count(*)::int AS n FROM app.consistency_review_cases WHERE order_id = $1",
          [order.id],
        )
      ).rows[0].n,
    ).toBe(0);
  });

  it("TC-SEC-DB-001-019 app_email_runtime and app_reconciliation_runtime gain nothing", async () => {
    expectGrantFile();
    for (const role of ["app_email_runtime", RECONCILIATION_ROLE]) {
      const pool = poolOf(role);
      for (const statement of [
        "UPDATE app.payment_bindings SET stripe_payment_intent_id = DEFAULT WHERE false",
        "UPDATE app.payment_bindings SET stripe_charge_id = DEFAULT, payment_completed_at = DEFAULT, stripe_receipt_url = DEFAULT WHERE false",
        "SELECT stripe_payment_intent_id, stripe_charge_id FROM app.payment_bindings",
        "INSERT INTO app.consistency_review_cases (dedupe_key, reason_code, payment_binding_id) VALUES (NULL, NULL, NULL)",
      ])
        await expect(pool.query(statement), `${role}: ${statement}`).rejects.toMatchObject({
          code: "42501",
        });
    }
  });
});
