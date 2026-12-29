// PR-GK-5 C1 (TC-API-011-004, G3): readKaraokeSales / listKaraokeDaySlots / readKaraokeSlot of
// createPublicContentRepository (@off-r39x/db) on a real PostgreSQL 17 as the runtime role app_api_runtime
// (verified TLS, own database per file). SPEC-110 §26.3 API-PUB-KRK-001..006, §27, SPEC-090 §9.3 / KRK-TIM-004,
// SPEC-100 §15.2 / §27 / §28 / §45.4:
//   * the Event and Karaoke Sales Configuration counts (0 / 1 / 2 or more) come from the same statement as the
//     rows and come before any Slot lookup (F-2);
//   * every Slot of the Event is selected whatever its state, in usage_start ASC, public_ref ASC order, by the
//     Asia/Tokyo business date of usage_start (the JST day boundary to the microsecond);
//   * the sale period and the 30-minute payment window are judged on the database clock in timestamptz, the
//     boundary included / excluded exactly (fixed statement clock, no millisecond rounding);
//   * the sale dates are the distinct JST dates of every Slot (all states), ascending;
//   * no Internal ID, cycle end, Scope, generation key, Hold, Order or Reservation value leaves the repository;
//   * a value the contract cannot carry (a non-finite instant, an unknown state, a Slot without a business date,
//     or a configuration value outside the CHECK lists) is passed on, never thrown and never filtered out, so the
//     service can answer 503 (API-PUB-KRK-006, plan A-1 / A-2).
// Needs TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them. Synthetic data only.
//
// Repository contract fixed by this file (see tests/harness/api/public-read.ts for the types):
//   readKaraokeSales()            -> { status: "ok", configuration, saleDates, hasInvalidSlot }
//   listKaraokeDaySlots(date)     -> { status: "ok", configuration, hasUndatableSlot, items }
//   readKaraokeSlot(slotRef)      -> { status: "found", configuration, slot } | { status: "not_found", configuration }
//   each of the three also -> { status: "no_configuration" } (no Event, or no Sales Configuration of the Event)
//                           | { status: "multiple_events" } | { status: "multiple_configurations" }
//                           | { status: "unavailable" } (the database cannot be reached)
//   configuration: { name, unitAmount, currency, salesStartsAt, salesEndsAt, saleControlState, purchaseLimit,
//                    standardUsageMinutes, standardMaintenanceMinutes, salesNotStarted, salesClosed }
//   slot:          { publicRef, state, usageStart, usageEnd, paymentWindowTooShort, businessDate, hour }
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, createPublicContentRepository } from "../../packages/db/src/index.ts";
import { withFixedStatementClock } from "../harness/db/fixed-statement-clock.ts";
import { prepareFoundationDatabase } from "../harness/db/foundation.ts";
import {
  dbNow,
  giveKaraokeHold,
  insertEligibilityEvent,
  insertKaraokeSlot,
  insertProfile,
  insertSalesConfiguration,
  insertScope,
  karaokeSnapshot,
  nonPublicKaraokeValues,
  plusMinutes,
  relaxKaraokeConstraints,
  resetEligibilityRows,
} from "../harness/db/karaoke-public-rows.ts";
import { DAY, HOUR } from "../harness/db/purchase-eligibility-rows.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

const ref = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const EVENT_REF = ref(0xe1);
const EVENT_REF_2 = ref(0xe2);
const CONFIG_REF = ref(0xc1);
const CONFIG_REF_2 = ref(0xc2);
const ME_SUBJECT = ref(0xa1);
const ME_REF = ref(0xa3);
const iso = (ms: number) => new Date(ms).toISOString();
const ISO_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

let admin: Client;
let runtimeHref: string;
let ca: string;
let runtime: ReturnType<typeof createDatabase>;
let repo: ReturnType<typeof createPublicContentRepository>;

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  const runtimeUrl = new URL(url as string);
  runtimeUrl.username = "app_api_runtime";
  runtimeUrl.password = "";
  runtimeUrl.search = "";
  runtimeHref = runtimeUrl.href;
  ca = await readFile(caPath as string, "utf8");
  runtime = createDatabase({
    connectionString: runtimeHref,
    environment: "test",
    service: "api",
    ca,
  });
  repo = createPublicContentRepository(runtime.pool);
});
afterAll(async () => {
  await runtime?.close();
  await admin?.end();
});

type Ids = { eventId: string; configId: string; scopeA: string; scopeB: string };

/** One Event, one Sales Configuration in its period (a day either side of the database clock) and two Scopes. */
async function base(
  anchorMs: number,
  config: { startsAt?: string; endsAt?: string; control?: "ENABLED" | "SUSPENDED" } = {},
): Promise<Ids> {
  await resetEligibilityRows(admin);
  const eventId = await insertEligibilityEvent(admin, EVENT_REF);
  const configId = await insertSalesConfiguration(admin, eventId, {
    ref: CONFIG_REF,
    startsAt: config.startsAt ?? iso(anchorMs - DAY),
    endsAt: config.endsAt ?? iso(anchorMs + DAY),
    ...(config.control ? { control: config.control } : {}),
  });
  const scopeA = await insertScope(admin, eventId, "Synthetic scope A");
  const scopeB = await insertScope(admin, eventId, "Synthetic scope B");
  return { eventId, configId, scopeA, scopeB };
}

