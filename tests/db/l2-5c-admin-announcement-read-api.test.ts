// PR-L2-5c-1 C1 (TC-API-ADM-CNT-009-101 .. 103, TC-API-ADM-CNT-010-101 and 010-103, G3/G4 on a real PostgreSQL 17):
// API-ADM-CNT-009 (GET /api/v1/admin/announcements) and API-ADM-CNT-010 (GET /api/v1/admin/announcements/{announcement_ref}),
// SPEC-110 §46, §46.1, §48.3.10, §12, §41 API-ADM-READ-004, SPEC-100 §13.3 / DB-TIM-004, from an HTTP request to the database:
// createApp with the Announcement administration repository (createAnnouncementAdminRepository) on the app_api_runtime role
// (verified TLS), the in-memory rate limit and a synthetic list cursor key; the Principal source is a stub Administrator (the
// real Neon Auth is not under test; the Announcements it reads are real rows). The list's order is `published_at DESC NULLS
// FIRST, public_ref DESC`; `published_at` has microseconds and the wire shows milliseconds (§10), truncated. A row that does not
// match the response schema is a 500 for 010 and for the list that holds it, and two or more Events are a 500 for both; zero
// Events are an empty page and a 404. Rows that the API could never write are written by the setup identity. Needs
// TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them. Synthetic data only. Written before the
// repository, the routes and the schemas exist, so each case fails until PR-L2-5c-1 C3 / C4.
import { readFile } from "node:fs/promises";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../apps/api/src/api/app.ts";
import * as dbPackage from "../../packages/db/src/index.ts";
import {
  DETAIL_KEYS,
  ITEM_KEYS,
  PROFILE_REF,
  ref,
  rolePrincipal,
} from "../harness/api/announcement-rig.ts";
import { prepareFoundationDatabase } from "../harness/db/foundation.ts";
import {
  insertAnnouncement,
  insertEvent,
  resetPublicContent,
  type State,
  snapshot,
} from "../harness/db/public-content-rows.ts";
import { setUpdatedAtMicros } from "../harness/db/updated-at.ts";
import { syntheticCursorKey } from "../harness/pagination.ts";
import { createTestRateLimit, peer } from "../harness/rate-limit/api.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 60000 });

const WEB = "https://web.example.test";
const API = "https://api.example.test";
const GOOD = "e30.e30.c2ln";
const KEY = syntheticCursorKey(13, 1);
const EVENT_REF = ref(0xe01);
const OTHER_EVENT_REF = ref(0xe02);

let admin: Client;
let runtime: ReturnType<typeof dbPackage.createDatabase>;

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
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
  await resetPublicContent(admin);
});

/** createAnnouncementAdminRepository(pool) (PR-L2-5c-1 C3), read by name so that this file compiles before it exists. */
function repositoryFor(pool: Pool): unknown {
  const factory = (dbPackage as unknown as Record<string, unknown>)
    .createAnnouncementAdminRepository;
  if (typeof factory !== "function")
    throw new Error("@off-r39x/db does not export createAnnouncementAdminRepository yet");
  return factory(pool);
}

/** A fresh app (and so a fresh in-memory rate limit), signed in as an Administrator. */
function appFor() {
  const actor = rolePrincipal("admin");
  const trs = createTestRateLimit();
  const app = createApp({
    webOrigin: WEB,
    ready: async () => true,
    rateLimit: trs.rateLimit,
    auth: {
      verifier: { verify: async () => ({ subject: actor.profile?.authSubject ?? "" }) },
      store: { findByAuthSubject: async () => actor },
    },
    // Spread, so that this file compiles before AppDependencies carries the Announcement port (PR-L2-5c-1 C4).
    ...{
      announcementAdmin: repositoryFor(runtime.pool),
      capabilityDenials: dbPackage.createCapabilityDenialRepository(runtime.pool),
      listCursorKey: KEY,
    },
  } as unknown as Parameters<typeof createApp>[0]);
  const send = async (path: string): Promise<Response> =>
    app.request(`${API}${path}`, { headers: { Authorization: `Bearer ${GOOD}` } }, peer());
  return {
    list: (query = "") => send(`/api/v1/admin/announcements${query}`),
    get: (announcementRef: string) => send(`/api/v1/admin/announcements/${announcementRef}`),
  };
}
type App = ReturnType<typeof appFor>;

type Item = {
  announcement_ref: string;
  title: string;
  state: State;
  published_at: string | null;
  updated_at: string;
};
type Page = { items: Item[]; page: { next_cursor: string | null; has_more: boolean } };
const dataOf = async <T>(res: Response): Promise<T> => {
  expect(res.status).toBe(200);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  return ((await res.json()) as { data: T }).data;
};

