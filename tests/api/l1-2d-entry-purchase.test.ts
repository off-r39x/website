// PR-L1-2d C1 (TC-API-004-202 query part, TC-API-004-204, TC-API-004-205 API part, G4): HTTP contract of
// API-PUR-ENTRY-001 (POST /api/v1/self/purchases/entry, SPEC-110 API-PUR-ENTRY-001 incl. Conflict (UCR-110-016,
// Acceptance 53), §24 / §24.1, §28, §21, §29, API-IDM-011, SEC-ABU-029, SEC-API-022, plan D-2, D-4, D-7, D-8, D-9) on
// createApp with a stub Principal source, recording doubles for the Entry purchase store, the pre-check store and the
// Checkout port (AppDependencies.purchaseStart), and the in-memory rate limit. SPEC-110 §50 (UCR-110-017):
// a statement timeout (57014) of the pre-check is 503 DATABASE_TEMPORARY_FAILURE and the Transaction is not reached,
// as for API-PUR-ELG-001. Written before the route exists, so each case fails until PR-L1-2d C4. Every refusal also
// asserts that the pre-check store, the Stage 3 counter, the repository and the port were not reached (TST-GEN-002).
// The release registry is by dependency: an app with no `purchaseStart` has no Entry route (plan D-7).

import { derivePurchaseCauseKey } from "@off-r39x/application";
import { describe, expect, it } from "vitest";
import { keyDigest, requestDigest } from "../../apps/api/src/api/middleware/idempotency.ts";
import { createCounterKeyFactory } from "../../packages/security/src/index.ts";
import { BASE, OFFERING_REFS, PUBLIC_OPERATIONS } from "../harness/api/public-read.ts";
import {
  createRecordingPurchaseEligibilityStore,
  eligibilityRig,
  entryRow,
  GOODS_REF,
  KARAOKE_REF,
} from "../harness/api/purchase-eligibility.ts";
import {
  bearer,
  created,
  ENTRY_PATH,
  ENTRY_REF,
  errorOf,
  KEY,
  ORDER_REF,
  orderSummary,
  PROFILE_REF,
  type PurchaseReasonName,
  principalRow,
  purchaseStartRig,
  ref,
  rejectedFor,
  SUBJECT,
  SYNTHETIC_CHECKOUT_URL,
  SYNTHETIC_PAYMENT_DEADLINE,
  WEB,
} from "../harness/api/purchase-start-rig.ts";
import { TEST_HMAC_KEY } from "../harness/rate-limit/api.ts";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const BODY = { offering_ref: ENTRY_REF, quantity: 2 };
const SUCCESS = {
  order_ref: ORDER_REF,
  state: "AWAITING_PAYMENT",
  checkout: {
    url: SYNTHETIC_CHECKOUT_URL,
    payment_deadline: SYNTHETIC_PAYMENT_DEADLINE,
    reused: false,
  },
};
const keyFactory = createCounterKeyFactory(TEST_HMAC_KEY, 1);
const resourceKey = (offeringRef: string) =>
  keyFactory.key("purchase_checkout.resource", "resource", `offering_ref\0${offeringRef}`);

/** A complete per-class override (RATE_LIMIT_CONFIG replaces a class as a whole): Stage 3 limit only. */
const resourceLimit = (limit: number) => ({
  purchase_checkout: {
    burst_limit: 3,
    sustained_limit: 12,
    additional: { "purchase_checkout.resource": { limit, window_seconds: 60 } },
  },
});

type Rig = ReturnType<typeof purchaseStartRig>;
/** Nothing past the guard was reached: no pre-check, no Stage 3 counter, no repository, no port. */
function expectUntouched(r: Rig, label = ""): void {
  expect(r.eligibility.calls, `${label} pre-check`).toEqual([]);
  expect(r.resourceCalls(), `${label} stage 3`).toEqual([]);
  expect(r.entryStore.calls, `${label} repository`).toEqual([]);
  expect(r.checkout.calls, `${label} port`).toEqual([]);
}
// The repository contract is a 32-byte Uint8Array; the recording store copies into one, so compare the same type.
const bytes = (digest: Uint8Array): Uint8Array => Uint8Array.from(digest);
const expectedInput = (offeringRef = ENTRY_REF, quantity = 2, key = KEY) => ({
  principalProfileRef: PROFILE_REF,
  purchaseCauseKey: derivePurchaseCauseKey({
    principalProfileRef: PROFILE_REF,
    keyDigest: keyDigest(key),
    items: [{ kind: "ENTRY", ref: offeringRef, quantity }],
  }),
  items: [{ kind: "ENTRY", offeringRef, quantity }],
  idempotency: {
    operationId: "API-PUR-ENTRY-001",
    keyDigest: bytes(keyDigest(key)),
    requestDigest: bytes(
      requestDigest({
        params: {},
        query: {},
        body: { offering_ref: offeringRef, quantity },
      }),
    ),
  },
});

