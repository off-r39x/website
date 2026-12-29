import { describe, expect, it } from "vitest";
import {
  type AnnouncementListRowLike,
  type AnnouncementRig,
  type AnnouncementRigOptions,
  announcementRig,
  announcementRow,
  bearer,
  createRecordingAnnouncementStore,
  DETAIL_KEYS,
  detailData,
  ITEM_KEYS,
  itemData,
  PROFILE_REF,
  publishedRow,
  ref,
  rolePrincipal,
  TITLE_MARKER,
} from "../harness/api/announcement-rig.ts";
import { errorOf } from "../harness/api/owner-order-detail.ts";
import { issueRoleCursor } from "../harness/api/role-assignment-rig.ts";

// PR-L2-5c-1 C1 (TC-API-ADM-CNT-009-003 .. 005, TC-API-ADM-CNT-010-001 and 010-102, G4): the HTTP contract of API-ADM-CNT-009
// (GET /api/v1/admin/announcements) and API-ADM-CNT-010 (GET /api/v1/admin/announcements/{announcement_ref}), SPEC-110 §46,
// §46.1, §48.3.10, §12, §24, §41 API-ADM-READ-004, SPEC-160 §36.3 / §37, on createApp with a stub Principal source, a recording
// Announcement store, a recording Capability denial store and the in-memory rate limit. Written before the routes exist, so
// each case fails until PR-L2-5c-1 C4 (the paths are not Operations and the dependency is unknown). Every refusal also asserts
// the store was not read (TST-GEN-002). Synthetic data only.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NIL_UUID = "00000000-0000-0000-0000-000000000000";
const MAX_UUID = "ffffffff-ffff-ffff-ffff-ffffffffffff";

/** A never published DRAFT, a PUBLISHED row and an ARCHIVED row that keeps its published_at. */
const threeRows = (): AnnouncementListRowLike[] => [
  announcementRow(1),
  publishedRow(2),
  publishedRow(3, { state: "ARCHIVED" }),
];
const rigWith = (rows: AnnouncementListRowLike[], options: AnnouncementRigOptions = {}) =>
  announcementRig({ store: createRecordingAnnouncementStore(rows), ...options });

type ListBody = {
  data: {
    items: { announcement_ref: string }[];
    page: { next_cursor: string | null; has_more: boolean };
  };
};
const listData = async (res: Response) => {
  expect(res.status).toBe(200);
  return ((await res.json()) as ListBody).data;
};
const refsOf = (data: ListBody["data"]) => data.items.map((item) => item.announcement_ref);
const storeReads = (r: AnnouncementRig) =>
  r.announcements.listCalls.length + r.announcements.getCalls.length;