/**
 * Eight Slots across two Scopes and two JST dates, inserted in an order that differs from the read order (the two
 * Slots at 01:00Z are inserted with the later ref first). 2030-06-15 JST holds S8 (00:00 JST, which started on
 * 2030-06-14 at 15:00:00Z), S1 and S5 (the same start in two Scopes), S2, S3 and S4; 2030-06-14 JST holds S6
 * and S7 (23:59:59.999999 JST). The HELD Slot has an ACTIVE Hold that is long expired, the SOLD one a COMMITTED
 * Hold and a CONFIRMED Reservation.
 */
async function seedSlots(ids: Ids): Promise<Record<string, string>> {
  const slot = (
    n: number,
    scopeId: string,
    state: string,
    start: string,
    end: string,
    cycle?: string,
  ) =>
    insertKaraokeSlot(admin, {
      ref: ref(0x50 + n),
      scopeId,
      configurationId: ids.configId,
      state,
      usageStart: start,
      usageEnd: end,
      ...(cycle ? { cycleEnd: cycle } : {}),
    });
  const internal: Record<string, string> = {};
  internal.s5 = await slot(
    5,
    ids.scopeB,
    "AVAILABLE",
    "2030-06-15T01:00:00.000Z",
    "2030-06-15T01:15:00.000Z",
  );
  internal.s1 = await slot(
    1,
    ids.scopeA,
    "AVAILABLE",
    "2030-06-15T01:00:00.000Z",
    "2030-06-15T01:15:00.000Z",
  );
  internal.s4 = await slot(
    4,
    ids.scopeA,
    "SALES_STOPPED",
    "2030-06-15T02:20:00.000Z",
    "2030-06-15T02:35:00.000Z",
  );
  internal.s2 = await slot(
    2,
    ids.scopeA,
    "HELD",
    "2030-06-15T01:20:00.000Z",
    "2030-06-15T01:35:00.000Z",
  );
  internal.s3 = await slot(
    3,
    ids.scopeA,
    "SOLD",
    "2030-06-15T02:00:00.000Z",
    "2030-06-15T02:15:00.000Z",
  );
  internal.s6 = await slot(
    6,
    ids.scopeA,
    "AVAILABLE",
    "2030-06-14T14:40:00.000Z",
    "2030-06-14T14:55:00.000Z",
    "2030-06-14T15:00:00.000Z",
  );
  internal.s7 = await slot(
    7,
    ids.scopeB,
    "AVAILABLE",
    "2030-06-14T14:59:59.999999Z",
    "2030-06-14T15:14:59.999999Z",
    "2030-06-14T15:20:00.000000Z",
  );
  internal.s8 = await slot(
    8,
    ids.scopeA,
    "AVAILABLE",
    "2030-06-14T15:00:00.000000Z",
    "2030-06-14T15:15:00.000000Z",
    "2030-06-14T15:20:00.000000Z",
  );
  const profileId = await insertProfile(admin, { authSubject: ME_SUBJECT, ref: ME_REF });
  await giveKaraokeHold(admin, {
    profileId,
    slotId: internal.s2 as string,
    state: "ACTIVE",
    acquiredMsAgo: 2 * HOUR,
  });
  await giveKaraokeHold(admin, {
    profileId,
    slotId: internal.s3 as string,
    state: "COMMITTED",
    reservation: "CONFIRMED",
  });
  return internal;
}

const expectedRow = (
  n: number,
  state: string,
  start: string,
  end: string,
  businessDate: string,
  hour: number,
) => ({
  publicRef: ref(0x50 + n),
  state,
  usageStart: start,
  usageEnd: end,
  paymentWindowTooShort: false,
  businessDate,
  hour,
});
const S1 = expectedRow(
  1,
  "AVAILABLE",
  "2030-06-15T01:00:00.000Z",
  "2030-06-15T01:15:00.000Z",
  "2030-06-15",
  10,
);
const S5 = expectedRow(
  5,
  "AVAILABLE",
  "2030-06-15T01:00:00.000Z",
  "2030-06-15T01:15:00.000Z",
  "2030-06-15",
  10,
);
const S2 = expectedRow(
  2,
  "HELD",
  "2030-06-15T01:20:00.000Z",
  "2030-06-15T01:35:00.000Z",
  "2030-06-15",
  10,
);
const S3 = expectedRow(
  3,
  "SOLD",
  "2030-06-15T02:00:00.000Z",
  "2030-06-15T02:15:00.000Z",
  "2030-06-15",
  11,
);
const S4 = expectedRow(
  4,
  "SALES_STOPPED",
  "2030-06-15T02:20:00.000Z",
  "2030-06-15T02:35:00.000Z",
  "2030-06-15",
  11,
);
const S6 = expectedRow(
  6,
  "AVAILABLE",
  "2030-06-14T14:40:00.000Z",
  "2030-06-14T14:55:00.000Z",
  "2030-06-14",
  23,
);
const S8 = expectedRow(
  8,
  "AVAILABLE",
  "2030-06-14T15:00:00.000Z",
  "2030-06-14T15:15:00.000Z",
  "2030-06-15",
  0,
);

const okList = async (date: string) => {
  const result = await repo.listKaraokeDaySlots(date);
  if (result.status !== "ok") throw new Error(`unexpected ${result.status}`);
  return result;
};

