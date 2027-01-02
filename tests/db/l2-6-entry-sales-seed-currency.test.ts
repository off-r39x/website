// PR-L2-6 plan v1.16 D-16: the initial data seed reads, after its advisory lock, the currency change a PATCH committed first
// (SPEC-100 DB-SEED-002, DB-SEED-003 (b), SPEC-110 §48.1 Currency). Before the fix the seed creates a mixed state.
// TC-API-ADM-ENT-SALES-003-046 (G3 / G6) and -047 (G3 / G10) on a real PostgreSQL 17. These cases are not in
// l2-6-entry-sales-concurrency.test.ts because the seed supposes at most one Event, and that file adds an Event per case.
// Synthetic values only (DB-SEED-006). Needs TEST_DATABASE_URL and TEST_DATABASE_CA and fails (it does not skip) without them.
import { readFile } from "node:fs/promises";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as dbPackage from "../../packages/db/src/index.ts";
import { salesDbApp } from "../harness/api/entry-sales-rig.ts";
import { installOfferingUpdateBarrier } from "../harness/db/entry-sales-audit-faults.ts";
import {
  advisoryLocksHeldBy,
  advisoryWaitersOf,
  OPERATION_ID,
  resetSalesWorld,
  runtimePool,
  salesAuditRows,
  seedAdministrator,
  storedOffering,
  warmPool,
} from "../harness/db/entry-sales-fixtures.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import {
  buildGoodsInput,
  buildInitialDataInput,
  buildKaraokeInput,
  newMarker,
  resetInitialData,
  runSeed,
  shape,
  snapshotSeededTables,
  waitUntil,
  withSalesCurrency,
} from "../harness/db/initial-data.ts";
import type { SeededProfile } from "../harness/db/role-assignment-fixtures.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 60_000 });

let admin: Client;
let ca: string;

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  await installSyntheticDirectory(admin);
  ca = await readFile(caPath as string, "utf8");
});
afterAll(async () => {
  await admin?.end();
});
beforeEach(async () => {
  await resetInitialData(admin);
  await resetSalesWorld(admin);
});

const appOf = (pool: Pool, actor: SeededProfile) =>
  salesDbApp({
    store: (
      dbPackage as unknown as { createEntryOfferingAdminRepository(pool: unknown): unknown }
    ).createEntryOfferingAdminRepository(pool),
    actor,
  });
const respond = async (call: Promise<Response>) => {
  const res = await call;
  return { status: res.status, body: (await res.json()) as { error?: { code: string } } };
};

async function warmedPool() {
  const pool = runtimePool(url as string, ca, 3);
  await warmPool(pool, 3);
  return pool;
}

/** One JPY Offering, the only sales setting, created by the seed itself. */
async function seedOneOffering(marker: string): Promise<{ id: string; ref: string }> {
  const run = await runSeed({ input: buildInitialDataInput({ marker, offeringCount: 1 }) });
  expect(shape(run.outcome).outcome).toBe("CREATED");
  return (
    await admin.query(
      "SELECT id::text AS id, public_ref::text AS ref FROM app.entry_ticket_offerings",
    )
  ).rows[0] as { id: string; ref: string };
}
const jpyGoodsInput = (marker: string) =>
  buildInitialDataInput({ marker, offeringCount: 1, goods: buildGoodsInput({ marker }) });

