// PR-GK-5 C1 (TC-API-011-005, G3+G4): API-PUB-006 / 007 / 008 / 009 from an HTTP request to a real PostgreSQL 17:
// createApp with createPublicContentRepository on the app_api_runtime role (verified TLS) and the in-memory rate
// limit. Every response body is compared whole and searched for Internal IDs, non-public references and the
// Hold / Order / Profile rows that exist for the Slots (TST-GEN-002, INV-010-08). Needs TEST_DATABASE_URL and
// TEST_DATABASE_CA; it fails (it does not skip) without them. Synthetic data only.
//
// In this release no Karaoke purchase Operation (API-PUR-KRK-001) is registered, so every Slot that is not HELD
// or SOLD is SALES_STOPPED and available_count is 0 (SPEC-110 §27, §26.3 API-PUB-KRK-004 (3), UCR-110-004); the
// expectations below change by the specification when API-PUR-KRK-001 is registered.
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../apps/api/src/api/app.ts";
import { createDatabase, createPublicContentRepository } from "../../packages/db/src/index.ts";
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
import { createTestRateLimit, peer } from "../harness/rate-limit/api.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

const WEB = "https://web.example.test";
const API = "https://api.example.test";
const BASE = "/api/v1/public/karaoke";
const SALES = `${BASE}/sales`;
const buckets = (date: string) => `${BASE}/days/${date}/buckets`;
const slots = (date: string) => `${BASE}/days/${date}/slots`;
const detail = (slotRef: string) => `${BASE}/slots/${slotRef}`;
const ref = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const EVENT_REF = ref(0xe1);
const EVENT_REF_2 = ref(0xe2);
const CONFIG_REF = ref(0xc1);
const CONFIG_REF_2 = ref(0xc2);
const PROFILE_SUBJECT = ref(0xa1);
const PROFILE_REF = ref(0xa3);
// A valid X-Request-Id: the response echoes it in meta.request_id, so the Internal ID search below reads the body
// without it (an ID such as "1" or "12" could otherwise match a digit run of a random request ID).
const REQUEST_ID = "88817771-6661-4000-8000-666000000000";
const iso = (ms: number) => new Date(ms).toISOString();

let admin: Client;
let runtime: ReturnType<typeof createDatabase>;

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  const runtimeUrl = new URL(url as string);
  runtimeUrl.username = "app_api_runtime";
  runtimeUrl.password = "";
  runtimeUrl.search = "";
  runtime = createDatabase({
    connectionString: runtimeUrl.href,
    environment: "test",
    service: "api",
    ca: await readFile(caPath as string, "utf8"),
  });
});
afterAll(async () => {
  await runtime?.close();
  await admin?.end();
});

function makeApp(pool: Pool = runtime.pool) {
  const trs = createTestRateLimit();
  const app = createApp({
    webOrigin: WEB,
    ready: async () => true,
    rateLimit: trs.rateLimit,
    publicContent: createPublicContentRepository(pool),
    sponsorImageOrigins: ["https://logos.example.test"],
  });
  return {
    get: (path: string, headers: Record<string, string> = {}) =>
      app.request(`${API}${path}`, { headers }, peer()),
  };
}
const dataOf = async (res: Response) => ((await res.json()) as { data: unknown }).data;
const errorOf = async (res: Response) =>
  ((await res.json()) as { error: { code: string; details: unknown } }).error;

type Ids = { eventId: string; configId: string; scopeA: string; scopeB: string };

async function base(
  anchorMs: number,
  period?: { startsAt: string; endsAt: string },
  control?: "SUSPENDED",
): Promise<Ids> {
  await resetEligibilityRows(admin);
  const eventId = await insertEligibilityEvent(admin, EVENT_REF);
  const configId = await insertSalesConfiguration(admin, eventId, {
    ref: CONFIG_REF,
    startsAt: period?.startsAt ?? iso(anchorMs - DAY),
    endsAt: period?.endsAt ?? iso(anchorMs + DAY),
    ...(control ? { control } : {}),
  });
  const scopeA = await insertScope(admin, eventId, "Synthetic scope A");
  const scopeB = await insertScope(admin, eventId, "Synthetic scope B");
  return { eventId, configId, scopeA, scopeB };
}

