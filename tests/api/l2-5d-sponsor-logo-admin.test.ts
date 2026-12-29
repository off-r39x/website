import { createHmac } from "node:crypto";
import * as contract from "@off-r39x/api-contract";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineListCursor } from "../../apps/api/src/api/pagination.ts";
import { classifyRequest, LOGGED_ROUTE_TEMPLATES, ROUTES } from "../../apps/api/src/api/routes.ts";
import * as dbPackage from "../../packages/db/src/index.ts";
import { errorOf } from "../harness/api/owner-order-detail.ts";
import {
  archivedLogoRow,
  bearer,
  createRecordingSponsorLogoStore,
  DETAIL_KEYS,
  detailData,
  issueLogoCursor,
  LIST_KEY,
  LOGO_DETAIL_ROUTE,
  LOGO_PATH,
  LOGO_ROUTE,
  logoListBinding,
  logoPath,
  logoRow,
  openLogoCursor,
  publishedLogoRow,
  ref,
  rolePrincipal,
  type SponsorLogoRigOptions,
  type SponsorLogoRowLike,
  sponsorLogoRig,
  threeLogos,
  WEB,
} from "../harness/api/sponsor-logo-admin-rig.ts";
import { syntheticCursorKey } from "../harness/pagination.ts";

// PR-L2-5d-1 C1 (TC-API-006-002 and TC-API-006-302, G4): HTTP contract of API-ADM-CNT-017 (GET /api/v1/admin/sponsor-logos) and
// API-ADM-CNT-018 (GET /api/v1/admin/sponsor-logos/{logo_ref}), SPEC-110 §47.1, §48.3.13, §12, §24, §24.1, §51, §56.1, on
// createApp with a stub Principal source, a recording Sponsor Logo store (list, detail) and the in-memory rate limit. Written
// before the routes exist, so each case fails until PR-L2-5d-1 C4 (the paths are not Operations, the store dependency and the
// schemas are not there). Every refusal also asserts the store was not read (TST-GEN-002). The Principal is a verified
// Administrator (Capability public_content.manage); the refusals of the other Principals are TC-API-006-401. The app's list
// cursor key is the synthetic fill-13 version-1 key unless a case says otherwise (INF-SEC-007). The mutation Operations
// (019..021) are PR-L2-5d-2 / 5d-3: the 405 cases below hold for the paths of the two reads only, and the Allow header of
// those paths changes when a later PR registers PATCH and POST (that PR edits ALLOW). Synthetic data only.

const exported = contract as unknown as Record<string, unknown>;
const schemaOf = (name: string): z.ZodType => {
  const schema = exported[name];
  if (schema === undefined) throw new Error(`@off-r39x/api-contract does not export ${name} yet`);
  return schema as z.ZodType;
};

const rigWithRows = (rows: SponsorLogoRowLike[], options: SponsorLogoRigOptions = {}) =>
  sponsorLogoRig({ store: createRecordingSponsorLogoStore(rows), ...options });
const withMeta = (res: Response, data: unknown) => ({
  data,
  meta: { request_id: res.headers.get("X-Request-Id") },
});
const refsOf = (body: { data: { items: { logo_ref: string }[] } }) =>
  body.data.items.map((item) => item.logo_ref);
const selfRead = (burst: number, sustained: number, ip = 240) => ({
  self_read: {
    burst_limit: burst,
    sustained_limit: sustained,
    additional: { "self_read.ip": { limit: ip, window_seconds: 60 } },
  },
});
const badRequest = async (res: Response) => {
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
  expect(text).not.toContain('"items"');
  expect(text).not.toContain('"page"');
  return text;
};

/** Seven Logos: three with the same sort_order (tie broken by the reference), the extremes of sort_order, every state. */
const sevenLogos = (): SponsorLogoRowLike[] => [
  logoRow(1, { sortOrder: 0 }),
  publishedLogoRow(2, { sortOrder: 10 }),
  logoRow(3, { sortOrder: 10 }),
  archivedLogoRow(4, { sortOrder: 10 }),
  publishedLogoRow(5, { sortOrder: 20 }),
  logoRow(6, { sortOrder: 2147483647 }),
  archivedLogoRow(7, { sortOrder: 30 }),
];
const POSITION = { sortOrder: 20, logoRef: ref(0xa05) };

/**
 * API-ADM-READ-004 (SPEC-110 v2.33.0): a stored value that fails the response schema, or two Events, is a 500 INTERNAL_ERROR
 * with retryable false, details null, no data, no Logo reference, name or URL, and Cache-Control no-store.
 */
const expectStoredValueInvalid = async (res: Response, absent: string[] = []) => {
  expect(res.status).toBe(500);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  const text = await res.text();
  const body = JSON.parse(text) as {
    data?: unknown;
    error: { code: string; retryable: boolean; details: unknown; request_id?: unknown };
  };
  expect(body).not.toHaveProperty("data");
  expect(body.error.code).toBe("INTERNAL_ERROR");
  expect(body.error.retryable).toBe(false);
  expect(body.error.details).toBeNull();
  for (const value of absent) expect(text).not.toContain(value);
  expect(text).not.toContain("http://legacy.example.com");
  expect(text).not.toContain("utm=1");
  return body;
};

