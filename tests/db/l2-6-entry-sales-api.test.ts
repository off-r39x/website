// PR-L2-6 C1 (G4 / G3 on a real PostgreSQL 17): API-ADM-ENT-SALES-001 (list), 002 (detail) and 003 (PATCH), SPEC-110 §48.1
// (UCR-110-028, UCR-030-002 / 005 / 006), SPEC-100 §15.1 app.entry_ticket_offerings / app.audit_events / app.idempotency_records
// (DB-TIM-004 / UCR-100-007: every UPDATE of the row writes updated_at = greatest(transaction_timestamp(), trunc_ms(old) + 1 ms),
// the purchase and the release included; plan v1.2 / v1.3), SPEC-030 BR-SAL-002 / 003 / 004 / 008 / 009 / 010 / 011, SPEC-160 §35 /
// §37 (UCR-160-008), through createApp with the real Offering repository as app_api_runtime (verified TLS), a stub verifier and
// Principal source (tests/harness/api/entry-sales-rig.ts `salesDbApp`) and a recording logger. What each request wrote is read back by
// the setup identity in its own SQL (the runtime role cannot read the Audit Event or the replay record). Purchases and releases are
// made with the real repositories (createEntryPurchaseRepository, createOrderReleaseRepository).
// Needs TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them. Rule IDs and fixtures: see
// tests/traceability/test-manifest.json. Synthetic data only. Written before the repository and the routes exist: every case fails
// until PR-L2-6 C3 / C4. It does not depend on PR-SL-2 (#169): a name or an amount that is refused is refused by the API first.
import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as dbPackage from "../../packages/db/src/index.ts";
import { KEY, OTHER_KEY, type SalesDbApp, salesDbApp } from "../harness/api/entry-sales-rig.ts";
import {
  entryItem,
  heldAllocationSum,
  OPERATION_ID,
  orderCountOf,
  orderSnapshotsOf,
  purchaseInput,
  resetSalesWorld,
  type Seeded,
  salesAuditRows,
  salesRecords,
  salesWorldCounts,
  seedAdministrator,
  seedEvent,
  seedGoodsWithCurrency,
  seedKaraokeSales,
  seedProfiles,
  seedSalesOffering,
  settle,
  storedOffering,
  untilBlocked,
  wireDetail,
} from "../harness/db/entry-sales-fixtures.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { customerCancel } from "../harness/db/order-release-fixtures.ts";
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
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
type Body = {
  data?: Record<string, unknown>;
  meta?: { request_id: string };
  error?: { code: string; request_id: string; details: unknown };
};
const bodyOf = async (res: Response): Promise<Body> => (await res.json()) as Body;
const storeOf = (): unknown =>
  (
    dbPackage as unknown as { createEntryOfferingAdminRepository(pool: unknown): unknown }
  ).createEntryOfferingAdminRepository(runtime.pool);
/** A new app per request: its own in-memory limiter, so that Stage 2 never limits the case under test. */
const appFor = (actor: SeededProfile, roles?: () => readonly string[]): SalesDbApp =>
  salesDbApp({ store: storeOf(), actor, ...(roles === undefined ? {} : { roles }) });
const audits = () => salesAuditRows(admin, [OPERATION_ID]);
const T_START = "2026-12-10T00:00:00.000Z";
const T_END = "2026-12-20T00:00:00.000Z";
const C_OPEN = "2026-12-20T00:00:00.000Z";
const C_CLOSE = "2026-12-20T09:00:00.000Z";
/** A sales period that is open whenever the test runs: a purchase is refused outside it (BR-SAL-003), whatever the clock of the day. */
const ON_SALE = {
  salesStartsAt: "2020-01-01T00:00:00.000Z",
  salesEndsAt: "2099-12-31T00:00:00.000Z",
} as const;
const OLD_UPDATED = "2026-12-05T01:02:03.456789Z";
const MISSING = "00000000-0000-4000-8000-0000000fffff";

/** An Administrator, an Event and an Offering with explicit values (held 3, committed 2, capacity 10 unless given). */
async function scene(seed: Parameters<typeof seedSalesOffering>[2] = {}) {
  const actor = await seedAdministrator(admin);
  const eventId = await seedEvent(admin);
  const offering = await seedSalesOffering(admin, eventId, {
    name: "合成 入場券 元",
    description: "元の説明",
    unitAmount: 3000,
    capacity: 10,
    held: 3,
    committed: 2,
    purchaseLimit: 4,
    salesStartsAt: T_START,
    salesEndsAt: T_END,
    checkinOpensAt: C_OPEN,
    checkinClosesAt: C_CLOSE,
    updatedAt: OLD_UPDATED,
    ...seed,
  });
  return { actor, eventId, offering };
}

describe("TC-API-ADM-ENT-SALES-001-002 the list is sorted created_at DESC, public_ref DESC, filtered and paged without a gap or a repeat, and shows the counters (SPEC-110 §48.1, §48.3.11, API-QRY-002 / 005)", () => {
  it("TC-API-ADM-ENT-SALES-001-002 (a) walking the pages with limit 3 gives every Offering of the database once in the order the database defines, including rows with the same created_at; each item is the ten-key item of its row", async () => {
    const actor = await seedAdministrator(admin);
    const eventId = await seedEvent(admin);
    const same = "2026-12-01T00:00:02.000000Z";
    for (const [created, state] of [
      ["2026-12-01T00:00:01.000001Z", "ENABLED"],
      [same, "SUSPENDED"],
      [same, "ENABLED"],
      [same, "SUSPENDED"],
      ["2026-12-01T00:00:03.000000Z", "ENABLED"],
    ] as const)
      await seedSalesOffering(admin, eventId, {
        createdAt: created,
        state,
        held: 1,
        committed: 1,
        capacity: 5,
      });
    const expected = (
      await admin.query(
        "SELECT public_ref::text AS ref FROM app.entry_ticket_offerings ORDER BY created_at DESC, public_ref DESC",
      )
    ).rows.map((row) => row.ref as string);
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 200; page += 1) {
      const res = await appFor(actor).list(
        `?limit=3${cursor === undefined ? "" : `&cursor=${cursor}`}`,
      );
      expect(res.status).toBe(200);
      const body = (await bodyOf(res)) as unknown as {
        data: {
          items: Record<string, unknown>[];
          page: { next_cursor: string | null; has_more: boolean };
        };
      };
      for (const item of body.data.items) {
        seen.push(item.offering_ref as string);
        expect(Object.keys(item).sort()).toEqual([
          "committed_quantity",
          "held_quantity",
          "name",
          "offering_ref",
          "purchase_limit",
          "sale_control_state",
          "sales_capacity",
          "sales_ends_at",
          "sales_starts_at",
          "unit_price",
        ]);
      }
      if (!body.data.page.has_more) {
        expect(body.data.page.next_cursor).toBeNull();
        break;
      }
      cursor = body.data.page.next_cursor as string;
    }
    expect(seen).toEqual(expected);
    expect(new Set(seen).size).toBe(seen.length);
  });

  it("TC-API-ADM-ENT-SALES-001-002 (b) sale_control_state filters the list; a cursor of the filtered list is not good for the other filter; an item carries the counters of its row", async () => {
    const { actor, offering } = await scene({
      state: "SUSPENDED",
      held: 4,
      committed: 1,
      capacity: 9,
    });
    const res = await appFor(actor).list("?sale_control_state=SUSPENDED&limit=100");
    expect(res.status).toBe(200);
    const items = ((await bodyOf(res)) as unknown as { data: { items: Record<string, unknown>[] } })
      .data.items;
    expect(items.every((item) => item.sale_control_state === "SUSPENDED")).toBe(true);
    const mine = items.find((item) => item.offering_ref === offering.ref);
    expect(mine).toMatchObject({
      held_quantity: 4,
      committed_quantity: 1,
      sales_capacity: 9,
      purchase_limit: 4,
    });
    const suspended = Number(
      (
        await admin.query(
          "SELECT count(*) AS n FROM app.entry_ticket_offerings WHERE sale_control_state = 'SUSPENDED'",
        )
      ).rows[0].n,
    );
    expect(items).toHaveLength(Math.min(suspended, 100));
    const first = await appFor(actor).list("?sale_control_state=SUSPENDED&limit=1");
    const next = (
      (await bodyOf(first)) as unknown as { data: { page: { next_cursor: string | null } } }
    ).data.page.next_cursor;
    if (next !== null)
      expect(
        (await appFor(actor).list(`?sale_control_state=ENABLED&limit=1&cursor=${next}`)).status,
      ).toBe(400);
  });
});

