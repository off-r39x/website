// PR-L2-6 (G4 / G3 on a real PostgreSQL 17), plan v1.13 (user decision J-10): API-ADM-ENT-SALES-001 / 002 / 003 on stored sales
// periods and check-in windows whose two ends fall in one millisecond. The CHECKs of SPEC-100 §15.1 compare microseconds, so such a
// row is valid; the response truncates to milliseconds (SPEC-110 §10), which keeps the order, so both ends come out as the same
// text and the row is answered. This revises the reading of SPEC-110 §10 of plan v1.9 / v1.10 (500); it is not a match to the
// implementation. A reversed period cannot be stored here (the CHECK): tests/unit/l2-6-entry-offering-response-period.test.ts and
// TC-API-ADM-ENT-SALES-003-043 cover it. A file of its own: it has its own database, so that the list holds only the rows of the
// case. The rows are written by the setup identity; the repository and the routes run as app_api_runtime over verified TLS
// (tests/harness/api/entry-sales-rig.ts `salesDbApp`). Needs TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip)
// without them. Rule IDs and fixtures: see tests/traceability/test-manifest.json. Synthetic data only.
import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as dbPackage from "../../packages/db/src/index.ts";
import { OTHER_KEY, type SalesDbApp, salesDbApp } from "../harness/api/entry-sales-rig.ts";
import {
  OPERATION_ID,
  resetSalesWorld,
  salesAuditRows,
  salesWorldCounts,
  seedAdministrator,
  seedEvent,
  seedSalesOffering,
} from "../harness/db/entry-sales-fixtures.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import type { SeededProfile } from "../harness/db/role-assignment-fixtures.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 60000 });

let admin: Client;
let runtime: ReturnType<typeof dbPackage.createDatabase>;

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  await installSyntheticDirectory(admin);
  const ca = await readFile(caPath as string, "utf8");
  const runtimeUrl = new URL(url as string);
  runtimeUrl.username = "app_api_runtime";
  runtimeUrl.password = "";
  runtimeUrl.search = "";
  runtime = dbPackage.createDatabase({
    connectionString: runtimeUrl.href,
    environment: "test",
    service: "api",
    ca,
  });
});
afterAll(async () => {
  await runtime?.close();
  await admin?.end();
});
beforeEach(async () => {
  await resetSalesWorld(admin);
  // This file makes no Order and no Allocation, so every Offering can go: each case sees only its own rows.
  await admin.query("DELETE FROM app.entry_ticket_offerings");
});

const T_START = "2026-12-10T00:00:00.000Z";
const T_END = "2026-12-20T00:00:00.000Z";
const C_OPEN = "2026-12-20T00:00:00.000Z";
const C_CLOSE = "2026-12-20T09:00:00.000Z";
const NAME = "合成 入場券 元";
const NEW_NAME = "合成 入場券 新";
const OLD_UPDATED = "2026-12-05T01:02:03.456789Z";
/** Both ends inside one millisecond; the response shows `SAME_SALES` / `SAME_CHECKIN` twice. */
const SALES_IN_ONE_MS = {
  salesStartsAt: "2026-12-20T00:00:00.000100Z",
  salesEndsAt: "2026-12-20T00:00:00.000900Z",
} as const;
const CHECKIN_IN_ONE_MS = {
  checkinOpensAt: "2026-12-20T09:00:00.000100Z",
  checkinClosesAt: "2026-12-20T09:00:00.000900Z",
} as const;
const SAME_SALES = "2026-12-20T00:00:00.000Z";
const SAME_CHECKIN = "2026-12-20T09:00:00.000Z";

type Body = {
  data?: Record<string, unknown>;
  error?: { code: string; request_id: string; details: unknown };
};
const bodyOf = async (res: Response): Promise<Body> => (await res.json()) as Body;
const dataOf = async (res: Response): Promise<Record<string, unknown>> => {
  expect(res.status).toBe(200);
  return (await bodyOf(res)).data as Record<string, unknown>;
};
const storeOf = (): unknown =>
  (
    dbPackage as unknown as { createEntryOfferingAdminRepository(pool: unknown): unknown }
  ).createEntryOfferingAdminRepository(runtime.pool);
/** A new app per request: its own in-memory limiter, so that Stage 2 never limits the case under test. */
const appFor = (actor: SeededProfile): SalesDbApp => salesDbApp({ store: storeOf(), actor });
const audits = () => salesAuditRows(admin, [OPERATION_ID]);

type Seed = NonNullable<Parameters<typeof seedSalesOffering>[2]>;
const seedOffering = async (seed: Seed = {}) =>
  seedSalesOffering(admin, await seedEvent(admin), {
    name: NAME,
    capacity: 10,
    held: 3,
    committed: 2,
    salesStartsAt: T_START,
    salesEndsAt: T_END,
    checkinOpensAt: C_OPEN,
    checkinClosesAt: C_CLOSE,
    updatedAt: OLD_UPDATED,
    ...seed,
  });
