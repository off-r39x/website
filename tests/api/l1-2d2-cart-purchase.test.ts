// PR-L1-2d-2 C1 (TC-API-004-305, TC-API-004-306, TC-API-004-307, TC-OBS-PAY-006-004, G4): HTTP contract of
// API-PUR-CART-001 (POST /api/v1/self/purchases/cart, SPEC-110 API-PUR-CART-001 incl. Conflict, Currency and Idempotency,
// §24 / §24.1, §28, §21, §29, API-IDM-011, SEC-ABU-013 / 015 / 029, API-RLC-006, SEC-API-022, SPEC-160 §25.1 OBS-PAY-006..009,
// plan D-1, D-4, D-6, D-8, D-9) on createApp with a stub Principal source, recording doubles for the Cart purchase
// store, the pre-check store and the Checkout port (AppDependencies.purchaseStart.cartPurchases) and the in-memory rate
// limit. Written before the route exists, so each case fails until PR-L1-2d-2 C4 (the Cart route is not mounted: 404).
// Every refusal also asserts that the pre-check store, the Stage 3 counter, the repository and the port were not reached
// (TST-GEN-002). The release registry is by dependency: an app with no `purchaseStart` has no Cart route and Goods stay
// SALES_STOPPED (UCR-110-004). The in-memory rate limit does not prove Redis atomicity (that is TC-API-004-309).
// Synthetic values only.

import { derivePurchaseCauseKey } from "@off-r39x/application";
import { describe, expect, it } from "vitest";
import { keyDigest, requestDigest } from "../../apps/api/src/api/middleware/idempotency.ts";
import { createCounterKeyFactory } from "../../packages/security/src/index.ts";
import {
  BASE,
  createRecordingPublicContentStore,
  GOODS_OPERATIONS,
  GOODS_REFS,
  goodsDtoOf,
  goodsRows,
  publicReadRig,
} from "../harness/api/public-read.ts";
import {
  createRecordingPurchaseEligibilityStore,
  eligibilityRig,
  entryRow,
  goodsRow,
  KARAOKE_REF,
} from "../harness/api/purchase-eligibility.ts";
import {
  bearer,
  CART_PATH,
  type CartPurchaseStoreResult,
  cartCreated,
  cartRejected,
  ENTRY_PATH,
  ENTRY_REF,
  errorOf,
  GOODS_REF,
  KEY,
  ORDER_REF,
  orderSummary,
  PROFILE_REF,
  type PurchaseReasonName,
  principalFor,
  principalRow,
  purchaseStartRig,
  ref,
  SUBJECT,
  SYNTHETIC_CHECKOUT_URL,
  SYNTHETIC_PAYMENT_DEADLINE,
  syntheticPurchaseStart,
  WEB,
} from "../harness/api/purchase-start-rig.ts";
import { createTestRateLimit, TEST_HMAC_KEY } from "../harness/rate-limit/api.ts";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ENTRY_2 = ref(0x14);
const GOODS_2 = ref(0x15);
const MISSING = ref(0x1f);
const SECOND_KEY = "synthetic-key-0000000002";

type Wire =
  | { kind: "ENTRY"; offering_ref: string; quantity: number }
  | { kind: "GOODS"; goods_ref: string; quantity: number };
const e = (offeringRef = ENTRY_REF, quantity = 2): Wire => ({
  kind: "ENTRY",
  offering_ref: offeringRef,
  quantity,
});
const g = (goodsRef = GOODS_REF, quantity = 1): Wire => ({
  kind: "GOODS",
  goods_ref: goodsRef,
  quantity,
});
const refOf = (item: Wire) => (item.kind === "ENTRY" ? item.offering_ref : item.goods_ref);
const cart = (...items: Wire[]) => ({ items });
const BODY = cart(e(), g());

const successData = (purpose = "ENTRY_GOODS_PURCHASE") => ({
  order_ref: ORDER_REF,
  purpose,
  state: "AWAITING_PAYMENT",
  checkout: {
    url: SYNTHETIC_CHECKOUT_URL,
    payment_deadline: SYNTHETIC_PAYMENT_DEADLINE,
    reused: false,
  },
});
const keyFactory = createCounterKeyFactory(TEST_HMAC_KEY, 1);
const resourceKey = (kind: "offering_ref" | "goods_ref", reference: string) =>
  keyFactory.key("purchase_checkout.resource", "resource", `${kind}\0${reference}`);

/** A complete per-class override (RATE_LIMIT_CONFIG replaces a class as a whole): Stage 3 limit only. */
const resourceLimit = (limit: number) => ({
  purchase_checkout: {
    burst_limit: 3,
    sustained_limit: 12,
    additional: { "purchase_checkout.resource": { limit, window_seconds: 60 } },
  },
});

/** A pre-check store in which every named Offering and Goods can be purchased (limit 50, plenty of room). */
const purchasable = (entries: readonly string[], goods: readonly string[]) =>
  createRecordingPurchaseEligibilityStore({
    entries: entries.map((publicRef) =>
      entryRow({ publicRef, purchaseLimit: 50, salesCapacity: 100 }),
    ),
    goods: goods.map((publicRef) =>
      goodsRow({
        publicRef,
        purchaseLimit: 50,
        inventory: { saleableCapacity: 100, heldQuantity: 0, committedQuantity: 0 },
      }),
    ),
    karaoke: [],
  });
/** The refs of the Items by kind, for `purchasable`. */
const refsOf = (items: readonly Wire[]) => ({
  entries: items.filter((i) => i.kind === "ENTRY").map(refOf),
  goods: items.filter((i) => i.kind === "GOODS").map(refOf),
});
const rigFor = (items: readonly Wire[], options: Parameters<typeof purchaseStartRig>[0] = {}) => {
  const { entries, goods } = refsOf(items);
  return purchaseStartRig({ eligibility: purchasable(entries, goods), ...options });
};

type Rig = ReturnType<typeof purchaseStartRig>;
/** Nothing past the guard was reached: no pre-check, no Stage 3 counter, no repository (Cart or Entry), no port. */
function expectUntouched(r: Rig, label = ""): void {
  expect(r.eligibility.calls, `${label} pre-check`).toEqual([]);
  expect(r.resourceCalls(), `${label} stage 3`).toEqual([]);
  expect(r.cartStore.calls, `${label} cart repository`).toEqual([]);
  expect(r.entryStore.calls, `${label} entry repository`).toEqual([]);
  expect(r.checkout.calls, `${label} port`).toEqual([]);
}
// The repository contract is a 32-byte Uint8Array; the recording store copies into one, so compare the same type.
const bytes = (digest: Uint8Array): Uint8Array => Uint8Array.from(digest);
const expectedInput = (items: readonly Wire[] = BODY.items, key = KEY) => ({
  principalProfileRef: PROFILE_REF,
  purchaseCauseKey: derivePurchaseCauseKey({
    principalProfileRef: PROFILE_REF,
    keyDigest: keyDigest(key),
    items: items.map((item) => ({ kind: item.kind, ref: refOf(item), quantity: item.quantity })),
  }),
  items: items.map((item) =>
    item.kind === "ENTRY"
      ? { kind: "ENTRY", offeringRef: item.offering_ref, quantity: item.quantity }
      : { kind: "GOODS", goodsRef: item.goods_ref, quantity: item.quantity },
  ),
  idempotency: {
    operationId: "API-PUR-CART-001",
    keyDigest: bytes(keyDigest(key)),
    requestDigest: bytes(requestDigest({ params: {}, query: {}, body: { items } })),
  },
});
const FAILURES_FOR_CACHE: { kind: "ENTRY"; targetRef: string; reasons: PurchaseReasonName[] }[] = [
  { kind: "ENTRY", targetRef: ENTRY_REF, reasons: ["SOLD_OUT"] },
];
const resourceKeysSorted = (r: Rig) => [...r.resourceKeys()].sort();

