// PR-L1-2b C1 (TC-API-005-204, TC-API-005-205, TC-API-005-206, G4): HTTP contract of API-PUR-ELG-001
// (POST /api/v1/self/purchases/eligibility, SPEC-110 §28, §24 / §24.1, §21, §51, §56.1) on createApp with a
// stub Principal source, a recording PurchaseEligibilityStore (AppDependencies.purchaseEligibility) and the
// in-memory rate limit. Decisions of the user (plan, G-a 2026-11-28): a Profile that cannot be resolved after
// the Email check is 409 STATE_CONFLICT for this Operation only (OI-4); a database temporary failure is 503
// DATABASE_TEMPORARY_FAILURE and a Goods row without its Inventory row is 503 TEMPORARY_UNAVAILABLE (OI-8);
// every response of the Operation carries Cache-Control: private, no-store (OI-6). The real ROUTES are used:
// no purchase start route is registered in this release, so every existing target is SALES_STOPPED
// (UCR-110-004, OI-9). Written before the route exists, so each case fails until PR-L1-2b C4. Every refusal
// also asserts the store was not read (TST-GEN-002).
import { describe, expect, it } from "vitest";
import { ROUTES } from "../../apps/api/src/api/routes.ts";
import {
  bearer,
  createRecordingPurchaseEligibilityStore,
  ELIGIBILITY_PATH,
  ENTRY_REF,
  eligibilityRig,
  entryRow,
  errorOf,
  GOOD,
  GOODS_REF,
  goodsRow,
  KARAOKE_REF,
  karaokeRow,
  MISSING_REF,
  mixedBody,
  principalRow,
  requestItem,
  SUBJECT,
  WEB,
} from "../harness/api/purchase-eligibility.ts";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const completion = (records: Record<string, unknown>[]) =>
  records.filter((r) => r.event_name === "http.request.completed");

/** A complete per-class override (RATE_LIMIT_CONFIG replaces a class as a whole). */
const selfRead = (burst: number, sustained: number, ip = 240) => ({
  self_read: {
    burst_limit: burst,
    sustained_limit: sustained,
    additional: { "self_read.ip": { limit: ip, window_seconds: 60 } },
  },
});

const STOPPED = (kind: string, targetRef: string) => ({
  kind,
  target_ref: targetRef,
  purchasable: false,
  reasons: ["SALES_STOPPED"],
  max_purchasable_quantity: 0,
});