describe("TC-API-004-204 POST /api/v1/self/purchases/entry success (API-PUR-ENTRY-001 Success, SPEC-110 §19 / §29)", () => {
  it("TC-API-004-204 a new Order is 201 with { data: { order_ref, state, checkout }, meta: { request_id } }, X-Request-Id equal to meta.request_id, and no other field", async () => {
    const r = purchaseStartRig();
    const res = await r.post(BODY);
    expect(res.status).toBe(201);
    const body = (await res.json()) as unknown;
    expect(body).toEqual({ data: SUCCESS, meta: { request_id: res.headers.get("X-Request-Id") } });
    expect(res.headers.get("X-Request-Id")).toMatch(UUID_V4);
    expect(JSON.stringify(body)).not.toContain("purpose");
  });

  it("TC-API-004-204 the call order is pre-check, Stage 3, repository, port; the repository gets the verified Profile, one Item, the digests of the key and of the validated request, and the cause key", async () => {
    const r = purchaseStartRig();
    expect((await r.post(BODY)).status).toBe(201);
    expect(
      r.order.filter((step) =>
        ["eligibility", "store:resource", "repository", "port"].includes(step),
      ),
    ).toEqual(["eligibility", "store:resource", "repository", "port"]);
    expect(r.entryStore.calls).toEqual([expectedInput()]);
    expect(r.checkout.calls).toEqual([{ orderRef: ORDER_REF, principalProfileRef: PROFILE_REF }]);
    // The pre-check reads once, for the verified subject only, as the Operation API-PUR-ELG-001 does.
    expect(r.eligibility.calls).toEqual([
      { authSubject: SUBJECT, entryRefs: [ENTRY_REF], goodsRefs: [], karaokeRefs: [] },
    ]);
  });

  it("TC-API-004-204 Stage 3 is evaluated once, on the lower-case offering_ref, and a counter of that Offering rises by one whatever the quantity", async () => {
    const r = purchaseStartRig();
    expect((await r.post({ offering_ref: ENTRY_REF, quantity: 4 })).status).toBe(201);
    expect(r.resourceCalls()).toHaveLength(1);
    expect(r.trs.store.count(resourceKey(ENTRY_REF))).toBe(1);
    expect(r.resourceKeys()).toHaveLength(1);
  });

  it("TC-API-004-202 an upper-case offering_ref is answered as the lower-case one: the repository and Stage 3 see lower case, and the request digest is the lower-case request's", async () => {
    // A reference with the letters a-f, so that upper-casing changes it (ENTRY_REF has none).
    const lettered = ref(0xabcdef);
    expect(lettered.toUpperCase()).not.toBe(lettered);
    const r = purchaseStartRig();
    r.eligibility.set({ entries: [entryRow({ publicRef: lettered })] });
    const res = await r.post({ offering_ref: lettered.toUpperCase(), quantity: 2 });
    expect(res.status).toBe(201);
    expect(r.eligibility.calls.map((call) => call.entryRefs)).toEqual([[lettered]]);
    expect(r.entryStore.calls).toEqual([expectedInput(lettered)]);
    expect(r.trs.store.count(resourceKey(lettered))).toBe(1);
    expect(r.resourceKeys()).toEqual([resourceKey(lettered)]);
  });

  it("TC-API-004-204 a replay (the same key and request) and an existing Order are 200 with the same order_ref; the port is called again for the same Order (API-IDM-006)", async () => {
    for (const status of ["replay", "existing"] as const) {
      const r = purchaseStartRig();
      r.entryStore.respond({ status, order: orderSummary({ state: "AWAITING_PAYMENT" }) });
      const res = await r.post(BODY);
      expect(res.status, status).toBe(200);
      expect(((await res.json()) as { data: unknown }).data, status).toEqual(SUCCESS);
      expect(r.checkout.calls, status).toEqual([
        { orderRef: ORDER_REF, principalProfileRef: PROFILE_REF },
      ]);
    }
  });

  it("TC-API-004-202 the same key with another request id header or a query string is the same request: the repository gets the same digests (the query is never read, plan D-9)", async () => {
    const r = purchaseStartRig();
    expect((await r.post(BODY)).status).toBe(201);
    r.trs.store.advance(11_000);
    expect(
      (
        await r.post(
          BODY,
          { "X-Request-Id": "00000000-0000-4000-8000-0000000000e9" },
          "?price=1&x=2",
        )
      ).status,
    ).toBe(201);
    expect(r.entryStore.calls).toHaveLength(2);
    expect(r.entryStore.calls[1]).toEqual(r.entryStore.calls[0]);
  });

  it("TC-API-004-202 another Idempotency-Key is another cause key and another key digest", async () => {
    const r = purchaseStartRig();
    const other = "synthetic-key-0000000002";
    expect((await r.post(BODY)).status).toBe(201);
    expect((await r.post(BODY, { "Idempotency-Key": other })).status).toBe(201);
    expect(r.entryStore.calls).toEqual([expectedInput(), expectedInput(ENTRY_REF, 2, other)]);
    expect(r.entryStore.calls[1]?.purchaseCauseKey).not.toBe(
      r.entryStore.calls[0]?.purchaseCauseKey,
    );
  });

  it("TC-API-004-204 the completion log carries the Operation ID and the route, and no body-derived value", async () => {
    const r = purchaseStartRig();
    expect((await r.post(BODY)).status).toBe(201);
    const completion = r.records.find((record) => record.event_name === "http.request.completed");
    expect(completion).toMatchObject({
      operation_id: "API-PUR-ENTRY-001",
      http_route: ENTRY_PATH,
      http_method: "POST",
      http_status: 201,
    });
  });
});