describe("TC-API-004-305 POST /api/v1/self/purchases/cart success (API-PUR-CART-001 Success, SPEC-110 §19 / §29)", () => {
  it("TC-API-004-305 a new Order is 201 with { data: { order_ref, purpose, state, checkout }, meta: { request_id } }, X-Request-Id equal to meta.request_id, and no other field (no amount, no currency)", async () => {
    const r = rigFor(BODY.items);
    const res = await r.postCart(BODY);
    expect(res.status).toBe(201);
    const body = (await res.json()) as unknown;
    expect(body).toEqual({
      data: successData(),
      meta: { request_id: res.headers.get("X-Request-Id") },
    });
    expect(res.headers.get("X-Request-Id")).toMatch(UUID_V4);
    const text = JSON.stringify(body);
    for (const absent of ["total", "amount", "currency", "item_failures"])
      expect(text, absent).not.toContain(absent);
  });

  it("TC-API-004-305 the purpose in the data is the repository's: an Entry-only, a Goods-only and a mixed Cart each get their own value", async () => {
    for (const [items, purpose] of [
      [[e()], "ENTRY_TICKET_PURCHASE"],
      [[g()], "GOODS_PURCHASE"],
      [[e(), g()], "ENTRY_GOODS_PURCHASE"],
    ] as const) {
      const r = rigFor(items);
      r.cartStore.respond(cartCreated(purpose));
      const res = await r.postCart(cart(...items));
      expect(res.status, purpose).toBe(201);
      expect(((await res.json()) as { data: { purpose: string } }).data.purpose, purpose).toBe(
        purpose,
      );
    }
  });

  it("TC-API-004-305 the call order is pre-check, Stage 3, repository, port; the repository gets the verified Profile, the Items in input order, the digests of the key and of the validated request, and the cause key; the Entry repository is not used", async () => {
    const items = [g(GOODS_2, 3), e(ENTRY_REF, 2), g(GOODS_REF, 1), e(ENTRY_2, 4)];
    const r = rigFor(items);
    expect((await r.postCart(cart(...items))).status).toBe(201);
    expect(
      r.order.filter((step) =>
        ["eligibility", "store:resource", "repository", "port"].includes(step),
      ),
    ).toEqual(["eligibility", "store:resource", "repository", "port"]);
    expect(r.cartStore.calls).toEqual([expectedInput(items)]);
    expect(r.entryStore.calls).toEqual([]);
    expect(r.checkout.calls).toEqual([{ orderRef: ORDER_REF, principalProfileRef: PROFILE_REF }]);
    // The pre-check reads once, for the verified subject only, with the refs of each kind in input order.
    expect(r.eligibility.calls).toEqual([
      {
        authSubject: SUBJECT,
        entryRefs: [ENTRY_REF, ENTRY_2],
        goodsRefs: [GOODS_2, GOODS_REF],
        karaokeRefs: [],
      },
    ]);
  });

  it("TC-API-004-305 an upper-case reference is answered as the lower-case one: the pre-check, Stage 3 and the repository see lower case, and the request digest is the lower-case request's", async () => {
    // References with the letters a-f, so that upper-casing changes them.
    const letteredEntry = ref(0xabcdef);
    const letteredGoods = ref(0xfedcba);
    expect(letteredEntry.toUpperCase()).not.toBe(letteredEntry);
    const lower = [e(letteredEntry, 2), g(letteredGoods, 1)];
    const r = rigFor(lower);
    const res = await r.postCart(
      cart(e(letteredEntry.toUpperCase(), 2), g(letteredGoods.toUpperCase(), 1)),
    );
    expect(res.status).toBe(201);
    expect(r.eligibility.calls.map((call) => [call.entryRefs, call.goodsRefs])).toEqual([
      [[letteredEntry], [letteredGoods]],
    ]);
    expect(r.cartStore.calls).toEqual([expectedInput(lower)]);
    expect(resourceKeysSorted(r)).toEqual(
      [resourceKey("offering_ref", letteredEntry), resourceKey("goods_ref", letteredGoods)].sort(),
    );
  });

  it("TC-API-004-305 a replay (the same key and request) and an existing Order are 200 with the same order_ref; the port is called again for the same Order (API-IDM-006)", async () => {
    for (const status of ["replay", "existing"] as const) {
      const r = rigFor(BODY.items);
      r.cartStore.respond({
        status,
        order: orderSummary({ purpose: "ENTRY_GOODS_PURCHASE", state: "AWAITING_PAYMENT" }),
      });
      const res = await r.postCart(BODY);
      expect(res.status, status).toBe(200);
      expect(((await res.json()) as { data: unknown }).data, status).toEqual(successData());
      expect(r.checkout.calls, status).toEqual([
        { orderRef: ORDER_REF, principalProfileRef: PROFILE_REF },
      ]);
    }
  });

  it("TC-API-004-305 another request id header or a query string is the same request: the repository gets the same digests (the query is never read, plan D-1)", async () => {
    const r = rigFor(BODY.items);
    expect((await r.postCart(BODY)).status).toBe(201);
    r.trs.store.advance(11_000);
    expect(
      (
        await r.postCart(
          BODY,
          { "X-Request-Id": "00000000-0000-4000-8000-0000000000e9" },
          "?price=1&x=2",
        )
      ).status,
    ).toBe(201);
    expect(r.cartStore.calls).toHaveLength(2);
    expect(r.cartStore.calls[1]).toEqual(r.cartStore.calls[0]);
  });

  it("TC-API-004-305 the same Items in another order are another request digest but one cause key (the order is the request's, the Cart is the set)", async () => {
    const forward = [e(ENTRY_REF, 2), g(GOODS_REF, 1)];
    const reverse = [g(GOODS_REF, 1), e(ENTRY_REF, 2)];
    const r = rigFor(forward);
    expect((await r.postCart(cart(...forward))).status).toBe(201);
    r.trs.store.advance(11_000);
    expect((await r.postCart(cart(...reverse))).status).toBe(201);
    const [a, b] = r.cartStore.calls;
    expect(a?.purchaseCauseKey).toBe(b?.purchaseCauseKey);
    expect(a?.idempotency.requestDigest).not.toEqual(b?.idempotency.requestDigest);
    expect(a?.items.map((i) => i.kind)).toEqual(["ENTRY", "GOODS"]);
    expect(b?.items.map((i) => i.kind)).toEqual(["GOODS", "ENTRY"]);
  });

  it("TC-API-004-305 another Idempotency-Key is another cause key and another key digest", async () => {
    const r = rigFor(BODY.items);
    expect((await r.postCart(BODY)).status).toBe(201);
    r.trs.store.advance(11_000);
    expect((await r.postCart(BODY, { "Idempotency-Key": SECOND_KEY })).status).toBe(201);
    expect(r.cartStore.calls).toEqual([
      expectedInput(BODY.items),
      expectedInput(BODY.items, SECOND_KEY),
    ]);
    expect(r.cartStore.calls[1]?.purchaseCauseKey).not.toBe(r.cartStore.calls[0]?.purchaseCauseKey);
  });

  it("TC-API-004-305 an Entry-only Cart has the cause key of the single Entry purchase of the same Item and key (the two Operations converge on one Order)", async () => {
    const r = rigFor([e()]);
    expect((await r.postCart(cart(e(ENTRY_REF, 2)))).status).toBe(201);
    r.trs.store.advance(11_000);
    expect((await r.post({ offering_ref: ENTRY_REF, quantity: 2 })).status).toBe(201);
    expect(r.cartStore.calls[0]?.purchaseCauseKey).toBe(r.entryStore.calls[0]?.purchaseCauseKey);
    expect(r.cartStore.calls[0]?.idempotency.operationId).toBe("API-PUR-CART-001");
    expect(r.entryStore.calls[0]?.idempotency.operationId).toBe("API-PUR-ENTRY-001");
  });

  it("TC-API-004-305 the completion log carries the Operation ID and the route, and no body-derived value", async () => {
    const r = rigFor(BODY.items);
    expect((await r.postCart(BODY)).status).toBe(201);
    const completion = r.records.find((record) => record.event_name === "http.request.completed");
    expect(completion).toMatchObject({
      operation_id: "API-PUR-CART-001",
      http_route: CART_PATH,
      http_method: "POST",
      http_status: 201,
    });
  });
});

