// PR-L2-6 (G4 / G3 on a real PostgreSQL 17), plan v1.11 D-11: API-ADM-ENT-SALES-001 / 002 / 003 on stored instants that SPEC-110
// §10 cannot express (BC, the year 10000 or later, ±infinity). SPEC-100 §15.1 has no year CHECK, so such a row comes from a path
// other than the API (the initial data, a manual statement). A row that cannot be shown is 500 and is not written to (SPEC-110
// §21, DEV-API-003, API-IDM-004), and the period is judged on the instant order (§48.1, BR-SAL-003), never on the text. A file of
// its own: it has its own database, and the out-of-range Offerings must not reach the lists of other cases. The rows are written by
// the setup identity (every one satisfies the CHECKs of §15.1); the repository and the routes run as app_api_runtime over verified
// TLS (tests/harness/api/entry-sales-rig.ts `salesDbApp`). `storedOffering` is not used here: its to_char shows a BC year as AD.
// Needs TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them. Rule IDs and fixtures: see
// tests/traceability/test-manifest.json. Synthetic data only.
import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as dbPackage from "../../packages/db/src/index.ts";
import { type SalesDbApp, salesDbApp } from "../harness/api/entry-sales-rig.ts";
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
import { BC_INSTANT } from "../harness/db/timestamp-range.ts";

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

/** The last microsecond before year 1. */
const BC_LAST = "0001-12-31 23:59:59.999999+00 BC";
/** An RFC 3339 instant the initial data accepts; in UTC it is 1 BC. */
const BC_BY_OFFSET = "0001-01-01T00:00:00+01:00";
const YEAR_10000 = "10000-01-01 00:00:00+00";
const T_START = "2026-12-10T00:00:00.000Z";
const T_END = "2026-12-20T00:00:00.000Z";
const C_OPEN = "2026-12-20T00:00:00.000Z";
const C_CLOSE = "2026-12-20T09:00:00.000Z";
const NAME = "合成 入場券 元";
const OLD_UPDATED = "2026-12-05T01:02:03.456789Z";

type Body = {
  data?: Record<string, unknown>;
  error?: { code: string; request_id: string; details: unknown };
};
const bodyOf = async (res: Response): Promise<Body> => (await res.json()) as Body;
const storeOf = (): unknown =>
  (
    dbPackage as unknown as { createEntryOfferingAdminRepository(pool: unknown): unknown }
  ).createEntryOfferingAdminRepository(runtime.pool);
/** A new app per request: its own in-memory limiter, so that Stage 2 never limits the case under test. */
const appFor = (actor: SeededProfile): SalesDbApp => salesDbApp({ store: storeOf(), actor });
const audits = () => salesAuditRows(admin, [OPERATION_ID]);