describe("TC-API-ADM-ENT-SALES-002-002 the detail is the row, in the wire formats (SPEC-110 §48.1, §10, §11)", () => {
  it("TC-API-ADM-ENT-SALES-002-002 the detail equals what the database holds: unit_price.amount is a decimal text, the instants are milliseconds (updated_at truncated, not rounded), description and check-in are nullable, and the counters are the row's; an unknown reference is 404 RESOURCE_NOT_FOUND", async () => {
    const { actor, offering } = await scene({ updatedAt: "2026-12-05T01:02:03.999999Z" });
    const res = await appFor(actor).read(offering.ref.toUpperCase());
    expect(res.status).toBe(200);
    const stored = await storedOffering(admin, offering.id);
    expect(stored.updatedAt).toBe("2026-12-05T01:02:03.999Z");
    expect((await bodyOf(res)).data).toEqual(wireDetail(stored));
    expect(stored.unitAmount).toBe("3000");
    const bare = await seedSalesOffering(admin, await seedEvent(admin), {
      description: null,
      checkinOpensAt: null,
      checkinClosesAt: null,
    });
    expect((await bodyOf(await appFor(actor).read(bare.ref))).data).toMatchObject({
      description: null,
      checkin_opens_at: null,
      checkin_closes_at: null,
    });
    const missing = await appFor(actor).read(MISSING);
    expect(missing.status).toBe(404);
    expect((await bodyOf(missing)).error).toMatchObject({
      code: "RESOURCE_NOT_FOUND",
      details: null,
    });
  });
});

describe("TC-API-ADM-ENT-SALES-003-009 a change updates the row, writes one COMMITTED Audit Event and one replay record in one transaction (SPEC-110 §48.1, SPEC-160 §35 / §37 UCR-160-008, OBS-AUD-005 / 006 / 007, TST-DB-007)", () => {
  it("TC-API-ADM-ENT-SALES-003-009 (a) a change of the name and the capacity is 200 with the detail of the new row; the row, the Audit Event and the record agree: changed field names without values, sale_control_state before and after, the four counters, the Offering as target, the record naming it", async () => {
    const { actor, offering } = await scene();
    const res = await appFor(actor).update(offering.ref, {
      name: "  新しい名称  ",
      sales_capacity: 5,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = await bodyOf(res);
    const after = await storedOffering(admin, offering.id);
    expect(after).toMatchObject({
      name: "新しい名称",
      salesCapacity: 5,
      heldQuantity: 3,
      committedQuantity: 2,
    });
    expect(body.data).toEqual(wireDetail(after));
    expect(body.meta?.request_id).toMatch(UUID);
    expect(after.updatedAt > "2026-12-05T01:02:03.456Z").toBe(true);
    const rows = await audits();
    expect(rows).toHaveLength(1);
    const audit = rows[0];
    expect(audit).toMatchObject({
      audit_event_type: "PRIVILEGED_OPERATION",
      audit_result: "COMMITTED",
      precondition_result: "PASSED",
      actor_type: "ADMINISTRATOR",
      actor_ref: actor.ref,
      effective_role: "ADMINISTRATOR",
      capability: "entry_sales.manage",
      operation_id: OPERATION_ID,
      request_id: body.meta?.request_id,
      target_type: "ENTRY_TICKET_OFFERING",
      target_ref: offering.ref,
      before_state: "ENABLED",
      after_state: "ENABLED",
      transport_idempotency_fp: null,
      times_equal: true,
    });
    expect([...(audit?.changed_fields ?? [])].sort()).toEqual(["name", "sales_capacity"]);
    expect(audit?.safe_change_summary).toEqual({
      sales_capacity_before: 10,
      sales_capacity_after: 5,
      held_quantity: 3,
      committed_quantity: 2,
    });
    expect(audit?.operation_execution_id).toMatch(UUID);
    const text = JSON.stringify(rows);
    for (const value of [
      "新しい名称",
      "合成 入場券 元",
      "元の説明",
      "example.",
      actor.authSubject,
      KEY,
    ])
      expect(text).not.toContain(value);
    expect(await salesRecords(admin, OPERATION_ID)).toEqual([
      expect.objectContaining({
        principal_profile_ref: actor.ref,
        result_ref_type: "ENTRY_TICKET_OFFERING",
        result_refs: [offering.ref],
      }),
    ]);
  });

  it("TC-API-ADM-ENT-SALES-003-009 (b) every editable field can be changed at once, including a state change (before ENABLED, after SUSPENDED in the Audit Event) and the clearing of description and the check-in window with null; the changed field names are exactly the fields that changed (a currency sent with its current value is not one)", async () => {
    const { actor, offering } = await scene();
    const res = await appFor(actor).update(offering.ref, {
      name: "全部 変更",
      description: null,
      unit_amount: 3500,
      currency: "JPY",
      sales_starts_at: "2026-12-11T00:00:00.000Z",
      sales_ends_at: "2026-12-21T00:00:00.000Z",
      sale_control_state: "SUSPENDED",
      sales_capacity: 20,
      purchase_limit: 6,
      checkin_opens_at: null,
      checkin_closes_at: null,
    });
    expect(res.status).toBe(200);
    const after = await storedOffering(admin, offering.id);
    expect(after).toMatchObject({
      name: "全部 変更",
      description: null,
      unitAmount: "3500",
      currency: "JPY",
      salesStartsAt: "2026-12-11T00:00:00.000Z",
      salesEndsAt: "2026-12-21T00:00:00.000Z",
      saleControlState: "SUSPENDED",
      salesCapacity: 20,
      purchaseLimit: 6,
      checkinOpensAt: null,
      checkinClosesAt: null,
    });
    const audit = (await audits())[0];
    expect([...(audit?.changed_fields ?? [])].sort()).toEqual([
      "checkin_closes_at",
      "checkin_opens_at",
      "description",
      "name",
      "purchase_limit",
      "sale_control_state",
      "sales_capacity",
      "sales_ends_at",
      "sales_starts_at",
      "unit_amount",
    ]);
    expect(audit).toMatchObject({ before_state: "ENABLED", after_state: "SUSPENDED" });
    expect(audit?.safe_change_summary).toEqual({
      sales_capacity_before: 10,
      sales_capacity_after: 20,
      held_quantity: 3,
      committed_quantity: 2,
    });
  });

  it("TC-API-ADM-ENT-SALES-003-009 (c) the counters are never changed by an update, whatever else changes", async () => {
    const { actor, offering } = await scene();
    expect(
      (await appFor(actor).update(offering.ref, { sales_capacity: 5, purchase_limit: 1 })).status,
    ).toBe(200);
    const after = await storedOffering(admin, offering.id);
    expect([after.heldQuantity, after.committedQuantity]).toEqual([3, 2]);
  });
});

describe("TC-BR-SAL-008-003 the capacity is never set below held + committed, judged on the counters read after the lock (SPEC-030 BR-SAL-008, SPEC-110 §48.1, OBS-AUD-012)", () => {
  it("TC-BR-SAL-008-003 (a) with held 3 and committed 2 a capacity of 5 is 200 and a capacity of 4 is 422 DOMAIN_RULE_VIOLATION (details null, no data)", async () => {
    const ok = await scene();
    expect((await appFor(ok.actor).update(ok.offering.ref, { sales_capacity: 5 })).status).toBe(
      200,
    );
    expect((await storedOffering(admin, ok.offering.id)).salesCapacity).toBe(5);
    const bad = await scene();
    const res = await appFor(bad.actor).update(bad.offering.ref, { sales_capacity: 4 });
    expect(res.status).toBe(422);
    const body = await bodyOf(res);
    expect(body.error).toMatchObject({ code: "DOMAIN_RULE_VIOLATION", details: null });
    expect(body).not.toHaveProperty("data");
  });

  it("TC-BR-SAL-008-003 (b) the 422 changes nothing, not even another field of the same request or updated_at; it leaves no replay record and no COMMITTED Audit Event, and writes one REJECTED Audit Event with the four counters (the capacity after is the one asked for) and no value", async () => {
    const { actor, offering } = await scene();
    const before = await storedOffering(admin, offering.id);
    const res = await appFor(actor).update(offering.ref, {
      sales_capacity: 4,
      name: "拒否される名称",
      sale_control_state: "SUSPENDED",
    });
    expect(res.status).toBe(422);
    expect(await storedOffering(admin, offering.id)).toEqual(before);
    expect(await salesRecords(admin, OPERATION_ID)).toEqual([]);
    const rows = await audits();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      audit_event_type: "PRIVILEGED_OPERATION_DENIED",
      audit_result: "REJECTED",
      precondition_result: "FAILED",
      reason_code: "DOMAIN_RULE_VIOLATION",
      target_ref: offering.ref,
      target_type: "ENTRY_TICKET_OFFERING",
      actor_ref: actor.ref,
      actor_type: "ADMINISTRATOR",
      effective_role: "ADMINISTRATOR",
      capability: "entry_sales.manage",
      operation_id: OPERATION_ID,
      request_id: (await bodyOf(res)).error?.request_id,
    });
    expect(rows[0]?.safe_change_summary).toEqual({
      sales_capacity_before: 10,
      sales_capacity_after: 4,
      held_quantity: 3,
      committed_quantity: 2,
    });
    expect(JSON.stringify(rows)).not.toContain("拒否される名称");
  });

  it("TC-BR-SAL-008-003 (c) the check is on the counters of the moment: held 5 + committed 2 = 7 refuses a capacity of 6 and accepts 7, and a request without a capacity is not judged by the capacity rule", async () => {
    const { actor, offering } = await scene({ held: 5, committed: 2, capacity: 10 });
    expect((await appFor(actor).update(offering.ref, { sales_capacity: 6 })).status).toBe(422);
    expect(
      (await appFor(actor).update(offering.ref, { sales_capacity: 7 }, OTHER_KEY)).status,
    ).toBe(200);
    expect(
      (await appFor(actor).update(offering.ref, { name: "容量なし" }, "synthetic-key-0000000003"))
        .status,
    ).toBe(200);
  });
});

