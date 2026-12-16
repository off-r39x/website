import { describe, expect, it } from "vitest";
import { LOGGED_ROUTE_TEMPLATES, releaseRouteRegistry } from "../../apps/api/src/api/routes.ts";
import {
  ATTEMPT_KEY,
  ATTEMPT_REF,
  activeResult,
  bodyText,
  boundResult,
  CALL_DEADLINE_MS,
  type CheckoutRig,
  checkoutBody,
  checkoutRig,
  dataOf,
  errorOf,
  expectedClaim,
  expectedIdempotency,
  failedCreation,
  foundSession,
  KEY,
  MISSING_ORDER_REF,
  ORDER_REF,
  OTHER_KEY,
  OTHER_ORDER_REF,
  ownedKaraokeOrder,
  ownedOrder,
  PROFILE_REF,
  principalRow,
  returnUrlOf,
  SESSION_ID,
  SYNTHETIC_CHECKOUT_URL,
  SYNTHETIC_PAYMENT_DEADLINE,
  snapshotOf,
  startResult,
  succeeded,
  URL_RETURN_DEADLINE_MS,
  WEB,
} from "../harness/api/checkout-continuation-rig.ts";
import { ENTRY_REF } from "../harness/api/purchase-eligibility.ts";

// PR-L1-3c C1-b (no database): the HTTP contract of API-CHK-001 (POST /api/v1/self/orders/{order_ref}/checkout, SPEC-110 §29,
// §18.1, §24.1, §61 Acceptance 10, 11, 46, 47, 51) and of the Checkout activator of a purchase start (SPEC-110 §28), on
// createApp with a stub Principal source, the PRODUCTION service (apps/api/src/api/services/checkout-activation.ts) over a
// recording double of the 3b repository (prepare / record / bind scripted with the real result types), a recording NOOP
// record, scripted Stripe creator and lookup ports, one fake monotonic clock shared by all of them, and the in-memory rate
// limit (tests/harness/api/checkout-continuation-rig.ts). The real-PostgreSQL proof is tests/db/l1-3c-checkout-api*.test.ts;
// this file fixes what the route and the service decide from what each dependency reports, and that they never reach a
// dependency that the table forbids (TST-GEN-002).
// Decisions of the user (G-a 2026-12-15): Q2 = A (a re-used Checkout's URL is a read-only Stripe retrieve), Q3 = the
// recommended answers, superseded by UCR-110-023 (SPEC-110 v2.24.0, specification PR not merged yet), Q4 = A (the route follows `purchaseStart`). Q3 is NOT in the specification text yet (the UCR is a
// separate specification PR): the cases of that branch say "UCR-110-023" in their title; the other cases
// follow SPEC-110 §29 as written. Written before the route and the service exist: the service module is missing, so every case
// that builds the rig fails until C4. Synthetic data only.

const EVENT_UNKNOWN = "reliability.unknown_result.opened";
const NOT_FOUND = "RESOURCE_NOT_FOUND";

/** A response must not carry a Checkout URL or a Session ID or an Attempt or a Stripe key anywhere. */
async function expectNoSecrets(res: Response) {
  const text = await bodyText(res);
  for (const forbidden of [
    "checkout.example.com",
    SESSION_ID,
    ATTEMPT_REF,
    "r39x-checkout-",
    "cs_",
  ])
    expect(text, forbidden).not.toContain(forbidden);
}
/** Neither a Provider port nor a store function that writes was reached. */
function expectNothingReached(r: CheckoutRig) {
  expect(r.attempts.prepare.calls).toHaveLength(0);
  expect(r.attempts.record.calls).toHaveLength(0);
  expect(r.attempts.bind.calls).toHaveLength(0);
  expect(r.noop.record.calls).toHaveLength(0);
  expect(r.creator.create.calls).toHaveLength(0);
  expect(r.lookup.lookups.calls).toHaveLength(0);
}
const indexOf = (names: string[], name: string, from = 0) => names.indexOf(name, from);

describe("TC-API-001-301 API-CHK-001 is mounted with the purchase start dependency and only then (SPEC-110 §29, §56.1, API-RLC-006, DEV-RLM-005, plan Q4 = A)", () => {
  it("TC-API-001-301 POST /api/v1/self/orders/{order_ref}/checkout is served (200) when the app has a purchaseStart dependency; Stage 3 is the purchase_checkout class on order_ref", async () => {
    const r = await checkoutRig();
    const res = await r.post(ORDER_REF);
    expect(res.status).toBe(200);
    expect(r.resourceCalls()).toHaveLength(1);
    expect(r.resourceKeys()).toHaveLength(1);
  });

  it("TC-API-001-301 without a purchaseStart dependency the path is not in the registry: 404, and nothing is called", async () => {
    const r = await checkoutRig({ omitPurchaseStart: true });
    const res = await r.post(ORDER_REF);
    expect(res.status).toBe(404);
    expectNothingReached(r);
  });

  it("TC-API-001-301 GET (and PUT) on the path is 405 METHOD_NOT_ALLOWED with Allow: POST; nothing is called", async () => {
    const r = await checkoutRig();
    for (const method of ["GET", "PUT"]) {
      const res = await r.send(`/api/v1/self/orders/${ORDER_REF}/checkout`, {
        method,
        // A state-changing method needs the Origin first (SPEC-140 section 29.2): with it, the method is what is refused.
        headers: { Authorization: "Bearer e30.e30.c2ln", Origin: WEB },
      });
      expect(res.status, method).toBe(405);
      expect(res.headers.get("Allow"), method).toBe("POST");
    }
    expectNothingReached(r);
  });

  it("TC-API-001-301 the route template is a bounded log template and the release registry holds the Operation exactly once with the Entry route (purchase_checkout, order_ref)", () => {
    const template = "/api/v1/self/orders/:order_ref/checkout";
    expect(LOGGED_ROUTE_TEMPLATES.has(template)).toBe(true);
    const registry = releaseRouteRegistry({ entryPurchase: true, cartPurchase: true });
    expect(registry.filter((route) => route.operationId === "API-CHK-001")).toEqual([
      {
        method: "POST",
        path: template,
        operationId: "API-CHK-001",
        rateLimitClass: "purchase_checkout",
        resourceReferences: ["order_ref"],
      },
    ]);
  });
});

describe("TC-API-003-210 an Order that is not the caller's is a 404 before Stage 3, before the key and before any dependency (API-RLC-006, PAY-AZ-002, PAY-AZ-004, PAY-AZ-005, SPEC-110 §24, §24.1)", () => {
  it("TC-API-003-210 a missing Order and another Profile's Order give the same 404 RESOURCE_NOT_FOUND; Stage 3 is neither evaluated nor written; no store or port is reached", async () => {
    const r = await checkoutRig({
      orders: [
        ownedOrder(ORDER_REF, PROFILE_REF),
        ownedOrder(OTHER_ORDER_REF, "00000000-0000-4000-8000-0000000000aa"),
      ],
    });
    const missing = await r.post(MISSING_ORDER_REF);
    const foreign = await r.post(OTHER_ORDER_REF);
    expect(missing.status).toBe(404);
    expect(foreign.status).toBe(404);
    const [a, b] = [await errorOf(missing), await errorOf(foreign)];
    expect(a.code).toBe(NOT_FOUND);
    // The two answers are the same apart from the per-request id (message, code, retryable and details are equal).
    expect({ ...b, request_id: undefined }).toEqual({ ...a, request_id: undefined });
    expect(r.resourceCalls()).toHaveLength(0);
    expect(r.resourceKeys()).toHaveLength(0);
    expectNothingReached(r);
    // The owner read ran (with the Principal's Profile, never a client value) and it came before the key and Stage 3.
    expect(r.ownerStore.calls).toEqual([
      { profileRef: PROFILE_REF, orderRef: MISSING_ORDER_REF },
      { profileRef: PROFILE_REF, orderRef: OTHER_ORDER_REF },
    ]);
  });

  it("TC-API-003-210 a 404 does not need a valid key: a missing key on a missing Order is still 404 (the key is checked after the owner-safe read)", async () => {
    const r = await checkoutRig();
    const res = await r.post(MISSING_ORDER_REF, { "Idempotency-Key": undefined });
    expect(res.status).toBe(404);
    expect(r.resourceCalls()).toHaveLength(0);
  });

  it("TC-API-003-210 an order_ref that is not a UUID is 400 VALIDATION_FAILED before the owner read; an upper-case UUID is the same Order (lower-cased) and its claim is the lower-case digest", async () => {
    const r = await checkoutRig();
    const bad = await r.post("not-a-uuid");
    expect(bad.status).toBe(400);
    expect((await errorOf(bad)).code).toBe("VALIDATION_FAILED");
    expect(r.ownerStore.calls).toHaveLength(0);
    expectNothingReached(r);
    const upper = await r.post(ORDER_REF.toUpperCase());
    expect(upper.status).toBe(200);
    expect(r.attempts.prepare.calls[0]?.orderRef).toBe(ORDER_REF);
    expect(r.attempts.prepare.calls[0]?.idempotency).toEqual(expectedIdempotency(ORDER_REF));
  });

  it("TC-API-003-210 the owner read being unavailable is 503 and nothing else is reached; a Karaoke Order is 500 INTERNAL_ERROR with no write and no Provider call (plan Q9)", async () => {
    const down = await checkoutRig();
    down.ownerStore.inject("FP.DB.INSIDE_STATEMENT");
    const unavailable = await down.post(ORDER_REF);
    expect(unavailable.status).toBe(503);
    expect(down.resourceCalls()).toHaveLength(0);
    expectNothingReached(down);

    const karaoke = await checkoutRig({ orders: [ownedKaraokeOrder(ORDER_REF, PROFILE_REF)] });
    const res = await karaoke.post(ORDER_REF);
    expect(res.status).toBe(500);
    expect((await errorOf(res)).code).toBe("INTERNAL_ERROR");
    expectNothingReached(karaoke);
  });
});