describe("TC-API-011-004 readKaraokeSales (API-PUB-006, API-PUB-KRK-001 / 002 / 003)", () => {
  it("returns the configuration with its columns mapped: lossless money, UTC ISO instants with milliseconds, the 15 + 5 minute unit, the control state and the database's own period judgement", async () => {
    const anchor = (await dbNow(admin)).getTime();
    await base(anchor);
    const result = await repo.readKaraokeSales();
    expect(result).toEqual({
      status: "ok",
      configuration: {
        name: "Synthetic karaoke c1",
        unitAmount: "500",
        currency: "JPY",
        salesStartsAt: iso(anchor - DAY),
        salesEndsAt: iso(anchor + DAY),
        saleControlState: "ENABLED",
        purchaseLimit: 1,
        standardUsageMinutes: 15,
        standardMaintenanceMinutes: 5,
        salesNotStarted: false,
        salesClosed: false,
      },
      saleDates: [],
      hasInvalidSlot: false,
    });
    if (result.status === "ok") expect(result.configuration.salesStartsAt).toMatch(ISO_MS);
  });

  it("sale_dates are the distinct JST dates of every Slot (all four states, past dates included) in ascending order, and the guide has no Slot field", async () => {
    await seedSlots(await base((await dbNow(admin)).getTime()));
    const result = await repo.readKaraokeSales();
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.saleDates).toEqual(["2030-06-14", "2030-06-15"]);
    expect(result.hasInvalidSlot).toBe(false);
    expect(Object.keys(result).sort()).toEqual([
      "configuration",
      "hasInvalidSlot",
      "saleDates",
      "status",
    ]);
  });

  it("a Slot in every state counts: a date that has only a HELD, a SOLD or a SALES_STOPPED Slot is a sale date", async () => {
    const ids = await base((await dbNow(admin)).getTime());
    let n = 0;
    for (const state of ["HELD", "SOLD", "SALES_STOPPED"]) {
      n += 1;
      await insertKaraokeSlot(admin, {
        ref: ref(0x70 + n),
        scopeId: ids.scopeA,
        configurationId: ids.configId,
        state,
        usageStart: `2030-07-0${n}T01:00:00.000Z`,
        usageEnd: `2030-07-0${n}T01:15:00.000Z`,
      });
    }
    const result = await repo.readKaraokeSales();
    if (result.status !== "ok") throw new Error(result.status);
    expect(result.saleDates).toEqual(["2030-07-01", "2030-07-02", "2030-07-03"]);
  });

  it("the Event and configuration counts: no Event and an Event without a configuration are no_configuration; two Events are multiple_events (even with no configuration); two configurations are multiple_configurations, with no row", async () => {
    await resetEligibilityRows(admin);
    expect(await repo.readKaraokeSales()).toEqual({ status: "no_configuration" });
    const eventId = await insertEligibilityEvent(admin, EVENT_REF);
    expect(await repo.readKaraokeSales()).toEqual({ status: "no_configuration" });
    const anchor = (await dbNow(admin)).getTime();
    const period = { startsAt: iso(anchor - DAY), endsAt: iso(anchor + DAY) };
    await insertSalesConfiguration(admin, eventId, { ref: CONFIG_REF, ...period });
    await insertSalesConfiguration(admin, eventId, { ref: CONFIG_REF_2, ...period });
    const two = await repo.readKaraokeSales();
    expect(two).toEqual({ status: "multiple_configurations" });
    expect(JSON.stringify(two)).not.toContain("Synthetic");
    await insertEligibilityEvent(admin, EVENT_REF_2);
    const events = await repo.readKaraokeSales();
    expect(events).toEqual({ status: "multiple_events" });
    expect(JSON.stringify(events)).not.toContain("Synthetic");
  });
});

