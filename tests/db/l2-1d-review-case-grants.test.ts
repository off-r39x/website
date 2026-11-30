import { copyFile, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client, type Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, openConsistencyReviewCase } from "../../packages/db/src/index.ts";
import { catalogSatisfies } from "../../packages/db/src/readiness.ts";
import { catalogQuery } from "../../packages/db/src/schema-contract.ts";
import {
  CONSISTENCY_REVIEW_CASES,
  CROSS_FUNCTIONAL_SEQUENCES,
  NOTIFICATION_REQUESTS,
} from "../harness/db/cross-functional-golden.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import {
  ALL_RUNTIME_ROLES,
  COLUMN_PRIVILEGES,
  columnAclEntries,
  RUNTIME_ROLE_SERVICES,
  TABLE_PRIVILEGES,
  tableAcl,
} from "../harness/db/purchase-runtime-grants.ts";

// PR-L2-1d: migration 0012 gives app_api_runtime, and only it, the column privileges API-AUTH-003 needs to open a
// Consistency Review Case (REL-AUTH-009, REL-REC-016): SELECT on five columns (RETURNING public_ref, the reselect by
// dedupe_key, the count of resolved Cases of an Auth Subject) and INSERT on three (SEC-DB-001..003, DB-FK-004,
// SPEC-100 §43 / §53, SPEC-180 §22.2). Real PostgreSQL 17 (TST-GEN-004, TST-DB-001, DEV-TST-003). The expected sets are
// hand-written constants, never read from the live database or from the migration. All data is synthetic. A role
// guards which columns may be written, not their values: the CHECKs and the repository decide the values.
//
// The database holds the migrations up to 0012 only, applied from a temporary copy of the repository migrations (as
// in l1-2c0-purchase-grants.test.ts), so a later migration does not change what this file checks. For the same reason
// the catalog after 0012 is compared with the 0010 fixture (fixtures/db/required-catalog-0010.json): 0011 and 0012
// are GRANT-only and the required catalog records no ACL.

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

const REPO_MIGRATIONS = resolve(process.cwd(), "../packages/db/migrations");
const PREVIOUS_VERSION = "0011_purchase_runtime_grants";
const CATALOG_0010 = resolve(process.cwd(), "fixtures/db/required-catalog-0010.json");
const REASON = "AUTH_PROFILE_RELATION_INCONSISTENT";
const API_ROLE = "app_api_runtime";
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SUBJECT = "00000000-0000-4000-8000-0000001d0001";

/** Hand-written from the plan (D-7): the columns of app.consistency_review_cases app_api_runtime may read. */
const API_SELECT_COLUMNS = [
  "public_ref",
  "dedupe_key",
  "reason_code",
  "auth_subject",
  "resolved_at",
] as const;
/** The columns it may write; public_ref, opened_at and details come from DB defaults. */
const API_INSERT_COLUMNS = ["dedupe_key", "reason_code", "auth_subject"] as const;
/** Columns of the Case table the API must not read or write (the ten target FKs and id are probed by one each). */
const UNGRANTED_COLUMNS = [
  "id",
  "opened_at",
  "details",
  "resolution_note",
  "order_id",
  "goods_order_item_id",
] as const;
const sorted = (values: readonly string[]) => [...values].sort();

let admin: Client;
const runtimes = new Map<string, ReturnType<typeof createDatabase>>();
const poolOf = (role: string): Pool => {
  const runtime = runtimes.get(role);
  if (!runtime) throw new Error(`runtime pool ${role} is not open`);
  return runtime.pool;
};
let migrationRoot: string | undefined;

async function inCwd<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const before = process.cwd();
  process.chdir(dir);
  try {
    return await fn();
  } finally {
    process.chdir(before);
  }
}

/** A temporary copy of the repository migrations up to and including 0012, laid out as migrationIdentities expects. */
async function migrationsThrough0012(): Promise<string> {
  const names = (await readdir(REPO_MIGRATIONS)).filter((file) => file.endsWith(".sql")).sort();
  const last = names.findIndex((file) => file.startsWith("0012_"));
  if (last < 0) throw new Error("migration 0012_*.sql is missing");
  const root = await mkdtemp(join(tmpdir(), "r39x-l21d-grants-"));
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
  migrationRoot = await migrationsThrough0012();
  await inCwd(migrationRoot, () => prepareFoundationDatabase(admin));
  await installSyntheticDirectory(admin);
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
    if (migrationRoot) await rm(migrationRoot, { recursive: true, force: true });
  }
});

