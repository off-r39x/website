// PR-L2-4a C1 (TC-API-ADM-ROL-001-004 and TC-REL-DB-009-009, G3/G4 on a real PostgreSQL 17): API-ADM-ROL-001
// (GET /api/v1/admin/role-assignments, SPEC-110 §48, §48.3.7, §12, UCR-110-024) from an HTTP request to the database, as in
// tests/db/l1-2e1b-order-list-api.test.ts: createApp with the Role Assignment repository on the app_api_runtime role
// (verified TLS), the in-memory rate limit and a synthetic list cursor key; the Principal source is a stub that names a real
// Business Profile as an Administrator (the real Neon Auth is not under test; the Role Assignments it lists are real rows).
// The runtime role holds SELECT, INSERT and UPDATE on role_assignments and business_profiles (migration 0001, SPEC-180 22.2) and
// the list only reads: no admin pool is used in the reads, and (j) asserts the privileges with has_table_privilege. The list's order is `granted_at DESC, public_ref DESC` (§48.3.7);
// `granted_at` is a timestamptz with microseconds and the wire shows milliseconds (§10), so the tests make rows that tie to
// the microsecond and rows that differ by microseconds only, and filter instants that fall between them (the filters compare
// instants as they are, both ends inclusive: plan G-8). SPEC-100 role_assignments, REL-DB-009 / 010, OBS-DB-001..003,
// AR-ROLE-006, SEC-AZ-010. Needs TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them.
// Synthetic data only. Written before the repository, the route and the schema exist, so each case fails until PR-L2-4a
// C3 / C4.
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { createLogger, type LogEvent } from "@off-r39x/observability";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../../apps/api/src/api/app.ts";
import type { PrincipalRecord } from "../../packages/auth/src/index.ts";
import * as dbPackage from "../../packages/db/src/index.ts";
import { observeDatabase } from "../../packages/db/src/observability.ts";
import { postgresInstant } from "../../packages/db/src/transactions/role-assignments.ts";
import { issueRoleCursor, SUMMARY_KEYS } from "../harness/api/role-assignment-rig.ts";
import { prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { runtimePool } from "../harness/db/order-release-fixtures.ts";
import {
  failingStatement,
  readBlockedBy,
  sqlstateError,
} from "../harness/db/owner-order-faults.ts";
import { fingerprintAllTables } from "../harness/db/purchase-eligibility-rows.ts";
import {
  expectedRoleOrder,
  resetRoleWorld,
  type Seeded,
  type SeededProfile,
  type StoredRoleAssignment,
  seedNamedProfile,
  seedRoleAssignment,
  storedRoleAssignments,
  wireOf,
} from "../harness/db/role-assignment-fixtures.ts";
import { BC_INSTANT, setInstant } from "../harness/db/timestamp-range.ts";
import { syntheticCursorKey } from "../harness/pagination.ts";
import { createTestRateLimit, peer } from "../harness/rate-limit/api.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 60000 });

const WEB = "https://web.example.test";
const API = "https://api.example.test";
const GOOD = "e30.e30.c2ln";
const CACHE = "no-store";
const KEY = syntheticCursorKey(13, 1);
const NAME_MARKER = "synthetic-display-name-marker";

let admin: Client;
let ca: string;
let runtime: ReturnType<typeof dbPackage.createDatabase>;

const connect = async (): Promise<Client> => {
  const client = new Client({ connectionString: url });
  await client.connect();
  return client;
};

/** The Role Assignment repository on `pool` (named by the plan, C3: createRoleAssignmentRepository(pool)). */
function repositoryFor(pool: Pool): ReturnType<typeof dbPackage.createRoleAssignmentRepository> {
  return dbPackage.createRoleAssignmentRepository(pool);
}

beforeAll(async () => {
  admin = await connect();
  await prepareFoundationDatabase(admin);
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
    ...{ roleAssignments: repositoryFor(pool), listCursorKey: KEY },
  });
  return {
    list: async (query = "") =>
      app.request(
        `${API}/api/v1/admin/role-assignments${query}`,
        { headers: { Authorization: `Bearer ${GOOD}` } },
        peer(),
      ),
  };
}
type App = ReturnType<typeof appFor>;

type Item = ReturnType<typeof wireOf>;
type Page = { items: Item[]; page: { next_cursor: string | null; has_more: boolean } };
// A 200 is asserted first, so that a failure reads "expected 500 to be 200" and not a TypeError on a missing body.
const pageOf = async (res: Response): Promise<Page> => {
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: Page }).data;
};
const errorOf = async (res: Response) =>
  ((await res.json()) as { error: { code: string; retryable: boolean; details: unknown } }).error;

/** Every page from the first, `limit` at a time, for the filter `query` (`&name=value...`); each page's size and the continuation are asserted. */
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
  pages.flatMap((page) => page.items.map((item) => item.role_assignment_ref));

const at = (day: number, micro = "000000") =>
  `2026-11-${String(day).padStart(2, "0")}T00:00:00.${micro}Z`;
const BOUNDARY = "2026-11-06T00:00:00.500Z";