describe("TC-API-ADM-ENT-SALES-003-010 the period is judged on the locked row merged with the body (SPEC-110 §48.1, UCR-110-028, SPEC-030 BR-SAL-003, SPEC-100 §15.1 CHECK)", () => {
  async function refused(body: Record<string, unknown>) {
    const { actor, offering } = await scene();
    const before = await storedOffering(admin, offering.id);
    const res = await appFor(actor).update(offering.ref, body);
    expect(res.status, JSON.stringify(body)).toBe(422);
    expect((await bodyOf(res)).error).toMatchObject({
      code: "DOMAIN_RULE_VIOLATION",
      details: null,
    });
    expect(await storedOffering(admin, offering.id)).toEqual(before);
    expect(await salesRecords(admin, OPERATION_ID)).toEqual([]);
    // Each call of refused() builds its own scene in the same database: judge only the Audit Events of this Offering.
    const rows = (await audits()).filter((row) => row.target_ref === offering.ref);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      audit_result: "REJECTED",
      reason_code: "DOMAIN_RULE_VIOLATION",
    });
  }

  it("TC-API-ADM-ENT-SALES-003-010 (a) sales_starts_at alone at or after the current end, and sales_ends_at alone at or before the current start, are 422 and change nothing", async () => {
    await refused({ sales_starts_at: T_END });
    await refused({ sales_starts_at: "2026-12-25T00:00:00.000Z" });
    await refused({ sales_ends_at: T_START });
    await refused({ sales_ends_at: "2026-12-01T00:00:00.000Z" });
  });

  it("TC-API-ADM-ENT-SALES-003-010 (b) checkin_opens_at alone at or after the current closing, and checkin_closes_at alone at or before the current opening, are 422 and change nothing", async () => {
    await refused({ checkin_opens_at: C_CLOSE });
    await refused({ checkin_opens_at: "2026-12-25T00:00:00.000Z" });
    await refused({ checkin_closes_at: C_OPEN });
    await refused({ checkin_closes_at: "2026-12-01T00:00:00.000Z" });
  });

  it("TC-API-ADM-ENT-SALES-003-010 (c) a value that fits the other end is 200: one millisecond inside the period; the check-in window may have one end null (the CHECK compares only when both are set), so a null on either side and a value on the other is 200", async () => {
    const edge = await scene();
    expect(
      (
        await appFor(edge.actor).update(edge.offering.ref, {
          sales_starts_at: "2026-12-19T23:59:59.999Z",
        })
      ).status,
    ).toBe(200);
    const closes = await scene();
    expect(
      (await appFor(closes.actor).update(closes.offering.ref, { checkin_closes_at: null })).status,
    ).toBe(200);
    const after = await storedOffering(admin, closes.offering.id);
    expect([after.checkinOpensAt, after.checkinClosesAt]).toEqual([C_OPEN, null]);
    // The CHECK compares only when both ends are set: an opening far after the closing of a window whose closing is null is 200,
    // and an opening one millisecond before the closing of a window whose opening is null is 200.
    const opens = await scene({ checkinOpensAt: null, checkinClosesAt: null });
    expect(
      (
        await appFor(opens.actor).update(opens.offering.ref, {
          checkin_opens_at: "2026-12-25T00:00:00.000Z",
        })
      ).status,
    ).toBe(200);
    const inside = await scene({ checkinOpensAt: null, checkinClosesAt: C_CLOSE });
    expect(
      (
        await appFor(inside.actor).update(inside.offering.ref, {
          checkin_opens_at: "2026-12-20T08:59:59.999Z",
        })
      ).status,
    ).toBe(200);
    const both = await scene();
    expect(
      (
        await appFor(both.actor).update(both.offering.ref, {
          checkin_opens_at: null,
          checkin_closes_at: null,
        })
      ).status,
    ).toBe(200);
  });

  it("TC-API-ADM-ENT-SALES-003-010 (d) the order inside the transaction is period, then capacity, then currency: a request that breaks the period and the capacity is refused for the period (its Audit Event has no capacity counters), and a request that breaks the capacity and the currency is refused for the capacity (it has them)", async () => {
    const { actor, offering, eventId } = await scene();
    await seedKaraokeSales(admin, eventId, "JPY");
    const period = await appFor(actor).update(offering.ref, {
      sales_starts_at: T_END,
      sales_capacity: 1,
      currency: "USD",
    });
    expect(period.status).toBe(422);
    const capacity = await appFor(actor).update(
      offering.ref,
      { sales_capacity: 1, currency: "USD" },
      OTHER_KEY,
    );
    expect(capacity.status).toBe(422);
    const rows = await audits();
    expect(rows).toHaveLength(2);
    expect(rows[0]?.safe_change_summary).not.toHaveProperty("sales_capacity_after", 1);
    expect(rows[1]?.safe_change_summary).toMatchObject({
      sales_capacity_after: 1,
      held_quantity: 3,
      committed_quantity: 2,
    });
  });
});

