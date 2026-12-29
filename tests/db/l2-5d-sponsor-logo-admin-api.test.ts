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
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../apps/api/src/api/app.ts";
import type { PrincipalRecord } from "../../packages/auth/src/index.ts";
import * as dbPackage from "../../packages/db/src/index.ts";
import {
  createBody,
  issueLogoCursor,
  LOGO_IMAGE_ORIGINS,
  LOGO_KEY,
  type LogoDbAppOptions,
  logoDbApp,
  OTHER_LOGO_KEY,
} from "../harness/api/sponsor-logo-admin-rig.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { failingStatement, sqlstateError } from "../harness/db/owner-order-faults.ts";
import { insertEvent, resetPublicContent } from "../harness/db/public-content-rows.ts";
import { fingerprintAllTables } from "../harness/db/purchase-eligibility-rows.ts";
import {
  giveRole,
  resetRoleWorld,
  roleAuditRows,
  roleRecords,
  type SeededProfile,
  seedMember,
} from "../harness/db/role-assignment-fixtures.ts";
import {
  auditText,
  expectedLogoOrder,
  LOGO_MUTATION_OPERATIONS,
  readSideCounts,
  type StoredLogo,
  seedLogo,
  setLogoColumn,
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

// ---- PR-L2-5d-2: API-ADM-CNT-019 (create) and API-ADM-CNT-020 (PATCH) over HTTP on a real PostgreSQL 17 ----------------
// TC-API-006-003, 004 and 006 (SPEC-110 §47.1, UCR-110-032; SPEC-170 TC-API-006-003 / 004 / 006). Written before the repository
// writes, the body schemas and the routes exist, so each case fails until PR-L2-5d-2 C3 / C4. Synthetic data only.

type AppOptions = Partial<Pick<LogoDbAppOptions, "sponsorImageOrigins" | "auditWriteFailures">>;
/** A fresh app (and so a fresh rate limit) for every request. */
const writeApp = (actor: SeededProfile, options: AppOptions = {}) =>
  logoDbApp({
    sponsorLogos: repositoryFor(runtime.pool),
    capabilityDenials: dbPackage.createCapabilityDenialRepository(runtime.pool),
    actor,
    ...options,
  });

/** A clean Event, no replay record and no Audit Event, and one Administrator; returns them. */
async function writeWorld(): Promise<{ actor: SeededProfile; eventId: string }> {
  await resetPublicContent(admin);
  await resetRoleWorld(admin);
  const actor = await seedMember(admin);
  await giveRole(admin, actor, "ADMINISTRATOR");
  const eventId = await insertEvent(admin, { ref: EVENT_REF });
  return { actor, eventId };
}

const dataOf = async (res: Response, status: number): Promise<Item> => {
  expect(res.status).toBe(status);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  return ((await res.json()) as { data: Item }).data;
};
const logoAudits = () => roleAuditRows(admin, LOGO_MUTATION_OPERATIONS);
const expectRejected = async (res: Response, status: number, code: string) => {
  expect(res.status).toBe(status);
  const error = await errorOf(res);
  expect(error).toMatchObject({ code, details: null });
};
/** The request changes nothing: not a row, not `updated_at`, not a record, not an Audit Event. */
const unchangedBy = async <T>(work: () => Promise<T>): Promise<T> => {
  const before = await fingerprintAllTables(admin);
  const result = await work();
  expect(await fingerprintAllTables(admin)).toEqual(before);
  return result;
};
const commonAudit = (actor: SeededProfile, operationId: string, logoRef: string) => ({
  audit_event_type: "PRIVILEGED_OPERATION",
  actor_type: "ADMINISTRATOR",
  actor_ref: actor.ref,
  effective_role: "ADMINISTRATOR",
  capability: "public_content.manage",
  operation_id: operationId,
  target_type: "PUBLIC_CONTENT",
  target_ref: logoRef,
  precondition_result: "PASSED",
  transport_idempotency_fp: null,
  safe_change_summary: {},
  times_equal: true,
});
const EDITS = ["display_name", "image_url", "link_url", "sort_order"];

describe("TC-API-006-003 API-ADM-CNT-019 creates a DRAFT Sponsor Logo of the Event with one Audit Event and one replay record, and a replay judges nothing (SPEC-110 §47.1, API-IDM-006, API-IDM-007, API-ADM-READ-004, OBS-AUD-007, TST-DB-006, TST-DB-007)", () => {
  let actor: SeededProfile;
  let eventId: string;
  beforeEach(async () => {
    ({ actor, eventId } = await writeWorld());
  });

  const MINIMAL = {
    display_name: "\u3000合成スポンサー 新 ",
    image_url: "https://logos.example.com/new.png",
  };

  it("TC-API-006-003 (a) 201: a DRAFT of the Event with the trimmed name, link_url NULL, sort_order 0 and published_at NULL, shown with the stored times, one COMMITTED Audit Event of the four edit fields and one replay record", async () => {
    const res = await writeApp(actor).create(MINIMAL);
    const data = await dataOf(res, 201);
    const rows = await storedLogos(admin);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      ref: data.logo_ref,
      displayName: "合成スポンサー 新",
      linkUrl: null,
      sortOrder: 0,
      state: "DRAFT",
      publishedAt: null,
    });
    expect(data).toEqual(wireLogo(rows[0] as StoredLogo));
    const event = await admin.query("SELECT event_id::text AS id FROM app.sponsor_logos");
    expect(event.rows[0].id).toBe(eventId);
    const audits = await logoAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      ...commonAudit(actor, "API-ADM-CNT-019", data.logo_ref),
      before_state: null,
      after_state: "DRAFT",
      changed_fields: EDITS,
      audit_result: "COMMITTED",
      request_id: res.headers.get("X-Request-Id"),
    });
    const records = await roleRecords(admin, "API-ADM-CNT-019");
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      principal_profile_ref: actor.ref,
      result_ref_type: "SPONSOR_LOGO",
      result_refs: [data.logo_ref],
    });
  });

  it("TC-API-006-003 (b) spaces around image_url and link_url are removed: the row and the answer hold the trimmed values", async () => {
    const data = await dataOf(
      await writeApp(actor).create(
        createBody({
          image_url: " https://logos.example.com/new.png\u3000",
          link_url: "\u3000https://www.example.com/new ",
        }),
      ),
      201,
    );
    expect(data).toMatchObject({
      image_url: "https://logos.example.com/new.png",
      link_url: "https://www.example.com/new",
      sort_order: 5,
    });
    expect((await storedLogos(admin))[0]).toMatchObject({
      imageUrl: "https://logos.example.com/new.png",
      linkUrl: "https://www.example.com/new",
    });
  });

  it("TC-API-006-003 (c) the same key and body is a 200 replay of the same Logo that adds nothing, also when only spaces differ; another body under the key is 409 IDEMPOTENCY_KEY_REUSED and changes nothing", async () => {
    const created = await dataOf(await writeApp(actor).create(createBody()), 201);
    await unchangedBy(async () => {
      expect(await dataOf(await writeApp(actor).create(createBody()), 200)).toEqual(created);
      const spaced = createBody({ display_name: "  合成スポンサー 新\u3000" });
      expect(await dataOf(await writeApp(actor).create(spaced), 200)).toEqual(created);
      await expectRejected(
        await writeApp(actor).create(createBody({ sort_order: 6 })),
        409,
        "IDEMPOTENCY_KEY_REUSED",
      );
    });
  });

  it("TC-API-006-003 (d) a replay judges neither the number of Events nor the state: with two Events, and with the row ARCHIVED, it is 200 with the current detail", async () => {
    const created = await dataOf(await writeApp(actor).create(createBody()), 201);
    await insertEvent(admin, { ref: ref(0xe02), name: "Synthetic Event B" });
    await unchangedBy(async () => {
      expect(await dataOf(await writeApp(actor).create(createBody()), 200)).toEqual(created);
    });
    await setLogoColumn(admin, created.logo_ref, "state", "ARCHIVED");
    await unchangedBy(async () => {
      expect(await dataOf(await writeApp(actor).create(createBody()), 200)).toEqual({
        ...created,
        state: "ARCHIVED",
      });
    });
  });

  it("TC-API-006-003 (e) a replay of a Logo whose stored image is now http is a 500 and leaves the row as the setup wrote it, with one record and one Audit Event", async () => {
    const created = await dataOf(await writeApp(actor).create(createBody()), 201);
    await setLogoColumn(admin, created.logo_ref, "image_url", LEGACY_IMAGE);
    await unchangedBy(async () => {
      await expectStoredValueInvalid(await writeApp(actor).create(createBody()));
    });
    expect(await logoAudits()).toHaveLength(1);
    expect(await roleRecords(admin, "API-ADM-CNT-019")).toHaveLength(1);
  });

  it("TC-API-006-003 (f) a name of 200 code points is created and one of 201 is 400 with nothing written", async () => {
    await unchangedBy(async () => {
      await expectRejected(
        await writeApp(actor).create(createBody({ display_name: "𠮷".repeat(201) })),
        400,
        "VALIDATION_FAILED",
      );
    });
    const data = await dataOf(
      await writeApp(actor).create(createBody({ display_name: "𠮷".repeat(200) })),
      201,
    );
    expect(data.display_name).toBe("𠮷".repeat(200));
  });

  it("TC-API-006-003 (g) an image outside the allowed origins is 422 (also with an empty setting) and an invalid setting is 503; no row, record or Audit Event", async () => {
    const outside = createBody({ image_url: "https://other.example.com/a.png" });
    for (const [options, body, status, code] of [
      [{}, outside, 422, "DOMAIN_RULE_VIOLATION"],
      [{ sponsorImageOrigins: [] }, createBody(), 422, "DOMAIN_RULE_VIOLATION"],
      [{ sponsorImageOrigins: undefined }, createBody(), 503, "TEMPORARY_UNAVAILABLE"],
    ] as const)
      await unchangedBy(async () => {
        await expectRejected(await writeApp(actor, options).create(body), status, code);
      });
    expect(await readSideCounts(admin)).toEqual({ logos: 0, audits: 0, records: 0 });
  });

  it("TC-API-006-003 (h) with no Event the create is 409 STATE_CONFLICT and with two it is 500; no row, record or Audit Event", async () => {
    await resetPublicContent(admin);
    await unchangedBy(async () => {
      await expectRejected(await writeApp(actor).create(createBody()), 409, "STATE_CONFLICT");
    });
    await insertEvent(admin, { ref: EVENT_REF });
    await insertEvent(admin, { ref: ref(0xe02), name: "Synthetic Event B" });
    await unchangedBy(async () => {
      await expectStoredValueInvalid(await writeApp(actor).create(createBody()));
    });
    expect(await readSideCounts(admin)).toEqual({ logos: 0, audits: 0, records: 0 });
  });

  it("TC-API-006-003 (i) the runtime role has no DELETE on app.sponsor_logos", async () => {
    const { rows } = await admin.query(
      "SELECT has_table_privilege('app_api_runtime','app.sponsor_logos','DELETE') AS allowed",
    );
    expect(rows[0].allowed).toBe(false);
  });

  it("TC-API-006-003 (j) a replay does not judge the allowed origin: with an empty setting (a first request is 422) and with an invalid one (503) the same key and body is 200 with the same detail; no row, record or Audit Event is added", async () => {
    const created = await dataOf(await writeApp(actor).create(createBody()), 201);
    for (const [sponsorImageOrigins, status, code] of [
      [[], 422, "DOMAIN_RULE_VIOLATION"],
      [undefined, 503, "TEMPORARY_UNAVAILABLE"],
    ] as const)
      await unchangedBy(async () => {
        const app = () => writeApp(actor, { sponsorImageOrigins });
        expect(await dataOf(await app().create(createBody()), 200)).toEqual(created);
        // The control: the same setting refuses a first execution.
        await expectRejected(await app().create(createBody(), OTHER_LOGO_KEY), status, code);
      });
    expect(await readSideCounts(admin)).toEqual({ logos: 1, audits: 1, records: 1 });
  });
});

