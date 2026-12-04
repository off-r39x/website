import {
  cartPurchaseRequestSchema,
  cartPurchaseResponseSchema,
  createSelfCartPurchaseRpc,
} from "@off-r39x/api-contract";
import type { Context, Env } from "hono";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { type ApiEnvironment, ApiFailure } from "../../apps/api/src/api/failure.ts";
import { errorFromException } from "../../apps/api/src/api/respond.ts";

// PR-L1-2d-2 C1 (TC-API-004-301, G1): the request and response schemas and the route builder of API-PUR-CART-001
// (POST /api/v1/self/purchases/cart, SPEC-110 API-PUR-CART-001 Zod and Success, §9 publicRefInput, §10, §29 Response 200,
// §53, §54, SEC-API-012 / 013, PAY-ORD-003 / 005, DEV-API-002 / 003; plan D-4, D-7). Written before the schemas, the
// builder and the ApiFailure details exist, so every case fails with a missing export (or an ignored option) until
// PR-L1-2d-2 C4. Only the package name is imported from api-contract, as in l1-2d-purchase-start-contract.test.ts.
// Synthetic UUIDs and URLs of reserved domains only; no clock, network or database.

const ref = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const OFFERING = ref(0x11);
const OFFERING_2 = ref(0x12);
const GOODS = ref(0x21);
const GOODS_2 = ref(0x22);
const ORDER = ref(0x51);
const REQUEST_ID = ref(0x77);
const REF_UPPER = "ABCDEF00-0000-4000-8000-0000000000AB";
const INT_MAX = 2147483647;
const URL_OK = "https://checkout.example.com/c/pay/synthetic-session#synthetic-fragment";
const DEADLINE = "2030-06-15T00:15:00.000Z";

const entry = (overrides: Record<string, unknown> = {}) => ({
  kind: "ENTRY",
  offering_ref: OFFERING,
  quantity: 1,
  ...overrides,
});
const goods = (overrides: Record<string, unknown> = {}) => ({
  kind: "GOODS",
  goods_ref: GOODS,
  quantity: 1,
  ...overrides,
});
const cart = (items: unknown[], overrides: Record<string, unknown> = {}) => ({
  items,
  ...overrides,
});
const requestParses = (value: unknown) => cartPurchaseRequestSchema.safeParse(value).success;

const response = (
  overrides: Record<string, unknown> = {},
  checkout: Record<string, unknown> = {},
) => ({
  order_ref: ORDER,
  purpose: "ENTRY_GOODS_PURCHASE",
  state: "AWAITING_PAYMENT",
  checkout: { url: URL_OK, payment_deadline: DEADLINE, reused: false, ...checkout },
  ...overrides,
});
const responseParses = (value: unknown) => cartPurchaseResponseSchema.safeParse(value).success;