describe("TC-API-IDM-011-301 the Idempotency-Key is checked after authentication, authorization and the owner-safe read, and before any record or Provider call (API-IDM-011, SPEC-110 §29, §61 Acceptance 47)", () => {
  it.each([
    ["a missing key", undefined],
    ["an empty key", ""],
    ["a 15-character key", "x".repeat(15)],
    ["a 129-character key", "x".repeat(129)],
    ["a key with a control character", "synthetic-key-\u0007000001"],
  ])(
    "TC-API-IDM-011-301 %s is 400 VALIDATION_FAILED (details null); Stage 3 and prepare are not reached",
    async (_name, key) => {
      const r = await checkoutRig();
      const res = await r.post(ORDER_REF, { "Idempotency-Key": key });
      expect(res.status).toBe(400);
      const error = await errorOf(res);
      expect(error.code).toBe("VALIDATION_FAILED");
      expect(error.details).toBeNull();
      expect(r.resourceCalls()).toHaveLength(0);
      expectNothingReached(r);
    },
  );

  it("TC-API-IDM-011-301 a printable ASCII key (0x20-0x7E, 16-128 characters) is valid whatever it contains, a space included: it is not a 400 (SPEC-110 section 61 Acceptance 47)", async () => {
    for (const key of [
      "synthetic key 0000001",
      "x".repeat(16),
      "x".repeat(128),
      "~!@#$%^&*()_+ 123",
    ]) {
      const r = await checkoutRig();
      const res = await r.post(ORDER_REF, { "Idempotency-Key": key });
      expect(res.status, key).toBe(200);
      expect(r.attempts.prepare.calls, key).toHaveLength(1);
    }
  });

  it("TC-API-IDM-011-301 authentication and authorization come first (each with a missing key): no token 401, a bad token 401, an unverified Email 403 EMAIL_VERIFICATION_REQUIRED, no Profile 403; nothing is reached", async () => {
    const noKey = { "Idempotency-Key": undefined };
    const cases: [string, () => Promise<{ r: CheckoutRig; res: Response }>, number, string?][] = [
      [
        "no token",
        async () => {
          const r = await checkoutRig();
          return { r, res: await r.post(ORDER_REF, { ...noKey, Authorization: undefined }) };
        },
        401,
      ],
      [
        "bad token",
        async () => {
          const r = await checkoutRig();
          return {
            r,
            res: await r.post(ORDER_REF, { ...noKey, Authorization: "Bearer e30.e30.YmFk" }),
          };
        },
        401,
      ],
      [
        "unverified Email",
        async () => {
          const r = await checkoutRig({ principal: () => principalRow("unverified") });
          return { r, res: await r.post(ORDER_REF, noKey) };
        },
        403,
        "EMAIL_VERIFICATION_REQUIRED",
      ],
      [
        "no Business Profile",
        async () => {
          const r = await checkoutRig({ principal: () => principalRow("no_profile") });
          return { r, res: await r.post(ORDER_REF, noKey) };
        },
        403,
      ],
    ];
    for (const [name, run, status, code] of cases) {
      const { r, res } = await run();
      expect(res.status, name).toBe(status);
      if (code) expect((await errorOf(res)).code, name).toBe(code);
      expect(r.ownerStore.calls, name).toHaveLength(0);
      expectNothingReached(r);
    }
  });

  it("TC-API-IDM-011-301 a body that is not {} is 400 (strict): a field, an array, a string, a non-JSON body; and a query string is not read", async () => {
    for (const body of [{ amount: 1 }, { order_ref: ORDER_REF }, [], "x"]) {
      const r = await checkoutRig();
      const res = await r.post(ORDER_REF, {}, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expectNothingReached(r);
    }
    const r = await checkoutRig();
    const raw = await r.postRaw(ORDER_REF, "{not json");
    expect(raw.status).toBe(400);
    expectNothingReached(r);
  });
});

describe("TC-PAY-CHK-001-301 the first start: prepare, then one Stripe call outside the transaction, then bind, then 200 (PAY-CHK-001, PAY-CHK-002, REL-PAY-001, PAY-BRW-001, SPEC-110 §29 steps 4-12)", () => {
  it("TC-PAY-CHK-001-301 created: the creator gets the snapshot unchanged plus the return URLs and the call deadline; bind gets the Session; 200 {order_ref, state, checkout{url, payment_deadline, reused:false}} and nothing else", async () => {
    const r = await checkoutRig();
    const res = await r.post(ORDER_REF);
    expect(res.status).toBe(200);
    const text = await bodyText(res);
    expect(await dataOf(res)).toEqual(checkoutBody(ORDER_REF, false));
    expect(r.attempts.prepare.calls).toEqual([
      {
        orderRef: ORDER_REF,
        principalProfileRef: PROFILE_REF,
        idempotency: expectedIdempotency(ORDER_REF),
      },
    ]);
    expect(r.creator.create.calls).toEqual([
      {
        request: {
          ...snapshotOf(),
          successUrl: returnUrlOf(ORDER_REF),
          cancelUrl: returnUrlOf(ORDER_REF),
        },
        deadlineAt: CALL_DEADLINE_MS,
      },
    ]);
    expect(r.attempts.bind.calls).toEqual([
      {
        orderRef: ORDER_REF,
        attemptRef: ATTEMPT_REF,
        session: {
          sessionId: SESSION_ID,
          createdAt: 1_899_999_000,
          expiresAt: 1_900_000_000,
          amountTotal: 6000,
          currency: "JPY",
        },
      },
    ]);
    expect(r.attempts.record.calls).toHaveLength(0);
    expect(r.noop.record.calls).toHaveLength(0);
    expect(r.lookup.lookups.calls).toHaveLength(0);
    for (const forbidden of [SESSION_ID, ATTEMPT_REF, ATTEMPT_KEY, "r39x-checkout-", "cs_"])
      expect(text, forbidden).not.toContain(forbidden);
  });

  it("TC-PAY-CHK-001-301 the order of the calls: owner read, Stage 3, prepare resolves, the creator is called, it resolves, bind; the creator is never called before prepare has resolved", async () => {
    const r = await checkoutRig();
    r.attempts.prepare.queue(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      // Transaction A has committed (the double resolved) only now: the Provider has not been asked yet (REL-PAY-001).
      expect(r.creator.create.calls).toHaveLength(0);
      return startResult();
    });
    const res = await r.post(ORDER_REF);
    expect(res.status).toBe(200);
    const names = r.trace;
    const at = (name: string) => indexOf(names, name);
    expect(at("owner-read")).toBeGreaterThan(-1);
    expect(at("store:resource")).toBeGreaterThan(at("owner-read"));
    expect(at("prepare")).toBeGreaterThan(at("store:resource"));
    expect(at("creator")).toBeGreaterThan(at("prepare:resolved"));
    expect(at("bind")).toBeGreaterThan(at("creator:resolved"));
    expect(names.filter((name) => name === "creator")).toHaveLength(1);
  });

  it("TC-PAY-CHK-001-301 resumed and new_attempt start the Provider call too, with the Attempt the repository named", async () => {
    for (const mode of ["resumed", "new_attempt"] as const) {
      const r = await checkoutRig();
      r.attempts.prepare.respond(startResult(mode));
      const res = await r.post(ORDER_REF);
      expect(res.status, mode).toBe(200);
      expect(r.creator.create.calls, mode).toHaveLength(1);
      expect(r.attempts.bind.calls[0]?.attemptRef, mode).toBe(ATTEMPT_REF);
    }
  });

  it("TC-PAY-CHK-001-301 a bind that answers already_bound is 200 with reused:true (plan Q7: the binding existed before this request's transaction B)", async () => {
    const r = await checkoutRig();
    r.attempts.bind.respond({
      status: "already_bound",
      orderRef: ORDER_REF,
      paymentDeadline: SYNTHETIC_PAYMENT_DEADLINE,
      urlReturnDeadlineMs: URL_RETURN_DEADLINE_MS,
    });
    const res = await r.post(ORDER_REF);
    expect(res.status).toBe(200);
    expect((await dataOf(res)).checkout).toMatchObject({ reused: true });
  });

  it("TC-PAY-CHK-001-301 the answer's Cache-Control is the no-store default of the purchase Operations and the body has no other key", async () => {
    const r = await checkoutRig();
    const res = await r.post(ORDER_REF);
    expect(res.headers.get("Cache-Control")).toMatch(/no-store/);
    const body = (await res.json()) as {
      data: Record<string, unknown>;
      meta: Record<string, unknown>;
    };
    expect(Object.keys(body).sort()).toEqual(["data", "meta"]);
    expect(Object.keys(body.data).sort()).toEqual(["checkout", "order_ref", "state"]);
    expect(Object.keys(body.data.checkout as object).sort()).toEqual([
      "payment_deadline",
      "reused",
      "url",
    ]);
  });
});