/** Every page from the first, `limit` at a time, for the filter `filter` (`&state=...`). */
async function readAll(limit: number, filter = ""): Promise<Item[]> {
  const app: App = appFor();
  const items: Item[] = [];
  let query = `?limit=${limit}${filter}`;
  for (let guard = 0; guard < 50; guard++) {
    const page = await dataOf<Page>(await app.list(query));
    expect(page.items.length).toBeLessThanOrEqual(limit);
    expect(page.page.has_more).toBe(page.page.next_cursor !== null);
    items.push(...page.items);
    if (page.page.next_cursor === null) return items;
    query = `?limit=${limit}${filter}&cursor=${page.page.next_cursor}`;
  }
  throw new Error("the cursor never ended");
}

const expectIntegrityFailure = async (res: Response, label: string, absent: string[] = []) => {
  expect(res.status, label).toBe(500);
  const text = await res.text();
  const body = JSON.parse(text) as { data?: unknown; error: Record<string, unknown> };
  expect(body.error, label).toMatchObject({
    code: "INTERNAL_ERROR",
    retryable: false,
    details: null,
  });
  expect(body, label).not.toHaveProperty("data");
  for (const value of absent) expect(text, label).not.toContain(value);
};

/** What no read may change: every public row, the Audit Events and the Idempotency records. */
const stored = async () => ({
  rows: await snapshot(admin),
  audit: (await admin.query("SELECT count(*)::int AS n FROM app.audit_events")).rows[0].n as number,
  records: (await admin.query("SELECT count(*)::int AS n FROM app.idempotency_records")).rows[0]
    .n as number,
});

interface Seed {
  ref: string;
  state: State;
  publishedAt: string | null;
  updatedAt: string;
  title?: string;
  body?: string;
}
async function seed(eventId: string, rows: readonly Seed[]): Promise<void> {
  for (const row of rows) {
    await insertAnnouncement(admin, eventId, row);
    await setUpdatedAtMicros(admin, "app.announcements", row.ref, row.updatedAt);
  }
}

describe("TC-API-ADM-CNT-009-101 every Publication State, in published_at DESC NULLS FIRST then reference DESC order, page by page as the database holds it (API-ADM-CNT-009, API-QRY-002, API-QRY-004, API-ADM-READ-002, SPEC-110 §46.1 の9, §48.3.10)", () => {
  const UPDATED = "2026-11-10T00:00:00.654321Z";
  const UPDATED_WIRE = "2026-11-10T00:00:00.654Z";
  // [reference, state, published_at as stored, published_at on the wire], in the expected list order.
  const rows: [number, State, string | null, string | null][] = [
    [0xc03, "ARCHIVED", null, null],
    [0xc02, "DRAFT", null, null],
    [0xc01, "DRAFT", null, null],
    [0xc11, "PUBLISHED", "2026-11-05T00:00:00.000000Z", "2026-11-05T00:00:00.000Z"],
    // Brought back to DRAFT: it keeps its published_at and stands in the dated section.
    [0xc12, "DRAFT", "2026-11-04T00:00:00.500000Z", "2026-11-04T00:00:00.500Z"],
    // The same published_at to the microsecond: only the reference orders them.
    [0xc22, "ARCHIVED", "2026-11-03T00:00:00.123456Z", "2026-11-03T00:00:00.123Z"],
    [0xc21, "PUBLISHED", "2026-11-03T00:00:00.123456Z", "2026-11-03T00:00:00.123Z"],
    // The same millisecond, different microseconds: the later microsecond first although its reference is smaller.
    [0xc30, "PUBLISHED", "2026-11-02T00:00:00.000999Z", "2026-11-02T00:00:00.000Z"],
    [0xc31, "ARCHIVED", "2026-11-02T00:00:00.000001Z", "2026-11-02T00:00:00.000Z"],
    // Truncated, never rounded up to the next second.
    [0xc41, "ARCHIVED", "2026-11-01T00:00:00.999999Z", "2026-11-01T00:00:00.999Z"],
  ];
  const expected = (keep: (state: State) => boolean): Item[] =>
    rows
      .filter(([, state]) => keep(state))
      .map(([n, state, , wire]) => ({
        announcement_ref: ref(n),
        title: `Synthetic title ${ref(n).slice(-2)}`,
        state,
        published_at: wire,
        updated_at: UPDATED_WIRE,
      }));
  beforeEach(async () => {
    const eventId = await insertEvent(admin, { ref: EVENT_REF });
    // Inserted in neither the list order nor the reference order, so that only ORDER BY can make it.
    const shuffled = [...rows].sort(([a], [b]) => ((a * 7) % 11) - ((b * 7) % 11));
    await seed(
      eventId,
      shuffled.map(([n, state, publishedAt]) => ({
        ref: ref(n),
        state,
        publishedAt,
        updatedAt: UPDATED,
      })),
    );
  });

  it("TC-API-ADM-CNT-009-101 (a) one page holds every row with exactly five keys; walking 1, 2 and 3 at a time gives the same rows with none repeated or lost, across the NULL boundary, the equal instants and the microsecond neighbours", async () => {
    const before = await stored();
    const all = await readAll(100);
    expect(all).toEqual(expected(() => true));
    for (const item of all) expect(Object.keys(item).sort()).toEqual(ITEM_KEYS);
    for (const limit of [1, 2, 3])
      expect(await readAll(limit), `limit ${limit}`).toEqual(expected(() => true));
    expect(await stored()).toEqual(before);
  });

  it("TC-API-ADM-CNT-009-101 (b) the state filter narrows to that state, one row at a time too (the DRAFT walk crosses from NULL to a dated row)", async () => {
    for (const state of ["DRAFT", "PUBLISHED", "ARCHIVED"] as const)
      for (const limit of [1, 100])
        expect(await readAll(limit, `&state=${state}`), `${state} ${limit}`).toEqual(
          expected((candidate) => candidate === state),
        );
  });
});

