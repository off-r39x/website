import {
  createSelfPurchaseStartRpc,
  entryPurchaseRequestSchema,
  entryPurchaseResponseSchema,
} from "@off-r39x/api-contract";
import type { Context, Env } from "hono";
import { describe, expect, it, vi } from "vitest";

// PR-L1-2d C1 (TC-API-004-201, G1): the request and response schemas and the route builder of API-PUR-ENTRY-001
// (POST /api/v1/self/purchases/entry, SPEC-110 API-PUR-ENTRY-001 Zod and Success, §9 publicRefInput, §10, §29 Response
// 200, §53, §54, SEC-API-012, PAY-ORD-003 / 005; plan D-2, D-6, U-4). Written before the schemas exist (packages/api-
// contract exports neither the schemas nor createSelfPurchaseStartRpc yet), so every case fails with a missing export
// until PR-L1-2d C4. Only the package name is imported, as in api-contract-surface.test.ts. Synthetic UUIDs and URLs of
// reserved domains only; no clock, network or database.

const ref = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const OFFERING = ref(0x11);
const ORDER = ref(0x51);
const REQUEST_ID = ref(0x77);
const REF_UPPER = "ABCDEF00-0000-4000-8000-0000000000AB";
const INT_MAX = 2147483647;
const URL_OK = "https://checkout.example.com/c/pay/synthetic-session#synthetic-fragment";
const DEADLINE = "2030-06-15T00:15:00.000Z";

const request = (overrides: Record<string, unknown> = {}) => ({
  offering_ref: OFFERING,
  quantity: 1,
  ...overrides,
});
const requestParses = (value: unknown) => entryPurchaseRequestSchema.safeParse(value).success;

const response = (
  overrides: Record<string, unknown> = {},
  checkout: Record<string, unknown> = {},
) => ({
  order_ref: ORDER,
  state: "AWAITING_PAYMENT",
  checkout: { url: URL_OK, payment_deadline: DEADLINE, reused: false, ...checkout },
  ...overrides,
});
const responseParses = (value: unknown) => entryPurchaseResponseSchema.safeParse(value).success;

describe("TC-API-004-201 the API-PUR-ENTRY-001 request schema (SPEC-110 API-PUR-ENTRY-001 Zod, §9, §53, §54, SEC-API-012, D-2)", () => {
  it("TC-API-004-201 accepts exactly { offering_ref, quantity } with a quantity from 1 to 2147483647", () => {
    for (const quantity of [1, 2, 4, INT_MAX])
      expect(requestParses(request({ quantity })), String(quantity)).toBe(true);
  });

  it("TC-API-004-201 rejects a quantity outside 1..2147483647 or not an integer number (0, -1, 1.5, a string, null, absent, 2147483648, 2^53)", () => {
    for (const quantity of [0, -1, 1.5, "1", null, true, [], {}, INT_MAX + 1, 2 ** 53, Number.NaN])
      expect(requestParses(request({ quantity })), String(quantity)).toBe(false);
    const { quantity: _omitted, ...withoutQuantity } = request();
    expect(requestParses(withoutQuantity)).toBe(false);
  });

  it("TC-API-004-201 rejects every client authority field (price, currency, total, owner, Purpose, payment result, kind, items) and any unknown field", () => {
    for (const field of [
      "price",
      "unit_amount",
      "unit_price",
      "currency",
      "total",
      "total_amount",
      "profile_ref",
      "customer",
      "customer_profile_ref",
      "owner",
      "purpose",
      "payment_status",
      "kind",
      "items",
      "order_ref",
      "unknown_field",
    ])
      expect(requestParses(request({ [field]: "synthetic" })), field).toBe(false);
  });

  it("TC-API-004-201 rejects a missing offering_ref, and any value that is not a lower-case-able canonical UUID of version 1 to 8 (nil, max, padded, URN, braces, empty, non-string)", () => {
    const { offering_ref: _omitted, ...withoutRef } = request();
    expect(requestParses(withoutRef)).toBe(false);
    for (const value of [
      "00000000-0000-0000-0000-000000000000",
      "ffffffff-ffff-ffff-ffff-ffffffffffff",
      ` ${OFFERING}`,
      `${OFFERING} `,
      `urn:uuid:${OFFERING}`,
      `{${OFFERING}}`,
      "",
      "not-a-uuid",
      OFFERING.replaceAll("-", ""),
      1,
      null,
    ])
      expect(requestParses(request({ offering_ref: value })), String(value)).toBe(false);
  });

  it("TC-API-004-201 an upper-case offering_ref is accepted and the parsed value is lower case", () => {
    const parsed = entryPurchaseRequestSchema.safeParse(request({ offering_ref: REF_UPPER }));
    expect(parsed.success).toBe(true);
    if (parsed.success)
      expect(parsed.data).toEqual({ offering_ref: REF_UPPER.toLowerCase(), quantity: 1 });
  });

  it("TC-API-004-201 a body that is not an object is rejected (array, null, string)", () => {
    for (const value of [[], null, "synthetic", 1, [request()]])
      expect(requestParses(value), String(value)).toBe(false);
  });
});