describe("TC-API-ADM-CNT-009-003 only a verified Administrator with public_content.manage reads the Announcements (INV-010-08, SEC-AZ-009, SPEC-110 §24, §46.1 の10, SPEC-160 §36.3)", () => {
  it("TC-API-ADM-CNT-009-003 (a) no token is 401 AUTHENTICATION_REQUIRED and an unverified Email is 403 EMAIL_VERIFICATION_REQUIRED, for both Operations; the store is not read and no denial is audited", async () => {
    for (const [headers, kind, status, code] of [
      [{}, "admin", 401, "AUTHENTICATION_REQUIRED"],
      [bearer, "admin_unverified", 403, "EMAIL_VERIFICATION_REQUIRED"],
    ] as const) {
      const r = rigWith(threeRows(), { principal: () => rolePrincipal(kind) });
      for (const res of [
        await r.listAnnouncements("", headers),
        await r.getAnnouncement(ref(0xc01), headers),
      ]) {
        expect(res.status, code).toBe(status);
        expect((await errorOf(res)).code).toBe(code);
      }
      expect(storeReads(r), code).toBe(0);
      expect(r.denials.calls, code).toEqual([]);
    }
  });

  it("TC-API-ADM-CNT-009-003 (b) a Staff-only Principal and a Principal with no Role are 403 AUTHORIZATION_DENIED with no data; the store is not read and exactly one Capability denial is handed to the denial store, the detail with the reference as its target", async () => {
    for (const [kind, actorType] of [
      ["staff_only", "STAFF"],
      ["no_role", "AUTHENTICATED_USER"],
    ] as const) {
      for (const [operationId, targetRef, read] of [
        ["API-ADM-CNT-009", null, (r: AnnouncementRig) => r.listAnnouncements()],
        [
          "API-ADM-CNT-010",
          ref(0xc0a),
          (r: AnnouncementRig) => r.getAnnouncement(ref(0xc0a).toUpperCase()),
        ],
      ] as const) {
        const r = rigWith(threeRows(), { principal: () => rolePrincipal(kind) });
        const res = await read(r);
        expect(res.status, `${kind} ${operationId}`).toBe(403);
        const body = (await res.json()) as { data?: unknown; error: { code: string } };
        expect(body.error.code).toBe("AUTHORIZATION_DENIED");
        expect(body).not.toHaveProperty("data");
        expect(storeReads(r)).toBe(0);
        expect(r.denials.calls, `${kind} ${operationId}`).toEqual([
          {
            operationId,
            capability: "public_content.manage",
            requestId: res.headers.get("X-Request-Id"),
            operationExecutionId: expect.stringMatching(UUID),
            actorType,
            actorProfileRef: PROFILE_REF,
            targetType: "PUBLIC_CONTENT",
            targetRef,
          },
        ]);
      }
    }
  });

  it("TC-API-ADM-CNT-009-003 (c) an Administrator, with or without the Staff Role, gets 200 with Cache-Control no-store from both Operations and no denial is audited", async () => {
    for (const kind of ["admin", "admin_and_staff"] as const) {
      const r = rigWith(threeRows(), { principal: () => rolePrincipal(kind) });
      for (const res of [await r.listAnnouncements(), await r.getAnnouncement(ref(0xc01))]) {
        expect(res.status, kind).toBe(200);
        expect(res.headers.get("Cache-Control"), kind).toBe("no-store");
      }
      expect(r.denials.calls, kind).toEqual([]);
    }
  });
});

