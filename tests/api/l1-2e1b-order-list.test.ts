import { describe, expect, it } from "vitest";
import {
  bearer,
  createRecordingOwnerOrderStore,
  errorOf,
  issueListCursor,
  LIST_PATH,
  listItemData,
  listRow,
  type OwnerOrderListRowLike,
  type OwnerOrderRigOptions,
  openListCursor,
  orderPath,
  ownerOrderRig,
  PROFILE_REF,
  principalRow,
  ref,
  type StoredListRow,
  sortKeyOf,
  storedConfirmed,
  WEB,
} from "../harness/api/owner-order-detail.ts";
import { syntheticCursorKey } from "../harness/pagination.ts";

// PR-L1-2e-1b C1 (TC-API-003-207, G4): HTTP contract of API-ORD-001 (GET /api/v1/self/orders, SPEC-110 §31, §12, §48.3,
// §24, §51, UCR-110-019) on createApp with a stub Principal source, a recording OwnerOrderReadStore (listOwnerOrders) and
// the in-memory rate limit. Written before the route exists, so each case fails until PR-L1-2e-1b C4 (the list store
// method, the query schema and the route are not there; the path is not an Operation). Every refusal also asserts the
// store was not read (TST-GEN-002). The Principal is the verified one of the rig (Capability orders.self.read is
// AUTHENTICATED: the 403 that remains is the missing Business Profile, plan D-7 / O-1b-6). The app's list cursor key is the
// synthetic fill-13 version-1 key unless a case says otherwise (INF-SEC-007).

const OTHER_PROFILE = "00000000-0000-4000-8000-0000000000a4";
/** Rows of the verified Profile, newest first, one ms apart (ref 0x601 is the oldest). */
const at = (n: number) => `2026-12-01T00:00:0${n}.000Z`;
const rowN = (n: number, overrides: Partial<OwnerOrderListRowLike> = {}) =>
  listRow({ orderRef: ref(0x600 + n), createdAt: at(n), sortKey: sortKeyOf(at(n)), ...overrides });
const own = (row: OwnerOrderListRowLike, ownerProfileRef = PROFILE_REF): StoredListRow => ({
  ownerProfileRef,
  row,
});
const rigWithRows = (rows: StoredListRow[], options: OwnerOrderRigOptions = {}) => {
  const store = createRecordingOwnerOrderStore([]);
  store.setListRows(rows);
  return ownerOrderRig({ store, ...options });
};
const threeRows = () => [own(rowN(1)), own(rowN(2)), own(rowN(3))];
const withMeta = (res: Response, data: unknown) => ({
  data,
  meta: { request_id: res.headers.get("X-Request-Id") },
});