describe("TC-API-004-204 authentication, authorization, Idempotency-Key and body come before everything else (SPEC-110 §24, §28, API-IDM-011)", () => {
  it("TC-API-004-204 no Authorization header is 401 AUTHENTICATION_REQUIRED even when the Idempotency-Key is missing too; nothing else is called", async () => {
    const r = purchaseStartRig();
    const res = await r.send(ENTRY_PATH, {
      method: "POST",
      headers: { Origin: WEB, "Content-Type": "application/json" },
      body: JSON.stringify(BODY),
    });
    expect(res.status).toBe(401);
    expect((await errorOf(res)).code).toBe("AUTHENTICATION_REQUIRED");
    expect(r.principalReads()).toBe(0);
    expectUntouched(r);
  });

  it("TC-API-004-204 an invalid token is 401 and touches nothing", async () => {
    const r = purchaseStartRig();
    const res = await r.post(BODY, { Authorization: "Bearer e30.e30.YmFk" });
    expect(res.status).toBe(401);
    expect(r.principalReads()).toBe(0);
    expectUntouched(r);
  });

  it("TC-API-004-204 an unverified Email is 403 EMAIL_VERIFICATION_REQUIRED; a Principal with no Business Profile is 403 AUTHORIZATION_DENIED (the existing behaviour, OI-7); nothing past the guard is called", async () => {
    const cases: [Parameters<typeof principalRow>[0], string][] = [
      ["unverified", "EMAIL_VERIFICATION_REQUIRED"],
      ["no_profile", "AUTHORIZATION_DENIED"],
    ];
    for (const [kind, code] of cases) {
      const r = purchaseStartRig({ principal: () => principalRow(kind) });
      const res = await r.post(BODY);
      expect(res.status, kind).toBe(403);
      expect((await errorOf(res)).code, kind).toBe(code);
      expectUntouched(r, kind);
    }
  });

  it("TC-API-004-204 an Origin that is not the configured one, or none, is 403 AUTHORIZATION_DENIED before authentication (the Operation changes state)", async () => {
    for (const origin of ["https://evil.example.com", `${WEB}/`, undefined]) {
      const r = purchaseStartRig();
      const res = await r.post(BODY, { Origin: origin });
      expect(res.status, String(origin)).toBe(403);
      expect((await errorOf(res)).code, String(origin)).toBe("AUTHORIZATION_DENIED");
      expect(r.principalReads(), String(origin)).toBe(0);
      expectUntouched(r, String(origin));
    }
  });

  it("TC-API-004-204 a missing, 15-character, 129-character or non-ASCII Idempotency-Key is 400 VALIDATION_FAILED with details null; no pre-check, no Stage 3, no repository", async () => {
    const keys: (string | undefined)[] = [
      undefined,
      "a".repeat(15),
      "a".repeat(129),
      // U+00E9 is a legal fetch ByteString (latin-1 byte 0xE9), so it reaches the API; a character above U+00FF would be
      // refused by fetch before the API runs.
      "synthetic-key-000000é1",
    ];
    for (const key of keys) {
      const r = purchaseStartRig();
      const res = await r.post(BODY, { "Idempotency-Key": key });
      expect(res.status, String(key)).toBe(400);
      expect(await errorOf(res), String(key)).toMatchObject({
        code: "VALIDATION_FAILED",
        retryable: false,
        details: null,
      });
      expectUntouched(r, String(key));
    }
  });

  it("TC-API-004-204 an invalid body is 400 and reaches neither the pre-check, Stage 3 nor the repository: an unknown field, a client price or owner, a quantity of 0, 2147483648 or a string, no offering_ref", async () => {
    const bodies: [string, unknown][] = [
      ["unknown field", { ...BODY, extra: 1 }],
      ["price", { ...BODY, unit_amount: 1 }],
      ["currency", { ...BODY, currency: "JPY" }],
      ["owner", { ...BODY, profile_ref: "00000000-0000-4000-8000-0000000000ff" }],
      ["purpose", { ...BODY, purpose: "ENTRY_TICKET_PURCHASE" }],
      ["payment result", { ...BODY, payment_status: "paid" }],
      ["quantity 0", { ...BODY, quantity: 0 }],
      ["quantity 2147483648", { ...BODY, quantity: 2147483648 }],
      ["quantity string", { ...BODY, quantity: "2" }],
      ["quantity decimal", { ...BODY, quantity: 1.5 }],
      ["no offering_ref", { quantity: 2 }],
      ["nil offering_ref", { offering_ref: "00000000-0000-0000-0000-000000000000", quantity: 1 }],
      ["items array (the Cart's shape)", { items: [BODY] }],
    ];
    for (const [label, body] of bodies) {
      const r = purchaseStartRig();
      const res = await r.post(body);
      expect(res.status, label).toBe(400);
      expect(await errorOf(res), label).toMatchObject({
        code: "VALIDATION_FAILED",
        retryable: false,
        details: null,
      });
      expectUntouched(r, label);
    }
  });

  it("TC-API-004-204 malformed JSON and duplicate keys are 400 MALFORMED_REQUEST; text/plain and no Content-Type are 415 UNSUPPORTED_MEDIA_TYPE; nothing past the guard is called", async () => {
    const malformed = [
      "{",
      '{"offering_ref":"00000000-0000-4000-8000-000000000011","offering_ref":"00000000-0000-4000-8000-000000000011","quantity":1}',
    ];
    for (const raw of malformed) {
      const r = purchaseStartRig();
      const res = await r.postRaw(raw);
      expect(res.status, raw).toBe(400);
      expect((await errorOf(res)).code, raw).toBe("MALFORMED_REQUEST");
      expectUntouched(r, raw);
    }
    for (const type of ["text/plain", undefined]) {
      const r = purchaseStartRig();
      const res = await r.postRaw(JSON.stringify(BODY), { "Content-Type": type });
      expect(res.status, String(type)).toBe(415);
      expect((await errorOf(res)).code, String(type)).toBe("UNSUPPORTED_MEDIA_TYPE");
      expectUntouched(r, String(type));
    }
  });

  it("TC-API-004-204 GET on the Entry path is 405 METHOD_NOT_ALLOWED with Allow: POST; nothing is called", async () => {
    const r = purchaseStartRig();
    const res = await r.send(ENTRY_PATH, { headers: bearer });
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("POST");
    expect((await errorOf(res)).code).toBe("METHOD_NOT_ALLOWED");
    expectUntouched(r);
  });
});