describe("TC-PAY-CHK-012-301 an Active Checkout that is usable is re-used: its URL is read back from Stripe (read-only), the NOOP record is written, 200 reused:true (PAY-CHK-012, API-IDM-004, SPEC-110 §29 step 3, plan Q2 = A, Q8)", () => {
  const REUSED_URL = "https://checkout.example.com/c/pay/reused-session";
  it("TC-PAY-CHK-012-301 active and usable: one lookup of the bound Session, one NOOP record for the claim (lookup before the record), 200 with the retrieved URL and reused:true; no creator, no bind, no record of an Attempt", async () => {
    const r = await checkoutRig();
    r.attempts.prepare.respond(activeResult());
    r.lookup.lookups.respond(foundSession({ url: REUSED_URL }));
    const res = await r.post(ORDER_REF);
    expect(res.status).toBe(200);
    expect(await dataOf(res)).toEqual(
      checkoutBody(ORDER_REF, true, SYNTHETIC_PAYMENT_DEADLINE, REUSED_URL),
    );
    expect(r.lookup.lookups.calls).toEqual([SESSION_ID]);
    expect(r.noop.record.calls).toEqual([{ claim: expectedClaim(ORDER_REF), orderRef: ORDER_REF }]);
    expect(r.creator.create.calls).toHaveLength(0);
    expect(r.attempts.bind.calls).toHaveLength(0);
    expect(r.attempts.record.calls).toHaveLength(0);
    expect(indexOf(r.trace, "noop")).toBeGreaterThan(indexOf(r.trace, "lookup:resolved"));
    // The prepare of an active Checkout does not write the record: the record is the NOOP's (API-IDM-004).
    expect(r.attempts.prepare.calls).toHaveLength(1);
  });

  it("TC-PAY-CHK-012-301 a replayed NOOP record (the same key sent again) is 200 as well", async () => {
    const r = await checkoutRig();
    r.attempts.prepare.respond(activeResult());
    r.noop.record.respond({ status: "replay", result: null });
    const res = await r.post(ORDER_REF);
    expect(res.status).toBe(200);
    expect((await dataOf(res)).checkout).toMatchObject({ reused: true });
  });
});

describe("TC-PAY-CHK-012-302 what is not a usable Active Checkout, and what stops the re-use (PAY-CHK-012, SPEC-110 §29 steps 2-3, API-IDM-004)", () => {
  it("TC-PAY-CHK-012-302 active and not usable (Payment Deadline passed) is 409 STATE_CONFLICT with details null; no lookup, no record, no creator", async () => {
    const r = await checkoutRig();
    r.attempts.prepare.respond(activeResult({ usable: false }));
    const res = await r.post(ORDER_REF);
    expect(res.status).toBe(409);
    const error = await errorOf(res);
    expect(error.code).toBe("STATE_CONFLICT");
    expect(error.details).toBeNull();
    expect(r.lookup.lookups.calls).toHaveLength(0);
    expect(r.noop.record.calls).toHaveLength(0);
    expect(r.creator.create.calls).toHaveLength(0);
    await expectNoSecrets(res);
  });

  it("TC-PAY-CHK-012-302 a terminal or otherwise non-continuable Order (state_conflict, not_activatable) is 409 STATE_CONFLICT with details null and nothing is called (not_activatable is the UCR-110-023 answer)", async () => {
    for (const result of [
      { status: "state_conflict", state: "CONFIRMED" },
      { status: "state_conflict", state: "CANCELED" },
      { status: "state_conflict", state: "REVIEW_REQUIRED" },
      { status: "not_activatable", reason: "RESOURCES_NOT_HELD" },
      { status: "not_activatable", reason: "SALES_RULE" },
    ] as const) {
      const r = await checkoutRig();
      r.attempts.prepare.respond(result);
      const res = await r.post(ORDER_REF);
      expect(res.status, JSON.stringify(result)).toBe(409);
      const error = await errorOf(res);
      expect(error.code, JSON.stringify(result)).toBe("STATE_CONFLICT");
      expect(error.details, JSON.stringify(result)).toBeNull();
      expect(r.creator.create.calls).toHaveLength(0);
      expect(r.lookup.lookups.calls).toHaveLength(0);
      expect(r.noop.record.calls).toHaveLength(0);
    }
  });

  it("TC-PAY-CHK-012-302 the read-back of the Session (once, UCR-110-023): a temporary failure (timeout, 5xx, 429) is 424 STRIPE_TEMPORARY_FAILURE; a definitive one (authentication, Session not found, rejected request) is 500 INTERNAL_ERROR with retryable false and details null; neither writes a record; a Session that is complete, expired or without a URL is not usable: 409 STATE_CONFLICT, no record", async () => {
    for (const kind of ["TEMPORARY_FAILURE", "UNKNOWN_RESULT"] as const) {
      const r = await checkoutRig();
      r.attempts.prepare.respond(activeResult());
      r.lookup.lookups.respond({ kind });
      const res = await r.post(ORDER_REF);
      expect(res.status, kind).toBe(424);
      expect((await errorOf(res)).code, kind).toBe("STRIPE_TEMPORARY_FAILURE");
      expect(r.noop.record.calls, kind).toHaveLength(0);
      expect(r.lookup.lookups.calls, kind).toHaveLength(1);
    }
    {
      const r = await checkoutRig();
      r.attempts.prepare.respond(activeResult());
      r.lookup.lookups.respond({ kind: "BLOCKED" });
      const res = await r.post(ORDER_REF);
      expect(res.status).toBe(500);
      const error = await errorOf(res);
      expect(error.code).toBe("INTERNAL_ERROR");
      expect(error.retryable).toBe(false);
      expect(error.details).toBeNull();
      expect(r.noop.record.calls).toHaveLength(0);
      expect(r.lookup.lookups.calls).toHaveLength(1);
    }
    for (const found of [
      foundSession({ status: "complete", paymentStatus: "paid", url: null }),
      foundSession({ status: "expired", url: null }),
      foundSession({ status: "open", url: null }),
    ]) {
      const r = await checkoutRig();
      r.attempts.prepare.respond(activeResult());
      r.lookup.lookups.respond(found);
      const res = await r.post(ORDER_REF);
      expect(res.status).toBe(409);
      const error = await errorOf(res);
      expect(error.code).toBe("STATE_CONFLICT");
      expect(error.details).toBeNull();
      expect(r.noop.record.calls).toHaveLength(0);
      expect(r.creator.create.calls).toHaveLength(0);
    }
  });

  it("TC-PAY-CHK-012-302 the NOOP record's answers: reused is 409 IDEMPOTENCY_KEY_REUSED; unavailable and commit_unknown are 503 DATABASE_TEMPORARY_FAILURE; no URL in any of them", async () => {
    const table = [
      [{ status: "reused" }, 409, "IDEMPOTENCY_KEY_REUSED"],
      [{ status: "unavailable" }, 503, "DATABASE_TEMPORARY_FAILURE"],
      [{ status: "commit_unknown" }, 503, "DATABASE_TEMPORARY_FAILURE"],
    ] as const;
    for (const [result, status, code] of table) {
      const r = await checkoutRig();
      r.attempts.prepare.respond(activeResult());
      r.noop.record.respond(result);
      const res = await r.post(ORDER_REF);
      expect(res.status, result.status).toBe(status);
      expect((await errorOf(res)).code, result.status).toBe(code);
      await expectNoSecrets(res);
    }
  });

  it("TC-PAY-CHK-012-302 the URL is returned only if the clock is still before the URL-return deadline after the NOOP record: the record is written once and not undone, the answer is 409 STATE_CONFLICT with no URL; one tick before the deadline it is 200", async () => {
    const late = await checkoutRig();
    late.attempts.prepare.respond(activeResult());
    late.noop.record.queue(() => {
      late.clock.set(URL_RETURN_DEADLINE_MS);
      return { status: "recorded" };
    });
    const res = await late.post(ORDER_REF);
    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe("STATE_CONFLICT");
    expect(late.noop.record.calls).toHaveLength(1);
    await expectNoSecrets(res);

    const inTime = await checkoutRig();
    inTime.attempts.prepare.respond(activeResult());
    inTime.noop.record.queue(() => {
      inTime.clock.set(URL_RETURN_DEADLINE_MS - 1);
      return { status: "recorded" };
    });
    expect((await inTime.post(ORDER_REF)).status).toBe(200);
  });
});