describe("TC-API-ADM-ROL-001-004 the Role Assignments, newest first, page by page, as the database holds them (API-ADM-ROL-001, API-QRY-002, API-QRY-004, API-QRY-005, AR-ROLE-006, UCR-110-024)", () => {
  let adm1: SeededProfile;
  let adm2: SeededProfile;
  let outsider: SeededProfile;
  const staff: Record<string, SeededProfile> = {};
  const row: Record<string, Seeded> = {};
  let initial: Record<string, string>;
  let all: StoredRoleAssignment[];

  beforeAll(async () => {
    adm1 = await seedNamedProfile(admin, `${NAME_MARKER}-adm1`);
    adm2 = await seedNamedProfile(admin, `${NAME_MARKER}-adm2`);
    outsider = await seedNamedProfile(admin, `${NAME_MARKER}-outsider`);
    for (const name of ["s1", "s2", "s3", "s4", "s5", "s6", "s7"])
      staff[name] = await seedNamedProfile(admin, `${NAME_MARKER}-${name}`);
    const s = (name: string): SeededProfile => staff[name] as SeededProfile;
    // The bootstrap Administrator: nobody granted it through the API.
    row.bootstrap = await seedRoleAssignment(admin, {
      profile: adm1,
      role: "ADMINISTRATOR",
      state: "ACTIVE",
      grantedBy: null,
      grantedAt: at(1),
    });
    // An earlier Staff assignment of s1, revoked; and a later one that is ACTIVE (the partial unique index allows both).
    row.s1Old = await seedRoleAssignment(admin, {
      profile: s("s1"),
      role: "STAFF",
      state: "REVOKED",
      grantedBy: adm1,
      grantedAt: at(1, "250000"),
      revokedAt: at(1, "750000"),
      revokedBy: adm1,
    });
    row.s1 = await seedRoleAssignment(admin, {
      profile: s("s1"),
      role: "STAFF",
      state: "ACTIVE",
      grantedBy: adm1,
      grantedAt: at(2),
    });
    // Granted and revoked by different Profiles, so a swapped pair of refs shows.
    row.s2 = await seedRoleAssignment(admin, {
      profile: s("s2"),
      role: "STAFF",
      state: "REVOKED",
      grantedBy: adm1,
      grantedAt: at(3),
      revokedAt: at(10, "123456"),
      revokedBy: adm2,
    });
    // Same granted_at to the microsecond as the row above: only public_ref orders the two.
    row.s3 = await seedRoleAssignment(admin, {
      profile: s("s3"),
      role: "STAFF",
      state: "ACTIVE",
      grantedBy: adm1,
      grantedAt: at(3),
    });
    // One microsecond later: the same millisecond on the wire, a later row in the list.
    row.s4 = await seedRoleAssignment(admin, {
      profile: s("s4"),
      role: "STAFF",
      state: "ACTIVE",
      grantedBy: adm1,
      grantedAt: at(3, "000001"),
    });
    row.adm2 = await seedRoleAssignment(admin, {
      profile: adm2,
      role: "ADMINISTRATOR",
      state: "ACTIVE",
      grantedBy: adm1,
      grantedAt: at(4, "500000"),
    });
    row.adm2Staff = await seedRoleAssignment(admin, {
      profile: adm2,
      role: "STAFF",
      state: "ACTIVE",
      grantedBy: adm1,
      grantedAt: at(5, "499999"),
    });
    // The boundary of the instant filters: one microsecond before, at, and one microsecond after 06T00:00:00.500.
    row.before = await seedRoleAssignment(admin, {
      profile: s("s5"),
      role: "STAFF",
      state: "ACTIVE",
      grantedBy: adm1,
      grantedAt: at(6, "499999"),
    });
    row.at = await seedRoleAssignment(admin, {
      profile: s("s6"),
      role: "STAFF",
      state: "ACTIVE",
      grantedBy: adm1,
      grantedAt: at(6, "500000"),
    });
    row.after = await seedRoleAssignment(admin, {
      profile: s("s7"),
      role: "STAFF",
      state: "ACTIVE",
      grantedBy: adm1,
      grantedAt: at(6, "500001"),
    });
    all = await storedRoleAssignments(admin);
    expect(all).toHaveLength(11);
    initial = await fingerprintAllTables(admin);
  });

  const byRef = (seeded: Seeded | undefined): string => seeded?.ref as string;
  const expectedRefs = (filter: (stored: StoredRoleAssignment) => boolean): string[] =>
    expectedRoleOrder(all.filter(filter)).map((stored) => stored.ref);
  const targetOf = (profile: Seeded) => profile.ref;

  it("TC-API-ADM-ROL-001-004 (a) an Administrator pages through the list two at a time: no page is longer than two, only the last has has_more false and next_cursor null, every row comes exactly once, REVOKED rows included, in `granted_at DESC, public_ref DESC` order, and every item equals what the database holds, key by key", async () => {
    const before = await fingerprintAllTables(admin);
    const pages = await readAll(appFor(adm1), 2);
    expect(pages.length).toBe(6);
    for (const page of pages.slice(0, -1)) {
      expect(page.items).toHaveLength(2);
      expect(page.page.has_more).toBe(true);
    }
    expect(pages.at(-1)?.page).toEqual({ next_cursor: null, has_more: false });
    const refs = refsOf(pages);
    expect(new Set(refs).size).toBe(refs.length);
    expect(refs).toEqual(expectedRefs(() => true));
    expect(pages.flatMap((page) => page.items)).toEqual(expectedRoleOrder(all).map(wireOf));
    for (const item of pages.flatMap((page) => page.items))
      expect(Object.keys(item).sort()).toEqual(SUMMARY_KEYS);
    expect(await fingerprintAllTables(admin)).toEqual(before);
    expect(before).toEqual(initial);
  });

  it("TC-API-ADM-ROL-001-004 (a') one page of 100 and one page of the default size hold the same rows in the same order as the two-at-a-time walk, with both a 200 and Cache-Control no-store", async () => {
    const expected = expectedRefs(() => true);
    expect(refsOf(await readAll(appFor(adm1), 100))).toEqual(expected);
    const res = await appFor(adm1).list();
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe(CACHE);
    const page = await pageOf(res);
    expect(page.items.map((item) => item.role_assignment_ref)).toEqual(expected);
    expect(page.page).toEqual({ next_cursor: null, has_more: false });
  });

  it("TC-API-ADM-ROL-001-004 (b) two rows of the same granted_at to the microsecond are ordered by public_ref DESC and a page boundary between them loses and repeats nothing; the row one microsecond later is listed before both, though the wire shows the same millisecond", async () => {
    const order = expectedRefs(() => true);
    const tie = [row.s2, row.s3].map(byRef).sort().reverse() as [string, string];
    const first = order.indexOf(tie[0]);
    expect(order[first + 1]).toBe(tie[1]);
    expect(order.indexOf(row.s4?.ref as string)).toBe(first - 1);
    // A page ends exactly after the first of the tied rows.
    const pages = await readAll(appFor(adm1), first + 1);
    expect(pages[0]?.items.at(-1)?.role_assignment_ref).toBe(tie[0]);
    expect(pages[1]?.items[0]?.role_assignment_ref).toBe(tie[1]);
    expect(refsOf(pages)).toEqual(order);
    const items = pages.flatMap((page) => page.items);
    const wire = (ref: string) => items.find((item) => item.role_assignment_ref === ref);
    expect(wire(row.s4?.ref as string)?.granted_at).toBe("2026-11-03T00:00:00.000Z");
    expect(wire(row.s3?.ref as string)?.granted_at).toBe("2026-11-03T00:00:00.000Z");
  });

  it("TC-API-ADM-ROL-001-004 (c) an ACTIVE row shows revoked_at and revoked_by_profile_ref null, a REVOKED row shows both and its granter and revoker are not swapped, and the bootstrap Administrator shows granted_by_profile_ref null with every key present", async () => {
    const page = await pageOf(await appFor(adm1).list("?limit=100"));
    const item = (seeded: Seeded | undefined) =>
      page.items.find((candidate) => candidate.role_assignment_ref === seeded?.ref) as Item;
    expect(item(row.bootstrap)).toEqual({
      role_assignment_ref: row.bootstrap?.ref,
      target_profile_ref: adm1.ref,
      role: "ADMINISTRATOR",
      state: "ACTIVE",
      granted_at: "2026-11-01T00:00:00.000Z",
      revoked_at: null,
      granted_by_profile_ref: null,
      revoked_by_profile_ref: null,
    });
    expect(item(row.s2)).toEqual({
      role_assignment_ref: row.s2?.ref,
      target_profile_ref: staff.s2?.ref,
      role: "STAFF",
      state: "REVOKED",
      granted_at: "2026-11-03T00:00:00.000Z",
      revoked_at: "2026-11-10T00:00:00.123Z",
      granted_by_profile_ref: adm1.ref,
      revoked_by_profile_ref: adm2.ref,
    });
    expect(item(row.s3)).toMatchObject({
      state: "ACTIVE",
      revoked_at: null,
      revoked_by_profile_ref: null,
      granted_by_profile_ref: adm1.ref,
      target_profile_ref: staff.s3?.ref,
    });
    // The Profile a row is held by is the target, not the granter.
    expect(item(row.adm2)).toMatchObject({
      target_profile_ref: adm2.ref,
      granted_by_profile_ref: adm1.ref,
    });
    // A Profile with two rows (an old REVOKED one and an ACTIVE one) is listed twice.
    expect(
      page.items.filter((candidate) => candidate.target_profile_ref === staff.s1?.ref),
    ).toHaveLength(2);
  });

  it("TC-API-ADM-ROL-001-004 (d) role, state and the target Profile each filter and together narrow: the page holds exactly the rows the database holds for the filter, an upper-case reference is the same filter, a Profile with no row and a combination with no row are an empty 200", async () => {
    const cases: [string, (stored: StoredRoleAssignment) => boolean][] = [
      ["&role=ADMINISTRATOR", (s) => s.role === "ADMINISTRATOR"],
      ["&role=STAFF", (s) => s.role === "STAFF"],
      ["&state=ACTIVE", (s) => s.state === "ACTIVE"],
      ["&state=REVOKED", (s) => s.state === "REVOKED"],
      ["&role=STAFF&state=REVOKED", (s) => s.role === "STAFF" && s.state === "REVOKED"],
      ["&role=ADMINISTRATOR&state=REVOKED", () => false],
      [`&target_profile_ref=${targetOf(adm2)}`, (s) => s.targetProfileRef === adm2.ref],
      [
        `&target_profile_ref=${targetOf(adm2).toUpperCase()}`,
        (s) => s.targetProfileRef === adm2.ref,
      ],
      [
        `&role=STAFF&target_profile_ref=${targetOf(adm2)}`,
        (s) => s.role === "STAFF" && s.targetProfileRef === adm2.ref,
      ],
      [`&target_profile_ref=${outsider.ref}`, () => false],
    ];
    const before = await fingerprintAllTables(admin);
    for (const [filter, keep] of cases) {
      const expected = expectedRefs(keep);
      for (const limit of [100, 2]) {
        const pages = await readAll(appFor(adm1), limit, filter);
        expect(refsOf(pages), `${filter} limit ${limit}`).toEqual(expected);
      }
      if (expected.length === 0) {
        const empty = await appFor(adm1).list(`?${filter.slice(1)}`);
        expect(empty.status, filter).toBe(200);
        expect(await pageOf(empty), filter).toEqual({
          items: [],
          page: { next_cursor: null, has_more: false },
        });
      }
    }
    // Literal counts, so that the read-back and the answer cannot both be wrong the same way.
    expect(expectedRefs((s) => s.role === "ADMINISTRATOR")).toHaveLength(2);
    expect(expectedRefs((s) => s.state === "REVOKED")).toHaveLength(2);
    expect(expectedRefs((s) => s.role === "STAFF")).toHaveLength(9);
    expect(
      (await pageOf(await appFor(adm1).list("?limit=100&state=REVOKED"))).items.map(
        (item) => item.target_profile_ref,
      ),
    ).toEqual([staff.s2?.ref, staff.s1?.ref]);
    expect(await fingerprintAllTables(admin)).toEqual(before);
  });

  it("TC-API-ADM-ROL-001-004 (e) granted_from and granted_to compare the instant as sent with both ends inclusive, to the microsecond: a row at the instant is in, a row one microsecond before `from` and one microsecond after `to` are out, and a bound between two milliseconds is not rounded", async () => {
    const list = async (query: string) =>
      (await pageOf(await appFor(adm1).list(`?limit=100${query}`))).items.map(
        (item) => item.role_assignment_ref,
      );
    const newest = expectedRefs(() => true);
    const ref = (seeded: Seeded | undefined) => seeded?.ref as string;
    // from = 06T00:00:00.500Z: the row at the instant and the row after it, nothing before.
    expect(await list(`&granted_from=${BOUNDARY}`)).toEqual([ref(row.after), ref(row.at)]);
    // to = the same instant: the row at the instant and the row before it, and everything older.
    const upTo = await list(`&granted_to=${BOUNDARY}`);
    expect(upTo).toEqual(newest.filter((r) => r !== ref(row.after)));
    expect(upTo.slice(0, 2)).toEqual([ref(row.at), ref(row.before)]);
    // from = to: exactly the row at the instant.
    expect(await list(`&granted_from=${BOUNDARY}&granted_to=${BOUNDARY}`)).toEqual([ref(row.at)]);
    // A bound of whole milliseconds just below the row's instant keeps all three; just above drops the two earlier ones.
    expect(await list("&granted_from=2026-11-06T00:00:00.499Z")).toEqual([
      ref(row.after),
      ref(row.at),
      ref(row.before),
    ]);
    expect(await list("&granted_from=2026-11-06T00:00:00.501Z")).toEqual([]);
    expect(await list("&granted_to=2026-11-06T00:00:00.499Z")).toEqual(
      newest.filter((r) => ![row.before, row.at, row.after].map(byRef).includes(r)),
    );
    // A range of whole seconds is accepted and is the instant 03T00:00:00.000000 exactly (the row one microsecond later is out).
    expect(
      (await list("&granted_from=2026-11-03T00:00:00Z&granted_to=2026-11-03T00:00:00Z")).sort(),
    ).toEqual([ref(row.s2), ref(row.s3)].sort());
    // from after to is not a 400: it is empty.
    const reversed = await appFor(adm1).list(
      "?granted_from=2026-11-06T00:00:00.000Z&granted_to=2026-11-01T00:00:00.000Z",
    );
    expect(reversed.status).toBe(200);
    expect((await pageOf(reversed)).items).toEqual([]);
    // The two ends and a role together, paged one at a time.
    const narrowed = await readAll(
      appFor(adm1),
      1,
      "&role=STAFF&granted_from=2026-11-03T00:00:00.000Z&granted_to=2026-11-06T00:00:00.500Z",
    );
    expect(refsOf(narrowed)).toEqual(
      expectedRefs(
        (s) =>
          s.role === "STAFF" &&
          s.sortKey >= "2026-11-03T00:00:00.000000Z" &&
          s.sortKey <= "2026-11-06T00:00:00.500000Z",
      ),
    );
  });

  it("TC-API-ADM-ROL-001-004 (e2) a bound with more than six fractional digits selects what the instant itself selects, not what PostgreSQL's rounding of the text to a microsecond selects: granted_from rounds up and granted_to rounds down to the microsecond (plan v1.2 F-1, G-8)", async () => {
    const list = async (query: string) =>
      (await pageOf(await appFor(adm1).list(`?limit=100${query}`))).items.map(
        (item) => item.role_assignment_ref,
      );
    const newest = expectedRefs(() => true);
    const ref = (seeded: Seeded | undefined) => seeded?.ref as string;
    // The rows are at 06T00:00:00.499999 (before), .500000 (at) and .500001 (after).
    const olderThan = (...excluded: (Seeded | undefined)[]) =>
      newest.filter((r) => !excluded.map(ref).includes(r) && r !== ref(row.after));
    // from: 0.1 microsecond above the row `at` is above it, so only the row one microsecond later is in (rounding the text would keep `at`).
    expect(await list("&granted_from=2026-11-06T00:00:00.5000001Z")).toEqual([ref(row.after)]);
    expect(await list("&granted_from=2026-11-06T00:00:00.5000009Z")).toEqual([ref(row.after)]);
    // from: 0.1 microsecond above the row `before` is above it (rounding the text would keep `before`).
    expect(await list("&granted_from=2026-11-06T00:00:00.4999991Z")).toEqual([
      ref(row.after),
      ref(row.at),
    ]);
    expect(await list("&granted_from=2026-11-06T00:00:00.4999999Z")).toEqual([
      ref(row.after),
      ref(row.at),
    ]);
    // from: nine digits that are exactly the instant of `at` are not rounded.
    expect(await list("&granted_from=2026-11-06T00:00:00.500000000Z")).toEqual([
      ref(row.after),
      ref(row.at),
    ]);
    // to: 0.9 microsecond above the row `at` is below the row `after` (rounding the text would let `after` in).
    expect(await list("&granted_to=2026-11-06T00:00:00.5000009Z")).toEqual(olderThan());
    expect((await list("&granted_to=2026-11-06T00:00:00.5000009Z")).slice(0, 2)).toEqual([
      ref(row.at),
      ref(row.before),
    ]);
    // to: 0.9 microsecond above the row `before` is below the row `at` (rounding the text would let `at` in).
    expect(await list("&granted_to=2026-11-06T00:00:00.4999999Z")).toEqual(olderThan(row.at));
    expect((await list("&granted_to=2026-11-06T00:00:00.4999999Z")).slice(0, 1)).toEqual([
      ref(row.before),
    ]);
    // to: 0.1 microsecond above `at` still keeps `at` and drops `after`.
    expect(await list("&granted_to=2026-11-06T00:00:00.5000001Z")).toEqual(olderThan());
    // Both: a range inside one microsecond holds no row (rounding both texts would give `at` and `after`).
    expect(
      await list(
        "&granted_from=2026-11-06T00:00:00.5000001Z&granted_to=2026-11-06T00:00:00.5000009Z",
      ),
    ).toEqual([]);
    // Both: the exact instant of `at` written with nine digits is `at` alone.
    expect(
      await list(
        "&granted_from=2026-11-06T00:00:00.500000000Z&granted_to=2026-11-06T00:00:00.500000000Z",
      ),
    ).toEqual([ref(row.at)]);
    // The same instant spelled with a longer fraction gives the same page as the short spelling.
    for (const spelled of [
      "2026-11-06T00:00:00.500Z",
      "2026-11-06T00:00:00.500000Z",
      "2026-11-06T00:00:00.5000000Z",
      "2026-11-06T00:00:00.500000000Z",
    ])
      expect(await list(`&granted_from=${spelled}&granted_to=${spelled}`), spelled).toEqual([
        ref(row.at),
      ]);
    // A page walk with a 7-digit bound pages through the rows the instant selects, once each, with the cursor it issued.
    const walked = await readAll(
      appFor(adm1),
      1,
      "&granted_from=2026-11-06T00:00:00.4999991Z&granted_to=2026-11-06T00:00:00.5000009Z",
    );
    expect(refsOf(walked)).toEqual([ref(row.at)]);
    const wide = await readAll(
      appFor(adm1),
      1,
      "&granted_from=2026-11-06T00:00:00.4999991Z&granted_to=2026-11-06T00:00:00.5000019Z",
    );
    expect(refsOf(wide)).toEqual([ref(row.after), ref(row.at)]);
  });

  it("TC-API-ADM-ROL-001-004 (e3) the edges of the calendar are bounds the database compares, never a 400 or a 500: granted_from 0000-01-01 (1 BC) or 0001-01-01 and granted_to 9999-12-31T23:59:59.999999 (also .9999999, which rounds down) select every row; granted_to in year 0000 or at 0001-01-01 and a granted_from that rounds up into year 10000 select none; a reversed range among them is an empty page (SPEC-110 §48.3, UCR-110-025 item 5)", async () => {
    const app = appFor(adm1);
    const everyRow = expectedRefs(() => true);
    for (const query of [
      "&granted_from=0000-01-01T00:00:00Z",
      "&granted_from=0000-12-31T23:59:59.9999999Z",
      "&granted_from=0001-01-01T00:00:00Z",
      "&granted_from=0001-01-01T00:00:00.000000Z",
      "&granted_to=9999-12-31T23:59:59.999999Z",
      "&granted_to=9999-12-31T23:59:59.9999999Z",
      "&granted_from=0000-01-01T00:00:00Z&granted_to=9999-12-31T23:59:59.9999999Z",
      "&granted_from=0001-01-01T00:00:00Z&granted_to=9999-12-31T23:59:59.999999Z",
    ]) {
      const page = await pageOf(await app.list(`?limit=100${query}`));
      expect(
        page.items.map((item) => item.role_assignment_ref),
        query,
      ).toEqual(everyRow);
    }
    for (const query of [
      "&granted_to=0000-01-01T00:00:00Z",
      "&granted_to=0000-02-29T12:00:00Z",
      "&granted_to=0000-12-31T23:59:59.9999999Z",
      "&granted_to=0001-01-01T00:00:00Z",
      "&granted_from=9999-12-31T23:59:59.999999Z",
      "&granted_from=9999-12-31T23:59:59.9999991Z",
      "&granted_from=9999-12-31T23:59:59.9999999Z",
      "&granted_from=0001-01-01T00:00:00Z&granted_to=0000-01-01T00:00:00Z",
      "&granted_from=9999-12-31T23:59:59.9999999Z&granted_to=9999-12-31T23:59:59.999999Z",
    ]) {
      const page = await pageOf(await app.list(`?limit=100${query}`));
      expect(page, query).toEqual({ items: [], page: { next_cursor: null, has_more: false } });
    }
  });

  it("TC-API-ADM-ROL-001-004 (e4) a bound in year 0000 or 10000 is a statement, not a refusal, and the store's conversion of the canonical instant is the instant PostgreSQL holds: 0000-12-31T23:59:59.999999 is the last microsecond of 1 BC, 0000-02-29 exists, 0001-01-01 is after 1 BC and 10000-01-01T00:00:00 is after 9999-12-31T23:59:59.999999 (compared by PostgreSQL)", async () => {
    const watched = failingStatement(runtime.pool, /(?!)/, sqlstateError("XX000"));
    const app = appFor(adm1, watched.pool);
    const statementsBefore = watched
      .statements()
      .filter((text) => /role_assignments/.test(text)).length;
    const status = async (query: string) => (await app.list(`?limit=100${query}`)).status;
    for (const query of [
      "&granted_to=0000-12-31T23:59:59.999999Z",
      "&granted_from=0000-12-31T23:59:59.999999Z",
      "&granted_from=9999-12-31T23:59:59.9999991Z",
    ])
      expect(await status(query), query).toBe(200);
    // Every bound reached the database: one statement each.
    expect(
      watched.statements().filter((text) => /role_assignments/.test(text)).length -
        statementsBefore,
    ).toBe(3);
    // The bound each spelling becomes, compared by PostgreSQL itself with the store's own conversion of the canonical instant.
    const holds = async (canonical: string, op: ">=" | "<=", row: string) =>
      (
        await admin.query<{ ok: boolean }>(`SELECT $1::timestamptz ${op} $2::timestamptz AS ok`, [
          row,
          postgresInstant(canonical),
        ])
      ).rows[0]?.ok;
    const lastOf1Bc = "0001-12-31 23:59:59.999999+00 BC";
    expect(await holds("0000-12-31T23:59:59.999999Z", "<=", lastOf1Bc)).toBe(true);
    expect(await holds("0000-12-31T23:59:59.999999Z", ">=", lastOf1Bc)).toBe(true);
    expect(await holds("0001-01-01T00:00:00.000000Z", ">=", lastOf1Bc)).toBe(false);
    expect(await holds("0000-01-01T00:00:00.000000Z", ">=", "0001-01-01 00:00:00+00 BC")).toBe(
      true,
    );
    expect(await holds("0000-02-29T00:00:00.000000Z", "<=", "0001-02-29 00:00:00+00 BC")).toBe(
      true,
    );
    expect(await holds("10000-01-01T00:00:00.000000Z", ">=", "10000-01-01 00:00:00+00")).toBe(true);
    expect(await holds("10000-01-01T00:00:00.000000Z", ">=", "9999-12-31 23:59:59.999999+00")).toBe(
      false,
    );
    expect(await holds("9999-12-31T23:59:59.999999Z", "<=", "10000-01-01 00:00:00+00")).toBe(false);
  });

  it("TC-API-ADM-ROL-001-004 (f) a cursor of a filtered page is good for the same filter and any limit and is 400 VALIDATION_FAILED (details null, no data) for another filter, for none and for another Operation's key; a filtered walk shows exactly the filtered rows once", async () => {
    const app = appFor(adm1);
    const first = await pageOf(await app.list("?limit=2&role=STAFF"));
    expect(first.page.has_more).toBe(true);
    const token = first.page.next_cursor as string;
    const same = await app.list(`?limit=5&role=STAFF&cursor=${token}`);
    expect(same.status).toBe(200);
    expect((await pageOf(same)).items.map((item) => item.role_assignment_ref)).toEqual(
      expectedRefs((s) => s.role === "STAFF").slice(2, 7),
    );
    for (const other of [
      `?role=ADMINISTRATOR&cursor=${token}`,
      `?cursor=${token}`,
      `?role=STAFF&state=ACTIVE&cursor=${token}`,
      `?role=STAFF&target_profile_ref=${adm2.ref}&cursor=${token}`,
      `?role=STAFF&granted_from=2026-11-01T00:00:00.000Z&cursor=${token}`,
    ]) {
      const res = await app.list(other);
      expect(res.status, other).toBe(400);
      const text = await res.text();
      const body = JSON.parse(text) as { data?: unknown; error: unknown };
      expect(body.error, other).toMatchObject({ code: "VALIDATION_FAILED", details: null });
      expect(body, other).not.toHaveProperty("data");
      expect(text, other).not.toContain(token);
    }
    // A cursor signed by the test with another key is refused by the database-backed app too.
    const forged = issueRoleCursor(
      { sortKey: "2026-11-03T00:00:00.000000Z", roleAssignmentRef: row.s3?.ref as string },
      {},
      syntheticCursorKey(21, 1),
    );
    expect((await app.list(`?cursor=${forged}`)).status).toBe(400);
    // The same walk with another Administrator's session sees the same rows (the list is not a per-Profile list).
    expect(refsOf(await readAll(appFor(adm2), 3, "&role=STAFF"))).toEqual(
      expectedRefs((s) => s.role === "STAFF"),
    );
  });

  it("TC-API-ADM-ROL-001-004 (g) the answer shows no Email, display name, Auth Subject or Internal ID: the display-name marker and every Auth Subject written to the database are absent from every page, and every value is a UUID, an enum, an instant or null", async () => {
    const authSubjects = [adm1, adm2, outsider, ...Object.values(staff)].map((p) => p.authSubject);
    const pages = await readAll(appFor(adm1), 3);
    const text = JSON.stringify(pages);
    expect(text).not.toContain(NAME_MARKER);
    expect(text).not.toContain("@");
    for (const subject of authSubjects) expect(text).not.toContain(subject);
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
    for (const item of pages.flatMap((page) => page.items)) {
      for (const key of ["role_assignment_ref", "target_profile_ref"] as const)
        expect(item[key]).toMatch(UUID);
      for (const key of ["granted_by_profile_ref", "revoked_by_profile_ref"] as const)
        if (item[key] !== null) expect(item[key]).toMatch(UUID);
      expect(item.granted_at).toMatch(INSTANT);
      if (item.revoked_at !== null) expect(item.revoked_at).toMatch(INSTANT);
      expect(["STAFF", "ADMINISTRATOR"]).toContain(item.role);
      expect(["ACTIVE", "REVOKED"]).toContain(item.state);
    }
  });

  it("TC-API-ADM-ROL-001-004 (h) the database decides nothing about who may read: a Principal that is not an Administrator is 403 and no Role Assignment statement is sent, and an Administrator Principal whose own row is among the rows reads them all", async () => {
    const watched = failingStatement(runtime.pool, /(?!)/, sqlstateError("XX000"));
    const staffOnly = await appFor(adm1, watched.pool, ["STAFF"]).list();
    expect(staffOnly.status).toBe(403);
    expect((await errorOf(staffOnly)).code).toBe("AUTHORIZATION_DENIED");
    const noRole = await appFor(adm1, watched.pool, []).list("?foo=1");
    expect(noRole.status).toBe(403);
    expect(watched.statements().filter((text) => /role_assignments/.test(text))).toEqual([]);
    const self = await pageOf(await appFor(adm1).list("?limit=100"));
    expect(self.items.map((item) => item.target_profile_ref)).toContain(adm1.ref);
  });

  it("TC-API-ADM-ROL-001-004 (i) a row inserted after the first page is read is not in the remaining pages and shifts nothing (no duplicate, no gap); a fresh walk shows it first", async () => {
    const app = appFor(adm1);
    const first = await pageOf(await app.list("?limit=3"));
    const token = first.page.next_cursor as string;
    const newcomer = await seedNamedProfile(admin, `${NAME_MARKER}-late`);
    const added = await seedRoleAssignment(admin, {
      profile: newcomer,
      role: "STAFF",
      state: "ACTIVE",
      grantedBy: adm1,
      grantedAt: at(20),
    });
    try {
      const rest = await pageOf(await app.list(`?limit=100&cursor=${token}`));
      const expected = expectedRefs(() => true);
      expect([...first.items, ...rest.items].map((item) => item.role_assignment_ref)).toEqual(
        expected,
      );
      expect(rest.items.map((item) => item.role_assignment_ref)).not.toContain(added.ref);
      const fresh = await pageOf(await app.list("?limit=100"));
      expect(fresh.items[0]?.role_assignment_ref).toBe(added.ref);
      expect(fresh.items).toHaveLength(expected.length + 1);
    } finally {
      await admin.query("DELETE FROM app.role_assignments WHERE id = $1::bigint", [added.id]);
      await admin.query("DELETE FROM app.business_profiles WHERE id = $1::bigint", [newcomer.id]);
    }
  });

  it("TC-API-ADM-ROL-001-004 (j) the list is read as app_api_runtime, whose privileges on the two tables it reads are what migration 0001 and SPEC-180 22.2 give it: table-level SELECT, INSERT and UPDATE and no DELETE, TRUNCATE, REFERENCES or TRIGGER; no CREATE in the app schema; the Business API's other runtime roles have none (has_table_privilege, the pool is that role)", async () => {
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
    for (const table of ["app.role_assignments", "app.business_profiles"]) {
      expect(await privilegesOf("app_api_runtime", table), table).toEqual(
        only(["SELECT", "INSERT", "UPDATE"]),
      );
      for (const role of ["app_email_runtime", "app_reconciliation_runtime"])
        expect(await privilegesOf(role, table), `${role} ${table}`).toEqual(only([]));
    }
    expect(
      (
        await admin.query(
          "SELECT has_schema_privilege('app_api_runtime', 'app', 'CREATE') AS can_create",
        )
      ).rows[0].can_create,
    ).toBe(false);
    // The connection the list uses is that role, is no superuser and cannot DELETE (the statement matches no row, so
    // nothing is deleted even if the privilege were there).
    const who = await runtime.pool.query(
      `SELECT current_user AS name, r.rolsuper, r.rolcreaterole, r.rolcreatedb, r.rolbypassrls
         FROM pg_roles r WHERE r.rolname = current_user`,
    );
    expect(who.rows).toEqual([
      {
        name: "app_api_runtime",
        rolsuper: false,
        rolcreaterole: false,
        rolcreatedb: false,
        rolbypassrls: false,
      },
    ]);
    await expect(
      runtime.pool.query("DELETE FROM app.role_assignments WHERE false"),
    ).rejects.toMatchObject({ code: "42501" });
  });
});

