import { assertRouteRegistry } from "@off-r39x/security";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineListCursor, listCursorBinding } from "../../apps/api/src/api/pagination.ts";
import { classifyRequest, LOGGED_ROUTE_TEMPLATES, ROUTES } from "../../apps/api/src/api/routes.ts";
import type { PrincipalRecord } from "../../packages/auth/src/index.ts";
import {
  bearer,
  createRecordingOwnerOrderStore,
  issueListCursor,
  LIST_KEY,
  LIST_PATH,
  listBinding,
  listRow,
  MICRO_UTC,
  type OwnerOrderListRowLike,
  type OwnerOrderRigOptions,
  openListCursor,
  type orderListCursor,
  ownerOrderRig,
  PROFILE_REF,
  principalRow,
  ref,
  type StoredListRow,
  sortKeyOf,
  WEB,
} from "../harness/api/owner-order-detail.ts";
import { syntheticCursorKey } from "../harness/pagination.ts";

// PR-L1-2e-1b C1 (TC-API-QRY-005-002 and TC-SEC-API-029-201, G5): SPEC-110 §12 API-QRY-004 / API-QRY-005, §31 (a cursor is
// bound to the caller's Business Profile; another Profile's cursor is a signature mismatch: 400 VALIDATION_FAILED,
// details null), §21, §56.1, SPEC-180 §28.3 (INF-SEC-007) and SPEC-140 SEC-WEB-009 / SEC-API-029 / SEC-AUTH-013 for
// API-ORD-001, on createApp with a recording owner Order store (no database). The cursors are forged with the same
// definition the Operation uses (harness `orderListCursor`) or with another one, so a forged token differs from a good one
// in exactly one respect. Written before the route exists, so each case fails until PR-L1-2e-1b C4. Synthetic data only.

const CACHE = "no-store, private, max-age=0";
const PRAGMA = "no-cache";
const OTHER_PROFILE = "00000000-0000-4000-8000-0000000000a4";
const OTHER_KEY = syntheticCursorKey(21, 1);
const selfRead = (burst: number, sustained: number, ip = 240) => ({
  self_read: {
    burst_limit: burst,
    sustained_limit: sustained,
    additional: { "self_read.ip": { limit: ip, window_seconds: 60 } },
  },
});
const headersOf = (res: Response) => [res.headers.get("Cache-Control"), res.headers.get("Pragma")];
const protectedHeaders = [CACHE, PRAGMA];

const at = (n: number) => `2026-12-01T00:00:0${n}.000Z`;
const rowN = (n: number, overrides: Partial<OwnerOrderListRowLike> = {}) =>
  listRow({ orderRef: ref(0x600 + n), createdAt: at(n), sortKey: sortKeyOf(at(n)), ...overrides });
const own = (row: OwnerOrderListRowLike, ownerProfileRef = PROFILE_REF): StoredListRow => ({
  ownerProfileRef,
  row,
});
const threeRows = () => [own(rowN(1)), own(rowN(2)), own(rowN(3))];
const rigWithRows = (rows: StoredListRow[], options: OwnerOrderRigOptions = {}) => {
  const store = createRecordingOwnerOrderStore([]);
  store.setListRows(rows);
  return ownerOrderRig({ store, ...options });
};
const profileB = (): PrincipalRecord => {
  const base = principalRow("verified");
  if (!base.profile) throw new Error("fixture");
  return { ...base, profile: { ...base.profile, publicRef: OTHER_PROFILE } };
};
const errorBody = async (res: Response) => {
  const text = await res.text();
  return {
    text,
    body: JSON.parse(text) as {
      data?: unknown;
      error: { code: string; retryable: boolean; details: unknown };
    },
  };
};

/** A token whose position is the row 2 of `threeRows()`, signed as the Operation would for Profile A. */
const goodToken = () => issueListCursor({ sortKey: sortKeyOf(at(2)), orderRef: ref(0x602) });
const POSITION = { keys: [sortKeyOf(at(2))] as [string], publicRef: ref(0x602) };
const forge = (definition: typeof orderListCursor, key = LIST_KEY, binding = listBinding()) =>
  definition.encode(key, POSITION, binding);