describe("TC-API-ADM-CNT-009-102 the reads are of the single Event: none is an empty list and a 404, two or more are a 500 (API-ADM-CNT-009, API-ADM-CNT-010, API-ADM-READ-004, SPEC-110 §46.1 の9, API-PUB-READ-002)", () => {
  it("TC-API-ADM-CNT-009-102 (a) with no Event the list is { items: [] } and a detail is 404 RESOURCE_NOT_FOUND; with one Event and no Announcement the same", async () => {
    for (const events of [0, 1]) {
      await resetPublicContent(admin);
      if (events === 1) await insertEvent(admin, { ref: EVENT_REF });
      const app = appFor();
      for (const query of ["", "?state=DRAFT"])
        expect(await dataOf<Page>(await app.list(query)), `${events} ${query}`).toEqual({
          items: [],
          page: { next_cursor: null, has_more: false },
        });
      const missing = await app.get(ref(0xc01));
      expect(missing.status, `${events}`).toBe(404);
      expect(((await missing.json()) as { error: { code: string } }).error.code).toBe(
        "RESOURCE_NOT_FOUND",
      );
    }
  });

  it("TC-API-ADM-CNT-009-102 (b) with two Events the list (every filter, one that matches no row included) and every detail are 500 INTERNAL_ERROR, and nothing is written", async () => {
    const first = await insertEvent(admin, { ref: EVENT_REF });
    const second = await insertEvent(admin, { ref: OTHER_EVENT_REF });
    const updatedAt = "2026-11-10T00:00:00.000000Z";
    await seed(first, [{ ref: ref(0xc01), state: "DRAFT", publishedAt: null, updatedAt }]);
    await seed(second, [{ ref: ref(0xc02), state: "DRAFT", publishedAt: null, updatedAt }]);
    const before = await stored();
    const app = appFor();
    for (const query of ["", "?state=DRAFT", "?state=ARCHIVED", "?limit=1"])
      await expectIntegrityFailure(await app.list(query), query, ["Synthetic title"]);
    for (const n of [0xc01, 0xc02, 0xcff])
      await expectIntegrityFailure(await app.get(ref(n)), `${n}`, ["Synthetic title"]);
    expect(await stored()).toEqual(before);
  });
});

