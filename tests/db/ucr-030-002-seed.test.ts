import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareFoundationDatabase } from "../harness/db/foundation.ts";
import {
  buildCompleteInitialDataInput,
  buildInitialDataInput,
  firstIndex,
  type InitialDataInput,
  insertedTables,
  migratorUrl,
  newMarker,
  resetInitialData,
  runSeed,
  runSeedCli,
  SEED_ACTOR_REF,
  sensitiveValues,
  shape,
  snapshotSeededTables,
  withSalesCurrency,
} from "../harness/db/initial-data.ts";

// PR-L2-6 plan v1.16 D-16, the seed side of UCR-030-002 (TC-TST-SEED-003-035 .. 037, G3 / G6 DB on a real PostgreSQL 17;
// SPEC-170 TST-SEED-003 / 004, SPEC-100 DB-SEED-003 (a)(b), SPEC-030 BR-SAL-009, SPEC-180 INF-SEED-004 / INF-SEED-005): the
// sales settings the initial data command creates have one currency, the one of the sales settings the Event already has. A
// violation is FAILED with PERMANENT_FAILURE and INITIAL_DATA_INPUT_INVALID, and nothing is written. (b) is read after the
// advisory lock and the counts, without a row lock, and only when a sales setting is created for an existing Event. Real
// PostgreSQL 17 as `app_migrator` (the way the migration job runs it), synthetic values only (DB-SEED-006). Written before
// the implementation: until the command compares the currencies, a sales setting in another currency is CREATED.

const url = process.env.TEST_DATABASE_URL;
if (!url || !process.env.TEST_DATABASE_CA)
  throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 60_000 });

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

const ALL_USD = { offerings: "USD", goods: "USD", karaoke: "USD" };

/** The first run of most cases: the Event and its JPY Offerings; the Goods and the Karaoke are deferred. */
async function seedOfferingsOnly(marker: string): Promise<void> {
  const run = await runSeed({ input: buildInitialDataInput({ marker }) });
  expect(shape(run.outcome).outcome).toBe("CREATED");
}

const eventId = async () =>
  (await admin.query("SELECT id::text AS id FROM app.events")).rows[0].id as string;

/** A Goods with its Inventory written by the setup identity (a state outside the command, DB-SEED-001). */
async function insertManualGoods(currency: string): Promise<void> {
  const id = (
    await admin.query(
      `INSERT INTO app.goods
         (event_id, name, unit_amount, currency, sales_starts_at, sales_ends_at, sale_control_state, purchase_limit)
       VALUES ($1, '合成データ 手動グッズ', 300, $2, '2030-01-01T00:00:00Z', '2030-02-01T00:00:00Z', 'SUSPENDED', 1)
       RETURNING id::text AS id`,
      [await eventId(), currency],
    )
  ).rows[0].id as string;
  await admin.query(
    "INSERT INTO app.goods_inventory (goods_id, saleable_capacity) VALUES ($1, 0)",
    [id],
  );
}
async function insertManualConfig(currency: string): Promise<string> {
  return (
    await admin.query(
      `INSERT INTO app.karaoke_sales_configurations
         (event_id, name, unit_amount, currency, sales_starts_at, sales_ends_at, sale_control_state, purchase_limit)
       VALUES ($1, '合成データ 手動カラオケ', 500, $2, '2030-01-01T00:00:00Z', '2030-02-01T00:00:00Z', 'SUSPENDED', 1)
       RETURNING id::text AS id`,
      [await eventId(), currency],
    )
  ).rows[0].id as string;
}

/** FAILED with the input error (DB-SEED-003), without any input value in the outcome, and no table changed. */
async function expectRefused(input: InitialDataInput, statements?: string[]): Promise<void> {
  const before = await snapshotSeededTables(admin);
  const run = await runSeed({ input, statements });
  const outcome = shape(run.outcome);
  expect(outcome).toMatchObject({
    outcome: "FAILED",
    failureClass: "PERMANENT_FAILURE",
    errorCode: "INITIAL_DATA_INPUT_INVALID",
  });
  const text = JSON.stringify(outcome);
  for (const secret of [...sensitiveValues(input), "JPY", "USD"])
    expect(text).not.toContain(secret);
  expect(await snapshotSeededTables(admin)).toEqual(before);
}

/** The statements of the (b) read, identified by the start the plan fixes. */
const currencyReads = (statements: readonly string[]) =>
  statements.filter((text) =>
    text.replace(/\s+/g, " ").trim().startsWith("SELECT currency FROM app.entry_ticket_offerings"),
  );

