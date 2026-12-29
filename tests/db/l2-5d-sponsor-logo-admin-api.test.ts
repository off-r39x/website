// PR-L2-5d-1 C1 (TC-API-006-501, G3/G4 on a real PostgreSQL 17): API-ADM-CNT-017 (GET /api/v1/admin/sponsor-logos) and
// API-ADM-CNT-018 (GET /api/v1/admin/sponsor-logos/{logo_ref}), SPEC-110 §47.1, §48.3.13, §12, §51, as in
// tests/db/l2-4a-role-assignment-list-api.test.ts: createApp with the Sponsor Logo repository on the app_api_runtime role
// (verified TLS), the in-memory rate limit and a synthetic list cursor key; the Principal source is a stub that names a real
// Business Profile as an Administrator (the real Neon Auth is not under test; the Logos it reads are real rows). The runtime
// role holds SELECT, INSERT and UPDATE on sponsor_logos and SELECT on events (migration 0003, SPEC-180 22.2); the two reads only
// SELECT, no admin pool is used in the reads, and (j) asserts the privileges with has_table_privilege (no DELETE: there is no hard
// delete). The list's order is `sort_order ASC, public_ref ASC` (§48.3.13) over the Logos of the Event; `sort_order` is an
// integer 0..2147483647 and the wire shows milliseconds (§10) of a microsecond column, truncated. The Operations show every
// Publication State (API-ADM-READ-002). A row that does not match the response schema (a URL outside the SEC-WEB-026 shape, a
// PUBLISHED row without published_at, a time outside the years 0001-9999 or infinite) is a 500 for 018 and for the list that holds
// it, and two Events are a 500 for both (API-ADM-READ-004, plan v1.4 / v1.5); zero Events are an empty page. Needs TEST_DATABASE_URL and
// TEST_DATABASE_CA; it fails (it does not skip) without them. Synthetic data only. Written before the repository, the routes
// and the schemas exist, so each case fails until PR-L2-5d-1 C3 / C4.
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../../apps/api/src/api/app.ts";
import type { PrincipalRecord } from "../../packages/auth/src/index.ts";
import * as dbPackage from "../../packages/db/src/index.ts";
import { issueLogoCursor } from "../harness/api/sponsor-logo-admin-rig.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { failingStatement, sqlstateError } from "../harness/db/owner-order-faults.ts";
import { insertEvent, resetPublicContent } from "../harness/db/public-content-rows.ts";
import { fingerprintAllTables } from "../harness/db/purchase-eligibility-rows.ts";
import {
  giveRole,
  resetRoleWorld,
  roleAuditRows,
  type SeededProfile,
  seedMember,
} from "../harness/db/role-assignment-fixtures.ts";
import {
  expectedLogoOrder,
  readSideCounts,
  type StoredLogo,
  seedLogo,
  storedLogos,
  wireLogo,
} from "../harness/db/sponsor-logo-admin-fixtures.ts";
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
const ref = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const EVENT_REF = ref(0xe01);

let admin: Client;
let ca: string;
let runtime: ReturnType<typeof dbPackage.createDatabase>;

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  await installSyntheticDirectory(admin);
  ca = await readFile(caPath as string, "utf8");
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

/** The Sponsor Logo repository on `pool` (createSponsorLogoAdminRepository(pool), PR-L2-5d-1 C3). */
const repositoryFor = (pool: Pool) => dbPackage.createSponsorLogoAdminRepository(pool);

const principalOf = (profile: SeededProfile, roles: string[]): PrincipalRecord => ({
  directory: { authSubject: profile.authSubject, emailVerified: true },
  profile: { id: "1", publicRef: profile.ref, authSubject: profile.authSubject },
  roles,
});

/** A fresh app (and so a fresh in-memory rate limit) on the given pool, signed in as `actor` with the given Roles. */
function appFor(
  actor: SeededProfile,
  pool: Pool = runtime.pool,
  roles: string[] = ["ADMINISTRATOR"],
) {
  const trs = createTestRateLimit();
  const app = createApp({
    webOrigin: WEB,
    ready: async () => true,
    rateLimit: trs.rateLimit,
    auth: {
      verifier: { verify: async () => ({ subject: actor.authSubject }) },
      store: { findByAuthSubject: async () => principalOf(actor, roles) },
    },
    // The Capability denial Audit is the shared repository of PR-L2-5-0 (SPEC-160 §36.3), not a Sponsor Logo function.
    capabilityDenials: dbPackage.createCapabilityDenialRepository(pool),
    sponsorLogos: repositoryFor(pool),
    listCursorKey: KEY,
  });
  const send = (path: string) =>
    app.request(`${API}${path}`, { headers: { Authorization: `Bearer ${GOOD}` } }, peer());
  return {
    list: (query = "") => send(`/api/v1/admin/sponsor-logos${query}`),
    get: (logoRef: string, query = "") => send(`/api/v1/admin/sponsor-logos/${logoRef}${query}`),
  };
}
type App = ReturnType<typeof appFor>;

