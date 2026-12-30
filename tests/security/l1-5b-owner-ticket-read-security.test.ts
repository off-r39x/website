import { assertRouteRegistry } from "@off-r39x/security";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineListCursor } from "../../apps/api/src/api/pagination.ts";
import { classifyRequest, LOGGED_ROUTE_TEMPLATES, ROUTES } from "../../apps/api/src/api/routes.ts";
import type { PrincipalRecord } from "../../packages/auth/src/index.ts";
import {
  bearer,
  CHECKED_IN_AT,
  createRecordingOwnerTicketStore,
  issueTicketCursor,
  LIST_KEY,
  LIST_PATH,
  listBinding,
  MICRO_UTC,
  OFFERING_REF,
  ORDER_REF,
  OTHER_PROFILE_REF,
  type OwnerTicketRigOptions,
  ownerTicketRig,
  PROFILE_REF,
  principalRow,
  ref,
  type StoredTicket,
  sortKeyOf,
  stored,
  ticketListCursor,
  ticketPath,
  ticketRow,
} from "../harness/api/owner-ticket-read.ts";
import { syntheticCursorKey } from "../harness/pagination.ts";

// PR-L1-5b C1 (TC-API-QRY-005-004, TC-TQR-DSP-004-201, TC-API-RLC-001-201, G5): SPEC-110 §12 API-QRY-004 / API-QRY-005,
// §33 (UCR-110-034: the cursor is bound to the caller's Business Profile; no ordinal, internal, owner or Staff
// identifier, validity, QR, Stripe ID or Event is returned), §55, §56.1, TQR-DSP-004, AR-OWN-004, API-RLC-001,
// DEV-RLM-005, DEV-API-003; on createApp with a recording owner Ticket store (no database). Written before the routes
// exist, so each case fails until PR-L1-5b C4. Synthetic data only.

const at = (n: number) => `2026-12-01T00:00:0${n}.000Z`;
const rowN = (n: number, owner = PROFILE_REF): StoredTicket =>
  stored({ ticketRef: ref(0x700 + n), issuedAt: at(n) }, owner);
const threeRows = () => [rowN(1), rowN(2), rowN(3)];
const rigWith = (tickets: StoredTicket[], options: OwnerTicketRigOptions = {}) =>
  ownerTicketRig({ store: createRecordingOwnerTicketStore(tickets), ...options });
const profileB = (): PrincipalRecord => {
  const base = principalRow("verified");
  if (!base.profile) throw new Error("fixture");
  return { ...base, profile: { ...base.profile, publicRef: OTHER_PROFILE_REF } };
};
const expectRejected = async (res: Response, label: string) => {
  expect(res.status, label).toBe(400);
  const body = (await res.json()) as {
    data?: unknown;
    error: { code: string; retryable: boolean; details: unknown };
  };
  expect(body.error, label).toMatchObject({
    code: "VALIDATION_FAILED",
    retryable: false,
    details: null,
  });
  expect(body, label).not.toHaveProperty("data");
};