describe("TC-API-QRY-005-002 a cursor of API-ORD-001 is bound to the Profile it was issued to (SPEC-110 §31, §12 API-QRY-005, AR-OWN-002, AR-OWN-003, AR-OWN-005)", () => {
  it("TC-API-QRY-005-002 (a) the cursor of Profile A's page is accepted by A and is 400 VALIDATION_FAILED for Profile B: details null, not retryable, no data, no token in the body, B's store reads 0 times, and B is not given a first page instead (API-QRY-004, Acceptance 48)", async () => {
    const store = createRecordingOwnerOrderStore([]);
    store.setListRows([...threeRows(), own(rowN(4), OTHER_PROFILE)]);
    const a = ownerOrderRig({ store });
    const first = await a.list("?limit=2");
    expect(first.status).toBe(200);
    const token = (await first.json()).data.page.next_cursor as string;
    expect(token).toEqual(expect.any(String));
    const same = await a.list(`?limit=2&cursor=${token}`);
    expect(same.status).toBe(200);

    const b = ownerOrderRig({ store, principal: profileB });
    const callsBefore = store.listCalls.length;
    const res = await b.list(`?limit=2&cursor=${token}`);
    expect(res.status).toBe(400);
    const { text, body } = await errorBody(res);
    expect(body.error).toMatchObject({
      code: "VALIDATION_FAILED",
      retryable: false,
      details: null,
    });
    expect(body).not.toHaveProperty("data");
    expect(text).not.toContain(token);
    expect(store.listCalls).toHaveLength(callsBefore);
    // B's own first page is a different, successful request: it shows B's Order and never A's.
    const bPage = await b.list("?limit=2");
    expect(bPage.status).toBe(200);
    expect(
      (await bPage.json()).data.items.map((item: { order_ref: string }) => item.order_ref),
    ).toEqual([ref(0x604)]);
  });

  it("TC-API-QRY-005-002 (b) a token with one character of the MAC changed, a payload changed, the tail cut off, a non-canonical base64url form, or `+` / `/` in it is 400 and the store is not read", async () => {
    const token = goodToken();
    const flip = (index: number) =>
      token.slice(0, index) + (token[index] === "A" ? "B" : "A") + token.slice(index + 1);
    const bytes = Buffer.from(token, "base64url");
    const payload = bytes.subarray(32).toString("utf8");
    const changedPayload = Buffer.concat([
      bytes.subarray(0, 32),
      Buffer.from(payload.replace(ref(0x602), ref(0x603)), "utf8"),
    ]).toString("base64url");
    expect(Buffer.from(changedPayload, "base64url").subarray(32).toString("utf8")).not.toBe(
      payload,
    );
    // The last character of a token whose byte length is not a multiple of 3 has unused bits: the same bytes have other spellings.
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const alternates = [...alphabet]
      .map((char) => token.slice(0, -1) + char)
      .filter((spelling) => spelling !== token && Buffer.from(spelling, "base64url").equals(bytes));
    expect(alternates.length, "a non-canonical spelling of the same bytes exists").toBeGreaterThan(
      0,
    );
    const forged: [string, string][] = [
      ["MAC first character", flip(0)],
      ["MAC middle character", flip(20)],
      ["payload changed", changedPayload],
      ["tail cut by 1", token.slice(0, -1)],
      ["tail cut by 8", token.slice(0, -8)],
      ["only the MAC", Buffer.from(bytes.subarray(0, 32)).toString("base64url")],
      ["non-canonical spelling", alternates[0] as string],
      ["padding", `${token}=`],
      ["plus", `${token.slice(0, 40)}+${token.slice(41)}`],
      ["slash", `${token.slice(0, 40)}/${token.slice(41)}`],
      ["standard alphabet", bytes.toString("base64")],
      ["not base64url", "not a cursor!"],
    ];
    for (const [label, value] of forged) {
      const r = rigWithRows(threeRows());
      const res = await r.list(`?cursor=${encodeURIComponent(value)}`);
      expect(res.status, label).toBe(400);
      const { text, body } = await errorBody(res);
      expect(body.error, label).toMatchObject({ code: "VALIDATION_FAILED", details: null });
      expect(body, label).not.toHaveProperty("data");
      expect(text, label).not.toContain(value);
      expect(r.store.listCalls, label).toEqual([]);
    }
  });

  it("TC-API-QRY-005-002 (c) a cursor signed with another key (same version), with an older key version (the app's key is version 2), for another Operation (API-ADM-ORD-001, same key and binding), or with an extra binding key is 400 and the store is not read; the good cursor of the same position is the control", async () => {
    const keys = z.tuple([z.string().regex(MICRO_UTC)]);
    const orders = defineListCursor({ operationId: "API-ORD-001", keys });
    const admin = defineListCursor({ operationId: "API-ADM-ORD-001", keys });
    const v2 = syntheticCursorKey(13, 2);
    const control = forge(orders, v2);
    const r0 = rigWithRows(threeRows(), { cursorKey: v2 });
    expect((await r0.list(`?cursor=${control}`)).status).toBe(200);
    expect(r0.store.listCalls[0]?.after).toEqual({
      createdAt: sortKeyOf(at(2)),
      orderRef: ref(0x602),
    });

    const cases: [string, string][] = [
      ["another key, same version", forge(orders, syntheticCursorKey(21, 2))],
      ["older key version (1, same bytes)", forge(orders, syntheticCursorKey(13, 1))],
      ["older key version (1, other bytes)", forge(orders, OTHER_KEY)],
      ["another Operation", forge(admin, v2)],
      [
        "an extra binding key",
        forge(orders, v2, { ...listBinding(), state: "CONFIRMED" } as Record<string, string>),
      ],
      ["binding without the Profile", forge(orders, v2, {})],
      ["another Profile in the binding", forge(orders, v2, listBinding(OTHER_PROFILE))],
    ];
    for (const [label, token] of cases) {
      const r = rigWithRows(threeRows(), { cursorKey: v2 });
      const res = await r.list(`?cursor=${token}`);
      expect(res.status, label).toBe(400);
      const { body } = await errorBody(res);
      expect(body.error, label).toMatchObject({ code: "VALIDATION_FAILED", details: null });
      expect(body, label).not.toHaveProperty("data");
      expect(r.store.listCalls, label).toEqual([]);
    }
    // The key of the app is the one that decides: a version-1 cursor is good for a version-1 app.
    const v1 = rigWithRows(threeRows());
    expect((await v1.list(`?cursor=${forge(orders, LIST_KEY)}`)).status).toBe(200);
  });

  it("TC-API-QRY-005-002 (d) a cursor signed with the right key, Operation and binding whose sort key is not a microsecond UTC instant (milliseconds only, a numeric key, two keys, an offset, free text) is 400 and the store is not read", async () => {
    const one = z.tuple([z.string()]);
    const asOperation = (keys: z.ZodType<readonly (string | number | null)[]>, key: unknown[]) =>
      defineListCursor({ operationId: "API-ORD-001", keys }).encode(
        LIST_KEY,
        { keys: key as never, publicRef: ref(0x602) },
        listBinding(),
      );
    const cases: [string, string][] = [
      ["milliseconds only", asOperation(one, ["2026-12-01T00:00:02.000Z"])],
      ["nanoseconds", asOperation(one, ["2026-12-01T00:00:02.000000000Z"])],
      ["an offset", asOperation(one, ["2026-12-01T09:00:02.000000+09:00"])],
      ["free text", asOperation(one, ["x"])],
      ["a numeric key", asOperation(z.tuple([z.number()]), [1796083202000])],
      ["null", asOperation(z.tuple([z.null()]), [null])],
      ["two keys", asOperation(z.tuple([z.string(), z.string()]), [sortKeyOf(at(2)), "x"])],
      ["no key", asOperation(z.tuple([]), [])],
    ];
    for (const [label, token] of cases) {
      const r = rigWithRows(threeRows());
      const res = await r.list(`?cursor=${token}`);
      expect(res.status, label).toBe(400);
      const { body } = await errorBody(res);
      expect(body.error, label).toMatchObject({ code: "VALIDATION_FAILED", details: null });
      expect(r.store.listCalls, label).toEqual([]);
    }
    // A reference that is not a canonical UUID (here: upper case, with hex letters) cannot be signed by the definition at all.
    const keys = z.tuple([z.string().regex(MICRO_UTC)]);
    expect(() =>
      defineListCursor({ operationId: "API-ORD-001", keys }).encode(
        LIST_KEY,
        { keys: [sortKeyOf(at(2))], publicRef: ref(0x5ab).toUpperCase() },
        listBinding(),
      ),
    ).toThrow();
  });

  it("TC-API-QRY-005-002 (e) the next_cursor of a 200 carries only v, kv, k (one microsecond instant) and r (the Order's lower-case reference): no Profile reference, no numeric id, and at most 512 characters", async () => {
    const r = rigWithRows(threeRows());
    const res = await r.list("?limit=2");
    expect(res.status).toBe(200);
    const token = (await res.json()).data.page.next_cursor as string;
    expect(token.length).toBeLessThanOrEqual(512);
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
    const bytes = Buffer.from(token, "base64url");
    const payload = JSON.parse(bytes.subarray(32).toString("utf8")) as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(["k", "kv", "r", "v"]);
    expect(payload.v).toBe(1);
    expect(payload.kv).toBe(LIST_KEY.version);
    expect(payload.k).toEqual([sortKeyOf(at(2))]);
    expect((payload.k as string[])[0]).toMatch(MICRO_UTC);
    expect(payload.r).toBe(ref(0x602));
    expect(payload.r).toBe((payload.r as string).toLowerCase());
    const text = bytes.subarray(32).toString("utf8");
    expect(text).not.toContain(PROFILE_REF);
    expect(text).not.toContain(OTHER_PROFILE);
    expect(openListCursor(token)).toEqual({ sortKey: sortKeyOf(at(2)), orderRef: ref(0x602) });
  });

  it("TC-API-QRY-005-002 (f) none of the 400 answers is a first page: the body has no items and the store is never asked, whatever the cause", async () => {
    const orders = defineListCursor({
      operationId: "API-ORD-001",
      keys: z.tuple([z.string().regex(MICRO_UTC)]),
    });
    for (const token of [
      forge(orders, OTHER_KEY),
      goodToken().slice(0, -8),
      forge(defineListCursor({ operationId: "API-ADM-ORD-001", keys: z.tuple([z.string()]) })),
    ]) {
      const r = rigWithRows(threeRows());
      const res = await r.list(`?limit=2&cursor=${token}`);
      expect(res.status).toBe(400);
      const text = await res.text();
      expect(text).not.toContain('"items"');
      expect(text).not.toContain('"page"');
      expect(r.store.listCalls).toEqual([]);
    }
    // A cursor is also bound to the binding of the query: a query that carries no other parameter cannot add one.
    expect(listCursorBinding({ limit: 30 }, { profile_ref: PROFILE_REF })).toEqual({
      profile_ref: PROFILE_REF,
    });
  });
});

