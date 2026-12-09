import { describe, expect, it } from "vitest";
import {
  bearer,
  confirmedData,
  confirmedRow,
  createRecordingOwnerOrderStore,
  ENTRY_TARGET_REF,
  errorOf,
  GOODS_ITEM_REF,
  KARAOKE_TARGET_REF,
  karaokeData,
  karaokeRow,
  LETTERED_ORDER_REF,
  MISSING_ORDER_REF,
  notificationRead,
  ORDER_REF,
  orderPath,
  ownerOrderRig,
  PROFILE_REF,
  principalRow,
  RECEIPT_HOST,
  RECEIPT_URL,
  RESERVATION_REF,
  SLOT_END,
  SLOT_START,
  type StoredOrder,
  SUBJECT,
  storedConfirmed,
  storedKaraoke,
  TICKET_REF_1,
  WEB,
} from "../harness/api/owner-order-detail.ts";

// PR-L1-2e-1a C1 (TC-API-003-205, G4): HTTP contract of API-ORD-003 (GET /api/v1/self/orders/{order_ref}, SPEC-110 §31,
// UCR-110-019, §20, §21, §24, §51) on createApp with a stub Principal source, a recording OwnerOrderReadStore
// (AppDependencies.ownerOrders) and the in-memory rate limit. Decisions of the user (G-a 2026-12-06): Q14(a)-A the
// Operation reads no query (an unknown query is ignored: 200); Q14(c)-A a stored Receipt URL that is not an absolute
// https: URL is answered `receipt: null` (200); Q13-A no support_reference. Written before the route exists, so each
// case fails until PR-L1-2e-1a C4 (the path is 404 now). Every refusal also asserts the store was not read (TST-GEN-002).
// The Principal is the verified one of the rig (Capability orders.self.read is AUTHENTICATED: a resolved Principal
// always has it, so the 403 that remains is the missing Business Profile, plan C-1a table row 3).

const UPPER = (value: string) => value.toUpperCase();
const stored = (overrides: Partial<StoredOrder> = {}): StoredOrder => ({
  ...storedConfirmed(),
  ...overrides,
});
const rigWith = (...orders: StoredOrder[]) =>
  ownerOrderRig({ store: createRecordingOwnerOrderStore(orders) });
// Drops what is per request: meta, and the error's request_id (respond.ts puts it in the error body too).
const withoutMeta = async (res: Response) => {
  const { meta: _meta, ...rest } = (await res.json()) as Record<string, unknown>;
  const error = rest.error as Record<string, unknown> | undefined;
  if (error !== undefined) {
    const { request_id: _requestId, ...errorRest } = error;
    return { ...rest, error: errorRest };
  }
  return rest;
};
const errorRequestId = async (res: Response) =>
  ((await res.json()) as { error: { request_id?: unknown } }).error.request_id;