describe("TC-API-006-002 API-ADM-CNT-017 and 018: the SPEC-110 §47.1 list and detail of Sponsor Logos for an active Administrator, every Publication State included (API-ADM-CNT-017, API-ADM-CNT-018, API-ADM-READ-002, API-QRY-004, ADM-CNT-004)", () => {
  it("TC-API-006-002 (a) 017 returns { data: { items, page }, meta: { request_id } } in the order the store gave, DRAFT, PUBLISHED and ARCHIVED alike, with Cache-Control no-store, reads the store once with an empty filter, limit 30 and no position, and the body passes adminSponsorLogoListResponseSchema", async () => {
    const r = rigWithRows(threeLogos());
    const res = await r.listLogos();
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = await res.json();
    expect(body).toEqual(
      withMeta(res, {
        items: threeLogos().map(detailData),
        page: { next_cursor: null, has_more: false },
      }),
    );
    expect(schemaOf("adminSponsorLogoListResponseSchema").safeParse(body.data).success).toBe(true);
    expect(r.logos.listCalls).toEqual([{ filter: {}, page: { after: undefined, limit: 30 } }]);
    expect(r.logos.sequence).toEqual(["list"]);
  });

  it("TC-API-006-002 (a2) every item is exactly the nine keys of the detail: a DRAFT never published has published_at null, a Logo with no link has link_url null, and nothing the store may carry beyond them (an Internal ID, the Event) reaches the answer", async () => {
    const noLink = logoRow(2, { linkUrl: null });
    const leaky = {
      ...logoRow(1),
      id: "1",
      eventId: "9",
      event_id: "9",
      internalId: 1,
    } as SponsorLogoRowLike;
    const r = rigWithRows([leaky, noLink]);
    const res = await r.listLogos();
    expect(res.status).toBe(200);
    const text = await res.text();
    const items = (JSON.parse(text) as { data: { items: Record<string, unknown>[] } }).data.items;
    expect(items).toHaveLength(2);
    for (const item of items) expect(Object.keys(item).sort()).toEqual(DETAIL_KEYS);
    expect(items[0]?.published_at).toBeNull();
    expect(items[1]?.link_url).toBeNull();
    expect(text).not.toContain("internalId");
    expect(text).not.toContain("event_id");
  });

  it("TC-API-006-002 (a3) the answer keeps the order of the store (sort_order ASC, public_ref ASC is the store's job): rows the store gives in another order are not re-sorted, deduplicated or filtered by the route", async () => {
    const r = rigWithRows([]);
    const given = [logoRow(3, { sortOrder: 5 }), logoRow(1, { sortOrder: 5 }), logoRow(2)];
    r.logos.setList({ kind: "listed", logos: given, hasMore: false, lookahead: null });
    const res = await r.listLogos();
    expect(refsOf(await res.json())).toEqual(given.map((row) => row.logoRef));
  });

  it("TC-API-006-002 (b) an empty store is a 200 with { items: [], page: { next_cursor: null, has_more: false } }, not a 404", async () => {
    const r = rigWithRows([]);
    const res = await r.listLogos();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(
      withMeta(res, { items: [], page: { next_cursor: null, has_more: false } }),
    );
  });

  it("TC-API-006-002 (c) limit 1 and limit 100 are accepted and reach the store as numbers; an empty query is limit 30", async () => {
    for (const [query, limit] of [
      ["", 30],
      ["?limit=1", 1],
      ["?limit=100", 100],
    ] as const) {
      const r = rigWithRows(threeLogos());
      const res = await r.listLogos(query);
      expect(res.status, query).toBe(200);
      expect(r.logos.listCalls, query).toEqual([{ filter: {}, page: { after: undefined, limit } }]);
    }
  });

  it("TC-API-006-002 (d) the state filter reaches the store as the value sent and the page holds only the matching Logos: DRAFT, PUBLISHED and ARCHIVED each (API-ADM-READ-002: the non-public states are read here only)", async () => {
    for (const [state, expected] of [
      ["DRAFT", [0xa01]],
      ["PUBLISHED", [0xa02]],
      ["ARCHIVED", [0xa03]],
    ] as const) {
      const r = rigWithRows(threeLogos());
      const res = await r.listLogos(`?state=${state}`);
      expect(res.status, state).toBe(200);
      expect(r.logos.listCalls, state).toEqual([
        { filter: { state }, page: { after: undefined, limit: 30 } },
      ]);
      expect(refsOf(await res.json()), state).toEqual(expected.map((n) => ref(n)));
    }
  });

  it("TC-API-006-002 (e) a page with more rows has_more true and a next_cursor that opens, with the same key and the same filter, to the last item's (sort_order, logo_ref); the last page has null / false and the pages together hold every row once", async () => {
    const r = rigWithRows(sevenLogos());
    const seen: string[] = [];
    let query = "?limit=3";
    let first: { has_more: boolean; next_cursor: string | null } | undefined;
    for (let guard = 0; guard < 10; guard++) {
      const res = await r.listLogos(query);
      expect(res.status).toBe(200);
      const data = (await res.json()).data as {
        items: { logo_ref: string; sort_order: number }[];
        page: { next_cursor: string | null; has_more: boolean };
      };
      first ??= data.page;
      seen.push(...data.items.map((item) => item.logo_ref));
      expect(data.page.has_more).toBe(data.page.next_cursor !== null);
      if (data.page.next_cursor === null) break;
      const last = data.items.at(-1) as { logo_ref: string; sort_order: number };
      expect(openLogoCursor(data.page.next_cursor)).toEqual({
        sortOrder: last.sort_order,
        logoRef: last.logo_ref,
      });
      expect(openLogoCursor(data.page.next_cursor, {}, syntheticCursorKey(21, 1))).toBeUndefined();
      query = `?limit=3&cursor=${data.page.next_cursor}`;
    }
    expect(first?.has_more).toBe(true);
    // sort_order ASC, public_ref ASC: the three Logos of sort_order 10 are ordered by their reference, 2147483647 is last.
    expect(seen).toEqual([1, 2, 3, 4, 5, 7, 6].map((n) => ref(0xa00 + n)));
    expect(new Set(seen).size).toBe(7);
  });

  it("TC-API-006-002 (e2) the next cursor is the store's last row even when the store answers hasMore with a fixed result, none is issued when hasMore is false, and the cursor of a filtered page is bound to that filter and to no other", async () => {
    const r = rigWithRows([]);
    r.logos.setList({
      kind: "listed",
      logos: [logoRow(2, { sortOrder: 7 }), logoRow(1, { sortOrder: 9 })],
      hasMore: true,
      lookahead: null,
    });
    const more = await r.listLogos("?limit=2&state=DRAFT");
    expect(more.status).toBe(200);
    const token = (await more.json()).data.page.next_cursor as string;
    expect(openLogoCursor(token, { state: "DRAFT" })).toEqual({
      sortOrder: 9,
      logoRef: ref(0xa01),
    });
    expect(openLogoCursor(token, { state: "PUBLISHED" })).toBeUndefined();
    expect(openLogoCursor(token)).toBeUndefined();
    r.logos.setList({
      kind: "listed",
      logos: [logoRow(2), logoRow(1)],
      hasMore: false,
      lookahead: null,
    });
    const done = await r.listLogos("?limit=2");
    expect((await done.json()).data.page).toEqual({ next_cursor: null, has_more: false });
  });

  it("TC-API-006-002 (f) 018 returns { data: <the detail>, meta: { request_id } } with Cache-Control no-store, reads the store once with the lower-case reference, and the body passes adminSponsorLogoDetailSchema: a DRAFT, a PUBLISHED and an ARCHIVED Logo, every state is readable", async () => {
    for (const row of threeLogos()) {
      const r = rigWithRows(threeLogos());
      const res = await r.getLogo(row.logoRef);
      expect(res.status, row.state).toBe(200);
      expect(res.headers.get("Cache-Control"), row.state).toBe("no-store");
      const body = await res.json();
      expect(body, row.state).toEqual(withMeta(res, detailData(row)));
      expect(Object.keys(body.data).sort(), row.state).toEqual(DETAIL_KEYS);
      expect(schemaOf("adminSponsorLogoDetailSchema").safeParse(body.data).success, row.state).toBe(
        true,
      );
      expect(r.logos.detailCalls, row.state).toEqual([row.logoRef]);
      expect(r.logos.sequence, row.state).toEqual(["detail"]);
    }
  });

  it("TC-API-006-002 (f2) an upper-case reference is the same Logo: the store gets the lower-case reference", async () => {
    // A reference with hex letters; logoRow(n) is for n 1..9 only (its instants are built from n).
    const row = logoRow(1, { logoRef: ref(0xa0b) });
    const r = rigWithRows([row]);
    const res = await r.getLogo(row.logoRef.toUpperCase());
    expect(res.status).toBe(200);
    expect(r.logos.detailCalls).toEqual([row.logoRef]);
    expect((await res.json()).data.logo_ref).toBe(row.logoRef);
  });

  it("TC-API-006-002 (f3) (v1.4) a stored URL that is not the SEC-WEB-026 shape (an http image of an old row, a link with a query) is a 500 for 018 and for the list that holds it, with no valid sibling sent; a 2048 character https URL is a 200 with the string as stored (API-ADM-READ-004 1)", async () => {
    const legacyImage = logoRow(1, { imageUrl: "http://legacy.example.com/old.png" });
    const queryLink = logoRow(3, { linkUrl: "https://www.example.com/a?utm=1" });
    const long = logoRow(2, { imageUrl: `https://logos.example.com/${"a".repeat(2022)}` });
    expect(long.imageUrl).toHaveLength(2048);
    const r = rigWithRows([legacyImage, long, queryLink]);
    for (const row of [legacyImage, queryLink]) {
      const res = await r.getLogo(row.logoRef);
      await expectStoredValueInvalid(res, [row.logoRef, row.displayName]);
    }
    const okRes = await r.getLogo(long.logoRef);
    expect(okRes.status).toBe(200);
    expect((await okRes.json()).data).toEqual(detailData(long));
    for (const row of [legacyImage, queryLink]) {
      const list = rigWithRows([logoRow(4), row]);
      await expectStoredValueInvalid(await list.listLogos(), [ref(0xa04)]);
    }
  });

  it("TC-API-006-002 (g) an unknown reference is 404 RESOURCE_NOT_FOUND with details null and no data, and the store was asked once; it is not an empty 200", async () => {
    const r = rigWithRows(threeLogos());
    const res = await r.getLogo(ref(0xaff));
    expect(res.status).toBe(404);
    const body = (await res.json()) as { data?: unknown; error: Record<string, unknown> };
    expect(body.error).toMatchObject({
      code: "RESOURCE_NOT_FOUND",
      details: null,
      retryable: false,
    });
    expect(body).not.toHaveProperty("data");
    expect(r.logos.detailCalls).toEqual([ref(0xaff)]);
  });

  it("TC-API-006-002 (h) a reference that is not a canonical UUID is 400 VALIDATION_FAILED (details null, no data) and the store is not read: not a UUID, the nil and max UUID, plain hex, a path segment of another shape", async () => {
    for (const bad of [
      "not-a-uuid",
      "00000000-0000-0000-0000-000000000000",
      "ffffffff-ffff-ffff-ffff-ffffffffffff",
      ref(0xa01).replaceAll("-", ""),
      `${ref(0xa01)}0`,
      ref(0xa01).slice(0, -1),
      "1",
      "%20",
    ]) {
      const r = rigWithRows(threeLogos());
      await badRequest(await r.getLogo(bad));
      expect(r.logos.sequence, bad).toEqual([]);
    }
  });

  it("TC-API-006-002 (h2) 018 has no query: any parameter is 400 VALIDATION_FAILED and the store is not read (SPEC-110 §47.1: every Query is strict)", async () => {
    for (const query of [
      "?foo=1",
      "?state=DRAFT",
      "?limit=1",
      "?cursor=x",
      "?fields=display_name",
    ]) {
      const r = rigWithRows(threeLogos());
      await badRequest(await r.getLogo(ref(0xa01), query));
      expect(r.logos.sequence, query).toEqual([]);
    }
  });

  it("TC-API-006-002 the order of the guard is token, then Principal, then the store (017 and 018)", async () => {
    const r = rigWithRows(threeLogos());
    await r.listLogos();
    await r.getLogo(ref(0xa01));
    const verify = r.order.indexOf("verify");
    const principal = r.order.indexOf("db");
    expect(verify).toBeGreaterThanOrEqual(0);
    expect(principal).toBeGreaterThan(verify);
    expect(r.logos.sequence).toEqual(["list", "detail"]);
  });
});