describe("TC-API-003-207 success: the §31 / §12 page of the verified Profile's Orders (API-ORD-001, DEV-API-003)", () => {
  it("TC-API-003-207 returns { data: { items, page }, meta: { request_id } } in the §31 shape, newest first, and reads the store once for the verified Profile with limit 30 and no position", async () => {
    const r = rigWithRows(threeRows());
    const res = await r.list();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(
      withMeta(res, {
        items: [rowN(3), rowN(2), rowN(1)].map(listItemData),
        page: { next_cursor: null, has_more: false },
      }),
    );
    expect(r.store.listCalls).toEqual([{ profileRef: PROFILE_REF, after: undefined, limit: 30 }]);
    expect(r.store.calls).toEqual([]);
  });

  it("TC-API-003-207 (c) limit 1 and limit 100 are accepted and reach the store as numbers; an empty query is limit 30", async () => {
    for (const [query, limit] of [
      ["", 30],
      ["?limit=1", 1],
      ["?limit=100", 100],
    ] as const) {
      const r = rigWithRows(threeRows());
      const res = await r.list(query);
      expect(res.status, query).toBe(200);
      expect(r.store.listCalls, query).toEqual([
        { profileRef: PROFILE_REF, after: undefined, limit },
      ]);
    }
  });

  it("TC-API-003-207 (d) a store row becomes a DTO of exactly seven keys, snake_case, with the outcome of its state and Money as strings; a line is { kind, name, quantity }", async () => {
    const states = [
      "PREPARED",
      "AWAITING_PAYMENT",
      "CONFIRMED",
      "PAYMENT_FAILED",
      "CANCELED",
      "EXPIRED",
      "REVIEW_REQUIRED",
    ] as const;
    const rows = states.map((state, index) => own(rowN(index + 1, { state })));
    const r = rigWithRows(rows);
    const res = await r.list("?limit=10");
    expect(res.status).toBe(200);
    const items = (await res.json()).data.items as Record<string, unknown>[];
    expect(items).toHaveLength(7);
    expect(items.map((item) => [item.state, item.outcome]).sort()).toEqual(
      [
        ["PREPARED", "PENDING"],
        ["AWAITING_PAYMENT", "PENDING"],
        ["CONFIRMED", "CONFIRMED"],
        ["PAYMENT_FAILED", "TERMINAL_FAILURE"],
        ["CANCELED", "TERMINAL_FAILURE"],
        ["EXPIRED", "TERMINAL_FAILURE"],
        ["REVIEW_REQUIRED", "REVIEW_REQUIRED"],
      ].sort(),
    );
    for (const item of items) {
      expect(Object.keys(item).sort()).toEqual([
        "created_at",
        "items",
        "order_ref",
        "outcome",
        "purpose",
        "state",
        "total",
      ]);
      expect(item.total).toEqual({ amount: "7500", currency: "JPY" });
      for (const line of item.items as Record<string, unknown>[])
        expect(Object.keys(line).sort()).toEqual(["kind", "name", "quantity"]);
    }
  });

  it("TC-API-003-207 (d) a Karaoke Order is listed with kind KARAOKE and quantity 1 and shows no slot, reservation or target reference", async () => {
    const karaoke = rowN(1, {
      purpose: "KARAOKE_PURCHASE",
      totalAmount: "3000",
      lines: [{ kind: "KARAOKE", name: "synthetic-karaoke-slot", quantity: 1 }],
    });
    const r = rigWithRows([own(karaoke)]);
    const res = await r.list();
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text).data.items).toEqual([listItemData(karaoke)]);
    for (const key of ["slot", "usage_start", "reservation_ref", "target_ref", "line_no"])
      expect(text, key).not.toContain(`"${key}"`);
  });

  it("TC-API-003-207 (d) a page with more rows has_more true and a next_cursor that opens, with the same key and Profile, to the last item's (sortKey, order_ref); the last page has null / false", async () => {
    const r = rigWithRows(threeRows());
    const first = await r.list("?limit=2");
    expect(first.status).toBe(200);
    const page = (await first.json()).data as {
      items: { order_ref: string }[];
      page: { next_cursor: string | null; has_more: boolean };
    };
    expect(page.items.map((item) => item.order_ref)).toEqual([ref(0x603), ref(0x602)]);
    expect(page.page.has_more).toBe(true);
    expect(page.page.next_cursor).toEqual(expect.any(String));
    expect(openListCursor(page.page.next_cursor as string)).toEqual({
      sortKey: sortKeyOf(at(2)),
      orderRef: ref(0x602),
    });
    expect(openListCursor(page.page.next_cursor as string, OTHER_PROFILE)).toBeUndefined();
    expect(
      openListCursor(page.page.next_cursor as string, PROFILE_REF, syntheticCursorKey(21, 1)),
    ).toBeUndefined();

    const second = await r.list(`?limit=2&cursor=${page.page.next_cursor}`);
    expect(second.status).toBe(200);
    const last = (await second.json()).data;
    expect(last.items.map((item: { order_ref: string }) => item.order_ref)).toEqual([ref(0x601)]);
    expect(last.page).toEqual({ next_cursor: null, has_more: false });
  });

  it("TC-API-003-207 (d) the next cursor is the store's last row even when the store answers hasMore with a fixed result, and no cursor is issued when hasMore is false", async () => {
    const r = rigWithRows([]);
    r.store.setList({ kind: "listed", orders: [rowN(2), rowN(1)], hasMore: true });
    const more = await r.list("?limit=2");
    expect(more.status).toBe(200);
    const token = (await more.json()).data.page.next_cursor as string;
    expect(openListCursor(token)).toEqual({ sortKey: sortKeyOf(at(1)), orderRef: ref(0x601) });
    r.store.setList({ kind: "listed", orders: [rowN(2), rowN(1)], hasMore: false });
    const done = await r.list("?limit=2");
    expect((await done.json()).data.page).toEqual({ next_cursor: null, has_more: false });
  });

  it("TC-API-003-207 (e) a valid cursor reaches the store as the decoded position, with the limit of the query (limit is not bound by the cursor)", async () => {
    const r = rigWithRows(threeRows());
    const token = issueListCursor({ sortKey: sortKeyOf(at(3)), orderRef: ref(0x603) });
    const res = await r.list(`?limit=5&cursor=${token}`);
    expect(res.status).toBe(200);
    expect(r.store.listCalls).toEqual([
      {
        profileRef: PROFILE_REF,
        after: { createdAt: sortKeyOf(at(3)), orderRef: ref(0x603) },
        limit: 5,
      },
    ]);
    expect(
      (await res.json()).data.items.map((item: { order_ref: string }) => item.order_ref),
    ).toEqual([ref(0x602), ref(0x601)]);
  });

  it("TC-API-003-207 (g') an empty list is a 200 with { items: [], page: { next_cursor: null, has_more: false } }, not a 404", async () => {
    const r = rigWithRows([]);
    const res = await r.list();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(
      withMeta(res, { items: [], page: { next_cursor: null, has_more: false } }),
    );
  });
});