describe("TC-BR-SAL-009-002 the currency of a change is compared with the other sales settings of the Event (SPEC-030 BR-SAL-009, UCR-030-002, SPEC-110 §48.1 Currency, Acceptance 55)", () => {
  async function currency(others: string[], body: Record<string, unknown>, own = "JPY") {
    const { actor, offering, eventId } = await scene({ currency: own });
    for (const [index, value] of others.entries()) {
      if (index % 3 === 0) await seedSalesOffering(admin, eventId, { currency: value });
      else if (index % 3 === 1) await seedKaraokeSales(admin, eventId, value);
      else await seedGoodsWithCurrency(admin, eventId, value);
    }
    const res = await appFor(actor).update(offering.ref, body);
    return { res, offering, actor };
  }

  it("TC-BR-SAL-009-002 (a) the others are all JPY (an Offering, a Karaoke Sales Configuration and a Goods): USD is 422 and the row is unchanged with one REJECTED Audit Event, JPY (the same value) is 200", async () => {
    const usd = await currency(["JPY", "JPY", "JPY"], { currency: "USD" });
    expect(usd.res.status).toBe(422);
    expect((await storedOffering(admin, usd.offering.id)).currency).toBe("JPY");
    expect((await audits()).filter((row) => row.target_ref === usd.offering.ref)).toHaveLength(1);
    const same = await currency(["JPY", "JPY", "JPY"], { currency: "JPY" });
    expect(same.res.status).toBe(200);
  });

  it("TC-BR-SAL-009-002 (b) a mixed state (JPY and USD among the others): either present currency is accepted, a third is 422", async () => {
    for (const [value, status] of [
      ["USD", 200],
      ["JPY", 200],
      ["EUR", 422],
    ] as const) {
      const out = await currency(["JPY", "USD"], { currency: value }, "JPY");
      expect(out.res.status, value).toBe(status);
    }
  });

  it("TC-BR-SAL-009-002 (c) the currency is compared whenever the body has one, also when it equals the row's current value (G-6): an Offering that is USD among JPY settings cannot be saved with currency USD, and the same request without currency is 200", async () => {
    const withCurrency = await currency(["JPY"], { currency: "USD", name: "通貨つき" }, "USD");
    expect(withCurrency.res.status).toBe(422);
    expect((await storedOffering(admin, withCurrency.offering.id)).name).toBe("合成 入場券 元");
    const without = await currency(["JPY"], { name: "通貨なし" }, "USD");
    expect(without.res.status).toBe(200);
  });

  it("TC-BR-SAL-009-002 (d) with no other sales setting any currency is accepted; the sales settings of another Event are not compared", async () => {
    const alone = await currency([], { currency: "USD" });
    expect(alone.res.status).toBe(200);
    const { actor, offering } = await scene({ currency: "JPY" });
    const otherEvent = await seedEvent(admin);
    await seedSalesOffering(admin, otherEvent, { currency: "JPY" });
    await seedKaraokeSales(admin, otherEvent, "JPY");
    await seedGoodsWithCurrency(admin, otherEvent, "JPY");
    expect((await appFor(actor).update(offering.ref, { currency: "USD" })).status).toBe(200);
    expect((await storedOffering(admin, offering.id)).currency).toBe("USD");
  });
});

describe("TC-API-ADM-ENT-SALES-003-011 expected_updated_at is compared with updated_at truncated to milliseconds, and an update always moves updated_at forward by at least a millisecond (SPEC-110 §48.1, UCR-110-028, DB-TIM-004)", () => {
  it("TC-API-ADM-ENT-SALES-003-011 (a) the value of the detail is accepted (200) and the old value is then 409 STATE_CONFLICT: the row is unchanged by the 409, only the first record is left and a REJECTED Audit Event with reason STATE_CONFLICT is written", async () => {
    const { actor, offering } = await scene();
    const detail = (await bodyOf(await appFor(actor).read(offering.ref))).data;
    const stamp = detail?.updated_at as string;
    expect(
      (await appFor(actor).update(offering.ref, { name: "一回目", expected_updated_at: stamp }))
        .status,
    ).toBe(200);
    const mid = await storedOffering(admin, offering.id);
    expect(mid.updatedAt > stamp).toBe(true);
    const res = await appFor(actor).update(
      offering.ref,
      { name: "二回目", expected_updated_at: stamp },
      OTHER_KEY,
    );
    expect(res.status).toBe(409);
    expect((await bodyOf(res)).error).toMatchObject({ code: "STATE_CONFLICT", details: null });
    expect(await storedOffering(admin, offering.id)).toEqual(mid);
    expect(await salesRecords(admin, OPERATION_ID)).toHaveLength(1);
    const rows = await audits();
    expect(rows.map((row) => row.audit_result)).toEqual(["COMMITTED", "REJECTED"]);
    expect(rows[1]).toMatchObject({
      reason_code: "STATE_CONFLICT",
      target_ref: offering.ref,
      precondition_result: "FAILED",
    });
  });

  it("TC-API-ADM-ENT-SALES-003-011 (b) the comparison is an equality on the millisecond: a stored 03.456789 is matched by 03.456 and by nothing else (03.455, 03.457 and 04.456 are 409)", async () => {
    for (const [expected, status] of [
      ["2026-12-05T01:02:03.456Z", 200],
      ["2026-12-05T01:02:03.455Z", 409],
      ["2026-12-05T01:02:03.457Z", 409],
      ["2026-12-05T01:02:04.456Z", 409],
    ] as const) {
      const { actor, offering } = await scene({ updatedAt: OLD_UPDATED });
      const res = await appFor(actor).update(offering.ref, {
        name: "境界",
        expected_updated_at: expected,
      });
      expect(res.status, expected).toBe(status);
    }
  });

  it("TC-API-ADM-ENT-SALES-003-011 (c) an update inside the same millisecond as the old updated_at still moves it forward: with updated_at in the future (2099-01-01T00:00:00.123456Z) the new value is exactly the old one truncated to the millisecond plus one millisecond (.124000), and the response shows .124", async () => {
    const { actor, offering } = await scene({ updatedAt: "2099-01-01T00:00:00.123456Z" });
    const res = await appFor(actor).update(offering.ref, { name: "同じミリ秒" });
    expect(res.status).toBe(200);
    expect((await storedOffering(admin, offering.id)).updatedAtMicro).toBe(
      "2099-01-01T00:00:00.124000Z",
    );
    expect((await bodyOf(res)).data?.updated_at).toBe("2099-01-01T00:00:00.124Z");
    const again = await appFor(actor).update(offering.ref, { name: "もう一度" }, OTHER_KEY);
    expect(again.status).toBe(200);
    expect((await storedOffering(admin, offering.id)).updatedAtMicro).toBe(
      "2099-01-01T00:00:00.125000Z",
    );
  });

  it("TC-API-ADM-ENT-SALES-003-011 (d) an update whose old updated_at is in the past takes the transaction time (never a value before the old one): the new updated_at is later than the old one and within a minute of the database clock", async () => {
    const { actor, offering } = await scene({ updatedAt: OLD_UPDATED });
    await appFor(actor).update(offering.ref, { name: "過去" });
    const after = await storedOffering(admin, offering.id);
    expect(after.updatedAtMicro > OLD_UPDATED).toBe(true);
    const skew = Number(
      (
        await admin.query(
          "SELECT extract(epoch from (now() - updated_at)) AS s FROM app.entry_ticket_offerings WHERE id = $1::bigint",
          [offering.id],
        )
      ).rows[0].s,
    );
    expect(Math.abs(skew)).toBeLessThan(60);
  });

  it("TC-API-ADM-ENT-SALES-003-011 (e) the order of the judgement: the record, then 404, then 409, then 422: a stale expected_updated_at with a capacity below the counters is 409 (not 422); an unknown Offering with a stale value is 404 and writes no Audit Event", async () => {
    const { actor, offering } = await scene();
    const stale = await appFor(actor).update(offering.ref, {
      sales_capacity: 1,
      expected_updated_at: "2000-01-01T00:00:00.000Z",
    });
    expect(stale.status).toBe(409);
    expect((await audits()).map((row) => row.reason_code)).toEqual(["STATE_CONFLICT"]);
    const missing = await appFor(actor).update(
      MISSING,
      { sales_capacity: 1, expected_updated_at: "2000-01-01T00:00:00.000Z" },
      OTHER_KEY,
    );
    expect(missing.status).toBe(404);
    expect((await bodyOf(missing)).error?.code).toBe("RESOURCE_NOT_FOUND");
    expect(await audits()).toHaveLength(1);
    expect(await salesRecords(admin, OPERATION_ID)).toEqual([]);
  });
});

