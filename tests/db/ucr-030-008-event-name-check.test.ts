import { randomUUID } from "node:crypto";
import { readdir, rm } from "node:fs/promises";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../../packages/db/src/index.ts";
import { requiredCatalog } from "../../packages/db/src/schema-contract.ts";
import {
  copyMigrationSet,
  EVENT_NAME_CHECK,
  EVENT_NAME_CHECK_DEFINITION,
  EXISTING_EVENT_NAME_CHECK,
  EXISTING_EVENT_NAME_CHECK_DEFINITION,
  eventNameMigrationIndex,
  inCwd,
  REPO_MIGRATIONS,
} from "../harness/db/event-name-migration.ts";
import { prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { lineBreakNames, singleLineNames } from "../harness/event-name-cases.ts";

// UCR-030-008 (SPEC-030 BR-EVT-006): the CHECK ck_events_name_single_line of SPEC-100 section 13.1 on real
// PostgreSQL 17 (TST-GEN-004, TST-DB-001, G3; SPEC-170 TST-DB-012).
//
// TC-DB-012-001 (TST-DB-012 (1)) runs on this file's database with every migration applied: each name is written in its
// own savepoint inside a transaction that the case rolls back, and a refusal is identified by SQLSTATE 23514 and the
// constraint name (TST-DB-005), never by the message text.
// TC-DB-012-002 (TST-DB-012 (2), SPEC-100 section 61, DB-MIG-005) runs on a second database created by this file,
// migrated only up to the migration before the Event name file (a temporary copy of the repository migrations, as in
// the old-build readiness tests): a committed Event whose name holds LF, CR or CRLF makes the production runner fail
// with 23514 naming the CHECK, change no row, leave the journal where it was and leave no constraint behind (not even
// NOT VALID). Once the name is put back the same database takes the migration and the CHECK exists validated.
// TC-DB-012-003 (TST-DB-012 (3)) reads the existing ck_events_name before and after that migration and in the required
// catalog: its definition is unchanged. The migration file is found by its name after the number, so a renumbering
// before the merge keeps this file valid. Synthetic data only.

const sourceUrl = process.env.TEST_DATABASE_URL;
if (!sourceUrl || !process.env.TEST_DATABASE_CA)
  throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

const TIMEOUT = 120_000;
const BASE = "合成イベント";

type Outcome = "accepted" | { code: string | undefined; constraint: string | undefined };

let admin: Client;

beforeAll(async () => {
  admin = new Client({ connectionString: sourceUrl });
  await admin.connect();
  await expectUtcReadCommitted(admin);
  await prepareFoundationDatabase(admin);
}, TIMEOUT);

afterAll(async () => {
  await admin?.end();
});

/** TST-DB-002: setup and migration sessions run in UTC and READ COMMITTED. */
async function expectUtcReadCommitted(client: Client): Promise<void> {
  expect((await client.query("SHOW TimeZone")).rows[0].TimeZone).toBe("UTC");
  expect((await client.query("SHOW transaction_isolation")).rows[0].transaction_isolation).toBe(
    "read committed",
  );
}

/** Inserts an Event with `name` in a savepoint of the open transaction and reports the outcome. */
async function tryEventName(client: Client, name: string): Promise<Outcome> {
  await client.query("SAVEPOINT name_case");
  try {
    const stored = await client.query("INSERT INTO app.events(name) VALUES ($1) RETURNING name", [
      name,
    ]);
    expect(stored.rows[0].name, "the stored name is the value written").toBe(name);
    await client.query("RELEASE SAVEPOINT name_case");
    return "accepted";
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT name_case");
    const failure = error as { code?: string; constraint?: string };
    return { code: failure.code, constraint: failure.constraint };
  }
}

async function constraintsOfEvents(
  client: Client,
): Promise<{ name: string; definition: string; validated: boolean }[]> {
  return (
    await client.query(
      `SELECT conname, pg_get_constraintdef(oid) AS definition, convalidated FROM pg_constraint
        WHERE conrelid = 'app.events'::regclass AND contype = 'c' ORDER BY conname COLLATE "C"`,
    )
  ).rows.map((row) => ({
    name: row.conname as string,
    definition: row.definition as string,
    validated: row.convalidated as boolean,
  }));
}

describe("TC-DB-012-001 ck_events_name_single_line refuses an Event name with CR or LF and accepts any other name (TST-DB-012 (1), SPEC-100 section 13.1, real PostgreSQL 17)", () => {
  it("TC-DB-012-001 the CHECK exists on app.events, validated, with the SPEC-100 section 13.1 expression", async () => {
    const constraints = await constraintsOfEvents(admin);
    expect(constraints).toContainEqual({
      name: EVENT_NAME_CHECK,
      definition: EVENT_NAME_CHECK_DEFINITION,
      validated: true,
    });
  });

  it(
    "TC-DB-012-001 LF, CR and CRLF at the start, in the middle and at the end are each 23514 ck_events_name_single_line; nothing is committed",
    async () => {
      await admin.query("BEGIN");
      try {
        for (const [label, name] of lineBreakNames(BASE))
          expect(await tryEventName(admin, name), label).toEqual({
            code: "23514",
            constraint: EVENT_NAME_CHECK,
          });
        for (const name of ["\n", "\r", "\r\n"])
          expect(await tryEventName(admin, name), JSON.stringify(name)).toEqual({
            code: "23514",
            constraint: EVENT_NAME_CHECK,
          });
      } finally {
        await admin.query("ROLLBACK");
      }
      expect((await admin.query("SELECT count(*)::int AS n FROM app.events")).rows[0].n).toBe(0);
    },
    TIMEOUT,
  );

  it(
    "TC-DB-012-001 a name without CR or LF is accepted and stored as written: inner spaces, a tab, VT, FF, U+0085, U+2028, U+2029 and surrounding spaces (the CHECK is CR and LF only)",
    async () => {
      await admin.query("BEGIN");
      try {
        for (const [label, name] of singleLineNames(BASE))
          expect(await tryEventName(admin, name), label).toBe("accepted");
        expect(await tryEventName(admin, "A"), "one character").toBe("accepted");
      } finally {
        await admin.query("ROLLBACK");
      }
    },
    TIMEOUT,
  );

  it(
    "TC-DB-012-001 an empty name is still refused by ck_events_name, not by the new CHECK; an UPDATE that puts an LF into a stored name is refused and the row keeps its name",
    async () => {
      await admin.query("BEGIN");
      try {
        expect(await tryEventName(admin, "")).toEqual({
          code: "23514",
          constraint: EXISTING_EVENT_NAME_CHECK,
        });
        const id = (
          await admin.query("INSERT INTO app.events(name) VALUES ($1) RETURNING id", [BASE])
        ).rows[0].id as string;
        await admin.query("SAVEPOINT update_case");
        const failure = await admin
          .query("UPDATE app.events SET name = $2 WHERE id = $1", [id, `${BASE}\n二行目`])
          .then(
            () => undefined,
            (error: { code?: string; constraint?: string }) => error,
          );
        await admin.query("ROLLBACK TO SAVEPOINT update_case");
        expect({ code: failure?.code, constraint: failure?.constraint }).toEqual({
          code: "23514",
          constraint: EVENT_NAME_CHECK,
        });
        expect((await admin.query("SELECT name FROM app.events WHERE id = $1", [id])).rows).toEqual(
          [{ name: BASE }],
        );
      } finally {
        await admin.query("ROLLBACK");
      }
    },
    TIMEOUT,
  );
});

describe("TC-DB-012-002 TC-DB-012-003 a database with an Event name that holds CR or LF refuses the migration and keeps everything; ck_events_name is unchanged (TST-DB-012 (2) (3), real PostgreSQL 17)", () => {
  const name = `r39x_evtname_mig_${randomUUID().replaceAll("-", "")}`;
  let root: Client;
  let setup: Client;
  let url: string;
  let oldRoot: string;
  let nextRoot: string | undefined;
  let oldVersions: string[];
  let nextVersion: string | undefined;
  let eventId: string;
  let existingBefore: { name: string; definition: string; validated: boolean }[];

  async function migrate(): Promise<void> {
    const migrator = new Client({ connectionString: url });
    await migrator.connect();
    try {
      await migrator.query("SET ROLE app_migrator");
      await expectUtcReadCommitted(migrator);
      await inCwd(nextRoot as string, () => runMigrations(migrator));
    } finally {
      await migrator.end();
    }
  }

  async function journal(): Promise<string[]> {
    return (
      await setup.query('SELECT version FROM app.schema_migrations ORDER BY version COLLATE "C"')
    ).rows.map((row) => row.version as string);
  }

  /** The new constraint as it exists (any validation state, any table of app). */
  async function newConstraint(): Promise<{ name: string; validated: boolean }[]> {
    return (
      await setup.query(
        `SELECT conname, convalidated FROM pg_constraint
          WHERE connamespace = 'app'::regnamespace AND conname = $1`,
        [EVENT_NAME_CHECK],
      )
    ).rows.map((row) => ({ name: row.conname as string, validated: row.convalidated as boolean }));
  }

  /** Every row of every app table (schema_migrations included), as jsonb, in a stable order. */
  async function everyRow(): Promise<Record<string, unknown[]>> {
    const tables = (
      await setup.query(
        `SELECT tablename FROM pg_tables WHERE schemaname = 'app' ORDER BY tablename COLLATE "C"`,
      )
    ).rows.map((row) => row.tablename as string);
    const result: Record<string, unknown[]> = {};
    for (const table of tables)
      result[table] = (
        await setup.query(
          `SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text), '[]'::jsonb) AS rows FROM app.${table} t`,
        )
      ).rows[0].rows;
    return result;
  }

  const existingCheck = async () =>
    (await constraintsOfEvents(setup)).filter((row) => row.name === EXISTING_EVENT_NAME_CHECK);

  beforeAll(async () => {
    root = new Client({ connectionString: sourceUrl });
    await root.connect();
    await root.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
    await root.query(`ALTER DATABASE "${name}" SET r39x.environment TO 'test'`);
    const scenarioUrl = new URL(sourceUrl as string);
    scenarioUrl.pathname = `/${name}`;
    url = scenarioUrl.href;
    const names = (await readdir(REPO_MIGRATIONS)).filter((file) => file.endsWith(".sql")).sort();
    const next = eventNameMigrationIndex(names);
    const oldNames = next < 0 ? names : names.slice(0, next);
    oldVersions = oldNames.map((file) => file.slice(0, -4));
    oldRoot = await copyMigrationSet("r39x-evtname-old-", oldNames);
    // Until the Event name migration exists, every case below fails on the missing next set.
    if (next >= 0) {
      nextVersion = names[next]?.slice(0, -4);
      nextRoot = await copyMigrationSet("r39x-evtname-next-", names.slice(0, next + 1));
    }
    setup = new Client({ connectionString: url });
    await setup.connect();
    await expectUtcReadCommitted(setup);
    await inCwd(oldRoot, () => prepareFoundationDatabase(setup));
    // Committed history that satisfies the CHECK: one Event, whose name the cases below break and put back.
    eventId = (
      await setup.query("INSERT INTO app.events(name, summary) VALUES ($1, $2) RETURNING id", [
        BASE,
        "合成データ 概要\n二行目",
      ])
    ).rows[0].id as string;
    existingBefore = await existingCheck();
  }, TIMEOUT);

  afterAll(async () => {
    await setup?.end().catch(() => undefined);
    try {
      await root?.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    } finally {
      await root?.end();
      for (const dir of [oldRoot, nextRoot])
        if (dir) await rm(dir, { recursive: true, force: true });
    }
  }, TIMEOUT);

  it("TC-DB-012-002 the scenario starts before the Event name migration: the journal stops before it, the CHECK does not exist, and a name with LF can be committed", async () => {
    expect(nextRoot, "migration NNNN_event_name_single_line.sql exists").toBeDefined();
    expect(await journal()).toEqual(oldVersions);
    expect(await newConstraint()).toEqual([]);
    expect(existingBefore).toEqual([
      {
        name: EXISTING_EVENT_NAME_CHECK,
        definition: EXISTING_EVENT_NAME_CHECK_DEFINITION,
        validated: true,
      },
    ]);
  });

  for (const [label, broken] of [
    ["LF", `${BASE}\n二行目`],
    ["CR", `\r${BASE}`],
    ["CRLF", `${BASE}\r\n`],
  ] as const) {
    it(
      `TC-DB-012-002 a committed Event name with ${label} makes the migration fail with 23514 naming ${EVENT_NAME_CHECK}; no row changes (the name is not repaired), the journal stays, no constraint is left (not even NOT VALID)`,
      async () => {
        expect(nextRoot, "migration NNNN_event_name_single_line.sql exists").toBeDefined();
        await setup.query("UPDATE app.events SET name = $2 WHERE id = $1", [eventId, broken]);
        try {
          const before = await everyRow();
          const failure = await migrate().then(
            () => undefined,
            (error: { code?: string; constraint?: string }) => error,
          );
          expect(failure?.code, "SQLSTATE").toBe("23514");
          expect(failure?.constraint).toBe(EVENT_NAME_CHECK);
          expect(await everyRow()).toEqual(before);
          expect(
            (await setup.query("SELECT name FROM app.events WHERE id = $1", [eventId])).rows,
          ).toEqual([{ name: broken }]);
          expect(await journal()).toEqual(oldVersions);
          expect(await newConstraint()).toEqual([]);
          expect(await existingCheck()).toEqual(existingBefore);
        } finally {
          await setup.query("UPDATE app.events SET name = $2 WHERE id = $1", [eventId, BASE]);
        }
      },
      TIMEOUT,
    );
  }

  it(
    "TC-DB-012-002 once no Event name holds CR or LF the same database takes the migration: the journal gains it, the CHECK exists validated, and every row is kept (a line break in another Event text is not under the rule)",
    async () => {
      expect(nextRoot, "migration NNNN_event_name_single_line.sql exists").toBeDefined();
      const before = await everyRow();
      await migrate();
      expect(await journal()).toEqual([...oldVersions, nextVersion]);
      expect(await newConstraint()).toEqual([{ name: EVENT_NAME_CHECK, validated: true }]);
      const after = await everyRow();
      const { schema_migrations: journalBefore, ...rowsBefore } = before;
      const { schema_migrations: journalAfter, ...rowsAfter } = after;
      expect(rowsAfter).toEqual(rowsBefore);
      expect(journalAfter?.length).toBe((journalBefore?.length ?? 0) + 1);
    },
    TIMEOUT,
  );

  it(
    "TC-DB-012-003 ck_events_name keeps its definition and validation across the migration, and the required catalog lists it unchanged next to the new CHECK",
    async () => {
      expect(nextRoot, "migration NNNN_event_name_single_line.sql exists").toBeDefined();
      // The case does not rely on TC-DB-012-002 having applied the migration (it runs alone with -t): it applies it
      // itself when the journal still stops before it. Every Event name is single-line here, so the migration passes.
      if ((await journal()).length === oldVersions.length) {
        expect(await journal()).toEqual(oldVersions);
        expect(await existingCheck()).toEqual(existingBefore);
        await migrate();
      }
      expect(await journal()).toEqual([...oldVersions, nextVersion]);
      expect(await newConstraint()).toEqual([{ name: EVENT_NAME_CHECK, validated: true }]);
      expect(await existingCheck()).toEqual(existingBefore);
      const catalogRows = (requiredCatalog as { constraints: unknown[][] }).constraints.filter(
        (row) => row[0] === "events" && String(row[1]).startsWith("ck_events_name"),
      );
      expect(catalogRows).toEqual([
        [
          "events",
          EXISTING_EVENT_NAME_CHECK,
          "c",
          EXISTING_EVENT_NAME_CHECK_DEFINITION,
          true,
          false,
          false,
        ],
        ["events", EVENT_NAME_CHECK, "c", EVENT_NAME_CHECK_DEFINITION, true, false, false],
      ]);
    },
    TIMEOUT,
  );
});