describe("TC-API-003-205 GET /api/v1/self/orders/{order_ref} success (API-ORD-003, SPEC-110 §31)", () => {
  it("TC-API-003-205 returns { data, meta: { request_id } } in the §31 shape, with X-Request-Id equal to meta.request_id, and reads the store once for the verified Profile and the lower-case reference", async () => {
    const r = ownerOrderRig();
    const res = await r.get(ORDER_REF);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      data: confirmedData(),
      meta: { request_id: res.headers.get("X-Request-Id") },
    });
    expect(r.store.calls).toEqual([{ profileRef: PROFILE_REF, orderRef: ORDER_REF }]);
    expect(Object.keys((await (await r.get(ORDER_REF)).json()).data).sort()).toEqual([
      "created_at",
      "entitlements",
      "items",
      "notification_summary",
      "order_ref",
      "outcome",
      "purpose",
      "receipt",
      "state",
      "total",
    ]);
  });

  it("TC-API-003-205 an upper-case reference reads the same Order: the store gets the lower-case reference and the body shows it in lower case", async () => {
    const upper = UPPER(LETTERED_ORDER_REF);
    expect(upper).not.toBe(LETTERED_ORDER_REF);
    const r = rigWith({
      ...storedConfirmed(),
      order: confirmedRow({ orderRef: LETTERED_ORDER_REF }),
    });
    const res = await r.get(upper);
    expect(res.status).toBe(200);
    expect((await res.json()).data.order_ref).toBe(LETTERED_ORDER_REF);
    expect(r.store.calls).toEqual([{ profileRef: PROFILE_REF, orderRef: LETTERED_ORDER_REF }]);
  });

  it("TC-API-003-205 the selector is the verified Principal's Profile only: a Profile, owner or customer named in the query or a header changes nothing (DEV-API-005)", async () => {
    const other = stored({ ownerProfileRef: "00000000-0000-4000-8000-0000000000a4" });
    const r = rigWith(other);
    const res = await r.get(
      ORDER_REF,
      `?profile_ref=${other.ownerProfileRef}&customer_profile_id=${other.ownerProfileRef}`,
      { ...bearer, "X-Profile-Ref": other.ownerProfileRef, "X-Customer": other.ownerProfileRef },
    );
    expect(res.status).toBe(404);
    expect((await errorOf(res)).code).toBe("RESOURCE_NOT_FOUND");
    expect(r.store.calls).toEqual([{ profileRef: PROFILE_REF, orderRef: ORDER_REF }]);
  });

  it("TC-API-003-205 another Profile's Order and a missing Order are the same 404 RESOURCE_NOT_FOUND, equal but for meta.request_id, with no Order data in either", async () => {
    const r = rigWith(stored({ ownerProfileRef: "00000000-0000-4000-8000-0000000000a4" }));
    const foreign = await r.get(ORDER_REF);
    const missing = await r.get(MISSING_ORDER_REF);
    expect([foreign.status, missing.status]).toEqual([404, 404]);
    expect(typeof (await errorRequestId(foreign.clone()))).toBe("string");
    expect(typeof (await errorRequestId(missing.clone()))).toBe("string");
    const foreignText = JSON.stringify(await withoutMeta(foreign.clone()));
    expect(JSON.stringify(await withoutMeta(missing.clone()))).toBe(foreignText);
    expect((await errorOf(foreign)).code).toBe("RESOURCE_NOT_FOUND");
    for (const word of ["CONFIRMED", "7500", RECEIPT_URL, TICKET_REF_1, "state", "total"])
      expect(foreignText, word).not.toContain(word);
  });
});

describe("TC-API-003-205 authentication, authorization and input are decided before the store is read (SPEC-110 §24, §21, DEV-API-005)", () => {
  it("TC-API-003-205 (a) no token is 401 AUTHENTICATION_REQUIRED, a bad token too, and neither reads the Principal or the store", async () => {
    const r = ownerOrderRig();
    const none = await r.get(ORDER_REF, "", {});
    expect(none.status).toBe(401);
    expect((await errorOf(none)).code).toBe("AUTHENTICATION_REQUIRED");
    const bad = await r.get(ORDER_REF, "", { Authorization: "Bearer e30.e30.YmFk" });
    expect(bad.status).toBe(401);
    expect(r.store.calls).toEqual([]);
    expect(r.principalReads()).toBe(0);
  });

  it("TC-API-003-205 (b) an unverified Email is 403 EMAIL_VERIFICATION_REQUIRED and the store is not read", async () => {
    const r = ownerOrderRig({ principal: () => principalRow("unverified") });
    const res = await r.get(ORDER_REF);
    expect(res.status).toBe(403);
    expect((await errorOf(res)).code).toBe("EMAIL_VERIFICATION_REQUIRED");
    expect(r.store.calls).toEqual([]);
  });

  it("TC-API-003-205 (c) a verified Principal with no Business Profile is 403 AUTHORIZATION_DENIED (not a 404 and not an empty answer) and the store is not read", async () => {
    const r = ownerOrderRig({ principal: () => principalRow("no_profile") });
    const res = await r.get(ORDER_REF);
    expect(res.status).toBe(403);
    expect((await errorOf(res)).code).toBe("AUTHORIZATION_DENIED");
    expect(r.store.calls).toEqual([]);
  });

  it("TC-API-003-205 (d) a reference that is not a canonical UUID is 400 VALIDATION_FAILED and the store is not read: not-a-uuid, surrounding spaces, the nil UUID, the max UUID, 37 characters, no hyphens", async () => {
    const bad = [
      "not-a-uuid",
      `%20${ORDER_REF}`,
      `${ORDER_REF}%20`,
      "00000000-0000-0000-0000-000000000000",
      "ffffffff-ffff-ffff-ffff-ffffffffffff",
      `${ORDER_REF}0`,
      ORDER_REF.replaceAll("-", ""),
    ];
    for (const value of bad) {
      const r = ownerOrderRig();
      const res = await r.get(value);
      expect(res.status, value).toBe(400);
      const error = await errorOf(res);
      expect(error.code, value).toBe("VALIDATION_FAILED");
      expect(r.store.calls, value).toEqual([]);
    }
  });

  it("TC-API-003-205 (e) an app given no ownerOrders dependency is 503 TEMPORARY_UNAVAILABLE (fail closed) and the Principal source is not read either", async () => {
    const r = ownerOrderRig({ omitStore: true });
    const res = await r.get(ORDER_REF);
    expect(res.status).toBe(503);
    expect((await errorOf(res)).code).toBe("TEMPORARY_UNAVAILABLE");
    expect(r.principalReads()).toBe(0);
    expect(r.store.calls).toEqual([]);
  });

  it("TC-API-003-205 the order of the guard is token, then Principal, then the store (the log shows the verification before the Principal read)", async () => {
    const r = ownerOrderRig();
    await r.get(ORDER_REF);
    const verify = r.order.indexOf("verify");
    const principal = r.order.indexOf("db");
    expect(verify).toBeGreaterThanOrEqual(0);
    expect(principal).toBeGreaterThan(verify);
    expect(r.store.calls).toHaveLength(1);
  });
});