describe("TC-REL-PAY-013-301 a request that is still in progress, or an unresolved Attempt, never reaches the Provider (REL-PAY-013, SPEC-110 §29 step 4)", () => {
  it("TC-REL-PAY-013-301 in_progress is 424 STRIPE_TEMPORARY_FAILURE; no creator, no lookup, no record of an Attempt, no bind, no NOOP", async () => {
    const r = await checkoutRig();
    r.attempts.prepare.respond({ status: "in_progress", attemptRef: ATTEMPT_REF });
    const res = await r.post(ORDER_REF);
    expect(res.status).toBe(424);
    expect((await errorOf(res)).code).toBe("STRIPE_TEMPORARY_FAILURE");
    expect(r.creator.create.calls).toHaveLength(0);
    expect(r.lookup.lookups.calls).toHaveLength(0);
    expect(r.attempts.record.calls).toHaveLength(0);
    expect(r.attempts.bind.calls).toHaveLength(0);
    expect(r.noop.record.calls).toHaveLength(0);
    expect(r.eventsOf(EVENT_UNKNOWN)).toHaveLength(0);
  });

  it("TC-REL-PAY-013-301 unresolved UNKNOWN is 424 and calls no Provider port; reliability.unknown_result.opened is written once, and only when this call turned the Attempt into UNKNOWN (converted)", async () => {
    for (const converted of [true, false]) {
      const r = await checkoutRig();
      r.attempts.prepare.respond({
        status: "unresolved",
        attemptRef: ATTEMPT_REF,
        creationResult: "UNKNOWN",
        converted,
      });
      const res = await r.post(ORDER_REF);
      const label = `UNKNOWN/${converted}`;
      expect(res.status, label).toBe(424);
      expect((await errorOf(res)).code, label).toBe("STRIPE_TEMPORARY_FAILURE");
      expect(r.creator.create.calls, label).toHaveLength(0);
      expect(r.lookup.lookups.calls, label).toHaveLength(0);
      expect(r.attempts.record.calls, label).toHaveLength(0);
      expect(r.eventsOf(EVENT_UNKNOWN), label).toHaveLength(converted ? 1 : 0);
    }
  });

  it("TC-REL-PAY-013-301 UCR-110-023: unresolved with creationResult SUCCEEDED (a PREPARED Order, a SUCCEEDED Attempt, no Binding) is 500 INTERNAL_ERROR (retryable false, details null) with one CONSISTENCY_FAILURE log, no Provider call, nothing recorded and no unknown_result.opened (UNKNOWN stays 424)", async () => {
    const r = await checkoutRig();
    r.attempts.prepare.respond({
      status: "unresolved",
      attemptRef: ATTEMPT_REF,
      creationResult: "SUCCEEDED",
      converted: false,
    });
    const res = await r.post(ORDER_REF);
    expect(res.status).toBe(500);
    const error = await errorOf(res);
    expect(error.code).toBe("INTERNAL_ERROR");
    expect(error.retryable).toBe(false);
    expect(error.details).toBeNull();
    await expectNoSecrets(res);
    expect(r.creator.create.calls).toHaveLength(0);
    expect(r.lookup.lookups.calls).toHaveLength(0);
    expect(r.attempts.record.calls).toHaveLength(0);
    expect(r.attempts.bind.calls).toHaveLength(0);
    expect(r.noop.record.calls).toHaveLength(0);
    expect(r.eventsOf(EVENT_UNKNOWN)).toHaveLength(0);
    expect(
      r.records.filter((record) => record.failure_class === "CONSISTENCY_FAILURE"),
    ).toHaveLength(1);
  });

  it("TC-REL-PAY-013-301 reused (the key belongs to another request) is 409 IDEMPOTENCY_KEY_REUSED and nothing else is called; not_found after the owner read is 404; commit_unknown and unavailable are 503", async () => {
    const table = [
      [{ status: "reused" }, 409, "IDEMPOTENCY_KEY_REUSED"],
      [{ status: "not_found" }, 404, NOT_FOUND],
      [{ status: "commit_unknown" }, 503, "DATABASE_TEMPORARY_FAILURE"],
      [{ status: "unavailable" }, 503, "DATABASE_TEMPORARY_FAILURE"],
    ] as const;
    for (const [result, status, code] of table) {
      const r = await checkoutRig();
      r.attempts.prepare.respond(result);
      const res = await r.post(ORDER_REF);
      expect(res.status, result.status).toBe(status);
      expect((await errorOf(res)).code, result.status).toBe(code);
      expect(r.creator.create.calls).toHaveLength(0);
      expect(r.attempts.bind.calls).toHaveLength(0);
    }
  });

  it("TC-REL-PAY-013-301 a throw of the repository (Karaoke, an unknown Purpose, an inconsistency) is 500 INTERNAL_ERROR and calls no Provider port", async () => {
    const r = await checkoutRig();
    r.attempts.prepare.throws(new Error("synthetic repository defect"));
    const res = await r.post(ORDER_REF);
    expect(res.status).toBe(500);
    expect((await errorOf(res)).code).toBe("INTERNAL_ERROR");
    expect(r.creator.create.calls).toHaveLength(0);
    expect(r.lookup.lookups.calls).toHaveLength(0);
  });
});

