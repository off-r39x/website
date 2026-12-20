import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareFoundationDatabase } from "../harness/db/foundation.ts";
import {
  buildCompleteInitialDataInput,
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

// UCR-030-005 / UCR-030-006 C1 (TC-TST-SEED-003-031, G3 DB on a real PostgreSQL 17; SPEC-170 TST-SEED-003 (1) (i) to (iii),
// SPEC-100 DB-SEED-003, DB-SAL-003, DB-MNY-003, SPEC-030 BR-SAL-010 / BR-SAL-011, SPEC-180 INF-SEED-004 / INF-SEED-005):
// the initial data command trims the `name` of every Entry Ticket Offering, Goods and Karaoke Sales Configuration, judges the
// trimmed name by BR-SAL-010, keeps the trimmed value, and refuses a `unit_amount` above 99,999,999; a violation is FAILED
// for the whole input (nothing is created or audited, the exit code is not zero, no input value reaches an output) and is
// never repaired. The Event and the Exclusive Scope names are not under the rule. Real PostgreSQL 17 as `app_migrator`
// (the way the migration job runs it), synthetic values only (DB-SEED-006). Written before the implementation: until the
// command applies the rules, a violating input is CREATED and the stored name is not trimmed.

const url = process.env.TEST_DATABASE_URL;
if (!url || !process.env.TEST_DATABASE_CA)
  throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 120_000 });

type SaleTarget = "offering" | "goods" | "karaoke";
const SALE_TARGETS: readonly SaleTarget[] = ["offering", "goods", "karaoke"];
const SMILE = "\u{1F600}";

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

/** A complete input with `patch` merged into the first row of `target` (an Offering, a Goods, the Sales Configuration). */
function withSaleRow(
  target: SaleTarget,
  patch: Record<string, unknown>,
  marker = newMarker(),
): InitialDataInput {
  const input = buildCompleteInitialDataInput({ marker });
  if (target === "offering") {
    input.entry_ticket_offerings[0] = { ...input.entry_ticket_offerings[0], ...patch };
  } else if (target === "goods") {
    input.goods = (input.goods ?? []).map((row, index) =>
      index === 0 ? { ...row, ...patch } : row,
    );
  } else if (input.karaoke !== null) {
    input.karaoke.sales_configuration = { ...input.karaoke.sales_configuration, ...patch };
  }
  return input;
}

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

/** The stored `name` (and `unit_amount`) of the rows of the three sale targets. */
async function stored() {
  const q = async (table: string) =>
    (await admin.query(`SELECT name, unit_amount::text AS unit_amount FROM ${table} ORDER BY id`))
      .rows as { name: string; unit_amount: string }[];
  return {
    offerings: await q("app.entry_ticket_offerings"),
    goods: await q("app.goods"),
    configs: await q("app.karaoke_sales_configurations"),
  };
}

const NAME_VIOLATIONS: [string, string][] = [
  ["an empty name", ""],
  ["a name of spaces only", "   "],
  ["an ideographic space only", "\u3000"],
  ["201 code points", "あ".repeat(201)],
  ["201 four-byte characters", SMILE.repeat(201)],
  ["a tab inside", "synthetic\tname"],
  ["a C1 character at the end (U+0085, not removed by trim)", "synthetic name\u0085"],
];