describe("TC-API-003-205 the query is not read (Q14(a)-A)", () => {
  it("TC-API-003-205 (f) a query such as ?session_id=cs_test_x&foo=1 gives the same 200 body as no query, and the store is read once for the same inputs", async () => {
    const plain = ownerOrderRig();
    const withQuery = ownerOrderRig();
    const a = await plain.get(ORDER_REF);
    const b = await withQuery.get(ORDER_REF, "?session_id=cs_test_synthetic&foo=1&foo=2&limit=0");
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(await withoutMeta(b)).toEqual(await withoutMeta(a));
    expect(withQuery.store.calls).toEqual(plain.store.calls);
    expect(withQuery.store.calls).toHaveLength(1);
  });

  it("TC-API-003-205 a query cannot turn a missing Order into a found one, nor change a state's outcome", async () => {
    const r = rigWith(
      stored({
        order: confirmedRow({ state: "AWAITING_PAYMENT", entryTicketRefs: [], goodsItemRefs: [] }),
      }),
    );
    const res = await r.get(ORDER_REF, "?session_id=cs_test_synthetic_paid&payment_status=paid");
    expect(res.status).toBe(200);
    const data = (await res.json()).data;
    expect([data.state, data.outcome]).toEqual(["AWAITING_PAYMENT", "PENDING"]);
    const missing = await r.get(MISSING_ORDER_REF, `?order_ref=${ORDER_REF}`);
    expect(missing.status).toBe(404);
  });
});