type Item = ReturnType<typeof wireLogo>;
type Page = { items: Item[]; page: { next_cursor: string | null; has_more: boolean } };
// A 200 is asserted first, so that a failure reads "expected 500 to be 200" and not a TypeError on a missing body.
const pageOf = async (res: Response): Promise<Page> => {
  expect(res.status).toBe(200);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  return ((await res.json()) as { data: Page }).data;
};
const errorOf = async (res: Response) =>
  ((await res.json()) as { error: { code: string; retryable: boolean; details: unknown } }).error;

/** Every page from the first, `limit` at a time, for the filter `filter` (`&state=...`); each page's size and the continuation are asserted. */
async function readAll(app: App, limit: number, filter = ""): Promise<Page[]> {
  const pages: Page[] = [];
  let query = `?limit=${limit}${filter}`;
  for (let guard = 0; guard < 50; guard++) {
    const page = await pageOf(await app.list(query));
    pages.push(page);
    expect(page.items.length).toBeLessThanOrEqual(limit);
    expect(page.page.has_more).toBe(page.page.next_cursor !== null);
    if (page.page.next_cursor === null) return pages;
    query = `?limit=${limit}${filter}&cursor=${page.page.next_cursor}`;
  }
  throw new Error("the cursor never ended");
}
const refsOf = (pages: Page[]): string[] =>
  pages.flatMap((page) => page.items.map((item) => item.logo_ref));

const LEGACY_IMAGE = "http://legacy.example.com/old.png";
const QUERY_LINK = "https://www.example.com/a?utm=1";
const LONG_IMAGE = `https://logos.example.com/${"a".repeat(2022)}`;

/**
 * API-ADM-READ-004 (SPEC-110 v2.33.0): a stored value that fails the response schema, or two Events, is a 500 INTERNAL_ERROR
 * (retryable false, details null, no data, Cache-Control no-store) and none of `absent` is in the body.
 */
const expectStoredValueInvalid = async (res: Response, absent: string[] = []) => {
  expect(res.status).toBe(500);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  const text = await res.text();
  const body = JSON.parse(text) as {
    data?: unknown;
    error: { code: string; retryable: boolean; details: unknown };
  };
  expect(body).not.toHaveProperty("data");
  expect(body.error.code).toBe("INTERNAL_ERROR");
  expect(body.error.retryable).toBe(false);
  expect(body.error.details).toBeNull();
  for (const value of absent) expect(text).not.toContain(value);
  expect(text).not.toContain(LEGACY_IMAGE);
  expect(text).not.toContain(QUERY_LINK);
};