describe("TC-TST-SEED-003-035 the input has one currency across its sales settings, or the run is FAILED and leaves nothing (DB-SEED-003 (a), BR-SAL-009, TST-SEED-003 / 004, INF-SEED-004, UCR-030-002)", () => {
  it("TC-TST-SEED-003-035 (1) on an empty database the complete input with only the Goods in USD is FAILED; no row of any target and no Audit Event remains", async () => {
    await expectRefused(withSalesCurrency(buildCompleteInitialDataInput(), { goods: "USD" }));
    expect(await everyCount()).toEqual(NOTHING);
  });

  it("TC-TST-SEED-003-035 (2) the input of an EXISTING target is compared too: USD Offerings (EXISTING) with a JPY Goods to create, like the existing JPY, are FAILED; no Goods or Inventory is created", async () => {
    const marker = newMarker();
    await seedOfferingsOnly(marker);
    const input = buildCompleteInitialDataInput({ marker });
    await expectRefused(withSalesCurrency({ ...input, karaoke: null }, { offerings: "USD" }));
    expect(await everyCount()).toMatchObject({ goods: 0, inventory: 0 });
  });

  it("TC-TST-SEED-003-035 (3) (a) applies when every candidate is deferred too: Offerings in JPY and USD with goods: null and karaoke: null are FAILED, not NOOP", async () => {
    const marker = newMarker();
    await seedOfferingsOnly(marker);
    await expectRefused(
      buildInitialDataInput({
        marker,
        offering: (index) => ({ currency: ["JPY", "USD"][index] }),
      }),
    );
  });

  it("TC-TST-SEED-003-035 (4) with no candidate the input is not read: a mixed input is NOOP (TST-SEED-003 (5))", async () => {
    const marker = newMarker();
    const input = buildCompleteInitialDataInput({ marker });
    expect(shape((await runSeed({ input })).outcome).outcome).toBe("CREATED");
    const before = await snapshotSeededTables(admin);
    const run = await runSeed({ input: withSalesCurrency(input, { goods: "USD" }) });
    expect(shape(run.outcome).outcome).toBe("NOOP");
    expect(run.reads()).toBe(0);
    expect(await snapshotSeededTables(admin)).toEqual(before);
  });
});

describe("TC-TST-SEED-003-036 a sales setting in another currency than the Event's existing ones is not created: FAILED, nothing written (DB-SEED-003 (b), DB-SEED-002, BR-SAL-009, TST-SEED-003 / 004, INF-SEED-004, INF-SEED-005, UCR-030-002)", () => {
  /** The second run after `seedOfferingsOnly`: USD for the EXISTING Offerings and for the Goods to create. */
  const usdGoods = (marker: string) =>
    withSalesCurrency({ ...buildCompleteInitialDataInput({ marker }), karaoke: null }, ALL_USD);

  it("TC-TST-SEED-003-036 (1) a USD Goods for an Event with JPY Offerings is FAILED; no Goods, no Inventory, no Audit Event, every existing column unchanged", async () => {
    const marker = newMarker();
    await seedOfferingsOnly(marker);
    await expectRefused(usdGoods(marker));
    expect(await everyCount()).toMatchObject({ goods: 0, inventory: 0 });
  });

  it("TC-TST-SEED-003-036 (2) a USD Karaoke Sales Configuration for an Event with JPY Offerings is FAILED; no Configuration, Scope or Slot", async () => {
    const marker = newMarker();
    await seedOfferingsOnly(marker);
    await expectRefused(
      withSalesCurrency({ ...buildCompleteInitialDataInput({ marker }), goods: null }, ALL_USD),
    );
    expect(await everyCount()).toMatchObject({ configs: 0, scopes: 0, slots: 0 });
  });

  it("TC-TST-SEED-003-036 (3) when the existing sales settings already have two currencies (JPY Offerings, a USD Goods), an input in JPY and an input in USD are both FAILED", async () => {
    const marker = newMarker();
    await seedOfferingsOnly(marker);
    await insertManualGoods("USD");
    const input = buildCompleteInitialDataInput({ marker });
    await expectRefused(input);
    await expectRefused(withSalesCurrency(input, ALL_USD));
    expect(await everyCount()).toMatchObject({ configs: 0, scopes: 0, slots: 0 });
  });

  it("TC-TST-SEED-003-036 (4) the existing currencies are read once, after the advisory lock and the counts, without a row lock, and nothing is inserted", async () => {
    const marker = newMarker();
    await seedOfferingsOnly(marker);
    const statements: string[] = [];
    await runSeed({ input: usdGoods(marker), statements });
    const reads = currencyReads(statements);
    expect(reads).toHaveLength(1);
    expect(reads[0]).not.toMatch(/FOR\s+(NO\s+KEY\s+UPDATE|KEY\s+SHARE|UPDATE|SHARE)/i);
    const readAt = statements.indexOf(reads[0] as string);
    const lockAt = firstIndex(statements, /pg_advisory_xact_lock/);
    const countsAt = firstIndex(statements, /goods_without_inventory/);
    expect(lockAt).toBeGreaterThanOrEqual(0);
    expect(countsAt).toBeGreaterThan(lockAt);
    expect(readAt).toBeGreaterThan(countsAt);
    expect(insertedTables(statements)).toEqual([]);
  });

  it("TC-TST-SEED-003-036 (5) the CLI exits with 2 and prints one FAILED line with INITIAL_DATA_INPUT_INVALID; no input value and no currency reaches stdout or stderr", async () => {
    const marker = newMarker();
    await seedOfferingsOnly(marker);
    const input = usdGoods(marker);
    const before = await snapshotSeededTables(admin);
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
    for (const secret of [...sensitiveValues(input), marker, "USD"]) {
      expect(run.stdout).not.toContain(secret);
      expect(run.stderr).not.toContain(secret);
    }
    expect(await snapshotSeededTables(admin)).toEqual(before);
  });

  it("TC-TST-SEED-003-036 (6) a USD Karaoke Sales Configuration that exists beside JPY Offerings is read too: an input in JPY that creates a Goods is FAILED; no Goods, no Inventory", async () => {
    const marker = newMarker();
    await seedOfferingsOnly(marker);
    await insertManualConfig("USD");
    await expectRefused({ ...buildCompleteInitialDataInput({ marker }), karaoke: null });
    expect(await everyCount()).toMatchObject({ goods: 0, inventory: 0 });
  });
});