describe("TC-REL-PAY-013-302 the 30 second call deadline of transaction A's clock read holds for the first call as well (REL-PAY-013, REL-TMO-003, SPEC-150 §21.1)", () => {
  it("TC-REL-PAY-013-302 the clock has reached providerCallDeadlineMs when the start result arrives: the creator is not called, the Attempt is not changed, the answer is 424 STRIPE_TEMPORARY_FAILURE", async () => {
    const r = await checkoutRig();
    r.attempts.prepare.queue(() => {
      r.clock.set(CALL_DEADLINE_MS);
      return startResult();
    });
    const res = await r.post(ORDER_REF);
    expect(res.status).toBe(424);
    expect((await errorOf(res)).code).toBe("STRIPE_TEMPORARY_FAILURE");
    expect(r.creator.create.calls).toHaveLength(0);
    expect(r.attempts.record.calls).toHaveLength(0);
    expect(r.attempts.bind.calls).toHaveLength(0);
  });

  it("TC-REL-PAY-013-302 one tick before the deadline the creator is called, and it gets the same absolute deadline (it may not extend it)", async () => {
    const r = await checkoutRig();
    r.attempts.prepare.queue(() => {
      r.clock.set(CALL_DEADLINE_MS - 1);
      return startResult();
    });
    expect((await r.post(ORDER_REF)).status).toBe(200);
    expect(r.creator.create.calls).toHaveLength(1);
    expect(r.creator.create.calls[0]?.deadlineAt).toBe(CALL_DEADLINE_MS);
  });

  it("TC-REL-PAY-013-302 a creator that reports nothing was sent ({TEMPORARY_FAILURE, invocations 0}) leaves the Attempt PENDING (no record) and is 424", async () => {
    const r = await checkoutRig();
    r.creator.create.respond(failedCreation("TEMPORARY_FAILURE", "STRIPE_TIMEOUT", 0));
    const res = await r.post(ORDER_REF);
    expect(res.status).toBe(424);
    expect(r.attempts.record.calls).toHaveLength(0);
    expect(r.attempts.bind.calls).toHaveLength(0);
  });
});

describe("TC-REL-PAY-003-301 an unknown outcome is recorded once and answered 424; the service never sends again or creates another key (REL-PAY-003, REL-PAY-004, PAY-CHK-008, PAY-CHK-009)", () => {
  it("TC-REL-PAY-003-301 UNKNOWN_RESULT: one creator call (the same-key re-send lives inside the adapter), the Attempt recorded UNKNOWN with the adapter's code, 424, one unknown_result.opened, no bind, no URL", async () => {
    const r = await checkoutRig();
    r.creator.create.respond(failedCreation("UNKNOWN_RESULT", "STRIPE_SERVER_ERROR", 4));
    const res = await r.post(ORDER_REF);
    expect(res.status).toBe(424);
    expect((await errorOf(res)).code).toBe("STRIPE_TEMPORARY_FAILURE");
    expect(r.creator.create.calls).toHaveLength(1);
    expect(r.attempts.record.calls).toEqual([
      {
        orderRef: ORDER_REF,
        attemptRef: ATTEMPT_REF,
        result: "UNKNOWN",
        errorCode: "STRIPE_SERVER_ERROR",
      },
    ]);
    expect(r.attempts.bind.calls).toHaveLength(0);
    expect(r.eventsOf(EVENT_UNKNOWN)).toHaveLength(1);
    await expectNoSecrets(res);
  });

  it("TC-REL-PAY-003-301 every unknown code of the adapter (timeout, connection, 5xx, 408, key in use, invalid response, mode mismatch) is the same: UNKNOWN recorded, 424", async () => {
    for (const code of [
      "STRIPE_TIMEOUT",
      "STRIPE_CONNECTION_ERROR",
      "STRIPE_SERVER_ERROR",
      "STRIPE_REQUEST_TIMEOUT",
      "STRIPE_IDEMPOTENCY_IN_USE",
      "STRIPE_INVALID_RESPONSE",
      "STRIPE_MODE_MISMATCH",
    ] as const) {
      const r = await checkoutRig();
      r.creator.create.respond(failedCreation("UNKNOWN_RESULT", code, 2));
      const res = await r.post(ORDER_REF);
      expect(res.status, code).toBe(424);
      expect(r.attempts.record.calls[0], code).toMatchObject({
        result: "UNKNOWN",
        errorCode: code,
      });
      expect(r.creator.create.calls, code).toHaveLength(1);
    }
  });

  it("TC-REL-PAY-003-301 a second request with the same key after UNKNOWN reaches the Provider no more (prepare answers unresolved): the Provider's call count stays at the first request's one", async () => {
    const r = await checkoutRig();
    r.creator.create.respond(failedCreation("UNKNOWN_RESULT", "STRIPE_TIMEOUT", 3));
    expect((await r.post(ORDER_REF)).status).toBe(424);
    r.attempts.prepare.respond({
      status: "unresolved",
      attemptRef: ATTEMPT_REF,
      creationResult: "UNKNOWN",
      converted: false,
    });
    expect((await r.post(ORDER_REF)).status).toBe(424);
    expect((await r.post(ORDER_REF, { "Idempotency-Key": OTHER_KEY })).status).toBe(424);
    expect(r.creator.create.calls).toHaveLength(1);
  });
});

describe("TC-PAY-CHK-010-301 a definite refusal or an unaccepted request marks the Attempt FAILED (PAY-CHK-010, SPEC-150 §8); the answers of the branches the specification does not state are UCR-110-023", () => {
  it("TC-PAY-CHK-010-301 TEMPORARY_FAILURE after sending (every call was a 429: not accepted) records FAILED with the adapter's code and answers 424", async () => {
    const r = await checkoutRig();
    r.creator.create.respond(failedCreation("TEMPORARY_FAILURE", "STRIPE_RATE_LIMITED", 3));
    const res = await r.post(ORDER_REF);
    expect(res.status).toBe(424);
    expect((await errorOf(res)).code).toBe("STRIPE_TEMPORARY_FAILURE");
    expect(r.attempts.record.calls).toEqual([
      {
        orderRef: ORDER_REF,
        attemptRef: ATTEMPT_REF,
        result: "FAILED",
        errorCode: "STRIPE_RATE_LIMITED",
      },
    ]);
    expect(r.attempts.bind.calls).toHaveLength(0);
  });

  it("TC-PAY-CHK-010-301 UCR-110-023: the Provider refused (BLOCKED) records FAILED and answers 500 INTERNAL_ERROR (not retryable: a credential or an input defect)", async () => {
    for (const code of [
      "INPUT_INVALID",
      "STRIPE_AUTHENTICATION_FAILED",
      "STRIPE_REQUEST_REJECTED",
    ] as const) {
      const r = await checkoutRig();
      r.creator.create.respond(failedCreation("BLOCKED", code, code === "INPUT_INVALID" ? 0 : 1));
      const res = await r.post(ORDER_REF);
      expect(res.status, code).toBe(500);
      const refusal = await errorOf(res);
      expect(refusal.code, code).toBe("INTERNAL_ERROR");
      expect(refusal.retryable, code).toBe(false);
      expect(refusal.details, code).toBeNull();
      expect(r.attempts.record.calls, code).toEqual([
        { orderRef: ORDER_REF, attemptRef: ATTEMPT_REF, result: "FAILED", errorCode: code },
      ]);
      expect(r.attempts.bind.calls, code).toHaveLength(0);
    }
  });

  it("TC-PAY-CHK-010-301 UCR-110-023: a record of the outcome that fails (unavailable, commit_unknown) is 503 DATABASE_TEMPORARY_FAILURE; one that answers unchanged is 424 STRIPE_TEMPORARY_FAILURE (the Attempt already has another outcome)", async () => {
    const table = [
      [{ status: "unavailable" }, 503, "DATABASE_TEMPORARY_FAILURE"],
      [{ status: "commit_unknown" }, 503, "DATABASE_TEMPORARY_FAILURE"],
      [{ status: "unchanged", creationResult: "UNKNOWN" }, 424, "STRIPE_TEMPORARY_FAILURE"],
      [{ status: "unchanged", creationResult: "FAILED" }, 424, "STRIPE_TEMPORARY_FAILURE"],
    ] as const;
    for (const [recorded, status, code] of table) {
      for (const outcome of [
        failedCreation("TEMPORARY_FAILURE", "STRIPE_RATE_LIMITED", 3),
        failedCreation("UNKNOWN_RESULT", "STRIPE_TIMEOUT", 3),
      ]) {
        const r = await checkoutRig();
        r.creator.create.respond(outcome);
        r.attempts.record.respond(recorded);
        const res = await r.post(ORDER_REF);
        const label = `${recorded.status}/${outcome.kind}`;
        expect(res.status, label).toBe(status);
        expect((await errorOf(res)).code, label).toBe(code);
        expect(r.attempts.bind.calls, label).toHaveLength(0);
        expect(r.creator.create.calls, label).toHaveLength(1);
      }
    }
    const refused = await checkoutRig();
    refused.creator.create.respond(failedCreation("BLOCKED", "STRIPE_REQUEST_REJECTED", 1));
    refused.attempts.record.respond({ status: "unavailable" });
    expect((await refused.post(ORDER_REF)).status).toBe(503);
  });

  it("TC-PAY-CHK-010-301 a creator that throws is 500 INTERNAL_ERROR and writes nothing (the Attempt stays PENDING)", async () => {
    const r = await checkoutRig();
    r.creator.create.throws(new Error("synthetic creator defect"));
    const res = await r.post(ORDER_REF);
    expect(res.status).toBe(500);
    expect((await errorOf(res)).code).toBe("INTERNAL_ERROR");
    expect(r.attempts.record.calls).toHaveLength(0);
    expect(r.attempts.bind.calls).toHaveLength(0);
  });
});