describe("TC-API-ADM-ENT-SALES-003-021 a purchase and a release also move updated_at forward by at least a millisecond (SPEC-100 DB-TIM-004 / UCR-100-007, plan v1.3 (a))", () => {
  it("TC-API-ADM-ENT-SALES-003-021 with updated_at in the future, the purchase's UPDATE of held_quantity writes exactly the old value truncated to the millisecond plus one millisecond, and the release of the Order does the same again; the millisecond notation of updated_at is larger after each", async () => {
    const { offering } = await scene({
      updatedAt: "2099-01-01T00:00:00.123456Z",
      ...ON_SALE,
      held: 0,
      committed: 0,
      capacity: 10,
      purchaseLimit: 5,
    });
    const [buyer] = (await seedProfiles(admin, 1)) as [Seeded];
    const purchases = dbPackage.createEntryPurchaseRepository(runtime.pool);
    const made = await purchases.acquireEntryAllocationAndCreateOrder(
      purchaseInput(buyer.ref, [entryItem(offering.ref, 2)]),
    );
    if (made.status !== "created") throw new Error(`purchase was ${made.status}`);
    const afterPurchase = await storedOffering(admin, offering.id);
    expect(afterPurchase.heldQuantity).toBe(2);
    expect(afterPurchase.updatedAtMicro).toBe("2099-01-01T00:00:00.124000Z");
    expect(afterPurchase.updatedAt).toBe("2099-01-01T00:00:00.124Z");
    const released = await dbPackage
      .createOrderReleaseRepository(runtime.pool)
      .releaseOrderResources(customerCancel({ ref: made.order.orderRef, profile: buyer }) as never);
    expect(JSON.stringify(released)).not.toContain("unavailable");
    const afterRelease = await storedOffering(admin, offering.id);
    expect(afterRelease.heldQuantity).toBe(0);
    expect(afterRelease.updatedAtMicro).toBe("2099-01-01T00:00:00.125000Z");
    expect(afterRelease.updatedAt > afterPurchase.updatedAt).toBe(true);
  });
});

describe("TC-API-ADM-ENT-SALES-003-022 a purchase that waited for the lock cannot take updated_at back to the value an administrator read, so that a stale expected_updated_at is 409 (the lost update, plan v1.3 (b), DB-TIM-004, SPEC-110 §47.1)", () => {
  it("TC-API-ADM-ENT-SALES-003-022 the purchase starts and waits for the Offering lock; the holder sets updated_at to the purchase transaction's own millisecond (what the administrator A read) and commits; the purchase then writes: the millisecond notation moves forward, A's PATCH with the value A read is 409 STATE_CONFLICT, and the purchase's counter change is not overwritten by a PATCH that thinks nothing changed", async () => {
    const { actor, offering } = await scene({
      ...ON_SALE,
      held: 0,
      committed: 0,
      capacity: 10,
      purchaseLimit: 5,
    });
    const [buyer] = (await seedProfiles(admin, 1)) as [Seeded];
    const purchases = dbPackage.createEntryPurchaseRepository(runtime.pool);
    const holder = new Client({ connectionString: url });
    await holder.connect();
    let call: ReturnType<typeof settle> | undefined;
    try {
      await holder.query("BEGIN");
      await holder.query(
        "SELECT id FROM app.entry_ticket_offerings WHERE id = $1::bigint FOR UPDATE",
        [offering.id],
      );
      call = settle(
        purchases.acquireEntryAllocationAndCreateOrder(
          purchaseInput(buyer.ref, [entryItem(offering.ref, 2)]),
        ),
      );
      const [waiting] = await untilBlocked(admin, 1);
      // A read this updated_at: the millisecond of the purchase's own transaction timestamp (pg_stat_activity.xact_start).
      const read = (
        await admin.query(
          `SELECT to_char(date_trunc('milliseconds', xact_start) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ms
             FROM pg_stat_activity WHERE pid = $1`,
          [waiting],
        )
      ).rows[0].ms as string;
      await holder.query(
        `UPDATE app.entry_ticket_offerings
            SET updated_at = (SELECT date_trunc('milliseconds', xact_start) + interval '200 microseconds'
                                FROM pg_stat_activity WHERE pid = $2)
          WHERE id = $1::bigint`,
        [offering.id, waiting],
      );
      await holder.query("COMMIT");
      const outcome = await call;
      expect(outcome.settled).toBe("value");
      const afterPurchase = await storedOffering(admin, offering.id);
      expect(afterPurchase.heldQuantity).toBe(2);
      expect(afterPurchase.updatedAt > read).toBe(true);
      const res = await appFor(actor).update(offering.ref, {
        name: "古い画面から",
        expected_updated_at: read,
      });
      expect(res.status).toBe(409);
      expect((await bodyOf(res)).error?.code).toBe("STATE_CONFLICT");
      expect(await storedOffering(admin, offering.id)).toEqual(afterPurchase);
      const fresh = await appFor(actor).update(
        offering.ref,
        { name: "新しい画面から", expected_updated_at: afterPurchase.updatedAt },
        OTHER_KEY,
      );
      expect(fresh.status).toBe(200);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      if (call !== undefined) await call;
      await holder.end().catch(() => undefined);
    }
  });
});

describe("TC-API-ADM-ENT-SALES-003-013 a request that changes nothing is 200, updates nothing and is recorded as NOOP (SPEC-110 §48.1, UCR-110-028, SPEC-160 UCR-160-008 (2))", () => {
  it("TC-API-ADM-ENT-SALES-003-013 sending the current values (also a name with spaces around the current name, and the current currency) is 200 with the unchanged detail; updated_at and the row do not change; one NOOP Audit Event with no changed field and the unchanged capacity as before and after is written, and the key is recorded", async () => {
    const { actor, offering } = await scene();
    const before = await storedOffering(admin, offering.id);
    const res = await appFor(actor).update(offering.ref, {
      name: "  合成 入場券 元 ",
      sales_capacity: 10,
      currency: "JPY",
      description: "元の説明",
      checkin_closes_at: C_CLOSE,
    });
    expect(res.status).toBe(200);
    expect((await bodyOf(res)).data).toEqual(wireDetail(before));
    expect(await storedOffering(admin, offering.id)).toEqual(before);
    const rows = await audits();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      audit_event_type: "PRIVILEGED_OPERATION",
      audit_result: "NOOP",
      precondition_result: "PASSED",
      changed_fields: [],
      target_ref: offering.ref,
      before_state: "ENABLED",
      after_state: "ENABLED",
    });
    expect(rows[0]?.safe_change_summary).toEqual({
      sales_capacity_before: 10,
      sales_capacity_after: 10,
      held_quantity: 3,
      committed_quantity: 2,
    });
    expect(await salesRecords(admin, OPERATION_ID)).toHaveLength(1);
  });
});