// 2030-06-15 JST: hour 10 has an AVAILABLE and a HELD Slot (the Hold is an ACTIVE one that expired hours ago) in
// Scope A and an AVAILABLE Slot in Scope B at the same start; hour 11 has a SOLD (Hold COMMITTED, Reservation
// CONFIRMED) and a SALES_STOPPED Slot; 2030-06-16 JST has one AVAILABLE Slot (its cycle ends on 06-17 JST).
const SLOT = {
  available: { ref: ref(0x51), start: "2030-06-15T01:00:00.000Z", end: "2030-06-15T01:15:00.000Z" },
  held: { ref: ref(0x52), start: "2030-06-15T01:20:00.000Z", end: "2030-06-15T01:35:00.000Z" },
  twin: { ref: ref(0x55), start: "2030-06-15T01:00:00.000Z", end: "2030-06-15T01:15:00.000Z" },
  sold: { ref: ref(0x53), start: "2030-06-15T02:00:00.000Z", end: "2030-06-15T02:15:00.000Z" },
  stopped: { ref: ref(0x54), start: "2030-06-15T02:20:00.000Z", end: "2030-06-15T02:35:00.000Z" },
  later: { ref: ref(0x56), start: "2030-06-16T14:40:00.000Z", end: "2030-06-16T14:55:00.000Z" },
} as const;

async function seed(anchorMs: number, period?: { startsAt: string; endsAt: string }) {
  const ids = await base(anchorMs, period);
  const put = (
    slot: { ref: string; start: string; end: string },
    scopeId: string,
    state: string,
    cycleEnd?: string,
  ) =>
    insertKaraokeSlot(admin, {
      ref: slot.ref,
      scopeId,
      configurationId: ids.configId,
      state,
      usageStart: slot.start,
      usageEnd: slot.end,
      ...(cycleEnd ? { cycleEnd } : {}),
    });
  await put(SLOT.twin, ids.scopeB, "AVAILABLE");
  await put(SLOT.available, ids.scopeA, "AVAILABLE");
  const held = await put(SLOT.held, ids.scopeA, "HELD");
  const sold = await put(SLOT.sold, ids.scopeA, "SOLD");
  await put(SLOT.stopped, ids.scopeA, "SALES_STOPPED");
  await put(SLOT.later, ids.scopeA, "AVAILABLE", "2030-06-16T15:05:00.000Z");
  const profileId = await insertProfile(admin, { authSubject: PROFILE_SUBJECT, ref: PROFILE_REF });
  await giveKaraokeHold(admin, {
    profileId,
    slotId: held,
    state: "ACTIVE",
    acquiredMsAgo: 2 * HOUR,
  });
  await giveKaraokeHold(admin, {
    profileId,
    slotId: sold,
    state: "COMMITTED",
    reservation: "CONFIRMED",
  });
  return ids;
}

const dto = (slot: { ref: string; start: string; end: string }, reason: string) => ({
  slot_ref: slot.ref,
  usage_start: slot.start,
  usage_end: slot.end,
  availability: "UNAVAILABLE",
  unavailable_reason: reason,
});
// The 2030-06-15 list in usage_start ASC, public_ref ASC order, for this release.
const DAY_ONE = [
  dto(SLOT.available, "SALES_STOPPED"),
  dto(SLOT.twin, "SALES_STOPPED"),
  dto(SLOT.held, "HELD"),
  dto(SLOT.sold, "SOLD"),
  dto(SLOT.stopped, "SALES_STOPPED"),
];

async function leaks(res: Response, text: string) {
  expect(res.headers.get("X-Request-Id")).toBe(REQUEST_ID);
  const { meta, ...rest } = JSON.parse(text) as { meta: unknown };
  expect(meta).toEqual({ request_id: REQUEST_ID });
  const body = JSON.stringify(rest);
  const { ids, refs } = await nonPublicKaraokeValues(admin);
  for (const id of ids) expect(body).not.toContain(`"${id}"`);
  for (const value of [...refs, EVENT_REF]) expect(body).not.toContain(value);
  for (const word of [
    "cycle_end",
    "scope",
    "generation",
    "sale_control_state",
    "hold",
    "reservation",
    "order",
    "profile",
    '"state"',
  ])
    expect(body, word).not.toContain(word);
}