describe("TC-PAY-CHK-003-301 a Session Stripe created but not bound is never returned (PAY-CHK-003, DB-TXN-003, SPEC-110 §29 steps 8-11 and the closing paragraph)", () => {
  const MISMATCH_REASONS = [
    "AMOUNT_MISMATCH",
    "CURRENCY_MISMATCH",
    "EXPIRY_MISMATCH",
    "DEADLINE_PASSED",
    "RESOURCES_NOT_HELD",
    "ORDER_NOT_PREPARED",
  ] as const;

  it("TC-PAY-CHK-003-301 UCR-110-023: not_bound with the Attempt marked UNKNOWN (every reason) is 424 STRIPE_TEMPORARY_FAILURE, no URL, one unknown_result.opened, the Attempt is not recorded again", async () => {
    for (const reason of MISMATCH_REASONS) {
      const r = await checkoutRig();
      r.attempts.bind.respond({ status: "not_bound", reason, attemptMarkedUnknown: true });
      const res = await r.post(ORDER_REF);
      expect(res.status, reason).toBe(424);
      expect((await errorOf(res)).code, reason).toBe("STRIPE_TEMPORARY_FAILURE");
      await expectNoSecrets(res);
      expect(r.attempts.record.calls, reason).toHaveLength(0);
      expect(r.eventsOf(EVENT_UNKNOWN), reason).toHaveLength(1);
    }
  });

  it("TC-PAY-CHK-003-301 (UCR-110-023 branch 5) SESSION_MISMATCH is 500 INTERNAL_ERROR (retryable false, details null) whether the repository marked the Attempt UNKNOWN (a Session ID of another Order) or did not (the Attempt's own Binding differs); the two are told apart by the database afterwards (tests/db TC-PAY-CHK-003-305), the response is the same; one CONSISTENCY_FAILURE record, no URL, no second record() of the Attempt", async () => {
    for (const marked of [true, false]) {
      const r = await checkoutRig();
      r.attempts.bind.respond({
        status: "not_bound",
        reason: "SESSION_MISMATCH",
        attemptMarkedUnknown: marked,
      });
      const res = await r.post(ORDER_REF);
      expect(res.status, String(marked)).toBe(500);
      const error = await errorOf(res);
      expect(error.code).toBe("INTERNAL_ERROR");
      expect(error.retryable).toBe(false);
      expect(error.details).toBeNull();
      await expectNoSecrets(res);
      expect(r.attempts.record.calls).toHaveLength(0);
      expect(
        r.records.filter((record) => record.failure_class === "CONSISTENCY_FAILURE"),
      ).toHaveLength(1);
    }
  });

  it("TC-PAY-CHK-003-301 a money mismatch (amount or currency) writes one ERROR record with failure_class CONSISTENCY_FAILURE and no Checkout URL, Session ID or key (OBS-PAY-003, PAY-ORD-009); other reasons do not", async () => {
    for (const reason of ["AMOUNT_MISMATCH", "CURRENCY_MISMATCH"] as const) {
      const r = await checkoutRig();
      r.attempts.bind.respond({
        status: "not_bound",
        reason,
        attemptMarkedUnknown: true,
        expected: { amount: "6000", currency: "JPY" },
        observed: {
          amount: reason === "AMOUNT_MISMATCH" ? "6001" : "6000",
          currency: reason === "AMOUNT_MISMATCH" ? "JPY" : "USD",
        },
      });
      await r.post(ORDER_REF);
      const failures = r.records.filter((record) => record.failure_class === "CONSISTENCY_FAILURE");
      expect(failures, reason).toHaveLength(1);
      expect(failures[0], reason).toMatchObject({ level: "ERROR" });
      for (const line of r.lines) {
        expect(line).not.toContain(SYNTHETIC_CHECKOUT_URL);
        expect(line).not.toContain(SESSION_ID);
        expect(line).not.toContain(ATTEMPT_KEY);
      }
    }
    const other = await checkoutRig();
    other.attempts.bind.respond({
      status: "not_bound",
      reason: "DEADLINE_PASSED",
      attemptMarkedUnknown: true,
    });
    await other.post(ORDER_REF);
    expect(
      other.records.filter((record) => record.failure_class === "CONSISTENCY_FAILURE"),
    ).toHaveLength(0);
  });

  it("TC-PAY-CHK-003-301 UCR-110-023: not_bound that did not mark this Attempt (ATTEMPT_NOT_BINDABLE: SUCCEEDED / FAILED without a Binding, a Binding that is not active) is 500 INTERNAL_ERROR with a CONSISTENCY_FAILURE ERROR record; no URL", async () => {
    for (const reason of ["ATTEMPT_NOT_BINDABLE"] as const) {
      const r = await checkoutRig();
      r.attempts.bind.respond({ status: "not_bound", reason, attemptMarkedUnknown: false });
      const res = await r.post(ORDER_REF);
      expect(res.status, reason).toBe(500);
      expect((await errorOf(res)).code, reason).toBe("INTERNAL_ERROR");
      await expectNoSecrets(res);
      expect(
        r.records.filter((record) => record.failure_class === "CONSISTENCY_FAILURE"),
      ).not.toHaveLength(0);
    }
  });

  it("TC-PAY-CHK-003-301 UCR-110-023: a bind whose commit is unknown or that is unavailable is 503 DATABASE_TEMPORARY_FAILURE with no URL, and one record(UNKNOWN) of the Attempt is tried (best effort; an unchanged answer is harmless)", async () => {
    for (const status of ["commit_unknown", "unavailable"] as const) {
      for (const recorded of [
        { status: "recorded" },
        { status: "unchanged", creationResult: "SUCCEEDED" },
        { status: "unavailable" },
      ] as const) {
        const r = await checkoutRig();
        r.attempts.bind.respond({ status });
        r.attempts.record.respond(recorded);
        const res = await r.post(ORDER_REF);
        expect(res.status, `${status}/${recorded.status}`).toBe(503);
        expect((await errorOf(res)).code).toBe("DATABASE_TEMPORARY_FAILURE");
        await expectNoSecrets(res);
        expect(r.attempts.record.calls).toEqual([
          expect.objectContaining({
            orderRef: ORDER_REF,
            attemptRef: ATTEMPT_REF,
            result: "UNKNOWN",
          }),
        ]);
        expect(r.creator.create.calls).toHaveLength(1);
      }
    }
  });

  it("TC-PAY-CHK-003-301 UCR-110-023: a bind that throws is a defect: 500 INTERNAL_ERROR, no URL, one ERROR log with error_code UNEXPECTED_INTERNAL_ERROR and no failure_class, no CONSISTENCY_FAILURE and no unknown_result.opened", async () => {
    const r = await checkoutRig();
    r.attempts.bind.throws(new Error("synthetic defect"));
    const res = await r.post(ORDER_REF);
    expect(res.status).toBe(500);
    expect((await errorOf(res)).code).toBe("INTERNAL_ERROR");
    await expectNoSecrets(res);
    expect(r.creator.create.calls).toHaveLength(1);
    expect(
      r.records.filter((record) => record.failure_class === "CONSISTENCY_FAILURE"),
    ).toHaveLength(0);
    expect(r.eventsOf(EVENT_UNKNOWN)).toHaveLength(0);
    const unexpected = r.records.filter(
      (record) => record.error_code === "UNEXPECTED_INTERNAL_ERROR",
    );
    expect(unexpected).toHaveLength(1);
    expect(unexpected[0]).toMatchObject({ level: "ERROR" });
    expect(unexpected[0]?.failure_class ?? null).toBeNull();
  });

  it("TC-PAY-CHK-003-301 UCR-110-023: a Session ID of another Order found by the unique constraint (23505, rolled back) is not_bound / SESSION_MISMATCH / attemptMarkedUnknown false: 500 with one CONSISTENCY_FAILURE log, no unknown_result.opened, nothing recorded", async () => {
    const r = await checkoutRig();
    r.attempts.bind.respond({
      status: "not_bound",
      reason: "SESSION_MISMATCH",
      attemptMarkedUnknown: false,
    });
    const res = await r.post(ORDER_REF);
    expect(res.status).toBe(500);
    expect((await errorOf(res)).retryable).toBe(false);
    expect(
      r.records.filter((record) => record.failure_class === "CONSISTENCY_FAILURE"),
    ).toHaveLength(1);
    expect(r.eventsOf(EVENT_UNKNOWN)).toHaveLength(0);
    expect(r.attempts.record.calls).toHaveLength(0);
  });
});