describe("TC-API-004-204 the pre-check decides only whether Stage 3 is evaluated; the answer is the Transaction's (SPEC-110 §24.1, SEC-ABU-029, API-RLC-006)", () => {
  it("TC-API-004-204 an Offering the pre-check calls not purchasable does not evaluate or record Stage 3, and the repository still decides: it creates the Order (201) when the Transaction says so", async () => {
    const eligibility = createRecordingPurchaseEligibilityStore({
      entries: [entryRow({ salesCapacity: 2, heldQuantity: 2 })],
    });
    const r = purchaseStartRig({ eligibility });
    const res = await r.post(BODY);
    expect(res.status).toBe(201);
    expect(r.eligibility.calls).toHaveLength(1);
    expect(r.resourceCalls()).toEqual([]);
    expect(r.resourceKeys()).toEqual([]);
    expect(r.entryStore.calls).toHaveLength(1);
    expect(r.checkout.calls).toHaveLength(1);
  });

  it("TC-API-004-204 a missing Offering (the pre-check finds no row) does not create a counter key, and the repository's 404 is the answer", async () => {
    const r = purchaseStartRig({
      eligibility: createRecordingPurchaseEligibilityStore({ entries: [] }),
    });
    r.entryStore.respond(rejectedFor(["NOT_PUBLIC_OR_NOT_FOUND"]));
    const res = await r.post(BODY);
    expect(res.status).toBe(404);
    expect((await errorOf(res)).code).toBe("RESOURCE_NOT_FOUND");
    expect(r.resourceCalls()).toEqual([]);
    expect(r.resourceKeys()).toEqual([]);
    expect(r.entryStore.calls).toHaveLength(1);
    expect(r.checkout.calls).toEqual([]);
  });

  it("TC-API-004-204 a purchasable Offering evaluates Stage 3 once before the repository", async () => {
    const r = purchaseStartRig();
    expect((await r.post(BODY)).status).toBe(201);
    expect(r.resourceCalls()).toHaveLength(1);
    expect(r.order.indexOf("store:resource")).toBeLessThan(r.order.indexOf("repository"));
  });

  it("TC-API-004-204 a 429 of Stage 3 carries Retry-After and RATE_LIMIT_EXCEEDED, and the repository, the port and the Order are not reached", async () => {
    const r = purchaseStartRig({ overrides: resourceLimit(1) });
    expect((await r.post(BODY)).status).toBe(201);
    r.trs.store.advance(1_000);
    const res = await r.post(BODY, { "Idempotency-Key": "synthetic-key-0000000002" });
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toMatch(/^[1-9]\d*$/);
    expect(await errorOf(res)).toMatchObject({
      code: "RATE_LIMIT_EXCEEDED",
      retryable: true,
      details: null,
    });
    expect(r.entryStore.calls).toHaveLength(1);
    expect(r.checkout.calls).toHaveLength(1);
  });

  it("TC-API-004-204 a rate limit store that cannot decide is 503 TEMPORARY_UNAVAILABLE, retryable, and nothing is created: at the start and at Stage 3", async () => {
    const down = purchaseStartRig();
    down.trs.faults.inject("FP.RATELIMIT.STORE_UNAVAILABLE");
    const first = await down.post(BODY);
    expect(first.status).toBe(503);
    expect(await errorOf(first)).toMatchObject({ code: "TEMPORARY_UNAVAILABLE", retryable: true });
    expect(down.entryStore.calls).toEqual([]);
    expect(down.checkout.calls).toEqual([]);
    const stage3 = purchaseStartRig();
    stage3.state.stage3Unavailable = true;
    const second = await stage3.post(BODY);
    expect(second.status).toBe(503);
    expect(await errorOf(second)).toMatchObject({ code: "TEMPORARY_UNAVAILABLE", retryable: true });
    expect(stage3.eligibility.calls).toHaveLength(1);
    expect(stage3.entryStore.calls).toEqual([]);
    expect(stage3.checkout.calls).toEqual([]);
  });

  it("TC-API-004-204 a pre-check that is unavailable is 503 DATABASE_TEMPORARY_FAILURE (retryable); Stage 3, the repository and the port are not reached", async () => {
    const r = purchaseStartRig();
    r.eligibility.inject("FP.DB.INSIDE_STATEMENT");
    const res = await r.post(BODY);
    expect(res.status).toBe(503);
    expect(await errorOf(res)).toMatchObject({
      code: "DATABASE_TEMPORARY_FAILURE",
      retryable: true,
      details: null,
    });
    expect(r.eligibility.calls).toHaveLength(1);
    expect(r.resourceCalls()).toEqual([]);
    expect(r.entryStore.calls).toEqual([]);
    expect(r.checkout.calls).toEqual([]);
  });

  it("TC-API-004-204 a pre-check that reaches the statement timeout (SQLSTATE 57014) is 503 DATABASE_TEMPORARY_FAILURE as for API-PUR-ELG-001 (SPEC-110 §50, UCR-110-017); the Transaction is not reached, so no Order and no replay record", async () => {
    const r = purchaseStartRig();
    r.eligibility.inject("PURCHASE.STATEMENT_TIMEOUT");
    const res = await r.post(BODY);
    const raw = await res.clone().text();
    expect(res.status).toBe(503);
    expect(await errorOf(res)).toMatchObject({
      code: "DATABASE_TEMPORARY_FAILURE",
      retryable: true,
      details: null,
    });
    expect(raw).not.toContain("57014");
    expect(r.resourceCalls()).toEqual([]);
    expect(r.entryStore.calls).toEqual([]);
    expect(r.checkout.calls).toEqual([]);
  });

  it("TC-API-004-204 a pre-check that throws another error is 500 INTERNAL_ERROR, and so is a Principal whose Profile the pre-check cannot find (a consistency defect, not 'not purchasable'); the repository is not reached", async () => {
    for (const point of ["PURCHASE.STORE_THROWS", "PURCHASE.PROFILE_MISSING"] as const) {
      const r = purchaseStartRig();
      r.eligibility.inject(point);
      const res = await r.post(BODY);
      expect(res.status, point).toBe(500);
      expect((await errorOf(res)).code, point).toBe("INTERNAL_ERROR");
      expect(r.resourceCalls(), point).toEqual([]);
      expect(r.entryStore.calls, point).toEqual([]);
      expect(r.checkout.calls, point).toEqual([]);
    }
  });
});