/** An Administrator and an Offering with explicit values unless given. */
async function scene(seed: Seed = {}) {
  const actor = await seedAdministrator(admin);
  return { actor, offering: await seedOffering(seed) };
}

/** Every column of the Offering as the database holds it (microseconds). */
const fullRow = async (id: string): Promise<Record<string, unknown>> =>
  (
    await admin.query(
      "SELECT to_jsonb(o) AS row FROM app.entry_ticket_offerings o WHERE o.id = $1::bigint",
      [id],
    )
  ).rows[0].row;
const allRows = async (): Promise<unknown[]> =>
  (await admin.query("SELECT to_jsonb(o) AS row FROM app.entry_ticket_offerings o ORDER BY o.id"))
    .rows;
const NOTHING_WRITTEN = { records: 0, audits: 0 };

// ---- TC-API-ADM-ENT-SALES-001-004 ----------------------------------------------------------------------------------------

type ListData = {
  items: Record<string, unknown>[];
  page: { next_cursor: string | null; has_more: boolean };
};
const listData = async (res: Response): Promise<ListData> =>
  (await dataOf(res)) as unknown as ListData;

describe("TC-API-ADM-ENT-SALES-001-004 a page that holds a sales period or a check-in window inside one millisecond is 200 (SPEC-110 §10, §48.1, DEV-API-003, J-10)", () => {
  it("TC-API-ADM-ENT-SALES-001-004 four rows (a plain one, a period in one millisecond, a window in one millisecond, both): the whole list and both pages of limit 2 are 200, newest first, ten keys each; the two ends of such a period are the same text; nothing is written", async () => {
    const actor = await seedAdministrator(admin);
    const at = (n: number) => `2026-12-01T00:00:0${n}.000000Z`;
    const a = await seedOffering({ createdAt: at(1) });
    const b = await seedOffering({ createdAt: at(2), ...SALES_IN_ONE_MS });
    const c = await seedOffering({ createdAt: at(3), ...CHECKIN_IN_ONE_MS });
    const d = await seedOffering({ createdAt: at(4), ...SALES_IN_ONE_MS, ...CHECKIN_IN_ONE_MS });
    const before = await allRows();
    const newestFirst = [d.ref, c.ref, b.ref, a.ref];
    const inOneMs = { sales_starts_at: SAME_SALES, sales_ends_at: SAME_SALES };
    const plain = { sales_starts_at: T_START, sales_ends_at: T_END };

    const all = await listData(await appFor(actor).list("?limit=100"));
    expect(all.items.map((item) => item.offering_ref)).toEqual(newestFirst);
    expect(all.page).toEqual({ next_cursor: null, has_more: false });
    expect(all.items[0]).toMatchObject(inOneMs);
    expect(all.items[1]).toMatchObject(plain);
    expect(all.items[2]).toMatchObject(inOneMs);
    expect(all.items[3]).toMatchObject(plain);
    for (const item of all.items) expect(Object.keys(item)).toHaveLength(10);

    const first = await listData(await appFor(actor).list("?limit=2"));
    expect(first.page.has_more).toBe(true);
    const second = await listData(
      await appFor(actor).list(`?limit=2&cursor=${first.page.next_cursor}`),
    );
    expect(second.page).toEqual({ next_cursor: null, has_more: false });
    expect([...first.items, ...second.items].map((item) => item.offering_ref)).toEqual(newestFirst);

    expect(await allRows()).toEqual(before);
    expect(await salesWorldCounts(admin)).toEqual(NOTHING_WRITTEN);
  });
});

// ---- TC-API-ADM-ENT-SALES-002-004 ----------------------------------------------------------------------------------------

