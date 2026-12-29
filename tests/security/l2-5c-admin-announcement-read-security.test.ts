// PR-L2-5c-1 (PR #193 review; TC-API-ADM-CNT-009-201 and 009-202, G5): who reads the Announcement administration
// (API-ADM-CNT-009, GET /api/v1/admin/announcements, and API-ADM-CNT-010, GET /api/v1/admin/announcements/{announcement_ref})
// and what an answer shows, SPEC-110 §24, §46, §46.1, §41 API-ADM-READ-004, SPEC-160 §36.3, SPEC-060 AR-ROLE-012, SPEC-140
// SEC-AZ-009 / SEC-API-029, on createApp with a stub Principal source, a recording Announcement store, a recording Capability
// denial store and the in-memory rate limit (no database). The guard's own behaviour (dependencies, failed Audit, target
// normalization of every shape) is TC-SEC-AZ-009-001; these cases check the two routes. Every refusal asserts the store was
// not read (TST-GEN-002). Synthetic data only.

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
  ITEM_KEYS,
  PROFILE_REF,
  publishedRow,
  type RolePrincipalKind,
  ref,
  rolePrincipal,
} from "../harness/api/announcement-rig.ts";
import { errorOf } from "../harness/api/owner-order-detail.ts";
import { capabilityDenials, failClosedOf } from "../harness/api/role-assignment-rig.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NIL_UUID = "00000000-0000-0000-0000-000000000000";
const TARGET = ref(0xc0a);

const HIDDEN_DRAFT = announcementRow(1, {
  title: "synthetic-hidden-draft-title",
  body: "synthetic-hidden-draft-body",
});
const HIDDEN_ARCHIVED = publishedRow(2, {
  state: "ARCHIVED",
  title: "synthetic-hidden-archived-title",
  body: "synthetic-hidden-archived-body",
});
const rows = (): AnnouncementListRowLike[] => [HIDDEN_DRAFT, HIDDEN_ARCHIVED, publishedRow(3)];
/** What a refusal must not show of the unpublished rows. */
const HIDDEN = [HIDDEN_DRAFT, HIDDEN_ARCHIVED].flatMap((row) => [
  row.title,
  row.body,
  row.announcementRef,
]);

const rigWith = (stored: AnnouncementListRowLike[], options: AnnouncementRigOptions = {}) =>
  announcementRig({ store: createRecordingAnnouncementStore(stored), ...options });
const rigAs = (kind: RolePrincipalKind) =>
  rigWith(rows(), { principal: () => rolePrincipal(kind) });
const storeReads = (r: AnnouncementRig) =>
  r.announcements.listCalls.length + r.announcements.getCalls.length;

/** Both Operations: the denial's target is the normalized reference of the detail and null for the list. */
const OPERATIONS = [
  {
    operationId: "API-ADM-CNT-009",
    targetRef: null,
    read: (r: AnnouncementRig, headers?: Record<string, string>) =>
      r.listAnnouncements("", headers),
  },
  {
    operationId: "API-ADM-CNT-010",
    targetRef: TARGET,
    read: (r: AnnouncementRig, headers?: Record<string, string>) =>
      r.getAnnouncement(TARGET.toUpperCase(), headers),
  },
] as const;

const expectRefusal = async (res: Response, status: number, code: string, label: string) => {
  expect(res.status, label).toBe(status);
  const text = await res.text();
  const body = JSON.parse(text) as { data?: unknown; error: Record<string, unknown> };
  expect(body.error, label).toMatchObject({ code, retryable: false, details: null });
  expect(body, label).not.toHaveProperty("data");
  for (const value of HIDDEN) expect(text, label).not.toContain(value);
};