describe("TC-API-006-501 the Sponsor Logos of the Event, every Publication State, in sort_order then reference order, page by page, as the database holds them (API-ADM-CNT-017, API-ADM-CNT-018, API-ADM-READ-002, API-QRY-002, API-QRY-004, API-QRY-005, OBS-AUD-013)", () => {
  let actor: SeededProfile;
  let stored: StoredLogo[];
  let order: StoredLogo[];

  beforeAll(async () => {
    await resetPublicContent(admin);
    await resetRoleWorld(admin);
    actor = await seedMember(admin);
    await giveRole(admin, actor, "ADMINISTRATOR");
    const eventId = await insertEvent(admin, { ref: EVENT_REF });
    // Inserted in an order that is neither the sort order nor the reference order, so that only ORDER BY can make it.
    const seeds: Parameters<typeof seedLogo>[2][] = [
      { ref: ref(0xa06), sortOrder: 2147483647, state: "DRAFT" },
      { ref: ref(0xa04), sortOrder: 10, state: "ARCHIVED" },
      { ref: ref(0xa01), sortOrder: 0, state: "DRAFT" },
      { ref: ref(0xa07), sortOrder: 30, state: "ARCHIVED" },
      // Written at the microsecond: the wire shows .123 for both (truncated, never rounded to .124 or .457).
      {
        ref: ref(0xa03),
        sortOrder: 10,
        state: "DRAFT",
        // A DRAFT that was published once and brought back keeps its published_at (plan G-d-9).
        publishedAt: "2026-11-03T00:00:00.456999Z",
        createdAt: "2026-11-01T00:00:00.123999Z",
        updatedAt: "2026-11-02T00:00:00.123999Z",
      },
      { ref: ref(0xa05), sortOrder: 20, state: "PUBLISHED" },
      { ref: ref(0xa02), sortOrder: 10, state: "PUBLISHED", linkUrl: null },
      // A Japanese name and one at the longest URL (v1.4: a row whose URL is not the SEC-WEB-026 shape is a 500 and is not
      // part of this shared data; TC-API-006-501 (c2) inserts and removes such rows itself).
      {
        ref: ref(0xa08),
        sortOrder: 40,
        state: "DRAFT",
        imageUrl: "https://logos.example.com/old.png",
        linkUrl: "https://www.example.com/old",
        displayName: "合成スポンサー 旧",
      },
      { ref: ref(0xa09), sortOrder: 50, state: "DRAFT", imageUrl: LONG_IMAGE },
    ];
    for (const seed of seeds) await seedLogo(admin, eventId, seed);
    stored = await storedLogos(admin);
    order = expectedLogoOrder(stored);
  });

  it("TC-API-006-501 (a) an Administrator pages through the list two at a time: no page is longer than two, only the last has has_more false and next_cursor null, every Logo comes exactly once, DRAFT, PUBLISHED and ARCHIVED alike, in `sort_order ASC, public_ref ASC` order (a tie of three Logos at sort_order 10 and the extremes 0 and 2147483647 included), and every item equals what the database holds key by key", async () => {
    expect(stored).toHaveLength(9);
    expect(new Set(stored.map((row) => row.state))).toEqual(
      new Set(["DRAFT", "PUBLISHED", "ARCHIVED"]),
    );
    const pages = await readAll(appFor(actor), 2);
    expect(pages).toHaveLength(5);
    expect(refsOf(pages)).toEqual(order.map((row) => row.ref));
    expect(pages.flatMap((page) => page.items)).toEqual(order.map(wireLogo));
    expect(pages.slice(0, -1).every((page) => page.items.length === 2)).toBe(true);
    expect(pages.at(-1)?.page).toEqual({ next_cursor: null, has_more: false });
  });

  it("TC-API-006-501 (a2) a walk one at a time and three at a time gives the same rows in the same order, a page boundary between two Logos of the same sort_order loses and repeats nothing, and one page of 100 and one of the default size hold the same rows", async () => {
    for (const limit of [1, 3])
      expect(refsOf(await readAll(appFor(actor), limit))).toEqual(order.map((row) => row.ref));
    const all = await pageOf(await appFor(actor).list("?limit=100"));
    expect(all.items.map((item) => item.logo_ref)).toEqual(order.map((row) => row.ref));
    expect(all.page).toEqual({ next_cursor: null, has_more: false });
    const dflt = await pageOf(await appFor(actor).list());
    expect(dflt.items).toEqual(all.items);
  });

  it("TC-API-006-501 (b) the state filter returns exactly the rows the database holds in that state (DRAFT and ARCHIVED included: they are read here only), also paged one at a time, and a cursor of a filtered page is 400 VALIDATION_FAILED (details null, no data) for another state and for none", async () => {
    for (const state of ["DRAFT", "PUBLISHED", "ARCHIVED"] as const) {
      const expected = order.filter((row) => row.state === state);
      expect(expected.length, state).toBeGreaterThan(0);
      const app = appFor(actor);
      const pages = await readAll(app, 1, `&state=${state}`);
      expect(refsOf(pages), state).toEqual(expected.map((row) => row.ref));
      const whole = await pageOf(await app.list(`?state=${state}&limit=100`));
      expect(whole.items, state).toEqual(expected.map(wireLogo));
      const token = (await pageOf(await app.list(`?state=${state}&limit=1`))).page
        .next_cursor as string;
      for (const other of [
        "",
        ...["DRAFT", "PUBLISHED", "ARCHIVED"].filter((s) => s !== state).map((s) => `state=${s}&`),
      ]) {
        const res = await app.list(`?${other}cursor=${token}`);
        expect(res.status, `${state} -> ${other}`).toBe(400);
        expect(await errorOf(res)).toMatchObject({ code: "VALIDATION_FAILED", details: null });
      }
    }
  });

  it("TC-API-006-501 (c) 018 shows every key of every Logo as the database holds it, in any state: milliseconds truncated from the microseconds (.123999 is .123), published_at null for a DRAFT never published and kept for a DRAFT that was published once, link_url null for no link; an upper-case reference is the same Logo", async () => {
    const app = appFor(actor);
    for (const row of stored) {
      const res = await app.get(row.ref);
      expect(res.status, row.ref).toBe(200);
      expect(res.headers.get("Cache-Control"), row.ref).toBe("no-store");
      const body = (await res.json()) as { data: unknown };
      expect(body.data, row.ref).toEqual(wireLogo(row));
    }
    const micro = stored.find((row) => row.ref === ref(0xa03));
    expect(micro).toMatchObject({
      createdAt: "2026-11-01T00:00:00.123Z",
      updatedAt: "2026-11-02T00:00:00.123Z",
      updatedAtMicro: "2026-11-02T00:00:00.123999Z",
      publishedAt: "2026-11-03T00:00:00.456Z",
      state: "DRAFT",
    });
    const upper = await app.get(ref(0xa05).toUpperCase());
    expect(upper.status).toBe(200);
    expect(((await upper.json()) as { data: Item }).data.logo_ref).toBe(ref(0xa05));
    const noLink = stored.find((row) => row.ref === ref(0xa02));
    expect(noLink?.linkUrl).toBeNull();
  });

  it("TC-API-006-501 (c2) (v1.4) a Logo the public read refuses (an http image, a link with a query) is a 500 for 018 and for the list that holds it, with no sibling sent and no row, updated_at, Audit or record changed; a Logo with a 2048 character https image URL is shown as stored by 017 and 018 (API-ADM-READ-004 1)", async () => {
    const app = appFor(actor);
    const long = await app.get(ref(0xa09));
    expect(long.status).toBe(200);
    expect(((await long.json()) as { data: Item }).data.image_url).toBe(LONG_IMAGE);
    const all = await pageOf(await app.list("?limit=100"));
    expect(all.items.find((item) => item.logo_ref === ref(0xa09))?.image_url).toBe(LONG_IMAGE);
    expect(all.items.find((item) => item.logo_ref === ref(0xa08))?.display_name).toBe(
      "合成スポンサー 旧",
    );

    const eventId = (await admin.query("SELECT id::text AS id FROM app.events")).rows[0].id;
    const bad = ref(0xa0c);
    for (const seed of [
      { imageUrl: LEGACY_IMAGE },
      { linkUrl: QUERY_LINK },
      { imageUrl: "https://192.0.2.1/a.png" },
    ]) {
      await seedLogo(admin, eventId, { ref: bad, sortOrder: 60, state: "DRAFT", ...seed });
      try {
        const before = await fingerprintAllTables(admin);
        const counts = await readSideCounts(admin);
        await expectStoredValueInvalid(await app.get(bad), [bad]);
        await expectStoredValueInvalid(await app.list("?limit=100"), [ref(0xa01), ref(0xa05)]);
        await expectStoredValueInvalid(await app.list("?state=DRAFT&limit=100"), [ref(0xa01)]);
        // A sibling that is itself valid is still readable by its reference.
        expect((await app.get(ref(0xa01))).status).toBe(200);
        expect(await fingerprintAllTables(admin)).toEqual(before);
        expect(await readSideCounts(admin)).toEqual(counts);
        expect(await roleAuditRows(admin, ["API-ADM-CNT-017", "API-ADM-CNT-018"])).toEqual([]);
      } finally {
        await admin.query("DELETE FROM app.sponsor_logos WHERE public_ref = $1::uuid", [bad]);
      }
    }
  });

  it("TC-API-006-501 (c3) (v1.6) the row read only to know there is a next page is checked too: with a Logo the public read refuses right after the eighth, a page of eight (which holds only valid Logos) is a 500 with no data and nothing changed, a page of seven is a 200 whose next page is the 500, and the detail of a valid Logo is still a 200 (API-ADM-READ-004 1: every row read)", async () => {
    const app = appFor(actor);
    const eventId = (await admin.query("SELECT id::text AS id FROM app.events")).rows[0].id;
    const bad = ref(0xa0c);
    for (const seed of [{ imageUrl: LEGACY_IMAGE }, { linkUrl: QUERY_LINK }]) {
      // sort_order 60: after the eight Logos of sort_order 0..50 and before the one of 2147483647.
      await seedLogo(admin, eventId, { ref: bad, sortOrder: 60, state: "DRAFT", ...seed });
      try {
        const before = await fingerprintAllTables(admin);
        const counts = await readSideCounts(admin);
        await expectStoredValueInvalid(await app.list("?limit=8"), [ref(0xa01), ref(0xa09)]);
        const seven = await pageOf(await app.list("?limit=7"));
        expect(seven.items).toHaveLength(7);
        expect(seven.page.has_more).toBe(true);
        expect(seven.page.next_cursor).not.toBeNull();
        await expectStoredValueInvalid(
          await app.list(`?limit=7&cursor=${encodeURIComponent(seven.page.next_cursor ?? "")}`),
          [ref(0xa09)],
        );
        expect((await app.get(ref(0xa09))).status).toBe(200);
        expect(await fingerprintAllTables(admin)).toEqual(before);
        expect(await readSideCounts(admin)).toEqual(counts);
        expect(await roleAuditRows(admin, ["API-ADM-CNT-017", "API-ADM-CNT-018"])).toEqual([]);
      } finally {
        await admin.query("DELETE FROM app.sponsor_logos WHERE public_ref = $1::uuid", [bad]);
      }
    }
  });

  it("TC-API-006-501 (c4) (v1.6) spaces stored around a URL are a write rule, not a read rule: a Logo whose image_url ends with a space and whose link_url starts with an ideographic space is shown by 018 and by the list as stored, and one with a tab after the image_url (a control character) is a 500 (API-ADM-READ-004 1)", async () => {
    const app = appFor(actor);
    const eventId = (await admin.query("SELECT id::text AS id FROM app.events")).rows[0].id;
    const spaced = ref(0xa0c);
    const imageUrl = "https://logos.example.com/spaced.png ";
    const linkUrl = "\u3000https://www.example.com/spaced";
    await seedLogo(admin, eventId, {
      ref: spaced,
      sortOrder: 60,
      state: "DRAFT",
      imageUrl,
      linkUrl,
    });
    try {
      const one = await app.get(spaced);
      expect(one.status).toBe(200);
      const item = ((await one.json()) as { data: Item }).data;
      expect([item.image_url, item.link_url]).toEqual([imageUrl, linkUrl]);
      const all = await pageOf(await app.list("?limit=100"));
      const listed = all.items.find((candidate) => candidate.logo_ref === spaced);
      expect([listed?.image_url, listed?.link_url]).toEqual([imageUrl, linkUrl]);
      await admin.query("UPDATE app.sponsor_logos SET image_url = $2 WHERE public_ref = $1::uuid", [
        spaced,
        "https://logos.example.com/spaced.png\u0009",
      ]);
      await expectStoredValueInvalid(await app.get(spaced), [spaced]);
      await expectStoredValueInvalid(await app.list("?limit=100"), [ref(0xa01)]);
    } finally {
      await admin.query("DELETE FROM app.sponsor_logos WHERE public_ref = $1::uuid", [spaced]);
    }
  });

  // API-ADM-READ-004 1, DB-TIM-004: a stored time is finite and in the years 0001-9999. No CHECK holds that, so the setup identity
  // can write it. storedLogos() is not used while such a row exists (its plain to_char would misread it too).
  const OUT_OF_RANGE: [string, { createdAt?: string; updatedAt?: string; publishedAt?: string }][] =
    [
      ["created_at 0044-03-15 12:00:00+00 BC", { createdAt: "0044-03-15 12:00:00+00 BC" }],
      ["updated_at infinity", { updatedAt: "infinity" }],
      ["updated_at -infinity", { updatedAt: "-infinity" }],
      ["published_at infinity on a DRAFT (not to be shown as null)", { publishedAt: "infinity" }],
      ["created_at 10000-01-01 00:00:00+00", { createdAt: "10000-01-01 00:00:00+00" }],
    ];
  for (const [label, times] of OUT_OF_RANGE)
    it(`TC-API-006-501 (m) a Logo with ${label} is a 500 for 018 and for the list that holds it with the valid Logos, with no data and no row, updated_at, Audit or record changed (API-ADM-READ-004 1, DB-TIM-004)`, async () => {
      const app = appFor(actor);
      const eventId = (await admin.query("SELECT id::text AS id FROM app.events")).rows[0]
        .id as string;
      const bad = ref(0xa0d);
      await seedLogo(admin, eventId, { ref: bad, sortOrder: 60, state: "DRAFT", ...times });
      try {
        const before = await fingerprintAllTables(admin);
        const counts = await readSideCounts(admin);
        await expectStoredValueInvalid(await app.get(bad), [bad, "out-of-range"]);
        await expectStoredValueInvalid(await app.list("?limit=100"), [
          ref(0xa01),
          ref(0xa05),
          bad,
          "out-of-range",
        ]);
        expect((await app.get(ref(0xa01))).status).toBe(200);
        expect(await fingerprintAllTables(admin)).toEqual(before);
        expect(await readSideCounts(admin)).toEqual(counts);
        expect(await roleAuditRows(admin, ["API-ADM-CNT-017", "API-ADM-CNT-018"])).toEqual([]);
      } finally {
        await admin.query("DELETE FROM app.sponsor_logos WHERE public_ref = $1::uuid", [bad]);
      }
    });

  const BOUNDARIES: [string, string][] = [
    ["0001-01-01 00:00:00+00", "0001-01-01T00:00:00.000Z"],
    ["9999-12-31 23:59:59.999+00", "9999-12-31T23:59:59.999Z"],
  ];
  for (const [instant, wire] of BOUNDARIES)
    it(`TC-API-006-501 (m) a Logo whose published_at, created_at and updated_at are ${instant} is shown by 018 and by the list as ${wire}, with nothing changed (API-ADM-READ-004 1, DB-TIM-004)`, async () => {
      const app = appFor(actor);
      const eventId = (await admin.query("SELECT id::text AS id FROM app.events")).rows[0]
        .id as string;
      const edge = ref(0xa0e);
      await seedLogo(admin, eventId, {
        ref: edge,
        sortOrder: 60,
        state: "DRAFT",
        publishedAt: instant,
        createdAt: instant,
        updatedAt: instant,
      });
      try {
        const before = await fingerprintAllTables(admin);
        const times = { published_at: wire, created_at: wire, updated_at: wire };
        const res = await app.get(edge);
        expect(res.status).toBe(200);
        expect(((await res.json()) as { data: Item }).data).toMatchObject({
          logo_ref: edge,
          ...times,
        });
        const all = await pageOf(await app.list("?limit=100"));
        expect(all.items.find((item) => item.logo_ref === edge)).toMatchObject(times);
        expect(await fingerprintAllTables(admin)).toEqual(before);
      } finally {
        await admin.query("DELETE FROM app.sponsor_logos WHERE public_ref = $1::uuid", [edge]);
      }
    });

  it("TC-API-006-501 (d) an unknown reference is 404 RESOURCE_NOT_FOUND (details null, no data, not an empty 200), a reference of another shape is 400, and 018 with a query is 400, each without changing a row", async () => {
    const before = await fingerprintAllTables(admin);
    const app = appFor(actor);
    const missing = await app.get(ref(0xaff));
    expect(missing.status).toBe(404);
    const body = (await missing.json()) as { data?: unknown; error: Record<string, unknown> };
    expect(body.error).toMatchObject({ code: "RESOURCE_NOT_FOUND", details: null });
    expect(body).not.toHaveProperty("data");
    const bad = await app.get("not-a-uuid");
    expect(bad.status).toBe(400);
    const withQuery = await app.get(ref(0xa01), "?foo=1");
    expect(withQuery.status).toBe(400);
    expect(await fingerprintAllTables(admin)).toEqual(before);
  });

  it("TC-API-006-501 (e) no read adds, removes or rewrites a row of any table of the app schema, and creates no Audit Event and no replay record: the all-table fingerprint, with updated_at in it, and the counts of sponsor_logos, audit_events and idempotency_records are unchanged by a walk, a detail, a 404, a 400 and a refusal (OBS-AUD-013)", async () => {
    const fingerprint = await fingerprintAllTables(admin);
    const counts = await readSideCounts(admin);
    const app = appFor(actor);
    await readAll(app, 2);
    await readAll(app, 1, "&state=DRAFT");
    await app.get(ref(0xa01));
    await app.get(ref(0xaff));
    await app.list("?foo=1");
    expect(await fingerprintAllTables(admin)).toEqual(fingerprint);
    expect(await readSideCounts(admin)).toEqual(counts);
    expect(await roleAuditRows(admin, ["API-ADM-CNT-017", "API-ADM-CNT-018"])).toEqual([]);
  });

  it("TC-API-006-501 (f) the database decides nothing about who may read: a Staff-only Principal and a Principal with no Role are 403 AUTHORIZATION_DENIED and no sponsor_logos statement is sent; each refusal is one denial Audit Event written by the shared createCapabilityDenialRepository (PRIVILEGED_OPERATION_DENIED, CAPABILITY_DENIED, capability public_content.manage, target type PUBLIC_CONTENT, the Actor's Profile, no Role used, no target reference, an empty summary) naming the Operation, and nothing else is written", async () => {
    const before = await readSideCounts(admin);
    const watched = failingStatement(runtime.pool, /(?!)/, sqlstateError("XX000"));
    const staff = await appFor(actor, watched.pool, ["STAFF"]).list();
    expect(staff.status).toBe(403);
    expect((await errorOf(staff)).code).toBe("AUTHORIZATION_DENIED");
    const noRole = await appFor(actor, watched.pool, []).get(ref(0xa01));
    expect(noRole.status).toBe(403);
    expect((await errorOf(noRole)).code).toBe("AUTHORIZATION_DENIED");
    expect(watched.statements().filter((text) => /sponsor_logos/.test(text))).toEqual([]);
    const audits = await roleAuditRows(admin, ["API-ADM-CNT-017", "API-ADM-CNT-018"]);
    expect(audits).toHaveLength(2);
    expect(audits[0]).toMatchObject({
      audit_event_type: "PRIVILEGED_OPERATION_DENIED",
      reason_code: "CAPABILITY_DENIED",
      actor_type: "STAFF",
      actor_ref: actor.ref,
      effective_role: null,
      capability: "public_content.manage",
      operation_id: "API-ADM-CNT-017",
      target_type: "PUBLIC_CONTENT",
      target_ref: null,
      audit_result: "REJECTED",
      before_state: null,
      after_state: null,
    });
    expect(audits[1]).toMatchObject({
      audit_event_type: "PRIVILEGED_OPERATION_DENIED",
      reason_code: "CAPABILITY_DENIED",
      actor_type: "AUTHENTICATED_USER",
      actor_ref: actor.ref,
      effective_role: null,
      capability: "public_content.manage",
      operation_id: "API-ADM-CNT-018",
      target_type: "PUBLIC_CONTENT",
      target_ref: null,
      audit_result: "REJECTED",
    });
    for (const audit of audits) expect(audit.safe_change_summary).toEqual({});
    const after = await readSideCounts(admin);
    expect(after).toEqual({ ...before, audits: before.audits + 2 });
    // Remove the two Events the refusals wrote (the setup identity may; the runtime role has no DELETE).
    await admin.query("DELETE FROM app.audit_events WHERE operation_id = ANY($1::text[])", [
      ["API-ADM-CNT-017", "API-ADM-CNT-018"],
    ]);
  });

  it("TC-API-006-501 (g) a Logo inserted after the first page is read is not in the remaining pages when it sorts before the position and shifts nothing (no duplicate, no gap); a fresh walk shows it first", async () => {
    const app = appFor(actor);
    const first = await pageOf(await app.list("?limit=3"));
    const token = first.page.next_cursor as string;
    const eventId = (await admin.query("SELECT id::text AS id FROM app.events")).rows[0]
      .id as string;
    await seedLogo(admin, eventId, { ref: ref(0xaa1), sortOrder: 0, state: "DRAFT" });
    try {
      const rest = await pageOf(await app.list(`?limit=100&cursor=${token}`));
      expect([...first.items, ...rest.items].map((item) => item.logo_ref)).toEqual(
        order.map((row) => row.ref),
      );
      const fresh = await pageOf(await app.list("?limit=100"));
      expect(fresh.items[0]?.logo_ref).toBe(ref(0xa01) < ref(0xaa1) ? ref(0xa01) : ref(0xaa1));
      expect(fresh.items).toHaveLength(order.length + 1);
    } finally {
      await admin.query("DELETE FROM app.sponsor_logos WHERE public_ref = $1::uuid", [ref(0xaa1)]);
    }
  });

  it("TC-API-006-501 (h) a cursor of a position that exists in no row (a sort_order between rows, the last possible one) is a keyset over the values, not a lookup: the page starts at the first row after it and the end of the list is an empty last page", async () => {
    const app = appFor(actor);
    const between = issueLogoCursor({ sortOrder: 15, logoRef: ref(0xa00) });
    const middle = await pageOf(await app.list(`?limit=100&cursor=${between}`));
    expect(middle.items.map((item) => item.logo_ref)).toEqual(
      order.filter((row) => row.sortOrder > 15).map((row) => row.ref),
    );
    const beyond = issueLogoCursor({ sortOrder: 2147483647, logoRef: ref(0xafe) });
    const past = await pageOf(await app.list(`?limit=100&cursor=${beyond}`));
    const expectedPast = order.filter(
      (row) => row.sortOrder === 2147483647 && row.ref > ref(0xafe),
    );
    expect(past.items.map((item) => item.logo_ref)).toEqual(expectedPast.map((row) => row.ref));
    expect(past.page).toEqual({ next_cursor: null, has_more: false });
    const tie = issueLogoCursor({ sortOrder: 10, logoRef: ref(0xa02) });
    const afterTie = await pageOf(await app.list(`?limit=100&cursor=${tie}`));
    expect(afterTie.items.map((item) => item.logo_ref)).toEqual(
      order
        .filter((row) => row.sortOrder > 10 || (row.sortOrder === 10 && row.ref > ref(0xa02)))
        .map((row) => row.ref),
    );
  });

  it("TC-API-006-501 (i) another Administrator reads the same rows (the answer follows no per-owner scope), and a Logo's text is returned as stored (the Japanese name, the URL strings), never normalised", async () => {
    const other = await seedMember(admin);
    await giveRole(admin, other, "ADMINISTRATOR");
    const mine = await pageOf(await appFor(actor).list("?limit=100"));
    const theirs = await pageOf(await appFor(other).list("?limit=100"));
    expect(theirs).toEqual(mine);
    expect(theirs.items.find((item) => item.logo_ref === ref(0xa08))?.display_name).toBe(
      "合成スポンサー 旧",
    );
  });

  it("TC-API-006-501 (j) the reads run as app_api_runtime, whose privileges are those of migration 0003 and SPEC-180 22.2: SELECT, INSERT and UPDATE on app.sponsor_logos and no DELETE, TRUNCATE, REFERENCES or TRIGGER (there is no hard delete), SELECT on app.events, no CREATE in the app schema; a DELETE on the pool is refused with 42501", async () => {
    const PRIVILEGES = [
      "SELECT",
      "INSERT",
      "UPDATE",
      "DELETE",
      "TRUNCATE",
      "REFERENCES",
      "TRIGGER",
    ];
    const privilegesOf = async (role: string, table: string) =>
      Object.fromEntries(
        await Promise.all(
          PRIVILEGES.map(async (privilege) => [
            privilege,
            (
              await admin.query("SELECT has_table_privilege($1, $2, $3) AS allowed", [
                role,
                table,
                privilege,
              ])
            ).rows[0].allowed as boolean,
          ]),
        ),
      );
    const only = (granted: string[]) =>
      Object.fromEntries(PRIVILEGES.map((privilege) => [privilege, granted.includes(privilege)]));
    expect(await privilegesOf("app_api_runtime", "app.sponsor_logos")).toEqual(
      only(["SELECT", "INSERT", "UPDATE"]),
    );
    expect((await privilegesOf("app_api_runtime", "app.events")).SELECT).toBe(true);
    for (const role of ["app_email_runtime", "app_reconciliation_runtime"])
      expect(await privilegesOf(role, "app.sponsor_logos"), role).toEqual(only([]));
    expect(
      (
        await admin.query(
          "SELECT has_schema_privilege('app_api_runtime', 'app', 'CREATE') AS can_create",
        )
      ).rows[0].can_create,
    ).toBe(false);
    await expect(
      runtime.pool.query("DELETE FROM app.sponsor_logos WHERE false"),
    ).rejects.toMatchObject({ code: "42501" });
  });
});