describe("TC-SEC-API-029-201 (a') every response of API-ORD-001 carries the two protective headers, as one line each (SEC-WEB-009, SEC-AUTH-013)", () => {
  it("TC-SEC-API-029-201 200 (first page, cursor, empty), 400 (unknown query, limit, a bad cursor, another Profile's cursor), 401 and both 403s", async () => {
    const token = goodToken();
    const attempts: [string, number, () => Promise<Response>][] = [
      ["200 first page", 200, () => rigWithRows(threeRows()).list("?limit=2")],
      ["200 with a cursor", 200, () => rigWithRows(threeRows()).list(`?cursor=${token}`)],
      ["200 empty", 200, () => rigWithRows([]).list()],
      ["400 unknown query", 400, () => rigWithRows(threeRows()).list("?foo=1")],
      [
        "400 profile_ref",
        400,
        () => rigWithRows(threeRows()).list(`?profile_ref=${OTHER_PROFILE}`),
      ],
      ["400 limit 0", 400, () => rigWithRows(threeRows()).list("?limit=0")],
      ["400 limit 101", 400, () => rigWithRows(threeRows()).list("?limit=101")],
      ["400 bad cursor", 400, () => rigWithRows(threeRows()).list("?cursor=garbage")],
      [
        "400 another Profile's cursor",
        400,
        () => rigWithRows(threeRows(), { principal: profileB }).list(`?cursor=${token}`),
      ],
      ["401 no token", 401, () => rigWithRows(threeRows()).list("", {})],
      [
        "401 bad token",
        401,
        () => rigWithRows(threeRows()).list("", { Authorization: "Bearer e30.e30.YmFk" }),
      ],
      [
        "403 unverified Email",
        403,
        () => rigWithRows(threeRows(), { principal: () => principalRow("unverified") }).list(),
      ],
      [
        "403 no Profile",
        403,
        () => rigWithRows(threeRows(), { principal: () => principalRow("no_profile") }).list(),
      ],
    ];
    for (const [label, status, run] of attempts) {
      const res = await run();
      expect(res.status, label).toBe(status);
      expect(headersOf(res), label).toEqual(protectedHeaders);
    }
  });

  it("TC-SEC-API-029-201 a missing store (503), a missing key (503), a database failure (503), a timeout (503), a thrown error (500) and a row that fails the schema (500)", async () => {
    const noStore = await rigWithRows(threeRows(), { omitStore: true }).list();
    expect([noStore.status, ...headersOf(noStore)]).toEqual([503, CACHE, PRAGMA]);
    const noKey = await rigWithRows(threeRows(), { omitCursorKey: true }).list();
    expect([noKey.status, ...headersOf(noKey)]).toEqual([503, CACHE, PRAGMA]);
    for (const [point, status] of [
      ["FP.DB.INSIDE_STATEMENT", 503],
      ["ORDER.STATEMENT_TIMEOUT", 503],
      ["ORDER.STORE_THROWS", 500],
    ] as const) {
      const r = rigWithRows(threeRows());
      r.store.inject(point);
      const res = await r.list();
      expect([res.status, ...headersOf(res)], point).toEqual([status, CACHE, PRAGMA]);
    }
    const invalid = rigWithRows([own(rowN(1, { totalAmount: "75.5" }))]);
    const mismatch = await invalid.list();
    expect([mismatch.status, ...headersOf(mismatch)]).toEqual([500, CACHE, PRAGMA]);
  });

  it("TC-SEC-API-029-201 the Stage 1 and Stage 2 429 and a rate limit store failure (503)", async () => {
    const stage1 = rigWithRows(threeRows(), { overrides: selfRead(30, 120, 1) });
    await stage1.list();
    const first = await stage1.list();
    expect([first.status, ...headersOf(first)]).toEqual([429, CACHE, PRAGMA]);
    const stage2 = rigWithRows(threeRows(), { overrides: selfRead(1, 120) });
    await stage2.list();
    const second = await stage2.list();
    expect([second.status, ...headersOf(second)]).toEqual([429, CACHE, PRAGMA]);
    expect(stage2.store.listCalls).toHaveLength(1);
    const down = rigWithRows(threeRows());
    down.trs.faults.inject("FP.RATELIMIT.STORE_UNAVAILABLE");
    const unavailable = await down.list();
    expect([unavailable.status, ...headersOf(unavailable)]).toEqual([503, CACHE, PRAGMA]);
  });

  it("TC-SEC-API-029-201 a draining 503 and a Host mismatch 400, both decided before the route", async () => {
    const draining = rigWithRows(threeRows(), { drain: true });
    draining.state.draining = true;
    const drained = await draining.list();
    expect([drained.status, ...headersOf(drained)]).toEqual([503, CACHE, PRAGMA]);
    const hosted = rigWithRows(threeRows(), { allowedHosts: ["api.example.test"] });
    const mismatch = await hosted.send(`https://evil.example.test${LIST_PATH}`, {
      headers: { ...bearer, Origin: WEB },
    });
    expect([mismatch.status, ...headersOf(mismatch)]).toEqual([400, CACHE, PRAGMA]);
    expect(hosted.store.listCalls).toEqual([]);
  });
});