describe("TC-API-ADM-ENT-SALES-003-014 the same key replays the recorded outcome and shows the current Offering; another body under the same key is 409 (API-IDM-004 .. 007, SPEC-110 §18.1, §52, plan D-9)", () => {
  it("TC-API-ADM-ENT-SALES-003-014 (a) the same key and body again is 200 with the CURRENT Offering (a name changed meanwhile by another request is shown); no row, no Audit Event and no record is added, and the decision is not made again", async () => {
    const { actor, offering } = await scene();
    expect((await appFor(actor).update(offering.ref, { sales_capacity: 8 })).status).toBe(200);
    expect(
      (await appFor(actor).update(offering.ref, { name: "その間の変更" }, OTHER_KEY)).status,
    ).toBe(200);
    const before = await storedOffering(admin, offering.id);
    const counts = await salesWorldCounts(admin);
    const replay = await appFor(actor).update(offering.ref, { sales_capacity: 8 });
    expect(replay.status).toBe(200);
    expect((await bodyOf(replay)).data).toEqual(wireDetail(before));
    expect(await storedOffering(admin, offering.id)).toEqual(before);
    expect(await salesWorldCounts(admin)).toEqual(counts);
  });

  it("TC-API-ADM-ENT-SALES-003-014 (b) a replay is not judged again: a request that was a success and would now be 422 (the counters grew) is still the 200 of the record and writes no Audit Event", async () => {
    const { actor, offering } = await scene();
    expect((await appFor(actor).update(offering.ref, { sales_capacity: 5 })).status).toBe(200);
    await admin.query(
      "UPDATE app.entry_ticket_offerings SET sales_capacity = 20, held_quantity = 12 WHERE id = $1::bigint",
      [offering.id],
    );
    const counts = await salesWorldCounts(admin);
    const replay = await appFor(actor).update(offering.ref, { sales_capacity: 5 });
    expect(replay.status).toBe(200);
    expect((await bodyOf(replay)).data?.sales_capacity).toBe(20);
    expect(await salesWorldCounts(admin)).toEqual(counts);
  });

  it("TC-API-ADM-ENT-SALES-003-014 (c) the same key with another body, another Offering or another field set is 409 IDEMPOTENCY_KEY_REUSED (details null) and changes nothing; the other Offering is untouched", async () => {
    const { actor, offering, eventId } = await scene();
    const other = await seedSalesOffering(admin, eventId, { capacity: 10, name: "合成 別" });
    expect((await appFor(actor).update(offering.ref, { sales_capacity: 8 })).status).toBe(200);
    const before = await storedOffering(admin, offering.id);
    const otherBefore = await storedOffering(admin, other.id);
    const counts = await salesWorldCounts(admin);
    for (const [target, body] of [
      [offering.ref, { sales_capacity: 9 }],
      [offering.ref, { sales_capacity: 8, name: "別の名称" }],
      [other.ref, { sales_capacity: 8 }],
    ] as const) {
      const res = await appFor(actor).update(target, body);
      expect(res.status, JSON.stringify(body)).toBe(409);
      expect((await bodyOf(res)).error).toMatchObject({
        code: "IDEMPOTENCY_KEY_REUSED",
        details: null,
      });
    }
    expect(await storedOffering(admin, offering.id)).toEqual(before);
    expect(await storedOffering(admin, other.id)).toEqual(otherBefore);
    expect(await salesWorldCounts(admin)).toEqual(counts);
  });
});

describe("TC-IDM-008-001 a request repeated after its record is gone is not a second business effect (SPEC-170 TST-IDM-008, API-IDM-010)", () => {
  it("TC-IDM-008-001 with the record deleted by the setup identity (as expiry would), the same request under another key finds the values already in place: 200, NOOP, updated_at unchanged, the capacity as it was; it is never 409 IDEMPOTENCY_KEY_REUSED", async () => {
    const { actor, offering } = await scene();
    expect(
      (await appFor(actor).update(offering.ref, { sales_capacity: 8, name: "一度だけ" })).status,
    ).toBe(200);
    const after = await storedOffering(admin, offering.id);
    await admin.query("DELETE FROM app.idempotency_records WHERE operation_id = $1", [
      OPERATION_ID,
    ]);
    const again = await appFor(actor).update(
      offering.ref,
      { sales_capacity: 8, name: "一度だけ" },
      OTHER_KEY,
    );
    expect(again.status).toBe(200);
    expect(await storedOffering(admin, offering.id)).toEqual(after);
    expect((await audits()).map((row) => row.audit_result)).toEqual(["COMMITTED", "NOOP"]);
  });
});

describe("TC-BR-SAL-002-001 an Order Item keeps the name and the price it was made with, whatever the Offering becomes (SPEC-030 BR-SAL-001 / 002, INV-010-09, SPEC-110 §48.1 Effect)", () => {
  it("TC-BR-SAL-002-001 after a purchase, changing the name and the unit_amount is 200 and leaves item_name_snapshot, unit_amount, line_total_amount, the Order total and its currency as they were; a purchase after the change uses the new name and price", async () => {
    const { actor, offering } = await scene({
      ...ON_SALE,
      held: 0,
      committed: 0,
      capacity: 10,
      purchaseLimit: 5,
      name: "合成 購入前",
      unitAmount: 3000,
    });
    const [first, second] = (await seedProfiles(admin, 2)) as [Seeded, Seeded];
    const purchases = dbPackage.createEntryPurchaseRepository(runtime.pool);
    const made = await purchases.acquireEntryAllocationAndCreateOrder(
      purchaseInput(first.ref, [entryItem(offering.ref, 2)]),
    );
    expect(made.status).toBe("created");
    const snapshot = await orderSnapshotsOf(admin, offering.id);
    expect(snapshot).toHaveLength(1);
    expect(snapshot[0]).toMatchObject({
      itemName: "合成 購入前",
      unitAmount: "3000",
      lineTotal: "6000",
      orderTotal: "6000",
      orderCurrency: "JPY",
      quantity: 2,
    });
    const res = await appFor(actor).update(offering.ref, {
      name: "合成 購入後",
      unit_amount: 4500,
    });
    expect(res.status).toBe(200);
    expect(await orderSnapshotsOf(admin, offering.id)).toEqual(snapshot);
    const next = await purchases.acquireEntryAllocationAndCreateOrder(
      purchaseInput(second.ref, [entryItem(offering.ref, 1)]),
    );
    expect(next.status).toBe("created");
    const all = await orderSnapshotsOf(admin, offering.id);
    expect(all).toHaveLength(2);
    expect(all[0]).toEqual(snapshot[0]);
    expect(all[1]).toMatchObject({
      itemName: "合成 購入後",
      unitAmount: "4500",
      lineTotal: "4500",
      orderTotal: "4500",
    });
  });
});

