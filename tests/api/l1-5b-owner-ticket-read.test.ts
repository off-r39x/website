import { describe, expect, it } from "vitest";
import {
  bearer,
  CHECKED_IN_AT,
  createRecordingOwnerTicketStore,
  detailData,
  errorOf,
  itemData,
  LIST_PATH,
  MISSING_TICKET_REF,
  OTHER_PROFILE_REF,
  ownerTicketRig,
  PROFILE_REF,
  principalRow,
  stored,
  TICKET_REF,
  ticketPath,
  ticketRow,
  withoutMeta,
} from "../harness/api/owner-ticket-read.ts";

// PR-L1-5b C1 (TC-API-003-222, G4): HTTP contract of API-TKT-001 (GET /api/v1/self/entry-tickets) and API-TKT-002
// (GET /api/v1/self/entry-tickets/{ticket_ref}) on createApp with a stub Principal source, a recording
// OwnerEntryTicketReadStore (AppDependencies.ownerTickets) and the in-memory rate limit. SPEC-110 §21, §24, §33
// (UCR-110-034), §51, SEC-AUTH-013; the cache headers are those of the owner Order reads (plan Q12 = A). Capability
// tickets.self.read is AUTHENTICATED: a resolved Principal always has it, so the 403 that remains is the missing Business
// Profile. Written before the routes exist, so each case fails until PR-L1-5b C4. Synthetic data only.

const CACHE = "no-store, private, max-age=0";
const REQUESTS = [
  ["API-TKT-001", LIST_PATH],
  ["API-TKT-002", ticketPath(TICKET_REF)],
] as const;

const calls = (r: ReturnType<typeof ownerTicketRig>) => [
  ...r.store.listCalls,
  ...r.store.readCalls,
];

const expectHeaders = async (res: Response, label: string) => {
  expect(res.headers.get("Cache-Control"), label).toBe(CACHE);
  expect(res.headers.get("Pragma"), label).toBe("no-cache");
  const body = (await res.clone().json()) as {
    meta?: { request_id: string };
    error?: { request_id: string };
  };
  expect(body.meta?.request_id ?? body.error?.request_id, label).toBe(
    res.headers.get("X-Request-Id"),
  );
};

describe("TC-API-003-222 success (API-TKT-001, API-TKT-002, SPEC-110 §19, §33)", () => {
  it("TC-API-003-222 the list is { data: { items, page }, meta } and reads the store once for the verified Profile, with the default limit 30 and no position", async () => {
    const r = ownerTicketRig();
    const res = await r.list();
    expect(res.status).toBe(200);
    await expectHeaders(res, "list");
    expect(await res.json()).toEqual({
      data: { items: [itemData(ticketRow())], page: { next_cursor: null, has_more: false } },
      meta: { request_id: res.headers.get("X-Request-Id") },
    });
    expect(r.store.listCalls).toEqual([{ profileRef: PROFILE_REF, after: undefined, limit: 30 }]);
  });

  it("TC-API-003-222 the detail is the item and check_in; an upper-case reference reads the same Ticket and the body shows it in lower case", async () => {
    const row = ticketRow({ state: "USED", checkIn: { checkedInAt: CHECKED_IN_AT } });
    const store = createRecordingOwnerTicketStore([stored(row)]);
    const r = ownerTicketRig({ store });
    const res = await r.get(TICKET_REF.toUpperCase());
    expect(res.status).toBe(200);
    await expectHeaders(res, "detail");
    expect(await res.json()).toEqual({
      data: detailData(row),
      meta: { request_id: res.headers.get("X-Request-Id") },
    });
    expect(store.readCalls).toEqual([{ profileRef: PROFILE_REF, ticketRef: TICKET_REF }]);
  });

  it("TC-API-003-222 the detail does not read the query: a profile, owner or state named in it changes nothing (SPEC-110 §33, DEV-API-005)", async () => {
    const plain = ownerTicketRig();
    const withQuery = ownerTicketRig();
    const a = await plain.get(TICKET_REF);
    const b = await withQuery.get(
      TICKET_REF,
      `?owner_profile_ref=${OTHER_PROFILE_REF}&state=USED&limit=0&foo=1&foo=2`,
      { ...bearer, "X-Profile-Ref": OTHER_PROFILE_REF },
    );
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(await withoutMeta(b)).toEqual(await withoutMeta(a));
    expect(withQuery.store.readCalls).toEqual(plain.store.readCalls);
  });

  it("TC-API-003-222 another Profile's Ticket and a missing one are the same 404 RESOURCE_NOT_FOUND, equal but for the request id", async () => {
    const r = ownerTicketRig({
      store: createRecordingOwnerTicketStore([stored({}, OTHER_PROFILE_REF)]),
    });
    const foreign = await r.get(TICKET_REF);
    const missing = await r.get(MISSING_TICKET_REF);
    expect([foreign.status, missing.status]).toEqual([404, 404]);
    await expectHeaders(foreign, "404");
    const text = JSON.stringify(await withoutMeta(foreign.clone()));
    expect(JSON.stringify(await withoutMeta(missing))).toBe(text);
    expect((await errorOf(foreign)).code).toBe("RESOURCE_NOT_FOUND");
    for (const word of ["VALID", "synthetic-entry-ticket", "order_ref", "offering"])
      expect(text, word).not.toContain(word);
  });
});