describe("TC-API-ADM-ENT-SALES-002-004 the detail of a sales period or a check-in window inside one millisecond is 200 with the same text at both ends (SPEC-110 §10, §48.1, DEV-API-003, J-10)", () => {
  it.each<[string, Seed, Record<string, string>]>([
    [
      "a sales period",
      SALES_IN_ONE_MS,
      {
        sales_starts_at: SAME_SALES,
        sales_ends_at: SAME_SALES,
        checkin_opens_at: C_OPEN,
        checkin_closes_at: C_CLOSE,
      },
    ],
    [
      "a check-in window",
      CHECKIN_IN_ONE_MS,
      {
        sales_starts_at: T_START,
        sales_ends_at: T_END,
        checkin_opens_at: SAME_CHECKIN,
        checkin_closes_at: SAME_CHECKIN,
      },
    ],
    [
      "both",
      { ...SALES_IN_ONE_MS, ...CHECKIN_IN_ONE_MS },
      {
        sales_starts_at: SAME_SALES,
        sales_ends_at: SAME_SALES,
        checkin_opens_at: SAME_CHECKIN,
        checkin_closes_at: SAME_CHECKIN,
      },
    ],
  ])(
    "TC-API-ADM-ENT-SALES-002-004 (a) %s inside one millisecond: 200, nothing is written",
    async (_label, seed, instants) => {
      const { actor, offering } = await scene(seed);
      const before = await fullRow(offering.id);
      expect(await dataOf(await appFor(actor).read(offering.ref))).toMatchObject(instants);
      expect(await fullRow(offering.id)).toEqual(before);
      expect(await salesWorldCounts(admin)).toEqual(NOTHING_WRITTEN);
    },
  );

  it("TC-API-ADM-ENT-SALES-002-004 (b) control: ends one microsecond apart in different milliseconds are two different texts", async () => {
    const { actor, offering } = await scene({
      salesStartsAt: "2026-12-20T00:00:00.000999Z",
      salesEndsAt: "2026-12-20T00:00:00.001000Z",
    });
    const before = await fullRow(offering.id);
    expect(await dataOf(await appFor(actor).read(offering.ref))).toMatchObject({
      sales_starts_at: "2026-12-20T00:00:00.000Z",
      sales_ends_at: "2026-12-20T00:00:00.001Z",
    });
    expect(await fullRow(offering.id)).toEqual(before);
    expect(await salesWorldCounts(admin)).toEqual(NOTHING_WRITTEN);
  });
});

// ---- TC-API-ADM-ENT-SALES-003-041 ----------------------------------------------------------------------------------------

describe("TC-API-ADM-ENT-SALES-003-041 an Offering whose sales period and check-in window each fall in one millisecond is changed, replayed and read like any other; the request body keeps < (SPEC-110 §10, §48.1, §18.1 API-IDM-004, DEV-API-003, J-10)", () => {
  it("TC-API-ADM-ENT-SALES-003-041 (a) a change of the name is 200 and keeps the microseconds; (b) the replay and (c) the detail answer the same data; (d) its updated_at is good as expected_updated_at for the next change", async () => {
    const { actor, offering } = await scene({ ...SALES_IN_ONE_MS, ...CHECKIN_IN_ONE_MS });
    const before = await fullRow(offering.id);
    const instants = {
      sales_starts_at: SAME_SALES,
      sales_ends_at: SAME_SALES,
      checkin_opens_at: SAME_CHECKIN,
      checkin_closes_at: SAME_CHECKIN,
    };

    const changed = await dataOf(await appFor(actor).update(offering.ref, { name: NEW_NAME }));
    expect(changed).toMatchObject({ name: NEW_NAME, ...instants });
    const after = await fullRow(offering.id);
    expect(after).toEqual({ ...before, name: NEW_NAME, updated_at: expect.any(String) });
    expect(
      (
        await admin.query(
          "SELECT updated_at > $2::timestamptz AS later FROM app.entry_ticket_offerings WHERE id = $1::bigint",
          [offering.id, OLD_UPDATED],
        )
      ).rows[0].later,
    ).toBe(true);
    expect(await salesWorldCounts(admin)).toEqual({ records: 1, audits: 1 });
    const rows = await audits();
    expect(rows[0]).toMatchObject({ audit_result: "COMMITTED" });
    expect(rows[0]?.changed_fields).toEqual(["name"]);

    expect(await dataOf(await appFor(actor).update(offering.ref, { name: NEW_NAME }))).toEqual(
      changed,
    );
    expect(await salesWorldCounts(admin)).toEqual({ records: 1, audits: 1 });
    expect(await fullRow(offering.id)).toEqual(after);

    expect(await dataOf(await appFor(actor).read(offering.ref))).toEqual(changed);

    const next = await dataOf(
      await appFor(actor).update(
        offering.ref,
        { sales_capacity: 8, expected_updated_at: changed.updated_at },
        OTHER_KEY,
      ),
    );
    expect(next).toMatchObject({ sales_capacity: 8, ...instants });
    expect(await salesWorldCounts(admin)).toEqual({ records: 2, audits: 2 });
  });

  it.each<[string, Record<string, string>]>([
    ["the sales period", { sales_starts_at: SAME_SALES, sales_ends_at: SAME_SALES }],
    ["the check-in window", { checkin_opens_at: SAME_CHECKIN, checkin_closes_at: SAME_CHECKIN }],
  ])(
    "TC-API-ADM-ENT-SALES-003-041 (e) sending the two equal ends of %s back as a body is 400 VALIDATION_FAILED and writes nothing",
    async (_label, body) => {
      const { actor, offering } = await scene({ ...SALES_IN_ONE_MS, ...CHECKIN_IN_ONE_MS });
      const before = await fullRow(offering.id);
      const res = await appFor(actor).update(offering.ref, body);
      expect(res.status).toBe(400);
      expect((await bodyOf(res)).error).toMatchObject({ code: "VALIDATION_FAILED", details: null });
      expect(await fullRow(offering.id)).toEqual(before);
      expect(await salesWorldCounts(admin)).toEqual(NOTHING_WRITTEN);
    },
  );
});