const forgedBody = async (res: Response) => {
  const text = await badRequest(res);
  return text;
};
const keyOf = (value: unknown[]) => value as never;
/** A token the app's own cursor would refuse to issue (a sort key that is not a safe integer), signed as the app verifies it. */
const forgedCursor = (
  operationId: string,
  keys: unknown[],
  binding = logoListBinding(),
): string => {
  const payload = Buffer.from(
    JSON.stringify({ v: 1, kv: LIST_KEY.version, k: keys, r: POSITION.logoRef }),
    "utf8",
  );
  const part = payload.toString("base64url");
  const canonical = JSON.stringify(
    Object.fromEntries(
      Object.entries(binding)
        .filter(([, value]) => value !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ),
  );
  const mac = createHmac("sha256", LIST_KEY.key)
    .update(JSON.stringify(["r39x/list-cursor/v1", operationId, canonical, part]), "utf8")
    .digest();
  return Buffer.concat([mac, payload]).toString("base64url");
};
const asOperation = (
  operationId: string,
  keys: z.ZodType<readonly (string | number | null)[]>,
  key: unknown[],
  binding = logoListBinding(),
  publicRef = POSITION.logoRef,
  cursorKey = LIST_KEY,
) =>
  defineListCursor({ operationId, keys }).encode(
    cursorKey,
    { keys: keyOf(key), publicRef },
    binding,
  );

describe("TC-API-006-002 the cursor of 017 is signed and bound to the Operation and the state filter, never to the limit (SPEC-110 §12 API-QRY-004 / API-QRY-005, §48.3.13)", () => {
  it("TC-API-006-002 (i) a valid cursor reaches the store as the decoded position with the limit of the query, and a cursor issued under the default limit is good for another limit (limit is not bound by the cursor)", async () => {
    const r = rigWithRows(sevenLogos());
    const token = issueLogoCursor(POSITION);
    for (const limit of [1, 5, 100]) {
      const res = await r.listLogos(`?limit=${limit}&cursor=${token}`);
      expect(res.status, `limit ${limit}`).toBe(200);
    }
    expect(r.logos.listCalls.map((call) => call.page)).toEqual(
      [1, 5, 100].map((limit) => ({ after: POSITION, limit })),
    );
  });

  it("TC-API-006-002 (i2) a cursor of a filtered query is good for the same filter and another limit, and its position keeps the integer sort_order (0 and 2147483647 included)", async () => {
    const r = rigWithRows(sevenLogos());
    for (const sortOrder of [0, 2147483647]) {
      const token = issueLogoCursor({ sortOrder, logoRef: ref(0xa01) }, { state: "DRAFT" });
      const res = await r.listLogos(`?state=DRAFT&limit=9&cursor=${token}`);
      expect(res.status, `sort_order ${sortOrder}`).toBe(200);
    }
    expect(r.logos.listCalls.map((call) => call.page.after?.sortOrder)).toEqual([0, 2147483647]);
    for (const call of r.logos.listCalls) expect(call.filter).toEqual({ state: "DRAFT" });
  });

  it("TC-API-006-002 (j) a cursor reused with another state, with none, or issued for none and used with a state is 400 VALIDATION_FAILED (details null, no data, the token not echoed) and the store is not read: never a first page", async () => {
    for (const [issuedFor, usedWith] of [
      [{ state: "DRAFT" }, "?state=PUBLISHED"],
      [{ state: "DRAFT" }, "?state=ARCHIVED"],
      [{ state: "DRAFT" }, ""],
      [{ state: "PUBLISHED" }, "?state=DRAFT"],
      [{}, "?state=DRAFT"],
      [{}, "?state=ARCHIVED"],
    ] as const) {
      const token = issueLogoCursor(POSITION, issuedFor);
      const r = rigWithRows(sevenLogos());
      const joiner = usedWith === "" ? "?" : `${usedWith}&`;
      const text = await forgedBody(await r.listLogos(`${joiner}cursor=${token}`));
      expect(text, `${JSON.stringify(issuedFor)} -> ${usedWith}`).not.toContain(token);
      expect(r.logos.listCalls, `${JSON.stringify(issuedFor)} -> ${usedWith}`).toEqual([]);
    }
  });

  it("TC-API-006-002 (k) a tampered cursor (a character of the MAC, a character of the payload, the tail cut off, text that is not base64url) is 400 and the store is not read", async () => {
    const token = issueLogoCursor(POSITION);
    const flip = (index: number) =>
      token.slice(0, index) + (token[index] === "A" ? "B" : "A") + token.slice(index + 1);
    const bytes = Buffer.from(token, "base64url");
    const payload = bytes.subarray(32).toString("utf8");
    const changedPayload = Buffer.concat([
      bytes.subarray(0, 32),
      Buffer.from(payload.replace(ref(0xa05), ref(0xa06)), "utf8"),
    ]).toString("base64url");
    expect(Buffer.from(changedPayload, "base64url").subarray(32).toString("utf8")).not.toBe(
      payload,
    );
    for (const forged of [
      flip(0),
      flip(20),
      changedPayload,
      token.slice(0, -1),
      token.slice(0, -8),
      `${token}=`,
      bytes.toString("base64"),
      "not a cursor!",
    ]) {
      const r = rigWithRows(sevenLogos());
      await forgedBody(await r.listLogos(`?cursor=${encodeURIComponent(forged)}`));
      expect(r.logos.listCalls).toEqual([]);
    }
  });

  it("TC-API-006-002 (l) a cursor signed for another Operation (the Role Assignment list, the Admin Order list, the owner Order list, with the same key, position and binding), with another key or an older key version is 400 and the store is not read; the cursor of this Operation is the control", async () => {
    const v2 = syntheticCursorKey(13, 2);
    const one = z.tuple([z.number()]);
    const control = issueLogoCursor(POSITION, {}, v2);
    const r0 = rigWithRows(sevenLogos(), { cursorKey: v2 });
    expect((await r0.listLogos(`?cursor=${control}`)).status).toBe(200);
    expect(r0.logos.listCalls[0]?.page.after).toEqual(POSITION);
    const cases: [string, string][] = [
      [
        "API-ADM-ROL-001",
        asOperation("API-ADM-ROL-001", one, [20], logoListBinding(), undefined, v2),
      ],
      [
        "API-ADM-ORD-001",
        asOperation("API-ADM-ORD-001", one, [20], logoListBinding(), undefined, v2),
      ],
      ["API-ORD-001", asOperation("API-ORD-001", one, [20], logoListBinding(), undefined, v2)],
      [
        "API-ADM-CNT-018",
        asOperation("API-ADM-CNT-018", one, [20], logoListBinding(), undefined, v2),
      ],
      [
        "API-ADM-CNT-003",
        asOperation("API-ADM-CNT-003", one, [20], logoListBinding(), undefined, v2),
      ],
      ["another key, same version", issueLogoCursor(POSITION, {}, syntheticCursorKey(21, 2))],
      ["older key version (1)", issueLogoCursor(POSITION, {}, LIST_KEY)],
      [
        "an extra binding key",
        logoListCursorOf(v2, { state: "DRAFT", scope: "x" } as Record<string, string>),
      ],
    ];
    for (const [label, token] of cases) {
      const r = rigWithRows(sevenLogos(), { cursorKey: v2 });
      await forgedBody(await r.listLogos(`?cursor=${token}`));
      expect(r.logos.listCalls, label).toEqual([]);
    }
    // The key of the app is the one that decides: a version-1 cursor is good for a version-1 app.
    const v1 = rigWithRows(sevenLogos());
    expect((await v1.listLogos(`?cursor=${issueLogoCursor(POSITION)}`)).status).toBe(200);
  });

  it("TC-API-006-002 (m) a cursor signed with the right key, Operation and filter whose sort key is not an integer from 0 to 2147483647 (a string, a negative, 2147483648, a fraction, null, two keys, none) is 400 and the store is not read; a non-canonical reference cannot be signed", async () => {
    const cases: [string, string][] = [
      ["a text key", asOperation("API-ADM-CNT-017", z.tuple([z.string()]), ["20"])],
      ["a negative key", asOperation("API-ADM-CNT-017", z.tuple([z.number()]), [-1])],
      ["2147483648", asOperation("API-ADM-CNT-017", z.tuple([z.number()]), [2147483648])],
      // The shared cursor refuses to sign a non-integer, so this token is forged with the MAC the app checks.
      ["a fraction", forgedCursor("API-ADM-CNT-017", [1.5])],
      ["null", asOperation("API-ADM-CNT-017", z.tuple([z.null()]), [null])],
      ["two keys", asOperation("API-ADM-CNT-017", z.tuple([z.number(), z.number()]), [20, 1])],
      ["no key", asOperation("API-ADM-CNT-017", z.tuple([]), [])],
    ];
    for (const [label, token] of cases) {
      const r = rigWithRows(sevenLogos());
      await forgedBody(await r.listLogos(`?cursor=${token}`));
      expect(r.logos.listCalls, label).toEqual([]);
    }
    // Control: the same forged framing with an integer key is accepted, so the 400 of "a fraction" comes from the key, not from a framing that no longer matches the app's MAC.
    const control = rigWithRows(sevenLogos());
    expect(
      (await control.listLogos(`?cursor=${forgedCursor("API-ADM-CNT-017", [20])}`)).status,
    ).toBe(200);
    expect(control.logos.listCalls[0]?.page.after).toEqual({
      sortOrder: 20,
      logoRef: POSITION.logoRef,
    });
    expect(() =>
      asOperation(
        "API-ADM-CNT-017",
        z.tuple([z.number()]),
        [20],
        logoListBinding(),
        ref(0xa0b).toUpperCase(),
      ),
    ).toThrow();
  });

  it("TC-API-006-002 (n) the next_cursor of a 200 carries only the version, the key version, one integer sort key and the Logo's lower-case reference: no name, no URL, no state, at most 512 characters", async () => {
    const r = rigWithRows(sevenLogos());
    const res = await r.listLogos("?limit=2");
    const token = (await res.json()).data.page.next_cursor as string;
    expect(token.length).toBeLessThanOrEqual(512);
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
    const payload = JSON.parse(Buffer.from(token, "base64url").subarray(32).toString("utf8"));
    expect(Object.keys(payload).sort()).toEqual(["k", "kv", "r", "v"]);
    expect(payload.k).toEqual([payload.k[0]]);
    expect(Number.isInteger(payload.k[0])).toBe(true);
    expect(payload.r).toBe(ref(0xa02));
    expect(Buffer.from(token, "base64url").toString("utf8")).not.toContain("example.com");
  });
});

/** A cursor signed for 017 with the key `key` and an arbitrary binding (so that an extra binding key can be forged). */
function logoListCursorOf(key: typeof LIST_KEY, binding: Record<string, string>): string {
  return defineListCursor({
    operationId: "API-ADM-CNT-017",
    keys: z.tuple([z.number().int()]),
  }).encode(key, { keys: [POSITION.sortOrder], publicRef: POSITION.logoRef }, binding);
}

describe("TC-API-006-002 failures of the store and of the configuration are 5xx and never an empty list or a 404 (SPEC-110 §51, §21, DEV-API-003, ADM-CNT-004, REL-DB-009)", () => {
  it("TC-API-006-002 (o) an unavailable store is 503 DATABASE_TEMPORARY_FAILURE, retryable, with no data (never an empty list and never a 404), for 017 and 018, and the store was asked once", async () => {
    for (const read of [
      (r: ReturnType<typeof rigWithRows>) => r.listLogos(),
      (r: ReturnType<typeof rigWithRows>) => r.getLogo(ref(0xa01)),
    ]) {
      const r = rigWithRows(threeLogos());
      r.logos.inject("FP.DB.INSIDE_STATEMENT");
      const res = await read(r);
      expect(res.status).toBe(503);
      const body = (await res.json()) as {
        data?: unknown;
        error: { code: string; retryable: boolean };
      };
      expect(body.error).toMatchObject({ code: "DATABASE_TEMPORARY_FAILURE", retryable: true });
      expect(body).not.toHaveProperty("data");
      expect(r.logos.reads()).toBe(1);
    }
  });

  it("TC-API-006-002 (p) a store that throws is 500 INTERNAL_ERROR and one that throws SQLSTATE 57014 is 503 DATABASE_TEMPORARY_FAILURE, neither with data (017 and 018)", async () => {
    for (const read of [
      (r: ReturnType<typeof rigWithRows>) => r.listLogos(),
      (r: ReturnType<typeof rigWithRows>) => r.getLogo(ref(0xa01)),
    ]) {
      const boom = rigWithRows(threeLogos());
      boom.logos.inject("LOGO.STORE_THROWS");
      const failed = await read(boom);
      expect(failed.status).toBe(500);
      expect((await errorOf(failed)).code).toBe("INTERNAL_ERROR");
      const timeout = rigWithRows(threeLogos());
      timeout.logos.inject("LOGO.STATEMENT_TIMEOUT");
      const unavailable = await read(timeout);
      expect(unavailable.status).toBe(503);
      const body = (await unavailable.json()) as { data?: unknown; error: { code: string } };
      expect(body.error.code).toBe("DATABASE_TEMPORARY_FAILURE");
      expect(body).not.toHaveProperty("data");
    }
  });

  it("TC-API-006-002 (q) a row that does not fit the response schema is 500 INTERNAL_ERROR and no data is sent (the valid row beside it is not sent either): an upper-case reference, an unknown state, a negative or fractional sort_order, a created_at without milliseconds, an empty image_url, a published_at that is a date only, and (v1.4) an http image, a link with a fragment, an IP literal image and a PUBLISHED Logo with published_at null", async () => {
    const bad: SponsorLogoRowLike[] = [
      logoRow(1, { imageUrl: "http://legacy.example.com/old.png" }),
      logoRow(1, { linkUrl: "https://www.example.com/a#frag" }),
      logoRow(1, { imageUrl: "https://192.0.2.1/a.png" }),
      logoRow(1, { state: "PUBLISHED", publishedAt: null }),
      logoRow(1, { logoRef: ref(0xa0b).toUpperCase() }),
      logoRow(1, { state: "archived" as unknown as "ARCHIVED" }),
      logoRow(1, { sortOrder: -1 }),
      logoRow(1, { sortOrder: 1.5 }),
      logoRow(1, { createdAt: "2026-12-01T01:02:03Z" }),
      logoRow(1, { imageUrl: "" }),
      logoRow(1, { publishedAt: "2026-12-03" }),
    ];
    for (const row of bad) {
      const list = rigWithRows([logoRow(2), row]);
      const res = await list.listLogos();
      expect(res.status, JSON.stringify(row)).toBe(500);
      await expectStoredValueInvalid(res, [ref(0xa02)]);
      // The route lower-cases the path, so a row stored with an upper-case reference is handed over by the store, not looked up.
      const one = rigWithRows([row]);
      one.logos.setDetail({ kind: "found", logo: row });
      const detail = await one.getLogo(row.logoRef.toLowerCase());
      expect(detail.status, JSON.stringify(row)).toBe(500);
      await expectStoredValueInvalid(detail);
    }
  });

  it("TC-API-006-002 (q2) (v1.6) the row read only to know there is a next page (the store's limit + 1-th row) is checked too: when it does not fit the response schema the page is a 500 with no data and the valid rows of the page are not sent; a valid one is not in the answer and only opens has_more (API-ADM-READ-004 1: every row read)", async () => {
    const first = logoRow(1, { sortOrder: 0 });
    const badNext: SponsorLogoRowLike[] = [
      logoRow(2, { sortOrder: 1, imageUrl: "http://legacy.example.com/old.png" }),
      logoRow(2, { sortOrder: 1, linkUrl: "https://www.example.com/a?utm=1" }),
      logoRow(2, { sortOrder: 1, state: "PUBLISHED", publishedAt: null }),
      logoRow(2, { sortOrder: 1, createdAt: "2026-12-01T01:02:03Z" }),
    ];
    for (const next of badNext) {
      const r = rigWithRows([first, next]);
      const res = await r.listLogos("?limit=1");
      await expectStoredValueInvalid(res, [first.logoRef, first.displayName]);
      expect(r.logos.listCalls).toHaveLength(1);
      // A store that answers a fixed page with the same row after it is judged the same way.
      const fixed = rigWithRows([]);
      fixed.logos.setList({ kind: "listed", logos: [first], hasMore: true, lookahead: next });
      await expectStoredValueInvalid(await fixed.listLogos("?limit=1"), [first.logoRef]);
      // The whole list (no row after the page) is a 500 as well: the row itself is in it.
      await expectStoredValueInvalid(await r.listLogos("?limit=2"), [first.logoRef]);
      // The detail of the valid row is not affected.
      expect((await r.getLogo(first.logoRef)).status).toBe(200);
    }
    const valid = logoRow(2, { sortOrder: 1 });
    const r = rigWithRows([first, valid]);
    const res = await r.listLogos("?limit=1");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: { items: { logo_ref: string }[]; page: { has_more: boolean } };
    };
    expect(refsOf(body)).toEqual([first.logoRef]);
    expect(body.data.page.has_more).toBe(true);
  });

  it("TC-API-006-002 (q3) (v1.6) spaces around a stored URL are a write rule, not a read rule: an image_url or link_url with a space, a no-break space or an ideographic space before or after it is shown by 018 and by the list exactly as stored; a tab or a line break there (a control character) and a space inside the URL are still a 500 (API-ADM-READ-004 1)", async () => {
    const shown: SponsorLogoRowLike[] = [
      logoRow(1, { imageUrl: "https://logos.example.com/a.png " }),
      logoRow(2, { imageUrl: " https://logos.example.com/b.png" }),
      logoRow(3, { linkUrl: "\u00a0https://www.example.com/c\u3000" }),
      logoRow(4, { linkUrl: "  https://www.example.com/  " }),
    ];
    for (const row of shown) {
      const r = rigWithRows([row]);
      const one = await r.getLogo(row.logoRef);
      expect(one.status, JSON.stringify(row)).toBe(200);
      expect((await one.json()).data).toEqual(detailData(row));
      const list = await r.listLogos();
      expect(list.status, JSON.stringify(row)).toBe(200);
      expect(((await list.json()) as { data: { items: unknown[] } }).data.items).toEqual([
        detailData(row),
      ]);
    }
    const refused: SponsorLogoRowLike[] = [
      logoRow(5, { imageUrl: "https://logos.example.com/a.png\u0009" }),
      logoRow(5, { imageUrl: "\u000ahttps://logos.example.com/a.png" }),
      logoRow(5, { linkUrl: "https://www.example.com/c\u000d\u000a" }),
      logoRow(5, { imageUrl: "https://logos.example.com/a b.png" }),
      logoRow(5, { linkUrl: "   " }),
    ];
    for (const row of refused) {
      const r = rigWithRows([logoRow(6), row]);
      expect((await r.getLogo(row.logoRef)).status, JSON.stringify(row)).toBe(500);
      await expectStoredValueInvalid(await r.listLogos(), [ref(0xa06)]);
    }
  });

  it("TC-API-006-002 (r) (v1.4) two Events are 500 INTERNAL_ERROR for 017 and for 018 (the Operation has no scope: plan G-d-6, API-ADM-READ-004 2), never an empty, partial or 404 answer, and the store is read once for each", async () => {
    const r = rigWithRows(threeLogos());
    r.logos.setList({ kind: "multiple_events" });
    const res = await r.listLogos();
    await expectStoredValueInvalid(res, [ref(0xa01), ref(0xa02), ref(0xa03)]);
    expect(r.logos.reads()).toBe(1);
    r.logos.setDetail({ kind: "multiple_events" });
    const detail = await r.getLogo(ref(0xa01));
    await expectStoredValueInvalid(detail, [ref(0xa01), ref(0xa02), ref(0xa03)]);
    expect(r.logos.detailCalls).toEqual([ref(0xa01)]);
    expect(r.logos.reads()).toBe(2);
    // An unknown reference is a 500 too when there are two Events, not a 404 (the count is read before the row).
    const unknown = await r.getLogo(ref(0xaff));
    await expectStoredValueInvalid(unknown);
    expect(r.logos.detailCalls).toEqual([ref(0xa01), ref(0xaff)]);
  });

  it("TC-API-006-002 (w) (v1.6) a row with a time of year 0000 (created_at, updated_at or published_at) is 500 INTERNAL_ERROR with no data for 018 and for the list that holds it; a row of year 0001 and one of year 9999 are shown as stored (API-ADM-READ-004 1: years 0001-9999)", async () => {
    const year0000: SponsorLogoRowLike[] = [
      logoRow(1, { createdAt: "0000-01-01T00:00:00.000Z" }),
      logoRow(1, { updatedAt: "0000-12-31T23:59:59.999Z" }),
      publishedLogoRow(1, { publishedAt: "0000-06-15T12:00:00.000Z" }),
    ];
    for (const row of year0000) {
      const r = rigWithRows([logoRow(2), row]);
      await expectStoredValueInvalid(await r.getLogo(row.logoRef), [row.logoRef]);
      await expectStoredValueInvalid(await r.listLogos(), [ref(0xa02)]);
    }
    const shown: SponsorLogoRowLike[] = [
      publishedLogoRow(3, {
        publishedAt: "0001-01-01T00:00:00.000Z",
        createdAt: "0001-01-01T00:00:00.000Z",
        updatedAt: "0001-01-01T00:00:00.000Z",
      }),
      publishedLogoRow(4, {
        publishedAt: "9999-12-31T23:59:59.999Z",
        createdAt: "9999-12-31T23:59:59.999Z",
        updatedAt: "9999-12-31T23:59:59.999Z",
      }),
    ];
    for (const row of shown) {
      const r = rigWithRows([row]);
      const one = await r.getLogo(row.logoRef);
      expect(one.status, row.createdAt).toBe(200);
      expect((await one.json()).data).toEqual(detailData(row));
      const list = await r.listLogos();
      expect(list.status, row.createdAt).toBe(200);
      expect(((await list.json()) as { data: { items: unknown[] } }).data.items).toEqual([
        detailData(row),
      ]);
    }
  });

  it("TC-API-006-002 (v) the 500 of a stored value (a row that fails the schema, two Events) is exactly { error: { code, message, retryable false, details null, request_id } } with Cache-Control no-store and no other key, for 017 and 018 (API-ADM-READ-004)", async () => {
    const bad = logoRow(1, { imageUrl: "http://legacy.example.com/old.png" });
    const cases: Array<() => Promise<Response>> = [
      () => rigWithRows([bad]).listLogos(),
      () => rigWithRows([bad]).getLogo(bad.logoRef),
      () => {
        const r = rigWithRows(threeLogos());
        r.logos.setList({ kind: "multiple_events" });
        return r.listLogos();
      },
      () => {
        const r = rigWithRows(threeLogos());
        r.logos.setDetail({ kind: "multiple_events" });
        return r.getLogo(ref(0xa01));
      },
    ];
    for (const [index, run] of cases.entries()) {
      const res = await run();
      const body = await expectStoredValueInvalid(res);
      expect(Object.keys(body), `case ${index}`).toEqual(["error"]);
      expect(Object.keys(body.error).sort(), `case ${index}`).toEqual([
        "code",
        "details",
        "message",
        "request_id",
        "retryable",
      ]);
      expect(body.error.request_id, `case ${index}`).toBe(res.headers.get("X-Request-Id"));
    }
  });

  it("TC-API-006-002 (s) a store that asks for a next page with a last row whose sort_order is not an integer from 0 to 2147483647 is 500 INTERNAL_ERROR (a producer defect), not a cursor of a wrong shape", async () => {
    for (const sortOrder of [-1, 1.5, 2147483648]) {
      const r = rigWithRows([]);
      r.logos.setList({
        kind: "listed",
        logos: [logoRow(1, { sortOrder })],
        hasMore: true,
        lookahead: null,
      });
      const res = await r.listLogos("?limit=1");
      expect(res.status, String(sortOrder)).toBe(500);
      const body = (await res.json()) as { data?: unknown; error: { code: string } };
      expect(body.error.code).toBe("INTERNAL_ERROR");
      expect(body).not.toHaveProperty("data");
    }
  });

  it("TC-API-006-002 (t) an app given no sponsorLogos dependency is 503 TEMPORARY_UNAVAILABLE (retryable, details null) for an Administrator, 017 with and without a cursor and 018", async () => {
    const token = issueLogoCursor(POSITION);
    for (const read of [
      (r: ReturnType<typeof rigWithRows>) => r.listLogos(),
      (r: ReturnType<typeof rigWithRows>) => r.listLogos("?limit=2"),
      (r: ReturnType<typeof rigWithRows>) => r.listLogos(`?cursor=${token}`),
      (r: ReturnType<typeof rigWithRows>) => r.getLogo(ref(0xa01)),
    ]) {
      const r = rigWithRows(threeLogos(), { omitStore: true });
      const res = await read(r);
      expect(res.status).toBe(503);
      expect(await errorOf(res)).toMatchObject({
        code: "TEMPORARY_UNAVAILABLE",
        retryable: true,
        details: null,
      });
      expect(r.logos.sequence).toEqual([]);
    }
  });

  it("TC-API-006-002 (u) an app given no listCursorKey is 503 TEMPORARY_UNAVAILABLE for 017, with and without a cursor, for a query that would be 400 and for a Principal that would be 403, and neither the Principal source nor the store is read (the key is checked before the guard, INF-SEC-007); 018 reads no cursor and is not affected", async () => {
    const token = issueLogoCursor(POSITION);
    for (const principal of ["admin", "staff_only", "no_role"] as const)
      for (const query of ["", "?limit=2", `?cursor=${token}`, "?limit=0", "?foo=1"]) {
        const r = rigWithRows(threeLogos(), {
          omitCursorKey: true,
          principal: () => rolePrincipal(principal),
        });
        const res = await r.listLogos(query);
        expect(res.status, `${principal} ${query}`).toBe(503);
        expect(await errorOf(res), `${principal} ${query}`).toMatchObject({
          code: "TEMPORARY_UNAVAILABLE",
          retryable: true,
          details: null,
        });
        expect(r.principalReads(), `${principal} ${query}`).toBe(0);
        expect(r.logos.sequence, `${principal} ${query}`).toEqual([]);
      }
    const detail = rigWithRows(threeLogos(), { omitCursorKey: true });
    expect((await detail.getLogo(ref(0xa01))).status).toBe(200);
  });
});