describe("TC-API-004-201 the API-PUR-ENTRY-001 response schema (SPEC-110 API-PUR-ENTRY-001 Success, §10, §29 Response 200, §55, PAY-ORD-003, U-4)", () => {
  it("TC-API-004-201 accepts { order_ref, state: AWAITING_PAYMENT, checkout: { url, payment_deadline, reused } } and nothing else", () => {
    expect(responseParses(response())).toBe(true);
    expect(responseParses(response({}, { reused: true }))).toBe(true);
  });

  it("TC-API-004-201 is strict: a Purpose, a Session ID, an internal ID or any other field is rejected, at the top and inside checkout", () => {
    for (const extra of [
      { purpose: "ENTRY_TICKET_PURCHASE" },
      { id: "1" },
      { order_id: "1" },
      { session_id: "cs_synthetic" },
      { stripe_session_id: "cs_synthetic" },
      { total_amount: "3000" },
      { customer_profile_ref: ref(0xa3) },
    ])
      expect(responseParses(response(extra)), Object.keys(extra).join()).toBe(false);
    for (const extra of [
      { session_id: "cs_synthetic" },
      { id: "cs_synthetic" },
      { expires_at: DEADLINE },
      { order_ref: ORDER },
    ])
      expect(responseParses(response({}, extra)), Object.keys(extra).join()).toBe(false);
  });

  it("TC-API-004-201 requires every field: no order_ref, state, checkout, url, payment_deadline or reused", () => {
    for (const key of ["order_ref", "state", "checkout"]) {
      const value: Record<string, unknown> = response();
      delete value[key];
      expect(responseParses(value), key).toBe(false);
    }
    for (const key of ["url", "payment_deadline", "reused"]) {
      const checkout: Record<string, unknown> = response().checkout;
      delete checkout[key];
      expect(responseParses(response({ checkout })), key).toBe(false);
    }
  });

  it("TC-API-004-201 the state is AWAITING_PAYMENT only (not PREPARED, CONFIRMED or lower case)", () => {
    for (const state of ["PREPARED", "CONFIRMED", "CANCELED", "EXPIRED", "awaiting_payment", ""])
      expect(responseParses(response({ state })), state).toBe(false);
  });

  it("TC-API-004-201 order_ref is a lower-case canonical UUID", () => {
    // ref(0xab) has hex letters, so upper-casing really changes it (ORDER has none).
    expect(ref(0xab).toUpperCase()).not.toBe(ref(0xab));
    for (const value of [ref(0xab).toUpperCase(), "not-a-uuid", "", 1, null])
      expect(responseParses(response({ order_ref: value })), String(value)).toBe(false);
  });

  it("TC-API-004-201 payment_deadline is a UTC instant with milliseconds ending in Z (SPEC-110 §10)", () => {
    expect(responseParses(response({}, { payment_deadline: "2030-06-15T00:15:00.000Z" }))).toBe(
      true,
    );
    for (const value of [
      "2030-06-15T00:15:00Z",
      "2030-06-15T09:15:00.000+09:00",
      "2030-06-15",
      "2030-06-15 00:15:00.000Z",
      "2030-13-45T00:15:00.000Z",
      1_900_000_000,
      null,
      "",
    ])
      expect(responseParses(response({}, { payment_deadline: value })), String(value)).toBe(false);
  });

  it("TC-API-004-201 reused is a boolean", () => {
    for (const value of ["true", 1, null, undefined])
      expect(responseParses(response({}, { reused: value })), String(value)).toBe(false);
  });

  it("TC-API-004-201 url: an absolute https URL is accepted with a query and a fragment (a Checkout URL may carry one); the host is not restricted", () => {
    for (const url of [
      URL_OK,
      "https://checkout.example.com/c/pay/synthetic-session?locale=ja#synthetic-fragment",
      "https://checkout.example.com/c/pay/synthetic-session?locale=ja",
      "https://pay.example.org:8443/x",
      "HTTPS://checkout.example.com/c/pay/synthetic-session",
    ])
      expect(responseParses(response({}, { url })), url).toBe(true);
  });

  it("TC-API-004-201 url: a URL that is not https, has user information, is relative or empty, or holds whitespace or a control character is rejected", () => {
    for (const url of [
      "http://checkout.example.com/c/pay/synthetic-session",
      "ftp://checkout.example.com/x",
      "javascript:alert(1)",
      "https://user:secret@checkout.example.com/x",
      "https://user@checkout.example.com/x",
      // An empty authority before a userinfo marker: the URL parser drops the empty userinfo and repairs these, so the
      // raw string must be checked (review of PR #119).
      "https:///@checkout.example.com/x",
      "https:////@checkout.example.com/x",
      "https://\\@checkout.example.com/x",
      "https:///checkout.example.com/x",
      "/c/pay/synthetic-session",
      "checkout.example.com/c/pay/synthetic-session",
      "//checkout.example.com/x",
      "https://",
      "",
      " https://checkout.example.com/x",
      "https://checkout.example.com/x ",
      "https://checkout.example.com/x y",
      "https://checkout.example.com/x\ty",
      "https://checkout.example.com/x\ny",
      "https://checkout.example.com/\u0001",
      "https://checkout.example.com/x\u007f",
    ])
      expect(responseParses(response({}, { url })), JSON.stringify(url)).toBe(false);
    for (const url of [null, 1, undefined])
      expect(responseParses(response({}, { url })), String(url)).toBe(false);
  });
});

