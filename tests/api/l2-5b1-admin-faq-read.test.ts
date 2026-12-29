import { describe, expect, it } from "vitest";
import {
  bearer,
  createRecordingFaqItemStore,
  DETAIL_KEYS,
  type FaqRigOptions,
  faqRecord,
  faqRig,
  issueFaqCursor,
  LIST_ITEM_KEYS,
  listItemOf,
  MAX_REF,
  NIL_REF,
  openFaqCursor,
  PROFILE_REF,
  type RolePrincipalKind,
  ref,
  rolePrincipal,
  threeFaqs,
} from "../harness/api/faq-rig.ts";

// PR-L2-5b-1 C1 (TC-API-ADM-CNT-003-003, G4): the HTTP contract of API-ADM-CNT-003 (GET /api/v1/admin/faqs) and
// API-ADM-CNT-004 (GET /api/v1/admin/faqs/{faq_ref}) on createApp with a stub Principal source, a recording FAQ store and
// a recording Capability denial store (SPEC-110 §46, §46.1 items 9 / 10, §48.3.9, §12, §24, SPEC-140 SEC-AZ-009,
// AR-ROLE-012, SPEC-160 §36.3). Written before the routes exist, so each case fails until PR-L2-5b-1 C4. Every refusal
// also asserts the store was not read (TST-GEN-002). Synthetic data only.

const REF_1 = ref(0xa01);
const storeUnread = (rig: ReturnType<typeof faqRig>) => {
  expect(rig.faqs.listCalls).toEqual([]);
  expect(rig.faqs.readCalls).toEqual([]);
};
const rigAs = (kind: RolePrincipalKind, options: FaqRigOptions = {}) =>
  faqRig({ principal: () => rolePrincipal(kind), ...options });
const both = (rig: ReturnType<typeof faqRig>, headers: Record<string, string> = bearer) =>
  [
    ["API-ADM-CNT-003", () => rig.listFaqs("", headers)],
    ["API-ADM-CNT-004", () => rig.readFaq(REF_1, headers)],
  ] as const;
const assertFailure = async (
  res: Response,
  status: number,
  code: string,
  retryable: boolean,
  label = "",
) => {
  expect(res.status, label).toBe(status);
  const body = (await res.json()) as { data?: unknown; error: Record<string, unknown> };
  expect(body.error, label).toMatchObject({ code, retryable, details: null });
  expect(body, label).not.toHaveProperty("data");
};