describe("TC-API-006-002 the query is the allowlist of SPEC-110 §48.3.13; anything else is 400 VALIDATION_FAILED before the store (API-QRY-001, API-QRY-002, API-QRY-003, API-ADM-READ-001, API-ADM-READ-003)", () => {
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
    "?state=draft",
    "?state=Published",
    "?state=PENDING",
    "?state=",
    "?state=DRAFT&state=PUBLISHED",
    "?state=DRAFT,PUBLISHED",
    "?sort=sort_order",
    "?order_by=state",
    "?order=desc",
    "?offset=1",
    "?page=2",
    "?event_id=1",
    "?q=synthetic",
    "?display_name=synthetic",
    "?published_at=2026-12-03T00:00:00.000Z",
    "?foo=1",
    "?state=DRAFT&foo=1",
    "?=1",
  ];
  for (const query of BAD_QUERIES)
    it(`TC-API-006-002 ${query.slice(0, 60)} is 400 VALIDATION_FAILED with details null, no data, and the store is not read`, async () => {
      const r = rigWithRows(threeLogos());
      await badRequest(await r.listLogos(query));
      expect(r.logos.sequence).toEqual([]);
    });

  it("TC-API-006-002 the Principal is read before the query is judged: an Administrator with a bad query is 400, and the Principal source was read once", async () => {
    const r = rigWithRows(threeLogos());
    await badRequest(await r.listLogos("?foo=1"));
    expect(r.principalReads()).toBe(1);
  });
});