describe("TC-API-004-301 the API-PUR-CART-001 request schema (SPEC-110 API-PUR-CART-001 Zod, §9, §53, §54, SEC-API-012 / 013, plan D-7)", () => {
  it("TC-API-004-301 accepts one Item and fifty Items, Entry Items and Goods Items alike", () => {
    expect(requestParses(cart([entry()]))).toBe(true);
    expect(requestParses(cart([goods()]))).toBe(true);
    expect(requestParses(cart([entry(), goods()]))).toBe(true);
    const fifty = Array.from({ length: 50 }, (_, index) =>
      index % 2 === 0
        ? entry({ offering_ref: ref(0x100 + index) })
        : goods({ goods_ref: ref(0x100 + index) }),
    );
    expect(requestParses(cart(fifty))).toBe(true);
  });

  it("TC-API-004-301 rejects an empty list, fifty-one Items, a missing or non-array items and a body that is not an object", () => {
    expect(requestParses(cart([]))).toBe(false);
    const fiftyOne = Array.from({ length: 51 }, (_, index) =>
      entry({ offering_ref: ref(0x100 + index) }),
    );
    expect(requestParses(cart(fiftyOne))).toBe(false);
    for (const value of [
      {},
      { items: null },
      { items: "synthetic" },
      { items: {} },
      { items: entry() },
      [],
      [entry()],
      null,
      "synthetic",
      1,
    ])
      expect(requestParses(value), JSON.stringify(value)).toBe(false);
  });

  it("TC-API-004-301 a quantity of 1 and 2147483647 is accepted; 0, -1, 1.5, a string, null, absent, 2147483648 and 2^53 are not (Entry and Goods)", () => {
    for (const quantity of [1, 2, INT_MAX]) {
      expect(requestParses(cart([entry({ quantity })])), `entry ${quantity}`).toBe(true);
      expect(requestParses(cart([goods({ quantity })])), `goods ${quantity}`).toBe(true);
    }
    for (const quantity of [
      0,
      -1,
      1.5,
      "1",
      null,
      true,
      [],
      {},
      INT_MAX + 1,
      2 ** 53,
      Number.NaN,
    ]) {
      expect(requestParses(cart([entry({ quantity })])), `entry ${String(quantity)}`).toBe(false);
      expect(requestParses(cart([goods({ quantity })])), `goods ${String(quantity)}`).toBe(false);
    }
    const { quantity: _entryQuantity, ...entryWithout } = entry();
    const { quantity: _goodsQuantity, ...goodsWithout } = goods();
    expect(requestParses(cart([entryWithout]))).toBe(false);
    expect(requestParses(cart([goodsWithout]))).toBe(false);
  });

  it("TC-API-004-301 Karaoke, an unknown or lower-case kind and an Item with no kind are rejected", () => {
    expect(requestParses(cart([{ kind: "KARAOKE", slot_ref: ref(0x31), quantity: 1 }]))).toBe(
      false,
    );
    expect(requestParses(cart([{ kind: "KARAOKE", offering_ref: OFFERING, quantity: 1 }]))).toBe(
      false,
    );
    expect(requestParses(cart([entry(), { kind: "KARAOKE", goods_ref: GOODS, quantity: 1 }]))).toBe(
      false,
    );
    for (const kind of ["TICKET", "entry", "goods", "", null, 1, undefined])
      expect(requestParses(cart([entry({ kind })])), String(kind)).toBe(false);
  });

  it("TC-API-004-301 an Entry Item takes offering_ref only, a Goods Item takes goods_ref only (the other reference, or none, is rejected)", () => {
    expect(requestParses(cart([entry({ goods_ref: GOODS })]))).toBe(false);
    expect(requestParses(cart([goods({ offering_ref: OFFERING })]))).toBe(false);
    expect(requestParses(cart([{ kind: "ENTRY", goods_ref: GOODS, quantity: 1 }]))).toBe(false);
    expect(requestParses(cart([{ kind: "GOODS", offering_ref: OFFERING, quantity: 1 }]))).toBe(
      false,
    );
    expect(requestParses(cart([{ kind: "ENTRY", quantity: 1 }]))).toBe(false);
    expect(requestParses(cart([{ kind: "GOODS", quantity: 1 }]))).toBe(false);
    expect(requestParses(cart([entry({ target_ref: OFFERING })]))).toBe(false);
  });

  it("TC-API-004-301 rejects every client authority field (price, currency, total, owner, Purpose, payment result) and any unknown field, in an Item and at the top", () => {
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
      "order_ref",
      "unknown_field",
    ]) {
      expect(requestParses(cart([entry({ [field]: "synthetic" })])), `entry ${field}`).toBe(false);
      expect(requestParses(cart([goods({ [field]: "synthetic" })])), `goods ${field}`).toBe(false);
      expect(requestParses(cart([entry()], { [field]: "synthetic" })), `top ${field}`).toBe(false);
    }
  });

  it("TC-API-004-301 rejects a reference that is not a lower-case-able canonical UUID of version 1 to 8 (nil, max, padded, URN, braces, empty, non-string)", () => {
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
    ]) {
      expect(requestParses(cart([entry({ offering_ref: value })])), `entry ${String(value)}`).toBe(
        false,
      );
      expect(requestParses(cart([goods({ goods_ref: value })])), `goods ${String(value)}`).toBe(
        false,
      );
    }
  });

  it("TC-API-004-301 an upper-case reference is accepted and the parsed value is lower case; the items keep their input order", () => {
    const parsed = cartPurchaseRequestSchema.safeParse(
      cart([
        goods({ goods_ref: REF_UPPER, quantity: 3 }),
        entry({ offering_ref: OFFERING_2, quantity: 2 }),
        goods({ goods_ref: GOODS_2 }),
        entry({ offering_ref: OFFERING }),
      ]),
    );
    expect(parsed.success).toBe(true);
    if (parsed.success)
      expect(parsed.data).toEqual({
        items: [
          { kind: "GOODS", goods_ref: REF_UPPER.toLowerCase(), quantity: 3 },
          { kind: "ENTRY", offering_ref: OFFERING_2, quantity: 2 },
          { kind: "GOODS", goods_ref: GOODS_2, quantity: 1 },
          { kind: "ENTRY", offering_ref: OFFERING, quantity: 1 },
        ],
      });
  });

  it("TC-API-004-301 the same kind and the same reference twice is rejected, also when one is upper case; the same UUID as an Entry and as a Goods is two Items and is accepted", () => {
    // A reference with the letters a-f, so that upper-casing really changes it.
    const lettered = ref(0xabcdef);
    expect(lettered.toUpperCase()).not.toBe(lettered);
    expect(requestParses(cart([entry(), entry({ quantity: 2 })]))).toBe(false);
    expect(requestParses(cart([goods(), goods({ quantity: 2 })]))).toBe(false);
    expect(
      requestParses(
        cart([entry({ offering_ref: lettered }), entry({ offering_ref: lettered.toUpperCase() })]),
      ),
    ).toBe(false);
    expect(
      requestParses(
        cart([goods({ goods_ref: lettered.toUpperCase() }), goods({ goods_ref: lettered })]),
      ),
    ).toBe(false);
    expect(
      requestParses(
        cart([entry(), goods({ goods_ref: GOODS }), entry({ offering_ref: OFFERING })]),
      ),
    ).toBe(false);
    expect(
      requestParses(cart([entry({ offering_ref: OFFERING }), goods({ goods_ref: OFFERING })])),
    ).toBe(true);
  });
});