describe("TC-API-011-005 API-PUB-006 on a real PG17 (API-PUB-KRK-001 / 003 / 005)", () => {
  it("returns the guide of this release with the sale dates of every Slot, and no Internal ID, Hold, Order or Profile value", async () => {
    const anchor = (await dbNow(admin)).getTime();
    await seed(anchor);
    const res = await makeApp().get(SALES, { "X-Request-Id": REQUEST_ID });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const text = await res.text();
    expect((JSON.parse(text) as { data: unknown }).data).toEqual({
      name: "Synthetic karaoke c1",
      unit_price: { amount: "500", currency: "JPY" },
      sales_starts_at: iso(anchor - DAY),
      sales_ends_at: iso(anchor + DAY),
      purchase_limit: 1,
      standard_usage_minutes: 15,
      standard_maintenance_minutes: 5,
      availability: "UNAVAILABLE",
      unavailable_reason: "SALES_STOPPED",
      sale_dates: ["2030-06-15", "2030-06-16"],
    });
    await leaks(res, text);
  });

  it("keeps the period reasons ahead of the missing purchase route (not started, closed) and answers SALES_STOPPED for SUSPENDED and for an ENABLED one in period", async () => {
    const anchor = (await dbNow(admin)).getTime();
    const reasonOf = async (
      period: { startsAt: string; endsAt: string },
      control?: "SUSPENDED",
    ) => {
      await base(anchor, period, control);
      const data = (await dataOf(await makeApp().get(SALES))) as { unavailable_reason: string };
      return data.unavailable_reason;
    };
    expect(await reasonOf({ startsAt: iso(anchor + DAY), endsAt: iso(anchor + 2 * DAY) })).toBe(
      "SALES_NOT_STARTED",
    );
    expect(await reasonOf({ startsAt: iso(anchor - 2 * DAY), endsAt: iso(anchor - DAY) })).toBe(
      "SALES_CLOSED",
    );
    expect(
      await reasonOf({ startsAt: iso(anchor - DAY), endsAt: iso(anchor + DAY) }, "SUSPENDED"),
    ).toBe("SALES_STOPPED");
  });

  it("an Event with a configuration and no Slot is 200 with sale_dates: []; no Event and an Event without a configuration are 404 RESOURCE_NOT_FOUND; two configurations or two Events are 500 with no row", async () => {
    const anchor = (await dbNow(admin)).getTime();
    await base(anchor);
    const empty = await makeApp().get(SALES);
    expect(empty.status).toBe(200);
    expect(((await dataOf(empty)) as { sale_dates: unknown }).sale_dates).toEqual([]);
    await resetEligibilityRows(admin);
    const noEvent = await makeApp().get(SALES);
    expect(noEvent.status).toBe(404);
    expect(await errorOf(noEvent)).toMatchObject({ code: "RESOURCE_NOT_FOUND", details: null });
    await insertEligibilityEvent(admin, EVENT_REF);
    expect((await makeApp().get(SALES)).status).toBe(404);
    await resetEligibilityRows(admin);
    const second = await base(anchor);
    await insertSalesConfiguration(admin, second.eventId, {
      ref: CONFIG_REF_2,
      startsAt: iso(anchor - DAY),
      endsAt: iso(anchor + DAY),
    });
    const configs = await makeApp().get(SALES);
    expect(configs.status).toBe(500);
    expect(await configs.text()).not.toContain("Synthetic");
    await insertEligibilityEvent(admin, EVENT_REF_2);
    expect((await makeApp().get(SALES)).status).toBe(500);
  });
});