type Seed = NonNullable<Parameters<typeof seedSalesOffering>[2]>;
/** An Administrator and an Offering with explicit values (held 3, committed 2, capacity 10, every instant in range) unless given. */
async function scene(seed: Seed = {}) {
  const actor = await seedAdministrator(admin);
  const offering = await seedSalesOffering(admin, await seedEvent(admin), {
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
  return { actor, offering };
}

/** Every column of the Offering as the database holds it. */
const fullRow = async (id: string): Promise<unknown> =>
  (
    await admin.query(
      "SELECT to_jsonb(o) AS row FROM app.entry_ticket_offerings o WHERE o.id = $1::bigint",
      [id],
    )
  ).rows[0].row;
/** Whether the column holds exactly the instant of the literal (judged by the database). */
const holds = async (
  id: string,
  column: "checkin_opens_at" | "sales_starts_at",
  instant: string,
): Promise<boolean> =>
  (
    await admin.query(
      `SELECT ${column} = $2::timestamptz AS same FROM app.entry_ticket_offerings WHERE id = $1::bigint`,
      [id, instant],
    )
  ).rows[0].same;
const expectInternalError = async (res: Response): Promise<void> => {
  expect(res.status).toBe(500);
  const body = await bodyOf(res);
  expect(body.error).toMatchObject({ code: "INTERNAL_ERROR", details: null });
  expect(body).not.toHaveProperty("data");
};
const NOTHING_WRITTEN = { records: 0, audits: 0 };

// ---- TC-API-ADM-ENT-SALES-002-003 ----------------------------------------------------------------------------------------

describe("TC-API-ADM-ENT-SALES-002-003 the detail of an Offering with an instant outside years 0001..9999 is 500; created_at is not part of it (SPEC-110 §10, §21, §48.1, DEV-API-003)", () => {
  it.each<[string, Seed]>([
    ["sales_starts_at BC", { salesStartsAt: BC_INSTANT }],
    ["sales_starts_at -infinity", { salesStartsAt: "-infinity" }],
    ["sales_ends_at year 10000", { salesEndsAt: YEAR_10000 }],
    ["sales_ends_at infinity", { salesEndsAt: "infinity" }],
    [
      "checkin_opens_at 1 BC by its offset, no closing",
      { checkinOpensAt: BC_BY_OFFSET, checkinClosesAt: null },
    ],
    [
      "checkin_closes_at infinity, no opening",
      { checkinOpensAt: null, checkinClosesAt: "infinity" },
    ],
    ["updated_at BC", { updatedAt: BC_LAST }],
    ["updated_at year 10000", { updatedAt: YEAR_10000 }],
  ])("TC-API-ADM-ENT-SALES-002-003 (a) %s: 500, nothing changes", async (_label, seed) => {
    const { actor, offering } = await scene(seed);
    const before = await fullRow(offering.id);
    await expectInternalError(await appFor(actor).read(offering.ref));
    expect(await fullRow(offering.id)).toEqual(before);
    expect(await salesWorldCounts(admin)).toEqual(NOTHING_WRITTEN);
  });

  it("TC-API-ADM-ENT-SALES-002-003 (b) only created_at BC: 200, the detail does not carry it", async () => {
    const { actor, offering } = await scene({ createdAt: BC_INSTANT });
    const before = await fullRow(offering.id);
    const res = await appFor(actor).read(offering.ref);
    expect(res.status).toBe(200);
    expect((await bodyOf(res)).data).toMatchObject({ offering_ref: offering.ref });
    expect(await fullRow(offering.id)).toEqual(before);
    expect(await salesWorldCounts(admin)).toEqual(NOTHING_WRITTEN);
  });

  it("TC-API-ADM-ENT-SALES-002-003 (c) the first microsecond of year 1 and the last of year 9999 are inside the range: 200, truncated to milliseconds", async () => {
    const first = "0001-01-01 00:00:00+00";
    const last = "9999-12-31 23:59:59.999999+00";
    const wireFirst = "0001-01-01T00:00:00.000Z";
    const wireLast = "9999-12-31T23:59:59.999Z";
    const { actor, offering } = await scene({
      salesStartsAt: first,
      salesEndsAt: last,
      checkinOpensAt: first,
      checkinClosesAt: last,
      updatedAt: last,
    });
    const before = await fullRow(offering.id);
    const res = await appFor(actor).read(offering.ref);
    expect(res.status).toBe(200);
    expect((await bodyOf(res)).data).toMatchObject({
      sales_starts_at: wireFirst,
      sales_ends_at: wireLast,
      checkin_opens_at: wireFirst,
      checkin_closes_at: wireLast,
      updated_at: wireLast,
    });
    expect(await fullRow(offering.id)).toEqual(before);
    expect(await salesWorldCounts(admin)).toEqual(NOTHING_WRITTEN);
  });
});

// ---- TC-API-ADM-ENT-SALES-001-003 ----------------------------------------------------------------------------------------

type ListData = {
  items: Record<string, unknown>[];
  page: { next_cursor: string | null; has_more: boolean };
};
const listData = async (res: Response): Promise<ListData> => {
  expect(res.status).toBe(200);
  return (await bodyOf(res)).data as unknown as ListData;
};
const allRows = async (): Promise<unknown[]> =>
  (await admin.query("SELECT to_jsonb(o) AS row FROM app.entry_ticket_offerings o ORDER BY o.id"))
    .rows;

describe("TC-API-ADM-ENT-SALES-001-003 a page that would show an instant outside years 0001..9999, or issue a cursor at one, is 500; no row is left out (SPEC-110 §10, §12 API-QRY-005, §21, §48.1, DEV-API-003)", () => {
  it.each<[string, Seed]>([
    ["sales_starts_at BC", { salesStartsAt: BC_INSTANT }],
    ["sales_ends_at infinity", { salesEndsAt: "infinity" }],
  ])(
    "TC-API-ADM-ENT-SALES-001-003 (a) a row with %s beside a row in range: the whole list is 500",
    async (_label, seed) => {
      const { actor } = await scene();
      await scene(seed);
      const before = await allRows();
      await expectInternalError(await appFor(actor).list("?limit=100"));
      expect(await allRows()).toEqual(before);
      expect(await salesWorldCounts(admin)).toEqual(NOTHING_WRITTEN);
    },
  );

  it("TC-API-ADM-ENT-SALES-001-003 (b) checkin_opens_at BC and updated_at year 10000 are not in an item: 200 with both rows, ten keys each", async () => {
    const { actor, offering: checkin } = await scene({ checkinOpensAt: BC_INSTANT });
    const { offering: updated } = await scene({ updatedAt: YEAR_10000 });
    const before = await allRows();
    const data = await listData(await appFor(actor).list("?limit=100"));
    expect(data.items.map((item) => item.offering_ref).sort()).toEqual(
      [checkin.ref, updated.ref].sort(),
    );
    for (const item of data.items) expect(Object.keys(item)).toHaveLength(10);
    expect(await allRows()).toEqual(before);
    expect(await salesWorldCounts(admin)).toEqual(NOTHING_WRITTEN);
  });

  it("TC-API-ADM-ENT-SALES-001-003 (c) created_at in range, BC and -infinity: the whole list is 200 newest first; a page that ends at the BC row and has more is 500, because its cursor cannot be made", async () => {
    const { actor, offering: a } = await scene({ createdAt: "2026-12-01T00:00:03Z" });
    const { offering: b } = await scene({ createdAt: BC_INSTANT });
    const { offering: c } = await scene({ createdAt: "-infinity" });
    const before = await allRows();

    const all = await listData(await appFor(actor).list("?limit=3"));
    expect(all.items.map((item) => item.offering_ref)).toEqual([a.ref, b.ref, c.ref]);
    expect(all.page).toEqual({ next_cursor: null, has_more: false });

    await expectInternalError(await appFor(actor).list("?limit=2"));

    const first = await listData(await appFor(actor).list("?limit=1"));
    expect(first.items.map((item) => item.offering_ref)).toEqual([a.ref]);
    expect(first.page.has_more).toBe(true);
    await expectInternalError(
      await appFor(actor).list(`?limit=1&cursor=${first.page.next_cursor}`),
    );

    expect(await allRows()).toEqual(before);
    expect(await salesWorldCounts(admin)).toEqual(NOTHING_WRITTEN);
  });
});

// ---- TC-API-ADM-ENT-SALES-003-033 ----------------------------------------------------------------------------------------

describe("TC-API-ADM-ENT-SALES-003-033 a change that would leave an instant outside years 0001..9999 on the row is 500 before the commit: nothing is written and the key is not used up (SPEC-110 §48.1, §18.1 API-IDM-004, SPEC-160 OBS-AUD-012, DEV-API-003, BR-SAL-003)", () => {
  const BY_OFFSET: Seed = { checkinOpensAt: BC_BY_OFFSET, checkinClosesAt: null };

  /** 500 with the row as it was and no replay record and no Audit Event (COMMITTED, NOOP or REJECTED). */
  async function unwritten(
    actor: SeededProfile,
    offering: { id: string; ref: string },
    body: Record<string, unknown>,
  ): Promise<void> {
    const before = await fullRow(offering.id);
    await expectInternalError(await appFor(actor).update(offering.ref, body));
    expect.soft(await fullRow(offering.id)).toEqual(before);
    expect.soft(await salesWorldCounts(admin)).toEqual(NOTHING_WRITTEN);
  }

  it("TC-API-ADM-ENT-SALES-003-033 (a) checkin_opens_at 1 BC by its offset, a change of sales_capacity: 500; the same key with a body that puts the opening in range is 200, not 409", async () => {
    const { actor, offering } = await scene(BY_OFFSET);
    await unwritten(actor, offering, { sales_capacity: 8 });
    const other = await appFor(actor).update(offering.ref, { checkin_opens_at: C_OPEN });
    expect(other.status).toBe(200);
    expect(await salesWorldCounts(admin)).toEqual({ records: 1, audits: 1 });
  });

  it("TC-API-ADM-ENT-SALES-003-033 (b) the same row, a NOOP (the current name): 500", async () => {
    const { actor, offering } = await scene(BY_OFFSET);
    await unwritten(actor, offering, { name: NAME });
  });

  it("TC-API-ADM-ENT-SALES-003-033 (c) sales_starts_at BC and only a later sales_ends_at in range: the period holds, so it is 500, not 422, and there is no REJECTED Audit Event", async () => {
    const { actor, offering } = await scene({ salesStartsAt: BC_INSTANT });
    await unwritten(actor, offering, { sales_ends_at: "2026-12-21T00:00:00.000Z" });
  });

  it.each([YEAR_10000, "infinity"])(
    "TC-API-ADM-ENT-SALES-003-033 (d) updated_at %s, a change of the name: 500",
    async (updatedAt) => {
      const { actor, offering } = await scene({ updatedAt });
      await unwritten(actor, offering, { name: "合成 入場券 新" });
    },
  );

  it("TC-API-ADM-ENT-SALES-003-033 (e) a replay of a change whose row went out of range afterwards is 500 and writes nothing more", async () => {
    const { actor, offering } = await scene();
    const body = { name: "合成 入場券 新" };
    expect((await appFor(actor).update(offering.ref, body)).status).toBe(200);
    await admin.query(
      "UPDATE app.entry_ticket_offerings SET checkin_opens_at = $2::timestamptz WHERE id = $1::bigint",
      [offering.id, BC_INSTANT],
    );
    const before = await fullRow(offering.id);
    await expectInternalError(await appFor(actor).update(offering.ref, body));
    expect(await fullRow(offering.id)).toEqual(before);
    expect(await salesWorldCounts(admin)).toEqual({ records: 1, audits: 1 });
  });

  it("TC-API-ADM-ENT-SALES-003-033 (f) updated_at year 10000 with expected_updated_at is 409 STATE_CONFLICT with one REJECTED Audit Event, as before", async () => {
    const { actor, offering } = await scene({ updatedAt: YEAR_10000 });
    const before = await fullRow(offering.id);
    const res = await appFor(actor).update(offering.ref, {
      name: "合成 入場券 新",
      expected_updated_at: "2026-12-05T01:02:03.456Z",
    });
    expect(res.status).toBe(409);
    expect((await bodyOf(res)).error).toMatchObject({ code: "STATE_CONFLICT" });
    expect(await fullRow(offering.id)).toEqual(before);
    expect((await salesWorldCounts(admin)).records).toBe(0);
    const rows = await audits();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ audit_result: "REJECTED", reason_code: "STATE_CONFLICT" });
  });

  // Both ends of a pair on the same side of the range: the text of each is 'out-of-range', but the row holds the CHECK.
  it.each<[string, Seed, Record<string, unknown>]>([
    [
      "sales from -infinity to a BC end, a change of sales_capacity",
      { salesStartsAt: "-infinity", salesEndsAt: BC_INSTANT },
      { sales_capacity: 8 },
    ],
    [
      "check-in from 44 BC to 1 BC, a change of the name",
      { checkinOpensAt: BC_INSTANT, checkinClosesAt: BC_LAST },
      { name: "合成 入場券 新" },
    ],
    [
      "sales from year 10000 to infinity, a change of the name",
      { salesStartsAt: YEAR_10000, salesEndsAt: "infinity" },
      { name: "合成 入場券 新" },
    ],
  ])(
    "TC-API-ADM-ENT-SALES-003-033 (g) %s: the period holds, so it is 500, not 422, and there is no REJECTED Audit Event",
    async (_label, seed, body) => {
      const { actor, offering } = await scene(seed);
      await unwritten(actor, offering, body);
    },
  );
});