describe("TC-BR-SAL-004-001 SUSPENDED stops new purchases only: the Orders, the Allocations and the counters are untouched (SPEC-030 BR-SAL-004, INV-010-01)", () => {
  it("TC-BR-SAL-004-001 after a purchase, SUSPENDED is 200 and the HELD Allocation, the Order and held_quantity are as they were; a new purchase is rejected and creates nothing; ENABLED again lets a purchase through", async () => {
    const { actor, offering } = await scene({
      ...ON_SALE,
      held: 0,
      committed: 0,
      capacity: 10,
      purchaseLimit: 5,
    });
    const [first, second, third] = (await seedProfiles(admin, 3)) as [Seeded, Seeded, Seeded];
    const purchases = dbPackage.createEntryPurchaseRepository(runtime.pool);
    expect(
      (
        await purchases.acquireEntryAllocationAndCreateOrder(
          purchaseInput(first.ref, [entryItem(offering.ref, 2)]),
        )
      ).status,
    ).toBe("created");
    const snapshot = await orderSnapshotsOf(admin, offering.id);
    expect((await storedOffering(admin, offering.id)).heldQuantity).toBe(2);
    expect(
      (await appFor(actor).update(offering.ref, { sale_control_state: "SUSPENDED" })).status,
    ).toBe(200);
    const stopped = await storedOffering(admin, offering.id);
    expect([stopped.saleControlState, stopped.heldQuantity, stopped.committedQuantity]).toEqual([
      "SUSPENDED",
      2,
      0,
    ]);
    expect(await orderSnapshotsOf(admin, offering.id)).toEqual(snapshot);
    expect(await heldAllocationSum(admin, offering.id)).toBe(2);
    const refused = await purchases.acquireEntryAllocationAndCreateOrder(
      purchaseInput(second.ref, [entryItem(offering.ref, 1)]),
    );
    expect(refused.status).toBe("rejected");
    expect(await orderCountOf(admin, offering.id)).toBe(1);
    expect((await storedOffering(admin, offering.id)).heldQuantity).toBe(2);
    expect(
      (await appFor(actor).update(offering.ref, { sale_control_state: "ENABLED" }, OTHER_KEY))
        .status,
    ).toBe(200);
    expect(
      (
        await purchases.acquireEntryAllocationAndCreateOrder(
          purchaseInput(third.ref, [entryItem(offering.ref, 1)]),
        )
      ).status,
    ).toBe("created");
    expect(await orderCountOf(admin, offering.id)).toBe(2);
  });
});

describe("TC-API-ADM-ENT-SALES-003-015 a value the API refuses changes nothing, whatever the database would do (SPEC-110 §48.1, BR-SAL-010 / 011, SEC-API-012)", () => {
  it("TC-API-ADM-ENT-SALES-003-015 a name that is empty, 201 code points or has a control character, an amount of 100,000,000, a string amount, held_quantity and an empty body are 400 VALIDATION_FAILED: the row, the records and the Audit Events are as they were", async () => {
    const { actor, offering } = await scene();
    const before = await storedOffering(admin, offering.id);
    for (const body of [
      { name: "   " },
      { name: "a".repeat(201) },
      { name: "a\u0000b" },
      { name: null },
      { unit_amount: 100_000_000 },
      { unit_amount: "100" },
      { held_quantity: 0 },
      { sales_capacity: 5, committed_quantity: 0 },
      {},
    ]) {
      const res = await appFor(actor).update(offering.ref, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect((await bodyOf(res)).error).toMatchObject({ code: "VALIDATION_FAILED", details: null });
    }
    expect(await storedOffering(admin, offering.id)).toEqual(before);
    expect(await salesWorldCounts(admin)).toEqual({ records: 0, audits: 0 });
  });
});

describe("TC-OBS-AUD-012-005 the authenticated refusals are audited and the others are not, end to end (SPEC-160 §34, §37 UCR-160-008, OBS-AUD-012)", () => {
  it("TC-OBS-AUD-012-005 (a) a Staff-only Principal is 403 and one CAPABILITY_DENIED event is written (actor type STAFF, no effective role, no target); the Offering is untouched and no record is left", async () => {
    const { actor, offering } = await scene();
    const before = await storedOffering(admin, offering.id);
    const res = await appFor(actor, () => ["STAFF"]).update(offering.ref, { sales_capacity: 5 });
    expect(res.status).toBe(403);
    expect((await bodyOf(res)).error).toMatchObject({
      code: "AUTHORIZATION_DENIED",
      details: null,
    });
    expect(await storedOffering(admin, offering.id)).toEqual(before);
    const rows = await audits();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      audit_event_type: "PRIVILEGED_OPERATION_DENIED",
      audit_result: "REJECTED",
      reason_code: "CAPABILITY_DENIED",
      actor_type: "STAFF",
      actor_ref: actor.ref,
      effective_role: null,
      target_ref: null,
      capability: "entry_sales.manage",
    });
    expect((await salesWorldCounts(admin)).records).toBe(0);
  });

  it("TC-OBS-AUD-012-005 (b) a 400, a 404, a 409 IDEMPOTENCY_KEY_REUSED and a replay write no Audit Event", async () => {
    const { actor, offering } = await scene();
    expect((await appFor(actor).update(offering.ref, { sales_capacity: 5 })).status).toBe(200);
    const written = (await audits()).length;
    expect((await appFor(actor).update(offering.ref, {})).status).toBe(400);
    expect((await appFor(actor).update(MISSING, { sales_capacity: 5 }, OTHER_KEY)).status).toBe(
      404,
    );
    expect((await appFor(actor).update(offering.ref, { sales_capacity: 6 })).status).toBe(409);
    expect((await appFor(actor).update(offering.ref, { sales_capacity: 5 })).status).toBe(200);
    expect(await audits()).toHaveLength(written);
  });
});

// ---- TC-API-ADM-ENT-SALES-003-026 / 027 ---------------------------------------------------------------------------------
// The period is judged on microseconds, the response carries milliseconds (SPEC-110 §10): a row whose two instants fall in the
// same millisecond is stored and is answered with the same text at both ends. Plan v1.9 expected 500 here; the expectations were
// revised by the user's decision J-10 (plan v1.13), a reading of SPEC-110 §10 (truncation keeps the order), not a match to the
// implementation.

/** Every column of the Offering as the database holds it (microseconds; `storedOffering` truncates to milliseconds). */
const fullRow = async (id: string): Promise<Record<string, unknown>> =>
  (
    await admin.query(
      "SELECT to_jsonb(o) AS row FROM app.entry_ticket_offerings o WHERE o.id = $1::bigint",
      [id],
    )
  ).rows[0].row;
/** Whether the two columns hold exactly the instants of the literals (judged by the database, in microseconds). */
const holdsBoth = async (
  id: string,
  columns:
    | readonly ["sales_starts_at", "sales_ends_at"]
    | readonly ["checkin_opens_at", "checkin_closes_at"],
  instants: readonly [string, string],
): Promise<boolean> =>
  (
    await admin.query(
      `SELECT ${columns[0]} = $2::timestamptz AND ${columns[1]} = $3::timestamptz AS same
         FROM app.entry_ticket_offerings WHERE id = $1::bigint`,
      [id, ...instants],
    )
  ).rows[0].same;
const okData = async (res: Response): Promise<Record<string, unknown>> => {
  expect(res.status).toBe(200);
  return (await bodyOf(res)).data as Record<string, unknown>;
};
const expectKeyReused = async (res: Response): Promise<void> => {
  expect(res.status).toBe(409);
  expect((await bodyOf(res)).error).toMatchObject({
    code: "IDEMPOTENCY_KEY_REUSED",
    details: null,
  });
};
/** The one NOOP Audit Event and then the one COMMITTED change of the capacity (10 to 8, held 3, committed 2). */
const expectNoopThenCapacity = async (offeringRef: string): Promise<void> => {
  const rows = await audits();
  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatchObject({
    audit_event_type: "PRIVILEGED_OPERATION",
    audit_result: "NOOP",
    precondition_result: "PASSED",
    changed_fields: [],
    target_ref: offeringRef,
  });
  expect(rows[1]).toMatchObject({ audit_result: "COMMITTED", target_ref: offeringRef });
  expect(rows[1]?.changed_fields).toEqual(["sales_capacity"]);
};