const count = async (table: string) =>
  (await admin.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n as number;
const seedAudits = async () =>
  (
    await admin.query(
      "SELECT count(*)::int AS n FROM app.audit_events WHERE operation_id = 'PROVISION.INITIAL_DATA_SEED'",
    )
  ).rows[0].n as number;
const currencies = async () =>
  (
    await admin.query(
      `SELECT currency FROM app.entry_ticket_offerings
       UNION SELECT currency FROM app.goods
       UNION SELECT currency FROM app.karaoke_sales_configurations`,
    )
  ).rows.map((row) => row.currency as string);

const REFUSED = {
  outcome: "FAILED",
  failureClass: "PERMANENT_FAILURE",
  errorCode: "INITIAL_DATA_INPUT_INVALID",
};

describe("TC-API-ADM-ENT-SALES-003-046 a currency change committed before the seed is seen by the seed (API-ADM-ENT-SALES-003, BR-SAL-009, DB-SEED-002 / 003, INF-SEED-004, TST-SEED-003, UCR-030-002)", () => {
  it("TC-API-ADM-ENT-SALES-003-046 (a) after a PATCH to USD the seed of a JPY Goods and Karaoke is FAILED and writes nothing; the same command with every currency in USD is then CREATED and the Event has one currency", async () => {
    const actor = await seedAdministrator(admin);
    const marker = newMarker();
    const offering = await seedOneOffering(marker);
    const pool = await warmedPool();
    try {
      const patch = await respond(appOf(pool, actor).update(offering.ref, { currency: "USD" }));
      expect(patch.status).toBe(200);
      expect((await storedOffering(admin, offering.id)).currency).toBe("USD");

      const input = buildInitialDataInput({
        marker,
        offeringCount: 1,
        goods: buildGoodsInput({ marker }),
        karaoke: buildKaraokeInput({ marker }),
      });
      const before = await snapshotSeededTables(admin);
      const audits = await seedAudits();
      const run = await runSeed({ input });
      expect(shape(run.outcome)).toMatchObject(REFUSED);
      for (const table of [
        "app.goods",
        "app.goods_inventory",
        "app.karaoke_sales_configurations",
        "app.karaoke_exclusive_scopes",
        "app.karaoke_slots",
      ])
        expect(await count(table), table).toBe(0);
      expect(await snapshotSeededTables(admin)).toEqual(before);
      expect(await seedAudits()).toBe(audits);

      // INF-SEED-004: the cause is corrected and the same command is run again.
      const corrected = await runSeed({
        input: withSalesCurrency(input, { offerings: "USD", goods: "USD", karaoke: "USD" }),
      });
      expect(shape(corrected.outcome).outcome).toBe("CREATED");
      expect(await count("app.goods")).toBe(1);
      expect(await count("app.karaoke_sales_configurations")).toBe(1);
      expect(await currencies()).toEqual(["USD"]);
    } finally {
      await pool.end();
    }
  });

  it("TC-API-ADM-ENT-SALES-003-046 (b) the other order: after the seed has created a JPY Goods, a PATCH to USD is 422 DOMAIN_RULE_VIOLATION and the Offering stays JPY", async () => {
    const actor = await seedAdministrator(admin);
    const marker = newMarker();
    const offering = await seedOneOffering(marker);
    expect(shape((await runSeed({ input: jpyGoodsInput(marker) })).outcome).outcome).toBe(
      "CREATED",
    );
    const pool = await warmedPool();
    try {
      const patch = await respond(appOf(pool, actor).update(offering.ref, { currency: "USD" }));
      expect(patch.status).toBe(422);
      expect(patch.body.error?.code).toBe("DOMAIN_RULE_VIOLATION");
      expect((await storedOffering(admin, offering.id)).currency).toBe("JPY");
    } finally {
      await pool.end();
    }
  });
});

describe("TC-API-ADM-ENT-SALES-003-047 the seed waits for the advisory lock a PATCH holds and then reads its currency (API-ADM-ENT-SALES-003, BR-SAL-009, DB-SEED-002 / 003, TST-SEED-003, TST-CON-001, UCR-030-002)", () => {
  it("TC-API-ADM-ENT-SALES-003-047 while the PATCH to USD is held at a barrier in its Offering UPDATE the seed of a JPY Goods waits for that advisory lock; the PATCH is 200 and the seed is then FAILED, with no Goods, Inventory or seed Audit Event", async () => {
    const actor = await seedAdministrator(admin);
    const marker = newMarker();
    const offering = await seedOneOffering(marker);
    const audits = await seedAudits();
    const pool = await warmedPool();
    const barrier = await installOfferingUpdateBarrier(admin);
    const calls: Promise<unknown>[] = [];
    try {
      await barrier.hold();
      const patch = respond(appOf(pool, actor).update(offering.ref, { currency: "USD" }));
      calls.push(patch);
      // Both waits below end before the 5 s statement timeout of the held UPDATE, so a harness failure shows as such.
      await waitUntil(async () => (await barrier.waiters()).length === 1, {
        intervalMs: 10,
        timeoutMs: 3_000,
        label: "the PATCH held at the barrier in its UPDATE",
      });
      const [patchPid] = await barrier.waiters();
      // The seed advisory lock; the barrier's lock is only waited for, so it is not counted.
      expect(await advisoryLocksHeldBy(admin, patchPid as number)).toBe(1);

      const seed = runSeed({ input: jpyGoodsInput(marker) });
      calls.push(seed);
      await waitUntil(
        async () =>
          (await advisoryWaitersOf(admin, patchPid as number, "app_migrator")).length === 1,
        { intervalMs: 10, timeoutMs: 3_000, label: "the seed waiting for the PATCH's lock" },
      );
      await barrier.release();

      const result = await patch;
      expect(result.status).toBe(200);
      expect((await storedOffering(admin, offering.id)).currency).toBe("USD");
      expect(shape((await seed).outcome)).toMatchObject(REFUSED);
      expect(await count("app.goods")).toBe(0);
      expect(await count("app.goods_inventory")).toBe(0);
      expect(await seedAudits()).toBe(audits);
      expect((await salesAuditRows(admin, [OPERATION_ID])).map((row) => row.audit_result)).toEqual([
        "COMMITTED",
      ]);
      // One UPDATE came to the barrier: the PATCH was not retried, so it held the seed's lock all along.
      expect(await barrier.reached()).toBe(1);
    } finally {
      await barrier.release();
      await Promise.allSettled(calls);
      await barrier.remove();
      await pool.end();
    }
  });
});