describe("TC-API-006-501 (k) the Event decides what 017 and 018 show: none is an empty page and a 404, two are a 500 for both (plan G-d-6, API-ADM-READ-004 2)", () => {
  let actor: SeededProfile;
  beforeAll(async () => {
    await resetPublicContent(admin);
    await resetRoleWorld(admin);
    actor = await seedMember(admin);
    await giveRole(admin, actor, "ADMINISTRATOR");
  });

  it("TC-API-006-501 (k1) with no Event the list is 200 { items: [], page: { next_cursor: null, has_more: false } } and 018 is 404, never a 500", async () => {
    await resetPublicContent(admin);
    const app = appFor(actor);
    const page = await pageOf(await app.list());
    expect(page).toEqual({ items: [], page: { next_cursor: null, has_more: false } });
    expect((await app.get(ref(0xa01))).status).toBe(404);
  });

  it("TC-API-006-501 (k2) with one Event and no Logo the list is the same empty page", async () => {
    await resetPublicContent(admin);
    await insertEvent(admin, { ref: EVENT_REF });
    const page = await pageOf(await appFor(actor).list("?state=DRAFT"));
    expect(page).toEqual({ items: [], page: { next_cursor: null, has_more: false } });
  });

  it("TC-API-006-501 (k3) (v1.4) with two Events 017 and 018 are both 500 INTERNAL_ERROR (retryable false, details null, no data, no Logo reference of either Event in the body), and an unknown reference is a 500 too and not a 404; nothing is written", async () => {
    await resetPublicContent(admin);
    const first = await insertEvent(admin, { ref: EVENT_REF });
    const second = await insertEvent(admin, { ref: ref(0xe02), name: "Synthetic Event B" });
    await seedLogo(admin, first, { ref: ref(0xa01), sortOrder: 1, state: "DRAFT" });
    await seedLogo(admin, second, { ref: ref(0xa02), sortOrder: 2, state: "PUBLISHED" });
    const before = await fingerprintAllTables(admin);
    const app = appFor(actor);
    const both = [ref(0xa01), ref(0xa02)];
    await expectStoredValueInvalid(await app.list(), both);
    await expectStoredValueInvalid(await app.get(ref(0xa01)), both.slice(1));
    await expectStoredValueInvalid(await app.get(ref(0xa02)), [ref(0xa01)]);
    await expectStoredValueInvalid(await app.get(ref(0xaff)));
    expect(await fingerprintAllTables(admin)).toEqual(before);
  });
});