/** Runs `work` on an app_api_runtime connection inside a transaction that is always rolled back. */
async function inRuntimeTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await poolOf(API_ROLE).connect();
  try {
    await client.query("BEGIN");
    try {
      return await work(client);
    } finally {
      await client.query("ROLLBACK");
    }
  } finally {
    client.release();
  }
}
const countCases = async (): Promise<number> =>
  Number(
    (await admin.query(`SELECT count(*) AS n FROM app.${CONSISTENCY_REVIEW_CASES}`)).rows[0].n,
  );

describe("TC-SEC-DB-001-009 migration 0012 grants app_api_runtime exactly the Consistency Review Case privileges of API-AUTH-003 (SEC-DB-001..003, DB-FK-004, SPEC-100 §53, SPEC-180 §22.2, real PostgreSQL 17)", () => {
  it("TC-SEC-DB-001-009 the 0012 file is two GRANT statements to app_api_runtime only (column-level SELECT of five columns, column-level INSERT of three) and follows 0011 in the journal", async () => {
    const files = (await readdir(REPO_MIGRATIONS)).filter((file) => file.endsWith(".sql")).sort();
    const file = files.find((name) => name.startsWith("0012_"));
    expect(file, "migration 0012_*.sql exists").toBeDefined();
    expect(files[files.indexOf(file as string) - 1]).toBe(`${PREVIOUS_VERSION}.sql`);
    const journal = (
      await admin.query('SELECT version FROM app.schema_migrations ORDER BY version COLLATE "C"')
    ).rows.map((row) => row.version as string);
    const position = journal.indexOf((file as string).slice(0, -4));
    expect(position, "0012 is applied").toBeGreaterThan(0);
    expect(journal[position - 1]).toBe(PREVIOUS_VERSION);
    expect(journal.at(-1), "nothing after 0012 is applied").toBe((file as string).slice(0, -4));

    const source = await readFile(resolve(REPO_MIGRATIONS, file as string), "utf8");
    const body = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/--[^\n]*/g, "");
    const statements = body
      .split(";")
      .map((part) => part.replace(/\s+/g, " ").trim())
      .filter(Boolean);
    expect(statements).toHaveLength(2);
    for (const statement of statements) {
      expect(statement, statement).toMatch(/^GRANT (SELECT|INSERT) \(/);
      expect(statement, statement).toMatch(
        new RegExp(` ON app\\.${CONSISTENCY_REVIEW_CASES} TO ${API_ROLE}$`),
      );
    }
    for (const forbidden of [
      /\bPUBLIC\b/i,
      /app_email_runtime|app_reconciliation_runtime|app_runtime\b|app_migrator/,
      /notification_requests/,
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
    ])
      expect(body, String(forbidden)).not.toMatch(forbidden);

    const columnsOf = (privilege: string): string[] | undefined => {
      const statement = statements.find((value) => value.startsWith(`GRANT ${privilege} (`));
      const match = new RegExp(`^GRANT ${privilege} \\(([^)]*)\\) ON `).exec(statement ?? "");
      return match?.[1]?.split(",").map((column) => column.trim());
    };
    expect(sorted(columnsOf("SELECT") ?? [])).toEqual(sorted(API_SELECT_COLUMNS));
    expect(sorted(columnsOf("INSERT") ?? [])).toEqual(sorted(API_INSERT_COLUMNS));
  });

  it("TC-SEC-DB-001-009 the live privileges equal the plan: app_api_runtime holds the eight column privileges and nothing else, no other runtime role and no PUBLIC holds any, on both cross-functional tables", async () => {
    const live = (
      await admin.query(
        `SELECT c.relname AS table_name, array_agg(a.attname::text ORDER BY a.attnum) AS columns
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
          WHERE n.nspname = 'app' AND c.relname = ANY($1) GROUP BY c.relname`,
        [[CONSISTENCY_REVIEW_CASES, NOTIFICATION_REQUESTS]],
      )
    ).rows as { table_name: string; columns: string[] }[];
    expect(live.map((row) => row.table_name).sort()).toEqual(
      sorted([CONSISTENCY_REVIEW_CASES, NOTIFICATION_REQUESTS]),
    );
    // Every column the plan names exists (a typo cannot make the comparison vacuous).
    const caseColumns = live.find((row) => row.table_name === CONSISTENCY_REVIEW_CASES)?.columns;
    for (const column of [...API_SELECT_COLUMNS, ...API_INSERT_COLUMNS, ...UNGRANTED_COLUMNS])
      expect(caseColumns, column).toContain(column);

    const roles = [...ALL_RUNTIME_ROLES, "public"];
    const expectedColumn = (role: string, table: string, column: string, privilege: string) =>
      role === API_ROLE &&
      table === CONSISTENCY_REVIEW_CASES &&
      ((privilege === "SELECT" && (API_SELECT_COLUMNS as readonly string[]).includes(column)) ||
        (privilege === "INSERT" && (API_INSERT_COLUMNS as readonly string[]).includes(column)));
    const mismatches: string[] = [];
    for (const { table_name: table, columns } of live)
      for (const role of roles) {
        for (const privilege of TABLE_PRIVILEGES) {
          const allowed = (
            await admin.query("SELECT has_table_privilege($1, $2, $3) AS allowed", [
              role,
              `app.${table}`,
              privilege,
            ])
          ).rows[0].allowed;
          // No table-level privilege for anybody: the columns are the only way in.
          if (allowed !== false) mismatches.push(`${role} ${privilege} on ${table} (table)`);
        }
        for (const privilege of COLUMN_PRIVILEGES)
          for (const column of columns) {
            const allowed = (
              await admin.query("SELECT has_column_privilege($1, $2, $3, $4) AS allowed", [
                role,
                `app.${table}`,
                column,
                privilege,
              ])
            ).rows[0].allowed;
            if (allowed !== expectedColumn(role, table, column, privilege))
              mismatches.push(`${role} ${privilege} on ${table}.${column}: got ${allowed}`);
          }
      }
    expect(mismatches).toEqual([]);

    // The ACLs: only the owner on the tables; the column ACL of the Case table is exactly the eight entries.
    for (const table of [CONSISTENCY_REVIEW_CASES, NOTIFICATION_REQUESTS]) {
      const acl = await tableAcl(admin, table);
      expect(acl.ownerPresent, `${table}: owner`).toBe(true);
      expect(acl.others, table).toEqual([]);
    }
    expect(await columnAclEntries(admin, [CONSISTENCY_REVIEW_CASES])).toEqual(
      sorted([
        ...API_SELECT_COLUMNS.map(
          (c) => `${CONSISTENCY_REVIEW_CASES}.${c}:${API_ROLE}:SELECT:false`,
        ),
        ...API_INSERT_COLUMNS.map(
          (c) => `${CONSISTENCY_REVIEW_CASES}.${c}:${API_ROLE}:INSERT:false`,
        ),
      ]),
    );
    expect(await columnAclEntries(admin, [NOTIFICATION_REQUESTS])).toEqual([]);
    for (const sequence of CROSS_FUNCTIONAL_SEQUENCES)
      for (const role of roles)
        expect(
          (
            await admin.query(
              "SELECT has_sequence_privilege($1, $2, 'USAGE,SELECT,UPDATE') AS allowed",
              [role, `app.${sequence}`],
            )
          ).rows[0].allowed,
          `${role} ${sequence}`,
        ).toBe(false);
  });

  it("TC-SEC-DB-001-009 the catalog after 0012 equals the 0010 required catalog exactly (0012 holds no DDL)", async () => {
    const catalog = (await admin.query(catalogQuery)).rows[0].catalog;
    const catalog0010 = JSON.parse(await readFile(CATALOG_0010, "utf8"));
    expect(catalogSatisfies(catalog, catalog0010, "exact")).toBe(true);
  });

  // The statement of openConsistencyReviewCase as it is built from the table declaration: PostgreSQL asks for the INSERT
  // privilege of every column the statement names, DEFAULT ones included, so this case also proves that the grant of
  // 0012 and the adapter's statement agree.
  it("TC-SEC-DB-001-009 app_api_runtime opens a Case through openConsistencyReviewCase and converges on it; the rollback leaves no row", async () => {
    const before = await countCases();
    await inRuntimeTransaction(async (client) => {
      const opened = await openConsistencyReviewCase(client, {
        reasonCode: REASON,
        authSubject: SUBJECT,
        epoch: 1,
      } as never);
      expect(opened).toMatchObject({ status: "opened", resolved: false });
      expect(String((opened as { caseRef: string }).caseRef)).toMatch(UUID_V4);
      // The converging reselect by dedupe_key (the SELECT grant of five columns).
      expect(
        await openConsistencyReviewCase(client, {
          reasonCode: REASON,
          authSubject: SUBJECT,
          epoch: 1,
        } as never),
      ).toMatchObject({ status: "existing", resolved: false });
    });
    expect(await countCases()).toBe(before);
  });

  it("TC-SEC-DB-001-009 app_api_runtime runs the observation statement (the Profile select and the resolved Case count in one statement)", async () => {
    // This hand-written statement only shows that the granted columns suffice for the shape of the observation. The
    // statement the repository really sends is not copied here: the privileges it needs are exercised by running the
    // repository as app_api_runtime in TC-REL-AUTH-009-001 (tests/db/l2-1d-profile-review-case-repository.test.ts).
    await inRuntimeTransaction(async (client) => {
      const observation = await client.query(
        `SELECT public_ref, display_name, updated_at, NULL::integer AS resolved_cases
           FROM app.business_profiles WHERE auth_subject = $1
         UNION ALL
         SELECT NULL::uuid, NULL::text, NULL::timestamptz, count(*)::integer
           FROM app.${CONSISTENCY_REVIEW_CASES}
          WHERE reason_code = $2 AND auth_subject = $3 AND resolved_at IS NOT NULL
         HAVING NOT EXISTS (SELECT 1 FROM app.business_profiles WHERE auth_subject = $4)`,
        [SUBJECT, REASON, SUBJECT, SUBJECT],
      );
      expect(observation.rows).toEqual([
        { public_ref: null, display_name: null, updated_at: null, resolved_cases: 0 },
      ]);
    });
  });

  it("TC-SEC-DB-001-009 every other column, UPDATE, DELETE, TRUNCATE and the row locks are refused to app_api_runtime with 42501; notification_requests is closed to every runtime role; the other roles are refused the Case table", async () => {
    const api = poolOf(API_ROLE);
    const refused = [
      ...UNGRANTED_COLUMNS.map((column) => `SELECT ${column} FROM app.${CONSISTENCY_REVIEW_CASES}`),
      `SELECT * FROM app.${CONSISTENCY_REVIEW_CASES}`,
      // INSERT of the three granted columns plus one ungranted column: the privilege error is the only possible 42501.
      ...["details", "resolution_note", "resolved_at", "public_ref", "opened_at", "order_id"].map(
        (column) =>
          `INSERT INTO app.${CONSISTENCY_REVIEW_CASES} (dedupe_key, reason_code, auth_subject, ${column}) VALUES (NULL, NULL, NULL, NULL)`,
      ),
      `UPDATE app.${CONSISTENCY_REVIEW_CASES} SET resolved_at = resolved_at WHERE false`,
      `UPDATE app.${CONSISTENCY_REVIEW_CASES} SET details = details WHERE false`,
      `DELETE FROM app.${CONSISTENCY_REVIEW_CASES} WHERE false`,
      `TRUNCATE app.${CONSISTENCY_REVIEW_CASES}`,
      `SELECT public_ref FROM app.${CONSISTENCY_REVIEW_CASES} FOR UPDATE`,
      `SELECT public_ref FROM app.${CONSISTENCY_REVIEW_CASES} FOR SHARE`,
      `SELECT 1 FROM app.${NOTIFICATION_REQUESTS}`,
      `INSERT INTO app.${NOTIFICATION_REQUESTS} DEFAULT VALUES`,
      `UPDATE app.${NOTIFICATION_REQUESTS} SET state = state WHERE false`,
      `DELETE FROM app.${NOTIFICATION_REQUESTS} WHERE false`,
      `TRUNCATE app.${NOTIFICATION_REQUESTS}`,
    ];
    for (const statement of refused)
      await expect(api.query(statement), `${API_ROLE}: ${statement}`).rejects.toMatchObject({
        code: "42501",
      });
    for (const role of ["app_email_runtime", "app_reconciliation_runtime"])
      for (const table of [CONSISTENCY_REVIEW_CASES, NOTIFICATION_REQUESTS])
        for (const statement of [
          `SELECT 1 FROM app.${table}`,
          `INSERT INTO app.${table} DEFAULT VALUES`,
          `UPDATE app.${table} SET ${table === NOTIFICATION_REQUESTS ? "state" : "resolved_at"} = ${table === NOTIFICATION_REQUESTS ? "state" : "resolved_at"} WHERE false`,
          `DELETE FROM app.${table} WHERE false`,
          `TRUNCATE app.${table}`,
        ])
          await expect(
            poolOf(role).query(statement),
            `${role}: ${statement}`,
          ).rejects.toMatchObject({ code: "42501" });
  });
});
