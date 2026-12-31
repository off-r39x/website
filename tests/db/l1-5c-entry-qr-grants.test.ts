// PR-L1-5c C1 (TC-SEC-DB-001-021, G2/G3, real PostgreSQL 17): the grants migration of the Entry QR display
// (API-TKT-003, UCR-110-035). SEC-DB-001, SEC-DB-003, SPEC-140 §39, SPEC-180 §22.2, SPEC-100 §53, DB-TQR-002. The
// expected columns are written by hand in tests/harness/db/owner-ticket-qr-runtime-grants.ts, which also holds the file
// name of the migration. Written before the migration exists, so every case fails until PR-L1-5c C2. Synthetic data only.
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, runMigrations } from "../../packages/db/src/index.ts";
import { catalogQuery } from "../../packages/db/src/schema-contract.ts";
import {
  REVIEW_CASES_TABLE,
  reviewColumns,
} from "../harness/db/confirmation-review-runtime-grants.ts";
import { expectApiTableBehavior } from "../harness/db/confirmation-runtime-grants.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { seedEvent } from "../harness/db/order-release-fixtures.ts";
import {
  aclSnapshot,
  CASE_API_INSERT_COLUMNS,
  CASE_API_SELECT_COLUMNS,
} from "../harness/db/order-runtime-grants.ts";
import { seedQrTicket } from "../harness/db/owner-ticket-qr-fixtures.ts";
import {
  expectedOwnerTicketQrAclSnapshotAdditions,
  OWNER_TICKET_QR_INSERT_COLUMNS,
  OWNER_TICKET_QR_MIGRATION_FILE,
  OWNER_TICKET_QR_SELECT_COLUMNS,
  ownerTicketQrColumns,
} from "../harness/db/owner-ticket-qr-runtime-grants.ts";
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
  const root = await mkdtemp(join(tmpdir(), "r39x-l5c-grants-"));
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
  const index = names.indexOf(OWNER_TICKET_QR_MIGRATION_FILE);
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
  expect(present, `migration ${OWNER_TICKET_QR_MIGRATION_FILE} exists`).toBe(true);
const poolOf = (role: string) => {
  const runtime = runtimes.get(role);
  if (!runtime) throw new Error(`no pool for ${role}`);
  return runtime.pool;
};

const sorted = (list: readonly string[]) => [...list].sort();