describe("TC-TST-SEED-003-031 a name or a unit_amount that breaks BR-SAL-010 / BR-SAL-011 makes the whole run FAILED and leaves nothing (DB-SEED-003, DB-SAL-003, DB-MNY-003, TST-SEED-003 (1) (i) to (iii), UCR-030-005, UCR-030-006)", () => {
  for (const target of SALE_TARGETS) {
    for (const [label, name] of NAME_VIOLATIONS) {
      it(`TC-TST-SEED-003-031 ${target}: ${label} is FAILED with INITIAL_DATA_INPUT_INVALID; no row of any target and no Audit Event remains`, async () => {
        const before = await snapshotSeededTables(admin);
        const input = withSaleRow(target, { name });
        const run = await runSeed({ input });
        const outcome = shape(run.outcome);
        expect(outcome.outcome).toBe("FAILED");
        expect(outcome.failureClass).toBe("PERMANENT_FAILURE");
        expect(outcome.errorCode).toBe("INITIAL_DATA_INPUT_INVALID");
        expect(await everyCount()).toEqual(NOTHING);
        expect(await snapshotSeededTables(admin)).toEqual(before);
        expect(JSON.stringify(outcome)).not.toContain("synthetic");
      });
    }

    it(`TC-TST-SEED-003-031 ${target}: a unit_amount of 100,000,000 is FAILED; the Event and every other row of the input are not created, no Audit Event remains`, async () => {
      const run = await runSeed({ input: withSaleRow(target, { unit_amount: 100_000_000 }) });
      const outcome = shape(run.outcome);
      expect(outcome.outcome).toBe("FAILED");
      expect(outcome.failureClass).toBe("PERMANENT_FAILURE");
      expect(outcome.errorCode).toBe("INITIAL_DATA_INPUT_INVALID");
      expect(await everyCount()).toEqual(NOTHING);
    });

    it(`TC-TST-SEED-003-031 ${target}: a name that is 200 four-byte characters and a unit_amount of 99,999,999 are CREATED as they are`, async () => {
      const name = SMILE.repeat(200);
      const input = withSaleRow(target, { name, unit_amount: 99_999_999 });
      const run = await runSeed({ input });
      expect(shape(run.outcome).outcome).toBe("CREATED");
      const rows = await stored();
      const row =
        target === "offering"
          ? rows.offerings[0]
          : target === "goods"
            ? rows.goods[0]
            : rows.configs[0];
      expect(row).toEqual({ name, unit_amount: "99999999" });
    });
  }

  it("TC-TST-SEED-003-031 the exit code of the CLI is not zero (2) and the one result line is FAILED with INITIAL_DATA_INPUT_INVALID; no input value, name or amount reaches stdout or stderr; nothing is created", async () => {
    const marker = newMarker();
    for (const patch of [
      { name: `${marker}\u0085` },
      { name: "   " },
      { unit_amount: 100_000_000 },
    ]) {
      const input = withSaleRow("goods", patch, marker);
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
      for (const secret of [...sensitiveValues(input), marker, "100000000"]) {
        expect(run.stdout).not.toContain(secret);
        expect(run.stderr).not.toContain(secret);
      }
      expect(await everyCount()).toEqual(NOTHING);
    }
  });

  it("TC-TST-SEED-003-031 a name of `\\t商品\\n` is CREATED for each of the three targets and the stored name is the trimmed `商品`; the other columns are stored as given", async () => {
    const marker = newMarker();
    const input = buildCompleteInitialDataInput({ marker });
    input.entry_ticket_offerings[0] = { ...input.entry_ticket_offerings[0], name: "\t商品\n" };
    input.goods = (input.goods ?? []).map((row) => ({ ...row, name: " \u3000商品\u00A0 " }));
    if (input.karaoke !== null)
      input.karaoke.sales_configuration = {
        ...input.karaoke.sales_configuration,
        name: "\uFEFF商品\u2028",
      };
    const run = await runSeed({ input });
    expect(shape(run.outcome).outcome).toBe("CREATED");
    const rows = await stored();
    expect(rows.offerings[0]?.name).toBe("商品");
    expect(rows.offerings[1]?.name).toContain("合成データ 入場券 2");
    expect(rows.goods.map((row) => row.name)).toEqual(["商品"]);
    expect(rows.configs.map((row) => row.name)).toEqual(["商品"]);
    expect(rows.offerings[0]?.unit_amount).toBe(
      String(input.entry_ticket_offerings[0]?.unit_amount),
    );
    // The Audit Event of a created row names the target and its fields, never a value.
    const audits = await admin.query("SELECT count(*)::int AS n FROM app.audit_events");
    expect(audits.rows[0].n).toBeGreaterThan(0);
  });

  it("TC-TST-SEED-003-031 padding that only a trim removes does not count against 200 code points: 200 characters with spaces on both sides are CREATED as the 200 characters", async () => {
    const name = "あ".repeat(200);
    const run = await runSeed({ input: withSaleRow("offering", { name: `  ${name}\u3000` }) });
    expect(shape(run.outcome).outcome).toBe("CREATED");
    expect((await stored()).offerings[0]?.name).toBe(name);
  });

  it("TC-TST-SEED-003-031 the Event name and the Exclusive Scope name keep their surrounding white space: they are not under BR-SAL-010 (DB-SEED-003)", async () => {
    const marker = newMarker();
    const input = buildCompleteInitialDataInput({ marker });
    input.event = { ...input.event, name: `  ${marker} 合成データ イベント  ` };
    if (input.karaoke !== null)
      input.karaoke.exclusive_scopes = input.karaoke.exclusive_scopes.map((scope) => ({
        ...scope,
        name: ` ${marker} 合成データ 機材 `,
      }));
    const run = await runSeed({ input });
    expect(shape(run.outcome).outcome).toBe("CREATED");
    expect((await admin.query("SELECT name FROM app.events")).rows[0].name).toBe(
      `  ${marker} 合成データ イベント  `,
    );
    expect((await admin.query("SELECT name FROM app.karaoke_exclusive_scopes")).rows[0].name).toBe(
      ` ${marker} 合成データ 機材 `,
    );
  });
});