describe("TC-PAY-CHK-003-302 the URL is returned only if the clock is before the URL-return deadline after the commit (SPEC-110 §29 step 12, SPEC-070 §11)", () => {
  it("TC-PAY-CHK-003-302 the clock reaches urlReturnDeadlineMs inside bind: 409 STATE_CONFLICT with details null and no URL; the binding stays (bind was called once and nothing undoes it); one tick earlier it is 200", async () => {
    const r = await checkoutRig();
    r.attempts.bind.queue(() => {
      r.clock.set(URL_RETURN_DEADLINE_MS);
      return boundResult();
    });
    const res = await r.post(ORDER_REF);
    expect(res.status).toBe(409);
    const error = await errorOf(res);
    expect(error.code).toBe("STATE_CONFLICT");
    expect(error.details).toBeNull();
    await expectNoSecrets(res);
    expect(r.attempts.bind.calls).toHaveLength(1);
    expect(r.attempts.record.calls).toHaveLength(0);

    const inTime = await checkoutRig();
    inTime.attempts.bind.queue(() => {
      inTime.clock.set(URL_RETURN_DEADLINE_MS - 1);
      return boundResult();
    });
    expect((await inTime.post(ORDER_REF)).status).toBe(200);
  });

  it("TC-PAY-CHK-003-302 already_bound is judged the same way: a late clock is 409 STATE_CONFLICT, no URL", async () => {
    const r = await checkoutRig();
    r.attempts.bind.queue(() => {
      r.clock.set(URL_RETURN_DEADLINE_MS + 5_000);
      return {
        status: "already_bound",
        orderRef: ORDER_REF,
        paymentDeadline: SYNTHETIC_PAYMENT_DEADLINE,
        urlReturnDeadlineMs: URL_RETURN_DEADLINE_MS,
      };
    });
    const res = await r.post(ORDER_REF);
    expect(res.status).toBe(409);
    await expectNoSecrets(res);
  });

  it("TC-PAY-CHK-003-302 the clock is read after the last await: the URL-return check is the last read before the response is built (a read that moves the clock after bind returned still stops the URL)", async () => {
    const r = await checkoutRig();
    // The first read after bind has resolved moves the clock past the deadline: whichever read the service uses for the
    // final check sees it, so a check that happened before bind's resolution would not.
    r.attempts.bind.queue(() => {
      r.clock.onRead(1, () => r.clock.set(URL_RETURN_DEADLINE_MS));
      return boundResult();
    });
    const res = await r.post(ORDER_REF);
    expect(res.status).toBe(409);
  });
});