describe("TC-API-003-207 authentication, authorization and configuration are decided before the store is read (SPEC-110 §24, §21, INF-SEC-007, DEV-API-005)", () => {
  it("TC-API-003-207 (a) no token is 401 AUTHENTICATION_REQUIRED, a bad token too, and neither reads the Principal or the store", async () => {
    const r = rigWithRows(threeRows());
    const none = await r.list("", {});
    expect(none.status).toBe(401);
    expect((await errorOf(none)).code).toBe("AUTHENTICATION_REQUIRED");
    const bad = await r.list("", { Authorization: "Bearer e30.e30.YmFk" });
    expect(bad.status).toBe(401);
    expect(r.store.listCalls).toEqual([]);
    expect(r.principalReads()).toBe(0);
  });

  it("TC-API-003-207 (a) an unverified Email is 403 EMAIL_VERIFICATION_REQUIRED and the store is not read", async () => {
    const r = rigWithRows(threeRows(), { principal: () => principalRow("unverified") });
    const res = await r.list();
    expect(res.status).toBe(403);
    expect((await errorOf(res)).code).toBe("EMAIL_VERIFICATION_REQUIRED");
    expect(r.store.listCalls).toEqual([]);
  });

  it("TC-API-003-207 (a) a verified Principal with no Business Profile is 403 AUTHORIZATION_DENIED (not an empty 200) and the store is not read", async () => {
    const r = rigWithRows(threeRows(), { principal: () => principalRow("no_profile") });
    const res = await r.list();
    expect(res.status).toBe(403);
    expect((await errorOf(res)).code).toBe("AUTHORIZATION_DENIED");
    expect(r.store.listCalls).toEqual([]);
  });

  it("TC-API-003-207 (b) an app given no ownerOrders dependency, and an app given no listCursorKey, are 503 TEMPORARY_UNAVAILABLE (retryable, details null), with and without a cursor, and neither the Principal source nor the store is read", async () => {
    const token = issueListCursor({ sortKey: sortKeyOf(at(3)), orderRef: ref(0x603) });
    for (const [label, options] of [
      ["no store", { omitStore: true }],
      ["no key", { omitCursorKey: true }],
    ] as const)
      for (const query of ["", "?limit=2", `?cursor=${token}`, "?limit=0"]) {
        const r = rigWithRows(threeRows(), options);
        const res = await r.list(query);
        expect(res.status, `${label} ${query}`).toBe(503);
        expect(await errorOf(res), `${label} ${query}`).toMatchObject({
          code: "TEMPORARY_UNAVAILABLE",
          retryable: true,
          details: null,
        });
        expect(r.principalReads(), `${label} ${query}`).toBe(0);
        expect(r.store.listCalls, `${label} ${query}`).toEqual([]);
      }
  });

  it("TC-API-003-207 the order of the guard is token, then Principal, then the store", async () => {
    const r = rigWithRows(threeRows());
    await r.list();
    const verify = r.order.indexOf("verify");
    const principal = r.order.indexOf("db");
    expect(verify).toBeGreaterThanOrEqual(0);
    expect(principal).toBeGreaterThan(verify);
    expect(r.store.listCalls).toHaveLength(1);
  });
});