describe("TC-API-011-004 listKaraokeDaySlots (API-PUB-007 / 008, API-PUB-KRK-001 / 002, KRK-TIM-003 / 004)", () => {
  it("returns every Slot of the business date whatever its state, in usage_start ASC, public_ref ASC order (two Scopes at the same start both appear; the tie is broken by public_ref), with the JST date and hour", async () => {
    await seedSlots(await base((await dbNow(admin)).getTime()));
    const result = await okList("2030-06-15");
    expect(result.items).toEqual([S8, S1, S5, S2, S3, S4]);
    expect(result.hasUndatableSlot).toBe(false);
    expect(result.configuration).toMatchObject({ name: "Synthetic karaoke c1", unitAmount: "500" });
  });

  it("the JST day boundary is exact to the microsecond: 14:59:59.999999Z belongs to 06-14 hour 23, 15:00:00Z to 06-15 hour 0, and a Slot whose cycle runs into the next JST day stays on its own", async () => {
    await seedSlots(await base((await dbNow(admin)).getTime()));
    const previous = await okList("2030-06-14");
    expect(previous.items.map((row) => [row.publicRef, row.businessDate, row.hour])).toEqual([
      [S6.publicRef, "2030-06-14", 23],
      [ref(0x57), "2030-06-14", 23],
    ]);
    const next = await okList("2030-06-15");
    expect(next.items[0]).toEqual(S8);
    expect(next.items.map((row) => row.publicRef)).not.toContain(ref(0x57));
    expect(next.items.map((row) => row.publicRef)).not.toContain(S6.publicRef);
  });

  it("the business date is the Asia/Tokyo calendar date of usage_start also on a day with a repeated hour: on 1948-09-12 (the end of Japanese daylight time) both 00:30 JDT (14:30Z) and 00:30 JST (15:30Z) belong to 09-12 hour 0, in the day reads, the detail and the sale dates alike (KRK-TIM-004)", async () => {
    const ids = await base((await dbNow(admin)).getTime());
    const dst = [
      [ref(0x71), "1948-09-11T13:30:00.000Z"], // 09-11 23:30 JDT
      [ref(0x72), "1948-09-11T14:30:00.000Z"], // 09-12 00:30 JDT, the first 00:30
      [ref(0x73), "1948-09-11T15:30:00.000Z"], // 09-12 00:30 JST, the repeated 00:30
      [ref(0x74), "1948-09-11T16:30:00.000Z"], // 09-12 01:30 JST
    ] as const;
    for (const [slotRef, usageStart] of dst)
      await insertKaraokeSlot(admin, {
        ref: slotRef,
        scopeId: ids.scopeA,
        configurationId: ids.configId,
        usageStart,
        usageEnd: plusMinutes(usageStart, 15),
      });
    const dayOf = async (date: string) =>
      (await okList(date)).items.map((row) => [row.publicRef, row.businessDate, row.hour]);
    expect(await dayOf("1948-09-11")).toEqual([[ref(0x71), "1948-09-11", 23]]);
    expect(await dayOf("1948-09-12")).toEqual([
      [ref(0x72), "1948-09-12", 0],
      [ref(0x73), "1948-09-12", 0],
      [ref(0x74), "1948-09-12", 1],
    ]);
    const first = await repo.readKaraokeSlot(ref(0x72));
    if (first.status !== "found") throw new Error(first.status);
    expect([first.slot.businessDate, first.slot.hour]).toEqual(["1948-09-12", 0]);
    const sales = await repo.readKaraokeSales();
    if (sales.status !== "ok") throw new Error(sales.status);
    expect(sales.saleDates).toEqual(["1948-09-11", "1948-09-12"]);
  });

  it("a business date without a Slot is ok with no items and still carries the configuration (the service validates it before answering an empty list)", async () => {
    const anchor = (await dbNow(admin)).getTime();
    await seedSlots(await base(anchor));
    const result = await okList("2030-06-20");
    expect(result.items).toEqual([]);
    expect(result.configuration).toMatchObject({
      saleControlState: "ENABLED",
      salesNotStarted: false,
      salesClosed: false,
    });
    expect(result.hasUndatableSlot).toBe(false);
  });

  it("an Event with a configuration and no Slot at all is ok with no items", async () => {
    await base((await dbNow(admin)).getTime());
    const result = await okList("2030-06-15");
    expect(result.items).toEqual([]);
  });

  it("the row has exactly the seven public fields: no id, cycle end, Scope, generation key, Hold, Order, Reservation or counter, whatever is stored for the Slot", async () => {
    await seedSlots(await base((await dbNow(admin)).getTime()));
    const result = await okList("2030-06-15");
    for (const item of result.items)
      expect(Object.keys(item).sort()).toEqual(
        [
          "businessDate",
          "hour",
          "paymentWindowTooShort",
          "publicRef",
          "state",
          "usageEnd",
          "usageStart",
        ].sort(),
      );
    const text = JSON.stringify(result);
    expect(text).not.toMatch(
      /cycle|scope|generation|candidate|hold|order|reservation|"id"|createdAt|updatedAt/i,
    );
    const { ids, refs } = await nonPublicKaraokeValues(admin);
    for (const value of refs) expect(text).not.toContain(value);
    for (const id of ids) expect(text).not.toContain(`"${id}"`);
  });

  it("a HELD Slot is read as HELD whether its Hold is fresh or an ACTIVE one that expired hours ago (the state is the Slot's, the Hold is not read); a SOLD Slot with a CONFIRMED Reservation is SOLD", async () => {
    await seedSlots(await base((await dbNow(admin)).getTime()));
    const items = (await okList("2030-06-15")).items;
    expect(items.find((row) => row.publicRef === S2.publicRef)?.state).toBe("HELD");
    expect(items.find((row) => row.publicRef === S3.publicRef)?.state).toBe("SOLD");
  });

  it("the counts come before the Slot lookup: no Event or no configuration is no_configuration, two Events are multiple_events and two configurations are multiple_configurations, also for a date with no Slot", async () => {
    await resetEligibilityRows(admin);
    expect(await repo.listKaraokeDaySlots("2030-06-15")).toEqual({ status: "no_configuration" });
    const ids = await base((await dbNow(admin)).getTime());
    await seedSlots(ids);
    await insertSalesConfiguration(admin, ids.eventId, {
      ref: CONFIG_REF_2,
      startsAt: "2030-01-01T00:00:00.000Z",
      endsAt: "2030-12-31T00:00:00.000Z",
    });
    for (const date of ["2030-06-15", "2030-06-20"])
      expect(await repo.listKaraokeDaySlots(date), date).toEqual({
        status: "multiple_configurations",
      });
    await insertEligibilityEvent(admin, EVENT_REF_2);
    for (const date of ["2030-06-15", "2030-06-20"]) {
      const result = await repo.listKaraokeDaySlots(date);
      expect(result, date).toEqual({ status: "multiple_events" });
    }
  });

  it("the date is a bound parameter: a value with SQL text is rejected by the database's date cast and changes nothing", async () => {
    await seedSlots(await base((await dbNow(admin)).getTime()));
    const before = await karaokeSnapshot(admin);
    // Not a date: the cast refuses it in the database (the API never sends one: the Path is validated before the
    // read). The point here is that nothing is executed from the value.
    await expect(
      repo.listKaraokeDaySlots("2030-06-15'; DELETE FROM app.karaoke_slots; --"),
    ).rejects.toBeDefined();
    expect(await karaokeSnapshot(admin)).toEqual(before);
  });
});