describe("TC-API-004-305 authentication, authorization, Idempotency-Key and body come before everything else (SPEC-110 §24, §28, §53, §54, API-IDM-011)", () => {
  it("TC-API-004-305 no Authorization header is 401 AUTHENTICATION_REQUIRED even when the Idempotency-Key is missing too; nothing else is called", async () => {
    const r = rigFor(BODY.items);
    const res = await r.send(CART_PATH, {
      method: "POST",
      headers: { Origin: WEB, "Content-Type": "application/json" },
      body: JSON.stringify(BODY),
    });
    expect(res.status).toBe(401);
    expect((await errorOf(res)).code).toBe("AUTHENTICATION_REQUIRED");
    expect(r.principalReads()).toBe(0);
    expectUntouched(r);
  });

  it("TC-API-004-305 an invalid token is 401 and touches nothing", async () => {
    const r = rigFor(BODY.items);
    const res = await r.postCart(BODY, { Authorization: "Bearer e30.e30.YmFk" });
    expect(res.status).toBe(401);
    expect(r.principalReads()).toBe(0);
    expectUntouched(r);
  });

  it("TC-API-004-305 an unverified Email is 403 EMAIL_VERIFICATION_REQUIRED; a Principal with no Business Profile is 403 AUTHORIZATION_DENIED; nothing past the guard is called", async () => {
    const cases: [Parameters<typeof principalRow>[0], string][] = [
      ["unverified", "EMAIL_VERIFICATION_REQUIRED"],
      ["no_profile", "AUTHORIZATION_DENIED"],
    ];
    for (const [kind, code] of cases) {
      const r = rigFor(BODY.items, { principal: () => principalRow(kind) });
      const res = await r.postCart(BODY);
      expect(res.status, kind).toBe(403);
      expect((await errorOf(res)).code, kind).toBe(code);
      expectUntouched(r, kind);
    }
  });

  it("TC-API-004-305 an Origin that is not the configured one, or none, is 403 AUTHORIZATION_DENIED before authentication (the Operation changes state)", async () => {
    for (const origin of ["https://evil.example.com", `${WEB}/`, undefined]) {
      const r = rigFor(BODY.items);
      const res = await r.postCart(BODY, { Origin: origin });
      expect(res.status, String(origin)).toBe(403);
      expect((await errorOf(res)).code, String(origin)).toBe("AUTHORIZATION_DENIED");
      expect(r.principalReads(), String(origin)).toBe(0);
      expectUntouched(r, String(origin));
    }
  });

  it("TC-API-004-305 a missing, 15-character, 129-character or non-ASCII Idempotency-Key is 400 VALIDATION_FAILED with details null; no pre-check, no Stage 3, no repository", async () => {
    const keys: (string | undefined)[] = [
      undefined,
      "a".repeat(15),
      "a".repeat(129),
      // U+00E9 is a legal fetch ByteString (latin-1 byte 0xE9), so it reaches the API.
      "synthetic-key-000000é1",
    ];
    for (const key of keys) {
      const r = rigFor(BODY.items);
      const res = await r.postCart(BODY, { "Idempotency-Key": key });
      expect(res.status, String(key)).toBe(400);
      expect(await errorOf(res), String(key)).toMatchObject({
        code: "VALIDATION_FAILED",
        retryable: false,
        details: null,
      });
      expectUntouched(r, String(key));
    }
  });

  it("TC-API-004-305 an invalid body is 400 VALIDATION_FAILED with details null and reaches neither the pre-check, Stage 3 nor the repository: Karaoke, a duplicate (also by letter case), an empty list, 51 Items, an unknown field, a client price, owner, currency or Purpose, a quantity of 0, 2147483648 or a string, the Entry purchase's shape", async () => {
    const fiftyOne = Array.from({ length: 51 }, (_, index) => e(ref(0x300 + index), 1));
    const lettered = ref(0xabcdef);
    const bodies: [string, unknown][] = [
      ["karaoke", cart({ kind: "KARAOKE", slot_ref: ref(0x31), quantity: 1 } as never)],
      [
        "karaoke with a goods ref",
        { items: [{ kind: "KARAOKE", goods_ref: GOODS_REF, quantity: 1 }] },
      ],
      ["duplicate entry", cart(e(), e(ENTRY_REF, 3))],
      ["duplicate goods by case", cart(g(lettered), g(lettered.toUpperCase()))],
      ["empty", cart()],
      ["51 items", cart(...fiftyOne)],
      ["no items", {}],
      ["unknown top field", { ...BODY, extra: 1 }],
      ["unknown item field", cart({ ...e(), extra: 1 } as never)],
      ["item price", cart({ ...e(), unit_amount: 1 } as never)],
      ["item currency", cart({ ...g(), currency: "JPY" } as never)],
      ["item purpose", cart({ ...g(), purpose: "GOODS_PURCHASE" } as never)],
      ["top owner", { ...BODY, profile_ref: ref(0xff) }],
      ["top purpose", { ...BODY, purpose: "ENTRY_GOODS_PURCHASE" }],
      ["payment result", { ...BODY, payment_status: "paid" }],
      ["quantity 0", cart(e(ENTRY_REF, 0))],
      ["quantity 2147483648", cart(g(GOODS_REF, 2147483648))],
      ["quantity string", cart({ ...e(), quantity: "2" } as never)],
      ["quantity decimal", cart(e(ENTRY_REF, 1.5))],
      [
        "goods with offering_ref",
        cart({ kind: "GOODS", offering_ref: ENTRY_REF, quantity: 1 } as never),
      ],
      ["entry with goods_ref", cart({ kind: "ENTRY", goods_ref: GOODS_REF, quantity: 1 } as never)],
      ["nil ref", cart(e("00000000-0000-0000-0000-000000000000"))],
      ["the Entry purchase's shape", { offering_ref: ENTRY_REF, quantity: 2 }],
    ];
    for (const [label, body] of bodies) {
      const r = rigFor(BODY.items);
      const res = await r.postCart(body);
      expect(res.status, label).toBe(400);
      expect(await errorOf(res), label).toMatchObject({
        code: "VALIDATION_FAILED",
        retryable: false,
        details: null,
      });
      expectUntouched(r, label);
    }
  });

  it("TC-API-004-305 malformed JSON and duplicate keys are 400 MALFORMED_REQUEST; text/plain and no Content-Type are 415 UNSUPPORTED_MEDIA_TYPE; nothing past the guard is called", async () => {
    const malformed = [
      "{",
      `{"items":[{"kind":"ENTRY","offering_ref":"${ENTRY_REF}","quantity":1}],"items":[]}`,
    ];
    for (const raw of malformed) {
      const r = rigFor(BODY.items);
      const res = await r.postCartRaw(raw);
      expect(res.status, raw).toBe(400);
      expect((await errorOf(res)).code, raw).toBe("MALFORMED_REQUEST");
      expectUntouched(r, raw);
    }
    for (const type of ["text/plain", undefined]) {
      const r = rigFor(BODY.items);
      const res = await r.postCartRaw(JSON.stringify(BODY), { "Content-Type": type });
      expect(res.status, String(type)).toBe(415);
      expect((await errorOf(res)).code, String(type)).toBe("UNSUPPORTED_MEDIA_TYPE");
      expectUntouched(r, String(type));
    }
  });

  it("TC-API-004-305 GET on the Cart path is 405 METHOD_NOT_ALLOWED with Allow: POST; nothing is called", async () => {
    const r = rigFor(BODY.items);
    const res = await r.send(CART_PATH, { headers: bearer });
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("POST");
    expect((await errorOf(res)).code).toBe("METHOD_NOT_ALLOWED");
    expectUntouched(r);
  });
});