describe("TC-API-003-222 authentication, authorization and input are decided before the store is read (SPEC-110 §21, §24)", () => {
  it.each(REQUESTS)(
    "TC-API-003-222 %s: no token and a bad token are 401, and neither reads the Principal or the store",
    async (_id, path) => {
      const r = ownerTicketRig();
      const none = await r.send(path);
      expect(none.status).toBe(401);
      await expectHeaders(none, "401");
      expect((await errorOf(none)).code).toBe("AUTHENTICATION_REQUIRED");
      const bad = await r.send(path, { headers: { Authorization: "Bearer e30.e30.YmFk" } });
      expect(bad.status).toBe(401);
      expect(calls(r)).toEqual([]);
      expect(r.principalReads()).toBe(0);
    },
  );

  it.each(REQUESTS)(
    "TC-API-003-222 %s: an unverified Email is 403 EMAIL_VERIFICATION_REQUIRED and a Principal with no Business Profile is 403 AUTHORIZATION_DENIED (not a 404 or an empty list)",
    async (_id, path) => {
      for (const [kind, code] of [
        ["unverified", "EMAIL_VERIFICATION_REQUIRED"],
        ["no_profile", "AUTHORIZATION_DENIED"],
      ] as const) {
        const r = ownerTicketRig({ principal: () => principalRow(kind) });
        const res = await r.send(path, { headers: bearer });
        expect(res.status, kind).toBe(403);
        await expectHeaders(res, kind);
        expect((await errorOf(res)).code, kind).toBe(code);
        expect(calls(r), kind).toEqual([]);
      }
    },
  );

  it("TC-API-003-222 a ticket_ref that is not a canonical UUID is 400 VALIDATION_FAILED and the store is not read", async () => {
    for (const value of [
      "not-a-uuid",
      `%20${TICKET_REF}`,
      `${TICKET_REF}0`,
      TICKET_REF.replaceAll("-", ""),
      "00000000-0000-0000-0000-000000000000",
      "ffffffff-ffff-ffff-ffff-ffffffffffff",
    ]) {
      const r = ownerTicketRig();
      const res = await r.get(value);
      expect(res.status, value).toBe(400);
      expect((await errorOf(res)).code, value).toBe("VALIDATION_FAILED");
      expect(r.store.readCalls, value).toEqual([]);
    }
  });

  it("TC-API-003-222 an unknown or out-of-range list query is 400 VALIDATION_FAILED and the store is not read", async () => {
    for (const query of [
      "?state=VALID",
      "?sort=issued_at",
      `?owner_profile_ref=${OTHER_PROFILE_REF}`,
      "?limit=0",
      "?limit=101",
      "?limit=abc",
    ]) {
      const r = ownerTicketRig();
      const res = await r.list(query);
      expect(res.status, query).toBe(400);
      expect((await errorOf(res)).code, query).toBe("VALIDATION_FAILED");
      expect(r.store.listCalls, query).toEqual([]);
    }
  });

  it.each(REQUESTS)(
    "TC-API-003-222 %s: an app given no ownerTickets dependency is 503 TEMPORARY_UNAVAILABLE and the Principal source is not read",
    async (_id, path) => {
      const r = ownerTicketRig({ omitStore: true });
      const res = await r.send(path, { headers: bearer });
      expect(res.status).toBe(503);
      await expectHeaders(res, "503");
      expect((await errorOf(res)).code).toBe("TEMPORARY_UNAVAILABLE");
      expect(r.principalReads()).toBe(0);
    },
  );

  it("TC-API-003-222 an app given no listCursorKey answers the list 503 before the Principal source is read, and the detail still works", async () => {
    const r = ownerTicketRig({ omitCursorKey: true });
    const res = await r.list();
    expect(res.status).toBe(503);
    expect((await errorOf(res)).code).toBe("TEMPORARY_UNAVAILABLE");
    expect(r.principalReads()).toBe(0);
    expect(r.store.listCalls).toEqual([]);
    expect((await r.get(TICKET_REF)).status).toBe(200);
  });

  it.each(REQUESTS)(
    "TC-API-003-222 %s: POST, PUT, PATCH and DELETE are 405 METHOD_NOT_ALLOWED with Allow: GET, HEAD",
    async (_id, path) => {
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        const r = ownerTicketRig();
        const res = await r.send(path, { method, headers: bearer });
        expect(res.status, method).toBe(405);
        expect((await errorOf(res)).code, method).toBe("METHOD_NOT_ALLOWED");
        expect(res.headers.get("Allow"), method).toBe("GET, HEAD");
        expect(calls(r), method).toEqual([]);
      }
    },
  );
});

describe("TC-API-003-222 failures of the store (SPEC-110 §50, §51, DEV-API-003)", () => {
  it.each(REQUESTS)(
    "TC-API-003-222 %s: unavailable is 503 DATABASE_TEMPORARY_FAILURE retryable, a throw is 500, SQLSTATE 57014 thrown is 503; never data",
    async (_id, path) => {
      for (const [point, status, code] of [
        ["FP.DB.INSIDE_STATEMENT", 503, "DATABASE_TEMPORARY_FAILURE"],
        ["TICKET.STATEMENT_TIMEOUT", 503, "DATABASE_TEMPORARY_FAILURE"],
        ["TICKET.STORE_THROWS", 500, "INTERNAL_ERROR"],
      ] as const) {
        const r = ownerTicketRig();
        r.store.inject(point);
        const res = await r.send(path, { headers: bearer });
        expect(res.status, point).toBe(status);
        await expectHeaders(res, point);
        const body = (await res.json()) as {
          data?: unknown;
          error: { code: string; retryable: boolean; details: unknown };
        };
        expect(body.error, point).toMatchObject({ code, details: null });
        if (status === 503) expect(body.error.retryable, point).toBe(true);
        expect(body, point).not.toHaveProperty("data");
      }
    },
  );
});