describe("TC-API-ADM-CNT-009-004 the Announcement list pages with a signed cursor bound to the Operation and the state filter (API-ADM-CNT-009, API-QRY-004, API-QRY-005, API-ADM-READ-001, SPEC-110 §46.1 の9)", () => {
  const rows = (): AnnouncementListRowLike[] => [
    announcementRow(1),
    announcementRow(2),
    publishedRow(3),
    publishedRow(4),
    announcementRow(5, { publishedAt: "2026-12-04T00:00:00.000Z" }),
  ];
  // NULL first (reference desc), then published_at desc.
  const ORDER = [ref(0xc02), ref(0xc01), ref(0xc05), ref(0xc04), ref(0xc03)];

  it("TC-API-ADM-CNT-009-004 (a) the page is { data: { items, page }, meta: { request_id } }, every item is exactly the five keys, and the store is asked once with limit 30, no state and no position", async () => {
    const r = rigWith(rows());
    const res = await r.listAnnouncements();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { items: Record<string, unknown>[] } };
    const byRef = new Map(rows().map((row) => [row.announcementRef, row]));
    expect(body).toEqual({
      data: {
        items: ORDER.map((id) => itemData(byRef.get(id) as AnnouncementListRowLike)),
        page: { next_cursor: null, has_more: false },
      },
      meta: { request_id: res.headers.get("X-Request-Id") },
    });
    for (const item of body.data.items) expect(Object.keys(item).sort()).toEqual(ITEM_KEYS);
    expect(r.announcements.listCalls).toEqual([{ limit: 30 }]);
  });

  it("TC-API-ADM-CNT-009-004 (b) the next cursor continues after the last item, over the NULL section and into the dated one, and limit may change between pages", async () => {
    const r = rigWith(rows());
    const first = await listData(await r.listAnnouncements("?limit=1"));
    expect(refsOf(first)).toEqual([ORDER[0]]);
    expect(first.page.has_more).toBe(true);
    const second = await listData(
      await r.listAnnouncements(`?limit=2&cursor=${first.page.next_cursor}`),
    );
    expect(refsOf(second)).toEqual(ORDER.slice(1, 3));
    const third = await listData(
      await r.listAnnouncements(`?limit=100&cursor=${second.page.next_cursor}`),
    );
    expect(refsOf(third)).toEqual(ORDER.slice(3));
    expect(third.page).toEqual({ next_cursor: null, has_more: false });
    expect(r.announcements.listCalls.map((call) => call.after)).toEqual([
      undefined,
      { publishedAt: null, announcementRef: ORDER[0] },
      { publishedAt: "2026-12-04T00:00:00.000000Z", announcementRef: ORDER[2] },
    ]);
    expect(r.announcements.listCalls.map((call) => call.limit)).toEqual([1, 2, 100]);
  });

  it("TC-API-ADM-CNT-009-004 (c) the state filter reaches the store, and its cursor continues only the same filter", async () => {
    const r = rigWith(rows());
    const first = await listData(await r.listAnnouncements("?state=DRAFT&limit=2"));
    expect(refsOf(first)).toEqual([ORDER[0], ORDER[1]]);
    const next = await listData(
      await r.listAnnouncements(`?state=DRAFT&cursor=${first.page.next_cursor}`),
    );
    expect(refsOf(next)).toEqual([ref(0xc05)]);
    expect(r.announcements.listCalls[0]).toEqual({ state: "DRAFT", limit: 2 });
    expect(r.announcements.listCalls[1]).toEqual({
      state: "DRAFT",
      limit: 30,
      after: { publishedAt: null, announcementRef: ORDER[1] },
    });
  });

  it("TC-API-ADM-CNT-009-004 (d) a tampered cursor, a cursor of another state filter, of another Operation or a free string is 400 VALIDATION_FAILED (details null) and the store is not read for it; it is never the first page", async () => {
    const r = rigWith(rows());
    const draft = (await listData(await r.listAnnouncements("?state=DRAFT&limit=1"))).page
      .next_cursor as string;
    const all = (await listData(await r.listAnnouncements("?limit=1"))).page.next_cursor as string;
    const reads = storeReads(r);
    const flipped = `${all.slice(0, 5)}${all[5] === "A" ? "B" : "A"}${all.slice(6)}`;
    const foreign = issueRoleCursor({
      sortKey: "2026-12-01T00:00:00.000000Z",
      roleAssignmentRef: ref(0x701),
    });
    for (const query of [
      `?cursor=${flipped}`,
      `?cursor=${all.slice(0, -1)}`,
      `?state=DRAFT&cursor=${all}`,
      `?cursor=${draft}`,
      `?state=PUBLISHED&cursor=${draft}`,
      `?cursor=${foreign}`,
      "?cursor=synthetic-not-a-cursor",
    ]) {
      const res = await r.listAnnouncements(query);
      expect(res.status, query).toBe(400);
      expect(await errorOf(res), query).toMatchObject({
        code: "VALIDATION_FAILED",
        details: null,
      });
    }
    expect(storeReads(r)).toBe(reads);
  });

  it("TC-API-ADM-CNT-009-004 (e) an unknown query key, a bad state and a limit outside 1..100 are 400 VALIDATION_FAILED and the store is not read", async () => {
    const r = rigWith(rows());
    for (const query of ["?sort=title", "?state=draft", "?limit=0", "?limit=101", "?offset=1"]) {
      const res = await r.listAnnouncements(query);
      expect(res.status, query).toBe(400);
      expect((await errorOf(res)).code, query).toBe("VALIDATION_FAILED");
    }
    expect(storeReads(r)).toBe(0);
  });
});