describe("TC-API-ADM-CNT-009-201 API-ADM-CNT-009 and 010 are read only by a signed-in, verified Principal with public_content.manage, judged on every request and before anything the request says (SEC-AZ-009, AR-ROLE-012, SPEC-110 §24, §46.1 の10, SPEC-160 §36.3)", () => {
  it("TC-API-ADM-CNT-009-201 (a) no token, a token that fails verification and a header that is not Bearer are 401 AUTHENTICATION_REQUIRED for both Operations; neither the Principal source nor the store is read and no denial is audited", async () => {
    const headerSets: Record<string, string>[] = [
      {},
      { Authorization: "Bearer e30.e30.YmFk" },
      { Authorization: "Bearer synthetic-not-a-token" },
      { Authorization: "Basic c3ludGhldGlj" },
    ];
    for (const headers of headerSets)
      for (const { operationId, read } of OPERATIONS) {
        const label = `${operationId} ${headers.Authorization ?? "none"}`;
        const r = rigAs("admin");
        await expectRefusal(await read(r, headers), 401, "AUTHENTICATION_REQUIRED", label);
        expect(r.principalReads(), label).toBe(0);
        expect(storeReads(r), label).toBe(0);
        expect(r.denials.calls, label).toEqual([]);
      }
  });

  it("TC-API-ADM-CNT-009-201 (b) an Administrator whose Email is not verified is 403 EMAIL_VERIFICATION_REQUIRED for both Operations; the store is not read and no denial is audited", async () => {
    for (const { operationId, read } of OPERATIONS) {
      const r = rigAs("admin_unverified");
      await expectRefusal(await read(r), 403, "EMAIL_VERIFICATION_REQUIRED", operationId);
      expect(storeReads(r), operationId).toBe(0);
      expect(r.denials.calls, operationId).toEqual([]);
    }
  });

  it("TC-API-ADM-CNT-009-201 (c) a Principal with no Role and a Staff-only Principal are 403 AUTHORIZATION_DENIED (details null, retryable false); the store is not read, one CAPABILITY_DENIED event is logged and one denial Audit is written, the detail with the lower-cased reference as its target and the list with none", async () => {
    for (const [kind, actorType] of [
      ["no_role", "AUTHENTICATED_USER"],
      ["staff_only", "STAFF"],
    ] as const)
      for (const { operationId, targetRef, read } of OPERATIONS) {
        const label = `${kind} ${operationId}`;
        const r = rigAs(kind);
        const res = await read(r);
        const requestId = res.headers.get("X-Request-Id");
        await expectRefusal(res, 403, "AUTHORIZATION_DENIED", label);
        expect(storeReads(r), label).toBe(0);
        expect(capabilityDenials(r.records), label).toHaveLength(1);
        expect(r.denials.calls, label).toEqual([
          {
            operationId,
            capability: "public_content.manage",
            requestId,
            operationExecutionId: expect.stringMatching(UUID),
            actorType,
            actorProfileRef: PROFILE_REF,
            targetType: "PUBLIC_CONTENT",
            targetRef,
          },
        ]);
      }
  });

  it("TC-API-ADM-CNT-009-201 (d) a verified Principal with no Business Profile is 403 AUTHORIZATION_DENIED even with an Administrator row; the store is not read and, with no Actor to name, no denial Audit is written", async () => {
    for (const { operationId, read } of OPERATIONS) {
      const r = rigAs("admin_no_profile");
      await expectRefusal(await read(r), 403, "AUTHORIZATION_DENIED", operationId);
      expect(storeReads(r), operationId).toBe(0);
      expect(r.denials.calls, operationId).toEqual([]);
    }
  });

  it("TC-API-ADM-CNT-009-201 (e) the Capability is judged before the query, the cursor and the path reference: a caller without it gets 403, never 400, for a bad query, an unknown parameter, a forged cursor, a good cursor and a bad reference alike, and the store is not read", async () => {
    const first = await rigAs("admin").listAnnouncements("?limit=1");
    expect(first.status).toBe(200);
    const cursor = ((await first.json()) as { data: { page: { next_cursor: string } } }).data.page
      .next_cursor;
    // The control: the cursor is good, so only the Capability refuses it below.
    expect((await rigAs("admin").listAnnouncements(`?cursor=${cursor}`)).status).toBe(200);
    for (const kind of ["no_role", "staff_only"] as const) {
      for (const query of [
        "?limit=0",
        "?foo=1",
        "?state=draft",
        "?cursor=synthetic-forged",
        `?cursor=${cursor}`,
        `?state=DRAFT&cursor=${cursor}`,
      ]) {
        const r = rigAs(kind);
        const res = await r.listAnnouncements(query);
        await expectRefusal(res, 403, "AUTHORIZATION_DENIED", `${kind} ${query}`);
        expect(storeReads(r), `${kind} ${query}`).toBe(0);
      }
      for (const bad of ["synthetic-not-a-uuid", NIL_UUID]) {
        const r = rigAs(kind);
        await expectRefusal(
          await r.getAnnouncement(bad),
          403,
          "AUTHORIZATION_DENIED",
          `${kind} ${bad}`,
        );
        expect(storeReads(r), `${kind} ${bad}`).toBe(0);
        expect(
          r.denials.calls.map((call) => call.targetRef),
          `${kind} ${bad}`,
        ).toEqual([null]);
      }
    }
  });

  it("TC-API-ADM-CNT-009-201 (f) the Role is read for every request: after the Administrator Role is revoked the next list and detail are 403 and the store is not read again", async () => {
    let kind: RolePrincipalKind = "admin";
    const r = rigWith(rows(), { principal: () => rolePrincipal(kind) });
    expect((await r.listAnnouncements()).status).toBe(200);
    expect((await r.getAnnouncement(HIDDEN_DRAFT.announcementRef)).status).toBe(200);
    expect(storeReads(r)).toBe(2);
    kind = "staff_only";
    await expectRefusal(await r.listAnnouncements(), 403, "AUTHORIZATION_DENIED", "list");
    await expectRefusal(
      await r.getAnnouncement(HIDDEN_DRAFT.announcementRef),
      403,
      "AUTHORIZATION_DENIED",
      "detail",
    );
    expect(storeReads(r)).toBe(2);
    expect(r.denials.calls).toHaveLength(2);
    expect(r.principalReads()).toBe(4);
  });

  it("TC-API-ADM-CNT-009-201 (g) an Administrator is 200 from both Operations with no CAPABILITY_DENIED event, no fail-closed event and no denial Audit", async () => {
    for (const kind of ["admin", "admin_and_staff"] as const) {
      const r = rigAs(kind);
      expect((await r.listAnnouncements()).status, kind).toBe(200);
      expect((await r.getAnnouncement(HIDDEN_DRAFT.announcementRef)).status, kind).toBe(200);
      expect(capabilityDenials(r.records), kind).toEqual([]);
      expect(failClosedOf(r.records), kind).toEqual([]);
      expect(r.denials.calls, kind).toEqual([]);
      expect(storeReads(r), kind).toBe(2);
    }
  });
});