describe("TC-API-004-204 the Transaction's result is the answer (SPEC-110 API-PUR-ENTRY-001 Conflict, UCR-110-016, Acceptance 53, §21, §51, plan D-4)", () => {
  const REJECTIONS: [PurchaseReasonName[], number, string][] = [
    [["NOT_PUBLIC_OR_NOT_FOUND"], 404, "RESOURCE_NOT_FOUND"],
    [["SALES_NOT_STARTED"], 409, "STATE_CONFLICT"],
    [["SALES_STOPPED"], 409, "STATE_CONFLICT"],
    [["SALES_CLOSED"], 410, "BUSINESS_OPPORTUNITY_EXPIRED"],
    [["SOLD_OUT"], 409, "SOLD_OUT"],
    [["INSUFFICIENT_QUANTITY"], 409, "SOLD_OUT"],
    [["PURCHASE_LIMIT_EXCEEDED"], 409, "PURCHASE_LIMIT_EXCEEDED"],
    [["SALES_NOT_STARTED", "SOLD_OUT"], 409, "STATE_CONFLICT"],
  ];

  it("TC-API-004-204 a rejected purchase answers 404 / 409 / 410 by the first reason with details null and no item_failures; the port is not called", async () => {
    for (const [reasons, status, code] of REJECTIONS) {
      const r = purchaseStartRig();
      r.entryStore.respond(rejectedFor(reasons));
      const res = await r.post(BODY);
      const text = await res.text();
      expect(res.status, reasons.join()).toBe(status);
      const error = (
        JSON.parse(text) as { error: { code: string; retryable: boolean; details: unknown } }
      ).error;
      expect(error, reasons.join()).toMatchObject({ code, retryable: false, details: null });
      expect(text, reasons.join()).not.toContain("item_failures");
      expect(text, reasons.join()).not.toContain(ENTRY_REF);
      expect(r.checkout.calls, reasons.join()).toEqual([]);
    }
  });

  it("TC-API-004-204 a reason an Entry cannot have (a Karaoke slot, a payment window) is a defect: 500 INTERNAL_ERROR, not a guessed code", async () => {
    for (const reason of ["SLOT_UNAVAILABLE", "PAYMENT_WINDOW_TOO_SHORT"] as const) {
      const r = purchaseStartRig();
      r.entryStore.respond(rejectedFor([reason]));
      const res = await r.post(BODY);
      expect(res.status, reason).toBe(500);
      expect((await errorOf(res)).code, reason).toBe("INTERNAL_ERROR");
      expect(r.checkout.calls, reason).toEqual([]);
    }
  });

  it("TC-API-004-204 the same key with another request is 409 IDEMPOTENCY_KEY_REUSED with details null; the port is not called", async () => {
    const r = purchaseStartRig();
    r.entryStore.respond({ status: "reused" });
    const res = await r.post(BODY);
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toMatchObject({
      code: "IDEMPOTENCY_KEY_REUSED",
      retryable: false,
      details: null,
    });
    expect(r.checkout.calls).toEqual([]);
  });

  it("TC-API-004-204 unavailable and commit_unknown are 503 DATABASE_TEMPORARY_FAILURE (retryable), never sold out, not found or empty; the port is not called", async () => {
    for (const status of ["unavailable", "commit_unknown"] as const) {
      const r = purchaseStartRig();
      r.entryStore.respond({ status });
      const res = await r.post(BODY);
      expect(res.status, status).toBe(503);
      expect(await errorOf(res), status).toMatchObject({
        code: "DATABASE_TEMPORARY_FAILURE",
        retryable: true,
        details: null,
      });
      expect(r.checkout.calls, status).toEqual([]);
    }
  });

  it("TC-API-004-204 a unique violation (23505) from the repository is 500 INTERNAL_ERROR, not a 409 and not an existing Order (plan D-3), and its text is not in the response", async () => {
    const r = purchaseStartRig();
    r.entryStore.throws(
      Object.assign(new Error("synthetic unique violation 23505"), { code: "23505" }),
    );
    const res = await r.post(BODY);
    const text = await res.text();
    expect(res.status).toBe(500);
    expect(JSON.parse(text).error.code).toBe("INTERNAL_ERROR");
    expect(text).not.toContain("23505");
    expect(r.checkout.calls).toEqual([]);
  });

  it("TC-API-004-204 a failed Checkout keeps the Order: STRIPE_TEMPORARY_FAILURE is 424 retryable with details null; the same key then converges on the same Order (200) and the port is called again", async () => {
    const r = purchaseStartRig();
    r.entryStore.queue(created(), { status: "replay", order: orderSummary() });
    r.checkout.queue({ kind: "failed", code: "STRIPE_TEMPORARY_FAILURE" }, { kind: "active" });
    const first = await r.post(BODY);
    expect(first.status).toBe(424);
    expect(await errorOf(first)).toMatchObject({
      code: "STRIPE_TEMPORARY_FAILURE",
      retryable: true,
      details: null,
    });
    r.trs.store.advance(11_000);
    const second = await r.post(BODY);
    expect(second.status).toBe(200);
    expect(((await second.json()) as { data: { order_ref: string } }).data.order_ref).toBe(
      ORDER_REF,
    );
    expect(r.entryStore.calls.map((call) => call.purchaseCauseKey)).toEqual([
      expectedInput().purchaseCauseKey,
      expectedInput().purchaseCauseKey,
    ]);
    expect(r.checkout.calls.map((call) => call.orderRef)).toEqual([ORDER_REF, ORDER_REF]);
  });

  it("TC-API-004-204 the port's other failures: STATE_CONFLICT is 409 (a terminal Order), CONSISTENCY_REVIEW_REQUIRED is 409, DATABASE_TEMPORARY_FAILURE is 503; details null", async () => {
    const cases: [string, number, boolean][] = [
      ["STATE_CONFLICT", 409, false],
      ["CONSISTENCY_REVIEW_REQUIRED", 409, false],
      ["DATABASE_TEMPORARY_FAILURE", 503, true],
    ];
    for (const [code, status, retryable] of cases) {
      const r = purchaseStartRig();
      r.checkout.queue({ kind: "failed", code: code as never });
      const res = await r.post(BODY);
      expect(res.status, code).toBe(status);
      expect(await errorOf(res), code).toMatchObject({ code, retryable, details: null });
    }
  });

  it("TC-API-004-204 a port that throws is 500 INTERNAL_ERROR; the repository was reached once, so the Order stays", async () => {
    const r = purchaseStartRig();
    r.checkout.queue({ kind: "throw" });
    const res = await r.post(BODY);
    expect(res.status).toBe(500);
    expect((await errorOf(res)).code).toBe("INTERNAL_ERROR");
    expect(r.entryStore.calls).toHaveLength(1);
  });

  it("TC-API-004-204 a data of the port that breaks the response contract (an http URL) is not sent: 500 and no URL in the body", async () => {
    const r = purchaseStartRig();
    r.checkout.queue({ kind: "active", checkout: { url: "http://checkout.example.com/x" } });
    const res = await r.post(BODY);
    const text = await res.text();
    expect(res.status).toBe(500);
    expect(text).not.toContain("checkout.example.com");
  });
});