describe("TC-API-005-204 POST /api/v1/self/purchases/eligibility success (API-PUR-ELG-001, SPEC-110 §28 / §19)", () => {
  it("TC-API-005-204 returns { data: { items }, meta: { request_id } } in the input order, with X-Request-Id equal to meta.request_id", async () => {
    const r = eligibilityRig();
    const res = await r.post(mixedBody());
    expect(res.status).toBe(200);
    const body = (await res.json()) as unknown;
    expect(body).toEqual({
      data: {
        items: [
          STOPPED("KARAOKE", KARAOKE_REF),
          {
            kind: "ENTRY",
            target_ref: MISSING_REF,
            purchasable: false,
            reasons: ["NOT_PUBLIC_OR_NOT_FOUND"],
            max_purchasable_quantity: 0,
          },
          STOPPED("GOODS", GOODS_REF),
          STOPPED("ENTRY", ENTRY_REF),
        ],
      },
      meta: { request_id: res.headers.get("X-Request-Id") },
    });
    expect(res.headers.get("X-Request-Id")).toMatch(UUID_V4);
    // One read, for the verified subject only (DEV-API-005), and nothing was provisioned or written.
    expect(r.store.calls).toEqual([
      {
        authSubject: SUBJECT,
        entryRefs: [MISSING_REF, ENTRY_REF],
        goodsRefs: [GOODS_REF],
        karaokeRefs: [KARAOKE_REF],
      },
    ]);
  });

  it("TC-API-005-204 an upper-case target_ref is accepted and answered in lower case", async () => {
    const r = eligibilityRig();
    const res = await r.post({ items: [requestItem("ENTRY", ENTRY_REF.toUpperCase())] });
    expect(res.status).toBe(200);
    expect((await res.json()).data.items[0].target_ref).toBe(ENTRY_REF);
    expect(r.store.calls[0]?.entryRefs).toEqual([ENTRY_REF]);
  });

  it("TC-API-005-204 the same ref under two kinds is two items (no duplicate), each answered on its own kind", async () => {
    const r = eligibilityRig();
    const res = await r.post({
      items: [requestItem("ENTRY", ENTRY_REF), requestItem("GOODS", ENTRY_REF)],
    });
    expect(res.status).toBe(200);
    expect((await res.json()).data.items).toEqual([
      STOPPED("ENTRY", ENTRY_REF),
      {
        kind: "GOODS",
        target_ref: ENTRY_REF,
        purchasable: false,
        reasons: ["NOT_PUBLIC_OR_NOT_FOUND"],
        max_purchasable_quantity: 0,
      },
    ]);
  });

  it("TC-API-005-204 the reasons of the store's counters come with SALES_STOPPED in the Operation's order (own limit reached, sold out)", async () => {
    const store = createRecordingPurchaseEligibilityStore({
      entries: [
        entryRow({ salesCapacity: 5, heldQuantity: 5, purchaseLimit: 2, ownCommittedQuantity: 2 }),
      ],
    });
    const r = eligibilityRig({ store });
    const res = await r.post({ items: [requestItem("ENTRY", ENTRY_REF, 1)] });
    expect(res.status).toBe(200);
    expect((await res.json()).data.items).toEqual([
      {
        kind: "ENTRY",
        target_ref: ENTRY_REF,
        purchasable: false,
        reasons: ["SALES_STOPPED", "SOLD_OUT", "PURCHASE_LIMIT_EXCEEDED"],
        max_purchasable_quantity: 0,
      },
    ]);
  });

  it("TC-API-005-204 Staff and Administrator may ask as themselves (AR-ROLE-011): 200", async () => {
    const r = eligibilityRig({ principal: () => principalRow("admin") });
    const res = await r.post(mixedBody());
    expect(res.status).toBe(200);
    expect(r.store.calls).toHaveLength(1);
    expect(r.store.calls[0]?.authSubject).toBe(SUBJECT);
  });

  it("TC-API-005-204 Idempotency-Key is not used (API-IDM-003): the same key twice reads twice and answers the same", async () => {
    const r = eligibilityRig();
    const headers = { "Idempotency-Key": "00000000-0000-4000-8000-0000000000b1" };
    const first = await r.post(mixedBody(), headers);
    const second = await r.post(mixedBody(), headers);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect((await first.json()).data).toEqual((await second.json()).data);
    expect(r.store.calls).toHaveLength(2);
    expect(second.headers.get("Idempotent-Replayed")).toBeNull();
  });

  it("TC-API-005-204 the completion log carries the Operation ID and the route template, once, with one authorization decision", async () => {
    const r = eligibilityRig();
    expect((await r.post(mixedBody())).status).toBe(200);
    expect(completion(r.records)).toHaveLength(1);
    expect(completion(r.records)[0]).toMatchObject({
      operation_id: "API-PUR-ELG-001",
      http_route: ELIGIBILITY_PATH,
      http_method: "POST",
      http_status: 200,
    });
    expect(
      r.records.filter((x) => x.event_name === "authorization.decision.completed"),
    ).toHaveLength(1);
  });
});

