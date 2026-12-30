import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareFoundationDatabase } from "../harness/db/foundation.ts";
import {
  buildCompleteInitialDataInput,
  buildInitialDataInput,
  type InitialDataInput,
  migratorUrl,
  newMarker,
  resetInitialData,
  runSeed,
  runSeedCli,
  SEED_ACTOR_REF,
  sensitiveValues,
  shape,
  snapshotSeededTables,
} from "../harness/db/initial-data.ts";
import { lineBreakNames, singleLineNames } from "../harness/event-name-cases.ts";

// UCR-030-008 C1 (TC-TST-SEED-003-033, G3 / G6 DB on a real PostgreSQL 17; SPEC-170 TST-SEED-003 (1) and (4), SPEC-100
// DB-SEED-003, SPEC-030 BR-EVT-006, SPEC-180 INF-SEED-004 / INF-SEED-005): when the input's `event.name` holds CR
// (U+000D) or LF (U+000A), the initial data command is FAILED with INITIAL_DATA_INPUT_INVALID for the whole input:
// no row of any target and no Audit Event remains, the exit code is not zero, no input value reaches an output, and the
// name is never repaired. A name without them is CREATED exactly as given (the Event name is not trimmed). The command
// judges the input itself, before the database: the error code is the input one, not a database failure (the CHECK
// ck_events_name_single_line of SPEC-100 section 13.1, the last line of defence, comes in a later migration). Real
// PostgreSQL 17 as `app_migrator` (the way the migration job runs it), synthetic values only (DB-SEED-006). Written
// before the implementation: until the command checks the rule, a name with a line break is CREATED.

const url = process.env.TEST_DATABASE_URL;
if (!url || !process.env.TEST_DATABASE_CA)
  throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 120_000 });

let admin: Client;
beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
});
afterAll(async () => {
  await admin?.end();
});
beforeEach(async () => {
  await resetInitialData(admin);
});

const count = async (table: string) =>
  (await admin.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n as number;
const everyCount = async () => ({
  events: await count("app.events"),
  offerings: await count("app.entry_ticket_offerings"),
  goods: await count("app.goods"),
  inventory: await count("app.goods_inventory"),
  configs: await count("app.karaoke_sales_configurations"),
  scopes: await count("app.karaoke_exclusive_scopes"),
  slots: await count("app.karaoke_slots"),
  audits: await count("app.audit_events"),
});
const NOTHING = {
  events: 0,
  offerings: 0,
  goods: 0,
  inventory: 0,
  configs: 0,
  scopes: 0,
  slots: 0,
  audits: 0,
};

function withEventName(name: string, marker = newMarker()): InitialDataInput {
  const input = buildCompleteInitialDataInput({ marker });
  input.event = { ...input.event, name };
  return input;
}

describe("TC-TST-SEED-003-033 an Event name with CR or LF makes the whole run FAILED and leaves nothing; any other name is CREATED as given (DB-SEED-003, BR-EVT-006, TST-SEED-003 (1) (4), UCR-030-008)", () => {
  for (const [label, name] of lineBreakNames("合成データ イベント")) {
    it(`TC-TST-SEED-003-033 ${label} is FAILED with INITIAL_DATA_INPUT_INVALID (an input error, not a database failure); no row of any target and no Audit Event remains`, async () => {
      const before = await snapshotSeededTables(admin);
      const run = await runSeed({ input: withEventName(name) });
      const outcome = shape(run.outcome);
      expect(outcome.outcome).toBe("FAILED");
      expect(outcome.failureClass).toBe("PERMANENT_FAILURE");
      expect(outcome.errorCode).toBe("INITIAL_DATA_INPUT_INVALID");
      expect(await everyCount()).toEqual(NOTHING);
      expect(await snapshotSeededTables(admin)).toEqual(before);
      // Neither a fragment, nor the name as given, nor the name as a JSON string (CR and LF as \r and \n) is in it.
      const text = JSON.stringify(outcome);
      for (const echoed of ["合成データ", name, JSON.stringify(name).slice(1, -1)])
        expect(text, label).not.toContain(echoed);
    });
  }

  it("TC-TST-SEED-003-033 the minimal input (the Event and its Offerings only) with an LF in the Event name is FAILED too; the Offerings are not created", async () => {
    const input = buildInitialDataInput({ event: { name: "合成データ\nイベント" } });
    const run = await runSeed({ input });
    expect(shape(run.outcome)).toMatchObject({
      outcome: "FAILED",
      errorCode: "INITIAL_DATA_INPUT_INVALID",
    });
    expect(await everyCount()).toEqual(NOTHING);
  });

  it("TC-TST-SEED-003-033 the exit code of the CLI is not zero (2) and the one result line is FAILED with INITIAL_DATA_INPUT_INVALID; the name and no other input value reach stdout or stderr; nothing is created", async () => {
    for (const lineBreak of ["\n", "\r", "\r\n"]) {
      const marker = newMarker();
      const input = withEventName(`${marker} 合成データ${lineBreak}イベント`, marker);
      const run = await runSeedCli({
        APP_ENV: "test",
        MIGRATION_DATABASE_URL: migratorUrl().href,
        INITIAL_DATA_SEED_ACTOR_REF: SEED_ACTOR_REF,
        INITIAL_DATA_SEED_JSON: JSON.stringify(input),
      });
      expect(run.code).toBe(2);
      const lines = run.stdout.split("\n").filter((line) => line.length > 0);
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0] as string)).toMatchObject({
        outcome: "FAILED",
        error_code: "INITIAL_DATA_INPUT_INVALID",
        targets: null,
        audit_event_ids: [],
      });
      for (const secret of [...sensitiveValues(input), marker, "合成データ"]) {
        expect(run.stdout).not.toContain(secret);
        expect(run.stderr).not.toContain(secret);
      }
      expect(await everyCount()).toEqual(NOTHING);
    }
  });

  for (const [label, name] of singleLineNames("合成データ イベント")) {
    it(`TC-TST-SEED-003-033 ${label} is CREATED and stored exactly as given (not trimmed, not repaired)`, async () => {
      const run = await runSeed({ input: withEventName(name) });
      expect(shape(run.outcome).outcome).toBe("CREATED");
      expect((await admin.query("SELECT name FROM app.events")).rows).toEqual([{ name }]);
    });
  }
});