const STALE = "2020-01-01T00:00:00.000Z";

describe("TC-API-006-004 API-ADM-CNT-020 changes only the fields sent, under a row lock and expected_updated_at; a NOOP writes no row; a replay judges nothing (SPEC-110 §47.1, API-ADM-READ-004, ADM-CNT-004, DB-TIM-004, OBS-AUD-006, API-IDM-006)", () => {
  let actor: SeededProfile;
  let eventId: string;
  beforeEach(async () => {
    ({ actor, eventId } = await writeWorld());
    await seedLogo(admin, eventId, { ref: ref(0xa01), sortOrder: 1, state: "DRAFT" });
    await seedLogo(admin, eventId, { ref: ref(0xa02), sortOrder: 2, state: "PUBLISHED" });
    await seedLogo(admin, eventId, { ref: ref(0xa03), sortOrder: 3, state: "ARCHIVED" });
  });

  const rowOf = async (logoRef: string): Promise<StoredLogo> => {
    const row = (await storedLogos(admin)).find((logo) => logo.ref === logoRef);
    if (row === undefined) throw new Error("no such Logo");
    return row;
  };
  const patchOf = async (logoRef: string, changes: Record<string, unknown>) => ({
    ...changes,
    expected_updated_at: (await rowOf(logoRef)).updatedAt,
  });

  it("TC-API-006-004 (a) a DRAFT and a PUBLISHED Logo change only the fields sent; state and published_at stay; updated_at moves forward; the Audit Event names the changed fields in order with before = after = the state", async () => {
    for (const [logoRef, state] of [
      [ref(0xa01), "DRAFT"],
      [ref(0xa02), "PUBLISHED"],
    ] as const) {
      const before = await rowOf(logoRef);
      const res = await writeApp(actor).patch(
        logoRef,
        await patchOf(logoRef, { sort_order: 9, display_name: "合成スポンサー 改" }),
        `synthetic-logo-key-${logoRef.slice(-3)}-a`,
      );
      const data = await dataOf(res, 200);
      const after = await rowOf(logoRef);
      expect(data).toEqual(wireLogo(after));
      expect(after).toEqual({
        ...before,
        displayName: "合成スポンサー 改",
        sortOrder: 9,
        updatedAt: after.updatedAt,
        updatedAtMicro: after.updatedAtMicro,
      });
      expect(after.updatedAt > before.updatedAt).toBe(true);
      const audits = await logoAudits();
      expect(audits.at(-1)).toMatchObject({
        ...commonAudit(actor, "API-ADM-CNT-020", logoRef),
        before_state: state,
        after_state: state,
        changed_fields: ["display_name", "sort_order"],
        audit_result: "COMMITTED",
        request_id: res.headers.get("X-Request-Id"),
      });
    }
    expect(await roleRecords(admin, "API-ADM-CNT-020")).toHaveLength(2);
  });

  it("TC-API-006-004 (b) link_url null stores NULL, and only a field whose value differs is named in changed_fields", async () => {
    const before = await rowOf(ref(0xa01));
    const data = await dataOf(
      await writeApp(actor).patch(
        ref(0xa01),
        await patchOf(ref(0xa01), {
          link_url: null,
          image_url: before.imageUrl,
          display_name: before.displayName,
        }),
      ),
      200,
    );
    expect(data.link_url).toBeNull();
    expect((await rowOf(ref(0xa01))).linkUrl).toBeNull();
    expect((await logoAudits())[0]?.changed_fields).toEqual(["link_url"]);
  });

  it("TC-API-006-004 (c) an ARCHIVED Logo, a stale expected_updated_at and one of year 0000 are 409, an unknown reference is 404; nothing changes", async () => {
    for (const [logoRef, expected, status, code] of [
      [ref(0xa03), (await rowOf(ref(0xa03))).updatedAt, 409, "STATE_CONFLICT"],
      [ref(0xa01), STALE, 409, "STATE_CONFLICT"],
      [ref(0xa01), "0000-01-01T00:00:00.000Z", 409, "STATE_CONFLICT"],
      [ref(0xaff), STALE, 404, "RESOURCE_NOT_FOUND"],
    ] as const)
      await unchangedBy(async () => {
        await expectRejected(
          await writeApp(actor).patch(logoRef, { sort_order: 9, expected_updated_at: expected }),
          status,
          code,
        );
      });
  });

  it("TC-API-006-004 (d) an image_url outside the allowed origins is 422, the same URL as now is 422 once its origin is no longer allowed, an invalid setting is 503; a PATCH without image_url does not need the setting", async () => {
    const current = (await rowOf(ref(0xa01))).imageUrl;
    for (const [options, image, status, code] of [
      [{}, "https://other.example.com/a.png", 422, "DOMAIN_RULE_VIOLATION"],
      [
        { sponsorImageOrigins: ["https://cdn.sponsor.test"] },
        current,
        422,
        "DOMAIN_RULE_VIOLATION",
      ],
      [{ sponsorImageOrigins: [] }, current, 422, "DOMAIN_RULE_VIOLATION"],
      [{ sponsorImageOrigins: undefined }, current, 503, "TEMPORARY_UNAVAILABLE"],
    ] as const)
      await unchangedBy(async () => {
        await expectRejected(
          await writeApp(actor, options).patch(
            ref(0xa01),
            await patchOf(ref(0xa01), { image_url: image }),
          ),
          status,
          code,
        );
      });
    const data = await dataOf(
      await writeApp(actor, { sponsorImageOrigins: undefined }).patch(
        ref(0xa01),
        await patchOf(ref(0xa01), { sort_order: 9 }),
      ),
      200,
    );
    expect(data.sort_order).toBe(9);
  });

  it("TC-API-006-004 (e) values that are the current ones (also with spaces around the name or a URL) are a NOOP: 200, updated_at unchanged, one record and one NOOP Audit Event with no changed field", async () => {
    const before = await rowOf(ref(0xa02));
    const variants = [
      { display_name: before.displayName, sort_order: before.sortOrder },
      { display_name: ` ${before.displayName}\u3000` },
      { image_url: ` ${before.imageUrl} ` },
      { link_url: `\u3000${before.linkUrl} ` },
    ];
    for (const [index, changes] of variants.entries()) {
      const res = await writeApp(actor).patch(
        ref(0xa02),
        await patchOf(ref(0xa02), changes),
        `synthetic-logo-key-noop-${index}`,
      );
      expect(await dataOf(res, 200)).toEqual(wireLogo(before));
      expect(await rowOf(ref(0xa02))).toEqual(before);
    }
    const audits = await logoAudits();
    expect(audits).toHaveLength(variants.length);
    for (const audit of audits)
      expect(audit).toMatchObject({
        audit_result: "NOOP",
        changed_fields: [],
        before_state: "PUBLISHED",
        after_state: "PUBLISHED",
      });
    expect(await roleRecords(admin, "API-ADM-CNT-020")).toHaveLength(variants.length);
  });

  it("TC-API-006-004 (f) a replay is 200 with the current detail after another PATCH moved updated_at and after the row was ARCHIVED; nothing is added", async () => {
    const first = await patchOf(ref(0xa01), { sort_order: 9 });
    await dataOf(await writeApp(actor).patch(ref(0xa01), first), 200);
    const second = await dataOf(
      await writeApp(actor).patch(
        ref(0xa01),
        await patchOf(ref(0xa01), { sort_order: 10 }),
        OTHER_LOGO_KEY,
      ),
      200,
    );
    await unchangedBy(async () => {
      expect(await dataOf(await writeApp(actor).patch(ref(0xa01), first), 200)).toEqual(second);
    });
    await setLogoColumn(admin, ref(0xa01), "state", "ARCHIVED");
    await unchangedBy(async () => {
      expect(await dataOf(await writeApp(actor).patch(ref(0xa01), first), 200)).toEqual({
        ...second,
        state: "ARCHIVED",
      });
    });
  });

  it("TC-API-006-004 (i) a replay of a PATCH with image_url does not judge the allowed origin: with an empty setting (a first request is 422) and with an invalid one (503) the same key and body is 200 with the same detail; no row, record or Audit Event is added", async () => {
    const body = await patchOf(ref(0xa01), { image_url: "https://logos.example.com/changed.png" });
    const patched = await dataOf(await writeApp(actor).patch(ref(0xa01), body), 200);
    expect(patched.image_url).toBe("https://logos.example.com/changed.png");
    const counts = await readSideCounts(admin);
    for (const [sponsorImageOrigins, status, code] of [
      [[], 422, "DOMAIN_RULE_VIOLATION"],
      [undefined, 503, "TEMPORARY_UNAVAILABLE"],
    ] as const)
      await unchangedBy(async () => {
        const app = () => writeApp(actor, { sponsorImageOrigins });
        expect(await dataOf(await app().patch(ref(0xa01), body), 200)).toEqual(patched);
        // The control: the same setting refuses a first execution of the same URL.
        const first = await patchOf(ref(0xa01), { image_url: patched.image_url });
        await expectRejected(await app().patch(ref(0xa01), first, OTHER_LOGO_KEY), status, code);
      });
    expect(await readSideCounts(admin)).toEqual(counts);
  });

  it("TC-API-006-004 (g) a stored image that is http refuses a PATCH of another field, and a NOOP, with a 500 that changes nothing; a PATCH that corrects the URLs is 200", async () => {
    await setLogoColumn(admin, ref(0xa01), "image_url", LEGACY_IMAGE);
    const name = (await rowOf(ref(0xa01))).displayName;
    for (const changes of [{ sort_order: 9 }, { display_name: name }])
      await unchangedBy(async () => {
        await expectStoredValueInvalid(
          await writeApp(actor).patch(ref(0xa01), await patchOf(ref(0xa01), changes)),
        );
      });
    const data = await dataOf(
      await writeApp(actor).patch(
        ref(0xa01),
        await patchOf(ref(0xa01), {
          image_url: "https://logos.example.com/fixed.png",
          link_url: "https://www.example.com/fixed",
        }),
      ),
      200,
    );
    expect(data.image_url).toBe("https://logos.example.com/fixed.png");
  });

  it("TC-API-006-004 (h) with two Events a PATCH of a valid row is 200: the number of Events is not judged", async () => {
    await insertEvent(admin, { ref: ref(0xe02), name: "Synthetic Event B" });
    await dataOf(
      await writeApp(actor).patch(ref(0xa01), await patchOf(ref(0xa01), { sort_order: 9 })),
      200,
    );
  });

  for (const state of ["DRAFT", "ARCHIVED"] as const)
    for (const [label, stored] of [
      ["infinity", "infinity"],
      ["-infinity", "-infinity"],
      ["in the year 10000", "10000-01-01 00:00:00+00"],
    ] as const)
      it(`TC-API-006-004 (j) a ${state} row whose updated_at is ${label}: no expected_updated_at can match, and the PATCH is 500, not 409, with no change, record or Audit Event; a body without expected_updated_at is still 400 (API-ADM-READ-004 1)`, async () => {
        const seeded = (await rowOf(ref(0xa01))).updatedAt;
        await setLogoColumn(admin, ref(0xa01), "state", state);
        // No CHECK holds the range of a stored time; storedLogos() is not used once it is written (it would misread it).
        await admin.query(
          "UPDATE app.sponsor_logos SET updated_at = $2::timestamptz WHERE public_ref = $1::uuid",
          [ref(0xa01), stored],
        );
        await unchangedBy(async () => {
          for (const [index, expected] of [
            seeded,
            "9999-12-31T23:59:59.999Z",
            "0000-01-01T00:00:00.000Z",
          ].entries())
            await expectStoredValueInvalid(
              await writeApp(actor).patch(
                ref(0xa01),
                { sort_order: 9, expected_updated_at: expected },
                `synthetic-logo-key-004-j${index}`,
              ),
              [ref(0xa01), "out-of-range"],
            );
          await expectRejected(
            await writeApp(actor).patch(ref(0xa01), { sort_order: 9 }),
            400,
            "VALIDATION_FAILED",
          );
        });
      });
});