describe("TC-API-005-204 authentication and authorization come before the body and the store (SPEC-110 §24 / §24.1)", () => {
  it("TC-API-005-204 no Authorization header is 401 AUTHENTICATION_REQUIRED, and neither the Principal source nor the store is called", async () => {
    const r = eligibilityRig();
    const res = await r.send(ELIGIBILITY_PATH, {
      method: "POST",
      headers: { Origin: WEB, "Content-Type": "application/json" },
      body: JSON.stringify(mixedBody()),
    });
    expect(res.status).toBe(401);
    expect((await errorOf(res)).code).toBe("AUTHENTICATION_REQUIRED");
    expect(r.principalReads()).toBe(0);
    expect(r.store.calls).toEqual([]);
  });

  it("TC-API-005-204 an invalid token is 401 and touches nothing", async () => {
    const r = eligibilityRig();
    const res = await r.post(mixedBody(), { Authorization: "Bearer e30.e30.YmFk" });
    expect(res.status).toBe(401);
    expect((await errorOf(res)).code).toBe("AUTHENTICATION_REQUIRED");
    expect(r.principalReads()).toBe(0);
    expect(r.store.calls).toEqual([]);
  });

  const refusals: [
    label: string,
    kind: Parameters<typeof principalRow>[0],
    status: number,
    code: string,
  ][] = [
    ["an unverified Email", "unverified", 403, "EMAIL_VERIFICATION_REQUIRED"],
    [
      "an unverified Email without a Profile (the Profile is not looked at)",
      "unverified_no_profile",
      403,
      "EMAIL_VERIFICATION_REQUIRED",
    ],
    ["an inconsistent directory row", "inconsistent", 409, "CONSISTENCY_REVIEW_REQUIRED"],
  ];
  it.each(refusals)(
    "TC-API-005-204 %s is %i %s, for a valid and an invalid body, and the store is not read",
    async (_label, kind, status, code) => {
      for (const body of [mixedBody(), {}]) {
        const r = eligibilityRig({ principal: () => principalRow(kind) });
        const res = await r.post(body);
        expect(res.status).toBe(status);
        const error = await errorOf(res);
        expect(error.code).toBe(code);
        expect(error.details).toBeNull();
        expect(r.store.calls).toEqual([]);
      }
    },
  );

  it("TC-API-005-204 a verified Email with no Business Profile is 409 STATE_CONFLICT (details null, not retryable), not 403, and nothing is provisioned (OI-4)", async () => {
    const r = eligibilityRig({ principal: () => principalRow("no_profile") });
    const res = await r.post(mixedBody());
    expect(res.status).toBe(409);
    const error = await errorOf(res);
    expect(error.code).toBe("STATE_CONFLICT");
    expect(error.retryable).toBe(false);
    expect(error.details).toBeNull();
    expect(r.store.calls).toEqual([]);
    // The Principal was resolved once; no second read follows a provision.
    expect(r.principalReads()).toBe(1);
    // The resolution failure is still recorded as a security event (SPEC-060 §27.4).
    expect(
      r.records.filter(
        (x) =>
          x.event_name === "auth.business_profile_resolution.completed" &&
          x.error_code === "BUSINESS_PROFILE_UNRESOLVED",
      ),
    ).toHaveLength(1);
    // The 409 is a fail-closed refusal like the 403 of the other Operations: exactly one
    // security.fail_closed.triggered log (it is what r39x_security_fail_closed_total counts), with the
    // response's error code (OI-16, decision of the user).
    const failClosed = r.records.filter((x) => x.event_name === "security.fail_closed.triggered");
    expect(failClosed).toHaveLength(1);
    // SPEC-160 section 17: an ordinary security rejection is WARN / REJECTED (PR #126 review).
    expect(failClosed[0]).toMatchObject({
      level: "WARN",
      result: "REJECTED",
      is_retry: false,
      error_code: "STATE_CONFLICT",
      failure_class: "SECURITY_FAILURE",
      request_id: res.headers.get("X-Request-Id"),
      operation_id: "API-PUR-ELG-001",
    });
    // No raw subject, token or target_ref reaches any log.
    const logged = JSON.stringify(r.records);
    expect(logged).not.toContain(SUBJECT);
    expect(logged).not.toContain(GOOD);
    expect(logged).not.toContain(ENTRY_REF);
    expect(logged).not.toContain(GOODS_REF);
    expect(logged).not.toContain(KARAOKE_REF);
  });

  it("TC-API-005-204 the Profile check comes before the body: no Profile and an invalid body is 409, not 400", async () => {
    const r = eligibilityRig({ principal: () => principalRow("no_profile") });
    const res = await r.post({});
    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe("STATE_CONFLICT");
  });

  it("TC-API-005-204 a Guest's invalid body is 401, an authenticated invalid body is 400 VALIDATION_FAILED with details null and no read", async () => {
    const guest = eligibilityRig();
    const refused = await guest.send(ELIGIBILITY_PATH, {
      method: "POST",
      headers: { Origin: WEB, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(refused.status).toBe(401);
    const r = eligibilityRig();
    const res = await r.post({});
    expect(res.status).toBe(400);
    const error = await errorOf(res);
    expect(error.code).toBe("VALIDATION_FAILED");
    expect(error.details).toBeNull();
    expect(r.store.calls).toEqual([]);
    // Body validation follows authentication: the Principal was resolved once.
    expect(r.principalReads()).toBe(1);
  });

  it("TC-API-005-204 a verified Principal has no way to name another subject: client authority fields are 400 and not read", async () => {
    for (const field of [
      "profile_ref",
      "customer_profile_id",
      "auth_subject",
      "unit_price",
      "owner",
    ]) {
      const r = eligibilityRig();
      const res = await r.post({ ...mixedBody(), [field]: SUBJECT });
      expect(res.status, field).toBe(400);
      expect((await errorOf(res)).code, field).toBe("VALIDATION_FAILED");
      expect(r.store.calls, field).toEqual([]);
    }
  });
});

describe("TC-API-005-204 body refusals before the store (SPEC-110 §13 / §16 / §20 / §21)", () => {
  it("TC-API-005-204 400 MALFORMED_REQUEST for broken JSON, an empty body and a duplicate key", async () => {
    for (const body of ['{"items":', "", '{"items":[],"items":[]}']) {
      const r = eligibilityRig();
      const res = await r.postRaw(body);
      expect(res.status, body).toBe(400);
      const error = await errorOf(res);
      expect(error.code, body).toBe("MALFORMED_REQUEST");
      expect(error.details, body).toBeNull();
      expect(r.store.calls, body).toEqual([]);
    }
  });

  it("TC-API-005-204 415 UNSUPPORTED_MEDIA_TYPE for text/plain, no Content-Type and a non-UTF-8 charset", async () => {
    const text = JSON.stringify(mixedBody());
    const attempts: [string, Record<string, string>][] = [
      ["text/plain", { ...bearer, Origin: WEB, "Content-Type": "text/plain" }],
      ["no content type", { ...bearer, Origin: WEB }],
      [
        "iso-8859-1",
        { ...bearer, Origin: WEB, "Content-Type": "application/json; charset=iso-8859-1" },
      ],
    ];
    for (const [label, headers] of attempts) {
      const r = eligibilityRig();
      // Bytes, so that a missing Content-Type stays missing.
      const res = await r.send(ELIGIBILITY_PATH, {
        method: "POST",
        headers,
        body: new TextEncoder().encode(text),
      });
      expect(res.status, label).toBe(415);
      expect((await errorOf(res)).code, label).toBe("UNSUPPORTED_MEDIA_TYPE");
      expect(r.store.calls, label).toEqual([]);
    }
  });

  it("TC-API-005-204 413 PAYLOAD_TOO_LARGE above 64 KiB", async () => {
    const r = eligibilityRig();
    const res = await r.postRaw(JSON.stringify({ ...mixedBody(), pad: "a".repeat(65537) }));
    expect(res.status).toBe(413);
    expect((await errorOf(res)).code).toBe("PAYLOAD_TOO_LARGE");
    expect(r.store.calls).toEqual([]);
  });

  const invalid: [label: string, body: unknown][] = [
    ["zero items", { items: [] }],
    ["a Karaoke quantity of 2", { items: [requestItem("KARAOKE", KARAOKE_REF, 2)] }],
    ["a quantity of 0", { items: [requestItem("ENTRY", ENTRY_REF, 0)] }],
    ["an unknown kind", { items: [requestItem("TICKET" as "ENTRY", ENTRY_REF)] }],
    [
      "a duplicate kind and ref",
      { items: [requestItem("ENTRY", ENTRY_REF), requestItem("ENTRY", ENTRY_REF)] },
    ],
    [
      "a duplicate that differs only by case",
      { items: [requestItem("GOODS", GOODS_REF), requestItem("GOODS", GOODS_REF.toUpperCase())] },
    ],
    ["the nil UUID", { items: [requestItem("ENTRY", "00000000-0000-0000-0000-000000000000")] }],
    ["a ref with a trailing space", { items: [requestItem("ENTRY", `${ENTRY_REF} `)] }],
  ];
  it.each(invalid)(
    "TC-API-005-204 400 VALIDATION_FAILED (details null) for %s, no read",
    async (_label, body) => {
      const r = eligibilityRig();
      const res = await r.post(body);
      expect(res.status).toBe(400);
      const error = await errorOf(res);
      expect(error.code).toBe("VALIDATION_FAILED");
      expect(error.details).toBeNull();
      expect(r.store.calls).toEqual([]);
    },
  );

  it("TC-API-005-204 fifty-one items is 400, fifty is 200", async () => {
    const make = (count: number) => ({
      items: Array.from({ length: count }, (_unused, n) =>
        requestItem(
          "ENTRY",
          `00000000-0000-4000-8000-${(0x1000 + n).toString(16).padStart(12, "0")}`,
        ),
      ),
    });
    expect((await eligibilityRig().post(make(51))).status).toBe(400);
    const fifty = eligibilityRig();
    expect((await fifty.post(make(50))).status).toBe(200);
    expect(fifty.store.calls).toHaveLength(1);
  });
});

describe("TC-API-005-204 failures map to SPEC-110 §21 / §51 and never return a part (API-PUR-ELG-001 Safety)", () => {
  it("TC-API-005-204 without the purchaseEligibility dependency the route fails closed: 503 TEMPORARY_UNAVAILABLE, before the Principal source", async () => {
    const r = eligibilityRig({ omitStore: true });
    const res = await r.post(mixedBody());
    expect(res.status).toBe(503);
    expect((await errorOf(res)).code).toBe("TEMPORARY_UNAVAILABLE");
    expect(r.principalReads()).toBe(0);
  });

  const failures = [
    ["FP.DB.INSIDE_STATEMENT", "the store is unavailable", 503, "DATABASE_TEMPORARY_FAILURE", true],
    [
      "PURCHASE.PROFILE_MISSING",
      "the Profile vanished after the guard (OI-15)",
      409,
      "STATE_CONFLICT",
      false,
    ],
    ["PURCHASE.STORE_THROWS", "an unclassified store error", 500, "INTERNAL_ERROR", false],
    // SPEC-110 §50 (UCR-110-017): a statement timeout is the existing retryable 503, because it leaves the result
    // undeterminable because of the database; it is never an empty list, a 404 or a 500.
    [
      "PURCHASE.STATEMENT_TIMEOUT",
      "the read reached statement_timeout (57014)",
      503,
      "DATABASE_TEMPORARY_FAILURE",
      true,
    ],
  ] as const;
  it.each(failures)(
    "TC-API-005-204 %s: %s is %i %s with no data",
    async (point, _label, status, code, retryable) => {
      const r = eligibilityRig();
      r.store.inject(point);
      const res = await r.post(mixedBody());
      expect(res.status).toBe(status);
      const text = await res.text();
      const parsed = JSON.parse(text) as {
        data?: unknown;
        error: { code: string; retryable: boolean; details: unknown };
      };
      expect(parsed.error.code).toBe(code);
      expect(parsed.error.retryable).toBe(retryable);
      expect(parsed.error.details).toBeNull();
      expect(parsed).not.toHaveProperty("data");
      expect(text).not.toContain("synthetic purchase store failure");
    },
  );

  it("TC-API-005-204 a Goods row without its Inventory row is 503 TEMPORARY_UNAVAILABLE (retryable) for the whole request, with no item and no other item's result", async () => {
    const store = createRecordingPurchaseEligibilityStore({
      entries: [entryRow()],
      goods: [goodsRow({ inventory: null })],
      karaoke: [karaokeRow()],
    });
    const r = eligibilityRig({ store });
    const res = await r.post(mixedBody());
    expect(res.status).toBe(503);
    const text = await res.text();
    const parsed = JSON.parse(text) as {
      error: { code: string; retryable: boolean; details: unknown };
    };
    expect(parsed.error).toMatchObject({
      code: "TEMPORARY_UNAVAILABLE",
      retryable: true,
      details: null,
    });
    expect(parsed).not.toHaveProperty("data");
    expect(text).not.toContain("SALES_STOPPED");
  });
});

describe("TC-API-005-205 route registry, unregistered purchase routes and rate limit (API-RLC-001, ACC-GEN-029, SEC-ABU-017)", () => {
  it("TC-API-005-205 ROUTES registers POST /api/v1/self/purchases/eligibility once, as API-PUR-ELG-001 in class self_read", () => {
    const found = ROUTES.filter((route) => route.path === ELIGIBILITY_PATH);
    expect(found).toEqual([
      {
        method: "POST",
        path: ELIGIBILITY_PATH,
        operationId: "API-PUR-ELG-001",
        rateLimitClass: "self_read",
      },
    ]);
    expect(ROUTES.filter((route) => route.operationId === "API-PUR-ELG-001")).toHaveLength(1);
  });

  it("TC-API-005-205 no purchase start Operation is registered in this release", () => {
    for (const operationId of [
      "API-PUR-ENTRY-001",
      "API-PUR-CART-001",
      "API-PUR-GDS-001",
      "API-PUR-KRK-001",
    ])
      expect(
        ROUTES.filter((route) => route.operationId === operationId),
        operationId,
      ).toEqual([]);
    expect(ROUTES.filter((route) => route.path.startsWith("/api/v1/self/purchases"))).toHaveLength(
      1,
    );
  });

  it.each(["entry", "cart", "goods", "karaoke"])(
    "TC-API-005-205 POST /api/v1/self/purchases/%s is 404 RESOURCE_NOT_FOUND and the store is not read (ACC-GEN-029)",
    async (name) => {
      const r = eligibilityRig();
      const res = await r.send(`/api/v1/self/purchases/${name}`, {
        method: "POST",
        headers: { ...bearer, Origin: WEB, "Content-Type": "application/json" },
        body: JSON.stringify(mixedBody()),
      });
      expect(res.status).toBe(404);
      expect((await errorOf(res)).code).toBe("RESOURCE_NOT_FOUND");
      expect(r.store.calls).toEqual([]);
    },
  );

  it("TC-API-005-205 GET on the eligibility path is 405 METHOD_NOT_ALLOWED with Allow: POST", async () => {
    const r = eligibilityRig();
    const res = await r.send(ELIGIBILITY_PATH, { headers: bearer });
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("POST");
    expect((await errorOf(res)).code).toBe("METHOD_NOT_ALLOWED");
    expect(r.store.calls).toEqual([]);
  });

  it("TC-API-005-205 with the real ROUTES every existing target (in period, ENABLED, in stock, Slot AVAILABLE) is SALES_STOPPED with a maximum of 0; a missing ref is NOT_PUBLIC_OR_NOT_FOUND only", async () => {
    const r = eligibilityRig();
    const res = await r.post({
      items: [
        requestItem("ENTRY", ENTRY_REF),
        requestItem("GOODS", GOODS_REF),
        requestItem("KARAOKE", KARAOKE_REF),
        requestItem("GOODS", MISSING_REF),
      ],
    });
    expect(res.status).toBe(200);
    expect((await res.json()).data.items).toEqual([
      STOPPED("ENTRY", ENTRY_REF),
      STOPPED("GOODS", GOODS_REF),
      STOPPED("KARAOKE", KARAOKE_REF),
      {
        kind: "GOODS",
        target_ref: MISSING_REF,
        purchasable: false,
        reasons: ["NOT_PUBLIC_OR_NOT_FOUND"],
        max_purchasable_quantity: 0,
      },
    ]);
  });

  it("TC-API-005-205 Stage 1 evaluates the self_read IP rule (240 per 60 s) and Stage 2 the subject burst 30 / 10 s and sustained 120 / 60 s", async () => {
    const r = eligibilityRig();
    expect((await r.post(mixedBody())).status).toBe(200);
    const calls = r.trs.store.calls;
    expect(calls.map((call) => call.mode)).toEqual(["admit", "admit"]);
    const shape = (rules: (typeof calls)[number]["rules"]) =>
      rules.map((rule) => [rule.limit, rule.windowMs]).sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0));
    expect(shape(calls[0]?.rules ?? [])).toEqual([[240, 60_000]]);
    expect(shape(calls[1]?.rules ?? [])).toEqual([
      [30, 10_000],
      [120, 60_000],
    ]);
  });

  it("TC-API-005-205 the Stage 1 IP limit is 429 RATE_LIMIT_EXCEEDED with an integer Retry-After, and the store is not read again", async () => {
    const r = eligibilityRig({ overrides: selfRead(30, 120, 1) });
    expect((await r.post(mixedBody())).status).toBe(200);
    const refused = await r.post(mixedBody());
    expect(refused.status).toBe(429);
    expect(refused.headers.get("Retry-After")).toMatch(/^[1-9]\d*$/);
    expect((await errorOf(refused)).code).toBe("RATE_LIMIT_EXCEEDED");
    expect(r.store.calls).toHaveLength(1);
  });

  it("TC-API-005-205 the Stage 2 subject limit is 429 RATE_LIMIT_EXCEEDED with an integer Retry-After, and the store is not read again", async () => {
    const r = eligibilityRig({ overrides: selfRead(1, 120) });
    expect((await r.post(mixedBody())).status).toBe(200);
    const refused = await r.post(mixedBody());
    expect(refused.status).toBe(429);
    expect(refused.headers.get("Retry-After")).toMatch(/^[1-9]\d*$/);
    expect((await errorOf(refused)).code).toBe("RATE_LIMIT_EXCEEDED");
    expect(r.store.calls).toHaveLength(1);
  });

  it("TC-API-005-205 a rate limit store failure is 503 TEMPORARY_UNAVAILABLE (not 429, no Retry-After) and the purchase store is not read (SEC-ABU-019)", async () => {
    const r = eligibilityRig();
    r.trs.faults.inject("FP.RATELIMIT.STORE_UNAVAILABLE");
    const res = await r.post(mixedBody());
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBeNull();
    expect((await errorOf(res)).code).toBe("TEMPORARY_UNAVAILABLE");
    expect(r.store.calls).toEqual([]);
    // The refusal came from the registered route's Stage 1 (not from an unregistered path).
    expect(completion(r.records)[0]).toMatchObject({
      operation_id: "API-PUR-ELG-001",
      http_status: 503,
    });
  });
});

const PRIVATE = "private, no-store";
describe("TC-API-005-206 Cache-Control: private, no-store on every response of the Operation (SPEC-110 API-PUR-ELG-001, SEC-API-029, OI-6)", () => {
  it("TC-API-005-206 success, validation, authentication, authorization and body refusals all carry private, no-store", async () => {
    const attempts: [string, number, () => Promise<Response>][] = [
      ["200", 200, () => eligibilityRig().post(mixedBody())],
      ["400 validation", 400, () => eligibilityRig().post({})],
      ["400 malformed", 400, () => eligibilityRig().postRaw("{")],
      [
        "401",
        401,
        () =>
          eligibilityRig().send(ELIGIBILITY_PATH, {
            method: "POST",
            headers: { Origin: WEB, "Content-Type": "application/json" },
            body: "{}",
          }),
      ],
      [
        "403",
        403,
        () => eligibilityRig({ principal: () => principalRow("unverified") }).post(mixedBody()),
      ],
      [
        "409",
        409,
        () => eligibilityRig({ principal: () => principalRow("no_profile") }).post(mixedBody()),
      ],
      [
        "413",
        413,
        () => eligibilityRig().postRaw(JSON.stringify({ ...mixedBody(), pad: "a".repeat(65537) })),
      ],
      ["415", 415, () => eligibilityRig().postRaw("{}", { "Content-Type": "text/plain" })],
    ];
    for (const [label, status, run] of attempts) {
      const res = await run();
      expect(res.status, label).toBe(status);
      expect(res.headers.get("Cache-Control"), label).toBe(PRIVATE);
    }
  });

  it("TC-API-005-206 Stage 1 and Stage 2 429 and a rate limit 503 carry private, no-store", async () => {
    const stage1 = eligibilityRig({ overrides: selfRead(30, 120, 1) });
    await stage1.post(mixedBody());
    const first = await stage1.post(mixedBody());
    expect(first.status).toBe(429);
    expect(first.headers.get("Cache-Control")).toBe(PRIVATE);
    const stage2 = eligibilityRig({ overrides: selfRead(1, 120) });
    await stage2.post(mixedBody());
    const second = await stage2.post(mixedBody());
    expect(second.status).toBe(429);
    expect(second.headers.get("Cache-Control")).toBe(PRIVATE);
    const down = eligibilityRig();
    down.trs.faults.inject("FP.RATELIMIT.STORE_UNAVAILABLE");
    const unavailable = await down.post(mixedBody());
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.get("Cache-Control")).toBe(PRIVATE);
  });

  it("TC-API-005-206 a missing dependency, a database failure, an undeterminable Goods row and a thrown error carry private, no-store", async () => {
    const missing = await eligibilityRig({ omitStore: true }).post(mixedBody());
    expect([missing.status, missing.headers.get("Cache-Control")]).toEqual([503, PRIVATE]);
    const database = eligibilityRig();
    database.store.inject("FP.DB.INSIDE_STATEMENT");
    const unavailable = await database.post(mixedBody());
    expect([unavailable.status, unavailable.headers.get("Cache-Control")]).toEqual([503, PRIVATE]);
    const inventory = eligibilityRig({
      store: createRecordingPurchaseEligibilityStore({ goods: [goodsRow({ inventory: null })] }),
    });
    const undecidable = await inventory.post(mixedBody());
    expect([undecidable.status, undecidable.headers.get("Cache-Control")]).toEqual([503, PRIVATE]);
    const thrown = eligibilityRig();
    thrown.store.inject("PURCHASE.STORE_THROWS");
    const failed = await thrown.post(mixedBody());
    expect([failed.status, failed.headers.get("Cache-Control")]).toEqual([500, PRIVATE]);
  });

  it("TC-API-005-206 a draining 503 and a Host mismatch 400 (both decided before the route) carry private, no-store", async () => {
    const draining = eligibilityRig({ drain: true });
    draining.state.draining = true;
    const drained = await draining.post(mixedBody());
    expect(drained.status).toBe(503);
    expect(drained.headers.get("Cache-Control")).toBe(PRIVATE);
    const hosted = eligibilityRig({ allowedHosts: ["api.example.test"] });
    const mismatch = await hosted.send(`https://evil.example.test${ELIGIBILITY_PATH}`, {
      method: "POST",
      headers: { ...bearer, Origin: WEB, "Content-Type": "application/json" },
      body: JSON.stringify(mixedBody()),
    });
    expect(mismatch.status).toBe(400);
    expect(mismatch.headers.get("Cache-Control")).toBe(PRIVATE);
  });

  it("TC-API-005-206 other Operations and non-Operation responses keep no-store (regression)", async () => {
    const r = eligibilityRig();
    const principal = await r.send("/api/v1/self/principal", { headers: bearer });
    expect([principal.status, principal.headers.get("Cache-Control")]).toEqual([200, "no-store"]);
    // No profiles dependency in this rig: the answer is a 503, and it stays no-store.
    const profile = await r.send("/api/v1/self/profile", { headers: bearer });
    expect(profile.headers.get("Cache-Control")).toBe("no-store");
    const event = await r.send("/api/v1/public/event");
    expect(event.headers.get("Cache-Control")).toBe("no-store");
    const unknown = await r.send("/api/v1/self/purchases/entry", {
      method: "POST",
      headers: { ...bearer, Origin: WEB, "Content-Type": "application/json" },
      body: "{}",
    });
    expect([unknown.status, unknown.headers.get("Cache-Control")]).toEqual([404, "no-store"]);
    const wrongMethod = await r.send(ELIGIBILITY_PATH, { headers: bearer });
    expect([wrongMethod.status, wrongMethod.headers.get("Cache-Control")]).toEqual([
      405,
      "no-store",
    ]);
  });
});