describe("TC-API-003-205 failures of the store (SPEC-110 §51, DEV-API-003)", () => {
  it("TC-API-003-205 (g) an unavailable store is 503 DATABASE_TEMPORARY_FAILURE, retryable, with no data", async () => {
    const r = ownerOrderRig();
    r.store.inject("FP.DB.INSIDE_STATEMENT");
    const res = await r.get(ORDER_REF);
    expect(res.status).toBe(503);
    const body = (await res.json()) as {
      data?: unknown;
      error: { code: string; retryable: boolean };
    };
    expect(body.error).toMatchObject({ code: "DATABASE_TEMPORARY_FAILURE", retryable: true });
    expect(body).not.toHaveProperty("data");
  });

  it("TC-API-003-205 a store that throws is 500 INTERNAL_ERROR and one that throws SQLSTATE 57014 is 503 DATABASE_TEMPORARY_FAILURE (the common classification), neither with data", async () => {
    const boom = ownerOrderRig();
    boom.store.inject("ORDER.STORE_THROWS");
    const failed = await boom.get(ORDER_REF);
    expect(failed.status).toBe(500);
    expect((await errorOf(failed)).code).toBe("INTERNAL_ERROR");
    const timeout = ownerOrderRig();
    timeout.store.inject("ORDER.STATEMENT_TIMEOUT");
    const unavailable = await timeout.get(ORDER_REF);
    expect(unavailable.status).toBe(503);
    expect((await errorOf(unavailable)).code).toBe("DATABASE_TEMPORARY_FAILURE");
  });

  it("TC-API-003-205 (h) a row that does not fit the response schema is 500 INTERNAL_ERROR and no data is sent: a line with quantity 0, a created_at without milliseconds, an amount that is not an integer", async () => {
    const [line] = confirmedRow().lines;
    const [karaokeLine] = karaokeRow().lines;
    if (!line || !karaokeLine) throw new Error("fixture");
    const slot = { usageStart: SLOT_START, usageEnd: SLOT_END };
    for (const order of [
      confirmedRow({ lines: [{ ...line, quantity: 0 }] }),
      confirmedRow({ createdAt: "2026-12-01T01:02:03Z" }),
      confirmedRow({ totalAmount: "75.5" }),
      // plan v6.3 (h): a slot on an ENTRY line, and none on a KARAOKE line (SPEC-110 §31 line 1046).
      confirmedRow({ lines: [{ ...line, slot }] }),
      karaokeRow({ lines: [{ ...karaokeLine, slot: null }] }),
    ]) {
      const r = rigWith(stored({ order }));
      const res = await r.get(ORDER_REF);
      expect(res.status).toBe(500);
      const text = await res.text();
      const body = JSON.parse(text) as { data?: unknown; error: { code: string } };
      expect(body.error.code).toBe("INTERNAL_ERROR");
      expect(body).not.toHaveProperty("data");
      expect(text).not.toContain(ORDER_REF);
    }
  });

  // PR #151 review (F-3, A-1; SPEC-100 §17 item_name_snapshot is text NOT NULL with no length rule): an empty name is a
  // valid snapshot and is shown as it is, not refused (500) and not replaced.
  it("TC-API-003-205 (PR #151 review) a CONFIRMED Order whose line name is the empty string is a 200 that shows name '' and reads the store once", async () => {
    const [line] = confirmedRow().lines;
    if (!line) throw new Error("fixture");
    const r = rigWith(stored({ order: confirmedRow({ lines: [{ ...line, name: "" }] }) }));
    const res = await r.get(ORDER_REF);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { items: { name: string }[] } };
    expect(body.data.items[0]?.name).toBe("");
    expect(r.store.calls).toHaveLength(1);
  });
});