describe("TC-API-QRY-005-004 the cursor of API-TKT-001 is bound to the Profile it was issued to (API-QRY-004, API-QRY-005, AR-OWN-002, AR-OWN-003)", () => {
  it("TC-API-QRY-005-004 the cursor of Profile A is accepted by A and is 400 for Profile B, whose store is not read (B is not given a first page)", async () => {
    const store = createRecordingOwnerTicketStore([...threeRows(), rowN(4, OTHER_PROFILE_REF)]);
    const a = ownerTicketRig({ store });
    const first = await a.list("?limit=2");
    expect(first.status).toBe(200);
    const token = (await first.json()).data.page.next_cursor as string;
    expect(token).toEqual(expect.any(String));
    const second = await a.list(`?limit=2&cursor=${token}`);
    expect(second.status).toBe(200);
    expect(
      (await second.json()).data.items.map((i: { ticket_ref: string }) => i.ticket_ref),
    ).toEqual([ref(0x701)]);
    expect(store.listCalls.at(-1)?.after).toEqual({
      issuedAt: sortKeyOf(at(2)),
      ticketRef: ref(0x702),
    });
    const before = store.listCalls.length;
    const b = ownerTicketRig({ store, principal: profileB });
    await expectRejected(await b.list(`?limit=2&cursor=${token}`), "Profile B");
    expect(store.listCalls).toHaveLength(before);
  });

  it("TC-API-QRY-005-004 a cursor of API-ORD-001, one with another key or key version, a tampered one, one without the Profile binding, a wrong sort key and a length of 0 or 513 are 400 and the store is not read", async () => {
    const keys = z.tuple([z.string().regex(MICRO_UTC)]);
    const position = { keys: [sortKeyOf(at(2))] as [string], publicRef: ref(0x702) };
    const good = issueTicketCursor({ sortKey: sortKeyOf(at(2)), ticketRef: ref(0x702) });
    const v2 = syntheticCursorKey(13, 2);
    const order = defineListCursor({ operationId: "API-ORD-001", keys });
    const cases: [string, string, OwnerTicketRigOptions?][] = [
      ["API-ORD-001 cursor", order.encode(LIST_KEY, position, listBinding())],
      ["another key", ticketListCursor.encode(syntheticCursorKey(21, 1), position, listBinding())],
      ["older key version", good, { cursorKey: v2 }],
      ["MAC changed", `${good[0] === "A" ? "B" : "A"}${good.slice(1)}`],
      ["tail cut", good.slice(0, -8)],
      ["no Profile binding", ticketListCursor.encode(LIST_KEY, position, {})],
      [
        "milliseconds only",
        defineListCursor({ operationId: "API-TKT-001", keys: z.tuple([z.string()]) }).encode(
          LIST_KEY,
          { keys: [at(2)], publicRef: ref(0x702) },
          listBinding(),
        ),
      ],
      ["empty", ""],
      ["513 characters", "a".repeat(513)],
    ];
    for (const [label, token, options] of cases) {
      const r = rigWith(threeRows(), options);
      await expectRejected(await r.list(`?cursor=${encodeURIComponent(token)}`), label);
      expect(r.store.listCalls, label).toEqual([]);
    }
    expect((await rigWith(threeRows()).list(`?cursor=${good}`)).status).toBe(200);
  });

  it("TC-API-QRY-005-004 an unknown query is 400 (state, sort, owner_profile_ref)", async () => {
    for (const query of ["?state=VALID", "?sort=issued_at", `?owner_profile_ref=${PROFILE_REF}`]) {
      const r = rigWith(threeRows());
      await expectRejected(await r.list(query), query);
      expect(r.store.listCalls, query).toEqual([]);
    }
  });

  it("TC-API-QRY-005-004 the next_cursor carries only v, kv, k (one microsecond instant) and r (the Ticket reference): no Profile reference, internal id or key", async () => {
    const res = await rigWith(threeRows()).list("?limit=2");
    expect(res.status).toBe(200);
    const token = (await res.json()).data.page.next_cursor as string;
    expect(token.length).toBeLessThanOrEqual(512);
    const bytes = Buffer.from(token, "base64url");
    const text = bytes.subarray(32).toString("utf8");
    const payload = JSON.parse(text) as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(["k", "kv", "r", "v"]);
    expect(payload.k).toEqual([sortKeyOf(at(2))]);
    expect(payload.r).toBe(ref(0x702));
    expect(text).not.toContain(PROFILE_REF);
    expect(text).not.toContain(Buffer.alloc(32, 13).toString("base64"));
  });
});