describe("TC-API-011-004 readKaraokeSlot (API-PUB-009, API-PUB-KRK-001 / 004)", () => {
  it("finds the Slot of that ref with the same row shape as the list, in every state, and carries the configuration", async () => {
    await seedSlots(await base((await dbNow(admin)).getTime()));
    const list = [...(await okList("2030-06-15")).items, ...(await okList("2030-06-14")).items];
    expect(list).toHaveLength(8);
    for (const item of list) {
      const result = await repo.readKaraokeSlot(item.publicRef);
      expect(result.status, item.publicRef).toBe("found");
      if (result.status !== "found") continue;
      expect(result.slot).toEqual(item);
      expect(result.configuration).toMatchObject({
        unitAmount: "500",
        currency: "JPY",
        purchaseLimit: 1,
      });
    }
  });

  it("an unknown ref is not_found and still carries the configuration (A-1); no Event or no configuration is no_configuration; two Events or two configurations are multiple_* with no row", async () => {
    const ids = await base((await dbNow(admin)).getTime());
    await seedSlots(ids);
    const missing = await repo.readKaraokeSlot(ref(0x6f));
    expect(missing.status).toBe("not_found");
    if (missing.status === "not_found") {
      expect(missing.configuration).toMatchObject({ saleControlState: "ENABLED" });
      expect(JSON.stringify(missing)).not.toContain("Slot");
    }
    await insertSalesConfiguration(admin, ids.eventId, {
      ref: CONFIG_REF_2,
      startsAt: "2030-01-01T00:00:00.000Z",
      endsAt: "2030-12-31T00:00:00.000Z",
    });
    const configs = await repo.readKaraokeSlot(ref(0x51));
    expect(configs).toEqual({ status: "multiple_configurations" });
    expect(await repo.readKaraokeSlot(ref(0x6f))).toEqual({ status: "multiple_configurations" });
    await insertEligibilityEvent(admin, EVENT_REF_2);
    const events = await repo.readKaraokeSlot(ref(0x51));
    expect(events).toEqual({ status: "multiple_events" });
    expect(JSON.stringify(events)).not.toContain("Synthetic");
    await resetEligibilityRows(admin);
    expect(await repo.readKaraokeSlot(ref(0x51))).toEqual({ status: "no_configuration" });
    await insertEligibilityEvent(admin, EVENT_REF);
    expect(await repo.readKaraokeSlot(ref(0x51))).toEqual({ status: "no_configuration" });
  });

  it("the ref is a bound parameter: a value with SQL text is rejected by the database's uuid cast and changes nothing", async () => {
    await seedSlots(await base((await dbNow(admin)).getTime()));
    const before = await karaokeSnapshot(admin);
    await expect(
      repo.readKaraokeSlot("'; DELETE FROM app.karaoke_slots; --"),
    ).rejects.toBeDefined();
    expect(await karaokeSnapshot(admin)).toEqual(before);
  });
});