describe("TC-API-003-205 the service shows only what the state allows (BR-ORD-004, PAY-BRW-003, PAY-ORD-010..012)", () => {
  it("TC-API-003-205 a state other than CONFIRMED shows no Receipt and no entitlement even if the store returns tickets, goods items and a URL (the service, not only the schema, decides)", async () => {
    for (const state of [
      "PREPARED",
      "AWAITING_PAYMENT",
      "PAYMENT_FAILED",
      "CANCELED",
      "EXPIRED",
      "REVIEW_REQUIRED",
    ] as const) {
      const r = rigWith(stored({ order: confirmedRow({ state }) }));
      const res = await r.get(ORDER_REF);
      expect(res.status, state).toBe(200);
      const data = (await res.json()).data;
      expect(data.state).toBe(state);
      expect(data.receipt, state).toBeNull();
      expect(data.entitlements, state).toEqual({
        entry_ticket_refs: [],
        reservation_ref: null,
        goods_item_refs: [],
      });
    }
  });

  it("TC-API-003-205 REVIEW_REQUIRED is a 200 with outcome REVIEW_REQUIRED, not a success and not an error", async () => {
    const r = rigWith(stored({ order: confirmedRow({ state: "REVIEW_REQUIRED" }) }));
    const res = await r.get(ORDER_REF);
    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({
      state: "REVIEW_REQUIRED",
      outcome: "REVIEW_REQUIRED",
    });
  });

  it("TC-API-003-205 a CONFIRMED Order shows its tickets and goods items in the store's order, reservation_ref null, and the Receipt", async () => {
    const r = rigWith(
      stored({
        order: confirmedRow({ entryTicketRefs: [TICKET_REF_1], goodsItemRefs: [GOODS_ITEM_REF] }),
      }),
    );
    const data = (await (await r.get(ORDER_REF)).json()).data;
    expect(data.entitlements).toEqual({
      entry_ticket_refs: [TICKET_REF_1],
      reservation_ref: null,
      goods_item_refs: [GOODS_ITEM_REF],
    });
    expect(data.receipt).toEqual({ url: RECEIPT_URL });
    expect(data.items.map((item: { target_ref: string }) => item.target_ref)).toContain(
      ENTRY_TARGET_REF,
    );
  });

  it("TC-API-003-205 a stored Receipt URL that is not an absolute https: URL is answered receipt: null with the entitlements intact and a 200 (Q14(c)-A)", async () => {
    for (const receiptUrl of [
      "http://receipt.example.test/r/synthetic-order-501",
      "/r/synthetic-order-501",
      "receipt.example.test/r/synthetic-order-501",
      "javascript:void(0)",
      "",
      null,
    ]) {
      const r = rigWith(stored({ order: confirmedRow({ receiptUrl }) }));
      const res = await r.get(ORDER_REF);
      expect(res.status, String(receiptUrl)).toBe(200);
      const data = (await res.json()).data;
      expect(data.receipt, String(receiptUrl)).toBeNull();
      expect(data.entitlements.entry_ticket_refs, String(receiptUrl)).toHaveLength(2);
    }
  });

  it("TC-API-003-205 the notification summary is the projection of the rows read, and null (with a 200 and the rest intact) when only the notification read failed", async () => {
    const cases: [StoredOrder["notifications"], unknown][] = [
      [
        notificationRead([{ type: "ENTRY_GOODS_PURCHASE_CONFIRMED", state: "SENT" }]),
        { status: "SENT" },
      ],
      [
        notificationRead([{ type: "ENTRY_GOODS_PURCHASE_CONFIRMED", state: "PENDING" }]),
        { status: "PENDING" },
      ],
      [
        notificationRead([{ type: "ENTRY_GOODS_PURCHASE_CONFIRMED", state: "FAILED_RETRYABLE" }]),
        { status: "ATTENTION_REQUIRED" },
      ],
      [notificationRead([]), { status: "ATTENTION_REQUIRED" }],
      // A CANCELED Reservation is not a suppression for an Order that has none (Entry / Goods, plan v6.3 step 6).
      [notificationRead([], true), { status: "ATTENTION_REQUIRED" }],
      [{ kind: "failed" }, null],
    ];
    for (const [notifications, summary] of cases) {
      const r = rigWith(stored({ notifications }));
      const res = await r.get(ORDER_REF);
      expect(res.status, JSON.stringify(notifications)).toBe(200);
      const data = (await res.json()).data;
      expect(data.notification_summary, JSON.stringify(notifications)).toEqual(summary);
      expect({ ...data, notification_summary: undefined }).toEqual({
        ...confirmedData(),
        notification_summary: undefined,
      });
    }
  });

  it("TC-API-003-205 the body carries no Internal ID, Stripe ID, address, Subject or foreign Profile marker, and no support_reference (Q13-A)", async () => {
    const r = ownerOrderRig();
    const res = await r.get(ORDER_REF);
    const text = JSON.stringify(await res.json());
    expect(text).not.toContain("support_reference");
    expect(text).not.toContain(SUBJECT);
    expect(text).not.toMatch(/\b(cs|pi|ch)_(test|live)/);
    expect(text).not.toContain("@");
    expect(text).not.toContain(WEB);
  });
});