describe("TC-API-004-305 the pre-check decides only whether Stage 3 is evaluated; the answer is the Transaction's (SPEC-110 §24.1, SEC-ABU-029, API-RLC-006)", () => {
  it("TC-API-004-305 every Item purchasable: Stage 3 is evaluated once, over every distinct reference (Offerings and Goods, lower case, no empty kind), and a counter of each rises by one whatever the quantity", async () => {
    const items = [e(ENTRY_REF, 4), g(GOODS_REF, 3), e(ENTRY_2, 1), g(GOODS_2, 2)];
    const r = rigFor(items);
    expect((await r.postCart(cart(...items))).status).toBe(201);
    expect(r.resourceCalls()).toHaveLength(1);
    const expectedKeys = [
      resourceKey("offering_ref", ENTRY_REF),
      resourceKey("offering_ref", ENTRY_2),
      resourceKey("goods_ref", GOODS_REF),
      resourceKey("goods_ref", GOODS_2),
    ];
    expect(resourceKeysSorted(r)).toEqual([...expectedKeys].sort());
    for (const key of expectedKeys) expect(r.trs.store.count(key), key).toBe(1);
  });

  it("TC-API-004-305 a Goods-only Cart has Goods counters only, an Entry-only Cart has Offering counters only (a kind with no Item is left out)", async () => {
    const goodsOnly = rigFor([g()]);
    expect((await goodsOnly.postCart(cart(g()))).status).toBe(201);
    expect(resourceKeysSorted(goodsOnly)).toEqual([resourceKey("goods_ref", GOODS_REF)]);
    const entryOnly = rigFor([e()]);
    expect((await entryOnly.postCart(cart(e()))).status).toBe(201);
    expect(resourceKeysSorted(entryOnly)).toEqual([resourceKey("offering_ref", ENTRY_REF)]);
  });

  it("TC-API-004-305 the same UUID as an Offering and as a Goods are two resources, so two counters", async () => {
    const same = ref(0x77);
    const items = [e(same, 1), g(same, 1)];
    const r = rigFor(items);
    expect((await r.postCart(cart(...items))).status).toBe(201);
    expect(resourceKeysSorted(r)).toEqual(
      [resourceKey("offering_ref", same), resourceKey("goods_ref", same)].sort(),
    );
  });

  it("TC-API-004-305 one Item that the pre-check calls not purchasable (here a Goods that is sold out) neither evaluates nor records Stage 3 for any Item; the repository is still reached and its answer is the response", async () => {
    const eligibility = createRecordingPurchaseEligibilityStore({
      entries: [entryRow()],
      goods: [
        goodsRow({ inventory: { saleableCapacity: 2, heldQuantity: 2, committedQuantity: 0 } }),
      ],
      karaoke: [],
    });
    const r = purchaseStartRig({ eligibility });
    r.cartStore.respond(cartCreated());
    const res = await r.postCart(BODY);
    // The Transaction's result is the answer (here it creates the Order: it is authoritative, not the pre-check).
    expect(res.status).toBe(201);
    expect(r.eligibility.calls).toHaveLength(1);
    expect(r.resourceCalls()).toEqual([]);
    expect(r.resourceKeys()).toEqual([]);
    expect(r.cartStore.calls).toHaveLength(1);
    expect(r.checkout.calls).toHaveLength(1);
  });

  it("TC-API-004-305 an Item the pre-check does not find does not create a counter key, and the repository's 409 with item_failures is the answer", async () => {
    const items = [e(ENTRY_REF, 1), g(MISSING, 1)];
    const r = purchaseStartRig({ eligibility: purchasable([ENTRY_REF], []) });
    r.cartStore.respond(
      cartRejected({ kind: "GOODS", targetRef: MISSING, reasons: ["NOT_PUBLIC_OR_NOT_FOUND"] }),
    );
    const res = await r.postCart(cart(...items));
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toMatchObject({
      code: "STATE_CONFLICT",
      details: {
        item_failures: [
          { kind: "GOODS", target_ref: MISSING, reasons: ["NOT_PUBLIC_OR_NOT_FOUND"] },
        ],
      },
    });
    expect(r.resourceCalls()).toEqual([]);
    expect(r.resourceKeys()).toEqual([]);
    expect(r.cartStore.calls).toHaveLength(1);
    expect(r.checkout.calls).toEqual([]);
  });

  it("TC-API-004-305 a 429 of Stage 3 carries Retry-After and RATE_LIMIT_EXCEEDED with details null, and the repository, the port and the Order are not reached", async () => {
    const r = rigFor(BODY.items, { overrides: resourceLimit(1) });
    expect((await r.postCart(BODY)).status).toBe(201);
    r.trs.store.advance(1_000);
    const res = await r.postCart(BODY, { "Idempotency-Key": SECOND_KEY });
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toMatch(/^[1-9]\d*$/);
    expect(await errorOf(res)).toMatchObject({
      code: "RATE_LIMIT_EXCEEDED",
      retryable: true,
      details: null,
    });
    expect(r.cartStore.calls).toHaveLength(1);
    expect(r.checkout.calls).toHaveLength(1);
  });

  it("TC-API-004-305 a rate limit store that cannot decide is 503 TEMPORARY_UNAVAILABLE, retryable, and nothing is created: at the start and at Stage 3", async () => {
    const down = rigFor(BODY.items);
    down.trs.faults.inject("FP.RATELIMIT.STORE_UNAVAILABLE");
    const first = await down.postCart(BODY);
    expect(first.status).toBe(503);
    expect(await errorOf(first)).toMatchObject({ code: "TEMPORARY_UNAVAILABLE", retryable: true });
    expect(down.cartStore.calls).toEqual([]);
    expect(down.checkout.calls).toEqual([]);
    const stage3 = rigFor(BODY.items);
    stage3.state.stage3Unavailable = true;
    const second = await stage3.postCart(BODY);
    expect(second.status).toBe(503);
    expect(await errorOf(second)).toMatchObject({ code: "TEMPORARY_UNAVAILABLE", retryable: true });
    expect(stage3.eligibility.calls).toHaveLength(1);
    expect(stage3.cartStore.calls).toEqual([]);
    expect(stage3.checkout.calls).toEqual([]);
  });

  it("TC-API-004-305 a pre-check that is unavailable is 503 DATABASE_TEMPORARY_FAILURE (retryable); a statement timeout (57014) is the same 503 with no SQLSTATE in the body; Stage 3, the repository and the port are not reached", async () => {
    for (const point of ["FP.DB.INSIDE_STATEMENT", "PURCHASE.STATEMENT_TIMEOUT"] as const) {
      const r = rigFor(BODY.items);
      r.eligibility.inject(point);
      const res = await r.postCart(BODY);
      const raw = await res.clone().text();
      expect(res.status, point).toBe(503);
      expect(await errorOf(res), point).toMatchObject({
        code: "DATABASE_TEMPORARY_FAILURE",
        retryable: true,
        details: null,
      });
      expect(raw, point).not.toContain("57014");
      expect(r.eligibility.calls, point).toHaveLength(1);
      expect(r.resourceCalls(), point).toEqual([]);
      expect(r.cartStore.calls, point).toEqual([]);
      expect(r.checkout.calls, point).toEqual([]);
    }
  });

  it("TC-API-004-305 a Goods with no Inventory row (a DB-GDS-001 violation) makes the pre-check undeterminable: 503 TEMPORARY_UNAVAILABLE, not 'not purchasable'; nothing past the pre-check is reached", async () => {
    const eligibility = createRecordingPurchaseEligibilityStore({
      entries: [entryRow()],
      goods: [goodsRow({ inventory: null })],
      karaoke: [],
    });
    const r = purchaseStartRig({ eligibility });
    const res = await r.postCart(BODY);
    expect(res.status).toBe(503);
    expect(await errorOf(res)).toMatchObject({
      code: "TEMPORARY_UNAVAILABLE",
      retryable: true,
      details: null,
    });
    expect(r.resourceCalls()).toEqual([]);
    expect(r.cartStore.calls).toEqual([]);
    expect(r.checkout.calls).toEqual([]);
  });

  it("TC-API-004-305 a pre-check that throws another error is 500 INTERNAL_ERROR, and so is a Principal whose Profile the pre-check cannot find (a consistency defect); the repository is not reached", async () => {
    for (const point of ["PURCHASE.STORE_THROWS", "PURCHASE.PROFILE_MISSING"] as const) {
      const r = rigFor(BODY.items);
      r.eligibility.inject(point);
      const res = await r.postCart(BODY);
      expect(res.status, point).toBe(500);
      expect((await errorOf(res)).code, point).toBe("INTERNAL_ERROR");
      expect(r.resourceCalls(), point).toEqual([]);
      expect(r.cartStore.calls, point).toEqual([]);
      expect(r.checkout.calls, point).toEqual([]);
    }
  });
});