describe("TC-SEC-DB-001-021 the Entry QR display grants give app_api_runtime exactly the planned column privileges (SEC-DB-001, SEC-DB-003, DB-TQR-002, SPEC-180 §22.2)", () => {
  it("TC-SEC-DB-001-021 the file is two column-level GRANT statements to app_api_runtime only and follows the previous migration in the journal", async () => {
    expectFile();
    const version = OWNER_TICKET_QR_MIGRATION_FILE.slice(0, -4);
    expect(journal.at(-1)).toBe(version);
    expect(journal.at(-2)).toBe((previousFile as string).slice(0, -4));
    const source = await readFile(resolve(REPO_MIGRATIONS, OWNER_TICKET_QR_MIGRATION_FILE), "utf8");
    const statements = source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/--[^\n]*/g, "")
      .split(";")
      .map((part) => part.replace(/\s+/g, " ").trim())
      .filter(Boolean);
    const grant = new RegExp(
      `^GRANT SELECT \\(([^)]*)\\), INSERT \\(([^)]*)\\) ON app\\.([a-z_]+) TO ${API}$`,
    );
    const columns = (list: string) => sorted(list.split(",").map((c) => c.trim()));
    const select: Record<string, string[]> = {};
    const insert: Record<string, string[]> = {};
    for (const statement of statements) {
      const match = grant.exec(statement);
      if (!match) throw new Error(`unexpected statement: ${statement}`);
      select[match[3] as string] = columns(match[1] as string);
      insert[match[3] as string] = columns(match[2] as string);
    }
    expect(statements).toHaveLength(2);
    const expected = (map: Readonly<Record<string, readonly string[]>>) =>
      Object.fromEntries(Object.entries(map).map(([t, c]) => [t, sorted(c)]));
    expect(select).toEqual(expected(OWNER_TICKET_QR_SELECT_COLUMNS));
    expect(insert).toEqual(expected(OWNER_TICKET_QR_INSERT_COLUMNS));
  });

  it("TC-SEC-DB-001-021 it adds exactly the fourteen column ACL entries (none grantable, no table ACL, no other role or PUBLIC), takes none away and holds no DDL", async () => {
    expectFile();
    expect(aclBefore.length).toBeGreaterThan(0);
    expect(expectedOwnerTicketQrAclSnapshotAdditions()).toHaveLength(14);
    expect(aclBefore.filter((entry) => !aclAfter.includes(entry))).toEqual([]);
    expect(aclAfter.filter((entry) => !aclBefore.includes(entry))).toEqual(
      expectedOwnerTicketQrAclSnapshotAdditions(),
    );
    expect(catalogAfter).toEqual(catalogBefore);
  });

  it("TC-SEC-DB-001-021 over the API TLS pool only the granted columns of qr_tokens and of the Case table are usable: everything else, UPDATE, DELETE, row locks, id and karaoke_ticket_id are 42501", async () => {
    expectFile();
    const api = poolOf(API);
    await expectApiTableBehavior(api, admin, "qr_tokens", {
      tableSelect: false,
      select: ownerTicketQrColumns("qr_tokens", "SELECT"),
      insert: ownerTicketQrColumns("qr_tokens", "INSERT"),
      update: [],
    });
    await expectApiTableBehavior(api, admin, REVIEW_CASES_TABLE, {
      tableSelect: false,
      select: [...CASE_API_SELECT_COLUMNS, ...ownerTicketQrColumns(REVIEW_CASES_TABLE, "SELECT")],
      insert: [
        ...CASE_API_INSERT_COLUMNS,
        ...reviewColumns(REVIEW_CASES_TABLE, "INSERT"),
        ...ownerTicketQrColumns(REVIEW_CASES_TABLE, "INSERT"),
      ],
      update: [],
    });
    for (const statement of [
      "SELECT id FROM app.qr_tokens",
      "SELECT purpose FROM app.qr_tokens",
      "SELECT karaoke_ticket_id FROM app.qr_tokens",
      "SELECT entry_ticket_id FROM app.qr_tokens FOR UPDATE",
      "UPDATE app.qr_tokens SET lifecycle_state = 'REVOKED' WHERE false",
      "DELETE FROM app.qr_tokens WHERE false",
      // The Ticket itself is still not lockable by the API role: the provisioning takes no explicit lock.
      "SELECT id FROM app.entry_tickets WHERE false FOR UPDATE",
      "SELECT id FROM app.entry_tickets WHERE false FOR SHARE",
    ])
      await expect(api.query(statement), statement).rejects.toMatchObject({ code: "42501" });
  });

  it("TC-SEC-DB-001-021 the granted SELECT columns are enough for INSERT ... ON CONFLICT on the partial unique index, and the loser writes nothing", async () => {
    expectFile();
    const ticket = await seedQrTicket(admin, await seedEvent(admin));
    const statement = `INSERT INTO app.qr_tokens (format_version, purpose, entry_ticket_id, lifecycle_state,
                          lookup_digest, protected_token_material, protection_key_version)
        VALUES ('r39x1', 'ENTRY', $1::bigint, 'ACTIVE', $2, $3, 1)
        ON CONFLICT (entry_ticket_id) WHERE lifecycle_state = 'ACTIVE' AND entry_ticket_id IS NOT NULL DO NOTHING`;
    const values = (fill: number) => [
      ticket.id.toString(),
      Buffer.alloc(32, fill),
      Buffer.alloc(61, fill),
    ];
    expect((await poolOf(API).query(statement, values(1))).rowCount).toBe(1);
    expect((await poolOf(API).query(statement, values(2))).rowCount).toBe(0);
  });

  it("TC-SEC-DB-001-021 the other runtime roles get nothing of qr_tokens and no entry_ticket_id of the Case table", async () => {
    expectFile();
    for (const [role] of RUNTIME_ROLE_SERVICES) {
      if (role === API) continue;
      for (const [table, columns] of Object.entries(OWNER_TICKET_QR_SELECT_COLUMNS))
        for (const column of columns)
          await expect(
            poolOf(role).query(`SELECT ${column} FROM app.${table}`),
            `${role} ${table}.${column}`,
          ).rejects.toMatchObject({ code: "42501" });
      await expect(
        poolOf(role).query("INSERT INTO app.qr_tokens DEFAULT VALUES"),
        role,
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        poolOf(role).query(
          "INSERT INTO app.consistency_review_cases (entry_ticket_id) VALUES (NULL)",
        ),
        role,
      ).rejects.toMatchObject({ code: "42501" });
    }
  });
});