describe("TC-API-003-207 (c) the query is limit and cursor only; anything else is 400 VALIDATION_FAILED before the store (SPEC-110 §12, §31, API-QRY-001)", () => {
  const BAD_QUERIES = [
    "?limit=0",
    "?limit=101",
    "?limit=-1",
    "?limit=abc",
    "?limit=1.5",
    "?limit=",
    "?cursor=",
    `?cursor=${"a".repeat(513)}`,
    "?limit=1&limit=2",
    "?cursor=a&cursor=b",
    `?profile_ref=${OTHER_PROFILE}`,
    "?customer_profile_id=1",
    "?sort=created_at",
    "?order_by=state",
    "?offset=1",
    "?page=2",
    "?session_id=cs_test_synthetic",
    "?foo=1",
    "?limit=10&foo=1",
    "?=1",
  ];
  for (const query of BAD_QUERIES)
    it(`TC-API-003-207 (c) ${query.slice(0, 40)} is 400 VALIDATION_FAILED with details null, no data, and the store is not read`, async () => {
      const r = rigWithRows(threeRows());
      const res = await r.list(query);
      expect(res.status).toBe(400);
      const text = await res.text();
      const body = JSON.parse(text) as {
        data?: unknown;
        error: { code: string; details: unknown; retryable: boolean };
      };
      expect(body.error).toMatchObject({
        code: "VALIDATION_FAILED",
        details: null,
        retryable: false,
      });
      expect(body).not.toHaveProperty("data");
      expect(r.store.listCalls).toEqual([]);
      expect(r.store.calls).toEqual([]);
    });
});