describe("TC-API-003-205 (i) a Karaoke Order (SPEC-110 §31 lines 1045-1049, plan v6.3 C-1a-K)", () => {
  it("TC-API-003-205 (i) a CONFIRMED KARAOKE_PURCHASE row is a 200 whose KARAOKE line carries the slot, whose reservation_ref is the store's and whose body is the §31 shape", async () => {
    const r = rigWith(storedKaraoke());
    const res = await r.get(ORDER_REF);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      data: karaokeData(),
      meta: { request_id: res.headers.get("X-Request-Id") },
    });
    expect(r.store.calls).toEqual([{ profileRef: PROFILE_REF, orderRef: ORDER_REF }]);
  });

  it("TC-API-003-205 (i) the slot is mapped to usage_start and usage_end, whatever the State (it is a line field, not an entitlement), while a state other than CONFIRMED shows reservation_ref null even if the store has one", async () => {
    for (const state of [
      "PREPARED",
      "AWAITING_PAYMENT",
      "PAYMENT_FAILED",
      "CANCELED",
      "EXPIRED",
      "REVIEW_REQUIRED",
    ] as const) {
      const r = rigWith(
        stored({ order: karaokeRow({ state }), notifications: storedKaraoke().notifications }),
      );
      const res = await r.get(ORDER_REF);
      expect(res.status, state).toBe(200);
      const data = (await res.json()).data;
      expect(data.items, state).toEqual([
        expect.objectContaining({
          kind: "KARAOKE",
          target_ref: KARAOKE_TARGET_REF,
          slot: { usage_start: SLOT_START, usage_end: SLOT_END },
        }),
      ]);
      expect(data.entitlements, state).toEqual({
        entry_ticket_refs: [],
        reservation_ref: null,
        goods_item_refs: [],
      });
      expect(data.receipt, state).toBeNull();
    }
  });

  it("TC-API-003-205 (i) a CONFIRMED Order that is not a KARAOKE_PURCHASE shows reservation_ref null even if the store has a Reservation (SPEC-110 §31 line 1049), and its ENTRY / GOODS lines keep slot null", async () => {
    const r = rigWith(stored({ order: confirmedRow({ reservationRef: RESERVATION_REF }) }));
    const res = await r.get(ORDER_REF);
    expect(res.status).toBe(200);
    const data = (await res.json()).data;
    expect(data.entitlements.reservation_ref).toBeNull();
    expect(data.items.map((item: { slot: unknown }) => item.slot)).toEqual([null, null]);
  });

  it("TC-API-003-205 (i) a CONFIRMED KARAOKE_PURCHASE row with no Reservation is a 200 with reservation_ref null (Q15(a)-A)", async () => {
    const r = rigWith(stored({ ...storedKaraoke(), order: karaokeRow({ reservationRef: null }) }));
    const res = await r.get(ORDER_REF);
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({
      ...karaokeData(),
      entitlements: { entry_ticket_refs: [], reservation_ref: null, goods_item_refs: [] },
    });
  });

  it("TC-API-003-205 (i) a CANCELED Reservation whose confirmation rows are all CANCELED is the legitimate suppression: notification_summary.status NONE; with no row at all, or with an active Reservation, it is ATTENTION_REQUIRED", async () => {
    const own = "KARAOKE_RESERVATION_CONFIRMED";
    const cases: [boolean, { type: string; state: string }[], string][] = [
      [true, [{ type: own, state: "CANCELED" }], "NONE"],
      [
        true,
        [
          { type: own, state: "CANCELED" },
          { type: "KARAOKE_RESERVATION_CANCELED", state: "SENT" },
        ],
        "NONE",
      ],
      [true, [], "ATTENTION_REQUIRED"],
      [false, [{ type: own, state: "CANCELED" }], "ATTENTION_REQUIRED"],
      [true, [{ type: own, state: "SENT" }], "SENT"],
      [true, [{ type: own, state: "FAILED_RETRYABLE" }], "ATTENTION_REQUIRED"],
    ];
    for (const [reservationCanceled, rows, status] of cases) {
      const r = rigWith(
        stored({
          order: karaokeRow(),
          notifications: notificationRead(rows, reservationCanceled),
        }),
      );
      const res = await r.get(ORDER_REF);
      expect(res.status, JSON.stringify(rows)).toBe(200);
      expect((await res.json()).data.notification_summary, JSON.stringify(rows)).toEqual({
        status,
      });
    }
  });

  it("TC-API-003-205 (i) a Karaoke Order whose notification read failed is a 200 with notification_summary null and the slot and reservation_ref intact", async () => {
    const r = rigWith(stored({ ...storedKaraoke(), notifications: { kind: "failed" } }));
    const res = await r.get(ORDER_REF);
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({ ...karaokeData(), notification_summary: null });
  });
});