// Review finding A (SPEC-140 SEC-API-029, §29.2): a bulk eligibility POST is not a mutation, so it takes the
// Origin and Fetch Metadata treatment of a GET reference Operation, not that of a state-changing request.
describe("TC-API-005-204 Origin and Fetch Metadata are those of a reference Operation (SEC-API-029, §29.2)", () => {
  const json = { "Content-Type": "application/json" };
  const sendNoOrigin = (r: ReturnType<typeof eligibilityRig>, extra: Record<string, string> = {}) =>
    r.send(ELIGIBILITY_PATH, {
      method: "POST",
      headers: { ...bearer, ...json, ...extra },
      body: JSON.stringify(mixedBody()),
    });

  it("TC-API-005-204 a valid Bearer request with no Origin is 200 and reads the store once for the verified subject", async () => {
    const r = eligibilityRig();
    const res = await sendNoOrigin(r);
    expect(res.status).toBe(200);
    expect((await res.json()).data.items).toHaveLength(4);
    expect(r.store.calls).toHaveLength(1);
    expect(r.store.calls[0]?.authSubject).toBe(SUBJECT);
  });

  it("TC-API-005-204 with no Origin, authentication and the body are still checked: no Authorization is 401, an invalid body is 400, and the store is not read", async () => {
    const guest = eligibilityRig();
    const noAuth = await guest.send(ELIGIBILITY_PATH, {
      method: "POST",
      headers: json,
      body: JSON.stringify(mixedBody()),
    });
    expect(noAuth.status).toBe(401);
    expect((await errorOf(noAuth)).code).toBe("AUTHENTICATION_REQUIRED");
    expect(guest.store.calls).toEqual([]);

    const bad = eligibilityRig();
    const res = await bad.send(ELIGIBILITY_PATH, {
      method: "POST",
      headers: { ...bearer, ...json },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    expect((await errorOf(res)).code).toBe("VALIDATION_FAILED");
    expect(bad.store.calls).toEqual([]);
  });

  it("TC-API-005-204 with no Origin, a Principal that is not allowed is still refused (unverified Email 403, no Profile 409) and the store is not read", async () => {
    for (const [kind, status, code] of [
      ["unverified", 403, "EMAIL_VERIFICATION_REQUIRED"],
      ["no_profile", 409, "STATE_CONFLICT"],
    ] as const) {
      const r = eligibilityRig({ principal: () => principalRow(kind) });
      const res = await sendNoOrigin(r);
      expect(res.status, kind).toBe(status);
      expect((await errorOf(res)).code, kind).toBe(code);
      expect(r.store.calls, kind).toEqual([]);
    }
  });

  it("TC-API-005-204 an Origin that is not the configured one is 403 AUTHORIZATION_DENIED before authentication, and the store and the Principal source are not called", async () => {
    for (const origin of ["https://evil.example.com", `${WEB}/`, WEB.toUpperCase()]) {
      const r = eligibilityRig();
      const res = await sendNoOrigin(r, { Origin: origin });
      expect(res.status, origin).toBe(403);
      expect((await errorOf(res)).code, origin).toBe("AUTHORIZATION_DENIED");
      expect(r.principalReads(), origin).toBe(0);
      expect(r.store.calls, origin).toEqual([]);
    }
  });

  it("TC-API-005-204 Sec-Fetch-Site is not checked, as for a GET reference Operation: cross-site with the configured Origin, and with no Origin, is 200", async () => {
    for (const extra of [
      { Origin: WEB, "Sec-Fetch-Site": "cross-site" },
      { "Sec-Fetch-Site": "cross-site" },
      { Origin: WEB, "Sec-Fetch-Site": "none" },
    ]) {
      const r = eligibilityRig();
      const res = await sendNoOrigin(r, extra);
      expect(res.status, JSON.stringify(extra)).toBe(200);
      expect(r.store.calls, JSON.stringify(extra)).toHaveLength(1);
    }
  });

  // Review finding (PR #109, SPEC-110 §21, SEC-API-022): a method the path does not register is 405 with Allow: POST,
  // with or without Origin, since no state-changing Operation exists on this path; a mismatched Origin stays 403.
  it("TC-API-005-204 PUT, PATCH and DELETE on the eligibility path with no Origin are 405 METHOD_NOT_ALLOWED with Allow: POST, and the store is not read", async () => {
    for (const method of ["PUT", "PATCH", "DELETE"]) {
      const r = eligibilityRig();
      const res = await r.send(ELIGIBILITY_PATH, {
        method,
        headers: { ...bearer, ...json },
        body: JSON.stringify(mixedBody()),
      });
      expect(res.status, method).toBe(405);
      expect(res.headers.get("Allow"), method).toBe("POST");
      expect((await errorOf(res)).code, method).toBe("METHOD_NOT_ALLOWED");
      expect(r.store.calls, method).toEqual([]);
    }
    const r = eligibilityRig();
    const res = await r.send(ELIGIBILITY_PATH, {
      method: "PUT",
      headers: { ...bearer, ...json, Origin: "https://evil.example.com" },
      body: "{}",
    });
    expect(res.status).toBe(403);
    expect((await errorOf(res)).code).toBe("AUTHORIZATION_DENIED");
  });

  it("TC-API-005-204 regression: PATCH /api/v1/self/profile and POST /api/v1/self/profile/provision with no Origin are still 403 AUTHORIZATION_DENIED, and so is a cross-site Origin-matched PATCH", async () => {
    const attempts: [string, string, Record<string, string>][] = [
      ["PATCH", "/api/v1/self/profile", {}],
      ["POST", "/api/v1/self/profile/provision", {}],
      ["PATCH", "/api/v1/self/profile", { Origin: WEB, "Sec-Fetch-Site": "cross-site" }],
    ];
    for (const [method, path, extra] of attempts) {
      const r = eligibilityRig();
      const res = await r.send(path, {
        method,
        headers: { ...bearer, ...json, ...extra },
        body: "{}",
      });
      expect(res.status, `${method} ${path} ${JSON.stringify(extra)}`).toBe(403);
      expect((await errorOf(res)).code).toBe("AUTHORIZATION_DENIED");
      expect(r.principalReads()).toBe(0);
      expect(r.store.calls).toEqual([]);
    }
  });
});