describe("TC-API-ADM-CNT-009-103 a stored row the response schema refuses is a 500 for the list that holds it and for its detail, read from the real database (API-ADM-READ-004, UCR-110-031, SPEC-110 §10)", () => {
  const BC = "0044-03-15 12:00:00+00 BC";
  const GOOD_ROWS: Seed[] = [
    {
      ref: ref(0xc01),
      state: "DRAFT",
      publishedAt: null,
      updatedAt: "2026-11-10T00:00:00.000000Z",
    },
    {
      ref: ref(0xc02),
      state: "PUBLISHED",
      publishedAt: "2026-11-05T00:00:00.000000Z",
      updatedAt: "2026-11-10T00:00:00.000000Z",
    },
    {
      ref: ref(0xc03),
      state: "ARCHIVED",
      publishedAt: "2026-11-04T00:00:00.000000Z",
      updatedAt: "2026-11-10T00:00:00.000000Z",
    },
  ];
  const BAD_TITLE = "synthetic-bad-row-title";
  const BAD_BODY = "synthetic-bad-row-body";
  // [label, reference, state, published_at]. A null-capable published_at must not turn +-infinity into null, and a BC
  // instant must not become a four-digit AD year (timestampWireSql).
  const cases: [string, string, State, string | null][] = [
    ["year 10000", ref(0xcb1), "ARCHIVED", "10000-01-01 00:00:00+00"],
    ["infinity PUBLISHED", ref(0xcb2), "PUBLISHED", "infinity"],
    ["infinity DRAFT", ref(0xcb3), "DRAFT", "infinity"],
    ["-infinity DRAFT", ref(0xcb4), "DRAFT", "-infinity"],
    ["-infinity ARCHIVED", ref(0xcb5), "ARCHIVED", "-infinity"],
    ["BC PUBLISHED", ref(0xcb6), "PUBLISHED", BC],
    ["BC DRAFT", ref(0xcb7), "DRAFT", BC],
    ["PUBLISHED with no published_at", ref(0xcb8), "PUBLISHED", null],
    // The path parameter refuses these references (400), so only the list reaches them.
    ["nil reference", "00000000-0000-0000-0000-000000000000", "DRAFT", null],
    ["max reference", "ffffffff-ffff-ffff-ffff-ffffffffffff", "ARCHIVED", null],
    ["version 0 reference", "00000000-0000-0000-8000-000000000abc", "DRAFT", null],
  ];

  it.each(cases)(
    "TC-API-ADM-CNT-009-103 %s: the list is 500 when the row is in the filter and 200 when it is not, its detail is 500 and every other detail 200, and nothing changes",
    async (label, badRef, badState, publishedAt) => {
      const eventId = await insertEvent(admin, { ref: EVENT_REF });
      await seed(eventId, GOOD_ROWS);
      await insertAnnouncement(admin, eventId, {
        ref: badRef,
        state: badState,
        publishedAt,
        title: BAD_TITLE,
        body: BAD_BODY,
      });
      const before = await stored();
      const absent = [BAD_TITLE, BAD_BODY];
      const app = appFor();
      await expectIntegrityFailure(await app.list(), label, absent);
      await expectIntegrityFailure(await app.list(`?state=${badState}`), label, absent);
      for (const good of GOOD_ROWS) {
        if (good.state !== badState) {
          const page = await dataOf<Page>(await app.list(`?state=${good.state}`));
          expect(
            page.items.map((item) => item.announcement_ref),
            `${label} ${good.state}`,
          ).toEqual([good.ref]);
        }
        expect((await app.get(good.ref)).status, `${label} ${good.ref}`).toBe(200);
      }
      if (!label.endsWith("reference"))
        await expectIntegrityFailure(await app.get(badRef), label, absent);
      expect(await stored()).toEqual(before);
    },
  );

  // PR #193 review: the list reads `limit + 1` rows, and API-ADM-READ-004 item 1 covers every row read, the look-ahead one too.
  const lookAhead: [string, State, string | null][] = [
    ["PUBLISHED with no published_at", "PUBLISHED", null],
    ["published_at infinity", "PUBLISHED", "infinity"],
    ["published_at in year 10000", "ARCHIVED", "10000-01-01 00:00:00+00"],
  ];

  it.each(lookAhead)(
    "TC-API-ADM-CNT-009-103 (d) %s: the list is 500 when that row is only the look-ahead row of the page, and 200 when the page does not read it",
    async (label, badState, publishedAt) => {
      const eventId = await insertEvent(admin, { ref: EVENT_REF });
      // Never published rows come first (NULLS FIRST), the larger reference first; the refused row is after them.
      const good = (n: number): Seed => ({
        ref: ref(n),
        state: "DRAFT",
        publishedAt: null,
        updatedAt: "2026-11-10T00:00:00.000000Z",
      });
      await seed(eventId, [good(0xc09)]);
      await insertAnnouncement(admin, eventId, {
        ref: ref(0xc05),
        state: badState,
        publishedAt,
        title: BAD_TITLE,
        body: BAD_BODY,
      });
      const absent = [BAD_TITLE, BAD_BODY, "Synthetic title", ref(0xc09), ref(0xc05)];
      const app = appFor();
      const two = await stored();
      // limit 2 returns the row; limit 1 only looks ahead at it.
      await expectIntegrityFailure(await app.list("?limit=2"), `${label} limit 2`, absent);
      await expectIntegrityFailure(await app.list("?limit=1"), `${label} limit 1`, absent);
      expect(await stored()).toEqual(two);

      // One more good row before it: limit 1 reads two good rows and never the refused one (the control).
      await seed(eventId, [good(0xc08)]);
      const three = await stored();
      const page = await dataOf<Page>(await app.list("?limit=1"));
      expect(
        page.items.map((item) => item.announcement_ref),
        label,
      ).toEqual([ref(0xc09)]);
      expect(page.page.has_more, label).toBe(true);
      await expectIntegrityFailure(await app.list("?limit=2"), `${label} third row`, absent);
      expect(await stored()).toEqual(three);
    },
  );
});