describe("TC-TST-SEED-003-037 (b) is not compared when there is nothing to compare or no sales setting to create, and the same currency is created (DB-SEED-003 (b), DB-SEED-001, TST-SEED-002 / 003, UCR-030-002)", () => {
  for (const currency of ["USD", "JPY"]) {
    it(`TC-TST-SEED-003-037 (1) on an empty database the complete input in ${currency} is CREATED and the existing currencies are not read (this run creates the Event)`, async () => {
      const run = await runSeed({
        input: withSalesCurrency(buildCompleteInitialDataInput(), {
          offerings: currency,
          goods: currency,
          karaoke: currency,
        }),
      });
      expect(shape(run.outcome).outcome).toBe("CREATED");
      expect(Object.values(shape(run.outcome).targets ?? {})).toEqual(Array(6).fill("CREATED"));
      const stored = await admin.query(
        `SELECT currency FROM app.entry_ticket_offerings
         UNION ALL SELECT currency FROM app.goods
         UNION ALL SELECT currency FROM app.karaoke_sales_configurations`,
      );
      expect([...new Set(stored.rows.map((row) => row.currency))]).toEqual([currency]);
      expect(currencyReads(run.statements)).toEqual([]);
    });
  }

  it("TC-TST-SEED-003-037 (2) with only deferred candidates a USD input for JPY Offerings is NOOP; the existing currencies are not read and nothing changes", async () => {
    const marker = newMarker();
    await seedOfferingsOnly(marker);
    const before = await snapshotSeededTables(admin);
    const run = await runSeed({
      input: withSalesCurrency(buildInitialDataInput({ marker }), { offerings: "USD" }),
    });
    expect(shape(run.outcome).outcome).toBe("NOOP");
    expect(shape(run.outcome).targets).toEqual({
      event: "EXISTING",
      entry_ticket_offerings: "EXISTING",
      goods: "DEFERRED",
      karaoke_sales_configuration: "DEFERRED",
      karaoke_exclusive_scopes: "DEFERRED",
      karaoke_slots: "DEFERRED",
    });
    expect(currencyReads(run.statements)).toEqual([]);
    expect(await snapshotSeededTables(admin)).toEqual(before);
  });

  it("TC-TST-SEED-003-037 (3) a run that creates only the Scopes and Slots does not compare: a USD input is CREATED beside JPY sales settings, which keep every column", async () => {
    const marker = newMarker();
    await seedOfferingsOnly(marker);
    await insertManualGoods("JPY");
    const configId = await insertManualConfig("JPY");
    const before = await snapshotSeededTables(admin);
    const run = await runSeed({
      input: withSalesCurrency(buildCompleteInitialDataInput({ marker }), ALL_USD),
    });
    expect(shape(run.outcome).outcome).toBe("CREATED");
    expect(shape(run.outcome).targets).toMatchObject({
      entry_ticket_offerings: "EXISTING",
      goods: "EXISTING",
      karaoke_sales_configuration: "EXISTING",
      karaoke_exclusive_scopes: "CREATED",
      karaoke_slots: "CREATED",
    });
    const slotConfigs = await admin.query(
      "SELECT DISTINCT sales_configuration_id::text AS id FROM app.karaoke_slots",
    );
    expect(slotConfigs.rows).toEqual([{ id: configId }]);
    const after = await snapshotSeededTables(admin);
    expect(after.offerings).toEqual(before.offerings);
    expect(after.goods).toEqual(before.goods);
    expect(after.goodsInventory).toEqual(before.goodsInventory);
    expect(after.karaokeSalesConfigurations).toEqual(before.karaokeSalesConfigurations);
    expect(currencyReads(run.statements)).toEqual([]);
  });

  it("TC-TST-SEED-003-037 (4) the same currency as the existing one is CREATED, after one read of the existing currencies before the first INSERT", async () => {
    const marker = newMarker();
    await seedOfferingsOnly(marker);
    const run = await runSeed({ input: buildCompleteInitialDataInput({ marker }) });
    expect(shape(run.outcome).outcome).toBe("CREATED");
    expect(shape(run.outcome).targets).toMatchObject({
      goods: "CREATED",
      karaoke_sales_configuration: "CREATED",
    });
    const reads = currencyReads(run.statements);
    expect(reads).toHaveLength(1);
    expect(run.statements.indexOf(reads[0] as string)).toBeLessThan(
      firstIndex(run.statements, /^\s*INSERT\s+INTO/i),
    );
  });
});