describe("TC-API-006-006 the administration side of SEC-WEB-026: the form is 400, the allowed origin is 422, the server fetches nothing and no URL or name is copied to the Audit Event or the log (SEC-WEB-026, OBS-AUD-006, DB-SAL-002, SPEC-110 §47.1)", () => {
  let actor: SeededProfile;
  beforeEach(async () => {
    ({ actor } = await writeWorld());
  });
  afterEach(() => vi.unstubAllGlobals());

  it("TC-API-006-006 create and PATCH: a bad form is 400, a blank URL is 400, an origin outside the allowlist is 422, a trimmed allowed URL succeeds, the link needs no allowed origin; fetch is never called and the Audit Events and logs hold no name, URL or host", async () => {
    const fetched = vi.fn(async () => {
      throw new Error("synthetic: the server must not fetch a Logo URL");
    });
    vi.stubGlobal("fetch", fetched);
    const name = "合成スポンサー秘匿";
    const image = "https://cdn.sponsor.test/secret-image.png";
    const link = "https://sponsor.invalid/secret-link";
    const body = { display_name: name, image_url: ` ${image}\u3000`, link_url: link };
    const lines: string[] = [];
    const create = async (input: unknown, key: string) => {
      const app = writeApp(actor);
      const res = await app.create(input, key);
      lines.push(...app.lines);
      return res;
    };
    let n = 0;
    for (const [override, status, code] of [
      [{ image_url: "http://cdn.sponsor.test/a.png" }, 400, "VALIDATION_FAILED"],
      [{ image_url: "\u3000" }, 400, "VALIDATION_FAILED"],
      [{ link_url: " " }, 400, "VALIDATION_FAILED"],
      [{ link_url: "javascript:alert(1)" }, 400, "VALIDATION_FAILED"],
      [{ image_url: "https://sponsor.invalid/a.png" }, 422, "DOMAIN_RULE_VIOLATION"],
      [{ image_url: "https://logos.example.com.invalid/a.png" }, 422, "DOMAIN_RULE_VIOLATION"],
    ] as const) {
      n += 1;
      await unchangedBy(async () => {
        await expectRejected(
          await create({ ...body, ...override }, `synthetic-logo-key-bad-${n}`),
          status,
          code,
        );
      });
    }
    const created = await dataOf(await create(body, LOGO_KEY), 201);
    expect(created).toMatchObject({ image_url: image, link_url: link });
    const app = writeApp(actor);
    const patched = await dataOf(
      await app.patch(
        created.logo_ref,
        {
          image_url: ` ${LOGO_IMAGE_ORIGINS[0]}/secret-second.png `,
          expected_updated_at: created.updated_at,
        },
        OTHER_LOGO_KEY,
      ),
      200,
    );
    lines.push(...app.lines);
    expect(patched.image_url).toBe("https://logos.example.com/secret-second.png");
    expect(fetched).not.toHaveBeenCalled();
    const audits = await auditText(admin);
    expect(await logoAudits()).toHaveLength(2);
    for (const value of [name, "secret-", "sponsor.invalid", "cdn.sponsor.test", "logos.example"]) {
      expect(audits, value).not.toContain(value);
      expect(lines.join("\n"), value).not.toContain(value);
    }
  });
});