describe("TC-API-ADM-CNT-010-101 the detail of an unpublished Announcement shows its body as stored, and reading writes nothing (API-ADM-CNT-010, ADM-CNT-003, API-ADM-READ-002)", () => {
  it("TC-API-ADM-CNT-010-101 a DRAFT, a PUBLISHED and an ARCHIVED detail are 200 with six keys; markup in the body is returned as the same string; the rows, the Audit Events and the records are unchanged", async () => {
    const eventId = await insertEvent(admin, { ref: EVENT_REF });
    const body =
      '<script>alert("synthetic")</script>\n<img src=x onerror="alert(1)">\n**bold** [link](https://example.com/a)';
    const title = "<b>synthetic-announcement-0001</b> & more";
    const rows = (["DRAFT", "PUBLISHED", "ARCHIVED"] as const).map(
      (state, index): Seed => ({
        ref: ref(0xc01 + index),
        state,
        publishedAt: state === "DRAFT" ? null : "2026-11-05T00:00:00.250999Z",
        updatedAt: "2026-11-10T00:00:00.999999Z",
        title,
        body,
      }),
    );
    await seed(eventId, rows);
    const before = await stored();
    const app = appFor();
    for (const row of rows) {
      const data = await dataOf<Record<string, unknown>>(await app.get(row.ref));
      expect(Object.keys(data).sort()).toEqual(DETAIL_KEYS);
      expect(data).toEqual({
        announcement_ref: row.ref,
        title,
        body,
        state: row.state,
        published_at: row.publishedAt === null ? null : "2026-11-05T00:00:00.250Z",
        updated_at: "2026-11-10T00:00:00.999Z",
      });
    }
    // The stub Principal is the only identity involved: its Profile never appears in an answer.
    expect(JSON.stringify(await (await app.get(ref(0xc01))).json())).not.toContain(PROFILE_REF);
    expect((await app.get(ref(0xcff))).status).toBe(404);
    expect(await stored()).toEqual(before);
  });
});

describe("TC-API-ADM-CNT-010-103 a row that breaks the write rules but has the right shape is returned as stored (API-ADM-READ-004, DB-TIM-004, SPEC-110 §46.1 の7)", () => {
  it("TC-API-ADM-CNT-010-103 a title of 201 code points, an empty title, a body with Cc characters or longer than 10000, surrounding spaces and microsecond instants are 200 from the list and the detail, untrimmed and truncated to the millisecond", async () => {
    const eventId = await insertEvent(admin, { ref: EVENT_REF });
    const values: [number, string, string][] = [
      [0xc01, "a".repeat(201), "synthetic body"],
      [0xc02, "", ""],
      [0xc03, "synthetic-control", "line one\r\n\tindented\u0001\u007f"],
      [0xc04, "  synthetic-padded  ", "  synthetic body with spaces  \n"],
      [0xc05, "synthetic-long", "b".repeat(10001)],
    ];
    await seed(
      eventId,
      values.map(([n, title, body]) => ({
        ref: ref(n),
        state: "PUBLISHED",
        publishedAt: `2026-11-0${n - 0xc00}T00:00:00.123999Z`,
        updatedAt: "2026-11-10T00:00:00.456999Z",
        title,
        body,
      })),
    );
    const before = await stored();
    const app = appFor();
    const page = await dataOf<Page>(await app.list());
    expect(page.items).toEqual(
      [...values].reverse().map(([n, title]) => ({
        announcement_ref: ref(n),
        title,
        state: "PUBLISHED",
        published_at: `2026-11-0${n - 0xc00}T00:00:00.123Z`,
        updated_at: "2026-11-10T00:00:00.456Z",
      })),
    );
    for (const [n, title, body] of values) {
      const data = await dataOf<Record<string, unknown>>(await app.get(ref(n)));
      expect(data, `${n}`).toEqual({
        announcement_ref: ref(n),
        title,
        body,
        state: "PUBLISHED",
        published_at: `2026-11-0${n - 0xc00}T00:00:00.123Z`,
        updated_at: "2026-11-10T00:00:00.456Z",
      });
    }
    expect(await stored()).toEqual(before);
  });
});