// ---- TC-API-ADM-ENT-SALES-003-034 ----------------------------------------------------------------------------------------
// 'out-of-range' as a text sorts after every digit: comparing it would refuse periods that hold and let broken ones reach the
// CHECK. The period is judged on the order of the instants (plan v1.11 D-11, J-8).

describe("TC-API-ADM-ENT-SALES-003-034 the period of a row with instants outside years 0001..9999 is judged on the order of the instants, and the API can repair such a row (SPEC-110 §48.1, BR-SAL-003, SPEC-160 OBS-AUD-012)", () => {
  async function refused(seed: Seed, body: Record<string, unknown>): Promise<void> {
    const { actor, offering } = await scene(seed);
    const before = await fullRow(offering.id);
    const res = await appFor(actor).update(offering.ref, body);
    expect(res.status).toBe(422);
    expect((await bodyOf(res)).error).toMatchObject({
      code: "DOMAIN_RULE_VIOLATION",
      details: null,
    });
    expect(await fullRow(offering.id)).toEqual(before);
    expect((await salesWorldCounts(admin)).records).toBe(0);
    const rows = await audits();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      audit_result: "REJECTED",
      reason_code: "DOMAIN_RULE_VIOLATION",
    });
    // SPEC-160 §37 (UCR-160-008): only the capacity 422 records the §35 counters; a period 422 records none of them.
    for (const counter of [
      "sales_capacity_before",
      "sales_capacity_after",
      "held_quantity",
      "committed_quantity",
    ]) {
      expect(rows[0]?.safe_change_summary ?? {}).not.toHaveProperty(counter);
    }
  }

  it("TC-API-ADM-ENT-SALES-003-034 (a) from -infinity to a BC end, a new start in range is after the end: 422, not 500", async () => {
    await refused(
      { salesStartsAt: "-infinity", salesEndsAt: BC_INSTANT },
      { sales_starts_at: T_START },
    );
  });

  it("TC-API-ADM-ENT-SALES-003-034 (b) a start in the year 10000, a new end in range is before it: 422, not the 500 of the CHECK", async () => {
    await refused(
      { salesStartsAt: YEAR_10000, salesEndsAt: "10000-01-02 00:00:00+00" },
      { sales_ends_at: T_END },
    );
  });

  it("TC-API-ADM-ENT-SALES-003-034 (c) checkin_opens_at 44 BC, the same month and day of AD 44 is a change, not a NOOP: 200 and the row is repaired", async () => {
    const { actor, offering } = await scene({ checkinOpensAt: BC_INSTANT });
    const res = await appFor(actor).update(offering.ref, {
      checkin_opens_at: "0044-03-15T12:00:00.000Z",
    });
    expect(res.status).toBe(200);
    expect((await bodyOf(res)).data).toMatchObject({
      checkin_opens_at: "0044-03-15T12:00:00.000Z",
    });
    expect(await holds(offering.id, "checkin_opens_at", "0044-03-15 12:00:00+00")).toBe(true);
    expect((await salesWorldCounts(admin)).records).toBe(1);
    const rows = await audits();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ audit_result: "COMMITTED" });
    expect(rows[0]?.changed_fields).toEqual(["checkin_opens_at"]);
  });

  it("TC-API-ADM-ENT-SALES-003-034 (d) sales_starts_at BC, a new start in range is 200 and the row is repaired", async () => {
    const { actor, offering } = await scene({ salesStartsAt: BC_INSTANT });
    const res = await appFor(actor).update(offering.ref, { sales_starts_at: T_START });
    expect(res.status).toBe(200);
    expect((await bodyOf(res)).data).toMatchObject({ sales_starts_at: T_START });
    expect(await holds(offering.id, "sales_starts_at", T_START)).toBe(true);
    expect(await salesWorldCounts(admin)).toEqual({ records: 1, audits: 1 });
  });

  it.each([BC_LAST, "-infinity"])(
    "TC-API-ADM-ENT-SALES-003-034 (d) updated_at %s, a change of the name is 200 and updated_at is the time of the change",
    async (updatedAt) => {
      const { actor, offering } = await scene({ updatedAt });
      const res = await appFor(actor).update(offering.ref, { name: "合成 入場券 新" });
      expect(res.status).toBe(200);
      expect((await bodyOf(res)).data).toMatchObject({
        name: "合成 入場券 新",
        updated_at: expect.stringMatching(/^2\d{3}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
      });
      expect(await salesWorldCounts(admin)).toEqual({ records: 1, audits: 1 });
    },
  );
});