/** Database values a store could carry along that no answer may show. */
const INTERNAL = {
  id: 900100200,
  eventId: 900100300,
  event_id: 900100400,
  eventRef: ref(0xe01),
  event_ref: ref(0xe02),
};
const withInternal = (row: AnnouncementListRowLike): AnnouncementListRowLike => ({
  ...row,
  ...INTERNAL,
});
const numbersIn = (value: unknown): number[] => {
  if (typeof value === "number") return [value];
  if (value && typeof value === "object") return Object.values(value).flatMap(numbersIn);
  return [];
};

describe("TC-API-ADM-CNT-009-202 the answers of API-ADM-CNT-009 and 010 show the allow-listed keys only, and a refusal or an integrity failure shows nothing of an unpublished Announcement (SEC-API-029, API-ADM-READ-004, SPEC-110 §46, §55)", () => {
  it("TC-API-ADM-CNT-009-202 (a) the list is { items, page } with five keys per item and the detail six keys, with no internal id, event id or number even when the store hands them over", async () => {
    const stored = rows().map(withInternal);
    const r = rigWith(stored);
    const listed = await r.listAnnouncements();
    expect(listed.status).toBe(200);
    const listBody = (await listed.json()) as {
      data: { items: Record<string, unknown>[]; page: Record<string, unknown> };
    };
    expect(Object.keys(listBody).sort()).toEqual(["data", "meta"]);
    expect(Object.keys(listBody.data).sort()).toEqual(["items", "page"]);
    expect(Object.keys(listBody.data.page).sort()).toEqual(["has_more", "next_cursor"]);
    expect(listBody.data.items).toHaveLength(stored.length);
    for (const item of listBody.data.items) expect(Object.keys(item).sort()).toEqual(ITEM_KEYS);
    expect(numbersIn(listBody.data)).toEqual([]);

    const { sortKey: _sortKey, ...announcement } = withInternal(HIDDEN_DRAFT);
    r.announcements.setDetail({ kind: "found", announcement });
    const detail = await r.getAnnouncement(HIDDEN_DRAFT.announcementRef, bearer);
    expect(detail.status).toBe(200);
    const detailBody = (await detail.json()) as { data: Record<string, unknown> };
    expect(Object.keys(detailBody).sort()).toEqual(["data", "meta"]);
    expect(Object.keys(detailBody.data).sort()).toEqual(DETAIL_KEYS);
    expect(numbersIn(detailBody.data)).toEqual([]);
  });

  it("TC-API-ADM-CNT-009-202 (b) the 401 and 403 answers of both Operations carry no title, body or reference of a DRAFT or ARCHIVED Announcement", async () => {
    for (const { operationId, read } of OPERATIONS) {
      await expectRefusal(
        await read(rigAs("admin"), {}),
        401,
        "AUTHENTICATION_REQUIRED",
        operationId,
      );
      for (const kind of ["no_role", "staff_only"] as const) {
        const r = rigAs(kind);
        await expectRefusal(await read(r), 403, "AUTHORIZATION_DENIED", `${operationId} ${kind}`);
      }
    }
    const r = rigAs("staff_only");
    await expectRefusal(
      await r.getAnnouncement(HIDDEN_ARCHIVED.announcementRef),
      403,
      "AUTHORIZATION_DENIED",
      "archived detail",
    );
  });

  it("TC-API-ADM-CNT-009-202 (c) the 500 of two or more Events and of a stored value the response schema refuses carries no title, body or reference of a DRAFT or ARCHIVED Announcement, in the answer or the Application Log", async () => {
    const expectHidden500 = async (r: AnnouncementRig, res: Response, label: string) => {
      await expectRefusal(res, 500, "INTERNAL_ERROR", label);
      for (const value of [HIDDEN_DRAFT.title, HIDDEN_DRAFT.body, HIDDEN_ARCHIVED.title])
        expect(r.lines.join("\n"), label).not.toContain(value);
      expect(r.lines.join("\n"), label).not.toContain(HIDDEN_ARCHIVED.body);
    };

    const events = rigWith(rows());
    events.announcements.setList({ kind: "internal" });
    events.announcements.setDetail({ kind: "internal" });
    await expectHidden500(events, await events.listAnnouncements(), "events list");
    await expectHidden500(
      events,
      await events.getAnnouncement(HIDDEN_DRAFT.announcementRef),
      "events detail",
    );

    for (const hidden of [HIDDEN_DRAFT, HIDDEN_ARCHIVED]) {
      const refused = { ...hidden, updatedAt: "out-of-range" };
      const r = rigWith(rows());
      r.announcements.setList({
        kind: "listed",
        announcements: [HIDDEN_DRAFT, HIDDEN_ARCHIVED, refused],
        hasMore: false,
      });
      await expectHidden500(r, await r.listAnnouncements(), `${hidden.state} list`);
      const { sortKey: _sortKey, ...announcement } = refused;
      r.announcements.setDetail({ kind: "found", announcement });
      await expectHidden500(
        r,
        await r.getAnnouncement(hidden.announcementRef),
        `${hidden.state} detail`,
      );
    }
  });
});