describe("TC-TQR-DSP-004-201 the answers disclose nothing beyond §33 (TQR-DSP-004, AR-OWN-004, SPEC-110 §55, DEV-API-003)", () => {
  const walk = (value: unknown, keys: string[], strings: string[], numbers: string[]) => {
    if (typeof value === "number") numbers.push(String(value));
    else if (typeof value === "string") strings.push(value);
    else if (Array.isArray(value)) for (const entry of value) walk(entry, keys, strings, numbers);
    else if (value && typeof value === "object")
      for (const [key, entry] of Object.entries(value)) {
        keys.push(key);
        walk(entry, keys, strings, numbers);
      }
  };

  it("TC-TQR-DSP-004-201 a list and a detail with a Check-in have no ordinal, internal, owner, Staff, validity, QR, Stripe or Event key, no number, and no QR payload or Stripe ID string", async () => {
    // The store row carries fields no answer may show.
    const hidden = {
      issuanceOrdinal: 3,
      id: "911",
      ownerProfileId: "912",
      validFrom: at(1),
      qrPayload: "r39x1.synthetic",
      stripeSessionId: "cs_test_synthetic",
    };
    const tickets = threeRows().map((ticket) => ({
      ...ticket,
      row: { ...ticket.row, ...hidden, checkIn: { checkedInAt: CHECKED_IN_AT } },
    }));
    const r = rigWith(tickets);
    for (const res of [await r.list(), await r.get(ref(0x701))]) {
      expect(res.status).toBe(200);
      const keys: string[] = [];
      const strings: string[] = [];
      const numbers: string[] = [];
      walk(((await res.json()) as { data: unknown }).data, keys, strings, numbers);
      expect(keys.length).toBeGreaterThan(0);
      for (const key of keys)
        expect(key, key).not.toMatch(
          /ordinal|^id$|_id$|owner|profile|valid_from|valid_until|qr|payload|token|stripe|staff|role|assignment|event/,
        );
      expect(numbers).toEqual([]);
      for (const text of strings) {
        expect(text, text).not.toContain("r39x1.");
        expect(text, text).not.toMatch(/^(cs|pi|ch)_/);
      }
    }
  });

  it("TC-TQR-DSP-004-201 404, 400, 503 and 500 carry details null and no SQLSTATE or stack", async () => {
    const attempts: [string, number, () => Promise<Response>][] = [
      ["404", 404, () => rigWith([]).get(ref(0x701))],
      ["400 ref", 400, () => rigWith([]).get("x")],
      ["400 query", 400, () => rigWith([]).list("?foo=1")],
    ];
    for (const [point, status] of [
      ["FP.DB.INSIDE_STATEMENT", 503],
      ["TICKET.STATEMENT_TIMEOUT", 503],
      ["TICKET.STORE_THROWS", 500],
    ] as const)
      attempts.push([
        point,
        status,
        () => {
          const r = rigWith(threeRows());
          r.store.inject(point);
          return r.get(ref(0x701));
        },
      ]);
    for (const [label, status, run] of attempts) {
      const res = await run();
      expect(res.status, label).toBe(status);
      const text = await res.text();
      expect((JSON.parse(text) as { error: { details: unknown } }).error.details, label).toBeNull();
      expect(text, label).not.toMatch(/57014|synthetic ticket store|\bat .+:\d+:\d+|SELECT/);
    }
  });

  it("TC-TQR-DSP-004-201 a row that does not fit the response schema is 500 INTERNAL_ERROR with no data (the value is never guessed or echoed)", async () => {
    for (const bad of [
      ticketRow({ issuedAt: "out-of-range" }),
      ticketRow({ state: "REVOKED" as never }),
      ticketRow({ orderRef: "NOT-A-REF" }),
      ticketRow({ checkIn: { checkedInAt: "out-of-range" } }),
    ]) {
      const tickets = [{ ownerProfileRef: PROFILE_REF, row: bad }];
      const responses = [await rigWith(tickets).get(bad.ticketRef)];
      // The list has no check_in, so only a bad item field fails it.
      if (bad.checkIn === null) responses.push(await rigWith(tickets).list());
      for (const res of responses) {
        expect(res.status).toBe(500);
        const text = await res.text();
        const body = JSON.parse(text) as { data?: unknown; error: { code: string } };
        expect(body.error.code).toBe("INTERNAL_ERROR");
        expect(body).not.toHaveProperty("data");
        expect(text).not.toContain("out-of-range");
        expect(text).not.toContain("NOT-A-REF");
      }
    }
  });

  it("TC-TQR-DSP-004-201 the logs of a successful, a refused and a failed read hold no Ticket, Order or Offering reference and no cursor", async () => {
    const otherTicket = rowN(4, OTHER_PROFILE_REF);
    const missing = ref(0x7ff);
    const malformed = "synthetic-malformed-ticket-ref";
    const r = rigWith([...threeRows(), otherTicket]);
    let requests = 0;
    const expectStatus = async (pending: Promise<Response>, status: number, label: string) => {
      requests += 1;
      const res = await pending;
      expect(res.status, label).toBe(status);
      return res;
    };

    // Successful: two pages (the second with the cursor of the first) and a detail.
    const first = await expectStatus(r.list("?limit=2"), 200, "first page");
    const page1 = (await first.json()).data;
    const cursor = page1.page.next_cursor as string;
    expect(cursor).toEqual(expect.any(String));
    const second = await expectStatus(r.list(`?limit=2&cursor=${cursor}`), 200, "second page");
    const returned = [...page1.items, ...(await second.json()).data.items].map(
      (item: { ticket_ref: string }) => item.ticket_ref,
    );
    expect(returned).toEqual([ref(0x703), ref(0x702), ref(0x701)]);
    await expectStatus(r.get(ref(0x701)), 200, "detail");

    // Refused: 404 (another Profile's Ticket, a missing one) and 400 (a reference and a cursor of the wrong form).
    const tampered = `${cursor[0] === "A" ? "B" : "A"}${cursor.slice(1)}`;
    await expectStatus(r.get(otherTicket.row.ticketRef), 404, "another Profile's Ticket");
    await expectStatus(r.get(missing), 404, "missing Ticket");
    await expectStatus(r.get(malformed), 400, "malformed reference");
    await expectStatus(r.list(`?limit=2&cursor=${tampered}`), 400, "tampered cursor");

    // Failed: an unavailable store (503) and a throwing one (500), with a cursor and with a reference.
    r.store.inject("FP.DB.INSIDE_STATEMENT");
    await expectStatus(r.list(`?limit=2&cursor=${cursor}`), 503, "list 503");
    await expectStatus(r.get(ref(0x702)), 503, "detail 503");
    r.store.inject("TICKET.STORE_THROWS");
    await expectStatus(r.list(`?limit=2&cursor=${cursor}`), 500, "list 500");
    await expectStatus(r.get(ref(0x703)), 500, "detail 500");

    const completions = r.lines.filter((line) => line.includes('"http.request.completed"'));
    expect(completions).toHaveLength(requests);
    const forbidden = [
      ...returned,
      otherTicket.row.ticketRef,
      missing,
      malformed,
      ORDER_REF,
      OFFERING_REF,
      cursor,
      tampered,
      // A truncated copy (a log field holds at most 128 characters) is a leak too.
      cursor.slice(0, 32),
      tampered.slice(0, 32),
    ];
    for (const line of r.lines) for (const value of forbidden) expect(line).not.toContain(value);
  });
});