describe("TC-API-011-005 API-PUB-007 / 008 on a real PG17 (API-PUB-KRK-002 / 004 / 005, KRK-AVL-004)", () => {
  it("lists every Slot of the business date in usage_start, public_ref order (the two Scopes at 01:00Z both appear, the HELD one with an expired ACTIVE Hold is HELD) without Scope, state, cycle end, Hold or Order values", async () => {
    await seed((await dbNow(admin)).getTime());
    const res = await makeApp().get(slots("2030-06-15"), { "X-Request-Id": REQUEST_ID });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const text = await res.text();
    expect((JSON.parse(text) as { data: unknown }).data).toEqual({ items: DAY_ONE });
    await leaks(res, text);
  });

  it("buckets the same Slots by JST hour: total_count over every state, available_count 0 in this release; the Slot that starts at 23:40 JST on 06-16 is in hour 23 of 06-16 only", async () => {
    await seed((await dbNow(admin)).getTime());
    const one = await makeApp().get(buckets("2030-06-15"), { "X-Request-Id": REQUEST_ID });
    const oneText = await one.text();
    expect((JSON.parse(oneText) as { data: unknown }).data).toEqual({
      items: [
        { hour: 10, total_count: 3, available_count: 0 },
        { hour: 11, total_count: 2, available_count: 0 },
      ],
    });
    await leaks(one, oneText);
    expect(await dataOf(await makeApp().get(buckets("2030-06-16")))).toEqual({
      items: [{ hour: 23, total_count: 1, available_count: 0 }],
    });
    expect(await dataOf(await makeApp().get(slots("2030-06-16")))).toEqual({
      items: [dto(SLOT.later, "SALES_STOPPED")],
    });
  });

  it("on the day with a repeated hour (1948-09-12, the end of Japanese daylight time) both 00:30 JDT and 00:30 JST are served on 09-12 in hour 0, as the guide lists them (KRK-TIM-004)", async () => {
    const ids = await seed((await dbNow(admin)).getTime());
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
    const app = makeApp();
    const guide = (await dataOf(await app.get(SALES))) as { sale_dates: string[] };
    expect(guide.sale_dates.slice(0, 2)).toEqual(["1948-09-11", "1948-09-12"]);
    expect(await dataOf(await app.get(buckets("1948-09-11")))).toEqual({
      items: [{ hour: 23, total_count: 1, available_count: 0 }],
    });
    expect(await dataOf(await app.get(buckets("1948-09-12")))).toEqual({
      items: [
        { hour: 0, total_count: 2, available_count: 0 },
        { hour: 1, total_count: 1, available_count: 0 },
      ],
    });
    const day = (await dataOf(await app.get(slots("1948-09-12")))) as {
      items: { slot_ref: string }[];
    };
    expect(day.items.map((slot) => slot.slot_ref)).toEqual([ref(0x72), ref(0x73), ref(0x74)]);
  });

  it("a date without a Slot is 200 with items: [] for both; so is an Event with no configuration or no Event at all", async () => {
    await seed((await dbNow(admin)).getTime());
    const app = makeApp();
    expect(await dataOf(await app.get(buckets("2030-06-20")))).toEqual({ items: [] });
    expect(await dataOf(await app.get(slots("2030-06-20")))).toEqual({ items: [] });
    await resetEligibilityRows(admin);
    for (const path of [buckets("2030-06-15"), slots("2030-06-15")])
      expect(await dataOf(await app.get(path)), path).toEqual({ items: [] });
    await insertEligibilityEvent(admin, EVENT_REF);
    for (const path of [buckets("2030-06-15"), slots("2030-06-15")])
      expect(await dataOf(await app.get(path)), path).toEqual({ items: [] });
  });

  it("two configurations or two Events are 500 for an empty day and a populated day alike (the counts come before the Slot lookup)", async () => {
    const anchor = (await dbNow(admin)).getTime();
    const ids = await seed(anchor);
    await insertSalesConfiguration(admin, ids.eventId, {
      ref: CONFIG_REF_2,
      startsAt: iso(anchor - DAY),
      endsAt: iso(anchor + DAY),
    });
    const app = makeApp();
    for (const path of [
      buckets("2030-06-15"),
      slots("2030-06-15"),
      buckets("2030-06-20"),
      slots("2030-06-20"),
      detail(SLOT.available.ref),
      detail(ref(0x6f)),
    ])
      expect((await app.get(path)).status, path).toBe(500);
    await base(anchor);
    await insertEligibilityEvent(admin, EVENT_REF_2);
    for (const path of [buckets("2030-06-20"), slots("2030-06-20")])
      expect((await app.get(path)).status, path).toBe(500);
  });

  it("an invalid date is 400 VALIDATION_FAILED (details null) before any read: a date that does not exist, year 0000 and year 10000", async () => {
    await seed((await dbNow(admin)).getTime());
    const app = makeApp();
    for (const date of [
      "2027-02-29",
      "2026-13-01",
      "2026-04-31",
      "0000-01-01",
      "10000-01-01",
      "2026-1-01",
    ])
      for (const path of [buckets(date), slots(date)]) {
        const res = await app.get(path);
        expect(res.status, path).toBe(400);
        expect(await errorOf(res), path).toMatchObject({
          code: "VALIDATION_FAILED",
          details: null,
        });
      }
  });
});