describe("TC-API-ADM-CNT-009-005 the Announcement reads fail closed (API-ADM-CNT-009, API-ADM-CNT-010, API-QRY-005, INF-SEC-007)", () => {
  const expectUnavailable = async (res: Response, code: string) => {
    expect(res.status).toBe(503);
    const body = (await res.json()) as { data?: unknown; error: Record<string, unknown> };
    expect(body.error).toMatchObject({ code, retryable: true });
    expect(body).not.toHaveProperty("data");
  };

  it("TC-API-ADM-CNT-009-005 (a) an app with no Announcement store is 503 TEMPORARY_UNAVAILABLE for both Operations", async () => {
    const r = rigWith(threeRows(), { omitStore: true });
    await expectUnavailable(await r.listAnnouncements(), "TEMPORARY_UNAVAILABLE");
    await expectUnavailable(await r.getAnnouncement(ref(0xc01)), "TEMPORARY_UNAVAILABLE");
  });

  it("TC-API-ADM-CNT-009-005 (b) an app with no list cursor key is 503 TEMPORARY_UNAVAILABLE for the list, before the Principal source and the store are read", async () => {
    const r = rigWith(threeRows(), { omitCursorKey: true });
    await expectUnavailable(await r.listAnnouncements(), "TEMPORARY_UNAVAILABLE");
    expect(r.principalReads()).toBe(0);
    expect(storeReads(r)).toBe(0);
  });

  it("TC-API-ADM-CNT-009-005 (c) an unavailable store is 503 DATABASE_TEMPORARY_FAILURE for both Operations, never an empty list or a 404", async () => {
    const r = rigWith(threeRows());
    r.announcements.setList({ kind: "unavailable" });
    r.announcements.setDetail({ kind: "unavailable" });
    await expectUnavailable(await r.listAnnouncements(), "DATABASE_TEMPORARY_FAILURE");
    await expectUnavailable(await r.getAnnouncement(ref(0xc01)), "DATABASE_TEMPORARY_FAILURE");
    expect(storeReads(r)).toBe(2);
  });
});

describe("TC-API-ADM-CNT-010-001 the Announcement detail is exactly six keys, and a reference that names nothing is 404 (API-ADM-CNT-010, SPEC-110 §46)", () => {
  it("TC-API-ADM-CNT-010-001 (a) a DRAFT, a PUBLISHED and an ARCHIVED Announcement are 200 with { announcement_ref, title, body, state, published_at, updated_at } and the body as stored", async () => {
    const r = rigWith(threeRows());
    for (const row of threeRows()) {
      const res = await r.getAnnouncement(row.announcementRef);
      expect(res.status, row.state).toBe(200);
      const body = (await res.json()) as { data: Record<string, unknown> };
      expect(body).toEqual({
        data: detailData(row),
        meta: { request_id: res.headers.get("X-Request-Id") },
      });
      expect(Object.keys(body.data).sort()).toEqual(DETAIL_KEYS);
    }
    expect(r.announcements.getCalls).toEqual(threeRows().map((row) => row.announcementRef));
  });

  it("TC-API-ADM-CNT-010-001 (b) an unknown reference is 404 RESOURCE_NOT_FOUND; an upper-case reference reaches the store in lower case", async () => {
    const r = rigWith([announcementRow(10)]);
    const missing = await r.getAnnouncement(ref(0xcff));
    expect(missing.status).toBe(404);
    expect((await errorOf(missing)).code).toBe("RESOURCE_NOT_FOUND");
    expect((await r.getAnnouncement(ref(0xc0a).toUpperCase())).status).toBe(200);
    expect(r.announcements.getCalls).toEqual([ref(0xcff), ref(0xc0a)]);
  });

  it("TC-API-ADM-CNT-010-001 (c) a nil, max or non-UUID reference is 400 VALIDATION_FAILED and the store is not read", async () => {
    const r = rigWith(threeRows());
    for (const bad of [NIL_UUID, MAX_UUID, "synthetic-not-a-uuid"]) {
      const res = await r.getAnnouncement(bad);
      expect(res.status, bad).toBe(400);
      expect((await errorOf(res)).code, bad).toBe("VALIDATION_FAILED");
    }
    expect(storeReads(r)).toBe(0);
  });
});