describe("TC-API-RLC-001-201 the route registry of API-TKT-001 / 002 (API-RLC-001, DEV-RLM-005, SPEC-110 §56.1)", () => {
  const DETAIL_TEMPLATE = `${LIST_PATH}/:ticket_ref`;

  it("TC-API-RLC-001-201 ROUTES holds each path once, as its Operation in class self_read with no resource reference", () => {
    for (const [path, operationId] of [
      [LIST_PATH, "API-TKT-001"],
      [DETAIL_TEMPLATE, "API-TKT-002"],
    ] as const) {
      const matches = ROUTES.filter((route) => route.path === path);
      expect(matches).toEqual([{ method: "GET", path, operationId, rateLimitClass: "self_read" }]);
      expect(matches[0]).not.toHaveProperty("resourceReferences");
      expect(ROUTES.filter((route) => route.operationId === operationId)).toHaveLength(1);
      expect(LOGGED_ROUTE_TEMPLATES).toContain(path);
    }
    expect(() => assertRouteRegistry(ROUTES)).not.toThrow();
  });

  it("TC-API-RLC-001-201 classifyRequest gives each path self_read and its Operation for GET only; the QR path of API-TKT-003 is not registered", () => {
    expect(classifyRequest("GET", LIST_PATH)).toEqual({
      classId: "self_read",
      operationId: "API-TKT-001",
    });
    expect(classifyRequest("GET", ticketPath(ref(0x701)))).toEqual({
      classId: "self_read",
      operationId: "API-TKT-002",
    });
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect(classifyRequest(method, LIST_PATH), method).toBeUndefined();
      expect(classifyRequest(method, ticketPath(ref(0x701))), method).toBeUndefined();
    }
    expect(classifyRequest("GET", `${ticketPath(ref(0x701))}/qr`)).toBeUndefined();
  });

  it("TC-API-RLC-001-201 the unregistered QR path answers 404 while the detail path is served", async () => {
    const r = ownerTicketRig();
    expect((await r.get(ref(0x7ab))).status).toBe(200);
    const qr = await r.send(`${ticketPath(ref(0x7ab))}/qr`, { headers: bearer });
    expect(qr.status).toBe(404);
  });
});