describe("TC-SEC-API-029-201 (c') the route registry (API-RLC-001, DEV-RLM-005, SPEC-110 §56.1)", () => {
  it("TC-SEC-API-029-201 the base ROUTES has GET /api/v1/self/orders once, as API-ORD-001 in class self_read, with no resource reference (Stage 3 has nothing to read)", () => {
    const matches = ROUTES.filter((route) => route.path === LIST_PATH);
    expect(matches).toEqual([
      { method: "GET", path: LIST_PATH, operationId: "API-ORD-001", rateLimitClass: "self_read" },
    ]);
    expect(matches[0]).not.toHaveProperty("resourceReferences");
    expect(ROUTES.filter((route) => route.operationId === "API-ORD-001")).toHaveLength(1);
  });

  it("TC-SEC-API-029-201 classifyRequest gives the collection path self_read and API-ORD-001 for GET only, and the detail path keeps API-ORD-003", () => {
    expect(classifyRequest("GET", LIST_PATH)).toEqual({
      classId: "self_read",
      operationId: "API-ORD-001",
    });
    for (const method of ["POST", "PUT", "PATCH", "DELETE"])
      expect(classifyRequest(method, LIST_PATH), method).toBeUndefined();
    expect(classifyRequest("GET", `${LIST_PATH}/${ref(0x501)}`)).toEqual({
      classId: "self_read",
      operationId: "API-ORD-003",
    });
    expect(classifyRequest("GET", `${LIST_PATH}/`)).toBeUndefined();
  });

  it("TC-SEC-API-029-201 assertRouteRegistry accepts the base ROUTES, and the collection path is one of the logged http_route values", () => {
    expect(() => assertRouteRegistry(ROUTES)).not.toThrow();
    expect(LOGGED_ROUTE_TEMPLATES).toContain(LIST_PATH);
  });
});