describe("TC-API-004-204 Cache-Control and request identity (SPEC-110 §19, §21, SEC-API-022)", () => {
  it("TC-API-004-204 every response of the Operation is Cache-Control: no-store (not private), and carries X-Request-Id equal to the error's request_id", async () => {
    const cases: [string, () => Promise<Response>][] = [
      ["201", () => purchaseStartRig().post(BODY)],
      ["400", () => purchaseStartRig().post({ ...BODY, extra: 1 })],
      ["401", () => purchaseStartRig().post(BODY, { Authorization: "Bearer e30.e30.YmFk" })],
      ["403", () => purchaseStartRig({ principal: () => principalRow("unverified") }).post(BODY)],
      ["415", () => purchaseStartRig().postRaw("{}", { "Content-Type": "text/plain" })],
      [
        "409",
        () => {
          const r = purchaseStartRig();
          r.entryStore.respond(rejectedFor(["SOLD_OUT"]));
          return r.post(BODY);
        },
      ],
      [
        "503",
        () => {
          const r = purchaseStartRig();
          r.entryStore.respond({ status: "unavailable" });
          return r.post(BODY);
        },
      ],
      [
        "500",
        () => {
          const r = purchaseStartRig();
          r.checkout.queue({ kind: "throw" });
          return r.post(BODY);
        },
      ],
    ];
    for (const [label, run] of cases) {
      const res = await run();
      expect(res.headers.get("Cache-Control"), label).toBe("no-store");
      expect(res.headers.get("X-Request-Id"), label).toMatch(UUID_V4);
      const body = (await res.json()) as { meta?: { request_id: string } };
      if (body.meta) expect(body.meta.request_id, label).toBe(res.headers.get("X-Request-Id"));
    }
  });
});