describe("TC-API-011-005 API-PUB-009 on a real PG17 (API-PUB-KRK-001 / 004 / 005, SPEC-110 §9)", () => {
  it("returns each Slot alone with the price and purchase limit of the configuration, also for an upper-case ref, and nothing that is not public", async () => {
    await seed((await dbNow(admin)).getTime());
    const app = makeApp();
    for (const [slot, reason] of [
      [SLOT.available, "SALES_STOPPED"],
      [SLOT.held, "HELD"],
      [SLOT.sold, "SOLD"],
      [SLOT.stopped, "SALES_STOPPED"],
      [SLOT.twin, "SALES_STOPPED"],
      [SLOT.later, "SALES_STOPPED"],
    ] as const) {
      const res = await app.get(detail(slot.ref.toUpperCase()), { "X-Request-Id": REQUEST_ID });
      expect(res.status, slot.ref).toBe(200);
      const text = await res.text();
      expect((JSON.parse(text) as { data: unknown }).data).toEqual({
        ...dto(slot, reason),
        unit_price: { amount: "500", currency: "JPY" },
        purchase_limit: 1,
      });
      await leaks(res, text);
    }
  });

  it("an unknown ref and a ref with no Event or no configuration are 404 RESOURCE_NOT_FOUND; a nil UUID is 400 before any read", async () => {
    await seed((await dbNow(admin)).getTime());
    const unknown = await makeApp().get(detail(ref(0x6f)));
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get("Cache-Control")).toBe("no-store");
    expect(await errorOf(unknown)).toMatchObject({ code: "RESOURCE_NOT_FOUND", details: null });
    const nil = await makeApp().get(detail("00000000-0000-0000-0000-000000000000"));
    expect(nil.status).toBe(400);
    expect((await errorOf(nil)).code).toBe("VALIDATION_FAILED");
    await resetEligibilityRows(admin);
    expect((await makeApp().get(detail(SLOT.available.ref))).status).toBe(404);
    await insertEligibilityEvent(admin, EVENT_REF);
    expect((await makeApp().get(detail(SLOT.available.ref))).status).toBe(404);
  });
});

describe("TC-API-011-005 reads write nothing (SPEC-100 §55)", () => {
  it("the four Operations leave events, the Karaoke tables, Holds, Reservations, Orders and Profiles unchanged", async () => {
    await seed((await dbNow(admin)).getTime());
    const before = await karaokeSnapshot(admin);
    const app = makeApp();
    for (const path of [
      SALES,
      buckets("2030-06-15"),
      slots("2030-06-15"),
      slots("2030-06-20"),
      detail(SLOT.held.ref),
      detail(ref(0x6f)),
    ])
      await app.get(path);
    expect(await karaokeSnapshot(admin)).toEqual(before);
  });
});