describe("TC-API-ADM-CNT-010-102 a stored row that does not match the response schema is 500 INTERNAL_ERROR, for the detail and for the whole list (API-ADM-READ-004, UCR-110-031, SPEC-160 §37)", () => {
  /** Rows the store hands over that SPEC-110 §41 API-ADM-READ-004 item 1 refuses. */
  const invalid: [string, Record<string, unknown>][] = [
    ["published_at in year 10000", { publishedAt: "10000-01-01T00:00:00.000Z" }],
    ["published_at in year 0000", { publishedAt: "0000-01-01T00:00:00.000Z" }],
    ["updated_at in year 0000", { updatedAt: "0000-12-31T23:59:59.999Z" }],
    ["published_at out of range", { publishedAt: "out-of-range" }],
    ["updated_at out of range", { updatedAt: "out-of-range" }],
    ["PUBLISHED with no published_at", { state: "PUBLISHED", publishedAt: null }],
    ["unknown state", { state: "DELETED" }],
    ["nil reference", { announcementRef: NIL_UUID }],
    ["max reference", { announcementRef: MAX_UUID }],
    ["version 0 reference", { announcementRef: "00000000-0000-0000-8000-000000000abc" }],
    ["upper-case reference", { announcementRef: ref(0xcab).toUpperCase() }],
    ["title not a string", { title: null }],
  ];
  const badRow = (overrides: Record<string, unknown>): AnnouncementListRowLike =>
    ({ ...publishedRow(9), ...overrides }) as AnnouncementListRowLike;
  const expectIntegrityFailure = async (r: AnnouncementRig, res: Response, label: string) => {
    expect(res.status, label).toBe(500);
    const text = await res.text();
    const body = JSON.parse(text) as { data?: unknown; error: Record<string, unknown> };
    expect(body.error, label).toMatchObject({
      code: "INTERNAL_ERROR",
      retryable: false,
      details: null,
    });
    expect(body, label).not.toHaveProperty("data");
    expect(text, label).not.toContain(TITLE_MARKER);
    expect(r.lines.join("\n"), label).not.toContain(TITLE_MARKER);
    expect(r.denials.calls, label).toEqual([]);
  };

  it("TC-API-ADM-CNT-010-102 (a) the list that holds one such row, among valid rows, is 500 as a whole: no item is returned, no row is dropped and no value is guessed", async () => {
    for (const [label, overrides] of invalid) {
      const r = rigWith([]);
      r.announcements.setList({
        kind: "listed",
        announcements: [announcementRow(1), badRow(overrides), publishedRow(2)],
        hasMore: false,
      });
      await expectIntegrityFailure(r, await r.listAnnouncements(), label);
      expect(r.announcements.listCalls, label).toHaveLength(1);
    }
  });

  it("TC-API-ADM-CNT-010-102 (b) the detail of such a row is 500", async () => {
    for (const [label, overrides] of invalid) {
      const r = rigWith([]);
      const { sortKey: _sortKey, ...announcement } = badRow(overrides);
      r.announcements.setDetail({ kind: "found", announcement });
      await expectIntegrityFailure(r, await r.getAnnouncement(ref(0xc09)), label);
    }
  });

  it("TC-API-ADM-CNT-010-102 (b2) the first and the last instants of years 0001-9999 are 200 from the list and the detail (the control of year 0000 and year 10000)", async () => {
    for (const [label, overrides] of [
      [
        "year 0001",
        { publishedAt: "0001-01-01T00:00:00.000Z", updatedAt: "0001-01-01T00:00:00.000Z" },
      ],
      [
        "year 9999",
        { publishedAt: "9999-12-31T23:59:59.999Z", updatedAt: "9999-12-31T23:59:59.999Z" },
      ],
    ] as const) {
      const r = rigWith([]);
      const row = badRow(overrides);
      r.announcements.setList({ kind: "listed", announcements: [row], hasMore: false });
      expect((await r.listAnnouncements()).status, label).toBe(200);
      const { sortKey: _sortKey, ...announcement } = row;
      r.announcements.setDetail({ kind: "found", announcement });
      expect((await r.getAnnouncement(ref(0xc09))).status, label).toBe(200);
    }
  });

  it("TC-API-ADM-CNT-010-102 (c) a store that answers internal (two or more Events) is 500 INTERNAL_ERROR for both Operations", async () => {
    const r = rigWith(threeRows());
    r.announcements.setList({ kind: "internal" });
    r.announcements.setDetail({ kind: "internal" });
    await expectIntegrityFailure(r, await r.listAnnouncements(), "list");
    await expectIntegrityFailure(r, await r.getAnnouncement(ref(0xc01)), "detail");
  });
});