// The injected failures of the list statement, labelled for the test names (the same set as the order list's).
const STATEMENT_FAULTS: [string, string | undefined][] = [
  ["an error with no SQLSTATE", undefined],
  ["XX000", "XX000"],
  ["42501 (a missing privilege)", "42501"],
  ["57014 (a statement timeout)", "57014"],
  ["08006 (a lost connection)", "08006"],
  ["40001 (a serialization failure)", "40001"],
  ["P0001", "P0001"],
];

/** The production logger with a capturing sink on `pool` (an event its schema rejects is dropped silently by logDatabase). */
function captureDatabaseLog(pool: Pool): string[] {
  const lines: string[] = [];
  observeDatabase(
    pool,
    createLogger(
      { service: "API", environment: "test", actor_type: "AUTHENTICATED_USER" },
      (line) => {
        lines.push(line);
      },
    ),
  );
  return lines;
}

/** The one event a failure of a single read is recorded as (SPEC-160 §17, §23, OBS-DB-001 / 002; the same table as the Order list). */
function expectedFailureEvent(code: string | undefined): Record<string, unknown> {
  if (code === "57014")
    return {
      event_name: "reliability.timeout.occurred",
      level: "ERROR",
      failure_class: "TEMPORARY_FAILURE",
      sqlstate: "57014",
    };
  if (code === undefined || code.startsWith("08"))
    return {
      event_name: "db.availability.failed",
      level: "ERROR",
      failure_class: "TEMPORARY_FAILURE",
      ...(code === undefined ? {} : { sqlstate: code }),
    };
  if (code === "40001")
    return {
      event_name: "db.statement.completed",
      level: "ERROR",
      failure_class: "TEMPORARY_FAILURE",
      sqlstate: code,
    };
  return {
    event_name: "db.statement.completed",
    level: "ERROR",
    failure_class: null,
    error_code: "UNEXPECTED_INTERNAL_ERROR",
    sqlstate: code,
  };
}