describe("TC-API-004-205 the Entry route is registered by the dependency alone (plan D-7, API-RLC-001, DEV-RLM-005, API-PUR-ELG-001 UCR-110-004, ACC-GEN-029)", () => {
  const routesOf = (app: { routes: { method: string; path: string }[] }) =>
    app.routes.map(({ method, path }) => [method, path]);
  const gate = { Origin: WEB, "Content-Type": "application/json" };

  it("TC-API-004-205 an app with no purchaseStart dependency has the same mounted routes as before, and POST and GET on the Entry path are 404 RESOURCE_NOT_FOUND with nothing called (even with a valid token, Origin and key)", async () => {
    const r = purchaseStartRig({ omitPurchaseStart: true });
    expect(routesOf(r.app)).toEqual(routesOf(eligibilityRig().app));
    expect(routesOf(r.app).some(([, path]) => path === ENTRY_PATH)).toBe(false);
    const post = await r.post(BODY);
    expect(post.status).toBe(404);
    expect((await errorOf(post)).code).toBe("RESOURCE_NOT_FOUND");
    const get = await r.send(ENTRY_PATH, { headers: { ...bearer, ...gate } });
    expect(get.status).toBe(404);
    expectUntouched(r);
  });

  it("TC-API-004-205 an app with the purchaseStart dependency has the same routes plus the four entries of the Entry route, of the Cart route and of the Checkout route (guard, body, admission, handler each)", () => {
    const base = routesOf(purchaseStartRig({ omitPurchaseStart: true }).app);
    const withEntry = routesOf(purchaseStartRig().app);
    const cartPath = "/api/v1/self/purchases/cart";
    const checkoutPath = "/api/v1/self/orders/:order_ref/checkout";
    // API-CHK-001 is mounted with the purchaseStart dependency, as its continuation port is part of it (plan Q4 = A, v1.2).
    for (const path of [ENTRY_PATH, cartPath, checkoutPath])
      expect(
        withEntry.filter(([, p]) => p === path),
        path,
      ).toEqual([
        ["POST", path],
        ["POST", path],
        ["POST", path],
        ["POST", path],
      ]);
    expect(
      withEntry.filter(
        ([, path]) => path !== ENTRY_PATH && path !== cartPath && path !== checkoutPath,
      ),
    ).toEqual(base);
    // No other purchase start path appears: the Goods and Karaoke starts are not mounted in this release.
    for (const path of ["goods", "karaoke"])
      expect(
        withEntry.some(([, p]) => p === `/api/v1/self/purchases/${path}`),
        path,
      ).toBe(false);
  });

  it("TC-API-004-205 without the dependency API-PUR-ELG-001 and API-PUB-005 keep every Entry target SALES_STOPPED (the sale is stopped while no purchase can start)", async () => {
    const r = purchaseStartRig({ omitPurchaseStart: true });
    const elg = await r.send("/api/v1/self/purchases/eligibility", {
      method: "POST",
      headers: { ...bearer, ...gate },
      body: JSON.stringify({
        items: [{ kind: "ENTRY", target_ref: ENTRY_REF, requested_quantity: 1 }],
      }),
    });
    expect(elg.status).toBe(200);
    expect(((await elg.json()) as { data: { items: unknown[] } }).data.items).toEqual([
      {
        kind: "ENTRY",
        target_ref: ENTRY_REF,
        purchasable: false,
        reasons: ["SALES_STOPPED"],
        max_purchasable_quantity: 0,
      },
    ]);
    const pub = await r.send(PUBLIC_OPERATIONS[4].path);
    const items = (
      (await pub.json()) as { data: { items: { unavailable_reason: string | null }[] } }
    ).data.items;
    expect(items.map((item) => item.unavailable_reason)).toEqual([
      "SALES_NOT_STARTED",
      "SALES_CLOSED",
      "SALES_STOPPED",
      "SALES_STOPPED",
      "SALES_STOPPED",
    ]);
  });

  it("TC-API-004-205 with the dependency API-PUR-ELG-001 follows the sale conditions for ENTRY (purchasable, a maximum above 0) and for GOODS (the Cart route is mounted, UCR-110-004) while KARAOKE stays SALES_STOPPED", async () => {
    const r = purchaseStartRig();
    const elg = await r.send("/api/v1/self/purchases/eligibility", {
      method: "POST",
      headers: { ...bearer, ...gate },
      body: JSON.stringify({
        items: [
          { kind: "ENTRY", target_ref: ENTRY_REF, requested_quantity: 1 },
          { kind: "GOODS", target_ref: GOODS_REF, requested_quantity: 1 },
          { kind: "KARAOKE", target_ref: KARAOKE_REF, requested_quantity: 1 },
        ],
      }),
    });
    expect(elg.status).toBe(200);
    const items = ((await elg.json()) as { data: { items: Record<string, unknown>[] } }).data.items;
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
      reasons: expect.arrayContaining(["SALES_STOPPED"]),
      max_purchasable_quantity: 0,
    });
  });

  it("TC-API-004-205 with the dependency API-PUB-005 follows the sale conditions for ENTRY (in period AVAILABLE; SUSPENDED SALES_STOPPED; no capacity SOLD_OUT; the period reasons first) and the Goods list follows the sale conditions too (the Cart route is mounted, UCR-110-004)", async () => {
    const r = purchaseStartRig();
    const pub = await r.send(PUBLIC_OPERATIONS[4].path);
    const items = (
      (await pub.json()) as {
        data: {
          items: {
            offering_ref: string;
            availability: string;
            unavailable_reason: string | null;
          }[];
        };
      }
    ).data.items;
    expect(
      items.map((item) => [item.offering_ref, item.availability, item.unavailable_reason]),
    ).toEqual([
      [OFFERING_REFS[0], "UNAVAILABLE", "SALES_NOT_STARTED"],
      [OFFERING_REFS[1], "UNAVAILABLE", "SALES_CLOSED"],
      [OFFERING_REFS[2], "AVAILABLE", null],
      [OFFERING_REFS[3], "UNAVAILABLE", "SALES_STOPPED"],
      [OFFERING_REFS[4], "UNAVAILABLE", "SOLD_OUT"],
    ]);
    const goods = await r.send(`${BASE}/goods`);
    const goodsItems = (
      (await goods.json()) as {
        data: { items: { unavailable_reason: string | null }[] };
      }
    ).data.items;
    expect(goodsItems.map((item) => item.unavailable_reason)).toEqual([
      "SALES_NOT_STARTED",
      "SALES_CLOSED",
      "SALES_STOPPED",
      null,
      "SOLD_OUT",
    ]);
  });

  it("TC-API-004-205 the mounted route is classified purchase_checkout (its Stage 3 counter is the class's resource rule) and the Origin check of the other state-changing Operations is unchanged", async () => {
    const r = purchaseStartRig();
    expect((await r.post(BODY)).status).toBe(201);
    expect(r.trs.store.keys().some((key) => key.includes("purchase_checkout.resource"))).toBe(true);
    // The Origin of the other state-changing Operations is still checked (the registry did not widen the read-only POST list).
    const unrelated = await purchaseStartRig().send("/api/v1/self/profile/provision", {
      method: "POST",
      headers: { ...bearer, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(unrelated.status).toBe(403);
  });

  it("TC-API-004-205 no purchase route other than the Entry route and the eligibility read is reachable: the Goods and Karaoke starts are 404 (the Cart start is TC-API-004-305)", async () => {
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