describe("TC-API-003-207 failures of the store (SPEC-110 §51, DEV-API-003, REL-DB-009)", () => {
  it("TC-API-003-207 (f) an unavailable store is 503 DATABASE_TEMPORARY_FAILURE, retryable, with no data (never an empty list)", async () => {
    const r = rigWithRows(threeRows());
    r.store.inject("FP.DB.INSIDE_STATEMENT");
    const res = await r.list();
    expect(res.status).toBe(503);
    const body = (await res.json()) as {
      data?: unknown;
      error: { code: string; retryable: boolean };
    };
    expect(body.error).toMatchObject({ code: "DATABASE_TEMPORARY_FAILURE", retryable: true });
    expect(body).not.toHaveProperty("data");
    expect(r.store.listCalls).toHaveLength(1);
  });

  it("TC-API-003-207 (f) a store that throws is 500 INTERNAL_ERROR and one that throws SQLSTATE 57014 is 503 DATABASE_TEMPORARY_FAILURE, neither with data", async () => {
    const boom = rigWithRows(threeRows());
    boom.store.inject("ORDER.STORE_THROWS");
    const failed = await boom.list();
    expect(failed.status).toBe(500);
    expect((await errorOf(failed)).code).toBe("INTERNAL_ERROR");
    const timeout = rigWithRows(threeRows());
    timeout.store.inject("ORDER.STATEMENT_TIMEOUT");
    const unavailable = await timeout.list();
    expect(unavailable.status).toBe(503);
    expect((await errorOf(unavailable)).code).toBe("DATABASE_TEMPORARY_FAILURE");
  });

  it("TC-API-003-207 (g) a row that does not fit the response schema is 500 INTERNAL_ERROR and no data is sent: a null kind, a quantity 0, a created_at without milliseconds, a fractional amount, an unknown Purpose", async () => {
    const [line] = listRow().lines;
    if (!line) throw new Error("fixture");
    const bad: OwnerOrderListRowLike[] = [
      rowN(1, { lines: [{ ...line, kind: null as unknown as "ENTRY" }] }),
      rowN(1, { lines: [{ ...line, quantity: 0 }] }),
      rowN(1, { createdAt: "2026-12-01T01:02:03Z" }),
      rowN(1, { totalAmount: "75.5" }),
      rowN(1, { purpose: "TICKET_PURCHASE" as unknown as "ENTRY_TICKET_PURCHASE" }),
    ];
    for (const row of bad) {
      const r = rigWithRows([own(rowN(2)), own(row)]);
      const res = await r.list();
      expect(res.status, JSON.stringify(row)).toBe(500);
      const text = await res.text();
      const body = JSON.parse(text) as { data?: unknown; error: { code: string } };
      expect(body.error.code).toBe("INTERNAL_ERROR");
      expect(body).not.toHaveProperty("data");
      // The whole page is refused: the valid row is not sent either.
      expect(text).not.toContain(ref(0x602));
    }
  });

  // PR #151 review (F-3, A-1; SPEC-100 §17 item_name_snapshot is text NOT NULL with no length rule): an empty name is a
  // valid snapshot, so the page is a 200 and the line keeps name "" (no trim, replacement or omission).
  it("TC-API-003-207 (g) a line whose name is the empty string is a 200 that lists both Orders and keeps name ''", async () => {
    const [line] = listRow().lines;
    if (!line) throw new Error("fixture");
    const r = rigWithRows([own(rowN(2)), own(rowN(1, { lines: [{ ...line, name: "" }] }))]);
    const res = await r.list();
    expect(res.status).toBe(200);
    const items = (await res.json()).data.items as {
      order_ref: string;
      items: unknown[];
    }[];
    expect(items.map((item) => item.order_ref)).toEqual([ref(0x602), ref(0x601)]);
    expect(items[1]?.items[0]).toEqual({ kind: line.kind, name: "", quantity: line.quantity });
    expect(r.store.listCalls).toHaveLength(1);
  });

  it("TC-API-003-207 (g) a store that asks for a next page with a last row whose sort key is not microseconds in UTC is 500 INTERNAL_ERROR (a producer defect), not a cursor of a wrong shape", async () => {
    for (const sortKey of ["2026-12-01T00:00:01.000Z", "2026-12-01", "x"]) {
      const r = rigWithRows([]);
      r.store.setList({ kind: "listed", orders: [rowN(1, { sortKey })], hasMore: true });
      const res = await r.list("?limit=1");
      expect(res.status, sortKey).toBe(500);
      const body = (await res.json()) as { data?: unknown; error: { code: string } };
      expect(body.error.code).toBe("INTERNAL_ERROR");
      expect(body).not.toHaveProperty("data");
    }
  });
});