const databaseEventsOf = (lines: string[]): Record<string, unknown>[] =>
  lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter(
      (event) =>
        event.event_name === "reliability.timeout.occurred" ||
        event.event_name === "db.availability.failed" ||
        event.event_name === "db.statement.completed",
    );

describe("TC-REL-DB-009-009 a failure of the Role Assignment list read is a 503, never a 404 or an empty 200 (API-ADM-ROL-001, REL-DB-009, REL-DB-010, SPEC-110 §48 / §51)", () => {
  async function actor(): Promise<SeededProfile> {
    const profile = await seedNamedProfile(admin, `${NAME_MARKER}-failure`);
    await seedRoleAssignment(admin, {
      profile,
      role: "ADMINISTRATOR",
      state: "ACTIVE",
      grantedBy: null,
      grantedAt: "2026-10-01T00:00:00.000000Z",
    });
    return profile;
  }

  it("TC-REL-DB-009-009 (a) a Pool that cannot connect (a closed loopback port) answers 503 DATABASE_TEMPORARY_FAILURE for the list, with and without a cursor, retryable, with no data and Cache-Control no-store: a bad connection is not an empty list", async () => {
    const profile = await actor();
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
      const cursor = issueRoleCursor({
        sortKey: "2026-12-01T00:00:00.000000Z",
        roleAssignmentRef: "00000000-0000-4000-8000-000000000999",
      });
      const attempts = [
        await appFor(profile, pool).list(),
        await appFor(profile, pool).list(`?cursor=${cursor}`),
      ];
      for (const res of attempts) {
        expect(res.status).toBe(503);
        expect(res.headers.get("Cache-Control")).toBe(CACHE);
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

  it("TC-REL-DB-009-009 (b) with app.role_assignments held in ACCESS EXCLUSIVE MODE by the administrator and a short statement_timeout, the list statement is cancelled (57014): 503 DATABASE_TEMPORARY_FAILURE with one timeout observation under role_assignments.list, not an empty 200, and the pool answers normally once the lock is gone", async () => {
    const profile = await actor();
    const application = "r39x-l2-4a-list-timeout";
    const pool = runtimePool(url as string, ca, 2, {
      statementMs: 1500,
      lockMs: 0,
      applicationName: application,
    });
    try {
      const events: LogEvent[] = [];
      observeDatabase(pool, { log: (event) => events.push(event) });
      const app = appFor(profile, pool);
      const before = await fingerprintAllTables(admin);
      const res = await readBlockedBy(
        admin,
        "app.role_assignments",
        application,
        () => app.list(),
        connect,
      );
      expect(res.status).toBe(503);
      const text = await res.text();
      const body = JSON.parse(text) as {
        data?: unknown;
        error: { code: string; retryable: boolean };
      };
      expect(body.error).toMatchObject({ code: "DATABASE_TEMPORARY_FAILURE", retryable: true });
      expect(body).not.toHaveProperty("data");
      expect(text).not.toContain(profile.ref);
      expect(events.filter((event) => event.event_name === "reliability.timeout.occurred")).toEqual(
        [
          expect.objectContaining({
            query_name: "role_assignments.list",
            sqlstate: "57014",
            failure_class: "TEMPORARY_FAILURE",
          }),
        ],
      );
      expect(JSON.stringify(events)).not.toContain("canceling statement");
      expect(await fingerprintAllTables(admin)).toEqual(before);
      const again = await pageOf(await app.list());
      expect(again.items.length).toBeGreaterThan(0);
    } finally {
      await pool.end();
    }
  });

  for (const [label, code] of STATEMENT_FAULTS)
    it(`TC-REL-DB-009-009 (c) the list statement fails with ${label}: a temporary failure is 503 DATABASE_TEMPORARY_FAILURE and any other is 500 INTERNAL_ERROR, never a 404 or a 200, and the failure is recorded once under role_assignments.list with its class (SPEC-160 §23, OBS-DB-001 / 002 / 003)`, async () => {
      const profile = await actor();
      const fault = failingStatement(runtime.pool, /role_assignments/, sqlstateError(code));
      const lines = captureDatabaseLog(fault.pool);
      const before = await fingerprintAllTables(admin);
      const res = await appFor(profile, fault.pool).list();
      const temporary = code === undefined || ["57014", "08006", "40001"].includes(code);
      expect(res.status).toBe(temporary ? 503 : 500);
      expect(res.headers.get("Cache-Control")).toBe(CACHE);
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
      expect(databaseEventsOf(lines)).toEqual([
        expect.objectContaining({
          ...expectedFailureEvent(code),
          result: "FAILED",
          is_retry: false,
          attempt_number: 1,
          query_name: "role_assignments.list",
          duration_ms: expect.any(Number),
        }),
      ]);
      const logged = lines.join("\n");
      expect(logged).not.toContain("synthetic-owner-order-fault");
      expect(logged).not.toMatch(/select|from app\./i);
    });
});

describe("TC-API-ADM-ROL-001-009 an Asia/Tokyo business day is the instants the Web sends, and the server does not widen a bound to a business day (API-ADM-ROL-001, API-QRY-001, SPEC-110 §48.3, UCR-110-025)", () => {
  // Tokyo is UTC+9 with no daylight saving: the business day 2026-12-22 is 2026-12-21T15:00:00.000000Z to
  // 2026-12-22T14:59:59.999999Z. These rows are the only ones in December, so the December ranges below see nothing else.
  const TOKYO_22_FIRST = "2026-12-21T15:00:00.000000Z";
  const TOKYO_22_LAST = "2026-12-22T14:59:59.999999Z";
  let actor: SeededProfile;
  const row: Record<string, Seeded> = {};

  beforeAll(async () => {
    actor = await seedNamedProfile(admin, `${NAME_MARKER}-tokyo-actor`);
    const instants: [string, string][] = [
      ["tokyo21Last", "2026-12-21T14:59:59.999999Z"],
      ["tokyo22First", TOKYO_22_FIRST],
      ["utcMidnight22", "2026-12-22T00:00:00.000000Z"],
      ["tokyo22Last", TOKYO_22_LAST],
      ["tokyo23First", "2026-12-22T15:00:00.000000Z"],
    ];
    for (const [name, grantedAt] of instants) {
      const profile = await seedNamedProfile(admin, `${NAME_MARKER}-tokyo-${name}`);
      row[name] = await seedRoleAssignment(admin, {
        profile,
        role: "STAFF",
        state: "ACTIVE",
        grantedBy: null,
        grantedAt,
      });
    }
  });

  const ref = (name: string): string => (row[name] as Seeded).ref;
  const list = async (query: string) =>
    (await pageOf(await appFor(actor).list(`?limit=100${query}`))).items.map(
      (item) => item.role_assignment_ref,
    );

  it("TC-API-ADM-ROL-001-009 (a) the first and the last instant of the Tokyo day 2026-12-22, sent as UTC instants, select exactly the rows of that day, both ends included: not the last microsecond of the 21st nor the first of the 23rd", async () => {
    expect(await list(`&granted_from=${TOKYO_22_FIRST}&granted_to=${TOKYO_22_LAST}`)).toEqual([
      ref("tokyo22Last"),
      ref("utcMidnight22"),
      ref("tokyo22First"),
    ]);
    // The same day walked one row at a time: each row once, in order.
    const pages = await readAll(
      appFor(actor),
      1,
      `&granted_from=${TOKYO_22_FIRST}&granted_to=${TOKYO_22_LAST}`,
    );
    expect(refsOf(pages)).toEqual([ref("tokyo22Last"), ref("utcMidnight22"), ref("tokyo22First")]);
  });

  it("TC-API-ADM-ROL-001-009 (b) a bound at UTC midnight is that instant, not the Tokyo business day around it: granted_from=2026-12-22T00:00:00Z leaves out the rows of the Tokyo morning before it, granted_to=2026-12-22T00:00:00Z leaves out the rows after it up to the end of the Tokyo day, and the two together select the one row at the instant", async () => {
    expect(await list("&granted_from=2026-12-22T00:00:00Z")).toEqual([
      ref("tokyo23First"),
      ref("tokyo22Last"),
      ref("utcMidnight22"),
    ]);
    expect(
      await list("&granted_from=2026-12-01T00:00:00Z&granted_to=2026-12-22T00:00:00Z"),
    ).toEqual([ref("utcMidnight22"), ref("tokyo22First"), ref("tokyo21Last")]);
    expect(
      await list("&granted_from=2026-12-22T00:00:00Z&granted_to=2026-12-22T00:00:00Z"),
    ).toEqual([ref("utcMidnight22")]);
  });

  it("TC-API-ADM-ROL-001-009 (c) a business date or an instant with a +09:00 offset is not a bound: 400 VALIDATION_FAILED with no data, so the server never guesses a business day", async () => {
    for (const query of [
      "?granted_from=2026-12-22",
      "?granted_to=2026-12-22",
      "?granted_from=2026-12-22T00:00:00%2B09:00",
    ]) {
      const res = await appFor(actor).list(query);
      expect(res.status, query).toBe(400);
      expect((await errorOf(res)).code, query).toBe("VALIDATION_FAILED");
    }
  });
});

describe("TC-API-ADM-ROL-001-010 a list page that holds an out-of-range granted_at or revoked_at is 500, and the pages before it are unchanged (API-ADM-ROL-001, API-QRY-005, DEV-API-003, SPEC-110 §10, §16, §21)", () => {
  async function scene() {
    await resetRoleWorld(admin);
    const actor = await seedNamedProfile(admin, `${NAME_MARKER}-range-actor`);
    const first = await seedRoleAssignment(admin, {
      profile: actor,
      role: "ADMINISTRATOR",
      state: "ACTIVE",
      grantedBy: null,
      grantedAt: at(3),
    });
    const older = await seedRoleAssignment(admin, {
      profile: await seedNamedProfile(admin, `${NAME_MARKER}-range-s`),
      role: "STAFF",
      state: "REVOKED",
      grantedBy: actor,
      grantedAt: at(2),
      revokedAt: at(2, "500000"),
      revokedBy: actor,
    });
    return { actor, first, older };
  }
  const expectOutOfRange500 = async (res: Response) => {
    expect(res.status).toBe(500);
    const text = await res.text();
    const body = JSON.parse(text) as { data?: unknown; error: { code: string; details: unknown } };
    expect(body.error).toMatchObject({ code: "INTERNAL_ERROR", details: null });
    expect(body).not.toHaveProperty("data");
    expect(res.headers.get("X-Request-Id")).toBeTruthy();
    expect(body.error).toMatchObject({ request_id: res.headers.get("X-Request-Id") });
    for (const marker of ["out-of-range", "0044-03-15"]) expect(text).not.toContain(marker);
  };

  it.each(["granted_at", "revoked_at"] as const)(
    "TC-API-ADM-ROL-001-010 the second row's %s is BC: the first page is 200, the page holding the row is 500, and no row changes",
    async (column) => {
      const { actor, first, older } = await scene();
      await setInstant(admin, `role_assignments.${column}`, older.ref, BC_INSTANT);
      const before = await fingerprintAllTables(admin);
      const app = appFor(actor);
      const page = await pageOf(await app.list("?limit=1"));
      expect(page.items.map((item) => item.role_assignment_ref)).toEqual([first.ref]);
      await expectOutOfRange500(await app.list(`?limit=1&cursor=${page.page.next_cursor}`));
      expect(await fingerprintAllTables(admin)).toEqual(before);
    },
  );
});