describe("TC-API-004-301 the API-PUR-CART-001 response schema (SPEC-110 API-PUR-CART-001 Success, §10, §29 Response 200, §55, PAY-ORD-003, plan D-7)", () => {
  it("TC-API-004-301 accepts { order_ref, purpose, state: AWAITING_PAYMENT, checkout: { url, payment_deadline, reused } } and nothing else, for the three Purposes of a Cart", () => {
    for (const purpose of ["ENTRY_TICKET_PURCHASE", "GOODS_PURCHASE", "ENTRY_GOODS_PURCHASE"])
      expect(responseParses(response({ purpose })), purpose).toBe(true);
    expect(responseParses(response({}, { reused: true }))).toBe(true);
  });

  it("TC-API-004-301 the purpose is the three values only: KARAOKE_PURCHASE (a Cart never makes one), an unknown, a lower-case or an empty value is rejected", () => {
    for (const purpose of [
      "KARAOKE_PURCHASE",
      "TICKET_PURCHASE",
      "entry_ticket_purchase",
      "",
      null,
      1,
    ])
      expect(responseParses(response({ purpose })), String(purpose)).toBe(false);
  });

  it("TC-API-004-301 is strict: an amount, a Session ID, an internal ID or any other field is rejected, at the top and inside checkout", () => {
    for (const extra of [
      { id: "1" },
      { order_id: "1" },
      { session_id: "cs_synthetic" },
      { stripe_session_id: "cs_synthetic" },
      { total_amount: "3000" },
      { currency: "JPY" },
      { items: [] },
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

  it("TC-API-004-301 requires every field: no order_ref, purpose, state, checkout, url, payment_deadline or reused", () => {
    for (const key of ["order_ref", "purpose", "state", "checkout"]) {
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

  it("TC-API-004-301 the state is AWAITING_PAYMENT only, order_ref is a lower-case canonical UUID, and the deadline is a UTC instant with milliseconds", () => {
    for (const state of ["PREPARED", "CONFIRMED", "CANCELED", "EXPIRED", "awaiting_payment", ""])
      expect(responseParses(response({ state })), state).toBe(false);
    expect(ref(0xab).toUpperCase()).not.toBe(ref(0xab));
    for (const value of [ref(0xab).toUpperCase(), "not-a-uuid", "", 1, null])
      expect(responseParses(response({ order_ref: value })), String(value)).toBe(false);
    for (const value of [
      "2030-06-15T00:15:00Z",
      "2030-06-15T09:15:00.000+09:00",
      "2030-06-15",
      "2030-13-45T00:15:00.000Z",
      1_900_000_000,
      null,
      "",
    ])
      expect(responseParses(response({}, { payment_deadline: value })), String(value)).toBe(false);
  });

  it("TC-API-004-301 the Checkout URL follows the Entry rule: an absolute https URL with a query or a fragment passes; http, user information, a relative or empty URL and whitespace do not", () => {
    for (const url of [
      URL_OK,
      "https://checkout.example.com/c/pay/synthetic-session?locale=ja#synthetic-fragment",
      "https://pay.example.org:8443/x",
    ])
      expect(responseParses(response({}, { url })), url).toBe(true);
    for (const url of [
      "http://checkout.example.com/c/pay/synthetic-session",
      "javascript:alert(1)",
      "https://user:secret@checkout.example.com/x",
      "https:///@checkout.example.com/x",
      "/c/pay/synthetic-session",
      "//checkout.example.com/x",
      "",
      " https://checkout.example.com/x",
      "https://checkout.example.com/x y",
      "https://checkout.example.com/\u0001",
    ])
      expect(responseParses(response({}, { url })), JSON.stringify(url)).toBe(false);
    for (const url of [null, 1, undefined])
      expect(responseParses(response({}, { url })), String(url)).toBe(false);
  });
});

describe("TC-API-004-301 createSelfCartPurchaseRpc declares POST /api/v1/self/purchases/cart (DEV-API-002, SPEC-110 §24, §28)", () => {
  const PATH = "/api/v1/self/purchases/cart";
  function build(
    start: () => unknown = () => ({ created: true, data: response() }),
    requestId: () => string = () => REQUEST_ID,
  ) {
    const seen: string[] = [];
    const stage = (name: string) => async (_c: Context<Env>, next: () => Promise<void>) => {
      seen.push(name);
      await next();
    };
    const app = createSelfCartPurchaseRpc<Env>({
      requestId: (_c: Context<Env>) => requestId(),
      cart: {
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

  it("TC-API-004-301 registers only POST /api/v1/self/purchases/cart (guard, body, admission and handler entries)", () => {
    const { app } = build();
    expect(app.routes.map(({ method, path }) => [method, path])).toEqual([
      ["POST", PATH],
      ["POST", PATH],
      ["POST", PATH],
      ["POST", PATH],
    ]);
  });

  it("TC-API-004-301 runs guard, then body, then admission, then the handler, and answers 201 with the data/meta envelope when created is true", async () => {
    const { app, seen } = build();
    const res = await app.request(PATH, { method: "POST" });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ data: response(), meta: { request_id: REQUEST_ID } });
    expect(seen).toEqual(["guard", "body", "admission", "start"]);
  });

  it("TC-API-004-301 answers 200 for the same data when created is false (a replay or an existing Order)", async () => {
    const { app } = build(() => ({ created: false, data: response({}, { reused: true }) }));
    const res = await app.request(PATH, { method: "POST" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      data: response({}, { reused: true }),
      meta: { request_id: REQUEST_ID },
    });
  });

  it("TC-API-004-301 a guard that does not call next ends the request: neither body, admission nor the handler runs", async () => {
    const seen: string[] = [];
    const app = createSelfCartPurchaseRpc<Env>({
      requestId: () => REQUEST_ID,
      cart: {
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

  it("TC-API-004-301 no other method or path is declared (GET, PUT, PATCH, DELETE, the Entry path, the Goods path, a trailing segment)", async () => {
    const { app } = build();
    for (const method of ["GET", "PUT", "PATCH", "DELETE"])
      expect((await app.request(PATH, { method })).status, method).toBe(404);
    for (const path of [
      "/api/v1/self/purchases/entry",
      "/api/v1/self/purchases/goods",
      "/api/v1/self/purchases/karaoke",
      "/api/v1/self/purchases/eligibility",
      `${PATH}/extra`,
    ])
      expect((await app.request(path, { method: "POST" })).status, path).toBe(404);
  });

  it("TC-API-004-301 validates the whole success envelope: off-contract data or a bad request_id fails closed (500, no data)", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const bad: [string, ReturnType<typeof build>][] = [
        ["an extra key", build(() => ({ created: true, data: response({ items: [] }) }))],
        ["no purpose", build(() => ({ created: true, data: response({ purpose: undefined }) }))],
        [
          "KARAOKE_PURCHASE",
          build(() => ({ created: true, data: response({ purpose: "KARAOKE_PURCHASE" }) })),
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

describe("TC-API-004-301 ApiFailure carries item_failures to the error envelope, for API-PUR-CART-001 only (plan D-4, SPEC-110 §20 / §21, SEC-ERR-001 / 002, DEV-API-003)", () => {
  const FAILURES = {
    item_failures: [
      { kind: "GOODS", target_ref: GOODS, reasons: ["SOLD_OUT", "PURCHASE_LIMIT_EXCEEDED"] },
      { kind: "ENTRY", target_ref: OFFERING, reasons: ["NOT_PUBLIC_OR_NOT_FOUND"] },
    ],
  };
  const authCodes = {
    unauthenticated: "AUTHENTICATION_REQUIRED",
    forbidden: "AUTHORIZATION_DENIED",
  } as never;

  /** A one-route app that throws `error` after setting the Operation ID the rate limit stage would have set. */
  function appThrowing(operationId: string | undefined, error: () => unknown) {
    const app = new Hono<ApiEnvironment>();
    app.use(async (c, next) => {
      c.set("requestId", REQUEST_ID);
      c.set("operationId", operationId);
      await next();
    });
    app.post("/x", () => {
      throw error();
    });
    app.onError((thrown, c) => errorFromException(c, thrown, authCodes));
    return app;
  }
  const failure = () => new ApiFailure("STATE_CONFLICT", { details: FAILURES } as never);

  it("TC-API-004-301 a STATE_CONFLICT failure with details answers 409 with details.item_failures unchanged and in order, on API-PUR-CART-001", async () => {
    const res = await appThrowing("API-PUR-CART-001", failure).request("/x", { method: "POST" });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: {
        code: "STATE_CONFLICT",
        message: expect.any(String),
        request_id: REQUEST_ID,
        retryable: false,
        details: FAILURES,
      },
    });
  });

  it("TC-API-004-301 the same failure on any other Operation (or none) is a producer defect: 500 INTERNAL_ERROR with details null and no item_failures in the body", async () => {
    for (const operationId of [
      "API-PUR-ENTRY-001",
      "API-PUR-ELG-001",
      "API-PUR-GDS-001",
      undefined,
    ]) {
      const res = await appThrowing(operationId, failure).request("/x", { method: "POST" });
      const text = await res.text();
      expect(res.status, String(operationId)).toBe(500);
      expect(JSON.parse(text).error, String(operationId)).toMatchObject({
        code: "INTERNAL_ERROR",
        details: null,
      });
      expect(text, String(operationId)).not.toContain("item_failures");
    }
  });

  it("TC-API-004-301 a STATE_CONFLICT failure with no details stays details null on API-PUR-CART-001 (a terminal Order of the Checkout port)", async () => {
    const res = await appThrowing(
      "API-PUR-CART-001",
      () => new ApiFailure("STATE_CONFLICT"),
    ).request("/x", { method: "POST" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { details: unknown } }).error.details).toBeNull();
  });

  it("TC-API-004-301 malformed details (an empty list, a lower-case-violating reference, a duplicate (kind, target_ref), an unknown field) never reach the client: 500", async () => {
    const bad: unknown[] = [
      { item_failures: [] },
      {
        item_failures: [
          { kind: "GOODS", target_ref: ref(0xab).toUpperCase(), reasons: ["SOLD_OUT"] },
        ],
      },
      { item_failures: [{ kind: "GOODS", target_ref: GOODS, reasons: [] }] },
      {
        item_failures: [
          { kind: "GOODS", target_ref: GOODS, reasons: ["SOLD_OUT"] },
          { kind: "GOODS", target_ref: GOODS, reasons: ["SOLD_OUT"] },
        ],
      },
      { item_failures: FAILURES.item_failures, extra: 1 },
    ];
    for (const details of bad) {
      const res = await appThrowing(
        "API-PUR-CART-001",
        () => new ApiFailure("STATE_CONFLICT", { details } as never),
      ).request("/x", { method: "POST" });
      expect(res.status, JSON.stringify(details)).toBe(500);
    }
  });
});