describe("TC-API-003-207 the selector is the verified Principal's Profile only, and the path is the registered one only (DEV-API-005, API-RLC-001)", () => {
  it("TC-API-003-207 (h) a Profile named in a header changes nothing: the store is asked for the verified Profile, and another Profile's rows are not in the answer", async () => {
    const r = rigWithRows([own(rowN(1), OTHER_PROFILE), own(rowN(2))]);
    const res = await r.list("", {
      ...bearer,
      "X-Profile-Ref": OTHER_PROFILE,
      "X-Customer": OTHER_PROFILE,
    });
    expect(res.status).toBe(200);
    expect(r.store.listCalls).toEqual([{ profileRef: PROFILE_REF, after: undefined, limit: 30 }]);
    const refs = (await res.json()).data.items.map((item: { order_ref: string }) => item.order_ref);
    expect(refs).toEqual([ref(0x602)]);
  });

  it("TC-API-003-207 (i) the list path never reads one Order, and the detail path never lists", async () => {
    const r = ownerOrderRig();
    await r.list();
    expect(r.store.calls).toEqual([]);
    expect(r.store.listCalls).toHaveLength(1);
    const detail = await r.send(orderPath(storedConfirmed().order.orderRef), { headers: bearer });
    expect(detail.status).toBe(200);
    expect(r.store.listCalls).toHaveLength(1);
    expect(r.store.calls).toHaveLength(1);
  });

  it("TC-API-003-207 (i) POST, PUT, PATCH and DELETE on the list path are 405 METHOD_NOT_ALLOWED with Allow listing GET and HEAD, and the store is not read", async () => {
    const r = rigWithRows(threeRows());
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const res = await r.send(LIST_PATH, {
        method,
        headers: { ...bearer, Origin: WEB, "Content-Type": "application/json" },
        ...(method === "DELETE" ? {} : { body: "{}" }),
      });
      expect(res.status, method).toBe(405);
      expect((await res.json()).error.code, method).toBe("METHOD_NOT_ALLOWED");
      expect(res.headers.get("Allow"), method).toBe("GET, HEAD");
    }
    expect(r.store.listCalls).toEqual([]);
    expect(r.store.calls).toEqual([]);
  });

  // PR #151 review (F-4, X-1; SPEC-110 §21, SEC-API-022, SEC-ABU-018): no state-changing Operation is registered on the
  // list path, so a missing Origin does not turn the 405 into a 403 (SPEC-140 §29.2 covers state-changing requests).
  // Stage 1 evaluates it like any unmatched request. A different Origin is still 403 (SEC-API-005).
  it("TC-API-003-207 (i) with no Origin, POST, PUT, PATCH and DELETE on the list path are still 405 METHOD_NOT_ALLOWED with Allow: GET, HEAD (no state-changing Operation is on the path), evaluated by Stage 1 like an unmatched request, with no fail-closed event; a different Origin is 403", async () => {
    const stage1Of = async (rig: ReturnType<typeof rigWithRows>, send: () => Promise<Response>) => {
      const seen: string[] = [];
      const evaluate = rig.trs.store.evaluate.bind(rig.trs.store);
      rig.trs.store.evaluate = async (mode, rules, id) => {
        seen.push(JSON.stringify({ mode, rules }));
        return evaluate(mode, rules, id);
      };
      await send();
      return seen;
    };
    const missingRig = rigWithRows([]);
    const missing = await stage1Of(missingRig, () =>
      missingRig.send("/api/v1/missing", { headers: bearer }),
    );
    expect(missing).toHaveLength(1);

    const r = rigWithRows(threeRows());
    for (const extra of [{}, { "Sec-Fetch-Site": "cross-site" }]) {
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        const label = `${method} ${JSON.stringify(extra)}`;
        const res = await r.send(LIST_PATH, {
          method,
          headers: { ...bearer, ...extra, "Content-Type": "application/json" },
          ...(method === "DELETE" ? {} : { body: "{}" }),
        });
        expect(res.status, label).toBe(405);
        const error = await errorOf(res);
        expect(error.code, label).toBe("METHOD_NOT_ALLOWED");
        expect(error.retryable, label).toBe(false);
        expect(res.headers.get("Allow"), label).toBe("GET, HEAD");
      }
    }
    expect(r.store.listCalls).toEqual([]);
    expect(r.store.calls).toEqual([]);
    expect(r.principalReads()).toBe(0);
    expect(r.records.filter((l) => l.event_name === "security.fail_closed.triggered")).toEqual([]);

    const listRig = rigWithRows(threeRows());
    const listStage1 = await stage1Of(listRig, () =>
      listRig.send(LIST_PATH, {
        method: "POST",
        headers: { ...bearer, "Content-Type": "application/json" },
        body: "{}",
      }),
    );
    expect(listStage1).toEqual(missing);

    const evil = rigWithRows(threeRows());
    const denied = await evil.send(LIST_PATH, {
      method: "POST",
      headers: {
        ...bearer,
        Origin: "https://evil.example.com",
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    expect(denied.status).toBe(403);
    expect((await errorOf(denied)).code).toBe("AUTHORIZATION_DENIED");
    expect(evil.store.listCalls).toEqual([]);
    expect(evil.store.calls).toEqual([]);
    expect(evil.principalReads()).toBe(0);
  });
});