describe("TC-API-011-004 the database clock judges the sale period and the payment window in timestamptz (API-PUB-KRK-003 / 004, SPEC-090 §9.2 (5), no millisecond rounding)", () => {
  // The statement judges at CLOCK. Its microsecond digits are chosen so that rounding or truncating to
  // milliseconds moves CLOCK and CLOCK + 1 microsecond to the same value and changes an answer below.
  const CLOCK = "2030-06-15T12:00:00.000500Z";
  const AT = CLOCK;
  const AFTER = "2030-06-15T12:00:00.000501Z";
  const BEFORE = "2030-06-15T12:00:00.000499Z";

  async function flags(period: { startsAt: string; endsAt: string }) {
    await base(0, period);
    return withFixedStatementClock(
      { admin, runtimeUrl: runtimeHref, ca, instant: CLOCK },
      async (pool) => {
        const clocked = createPublicContentRepository(pool);
        const result = await clocked.readKaraokeSales();
        if (result.status !== "ok") throw new Error(result.status);
        const list = await clocked.listKaraokeDaySlots("2030-06-15");
        if (list.status !== "ok") throw new Error(list.status);
        return {
          sales: [result.configuration.salesNotStarted, result.configuration.salesClosed],
          list: [list.configuration.salesNotStarted, list.configuration.salesClosed],
        };
      },
    );
  }

  it("the start is included and the end is not, to the microsecond, in the sales guide and in the Slot reads", async () => {
    const cases = [
      // [startsAt, endsAt, expected salesNotStarted, expected salesClosed]
      [AT, "2030-06-16T00:00:00.000000Z", false, false], // starts exactly now: started
      [AFTER, "2030-06-16T00:00:00.000000Z", true, false], // starts 1 microsecond later: not started
      [BEFORE, "2030-06-16T00:00:00.000000Z", false, false], // started 1 microsecond ago
      ["2030-06-14T00:00:00.000000Z", AFTER, false, false], // ends 1 microsecond later: open
      ["2030-06-14T00:00:00.000000Z", AT, false, true], // ends exactly now: closed (end excluded)
      ["2030-06-14T00:00:00.000000Z", BEFORE, false, true], // ended 1 microsecond ago: closed
    ] as const;
    for (const [startsAt, endsAt, notStarted, closed] of cases) {
      const got = await flags({ startsAt, endsAt });
      expect(got.sales, `${startsAt} ${endsAt}`).toEqual([notStarted, closed]);
      expect(got.list, `${startsAt} ${endsAt}`).toEqual([notStarted, closed]);
    }
  });

  it("paymentWindowTooShort is statement_timestamp() >= usage_end - 30 minutes: exactly 30 minutes left is too short, 1 microsecond more is not, 1 microsecond less is", async () => {
    const ids = await base(0, {
      startsAt: "2030-06-01T00:00:00.000000Z",
      endsAt: "2030-06-30T00:00:00.000000Z",
    });
    // usage_end - 30 minutes is CLOCK (+/- 1 microsecond) for the first three; each Slot is in its own Scope (no
    // overlap to resolve). [ref, usage_start, usage_end, cycle_end, expected paymentWindowTooShort]
    const slots = [
      [
        ref(0x81),
        "2030-06-15T12:15:00.000500Z",
        "2030-06-15T12:30:00.000500Z",
        "2030-06-15T12:40:00.000000Z",
        true,
      ], // usage_end - 30 min == CLOCK
      [
        ref(0x82),
        "2030-06-15T12:15:00.000501Z",
        "2030-06-15T12:30:00.000501Z",
        "2030-06-15T12:40:00.000000Z",
        false,
      ], // 1 microsecond of margin
      [
        ref(0x83),
        "2030-06-15T12:15:00.000499Z",
        "2030-06-15T12:30:00.000499Z",
        "2030-06-15T12:40:00.000000Z",
        true,
      ], // 1 microsecond short
      [
        ref(0x84),
        "2030-06-15T12:25:00.000000Z",
        "2030-06-15T12:40:00.000000Z",
        "2030-06-15T12:45:00.000000Z",
        false,
      ],
      [
        ref(0x85),
        "2030-06-15T12:00:00.000000Z",
        "2030-06-15T12:15:00.000000Z",
        "2030-06-15T12:20:00.000000Z",
        true,
      ],
    ] as const;
    for (const [slotRef, start, end, cycle] of slots) {
      const scope = await insertScope(admin, ids.eventId, `Synthetic scope ${slotRef.slice(-2)}`);
      await insertKaraokeSlot(admin, {
        ref: slotRef,
        scopeId: scope,
        configurationId: ids.configId,
        usageStart: start,
        usageEnd: end,
        cycleEnd: cycle,
      });
    }
    await withFixedStatementClock(
      { admin, runtimeUrl: runtimeHref, ca, instant: CLOCK },
      async (pool) => {
        const clocked = createPublicContentRepository(pool);
        const list = await clocked.listKaraokeDaySlots("2030-06-15");
        if (list.status !== "ok") throw new Error(list.status);
        for (const [slotRef, , , , tooShort] of slots) {
          expect(
            list.items.find((row) => row.publicRef === slotRef)?.paymentWindowTooShort,
            slotRef,
          ).toBe(tooShort);
          const one = await clocked.readKaraokeSlot(slotRef);
          if (one.status !== "found") throw new Error(one.status);
          expect(one.slot.paymentWindowTooShort, slotRef).toBe(tooShort);
        }
      },
    );
  });

  it("the sale period of the real clock: a configuration a day ahead is not started, one that ended a day ago is closed, one in its period is neither", async () => {
    const anchor = (await dbNow(admin)).getTime();
    const flagsOf = async (period: { startsAt: string; endsAt: string }, control?: "SUSPENDED") => {
      await base(anchor, { ...period, ...(control ? { control } : {}) });
      const result = await repo.readKaraokeSales();
      if (result.status !== "ok") throw new Error(result.status);
      return [
        result.configuration.salesNotStarted,
        result.configuration.salesClosed,
        result.configuration.saleControlState,
      ];
    };
    expect(await flagsOf({ startsAt: iso(anchor + DAY), endsAt: iso(anchor + 2 * DAY) })).toEqual([
      true,
      false,
      "ENABLED",
    ]);
    expect(await flagsOf({ startsAt: iso(anchor - 2 * DAY), endsAt: iso(anchor - DAY) })).toEqual([
      false,
      true,
      "ENABLED",
    ]);
    expect(
      await flagsOf({ startsAt: iso(anchor - DAY), endsAt: iso(anchor + DAY) }, "SUSPENDED"),
    ).toEqual([false, false, "SUSPENDED"]);
  });
});