describe("TC-API-006-501 (l) a failure of the Sponsor Logo reads is a 503 or a 500, never a 404 or an empty 200 (API-ADM-CNT-017, API-ADM-CNT-018, REL-DB-009, REL-DB-010, SPEC-110 §51, ADM-CNT-004)", () => {
  let actor: SeededProfile;
  beforeAll(async () => {
    await resetPublicContent(admin);
    await resetRoleWorld(admin);
    actor = await seedMember(admin);
    await giveRole(admin, actor, "ADMINISTRATOR");
    const eventId = await insertEvent(admin, { ref: EVENT_REF });
    await seedLogo(admin, eventId, { ref: ref(0xa01), sortOrder: 1, state: "DRAFT" });
  });

  it("TC-API-006-501 (l1) a Pool that cannot connect (a closed loopback port) answers 503 DATABASE_TEMPORARY_FAILURE for 017 and 018, retryable, with no data and Cache-Control no-store: a bad connection is not an empty list and not a missing Logo", async () => {
    const before = await fingerprintAllTables(admin);
    const port = await new Promise<number>((resolve) => {
      const server = createServer();
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        const free = typeof address === "object" && address ? address.port : 0;
        server.close(() => resolve(free));
      });
    });
    const pool = new Pool({
      host: "127.0.0.1",
      port,
      user: "app_api_runtime",
      database: "synthetic",
      connectionTimeoutMillis: 500,
    });
    pool.on("error", () => undefined);
    try {
      const attempts = [
        await appFor(actor, pool).list(),
        await appFor(actor, pool).list(
          `?cursor=${issueLogoCursor({ sortOrder: 1, logoRef: ref(0xa01) })}`,
        ),
        await appFor(actor, pool).get(ref(0xa01)),
      ];
      for (const res of attempts) {
        expect(res.status).toBe(503);
        expect(res.headers.get("Cache-Control")).toBe("no-store");
        const body = (await res.json()) as {
          data?: unknown;
          error: { code: string; retryable: boolean };
        };
        expect(body.error).toMatchObject({ code: "DATABASE_TEMPORARY_FAILURE", retryable: true });
        expect(body).not.toHaveProperty("data");
      }
    } finally {
      await pool.end();
    }
    expect(await fingerprintAllTables(admin)).toEqual(before);
  });

  const FAULTS: [string, string | undefined][] = [
    ["an error with no SQLSTATE", undefined],
    ["XX000", "XX000"],
    ["42501 (a missing privilege)", "42501"],
    ["57014 (a statement timeout)", "57014"],
    ["08006 (a lost connection)", "08006"],
    ["40001 (a serialization failure)", "40001"],
  ];
  for (const [label, code] of FAULTS)
    it(`TC-API-006-501 (l2) the statement fails with ${label}: a temporary failure is 503 DATABASE_TEMPORARY_FAILURE and any other is 500 INTERNAL_ERROR, for 017 and 018, never a 404 or a 200, and the failure message is not in the body`, async () => {
      const temporary = code === undefined || ["57014", "08006", "40001"].includes(code);
      for (const read of [(app: App) => app.list(), (app: App) => app.get(ref(0xa01))]) {
        const fault = failingStatement(runtime.pool, /sponsor_logos/, sqlstateError(code));
        const before = await fingerprintAllTables(admin);
        const res = await read(appFor(actor, fault.pool));
        expect(res.status).toBe(temporary ? 503 : 500);
        expect(res.headers.get("Cache-Control")).toBe("no-store");
        const text = await res.text();
        const body = JSON.parse(text) as {
          data?: unknown;
          error: { code: string; retryable: boolean };
        };
        expect(body.error).toMatchObject(
          temporary
            ? { code: "DATABASE_TEMPORARY_FAILURE", retryable: true }
            : { code: "INTERNAL_ERROR" },
        );
        expect(body).not.toHaveProperty("data");
        expect(text).not.toContain("synthetic-owner-order-fault");
        expect(fault.fired()).toBe(1);
        expect(await fingerprintAllTables(admin)).toEqual(before);
      }
    });
});