describe("TC-API-003-205 the path is the registered one only", () => {
  it("TC-API-003-205 the collection path is API-ORD-001 (PR-L1-2e-1b), not this Operation: it never reads one Order, and a non-GET on the item path is not the Operation", async () => {
    // The status of the collection path is not asserted here (TC-API-003-207 owns the list). What this Operation owns:
    // the list never calls readOwnerOrder.
    const r = ownerOrderRig();
    await r.send("/api/v1/self/orders", { headers: bearer });
    expect(r.store.calls).toEqual([]);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const res = await r.send(orderPath(ORDER_REF), {
        method,
        headers: { ...bearer, Origin: WEB, "Content-Type": "application/json" },
        ...(method === "DELETE" ? {} : { body: "{}" }),
      });
      expect([404, 405], method).toContain(res.status);
    }
    expect(r.store.calls).toEqual([]);
  });

  // PR #151 review (F-4, X-2; SPEC-110 §21, SEC-API-022, SPEC-140 §29.2): the item path registers GET only, so a
  // state-changing method is 405 with Allow: GET, HEAD, with or without the Origin header, and reads nothing. A
  // different Origin is still 403 (SEC-API-005).
  it("TC-API-003-205 (PR #151 review) POST, PUT, PATCH and DELETE on a detail path are 405 METHOD_NOT_ALLOWED with Allow exactly GET, HEAD with or without Origin and read nothing; a different Origin is 403", async () => {
    for (const origin of [{ Origin: WEB }, {}]) {
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        const label = `${method} ${JSON.stringify(origin)}`;
        const r = ownerOrderRig();
        const res = await r.send(orderPath(ORDER_REF), {
          method,
          headers: { ...bearer, ...origin, "Content-Type": "application/json" },
          ...(method === "DELETE" ? {} : { body: "{}" }),
        });
        expect(res.status, label).toBe(405);
        expect(res.headers.get("Allow"), label).toBe("GET, HEAD");
        const error = await errorOf(res);
        expect(error.code, label).toBe("METHOD_NOT_ALLOWED");
        expect(error.retryable, label).toBe(false);
        expect(r.store.calls, label).toEqual([]);
        expect(r.store.listCalls, label).toEqual([]);
        expect(r.principalReads(), label).toBe(0);
      }
    }
    const r = ownerOrderRig();
    const res = await r.send(orderPath(ORDER_REF), {
      method: "POST",
      headers: {
        ...bearer,
        Origin: "https://evil.example.com",
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    expect(res.status).toBe(403);
    expect((await errorOf(res)).code).toBe("AUTHORIZATION_DENIED");
    expect(res.headers.get("Allow")).toBeNull();
    expect(r.store.calls).toEqual([]);
    expect(r.principalReads()).toBe(0);
  });
});

// PR-L1-2e-1a C-1a-R (TC-SEC-PAY-017-002, G4): SEC-PAY-017 on the route (SPEC-140 v2.7.0 §52, SPEC-110 v2.20.1 §31,
// UCR-180-008). The rig gives createApp stripeReceiptAllowedHosts = [RECEIPT_HOST] unless a case says otherwise. A URL
// that fails the check is `receipt: null` with a 200 and the rest of the body intact, never a 500. Written before the
// check exists: today only the https: test runs, so each foreign-host / userinfo / port / character case is shown.
describe("TC-SEC-PAY-017-002 the Receipt URL is shown only when it passes SEC-PAY-017 against STRIPE_RECEIPT_ALLOWED_HOSTS", () => {
  const receiptFor = async (
    receiptUrl: string | null,
    rig: Parameters<typeof ownerOrderRig>[0] = {},
  ) => {
    const r = ownerOrderRig({
      ...rig,
      store: createRecordingOwnerOrderStore([stored({ order: confirmedRow({ receiptUrl }) })]),
    });
    const res = await r.get(ORDER_REF);
    expect(res.status, String(receiptUrl)).toBe(200);
    const data = (await res.json()).data;
    expect(data.entitlements.entry_ticket_refs, String(receiptUrl)).toHaveLength(2);
    expect(data.state, String(receiptUrl)).toBe("CONFIRMED");
    return data.receipt as { url: string } | null;
  };

  it("TC-SEC-PAY-017-002 step 6: a host outside the set, or only a suffix, prefix or subdomain of an allowed host, gives receipt: null", async () => {
    for (const url of [
      "https://other.example.test/r/synthetic-order-501",
      "https://sub.receipt.example.test/r/synthetic-order-501",
      "https://xreceipt.example.test/r/synthetic-order-501",
      "https://receipt.example.test.other.example/r/synthetic-order-501",
      "https://example.test/r/synthetic-order-501",
    ])
      expect(await receiptFor(url), url).toBeNull();
  });

  it("TC-SEC-PAY-017-002 steps 1, 4 and 5 on an allowed host: userinfo, a port other than 443, a control character, a space or a backslash gives receipt: null", async () => {
    for (const url of [
      `https://user@${RECEIPT_HOST}/r/synthetic-order-501`,
      `https://user:secret@${RECEIPT_HOST}/r/synthetic-order-501`,
      `https://${RECEIPT_HOST}@other.example.test/r/synthetic-order-501`,
      `https://${RECEIPT_HOST}:8443/r/synthetic-order-501`,
      `https://${RECEIPT_HOST}/r/synthetic-order-501\n`,
      `https://${RECEIPT_HOST}/r/synthetic\u0000order`,
      `https://${RECEIPT_HOST}/r/synthetic order`,
      `https://${RECEIPT_HOST}${String.fromCodePoint(0x5c)}r${String.fromCodePoint(0x5c)}synthetic-order-501`,
    ])
      expect(await receiptFor(url), JSON.stringify(url)).toBeNull();
  });

  it("TC-SEC-PAY-017-002 an explicit :443, an upper-case host and a query on an allowed host are shown as stored (plan R-2)", async () => {
    for (const url of [
      `https://${RECEIPT_HOST}:443/r/synthetic-order-501`,
      "https://RECEIPT.example.test/r/synthetic-order-501",
      `${RECEIPT_URL}?s=ap`,
    ])
      expect(await receiptFor(url), url).toEqual({ url });
  });

  it("TC-SEC-PAY-017-002 the set may hold several hosts: each is matched exactly", async () => {
    const hosts = ["pay.example.test", RECEIPT_HOST];
    expect(await receiptFor(RECEIPT_URL, { receiptAllowedHosts: hosts })).toEqual({
      url: RECEIPT_URL,
    });
    const other = "https://pay.example.test/r/synthetic-order-501";
    expect(await receiptFor(other, { receiptAllowedHosts: hosts })).toEqual({ url: other });
    expect(await receiptFor(RECEIPT_URL, { receiptAllowedHosts: ["pay.example.test"] })).toBeNull();
  });

  it("TC-SEC-PAY-017-002 the empty set (INF-PRV-004: unset) and a createApp without the dependency (plan R-5) show no Receipt", async () => {
    expect(await receiptFor(RECEIPT_URL, { receiptAllowedHosts: [] })).toBeNull();
    expect(await receiptFor(RECEIPT_URL, { omitReceiptHosts: true })).toBeNull();
  });

  it("TC-SEC-PAY-017-002 the response does not carry a refused URL anywhere in its body", async () => {
    const refused = "https://other.example.test/r/refused-synthetic-url";
    const r = ownerOrderRig({
      store: createRecordingOwnerOrderStore([
        stored({ order: confirmedRow({ receiptUrl: refused }) }),
      ]),
    });
    const text = await (await r.get(ORDER_REF)).text();
    expect(text).not.toContain("refused-synthetic-url");
    expect(text).not.toContain("other.example.test");
  });
});
