// PR-L1-5b C1 (TC-SEC-DB-001-020, G2/G3, real PostgreSQL 17): the grants migration of the owner Entry Ticket reads
// (API-TKT-001 / 002). SEC-DB-001, SEC-DB-003, SPEC-140 §39, SPEC-180 §22.2, SPEC-100 §53, DB-TQR-002. The expected
// columns are written by hand in tests/harness/db/owner-ticket-runtime-grants.ts, which also holds the file name of the
// migration. Written before the migration exists, so every case fails until PR-L1-5b C2. Synthetic data only.
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, runMigrations } from "../../packages/db/src/index.ts";
import { catalogQuery } from "../../packages/db/src/schema-contract.ts";
import {
  CONFIRMATION_INSERT_COLUMNS,
  expectApiTableBehavior,
} from "../harness/db/confirmation-runtime-grants.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { aclSnapshot, ORDER_API_SELECT_COLUMNS } from "../harness/db/order-runtime-grants.ts";
import {
  expectedOwnerTicketAclSnapshotAdditions,
  OWNER_TICKET_MIGRATION_FILE,
  OWNER_TICKET_SELECT_COLUMNS,
  ownerTicketColumns,
} from "../harness/db/owner-ticket-runtime-grants.ts";
import { RUNTIME_ROLE_SERVICES } from "../harness/db/purchase-runtime-grants.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

const API = "app_api_runtime";
const REPO_MIGRATIONS = resolve(process.cwd(), "../packages/db/migrations");
const TIMEOUT = 90_000;

let admin: Client;
const roots: string[] = [];
const runtimes = new Map<string, ReturnType<typeof createDatabase>>();
let aclBefore: string[];
let aclAfter: string[];
let catalogBefore: unknown;
let catalogAfter: unknown;
let journal: string[];
let previousFile: string | undefined;
let present = false;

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
  const root = await mkdtemp(join(tmpdir(), "r39x-l5b-grants-"));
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
  const index = names.indexOf(OWNER_TICKET_MIGRATION_FILE);
  present = index >= 0;
  const previous = present ? names.slice(0, index) : names;
  previousFile = previous.at(-1);
  await inCwd(await copySet(previous), () => prepareFoundationDatabase(admin));
  await installSyntheticDirectory(admin);
  aclBefore = await aclSnapshot(admin, []);
  catalogBefore = (await admin.query(catalogQuery)).rows[0].catalog;
  if (present) {
    const nextRoot = await copySet(names.slice(0, index + 1));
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
  catalogAfter = (await admin.query(catalogQuery)).rows[0].catalog;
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
}, TIMEOUT);

afterAll(async () => {
  try {
    for (const runtime of runtimes.values()) await runtime.close();
    await admin?.end();
  } finally {
    for (const root of roots) await rm(root, { recursive: true, force: true });
  }
});

const expectFile = () =>
  expect(present, `migration ${OWNER_TICKET_MIGRATION_FILE} exists`).toBe(true);
const poolOf = (role: string) => {
  const runtime = runtimes.get(role);
  if (!runtime) throw new Error(`no pool for ${role}`);
  return runtime.pool;
};

describe("TC-SEC-DB-001-020 the owner Entry Ticket grants give app_api_runtime exactly the planned SELECT columns (SEC-DB-001, SEC-DB-003, DB-TQR-002, SPEC-180 §22.2)", () => {
  it("TC-SEC-DB-001-020 the file is two column-level SELECT GRANT statements to app_api_runtime only and follows the previous migration in the journal", async () => {
    expectFile();
    const version = OWNER_TICKET_MIGRATION_FILE.slice(0, -4);
    expect(journal.at(-1)).toBe(version);
    expect(journal.at(-2)).toBe((previousFile as string).slice(0, -4));
    const source = await readFile(resolve(REPO_MIGRATIONS, OWNER_TICKET_MIGRATION_FILE), "utf8");
    const statements = source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/--[^\n]*/g, "")
      .split(";")
      .map((part) => part.replace(/\s+/g, " ").trim())
      .filter(Boolean);
    const grant = new RegExp(`^GRANT SELECT \\(([^)]*)\\) ON app\\.([a-z_]+) TO ${API}$`);
    const parsed: Record<string, string[]> = {};
    for (const statement of statements) {
      const match = grant.exec(statement);
      if (!match) throw new Error(`unexpected statement: ${statement}`);
      parsed[match[2] as string] = (match[1] as string)
        .split(",")
        .map((c) => c.trim())
        .sort();
    }
    expect(statements).toHaveLength(2);
    expect(parsed).toEqual(
      Object.fromEntries(
        Object.entries(OWNER_TICKET_SELECT_COLUMNS).map(([t, c]) => [t, [...c].sort()]),
      ),
    );
  });

  it("TC-SEC-DB-001-020 it adds exactly those column ACL entries (none grantable, no table ACL, no other role or PUBLIC), takes none away and holds no DDL", async () => {
    expectFile();
    expect(aclBefore.length).toBeGreaterThan(0);
    expect(aclBefore.filter((entry) => !aclAfter.includes(entry))).toEqual([]);
    expect(aclAfter.filter((entry) => !aclBefore.includes(entry))).toEqual(
      expectedOwnerTicketAclSnapshotAdditions(),
    );
    expect(catalogAfter).toEqual(catalogBefore);
  });

  it("TC-SEC-DB-001-020 over the API TLS pool only the granted columns of entry_tickets and entry_checkins read (42501 for everything else), and nothing is possible on qr_tokens", async () => {
    expectFile();
    const api = poolOf(API);
    await expectApiTableBehavior(api, admin, "entry_tickets", {
      tableSelect: false,
      select: [
        ...(ORDER_API_SELECT_COLUMNS.entry_tickets ?? []),
        ...ownerTicketColumns("entry_tickets"),
      ],
      insert: CONFIRMATION_INSERT_COLUMNS.entry_tickets ?? [],
      update: [],
    });
    await expectApiTableBehavior(api, admin, "entry_checkins", {
      tableSelect: false,
      select: ownerTicketColumns("entry_checkins"),
      insert: [],
      update: [],
    });
    for (const column of ["valid_from", "valid_until", "state_changed_at", "order_purpose"])
      await expect(api.query(`SELECT ${column} FROM app.entry_tickets`)).rejects.toMatchObject({
        code: "42501",
      });
    for (const statement of [
      "SELECT 1 FROM app.qr_tokens",
      "SELECT id FROM app.qr_tokens",
      "INSERT INTO app.qr_tokens DEFAULT VALUES",
      "UPDATE app.qr_tokens SET lifecycle_state = 'REVOKED' WHERE false",
      "DELETE FROM app.qr_tokens WHERE false",
    ])
      await expect(api.query(statement), statement).rejects.toMatchObject({ code: "42501" });
  });

  it("TC-SEC-DB-001-020 the other runtime roles read nothing of the two tables", async () => {
    expectFile();
    for (const [role] of RUNTIME_ROLE_SERVICES) {
      if (role === API) continue;
      for (const [table, columns] of Object.entries(OWNER_TICKET_SELECT_COLUMNS))
        for (const column of columns)
          await expect(
            poolOf(role).query(`SELECT ${column} FROM app.${table}`),
            `${role} ${table}.${column}`,
          ).rejects.toMatchObject({ code: "42501" });
    }
  });
});