describe("TC-API-011-005 a value the contract cannot carry is 503 TEMPORARY_UNAVAILABLE (API-PUB-KRK-006, plan A-1 / A-2 / A-3 16-19)", () => {
  const relaxed = async (run: (ids: Ids, anchor: number) => Promise<void>) => {
    const restore = await relaxKaraokeConstraints(admin);
    try {
      const anchor = (await dbNow(admin)).getTime();
      await run(await seed(anchor), anchor);
    } finally {
      await restore();
    }
  };
  const expect503 = async (app: ReturnType<typeof makeApp>, path: string, label: string) => {
    const res = await app.get(path);
    expect(res.status, `${label} ${path}`).toBe(503);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const text = await res.text();
    expect(JSON.parse(text).error.code, `${label} ${path}`).toBe("TEMPORARY_UNAVAILABLE");
    expect(text, `${label} ${path}`).not.toContain("items");
    expect(text, `${label} ${path}`).not.toContain("available_count");
  };

  it("a configuration with a non-finite sales period or an unknown control state fails all four Operations, also for a day without a Slot and for a ref that does not exist (not an empty list, not a 404); Goods and Entry reads still answer (observation 16)", async () => {
    for (const set of [
      "sales_starts_at = '-infinity'",
      "sales_ends_at = 'infinity'",
      "sale_control_state = 'PAUSED'",
    ]) {
      await relaxed(async () => {
        await admin.query(`UPDATE app.karaoke_sales_configurations SET ${set}`);
        const app = makeApp();
        for (const path of [
          SALES,
          buckets("2030-06-20"),
          slots("2030-06-20"),
          buckets("2030-06-15"),
          slots("2030-06-15"),
          detail(ref(0x6f)),
          detail(SLOT.available.ref),
        ])
          await expect503(app, path, set);
        expect((await app.get("/api/v1/public/goods")).status).toBe(200);
        expect((await app.get("/api/v1/public/entry-offerings")).status).toBe(200);
      });
    }
  });

  it("a Slot without a business date anywhere in the Event (infinity, -infinity, JST year 10000, before year 0001) fails the guide and the day reads on every date, also on a day without a Slot, and its own detail; another Slot's detail is unaffected (observation 17)", async () => {
    const undatable = [
      ["infinity", "infinity", "infinity"],
      ["-infinity", "2030-06-15T00:15:00.000Z", "2030-06-15T00:20:00.000Z"],
      ["10000-01-01 00:00:00+09", "10000-01-01 00:15:00+09", "10000-01-01 00:20:00+09"],
      ["0001-06-01 00:00:00+00 BC", "0001-06-01 00:15:00+00 BC", "0001-06-01 00:20:00+00 BC"],
      // usage_end within 30 minutes of the lowest timestamptz: still 503, not a 500 from the payment window.
      ["4714-11-24 00:00:00+00 BC", "4714-11-24 00:10:00+00 BC", "4714-11-24 00:15:00+00 BC"],
    ] as const;
    for (const [start, end, cycle] of undatable) {
      await relaxed(async (ids) => {
        await insertKaraokeSlot(admin, {
          ref: ref(0x66),
          scopeId: ids.scopeB,
          configurationId: ids.configId,
          usageStart: start,
          usageEnd: end,
          cycleEnd: cycle,
        });
        const app = makeApp();
        for (const path of [
          SALES,
          buckets("2030-06-15"),
          slots("2030-06-15"),
          buckets("2030-06-20"),
          slots("2030-06-20"),
          detail(ref(0x66)),
        ])
          await expect503(app, path, start);
        const other = await app.get(detail(SLOT.available.ref));
        expect(other.status, start).toBe(200);
        expect((await app.get("/api/v1/public/goods")).status).toBe(200);
      });
    }
  });

  it("a non-finite usage_end or an unknown state on another day fails the guide and its own day only: the other days' reads are 200 (observation 18)", async () => {
    await relaxed(async (ids) => {
      await insertKaraokeSlot(admin, {
        ref: ref(0x67),
        scopeId: ids.scopeB,
        configurationId: ids.configId,
        usageStart: "2030-07-01T01:00:00.000Z",
        usageEnd: "infinity",
        cycleEnd: "infinity",
      });
      await insertKaraokeSlot(admin, {
        ref: ref(0x68),
        scopeId: ids.scopeA,
        configurationId: ids.configId,
        state: "PAUSED",
        usageStart: "2030-07-02T01:00:00.000Z",
        usageEnd: "2030-07-02T01:15:00.000Z",
      });
      const app = makeApp();
      for (const path of [
        buckets("2030-06-15"),
        slots("2030-06-15"),
        buckets("2030-06-20"),
        slots("2030-06-20"),
      ])
        expect((await app.get(path)).status, path).toBe(200);
      expect(await dataOf(await app.get(slots("2030-06-15")))).toEqual({ items: DAY_ONE });
      expect((await app.get(detail(SLOT.available.ref))).status).toBe(200);
      for (const path of [
        SALES,
        buckets("2030-07-01"),
        slots("2030-07-01"),
        buckets("2030-07-02"),
        slots("2030-07-02"),
        detail(ref(0x67)),
        detail(ref(0x68)),
      ])
        await expect503(app, path, "other day");
    });
  });

  it("the business date boundary: a Slot at JST 9999-12-31 23:00 is served on its day and listed as a sale date; one at JST 10000-01-01 00:00 exactly fails the guide and the day reads (observation 19)", async () => {
    await relaxed(async (ids) => {
      await insertKaraokeSlot(admin, {
        ref: ref(0x91),
        scopeId: ids.scopeB,
        configurationId: ids.configId,
        usageStart: "9999-12-31 23:00:00+09",
        usageEnd: "9999-12-31 23:15:00+09",
        cycleEnd: "9999-12-31 23:20:00+09",
      });
      const app = makeApp();
      const guide = (await dataOf(await app.get(SALES))) as { sale_dates: string[] };
      expect(guide.sale_dates).toEqual(["2030-06-15", "2030-06-16", "9999-12-31"]);
      expect(await dataOf(await app.get(buckets("9999-12-31")))).toEqual({
        items: [{ hour: 23, total_count: 1, available_count: 0 }],
      });
      await insertKaraokeSlot(admin, {
        ref: ref(0x92),
        scopeId: ids.scopeA,
        configurationId: ids.configId,
        usageStart: "10000-01-01 00:00:00+09",
        usageEnd: "10000-01-01 00:15:00+09",
        cycleEnd: "10000-01-01 00:20:00+09",
      });
      for (const path of [SALES, buckets("9999-12-31"), slots("2030-06-20"), detail(ref(0x92))])
        await expect503(app, path, "year 10000");
    });
  });
});