describe("TC-PAY-CHK-001-303 the Checkout activator of a purchase start maps every outcome to the port's four failure codes or a throw (SPEC-110 §28, API-PUR-ENTRY-001, API-PUR-CART-001; plan table 1 to 3, `activate()` column)", () => {
  const request = { orderRef: ORDER_REF, principalProfileRef: PROFILE_REF };
  const active = (reused: boolean) => ({
    kind: "active",
    orderState: "AWAITING_PAYMENT",
    checkout: { url: SYNTHETIC_CHECKOUT_URL, paymentDeadline: SYNTHETIC_PAYMENT_DEADLINE, reused },
  });

  it("TC-PAY-CHK-001-303 a start that succeeds is active (reused false) and asks prepare without an idempotency record (the purchase start's record is its own); no NOOP", async () => {
    const r = await checkoutRig();
    expect(await r.service.activate(request)).toEqual(active(false));
    expect(r.attempts.prepare.calls).toEqual([
      { orderRef: ORDER_REF, principalProfileRef: PROFILE_REF },
    ]);
    expect(r.noop.record.calls).toHaveLength(0);
    expect(r.creator.create.calls[0]?.request.successUrl).toBe(returnUrlOf(ORDER_REF));
  });

  it("TC-PAY-CHK-001-303 an Active Checkout that is usable is active with reused true (the URL read back); the NOOP record is not written (activate has no key of its own)", async () => {
    const r = await checkoutRig();
    r.attempts.prepare.respond(activeResult());
    expect(await r.service.activate(request)).toEqual(active(true));
    expect(r.lookup.lookups.calls).toEqual([SESSION_ID]);
    expect(r.noop.record.calls).toHaveLength(0);
  });

  it("TC-PAY-CHK-001-303 the failure codes: STATE_CONFLICT (not usable, state_conflict, not_activatable, a late clock before bind or after it), STRIPE_TEMPORARY_FAILURE (in_progress, unresolved, UNKNOWN_RESULT, not_bound with an UNKNOWN Attempt, an unsent call, a Provider read-back that fails), DATABASE_TEMPORARY_FAILURE (commit_unknown, unavailable, a failed record or bind)", async () => {
    type Setup = (r: CheckoutRig) => void;
    const table: [string, Setup, string][] = [
      [
        "active, not usable",
        (r) => r.attempts.prepare.respond(activeResult({ usable: false })),
        "STATE_CONFLICT",
      ],
      [
        "state_conflict",
        (r) => r.attempts.prepare.respond({ status: "state_conflict", state: "CONFIRMED" }),
        "STATE_CONFLICT",
      ],
      [
        "not_activatable",
        (r) => r.attempts.prepare.respond({ status: "not_activatable", reason: "SALES_RULE" }),
        "STATE_CONFLICT",
      ],
      [
        "in_progress",
        (r) => r.attempts.prepare.respond({ status: "in_progress", attemptRef: ATTEMPT_REF }),
        "STRIPE_TEMPORARY_FAILURE",
      ],
      [
        "unresolved",
        (r) =>
          r.attempts.prepare.respond({
            status: "unresolved",
            attemptRef: ATTEMPT_REF,
            creationResult: "UNKNOWN",
            converted: false,
          }),
        "STRIPE_TEMPORARY_FAILURE",
      ],
      [
        "prepare commit_unknown",
        (r) => r.attempts.prepare.respond({ status: "commit_unknown" }),
        "DATABASE_TEMPORARY_FAILURE",
      ],
      [
        "prepare unavailable",
        (r) => r.attempts.prepare.respond({ status: "unavailable" }),
        "DATABASE_TEMPORARY_FAILURE",
      ],
      [
        "read-back fails",
        (r) => {
          r.attempts.prepare.respond(activeResult());
          r.lookup.lookups.respond({ kind: "TEMPORARY_FAILURE" });
        },
        "STRIPE_TEMPORARY_FAILURE",
      ],
      [
        "read-back not open",
        (r) => {
          r.attempts.prepare.respond(activeResult());
          r.lookup.lookups.respond(foundSession({ status: "expired", url: null }));
        },
        "STATE_CONFLICT",
      ],
      [
        "late before the call",
        (r) =>
          r.attempts.prepare.queue(() => {
            r.clock.set(CALL_DEADLINE_MS);
            return startResult();
          }),
        "STRIPE_TEMPORARY_FAILURE",
      ],
      [
        "unknown result",
        (r) => r.creator.create.respond(failedCreation("UNKNOWN_RESULT", "STRIPE_TIMEOUT", 3)),
        "STRIPE_TEMPORARY_FAILURE",
      ],
      [
        "not sent",
        (r) => r.creator.create.respond(failedCreation("TEMPORARY_FAILURE", "STRIPE_TIMEOUT", 0)),
        "STRIPE_TEMPORARY_FAILURE",
      ],
      [
        "rate limited",
        (r) =>
          r.creator.create.respond(failedCreation("TEMPORARY_FAILURE", "STRIPE_RATE_LIMITED", 3)),
        "STRIPE_TEMPORARY_FAILURE",
      ],
      [
        "record unavailable (UCR-110-023)",
        (r) => {
          r.creator.create.respond(failedCreation("TEMPORARY_FAILURE", "STRIPE_RATE_LIMITED", 3));
          r.attempts.record.respond({ status: "unavailable" });
        },
        "DATABASE_TEMPORARY_FAILURE",
      ],
      [
        "bind not_bound, UNKNOWN (UCR-110-023)",
        (r) =>
          r.attempts.bind.respond({
            status: "not_bound",
            reason: "AMOUNT_MISMATCH",
            attemptMarkedUnknown: true,
          }),
        "STRIPE_TEMPORARY_FAILURE",
      ],
      [
        "bind commit_unknown (UCR-110-023)",
        (r) => r.attempts.bind.respond({ status: "commit_unknown" }),
        "DATABASE_TEMPORARY_FAILURE",
      ],
      [
        "bind unavailable (UCR-110-023)",
        (r) => r.attempts.bind.respond({ status: "unavailable" }),
        "DATABASE_TEMPORARY_FAILURE",
      ],
      [
        "late after bind",
        (r) =>
          r.attempts.bind.queue(() => {
            r.clock.set(URL_RETURN_DEADLINE_MS);
            return boundResult();
          }),
        "STATE_CONFLICT",
      ],
    ];
    for (const [name, setup, code] of table) {
      const r = await checkoutRig();
      setup(r);
      expect(await r.service.activate(request), name).toEqual({ kind: "failed", code });
    }
  });

  it("TC-PAY-CHK-001-303 the outcomes that are defects throw (never a failure code): not_found, reused (activate sends no key), a Provider refusal (BLOCKED, Q3), a not_bound that did not mark the Attempt, a bind that throws, a creator or a repository that throws", async () => {
    type Setup = (r: CheckoutRig) => void;
    const table: [string, Setup][] = [
      ["not_found", (r) => r.attempts.prepare.respond({ status: "not_found" })],
      ["reused", (r) => r.attempts.prepare.respond({ status: "reused" })],
      [
        "BLOCKED (UCR-110-023)",
        (r) =>
          r.creator.create.respond(failedCreation("BLOCKED", "STRIPE_AUTHENTICATION_FAILED", 1)),
      ],
      [
        "not_bound, not marked (UCR-110-023)",
        (r) =>
          r.attempts.bind.respond({
            status: "not_bound",
            reason: "ATTEMPT_NOT_BINDABLE",
            attemptMarkedUnknown: false,
          }),
      ],
      ["bind throws (UCR-110-023)", (r) => r.attempts.bind.throws(new Error("synthetic"))],
      ["creator throws", (r) => r.creator.create.throws(new Error("synthetic"))],
      ["prepare throws", (r) => r.attempts.prepare.throws(new Error("synthetic"))],
    ];
    for (const [name, setup] of table) {
      const r = await checkoutRig();
      setup(r);
      await expect(r.service.activate(request), name).rejects.toThrow();
    }
  });

  it("TC-PAY-CHK-001-303 through a real purchase start request: a started Checkout is the 201 answer of the Entry purchase; a defect (not_found) is 500, and the purchase's own Transaction A is still the one the store reported (called once, no second call)", async () => {
    const ok = await checkoutRig();
    const created = await ok.postEntry({ offering_ref: ENTRY_REF, quantity: 2 });
    expect(created.status).toBe(201);
    expect(
      ((await created.json()) as { data: { checkout: { reused: boolean; url: string } } }).data
        .checkout,
    ).toEqual({
      url: SYNTHETIC_CHECKOUT_URL,
      payment_deadline: SYNTHETIC_PAYMENT_DEADLINE,
      reused: false,
    });
    expect(ok.entryStore.calls).toHaveLength(1);

    const bad = await checkoutRig();
    bad.attempts.prepare.respond({ status: "not_found" });
    const res = await bad.postEntry({ offering_ref: ENTRY_REF, quantity: 2 });
    expect(res.status).toBe(500);
    expect(bad.entryStore.calls).toHaveLength(1);
    expect(bad.creator.create.calls).toHaveLength(0);
  });
});

describe("TC-API-IDM-004-301 which answers write the record and which do not (API-IDM-004, API-IDM-006, API-IDM-009; the NOOP record of a re-used Checkout, the prepare of a start; plan table 1)", () => {
  it("TC-API-IDM-004-301 a request that writes nothing (404, 400, the 424 of in_progress, the 409 of a terminal Order, a non-usable Active Checkout) calls no record function", async () => {
    const cases: [string, (r: CheckoutRig) => Promise<Response>][] = [
      ["missing Order", (r) => r.post(MISSING_ORDER_REF)],
      ["bad key", (r) => r.post(ORDER_REF, { "Idempotency-Key": "short" })],
      [
        "in_progress",
        (r) => {
          r.attempts.prepare.respond({ status: "in_progress", attemptRef: ATTEMPT_REF });
          return r.post(ORDER_REF);
        },
      ],
      [
        "terminal",
        (r) => {
          r.attempts.prepare.respond({ status: "state_conflict", state: "EXPIRED" });
          return r.post(ORDER_REF);
        },
      ],
      [
        "not usable",
        (r) => {
          r.attempts.prepare.respond(activeResult({ usable: false }));
          return r.post(ORDER_REF);
        },
      ],
    ];
    for (const [name, send] of cases) {
      const r = await checkoutRig();
      await send(r);
      expect(r.noop.record.calls, name).toHaveLength(0);
      expect(r.attempts.record.calls, name).toHaveLength(0);
    }
  });

  it("TC-API-IDM-004-301 the NOOP record is written exactly once, for the claim of this key and this Order's lower-case reference, only for a re-used Checkout; a started Checkout leaves the record to prepare (no NOOP)", async () => {
    const reused = await checkoutRig();
    reused.attempts.prepare.respond(activeResult());
    await reused.post(ORDER_REF.toUpperCase(), { "Idempotency-Key": OTHER_KEY });
    expect(reused.noop.record.calls).toEqual([
      { claim: expectedClaim(ORDER_REF, OTHER_KEY), orderRef: ORDER_REF },
    ]);
    const started = await checkoutRig();
    await started.post(ORDER_REF);
    expect(started.noop.record.calls).toHaveLength(0);
    expect(started.attempts.prepare.calls[0]?.idempotency).toEqual(expectedIdempotency(ORDER_REF));
  });
});

describe("TC-API-001-301 no body field reaches the service: the client's values are not authority (PAY-AZ-005, SEC-PAY-004)", () => {
  it("TC-API-001-301 the principal's Profile, not a client value, is what prepare and the owner read get; a header that names another Profile changes nothing", async () => {
    const r = await checkoutRig();
    await r.post(ORDER_REF, {
      "X-Profile-Ref": OTHER_ORDER_REF,
      "X-Principal-Profile": OTHER_ORDER_REF,
    });
    expect(r.attempts.prepare.calls[0]?.principalProfileRef).toBe(PROFILE_REF);
    expect(r.ownerStore.calls[0]?.profileRef).toBe(PROFILE_REF);
  });
});