describe("TC-SEC-API-029-201 (d') the 200 body shows no internal identifier, Stripe ID or address (SEC-API-029, UCR-110-019, §55)", () => {
  const ITEM_KEYS = ["created_at", "items", "order_ref", "outcome", "purpose", "state", "total"];
  it("TC-SEC-API-029-201 the key set is the schema's (the page, `page`, the item seven keys, the line three), no value is a number except quantity, and no string looks like a Stripe ID or an address", async () => {
    const r = rigWithRows([
      ...threeRows(),
      own(
        rowN(4, {
          purpose: "KARAOKE_PURCHASE",
          lines: [{ kind: "KARAOKE", name: "synthetic-karaoke-slot", quantity: 1 }],
        }),
      ),
    ]);
    const res = await r.list("?limit=3");
    expect(res.status).toBe(200);
    expect(headersOf(res)).toEqual(protectedHeaders);
    const body = (await res.json()) as { data: Record<string, unknown>; meta: unknown };
    expect(Object.keys(body.data).sort()).toEqual(["items", "page"]);
    expect(Object.keys(body.data.page as object).sort()).toEqual(["has_more", "next_cursor"]);
    const items = body.data.items as { items: Record<string, unknown>[] }[];
    expect(items).toHaveLength(3);
    for (const item of items) {
      expect(Object.keys(item).sort()).toEqual(ITEM_KEYS);
      for (const line of item.items)
        expect(Object.keys(line).sort()).toEqual(["kind", "name", "quantity"]);
    }
    const numbers: string[] = [];
    const strings: string[] = [];
    const keys: string[] = [];
    const walk = (value: unknown, key: string) => {
      if (typeof value === "number") numbers.push(key);
      else if (typeof value === "string") strings.push(value);
      else if (Array.isArray(value)) for (const entry of value) walk(entry, key);
      else if (value && typeof value === "object")
        for (const [k, v] of Object.entries(value)) {
          keys.push(k);
          walk(v, k);
        }
    };
    walk(body.data, "data");
    expect([...new Set(numbers)]).toEqual(["quantity"]);
    for (const text of strings) {
      expect(text, text).not.toMatch(/^(cs|pi|ch|re|evt|cus|sub|in)_/);
      expect(text, text).not.toContain("@");
    }
    for (const key of keys)
      expect(key, key).not.toMatch(
        /(^|_)(id|ids|email|recipient|address|customer)$|^(id|customer_profile_id)$/,
      );
    expect(strings).not.toContain(PROFILE_REF);
  });
});