describe("TC-API-006-002 the two reads are in the self_read class: Stage 2 counts them per subject and a refused request never reads the store (SPEC-110 §56.1, §24.1, API-RLC-001)", () => {
  it("TC-API-006-002 with a burst of 1 the second request of the same Administrator is 429 and the store was read once; the 429 is not a 403 and not a 400 (017 and 018)", async () => {
    for (const read of [
      (r: ReturnType<typeof rigWithRows>) => r.listLogos(),
      (r: ReturnType<typeof rigWithRows>) => r.getLogo(ref(0xa01)),
    ]) {
      const r = rigWithRows(threeLogos(), { overrides: selfRead(1, 120) });
      expect((await read(r)).status).toBe(200);
      const second = await read(r);
      expect(second.status).toBe(429);
      expect((await errorOf(second)).code).not.toBe("AUTHORIZATION_DENIED");
      expect(r.logos.reads()).toBe(1);
    }
  });

  it("TC-API-006-002 a per-IP limit of 1 refuses the second request in Stage 1, before the token is verified or the Principal source is read", async () => {
    const r = rigWithRows(threeLogos(), { overrides: selfRead(30, 120, 1) });
    await r.listLogos();
    const readsBefore = r.principalReads();
    const second = await r.getLogo(ref(0xa01));
    expect(second.status).toBe(429);
    expect(r.principalReads()).toBe(readsBefore);
    expect(r.logos.reads()).toBe(1);
  });
});