describe("TC-API-004-305 the Transaction's result is the answer (SPEC-110 API-PUR-CART-001 Conflict, Idempotency and Currency, Acceptance 46 / 54 / 55, §21, §51, plan D-2, D-4)", () => {
  const FAILURES = [
    { kind: "GOODS", targetRef: GOODS_2, reasons: ["NOT_PUBLIC_OR_NOT_FOUND"] },
    { kind: "ENTRY", targetRef: ENTRY_REF, reasons: ["SOLD_OUT", "PURCHASE_LIMIT_EXCEEDED"] },
    { kind: "GOODS", targetRef: GOODS_REF, reasons: ["SALES_STOPPED"] },
  ] as { kind: "ENTRY" | "GOODS"; targetRef: string; reasons: PurchaseReasonName[] }[];

  it("TC-API-004-305 a rejected Cart is 409 STATE_CONFLICT with details.item_failures: every failed Item as { kind, target_ref, reasons }, in the repository's (input) order, reasons unchanged; the port is not called", async () => {
    const r = rigFor(BODY.items);
    r.cartStore.respond(cartRejected(...FAILURES));
    const res = await r.postCart(BODY);
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toEqual({
      code: "STATE_CONFLICT",
      message: expect.any(String),
      request_id: res.headers.get("X-Request-Id"),
      retryable: false,
      details: {
        item_failures: [
          { kind: "GOODS", target_ref: GOODS_2, reasons: ["NOT_PUBLIC_OR_NOT_FOUND"] },
          {
            kind: "ENTRY",
            target_ref: ENTRY_REF,
            reasons: ["SOLD_OUT", "PURCHASE_LIMIT_EXCEEDED"],
          },
          { kind: "GOODS", target_ref: GOODS_REF, reasons: ["SALES_STOPPED"] },
        ],
      },
    });
    expect(r.checkout.calls).toEqual([]);
  });

  it("TC-API-004-305 a single failed Item is STATE_CONFLICT too (not SOLD_OUT, not RESOURCE_NOT_FOUND, not a status of its own reason)", async () => {
    for (const reason of [
      "NOT_PUBLIC_OR_NOT_FOUND",
      "SALES_NOT_STARTED",
      "SALES_CLOSED",
      "SOLD_OUT",
      "INSUFFICIENT_QUANTITY",
      "PURCHASE_LIMIT_EXCEEDED",
    ] as const) {
      const r = rigFor(BODY.items);
      r.cartStore.respond(cartRejected({ kind: "ENTRY", targetRef: ENTRY_REF, reasons: [reason] }));
      const res = await r.postCart(BODY);
      expect(res.status, reason).toBe(409);
      expect((await errorOf(res)).code, reason).toBe("STATE_CONFLICT");
    }
  });

  it("TC-API-004-305 a rejection with no failed Item is a defect (500), and the port is not called", async () => {
    const r = rigFor(BODY.items);
    r.cartStore.respond({ status: "rejected", itemFailures: [] });
    const res = await r.postCart(BODY);
    expect(res.status).toBe(500);
    expect((await errorOf(res)).code).toBe("INTERNAL_ERROR");
    expect(r.checkout.calls).toEqual([]);
  });

  it("TC-API-004-305 the same key with another request is 409 IDEMPOTENCY_KEY_REUSED with details null; the port is not called", async () => {
    const r = rigFor(BODY.items);
    r.cartStore.respond({ status: "reused" });
    const res = await r.postCart(BODY);
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toMatchObject({
      code: "IDEMPOTENCY_KEY_REUSED",
      retryable: false,
      details: null,
    });
    expect(r.checkout.calls).toEqual([]);
  });

  it("TC-API-004-305 unavailable and commit_unknown are 503 DATABASE_TEMPORARY_FAILURE (retryable), never sold out, not found or empty; the port is not called and the repository is called once (the reconciliation is the retry with the same key, plan D-2)", async () => {
    for (const status of ["unavailable", "commit_unknown"] as const) {
      const r = rigFor(BODY.items);
      r.cartStore.respond({ status } as CartPurchaseStoreResult);
      const res = await r.postCart(BODY);
      expect(res.status, status).toBe(503);
      expect(await errorOf(res), status).toMatchObject({
        code: "DATABASE_TEMPORARY_FAILURE",
        retryable: true,
        details: null,
      });
      expect(r.checkout.calls, status).toEqual([]);
      expect(r.cartStore.calls, status).toHaveLength(1);
    }
  });

  it("TC-API-004-305 after a commit that was not acknowledged the same key reaches the repository again with the same cause key and digests (the retry is the reconciliation)", async () => {
    const r = rigFor(BODY.items);
    r.cartStore.queue({ status: "commit_unknown" }, { status: "replay", order: orderSummary() });
    expect((await r.postCart(BODY)).status).toBe(503);
    r.trs.store.advance(11_000);
    const second = await r.postCart(BODY);
    expect(second.status).toBe(200);
    expect(r.cartStore.calls[1]).toEqual(r.cartStore.calls[0]);
    expect(r.checkout.calls).toHaveLength(1);
  });

  it("TC-API-004-305 a repository defect (a mixed currency, a 23505) is 500 INTERNAL_ERROR with details null and a fixed message: not a 409, not an existing Order, and no repository text, SQLSTATE or currency in the response; the port is not called", async () => {
    for (const error of [
      new Error("An Order has one currency"),
      Object.assign(new Error("synthetic unique violation 23505"), { code: "23505" }),
    ]) {
      const r = rigFor(BODY.items);
      r.cartStore.throws(error);
      const res = await r.postCart(BODY);
      const text = await res.text();
      expect(res.status).toBe(500);
      expect(JSON.parse(text).error).toMatchObject({ code: "INTERNAL_ERROR", details: null });
      for (const leak of ["one currency", "currency", "23505", "unique"])
        expect(text, leak).not.toContain(leak);
      expect(r.checkout.calls).toEqual([]);
    }
  });

  it("TC-API-004-305 a failed Checkout keeps the Order: STRIPE_TEMPORARY_FAILURE is 424 retryable with details null and no order reference; the same key then converges on the same Order (200) and the port is called again", async () => {
    const r = rigFor(BODY.items);
    r.cartStore.queue(cartCreated(), { status: "replay", order: orderSummary() });
    r.checkout.queue({ kind: "failed", code: "STRIPE_TEMPORARY_FAILURE" }, { kind: "active" });
    const first = await r.postCart(BODY);
    const firstText = await first.clone().text();
    expect(first.status).toBe(424);
    expect(await errorOf(first)).toMatchObject({
      code: "STRIPE_TEMPORARY_FAILURE",
      retryable: true,
      details: null,
    });
    expect(firstText).not.toContain(ORDER_REF);
    r.trs.store.advance(11_000);
    const second = await r.postCart(BODY);
    expect(second.status).toBe(200);
    expect(((await second.json()) as { data: { order_ref: string } }).data.order_ref).toBe(
      ORDER_REF,
    );
    expect(r.cartStore.calls.map((call) => call.purchaseCauseKey)).toEqual([
      expectedInput().purchaseCauseKey,
      expectedInput().purchaseCauseKey,
    ]);
    expect(r.checkout.calls.map((call) => call.orderRef)).toEqual([ORDER_REF, ORDER_REF]);
  });

  it("TC-API-004-305 the port's other failures: STATE_CONFLICT is 409 (a terminal Order) with details null, CONSISTENCY_REVIEW_REQUIRED is 409, DATABASE_TEMPORARY_FAILURE is 503", async () => {
    const cases: [string, number, boolean][] = [
      ["STATE_CONFLICT", 409, false],
      ["CONSISTENCY_REVIEW_REQUIRED", 409, false],
      ["DATABASE_TEMPORARY_FAILURE", 503, true],
    ];
    for (const [code, status, retryable] of cases) {
      const r = rigFor(BODY.items);
      r.checkout.queue({ kind: "failed", code: code as never });
      const res = await r.postCart(BODY);
      expect(res.status, code).toBe(status);
      expect(await errorOf(res), code).toMatchObject({ code, retryable, details: null });
    }
  });

  it("TC-API-004-305 a port that throws is 500 INTERNAL_ERROR; the repository was reached once, so the Order stays", async () => {
    const r = rigFor(BODY.items);
    r.checkout.queue({ kind: "throw" });
    const res = await r.postCart(BODY);
    expect(res.status).toBe(500);
    expect((await errorOf(res)).code).toBe("INTERNAL_ERROR");
    expect(r.cartStore.calls).toHaveLength(1);
  });

  it("TC-API-004-305 data of the port that breaks the response contract (an http URL) is not sent: 500 and no URL in the body", async () => {
    const r = rigFor(BODY.items);
    r.checkout.queue({ kind: "active", checkout: { url: "http://checkout.example.com/x" } });
    const res = await r.postCart(BODY);
    const text = await res.text();
    expect(res.status).toBe(500);
    expect(text).not.toContain("checkout.example.com");
  });

  it("TC-API-004-305 a Purpose the response contract does not have (KARAOKE_PURCHASE from the repository, whether created, replayed or found) is a defect: 500 INTERNAL_ERROR in the error envelope, the Checkout port is not called, and the Order the repository named is recorded once (the Order is committed, SPEC-160 OBS-PAY-006) (PR #138 review)", async () => {
    const found = (status: "replay" | "existing"): CartPurchaseStoreResult => ({
      status,
      order: orderSummary({ purpose: "KARAOKE_PURCHASE", state: "AWAITING_PAYMENT" }),
    });
    for (const [label, result] of [
      ["created", cartCreated("KARAOKE_PURCHASE")],
      ["replay", found("replay")],
      ["existing", found("existing")],
    ] as const) {
      const r = rigFor(BODY.items);
      r.cartStore.respond(result);
      const res = await r.postCart(BODY);
      const text = await res.text();
      expect(res.status, label).toBe(500);
      expect(JSON.parse(text), label).toEqual({
        error: {
          code: "INTERNAL_ERROR",
          message: expect.any(String),
          retryable: false,
          details: null,
          request_id: res.headers.get("X-Request-Id"),
        },
      });
      expect(r.checkout.calls, label).toEqual([]);
      expect(r.order.includes("port"), label).toBe(false);
      expect(
        r.records.filter((record) => record.event_name === "payment.order.purchase_started"),
        label,
      ).toHaveLength(1);
    }
  });
});

describe("TC-API-004-305 Cache-Control and request identity (SPEC-110 §19, §21, SEC-API-022)", () => {
  it("TC-API-004-305 every response of the Operation is Cache-Control: no-store (not private), and carries X-Request-Id equal to the error's request_id", async () => {
    const cases: [string, () => Promise<Response>][] = [
      ["201", () => rigFor(BODY.items).postCart(BODY)],
      ["400", () => rigFor(BODY.items).postCart({ ...BODY, extra: 1 })],
      ["401", () => rigFor(BODY.items).postCart(BODY, { Authorization: "Bearer e30.e30.YmFk" })],
      [
        "403",
        () => rigFor(BODY.items, { principal: () => principalRow("unverified") }).postCart(BODY),
      ],
      ["415", () => rigFor(BODY.items).postCartRaw("{}", { "Content-Type": "text/plain" })],
      [
        "409",
        () => {
          const r = rigFor(BODY.items);
          r.cartStore.respond(cartRejected(...FAILURES_FOR_CACHE));
          return r.postCart(BODY);
        },
      ],
      [
        "503",
        () => {
          const r = rigFor(BODY.items);
          r.cartStore.respond({ status: "unavailable" });
          return r.postCart(BODY);
        },
      ],
      [
        "500",
        () => {
          const r = rigFor(BODY.items);
          r.checkout.queue({ kind: "throw" });
          return r.postCart(BODY);
        },
      ],
    ];
    for (const [label, run] of cases) {
      const res = await run();
      expect(res.headers.get("Cache-Control"), label).toBe("no-store");
      expect(res.headers.get("X-Request-Id"), label).toMatch(UUID_V4);
      const body = (await res.json()) as {
        meta?: { request_id: string };
        error?: { request_id: string };
      };
      const requestId = body.meta?.request_id ?? body.error?.request_id;
      expect(requestId, label).toBe(res.headers.get("X-Request-Id"));
    }
  });
});