describe("TC-API-ADM-CNT-003-003 the FAQ list and detail are read only by a verified Administrator with public_content.manage; every refusal leaves the store unread (API-ADM-CNT-003, API-ADM-CNT-004, SEC-AZ-009, AR-ROLE-012, SPEC-160 §36.3)", () => {
  it("TC-API-ADM-CNT-003-003 (a) no token and a bad token are 401 AUTHENTICATION_REQUIRED; the store and the Principal source are not read and no denial is written", async () => {
    for (const headers of [{}, { Authorization: "Bearer e30.e30.YmFk" }]) {
      const rig = faqRig();
      for (const [operation, send] of both(rig, headers as Record<string, string>))
        await assertFailure(await send(), 401, "AUTHENTICATION_REQUIRED", false, operation);
      storeUnread(rig);
      expect(rig.principalReads()).toBe(0);
      expect(rig.denials.calls).toEqual([]);
    }
  });

  it("TC-API-ADM-CNT-003-003 (b) an unverified Email is 403 EMAIL_VERIFICATION_REQUIRED and a Principal with no Business Profile is 403 AUTHORIZATION_DENIED, both without a denial Audit and without a read", async () => {
    for (const [kind, code] of [
      ["admin_unverified", "EMAIL_VERIFICATION_REQUIRED"],
      ["admin_no_profile", "AUTHORIZATION_DENIED"],
    ] as const) {
      const rig = rigAs(kind);
      for (const [operation, send] of both(rig))
        await assertFailure(await send(), 403, code, false, `${kind} ${operation}`);
      storeUnread(rig);
      expect(rig.denials.calls, kind).toEqual([]);
    }
  });

  it("TC-API-ADM-CNT-003-003 (c) a Staff-only Principal and a Principal with no Role are 403 AUTHORIZATION_DENIED, the store is not read, and exactly one denial is recorded per request with no target_ref", async () => {
    for (const [kind, actorType] of [
      ["staff_only", "STAFF"],
      ["no_role", "AUTHENTICATED_USER"],
    ] as const) {
      const rig = rigAs(kind);
      for (const [operation, send] of both(rig)) {
        const before = rig.denials.calls.length;
        await assertFailure(await send(), 403, "AUTHORIZATION_DENIED", false, operation);
        expect(rig.denials.calls.slice(before), `${kind} ${operation}`).toEqual([
          {
            operationId: operation,
            capability: "public_content.manage",
            requestId: expect.any(String),
            operationExecutionId: expect.any(String),
            actorType,
            actorProfileRef: PROFILE_REF,
            targetType: "PUBLIC_CONTENT",
            targetRef: null,
          },
        ]);
      }
      storeUnread(rig);
    }
  });

  it("TC-API-ADM-CNT-003-003 (d) the Capability is judged before the query, the cursor and the path: a caller without it gets 403, never 400, and a failed denial Audit does not change the answer", async () => {
    const good = issueFaqCursor({ sortOrder: 1, faqRef: REF_1 });
    for (const path of ["?limit=0", "?foo=1", "?state=X", "?cursor=forged", `?cursor=${good}`]) {
      const rig = rigAs("staff_only");
      await assertFailure(await rig.listFaqs(path), 403, "AUTHORIZATION_DENIED", false, path);
      storeUnread(rig);
    }
    for (const faqRef of [NIL_REF, "faq-1"]) {
      const rig = rigAs("staff_only");
      await assertFailure(await rig.readFaq(faqRef), 403, "AUTHORIZATION_DENIED", false, faqRef);
      storeUnread(rig);
    }
    for (const denialMode of ["temporary", "unexpected", "throws"] as const) {
      const rig = rigAs("no_role", { denialMode });
      await assertFailure(await rig.listFaqs(), 403, "AUTHORIZATION_DENIED", false, denialMode);
      expect(rig.auditWriteFailures.calls).toHaveLength(1);
      storeUnread(rig);
    }
  });

  it("TC-API-ADM-CNT-003-003 (e) an Administrator reads the list: the envelope, Cache-Control no-store, six keys per item, the store asked once with no filter, no position and limit 30", async () => {
    for (const kind of ["admin", "admin_and_staff"] as const) {
      const rig = rigAs(kind);
      const res = await rig.listFaqs();
      expect(res.status, kind).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      const body = (await res.json()) as {
        data: { items: Record<string, unknown>[]; page: unknown };
        meta: { request_id: string };
      };
      expect(body.data).toEqual({
        items: threeFaqs().map(listItemOf),
        page: { next_cursor: null, has_more: false },
      });
      for (const item of body.data.items) expect(Object.keys(item).sort()).toEqual(LIST_ITEM_KEYS);
      expect(rig.faqs.listCalls).toHaveLength(1);
      expect(rig.faqs.listCalls[0]?.filter.state).toBeUndefined();
      expect(rig.faqs.listCalls[0]?.page.after).toBeUndefined();
      expect(rig.faqs.listCalls[0]?.page.limit).toBe(30);
      expect(rig.denials.calls).toEqual([]);
    }
  });

  it("TC-API-ADM-CNT-003-003 (f) state and limit reach the store, the next_cursor carries [sort_order] and the FAQ reference, and a cursor reaches the store as the position", async () => {
    const rig = faqRig();
    const first = await rig.listFaqs("?limit=1");
    expect(first.status).toBe(200);
    const page = (
      (await first.json()) as { data: { page: { next_cursor: string; has_more: boolean } } }
    ).data.page;
    expect(page.has_more).toBe(true);
    expect(openFaqCursor(page.next_cursor)).toEqual({ sortOrder: 1, faqRef: REF_1 });
    expect((await rig.listFaqs(`?limit=100&cursor=${page.next_cursor}`)).status).toBe(200);
    expect(rig.faqs.listCalls[1]?.page).toEqual({
      after: { sortOrder: 1, faqRef: REF_1 },
      limit: 100,
    });
    expect((await rig.listFaqs("?state=PUBLISHED")).status).toBe(200);
    expect(rig.faqs.listCalls[2]?.filter).toEqual({ state: "PUBLISHED" });
    const filtered = issueFaqCursor({ sortOrder: 1, faqRef: REF_1 }, { state: "PUBLISHED" });
    expect((await rig.listFaqs(`?state=PUBLISHED&cursor=${filtered}`)).status).toBe(200);
  });

  it("TC-API-ADM-CNT-003-003 (g) a bad query or cursor of an Administrator is 400 VALIDATION_FAILED, never a first page, and the store is not read", async () => {
    const unfiltered = issueFaqCursor({ sortOrder: 1, faqRef: REF_1 });
    for (const query of [
      "?foo=1",
      "?sort=sort_order",
      "?order_by=sort_order",
      "?offset=0",
      "?event_id=1",
      "?state=",
      "?state=draft",
      "?state=DRAFT&state=DRAFT",
      "?limit=0",
      "?limit=101",
      "?limit=",
      "?cursor=",
      "?cursor=forged",
      `?state=DRAFT&cursor=${unfiltered}`,
    ]) {
      const rig = faqRig();
      await assertFailure(await rig.listFaqs(query), 400, "VALIDATION_FAILED", false, query);
      storeUnread(rig);
    }
  });

  it("TC-API-ADM-CNT-003-003 (h) the detail answers seven keys; an upper-case reference is read lower-cased; nil, max and a non-UUID are 400 before the store; an unknown reference is 404", async () => {
    const rig = faqRig();
    const res = await rig.readFaq(REF_1.toUpperCase());
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const data = ((await res.json()) as { data: Record<string, unknown> }).data;
    expect(data).toEqual(threeFaqs()[0]);
    expect(Object.keys(data).sort()).toEqual(DETAIL_KEYS);
    expect(rig.faqs.readCalls).toEqual([REF_1]);
    for (const faqRef of [NIL_REF, MAX_REF, "faq-1", `${REF_1}%20`])
      await assertFailure(await rig.readFaq(faqRef), 400, "VALIDATION_FAILED", false, faqRef);
    expect(rig.faqs.readCalls).toEqual([REF_1]);
    await assertFailure(await rig.readFaq(ref(0xaff)), 404, "RESOURCE_NOT_FOUND", false);
  });

  it("TC-API-ADM-CNT-003-003 (i) two or more Events are 500, an unavailable store or SQLSTATE 57014 is 503 DATABASE_TEMPORARY_FAILURE and a thrown error is 500; never an empty list or a 404", async () => {
    const cases: [string, (rig: ReturnType<typeof faqRig>) => void, number, string, boolean][] = [
      [
        "multiple_events",
        (rig) => {
          rig.faqs.setList({ kind: "multiple_events" });
          rig.faqs.setRead({ kind: "multiple_events" });
        },
        500,
        "INTERNAL_ERROR",
        false,
      ],
      [
        "unavailable",
        (rig) => rig.faqs.inject("FP.DB.INSIDE_STATEMENT"),
        503,
        "DATABASE_TEMPORARY_FAILURE",
        true,
      ],
      [
        "57014",
        (rig) => rig.faqs.inject("FAQ.STATEMENT_TIMEOUT"),
        503,
        "DATABASE_TEMPORARY_FAILURE",
        true,
      ],
      ["throws", (rig) => rig.faqs.inject("FAQ.STORE_THROWS"), 500, "INTERNAL_ERROR", false],
    ];
    for (const [label, arrange, status, code, retryable] of cases) {
      const rig = faqRig();
      arrange(rig);
      for (const [operation, send] of both(rig))
        await assertFailure(await send(), status, code, retryable, `${label} ${operation}`);
    }
  });

  it("TC-API-ADM-CNT-003-003 (j) a missing FAQ store or denial store is 503 TEMPORARY_UNAVAILABLE for both routes, and a missing list cursor key is 503 for the list", async () => {
    for (const options of [{ omitStore: true }, { omitDenials: true }] as const) {
      const rig = faqRig(options);
      for (const [operation, send] of both(rig))
        await assertFailure(await send(), 503, "TEMPORARY_UNAVAILABLE", true, operation);
      storeUnread(rig);
    }
    const noKey = faqRig({ omitCursorKey: true });
    for (const query of ["", `?cursor=${issueFaqCursor({ sortOrder: 1, faqRef: REF_1 })}`])
      await assertFailure(await noKey.listFaqs(query), 503, "TEMPORARY_UNAVAILABLE", true, query);
    storeUnread(noKey);
  });

  it("TC-API-ADM-CNT-003-003 (k) a row that fails the response schema is 500 INTERNAL_ERROR and nothing is sent, the valid rows of the page included", async () => {
    for (const [label, overrides] of [
      ["nil faq_ref", { faq_ref: NIL_REF }],
      ["negative sort_order", { sort_order: -1 }],
      ["out-of-range updated_at", { updated_at: "out-of-range" }],
      ["PUBLISHED without published_at", { state: "PUBLISHED" as const, published_at: null }],
      ["updated_at without milliseconds", { updated_at: "2026-12-01T00:00:00Z" }],
    ] as const) {
      const bad = faqRecord(2, overrides);
      const rig = faqRig({ store: createRecordingFaqItemStore([faqRecord(1)]) });
      rig.faqs.setList({
        kind: "listed",
        items: [listItemOf(faqRecord(1)), listItemOf(bad)],
        hasMore: false,
        lookahead: null,
      });
      rig.faqs.setRead({ kind: "found", faq: bad });
      for (const [operation, send] of both(rig)) {
        const res = await send();
        const text = await res.clone().text();
        await assertFailure(res, 500, "INTERNAL_ERROR", false, `${label} ${operation}`);
        expect(text, label).not.toContain("合成の質問");
      }
    }
  });

  it("TC-API-ADM-CNT-003-003 (l) a lookahead row that fails the response schema is 500 INTERNAL_ERROR with no item; a valid one is 200 with has_more true and is not in the page; null is has_more false", async () => {
    const listWith = async (lookahead: ReturnType<typeof listItemOf> | null) => {
      const rig = faqRig();
      rig.faqs.setList({
        kind: "listed",
        items: [listItemOf(faqRecord(1))],
        hasMore: lookahead !== null,
        lookahead,
      });
      const res = await rig.listFaqs("?limit=1");
      expect(rig.faqs.listCalls).toHaveLength(1);
      return res;
    };
    for (const [label, overrides] of [
      ["nil faq_ref", { faq_ref: NIL_REF }],
      ["negative sort_order", { sort_order: -1 }],
      ["out-of-range updated_at", { updated_at: "out-of-range" }],
      ["PUBLISHED without published_at", { state: "PUBLISHED" as const, published_at: null }],
    ] as const) {
      const res = await listWith(listItemOf(faqRecord(2, overrides)));
      const text = await res.clone().text();
      await assertFailure(res, 500, "INTERNAL_ERROR", false, label);
      expect(text, label).not.toContain("合成の質問");
    }

    type List = {
      data: { items: unknown[]; page: { next_cursor: string | null; has_more: boolean } };
    };
    const more = await listWith(listItemOf(faqRecord(2)));
    expect(more.status).toBe(200);
    const { data } = (await more.json()) as List;
    expect(data.items).toEqual([listItemOf(faqRecord(1))]);
    expect(data.page.has_more).toBe(true);
    expect(openFaqCursor(data.page.next_cursor as string)).toEqual({ sortOrder: 1, faqRef: REF_1 });

    const end = await listWith(null);
    expect(end.status).toBe(200);
    expect(((await end.json()) as List).data).toEqual({
      items: [listItemOf(faqRecord(1))],
      page: { next_cursor: null, has_more: false },
    });
  });

  // L2-5 common decision (2026-12-29): the response instants are the years 0001-9999 (SPEC-110 §41 API-ADM-READ-004 item 1), so
  // year 0000 is refused by the FAQ response schemas although the shared isoUtcTimestampSchema (of expected_updated_at) takes it.
  it("TC-API-ADM-CNT-003-003 (m) an instant of year 0000 is 500 INTERNAL_ERROR for the list, its lookahead row and the detail; the first instant of year 0001 and the last of year 9999 are 200 and sent unchanged", async () => {
    for (const [label, overrides] of [
      ["updated_at year 0000", { updated_at: "0000-01-01T00:00:00.000Z" }],
      ["updated_at last instant of year 0000", { updated_at: "0000-12-31T23:59:59.999Z" }],
      [
        "published_at year 0000",
        { state: "PUBLISHED" as const, published_at: "0000-06-01T00:00:00.000Z" },
      ],
    ] as const) {
      const bad = faqRecord(2, overrides);
      const rig = faqRig({ store: createRecordingFaqItemStore([faqRecord(1)]) });
      rig.faqs.setList({
        kind: "listed",
        items: [listItemOf(faqRecord(1)), listItemOf(bad)],
        hasMore: false,
        lookahead: null,
      });
      rig.faqs.setRead({ kind: "found", faq: bad });
      for (const [operation, send] of both(rig))
        await assertFailure(await send(), 500, "INTERNAL_ERROR", false, `${label} ${operation}`);
      const ahead = faqRig();
      ahead.faqs.setList({
        kind: "listed",
        items: [listItemOf(faqRecord(1))],
        hasMore: true,
        lookahead: listItemOf(bad),
      });
      await assertFailure(
        await ahead.listFaqs("?limit=1"),
        500,
        "INTERNAL_ERROR",
        false,
        `${label} lookahead`,
      );
    }
    for (const [label, overrides] of [
      ["updated_at first instant of year 0001", { updated_at: "0001-01-01T00:00:00.000Z" }],
      ["updated_at last instant of year 9999", { updated_at: "9999-12-31T23:59:59.999Z" }],
      [
        "published_at first instant of year 0001",
        { state: "PUBLISHED" as const, published_at: "0001-01-01T00:00:00.000Z" },
      ],
      [
        "published_at last instant of year 9999",
        { state: "PUBLISHED" as const, published_at: "9999-12-31T23:59:59.999Z" },
      ],
    ] as const) {
      const good = faqRecord(2, overrides);
      const rig = faqRig({ store: createRecordingFaqItemStore([faqRecord(1)]) });
      rig.faqs.setList({
        kind: "listed",
        items: [listItemOf(faqRecord(1)), listItemOf(good)],
        hasMore: false,
        lookahead: null,
      });
      rig.faqs.setRead({ kind: "found", faq: good });
      const list = await rig.listFaqs();
      expect(list.status, `${label} list`).toBe(200);
      expect(((await list.json()) as { data: { items: unknown[] } }).data.items, label).toEqual([
        listItemOf(faqRecord(1)),
        listItemOf(good),
      ]);
      const detail = await rig.readFaq(good.faq_ref);
      expect(detail.status, `${label} detail`).toBe(200);
      expect(((await detail.json()) as { data: unknown }).data, label).toEqual(good);
    }
  });
});