describe("TC-API-004-201 createSelfPurchaseStartRpc declares POST /api/v1/self/purchases/entry (DEV-API-002, SPEC-110 §24, §28)", () => {
  const PATH = "/api/v1/self/purchases/entry";
  function build(
    start: () => unknown = () => ({ created: true, data: response() }),
    requestId: () => string = () => REQUEST_ID,
  ) {
    const seen: string[] = [];
    const stage = (name: string) => async (_c: Context<Env>, next: () => Promise<void>) => {
      seen.push(name);
      await next();
    };
    const app = createSelfPurchaseStartRpc<Env>({
      requestId: (_c: Context<Env>) => requestId(),
      entry: {
        guard: stage("guard"),
        body: stage("body"),
        admission: stage("admission"),
        start: async (_c: Context<Env>) => {
          seen.push("start");
          return start() as never;
        },
      },
    });
    return { app, seen };
  }

  it("TC-API-004-201 registers only POST /api/v1/self/purchases/entry (guard, body, admission and handler entries)", () => {
    const { app } = build();
    expect(app.routes.map(({ method, path }) => [method, path])).toEqual([
      ["POST", PATH],
      ["POST", PATH],
      ["POST", PATH],
      ["POST", PATH],
    ]);
  });

  it("TC-API-004-201 runs guard, then body, then admission, then the handler, and answers 201 with the data/meta envelope when created is true", async () => {
    const { app, seen } = build();
    const res = await app.request(PATH, { method: "POST" });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ data: response(), meta: { request_id: REQUEST_ID } });
    expect(seen).toEqual(["guard", "body", "admission", "start"]);
  });

  it("TC-API-004-201 answers 200 for the same data when created is false (a replay or an existing Order)", async () => {
    const { app } = build(() => ({ created: false, data: response({}, { reused: true }) }));
    const res = await app.request(PATH, { method: "POST" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      data: response({}, { reused: true }),
      meta: { request_id: REQUEST_ID },
    });
  });

  it("TC-API-004-201 a guard that does not call next ends the request: neither body, admission nor the handler runs", async () => {
    const seen: string[] = [];
    const app = createSelfPurchaseStartRpc<Env>({
      requestId: () => REQUEST_ID,
      entry: {
        guard: async (c: Context<Env>) => c.text("denied", 403),
        body: async (_c: Context<Env>, next: () => Promise<void>) => {
          seen.push("body");
          await next();
        },
        admission: async (_c: Context<Env>, next: () => Promise<void>) => {
          seen.push("admission");
          await next();
        },
        start: async () => {
          seen.push("start");
          return { created: true, data: response() } as never;
        },
      },
    });
    expect((await app.request(PATH, { method: "POST" })).status).toBe(403);
    expect(seen).toEqual([]);
  });

  it("TC-API-004-201 no other method or path is declared (GET, PUT, PATCH, DELETE, the eligibility path, a path with a trailing segment)", async () => {
    const { app } = build();
    for (const method of ["GET", "PUT", "PATCH", "DELETE"])
      expect((await app.request(PATH, { method })).status, method).toBe(404);
    for (const path of [
      "/api/v1/self/purchases/eligibility",
      "/api/v1/self/purchases/cart",
      `${PATH}/extra`,
    ])
      expect((await app.request(path, { method: "POST" })).status, path).toBe(404);
  });

  it("TC-API-004-201 validates the whole success envelope: off-contract data or a bad request_id fails closed (500, no data)", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const bad: [string, ReturnType<typeof build>][] = [
        ["an extra key", build(() => ({ created: true, data: response({ purpose: "ENTRY" }) }))],
        [
          "a Session ID",
          build(() => ({ created: true, data: response({}, { session_id: "cs_x" }) })),
        ],
        ["state PREPARED", build(() => ({ created: true, data: response({ state: "PREPARED" }) }))],
        [
          "an http URL",
          build(() => ({
            created: true,
            data: response({}, { url: "http://checkout.example.com/x" }),
          })),
        ],
        ["no data", build(() => ({ created: true, data: undefined }))],
        ["a request_id that is not a UUID", build(undefined, () => "not-a-request-id")],
        ["the nil request_id", build(undefined, () => "00000000-0000-0000-0000-000000000000")],
      ];
      for (const [label, { app }] of bad) {
        const res = await app.request(PATH, { method: "POST" });
        expect(res.status, label).toBe(500);
        expect(await res.text(), label).toBe("Internal Server Error");
      }
    } finally {
      logged.mockRestore();
    }
  });
});