describe("TC-API-011-004 read only and unavailable classification (SPEC-100 §55, SPEC-110 §50 / §51)", () => {
  it("the three reads write nothing: events, the three Karaoke tables, Holds, Reservations, Orders and Profiles are unchanged, updated_at included", async () => {
    await seedSlots(await base((await dbNow(admin)).getTime()));
    const before = await karaokeSnapshot(admin);
    await repo.readKaraokeSales();
    await repo.listKaraokeDaySlots("2030-06-15");
    await repo.listKaraokeDaySlots("2030-06-20");
    await repo.readKaraokeSlot(ref(0x51));
    await repo.readKaraokeSlot(ref(0x6f));
    expect(await karaokeSnapshot(admin)).toEqual(before);
  });

  async function closedPort(): Promise<number> {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return port;
  }

  it("an unreachable database is { status: 'unavailable' } for all three reads, not thrown and not an empty result", async () => {
    const pool = new Pool({
      host: "127.0.0.1",
      port: await closedPort(),
      user: "app_api_runtime",
      database: "synthetic",
      connectionTimeoutMillis: 500,
    });
    pool.on("error", () => undefined);
    try {
      const unreachable = createPublicContentRepository(pool);
      expect(await unreachable.readKaraokeSales()).toEqual({ status: "unavailable" });
      expect(await unreachable.listKaraokeDaySlots("2030-06-15")).toEqual({
        status: "unavailable",
      });
      expect(await unreachable.readKaraokeSlot(ref(0x51))).toEqual({ status: "unavailable" });
    } finally {
      await pool.end();
    }
  });
});