describe("TC-API-004-306 the Cart route is registered by the dependency alone, and a mounted Cart makes Goods an ordinary sale (plan D-6, API-RLC-001, DEV-RLM-005, API-PUR-ELG-001 / API-PUB-010 / 011 UCR-110-004, ACC-GEN-029)", () => {
  const routesOf = (app: { routes: { method: string; path: string }[] }) =>
    app.routes.map(({ method, path }) => [method, path]);
  const gate = { Origin: WEB, "Content-Type": "application/json" };
  const elg = (r: Rig, items: unknown[]) =>
    r.send("/api/v1/self/purchases/eligibility", {
      method: "POST",
      headers: { ...bearer, ...gate },
      body: JSON.stringify({ items }),
    });

  it("TC-API-004-306 an app with no purchaseStart dependency has the same mounted routes as before, and POST and GET on the Cart path are 404 RESOURCE_NOT_FOUND with nothing called (even with a valid token, Origin and key)", async () => {
    const r = purchaseStartRig({ omitPurchaseStart: true });
    expect(routesOf(r.app)).toEqual(routesOf(eligibilityRig().app));
    expect(routesOf(r.app).some(([, path]) => path === CART_PATH)).toBe(false);
    const post = await r.postCart(BODY);
    expect(post.status).toBe(404);
    expect((await errorOf(post)).code).toBe("RESOURCE_NOT_FOUND");
    const get = await r.send(CART_PATH, { headers: { ...bearer, ...gate } });
    expect(get.status).toBe(404);
    expectUntouched(r);
  });

  it("TC-API-004-306 an app with the purchaseStart dependency has the same routes plus the four entries of the Entry route, of the Cart route and of the Checkout route (guard, body, admission, handler); the Goods and Karaoke starts are not mounted", () => {
    const base = routesOf(purchaseStartRig({ omitPurchaseStart: true }).app);
    const withStart = routesOf(purchaseStartRig().app);
    expect(withStart.filter(([, path]) => path === CART_PATH)).toEqual([
      ["POST", CART_PATH],
      ["POST", CART_PATH],
      ["POST", CART_PATH],
      ["POST", CART_PATH],
    ]);
    expect(withStart.filter(([, path]) => path === ENTRY_PATH)).toHaveLength(4);
    // API-CHK-001 comes with the dependency (its continuation port is part of it, plan Q4 = A).
    const checkoutPath = "/api/v1/self/orders/:order_ref/checkout";
    expect(withStart.filter(([, path]) => path === checkoutPath)).toHaveLength(4);
    expect(
      withStart.filter(
        ([, path]) => path !== CART_PATH && path !== ENTRY_PATH && path !== checkoutPath,
      ),
    ).toEqual(base);
    for (const path of ["goods", "karaoke"])
      expect(
        withStart.some(([, p]) => p === `/api/v1/self/purchases/${path}`),
        path,
      ).toBe(false);
  });

  it("TC-API-004-306 without the dependency API-PUR-ELG-001 keeps GOODS, KARAOKE and ENTRY SALES_STOPPED (the sale is stopped while no purchase can start)", async () => {
    const r = purchaseStartRig({ omitPurchaseStart: true });
    const res = await elg(r, [
      { kind: "ENTRY", target_ref: ENTRY_REF, requested_quantity: 1 },
      { kind: "GOODS", target_ref: GOODS_REF, requested_quantity: 1 },
      { kind: "KARAOKE", target_ref: KARAOKE_REF, requested_quantity: 1 },
    ]);
    expect(res.status).toBe(200);
    const items = ((await res.json()) as { data: { items: Record<string, unknown>[] } }).data.items;
    for (const item of items) {
      expect(item.purchasable, String(item.kind)).toBe(false);
      expect(item.reasons, String(item.kind)).toEqual(["SALES_STOPPED"]);
      expect(item.max_purchasable_quantity, String(item.kind)).toBe(0);
    }
  });

  it("TC-API-004-306 with the dependency API-PUR-ELG-001 follows the sale conditions for ENTRY and GOODS (purchasable, a maximum above 0) while KARAOKE stays SALES_STOPPED", async () => {
    const r = purchaseStartRig();
    const res = await elg(r, [
      { kind: "ENTRY", target_ref: ENTRY_REF, requested_quantity: 1 },
      { kind: "GOODS", target_ref: GOODS_REF, requested_quantity: 1 },
      { kind: "KARAOKE", target_ref: KARAOKE_REF, requested_quantity: 1 },
    ]);
    expect(res.status).toBe(200);
    const items = ((await res.json()) as { data: { items: Record<string, unknown>[] } }).data.items;
    expect(items[0]).toEqual({
      kind: "ENTRY",
      target_ref: ENTRY_REF,
      purchasable: true,
      reasons: [],
      max_purchasable_quantity: 4,
    });
    expect(items[1]).toEqual({
      kind: "GOODS",
      target_ref: GOODS_REF,
      purchasable: true,
      reasons: [],
      max_purchasable_quantity: 4,
    });
    expect(items[2]).toMatchObject({
      kind: "KARAOKE",
      purchasable: false,
      max_purchasable_quantity: 0,
    });
    expect(items[2]?.reasons).toContain("SALES_STOPPED");
  });

  it("TC-API-004-306 a Goods that is suspended, or has no room left, is judged by its own reason once the Cart is mounted (not SALES_STOPPED for every Goods)", async () => {
    const eligibility = createRecordingPurchaseEligibilityStore({
      entries: [],
      goods: [
        goodsRow({ publicRef: GOODS_REF, saleControlState: "SUSPENDED" }),
        goodsRow({
          publicRef: GOODS_2,
          inventory: { saleableCapacity: 2, heldQuantity: 2, committedQuantity: 0 },
        }),
      ],
      karaoke: [],
    });
    const r = purchaseStartRig({ eligibility });
    const res = await elg(r, [
      { kind: "GOODS", target_ref: GOODS_REF, requested_quantity: 1 },
      { kind: "GOODS", target_ref: GOODS_2, requested_quantity: 1 },
    ]);
    const items = ((await res.json()) as { data: { items: Record<string, unknown>[] } }).data.items;
    expect(items.map((item) => item.reasons)).toEqual([["SALES_STOPPED"], ["SOLD_OUT"]]);
  });

  it("TC-API-004-306 without the dependency API-PUB-010 and API-PUB-011 keep every Goods unavailable (SALES_STOPPED where the period allows; the period reasons first)", async () => {
    const r = publicReadRig();
    const list = await r.get(GOODS_OPERATIONS[0].path);
    const items = (
      (await list.json()) as { data: { items: { unavailable_reason: string | null }[] } }
    ).data.items;
    expect(items.map((item) => item.unavailable_reason)).toEqual([
      "SALES_NOT_STARTED",
      "SALES_CLOSED",
      "SALES_STOPPED",
      "SALES_STOPPED",
      "SALES_STOPPED",
    ]);
  });

  it("TC-API-004-306 with the dependency API-PUB-010 follows the sale conditions (in period AVAILABLE; SUSPENDED SALES_STOPPED; no remaining capacity SOLD_OUT; the period reasons first)", async () => {
    const r = publicReadRig({ purchaseStart: syntheticPurchaseStart() });
    const list = await r.get(GOODS_OPERATIONS[0].path);
    expect(list.status).toBe(200);
    const rows = goodsRows();
    const reasons = [
      "SALES_NOT_STARTED",
      "SALES_CLOSED",
      "SALES_STOPPED",
      null,
      "SOLD_OUT",
    ] as const;
    expect(((await list.json()) as { data: { items: unknown[] } }).data.items).toEqual(
      rows.map((row, index) => goodsDtoOf(row, reasons[index] ?? null)),
    );
  });

  it("TC-API-004-306 with the dependency API-PUB-011 follows the sale conditions for the Goods in period (AVAILABLE) and for one with no remaining capacity (SOLD_OUT)", async () => {
    const rows = goodsRows();
    const inPeriod = rows[3];
    const soldOut = rows[4];
    if (!inPeriod || !soldOut) throw new Error("fixture missing");
    for (const [row, reason] of [
      [inPeriod, null],
      [soldOut, "SOLD_OUT"],
    ] as const) {
      const r = publicReadRig({
        purchaseStart: syntheticPurchaseStart(),
        store: createRecordingPublicContentStore({ goods: { status: "found", goods: row } }),
      });
      const res = await r.get(`${BASE}/goods/${row.publicRef}`);
      expect(res.status, row.publicRef).toBe(200);
      expect(((await res.json()) as { data: unknown }).data, row.publicRef).toEqual(
        goodsDtoOf(row, reason),
      );
    }
    expect(GOODS_REFS).toContain(inPeriod.publicRef);
  });

  it("TC-API-004-306 the mounted route is classified purchase_checkout (its Stage 3 counter is the class's resource rule) and the Origin check of the other state-changing Operations is unchanged", async () => {
    const r = rigFor(BODY.items);
    expect((await r.postCart(BODY)).status).toBe(201);
    expect(r.trs.store.keys().some((key) => key.includes("purchase_checkout.resource"))).toBe(true);
    const unrelated = await purchaseStartRig().send("/api/v1/self/profile/provision", {
      method: "POST",
      headers: { ...bearer, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(unrelated.status).toBe(403);
  });

  it("TC-API-004-306 no purchase route other than the Entry route, the Cart route and the eligibility read is reachable: the Goods and Karaoke starts are 404", async () => {
    for (const name of ["goods", "karaoke"]) {
      const r = purchaseStartRig();
      const res = await r.send(`/api/v1/self/purchases/${name}`, {
        method: "POST",
        headers: { ...bearer, ...gate, "Idempotency-Key": KEY },
        body: JSON.stringify(BODY),
      });
      expect(res.status, name).toBe(404);
      expectUntouched(r, name);
    }
  });
});

describe("TC-API-004-307 Stage 3 of a Cart: one atomic evaluation over every distinct resource, counted once and never recorded on a refusal (SEC-ABU-013, SEC-ABU-015, SEC-ABU-029, API-RLC-006, TST-RLM-004)", () => {
  const many = (n: number): Wire[] =>
    Array.from({ length: n }, (_, index) =>
      index % 2 === 0 ? e(ref(0x400 + index), 1) : g(ref(0x400 + index), 1),
    );
  const countOf = (r: Rig, item: Wire) =>
    r.trs.store.count(
      resourceKey(item.kind === "ENTRY" ? "offering_ref" : "goods_ref", refOf(item)),
    );

  it("TC-API-004-307 a Cart of 2 and a Cart of 50 Items are each one store evaluation; every distinct resource has one counter, whatever the quantity", async () => {
    for (const n of [2, 50]) {
      const items = many(n);
      const r = rigFor(items);
      expect((await r.postCart(cart(...items))).status, String(n)).toBe(201);
      expect(r.resourceCalls(), String(n)).toHaveLength(1);
      expect(r.resourceKeys(), String(n)).toHaveLength(n);
      for (const item of items) expect(countOf(r, item), `${n} ${refOf(item)}`).toBe(1);
    }
  });

  it("TC-API-004-307 a full counter of the last Item refuses the whole Cart with 429: no counter of any Item is recorded (the first Items too), the repository and the port are not reached", async () => {
    for (const n of [2, 50]) {
      const items = many(n);
      const last = items[n - 1] as Wire;
      const r = rigFor(items, { overrides: resourceLimit(1) });
      // Fill the counter of the last Item only.
      expect((await r.postCart(cart(last), { "Idempotency-Key": SECOND_KEY })).status).toBe(201);
      r.trs.store.advance(11_000);
      const callsBefore = r.cartStore.calls.length;
      const res = await r.postCart(cart(...items));
      expect(res.status, String(n)).toBe(429);
      expect(res.headers.get("Retry-After"), String(n)).toMatch(/^[1-9]\d*$/);
      for (const item of items.slice(0, -1)) expect(countOf(r, item), `${n} first`).toBe(0);
      expect(countOf(r, last), `${n} last`).toBe(1);
      expect(r.cartStore.calls, String(n)).toHaveLength(callsBefore);
      expect(r.checkout.calls, String(n)).toHaveLength(1);
    }
  });

  it("TC-API-004-307 when several counters are full the Retry-After is the longest of them (SEC-ABU-007)", async () => {
    const items = [e(ENTRY_REF, 1), g(GOODS_REF, 1)];
    const r = rigFor(items, { overrides: resourceLimit(1) });
    expect((await r.postCart(cart(items[0] as Wire))).status).toBe(201);
    r.trs.store.advance(20_000);
    expect(
      (await r.postCart(cart(items[1] as Wire), { "Idempotency-Key": SECOND_KEY })).status,
    ).toBe(201);
    r.trs.store.advance(11_000);
    const res = await r.postCart(cart(...items), { "Idempotency-Key": "synthetic-key-0000000003" });
    expect(res.status).toBe(429);
    // The Offering counter was recorded 31 s ago (29 s left), the Goods counter 11 s ago (49 s left).
    const retryAfter = Number(res.headers.get("Retry-After"));
    expect(retryAfter).toBeGreaterThanOrEqual(48);
    expect(retryAfter).toBeLessThanOrEqual(50);
  });

  it("TC-API-004-307 the same UUID in another letter case is one resource and one counter; a 429 on it leaves the one counter at its value", async () => {
    const lettered = ref(0xabcdef);
    const r = rigFor([e(lettered, 1)], { overrides: resourceLimit(1) });
    expect((await r.postCart(cart(e(lettered, 1)))).status).toBe(201);
    r.trs.store.advance(11_000);
    const upper = await r.postCart(cart(e(lettered.toUpperCase(), 1)), {
      "Idempotency-Key": SECOND_KEY,
    });
    expect(upper.status).toBe(429);
    expect(r.resourceKeys()).toEqual([resourceKey("offering_ref", lettered)]);
  });

  it("TC-API-004-307 a 400 request leaves every counter unchanged", async () => {
    const r = rigFor(BODY.items);
    expect((await r.postCart({ ...BODY, extra: 1 })).status).toBe(400);
    expect((await r.postCart(cart(e(ENTRY_REF, 0)))).status).toBe(400);
    expect(r.resourceKeys()).toEqual([]);
    expect(r.resourceCalls()).toEqual([]);
  });

  it("TC-API-004-307 five authenticated principals repeating Carts that cannot be purchased (fifty unknown UUIDs; a quantity above the limit) leave the counters and the key space unchanged, and a legitimate purchase afterwards is not a 429", async () => {
    const shared = createTestRateLimit({ overrides: resourceLimit(3) });
    const unknown = Array.from({ length: 50 }, (_, index) =>
      index % 2 === 0 ? e(ref(0x500 + index), 1) : g(ref(0x500 + index), 1),
    );
    const rigOf = (n: number, entries: readonly string[], goods: readonly string[]) =>
      purchaseStartRig({
        rateLimit: shared.rateLimit,
        subject: `00000000-0000-4000-8000-0000000000b${n}`,
        profileRef: ref(0xc0 + n),
        eligibility: purchasable(entries, goods),
      });
    const resourceKeysOf = () =>
      shared.store.keys().filter((key) => key.includes("purchase_checkout.resource"));
    for (let n = 1; n <= 5; n += 1) {
      const r = rigOf(n, [ENTRY_REF], [GOODS_REF]);
      r.cartStore.respond(
        cartRejected({ kind: "ENTRY", targetRef: ENTRY_REF, reasons: ["NOT_PUBLIC_OR_NOT_FOUND"] }),
      );
      for (let round = 0; round < 3; round += 1) {
        // Unknown UUIDs: the pre-check finds no row, so Stage 3 is neither evaluated nor recorded.
        shared.store.advance(11_000);
        const unknownCart = await r.postCart(cart(...unknown), {
          "Idempotency-Key": `synthetic-key-${n}${round}00000000`,
        });
        expect(unknownCart.status).toBe(409);
        // A quantity above the Purchase Limit of 50: not purchasable either.
        shared.store.advance(11_000);
        const overLimit = await r.postCart(cart(e(ENTRY_REF, 51)), {
          "Idempotency-Key": `synthetic-key-${n}${round}10000000`,
        });
        expect(overLimit.status).toBe(409);
      }
      expect(r.resourceCalls()).toEqual([]);
    }
    expect(resourceKeysOf().filter((key) => shared.store.count(key) > 0)).toEqual([]);
    const legitimate = rigOf(6, [ENTRY_REF], [GOODS_REF]);
    shared.store.advance(11_000);
    expect((await legitimate.postCart(BODY)).status).toBe(201);
    expect(resourceKeysOf().filter((key) => shared.store.count(key) > 0)).toHaveLength(2);
  });

  describe("a mixed currency is a repository defect found after Stage 3 (SPEC-110 API-PUR-CART-001 Currency, Acceptance 55, TST-RLM-004 (i) (ii), plan D-9)", () => {
    const MIXED = new Error("An Order has one currency");

    it("TC-API-004-307 (i) every Item purchasable: Stage 3 was evaluated and stays recorded, then the repository's defect is 500 INTERNAL_ERROR with details null; no port call, no purchase_started record", async () => {
      const r = rigFor(BODY.items);
      r.cartStore.throws(MIXED);
      const res = await r.postCart(BODY);
      expect(res.status).toBe(500);
      expect(await errorOf(res)).toMatchObject({ code: "INTERNAL_ERROR", details: null });
      expect(r.resourceCalls()).toHaveLength(1);
      expect(r.resourceKeys()).toHaveLength(2);
      expect(r.cartStore.calls).toHaveLength(1);
      expect(r.checkout.calls).toEqual([]);
      expect(
        r.records.filter((rec) => rec.event_name === "payment.order.purchase_started"),
      ).toEqual([]);
    });

    it("TC-API-004-307 (i') the same Cart with a full resource counter is 429 and the repository is not reached (the 429 outranks the defect)", async () => {
      const r = rigFor(BODY.items, { overrides: resourceLimit(1) });
      expect((await r.postCart(cart(g()))).status).toBe(201);
      r.cartStore.throws(MIXED);
      r.trs.store.advance(11_000);
      const res = await r.postCart(BODY, { "Idempotency-Key": SECOND_KEY });
      expect(res.status).toBe(429);
      expect(r.cartStore.calls).toHaveLength(1);
    });

    it("TC-API-004-307 (ii) an Item the pre-check calls not purchasable: Stage 3 is neither evaluated nor recorded, the repository's defect is 500 (not a 409)", async () => {
      const eligibility = createRecordingPurchaseEligibilityStore({
        entries: [entryRow()],
        goods: [goodsRow({ saleControlState: "SUSPENDED" })],
        karaoke: [],
      });
      const r = purchaseStartRig({ eligibility });
      r.cartStore.throws(MIXED);
      const res = await r.postCart(BODY);
      expect(res.status).toBe(500);
      expect(await errorOf(res)).toMatchObject({ code: "INTERNAL_ERROR", details: null });
      expect(r.resourceCalls()).toEqual([]);
      expect(r.resourceKeys()).toEqual([]);
      expect(r.cartStore.calls).toHaveLength(1);
      expect(r.checkout.calls).toEqual([]);
    });
  });
});

describe("TC-OBS-PAY-006-004 API-PUR-CART-001 writes payment.order.purchase_started once per request that names an Order (OBS-PAY-006..009, SPEC-160 §25.1, §59 item 72)", () => {
  const EVENT = "payment.order.purchase_started";
  const CAUSE_KEY = expectedInput().purchaseCauseKey;
  const FOUND = (status: "replay" | "existing"): CartPurchaseStoreResult => ({
    status,
    order: orderSummary({ state: "AWAITING_PAYMENT" }),
  });
  const startedOf = (r: Rig) => r.records.filter((record) => record.event_name === EVENT);
  const completionOf = (r: Rig) =>
    r.records.find((record) => record.event_name === "http.request.completed");

  it.each([
    ["created", "CREATED", cartCreated(), 201],
    ["replay", "REPLAY", FOUND("replay"), 200],
    ["existing", "CONVERGED", FOUND("existing"), 200],
  ] as const)(
    "TC-OBS-PAY-006-004 %s: one record with the OBS-PAY-007 fields, outcome %s and operation_id API-PUR-CART-001, after the repository and before the port",
    async (_label, outcome, result, status) => {
      const r = rigFor(BODY.items);
      r.cartStore.respond(result);
      const res = await r.postCart(BODY);
      expect(res.status).toBe(status);
      const records = startedOf(r);
      expect(records).toHaveLength(1);
      const completion = completionOf(r);
      expect(records[0]).toEqual({
        timestamp: expect.any(String),
        schema_version: 1,
        service: "API",
        environment: "test",
        event_name: EVENT,
        level: "INFO",
        result: "SUCCESS",
        failure_class: "SUCCESS",
        purchase_start_outcome: outcome,
        target_type: "ORDER",
        target_ref: ORDER_REF,
        business_cause_ref: CAUSE_KEY,
        request_id: res.headers.get("X-Request-Id"),
        operation_id: "API-PUR-CART-001",
        operation_execution_id: completion?.operation_execution_id,
        actor_type: "AUTHENTICATED_USER",
        actor_ref: PROFILE_REF,
        is_retry: false,
      });
      expect(r.cartStore.calls[0]?.purchaseCauseKey).toBe(CAUSE_KEY);
      const steps = r.order.filter((step) => ["repository", `log:${EVENT}`, "port"].includes(step));
      expect(steps).toEqual(["repository", `log:${EVENT}`, "port"]);
      expect(completion?.target_ref ?? null).toBeNull();
      const others = r.records.filter((record) => record.event_name !== EVENT);
      expect(others.length).toBeGreaterThan(0);
      for (const record of others)
        expect(record, String(record.event_name)).not.toHaveProperty("purchase_start_outcome");
    },
  );

  it("TC-OBS-PAY-006-004 a Checkout port failure after the commit still has the record (424, 409, 503, 500)", async () => {
    const cases = [
      [{ kind: "failed", code: "STRIPE_TEMPORARY_FAILURE" }, 424],
      [{ kind: "failed", code: "STATE_CONFLICT" }, 409],
      [{ kind: "failed", code: "DATABASE_TEMPORARY_FAILURE" }, 503],
      [{ kind: "throw" }, 500],
    ] as const;
    for (const [script, status] of cases) {
      const r = rigFor(BODY.items);
      r.checkout.queue(script);
      const res = await r.postCart(BODY);
      expect(res.status, JSON.stringify(script)).toBe(status);
      const records = startedOf(r);
      expect(records, JSON.stringify(script)).toHaveLength(1);
      expect(records[0]?.purchase_start_outcome).toBe("CREATED");
      expect(r.order.indexOf(`log:${EVENT}`)).toBeLessThan(r.order.indexOf("port"));
    }
  });

  it.each([
    [
      "409 STATE_CONFLICT with item_failures (not established)",
      cartRejected({ kind: "GOODS", targetRef: GOODS_REF, reasons: ["SOLD_OUT"] }),
      409,
    ],
    ["409 IDEMPOTENCY_KEY_REUSED", { status: "reused" }, 409],
    ["503 DATABASE_TEMPORARY_FAILURE", { status: "unavailable" }, 503],
    ["503 commit unknown", { status: "commit_unknown" }, 503],
  ] as [string, CartPurchaseStoreResult, number][])(
    "TC-OBS-PAY-006-004 %s: no record and no port call",
    async (_label, result, status) => {
      const r = rigFor(BODY.items);
      r.cartStore.respond(result);
      expect((await r.postCart(BODY)).status).toBe(status);
      expect(startedOf(r)).toEqual([]);
      expect(r.checkout.calls).toEqual([]);
    },
  );

  it("TC-OBS-PAY-006-004 a repository defect (a mixed currency, 500) and a refused request (400) have no record", async () => {
    const thrown = rigFor(BODY.items);
    thrown.cartStore.throws(new Error("An Order has one currency"));
    expect((await thrown.postCart(BODY)).status).toBe(500);
    expect(startedOf(thrown)).toEqual([]);
    const refused = rigFor(BODY.items);
    expect((await refused.postCart(cart())).status).toBe(400);
    expect(startedOf(refused)).toEqual([]);
  });

  it("TC-OBS-PAY-006-004 a log write failure changes neither the response nor the port call (OBS-PAY-008)", async () => {
    const quiet = rigFor(BODY.items);
    const loud = rigFor(BODY.items, { logThrowsFor: EVENT });
    const expected = await quiet.postCart(BODY);
    const res = await loud.postCart(BODY);
    expect(res.status).toBe(expected.status);
    expect(((await res.json()) as { data: unknown }).data).toEqual(
      ((await expected.json()) as { data: unknown }).data,
    );
    expect(loud.order).toContain(`log-failed:${EVENT}`);
    expect(loud.checkout.calls).toEqual(quiet.checkout.calls);
    expect(startedOf(loud)).toEqual([]);
    expect(completionOf(loud)?.http_status).toBe(201);
  });

  it("TC-OBS-PAY-006-004 the record carries no Checkout URL, Session, Item, reference, quantity, amount, Idempotency-Key or digest (OBS-PAY-007)", async () => {
    const r = rigFor(BODY.items);
    expect((await r.postCart(BODY)).status).toBe(201);
    const text = JSON.stringify(startedOf(r));
    for (const marker of [
      "checkout.example.com",
      "synthetic-session",
      ENTRY_REF,
      GOODS_REF,
      KEY,
      Buffer.from(keyDigest(KEY)).toString("hex"),
      Buffer.from(requestDigest({ params: {}, query: {}, body: BODY })).toString("hex"),
      "quantity",
      "amount",
      "currency",
      "item_failures",
    ])
      expect(text, marker).not.toContain(marker);
  });

  it("TC-OBS-PAY-006-004 a Staff or Administrator Role is the resolved actor of the record, with its own Profile reference (SPEC-160 §19)", async () => {
    for (const [actorType, roles] of [
      ["STAFF", ["STAFF"]],
      ["ADMINISTRATOR", ["ADMINISTRATOR"]],
    ] as const) {
      const r = rigFor(BODY.items, {
        principal: () => ({ ...principalFor(SUBJECT, PROFILE_REF), roles: [...roles] }),
      });
      expect((await r.postCart(BODY)).status, actorType).toBe(201);
      expect(startedOf(r), actorType).toHaveLength(1);
      expect(startedOf(r)[0], actorType).toMatchObject({
        actor_type: actorType,
        actor_ref: PROFILE_REF,
      });
    }
  });

  it("TC-OBS-PAY-006-004 requests stopped before the Transaction have no record: 401, 403, 400 without an Idempotency-Key, 429 of Stage 3", async () => {
    const noToken = rigFor(BODY.items);
    expect((await noToken.postCart(BODY, { Authorization: undefined })).status).toBe(401);
    expect(startedOf(noToken)).toEqual([]);
    const unverified = rigFor(BODY.items, { principal: () => principalRow("unverified") });
    expect((await unverified.postCart(BODY)).status).toBe(403);
    expect(startedOf(unverified)).toEqual([]);
    const noKey = rigFor(BODY.items);
    expect((await noKey.postCart(BODY, { "Idempotency-Key": undefined })).status).toBe(400);
    expect(startedOf(noKey)).toEqual([]);
    const limited = rigFor(BODY.items, { overrides: resourceLimit(1) });
    expect((await limited.postCart(BODY)).status).toBe(201);
    limited.trs.store.advance(1_000);
    const res = await limited.postCart(BODY, { "Idempotency-Key": SECOND_KEY });
    expect(res.status).toBe(429);
    expect(startedOf(limited)).toHaveLength(1);
  });

  it("TC-OBS-PAY-006-004 the Entry purchase keeps its own record: operation_id API-PUR-ENTRY-001 and the Cart's route does not change it", async () => {
    const r = rigFor([e()]);
    expect((await r.post({ offering_ref: ENTRY_REF, quantity: 2 })).status).toBe(201);
    expect(startedOf(r)[0]).toMatchObject({ operation_id: "API-PUR-ENTRY-001" });
  });
});