// ---- TC-API-006-302: the routes and the methods --------------------------------------------------------------------------

/**
 * The routes the registry holds for the Operations this PR registers. PR-L2-5d-2 appends API-ADM-CNT-019 / 020 and PR-L2-5d-3
 * API-ADM-CNT-021 (admin_mutation; 020 and 021 with the resource reference logo_ref) and edit ALLOW below.
 */
const EXPECTED_ROUTES = [
  {
    method: "GET",
    path: LOGO_ROUTE,
    operationId: "API-ADM-CNT-017",
    rateLimitClass: "self_read",
  },
  {
    method: "GET",
    path: LOGO_DETAIL_ROUTE,
    operationId: "API-ADM-CNT-018",
    rateLimitClass: "self_read",
  },
];
/** What a method the path does not have is answered with (SPEC-110 §21 `Allow`: the methods of the path, HEAD with GET). */
const ALLOW = { collection: "GET, HEAD", detail: "GET, HEAD" };
const sponsorRoutes = () => ROUTES.filter((route) => route.path.startsWith(LOGO_ROUTE));
const byOperation = <T extends { operationId: string | null }>(routes: readonly T[]) =>
  [...routes].sort((a, b) => String(a.operationId).localeCompare(String(b.operationId)));

describe("TC-API-006-302 the routes of API-ADM-CNT-017 / 018 and the methods the Sponsor Logo paths do not have (SPEC-110 §47.1, §7, §56.1, API-RLC-001, API-RLC-002, TST-API-001, TST-DB-006)", () => {
  it("TC-API-006-302 (a) the base ROUTES holds the two reads once each: GET /api/v1/admin/sponsor-logos as API-ADM-CNT-017 and GET /api/v1/admin/sponsor-logos/:logo_ref as API-ADM-CNT-018, both in class self_read with no resource reference (Stage 3 has nothing to read), and no other Sponsor Logo route yet", () => {
    expect(byOperation(sponsorRoutes())).toEqual(EXPECTED_ROUTES);
    for (const route of sponsorRoutes())
      expect(
        (route as { resourceReferences?: readonly string[] }).resourceReferences ?? [],
      ).toEqual([]);
    for (const operationId of ["API-ADM-CNT-017", "API-ADM-CNT-018"])
      expect(ROUTES.filter((route) => route.operationId === operationId)).toHaveLength(1);
  });

  it("TC-API-006-302 (b) classifyRequest gives each path self_read and its Operation for GET; a trailing slash, a sub-path, a sibling path and another method are unclassified", () => {
    expect(classifyRequest("GET", LOGO_PATH)).toEqual({
      classId: "self_read",
      operationId: "API-ADM-CNT-017",
    });
    expect(classifyRequest("GET", logoPath(ref(0xa01)))).toEqual({
      classId: "self_read",
      operationId: "API-ADM-CNT-018",
    });
    expect(classifyRequest("GET", `${LOGO_PATH}/`)).toBeUndefined();
    expect(classifyRequest("GET", `${logoPath(ref(0xa01))}/delete`)).toBeUndefined();
    expect(classifyRequest("GET", `${logoPath(ref(0xa01))}/publication`)).toBeUndefined();
    expect(classifyRequest("GET", "/api/v1/admin/sponsor-logo")).toBeUndefined();
    expect(classifyRequest("DELETE", LOGO_PATH)).toBeUndefined();
    expect(classifyRequest("DELETE", logoPath(ref(0xa01)))).toBeUndefined();
    expect(classifyRequest("PUT", logoPath(ref(0xa01)))).toBeUndefined();
  });

  it("TC-API-006-302 (c) both path templates are logged http_route values (bounded, no raw reference)", () => {
    expect(LOGGED_ROUTE_TEMPLATES.has(LOGO_ROUTE)).toBe(true);
    expect(LOGGED_ROUTE_TEMPLATES.has(LOGO_DETAIL_ROUTE)).toBe(true);
  });

  it("TC-API-006-302 (d) the mounted app has GET entries only on the two paths and no DELETE, PUT or catch-all entry: a delete route does not exist", () => {
    const r = rigWithRows(threeLogos());
    const mounted = r.app.routes.filter(({ path }) => path.startsWith(LOGO_ROUTE));
    expect(mounted.length).toBeGreaterThanOrEqual(5);
    const methods = new Set(mounted.map(({ method }) => method));
    // PR-L2-5d-1: GET only. PR-L2-5d-2 / 5d-3 add POST and PATCH here, never DELETE, PUT or ALL.
    expect([...methods]).toEqual(["GET"]);
    expect(
      mounted.map(({ path }) => path).filter((path) => /delete|remove|purge/i.test(path)),
    ).toEqual([]);
  });

  it("TC-API-006-302 (e) PUT, PATCH and DELETE on the collection are 405 METHOD_NOT_ALLOWED with Allow naming the methods of the path and never reach the store", async () => {
    for (const verb of ["PUT", "PATCH", "DELETE"]) {
      const r = rigWithRows(threeLogos());
      const res = await r.send(LOGO_PATH, {
        method: verb,
        headers: { ...bearer, Origin: WEB, "Content-Type": "application/json" },
        ...(verb === "DELETE" ? {} : { body: "{}" }),
      });
      expect(res.status, verb).toBe(405);
      expect(res.headers.get("Allow"), verb).toBe(ALLOW.collection);
      expect((await errorOf(res)).code, verb).toBe("METHOD_NOT_ALLOWED");
      expect(r.logos.sequence, verb).toEqual([]);
    }
  });

  it("TC-API-006-302 (f) PUT, POST and DELETE on a Logo are 405 METHOD_NOT_ALLOWED with Allow naming the methods of the path (never DELETE or PUT), never reach the store and leave every row as it was: there is no hard delete (SPEC-110 §7, §47.1)", async () => {
    for (const verb of ["PUT", "POST", "DELETE"]) {
      const r = rigWithRows(threeLogos());
      const res = await r.send(logoPath(ref(0xa01)), {
        method: verb,
        headers: { ...bearer, Origin: WEB, "Content-Type": "application/json" },
        ...(verb === "DELETE" ? {} : { body: "{}" }),
      });
      expect(res.status, verb).toBe(405);
      const allow = res.headers.get("Allow") ?? "";
      expect(allow, verb).toBe(ALLOW.detail);
      expect(allow, verb).not.toContain("DELETE");
      expect(allow, verb).not.toContain("PUT");
      expect((await errorOf(res)).code, verb).toBe("METHOD_NOT_ALLOWED");
      expect(r.logos.sequence, verb).toEqual([]);
      const still = await r.getLogo(ref(0xa01));
      expect(still.status, verb).toBe(200);
    }
  });

  it("TC-API-006-302 (g) a path that is not a Sponsor Logo route is 404 RESOURCE_NOT_FOUND and never reaches the store: .../{ref}/delete, .../{ref}/remove, .../{ref}/extra, the singular /sponsor-logo and a Logo path with two segments", async () => {
    for (const path of [
      `${logoPath(ref(0xa01))}/delete`,
      `${logoPath(ref(0xa01))}/remove`,
      `${logoPath(ref(0xa01))}/extra`,
      "/api/v1/admin/sponsor-logo",
      `${LOGO_PATH}/${ref(0xa01)}/${ref(0xa02)}`,
    ]) {
      for (const method of ["GET", "DELETE"]) {
        const r = rigWithRows(threeLogos());
        const res = await r.send(path, {
          method,
          headers: { ...bearer, Origin: WEB, "Content-Type": "application/json" },
        });
        expect(res.status, `${method} ${path}`).toBe(404);
        expect((await errorOf(res)).code, `${method} ${path}`).toBe("RESOURCE_NOT_FOUND");
        expect(r.logos.sequence, `${method} ${path}`).toEqual([]);
      }
    }
  });

  it("TC-API-006-302 (h) the repository has no function that deletes a Logo (SPEC-110 §7, TST-DB-006): the object createSponsorLogoAdminRepository returns holds the reads (the Capability denial Audit is the shared createCapabilityDenialRepository of PR-L2-5-0, not a Sponsor Logo function), and no name that removes, deletes or purges; the package root exports no such function either", () => {
    const factory = (dbPackage as unknown as Record<string, unknown>)
      .createSponsorLogoAdminRepository as ((pool: unknown) => Record<string, unknown>) | undefined;
    if (factory === undefined)
      throw new Error("@off-r39x/db does not export createSponsorLogoAdminRepository yet");
    const repository = factory({
      connect: () => {
        throw new Error("synthetic: the repository must not connect while it is built");
      },
      query: () => {
        throw new Error("synthetic: the repository must not query while it is built");
      },
    });
    const names = Object.keys(repository);
    for (const name of ["list", "detail"]) expect(typeof repository[name], name).toBe("function");
    expect(repository).not.toHaveProperty("recordDenial");
    expect(names.filter((name) => /delete|remove|purge|destroy|drop|truncate/i.test(name))).toEqual(
      [],
    );
    expect(
      Object.keys(dbPackage).filter(
        (name) => /logo/i.test(name) && /delete|remove|purge|destroy|drop|truncate/i.test(name),
      ),
    ).toEqual([]);
  });
});