// The cases below need values the schema's CHECK constraints refuse (a non-finite instant, an unknown state, an
// unknown control state). They run in this file's own disposable database with the CHECKs dropped and put back
// afterwards (relaxKaraokeConstraints); nothing in them touches another file.
describe("TC-API-011-004 values the contract cannot carry are passed on, not thrown or filtered (API-PUB-KRK-006, plan A-1 / A-2)", () => {
  const relaxed = async (run: (ids: Ids) => Promise<void>) => {
    const restore = await relaxKaraokeConstraints(admin);
    try {
      await run(await base((await dbNow(admin)).getTime()));
    } finally {
      await restore();
    }
  };
  const goodSlot = (ids: Ids) =>
    insertKaraokeSlot(admin, {
      ref: ref(0x51),
      scopeId: ids.scopeA,
      configurationId: ids.configId,
      usageStart: "2030-06-15T01:00:00.000Z",
      usageEnd: "2030-06-15T01:15:00.000Z",
    });

  it("a configuration with a non-finite sales period or an unknown control state is returned as stored by all three reads, also with no Slot (A-1)", async () => {
    await relaxed(async (ids) => {
      await admin.query(
        "UPDATE app.karaoke_sales_configurations SET sales_starts_at = '-infinity', sales_ends_at = 'infinity'",
      );
      const sales = await repo.readKaraokeSales();
      expect(sales.status).toBe("ok");
      if (sales.status === "ok") {
        expect(sales.configuration.salesStartsAt).toBe("-infinity");
        expect(sales.configuration.salesEndsAt).toBe("infinity");
      }
      const list = await okList("2030-06-20");
      expect(list.items).toEqual([]);
      expect(list.configuration.salesEndsAt).toBe("infinity");
      const missing = await repo.readKaraokeSlot(ref(0x6f));
      expect(missing.status).toBe("not_found");
      if (missing.status === "not_found")
        expect(missing.configuration.salesStartsAt).toBe("-infinity");
      await admin.query(
        "UPDATE app.karaoke_sales_configurations SET sales_starts_at = '2030-06-01T00:00:00Z', sales_ends_at = '2030-06-30T00:00:00Z', sale_control_state = 'PAUSED'",
      );
      await goodSlot(ids);
      const paused = await okList("2030-06-20");
      expect(paused.configuration.saleControlState as string).toBe("PAUSED");
      const found = await repo.readKaraokeSlot(ref(0x51));
      expect(found.status).toBe("found");
      if (found.status === "found")
        expect(found.configuration.saleControlState as string).toBe("PAUSED");
    });
  });

  it("a Slot whose usage_start is infinity, -infinity, in JST year 10000 or before year 0001 has no business date: it is flagged for 006 (hasInvalidSlot), for 007 / 008 on any date (hasUndatableSlot, also on a day with no Slot) and it is read with null date and hour by 009, and a normal Slot is unaffected", async () => {
    const undatable = [
      ["infinity", "infinity", "infinity"],
      ["-infinity", "2030-06-15T00:15:00.000Z", "2030-06-15T00:20:00.000Z"],
      ["10000-01-01 00:00:00+09", "10000-01-01 00:15:00+09", "10000-01-01 00:20:00+09"],
      ["0001-06-01 00:00:00+00 BC", "0001-06-01 00:15:00+00 BC", "0001-06-01 00:20:00+00 BC"],
      // usage_end within 30 minutes of the lowest timestamptz: the payment window must not overflow (A-2).
      ["4714-11-24 00:00:00+00 BC", "4714-11-24 00:10:00+00 BC", "4714-11-24 00:15:00+00 BC"],
    ] as const;
    for (const [start, end, cycle] of undatable) {
      await relaxed(async (ids) => {
        await goodSlot(ids);
        await insertKaraokeSlot(admin, {
          ref: ref(0x66),
          scopeId: ids.scopeB,
          configurationId: ids.configId,
          usageStart: start,
          usageEnd: end,
          cycleEnd: cycle,
        });
        const sales = await repo.readKaraokeSales();
        if (sales.status !== "ok") throw new Error(sales.status);
        expect(sales.hasInvalidSlot, start).toBe(true);
        expect(sales.saleDates, start).toEqual(["2030-06-15"]);
        for (const date of ["2030-06-15", "2030-06-20"]) {
          const list = await okList(date);
          expect(list.hasUndatableSlot, `${start} ${date}`).toBe(true);
          expect(
            list.items.map((row) => row.publicRef),
            `${start} ${date}`,
          ).toEqual(date === "2030-06-15" ? [ref(0x51)] : []);
        }
        const bad = await repo.readKaraokeSlot(ref(0x66));
        expect(bad.status, start).toBe("found");
        if (bad.status === "found") {
          expect(bad.slot.businessDate, start).toBeNull();
          expect(bad.slot.hour, start).toBeNull();
        }
        const good = await repo.readKaraokeSlot(ref(0x51));
        if (good.status !== "found") throw new Error(good.status);
        expect(good.slot.businessDate).toBe("2030-06-15");
      });
    }
  });

  it("a Slot with a non-finite usage_end or a state outside the four is not a day-less Slot: it is returned raw on its own day, does not touch the other days' answers, and is flagged for the guide (hasInvalidSlot) only", async () => {
    await relaxed(async (ids) => {
      await goodSlot(ids); // 2030-06-15, fine
      await insertKaraokeSlot(admin, {
        ref: ref(0x67),
        scopeId: ids.scopeB,
        configurationId: ids.configId,
        usageStart: "2030-06-16T01:00:00.000Z",
        usageEnd: "infinity",
        cycleEnd: "infinity",
      });
      await insertKaraokeSlot(admin, {
        ref: ref(0x68),
        scopeId: ids.scopeA,
        configurationId: ids.configId,
        state: "PAUSED",
        usageStart: "2030-06-17T01:00:00.000Z",
        usageEnd: "2030-06-17T01:15:00.000Z",
      });
      const clean = await okList("2030-06-15");
      expect(clean.hasUndatableSlot).toBe(false);
      expect(clean.items.map((row) => row.publicRef)).toEqual([ref(0x51)]);
      const infinite = await okList("2030-06-16");
      expect(infinite.hasUndatableSlot).toBe(false);
      expect(infinite.items).toHaveLength(1);
      expect(infinite.items[0]?.usageEnd).toBe("infinity");
      const unknown = await okList("2030-06-17");
      expect(unknown.items[0]?.state as string).toBe("PAUSED");
      expect(await okList("2030-06-20")).toMatchObject({ hasUndatableSlot: false, items: [] });
      const sales = await repo.readKaraokeSales();
      if (sales.status !== "ok") throw new Error(sales.status);
      expect(sales.hasInvalidSlot).toBe(true);
      expect(sales.saleDates).toEqual(["2030-06-15", "2030-06-16", "2030-06-17"]);
      const detail = await repo.readKaraokeSlot(ref(0x68));
      expect(detail.status).toBe("found");
      if (detail.status === "found") expect(detail.slot.state as string).toBe("PAUSED");
    });
  });

  it("the boundaries of the business date: JST 9999-12-31 23:00 is a business date (sale date, listed on its day), JST 10000-01-01 00:00 exactly is not, and JST 0001-01-01 00:00 is", async () => {
    await relaxed(async (ids) => {
      await insertKaraokeSlot(admin, {
        ref: ref(0x91),
        scopeId: ids.scopeA,
        configurationId: ids.configId,
        usageStart: "9999-12-31 23:00:00+09",
        usageEnd: "9999-12-31 23:15:00+09",
        cycleEnd: "9999-12-31 23:20:00+09",
      });
      const sales = await repo.readKaraokeSales();
      if (sales.status !== "ok") throw new Error(sales.status);
      expect(sales.hasInvalidSlot).toBe(false);
      expect(sales.saleDates).toEqual(["9999-12-31"]);
      const list = await okList("9999-12-31");
      expect(list.hasUndatableSlot).toBe(false);
      expect(list.items).toHaveLength(1);
      expect(list.items[0]).toMatchObject({
        publicRef: ref(0x91),
        businessDate: "9999-12-31",
        hour: 23,
      });
      await insertKaraokeSlot(admin, {
        ref: ref(0x92),
        scopeId: ids.scopeB,
        configurationId: ids.configId,
        usageStart: "10000-01-01 00:00:00+09",
        usageEnd: "10000-01-01 00:15:00+09",
        cycleEnd: "10000-01-01 00:20:00+09",
      });
      const flagged = await okList("9999-12-31");
      expect(flagged.hasUndatableSlot).toBe(true);
      expect((await repo.readKaraokeSales()).status).toBe("ok");
      await admin.query("DELETE FROM app.karaoke_slots WHERE public_ref = $1", [ref(0x92)]);
      // JST 0001-01-01T00:00 is UTC year 0000 (1 BC): still a business date. Only the classification is checked
      // here (the instant itself is refused by the response's isoUtc schema, which the API answers with 503).
      await insertKaraokeSlot(admin, {
        ref: ref(0x93),
        scopeId: ids.scopeB,
        configurationId: ids.configId,
        usageStart: "0001-01-01 00:00:00+09",
        usageEnd: "0001-01-01 00:15:00+09",
        cycleEnd: "0001-01-01 00:20:00+09",
      });
      const lower = await repo.readKaraokeSales();
      if (lower.status !== "ok") throw new Error(lower.status);
      expect(lower.hasInvalidSlot).toBe(false);
      expect(lower.saleDates).toEqual(["0001-01-01", "9999-12-31"]);
    });
  });
});