describe("TC-API-011-005 database failure (SPEC-110 §51, API-PUB-READ-006)", () => {
  async function closedPort(): Promise<number> {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return port;
  }

  it("an unreachable database is 503 DATABASE_TEMPORARY_FAILURE for all four Operations, never an empty list, available_count 0 or a 404", async () => {
    const pool = new Pool({
      host: "127.0.0.1",
      port: await closedPort(),
      user: "app_api_runtime",
      database: "synthetic",
      connectionTimeoutMillis: 500,
    });
    pool.on("error", () => undefined);
    try {
      const app = makeApp(pool);
      for (const path of [
        SALES,
        buckets("2030-06-15"),
        slots("2030-06-15"),
        detail(SLOT.available.ref),
      ]) {
        const res = await app.get(path);
        expect(res.status, path).toBe(503);
        const text = await res.text();
        expect(JSON.parse(text).error.code, path).toBe("DATABASE_TEMPORARY_FAILURE");
        expect(text, path).not.toContain("items");
        expect(text, path).not.toContain("available_count");
      }
    } finally {
      await pool.end();
    }
  });
});

describe("TC-API-011-005 independence of the public Operations (API-PUB-READ-006)", () => {
  it("a Karaoke read that fails with 503 leaves the Goods list and the Entry list at 200 and the other Karaoke reads that do not read the bad value unaffected", async () => {
    const restore = await relaxKaraokeConstraints(admin);
    try {
      await seed((await dbNow(admin)).getTime());
      await admin.query("UPDATE app.karaoke_slots SET state = 'PAUSED' WHERE public_ref = $1", [
        SLOT.later.ref,
      ]);
      const app = makeApp();
      expect((await app.get(SALES)).status).toBe(503);
      expect((await app.get(slots("2030-06-16"))).status).toBe(503);
      expect((await app.get(slots("2030-06-15"))).status).toBe(200);
      expect((await app.get("/api/v1/public/goods")).status).toBe(200);
      expect((await app.get("/api/v1/public/entry-offerings")).status).toBe(200);
      expect((await app.get("/api/v1/public/event")).status).toBe(200);
    } finally {
      await restore();
    }
  });
});