describe("TC-API-ADM-ENT-SALES-003-026 a change that leaves the start and the end of the sales period in one millisecond is 200, replayed, and keeps the microseconds (SPEC-110 §10, §48.1, §18.1 API-IDM-004, DEV-API-003, J-10)", () => {
  it("TC-API-ADM-ENT-SALES-003-026 sales_ends_at .000500 and sales_starts_at .000 in the same second: (a) 200 with the same text at both ends, one replay record and one Audit Event; (b) the same key and body replays it; (c) the same key with another body is 409 IDEMPOTENCY_KEY_REUSED", async () => {
    const { actor, offering } = await scene({ salesEndsAt: "2026-12-20T00:00:00.000500Z" });
    const body = { sales_starts_at: "2026-12-20T00:00:00.000Z" };
    const shown = "2026-12-20T00:00:00.000Z";

    const data = await okData(await appFor(actor).update(offering.ref, body));
    expect(data).toMatchObject({ sales_starts_at: shown, sales_ends_at: shown });
    expect(
      await holdsBoth(
        offering.id,
        ["sales_starts_at", "sales_ends_at"],
        ["2026-12-20 00:00:00+00", "2026-12-20 00:00:00.0005+00"],
      ),
    ).toBe(true);
    expect(await salesWorldCounts(admin)).toEqual({ records: 1, audits: 1 });
    const rows = await audits();
    expect(rows[0]).toMatchObject({ audit_result: "COMMITTED" });
    expect(rows[0]?.changed_fields).toEqual(["sales_starts_at"]);
    const after = await fullRow(offering.id);

    expect(await okData(await appFor(actor).update(offering.ref, body))).toEqual(data);
    expect(await fullRow(offering.id)).toEqual(after);
    expect(await salesWorldCounts(admin)).toEqual({ records: 1, audits: 1 });

    await expectKeyReused(
      await appFor(actor).update(offering.ref, { sales_starts_at: "2026-12-19T23:59:59.999Z" }),
    );
    expect(await fullRow(offering.id)).toEqual(after);
    expect(await salesWorldCounts(admin)).toEqual({ records: 1, audits: 1 });
  });
});

describe("TC-API-ADM-ENT-SALES-003-027 an Offering whose sales period falls in one millisecond is written to like any other: a NOOP and a change of another field are 200 (SPEC-110 §10, §48.1, §18.1 API-IDM-004, SPEC-160 OBS-AUD-012, J-10)", () => {
  it("TC-API-ADM-ENT-SALES-003-027 with sales_starts_at .000100 and sales_ends_at .000900 in one millisecond: (a) a NOOP (the current name) is 200 and changes no column; (b) a sales_capacity change is 200 and keeps the microseconds of the period", async () => {
    const { actor, offering } = await scene({
      salesStartsAt: "2026-12-20T00:00:00.000100Z",
      salesEndsAt: "2026-12-20T00:00:00.000900Z",
    });
    const before = await fullRow(offering.id);
    const shown = "2026-12-20T00:00:00.000Z";

    const noop = await okData(await appFor(actor).update(offering.ref, { name: "合成 入場券 元" }));
    expect(noop).toMatchObject({ sales_starts_at: shown, sales_ends_at: shown });
    expect(await fullRow(offering.id)).toEqual(before);
    expect(await salesWorldCounts(admin)).toEqual({ records: 1, audits: 1 });

    const changed = await okData(
      await appFor(actor).update(offering.ref, { sales_capacity: 8 }, OTHER_KEY),
    );
    expect(changed).toMatchObject({
      sales_capacity: 8,
      sales_starts_at: shown,
      sales_ends_at: shown,
    });
    const after = await fullRow(offering.id);
    expect(after).toEqual({ ...before, sales_capacity: 8, updated_at: expect.any(String) });
    expect(after.updated_at).not.toBe(before.updated_at);
    expect(await salesWorldCounts(admin)).toEqual({ records: 2, audits: 2 });
    await expectNoopThenCapacity(offering.ref);
  });
});

// ---- TC-API-ADM-ENT-SALES-003-030 / 031 ---------------------------------------------------------------------------------
// The check-in window is the same: the CHECK checkin_opens_at < checkin_closes_at (SPEC-100 §15.1) is judged on microseconds, so
// a window inside one millisecond is stored and is answered with the same text at both ends. Plan v1.10 expected 500 here; the
// expectations were revised by the user's decision J-10 (plan v1.13), a reading of SPEC-110 §10, not a match to the implementation.

describe("TC-API-ADM-ENT-SALES-003-030 a change that leaves the check-in window in one millisecond is 200, replayed, and keeps the microseconds (SPEC-110 §10, §48.1, §18.1 API-IDM-004, DEV-API-003, J-10)", () => {
  it("TC-API-ADM-ENT-SALES-003-030 checkin_closes_at .000500 and checkin_opens_at .000 in the same second: (a) 200 with the same text at both ends, one replay record and one Audit Event; (b) the same key and body replays it; (c) the same key with another body is 409 IDEMPOTENCY_KEY_REUSED", async () => {
    const { actor, offering } = await scene({ checkinClosesAt: "2026-12-20T09:00:00.000500Z" });
    const body = { checkin_opens_at: "2026-12-20T09:00:00.000Z" };
    const shown = "2026-12-20T09:00:00.000Z";

    const data = await okData(await appFor(actor).update(offering.ref, body));
    expect(data).toMatchObject({ checkin_opens_at: shown, checkin_closes_at: shown });
    expect(
      await holdsBoth(
        offering.id,
        ["checkin_opens_at", "checkin_closes_at"],
        ["2026-12-20 09:00:00+00", "2026-12-20 09:00:00.0005+00"],
      ),
    ).toBe(true);
    expect(await salesWorldCounts(admin)).toEqual({ records: 1, audits: 1 });
    const rows = await audits();
    expect(rows[0]).toMatchObject({ audit_result: "COMMITTED" });
    expect(rows[0]?.changed_fields).toEqual(["checkin_opens_at"]);
    const after = await fullRow(offering.id);

    expect(await okData(await appFor(actor).update(offering.ref, body))).toEqual(data);
    expect(await fullRow(offering.id)).toEqual(after);
    expect(await salesWorldCounts(admin)).toEqual({ records: 1, audits: 1 });

    await expectKeyReused(
      await appFor(actor).update(offering.ref, { checkin_opens_at: "2026-12-20T08:59:59.999Z" }),
    );
    expect(await fullRow(offering.id)).toEqual(after);
    expect(await salesWorldCounts(admin)).toEqual({ records: 1, audits: 1 });
  });
});

describe("TC-API-ADM-ENT-SALES-003-031 an Offering whose check-in window falls in one millisecond is written to like any other: a NOOP and a change of another field are 200 (SPEC-110 §10, §48.1, §18.1 API-IDM-004, SPEC-160 OBS-AUD-012, J-10)", () => {
  it("TC-API-ADM-ENT-SALES-003-031 with checkin_opens_at .000100 and checkin_closes_at .000900 in one millisecond: (a) a NOOP (the current name) is 200 and changes no column; (b) a sales_capacity change is 200 and keeps the microseconds of the window", async () => {
    const { actor, offering } = await scene({
      checkinOpensAt: "2026-12-20T09:00:00.000100Z",
      checkinClosesAt: "2026-12-20T09:00:00.000900Z",
    });
    const before = await fullRow(offering.id);
    const shown = "2026-12-20T09:00:00.000Z";

    const noop = await okData(await appFor(actor).update(offering.ref, { name: "合成 入場券 元" }));
    expect(noop).toMatchObject({ checkin_opens_at: shown, checkin_closes_at: shown });
    expect(await fullRow(offering.id)).toEqual(before);
    expect(await salesWorldCounts(admin)).toEqual({ records: 1, audits: 1 });

    const changed = await okData(
      await appFor(actor).update(offering.ref, { sales_capacity: 8 }, OTHER_KEY),
    );
    expect(changed).toMatchObject({
      sales_capacity: 8,
      checkin_opens_at: shown,
      checkin_closes_at: shown,
    });
    const after = await fullRow(offering.id);
    expect(after).toEqual({ ...before, sales_capacity: 8, updated_at: expect.any(String) });
    expect(after.updated_at).not.toBe(before.updated_at);
    expect(await salesWorldCounts(admin)).toEqual({ records: 2, audits: 2 });
    await expectNoopThenCapacity(offering.ref);
  });
});
