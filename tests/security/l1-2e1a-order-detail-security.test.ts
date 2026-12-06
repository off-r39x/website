import { orderStatusResponseSchema } from "@off-r39x/api-contract";
import { assertRouteRegistry } from "@off-r39x/security";
import { describe, expect, it } from "vitest";
import { classifyRequest, LOGGED_ROUTE_TEMPLATES, ROUTES } from "../../apps/api/src/api/routes.ts";
import {
  bearer,
  confirmedRow,
  createRecordingOwnerOrderStore,
  karaokeRow,
  LETTERED_ORDER_REF,
  MISSING_ORDER_REF,
  ORDER_REF,
  orderPath,
  ownerOrderRig,
  PROFILE_REF,
  principalRow,
  storedConfirmed,
  storedKaraoke,
  WEB,
} from "../harness/api/owner-order-detail.ts";
import {
  createRecordingPurchaseEligibilityStore,
  ELIGIBILITY_PATH,
  mixedBody,
} from "../harness/api/purchase-eligibility.ts";

// PR-L1-2e-1a C1 (TC-SEC-API-029-201, G5, the detail only: 2e-1b adds the list). SPEC-140 SEC-WEB-009 / SEC-API-029 /
// SEC-AUTH-013 and SPEC-110 §21 / §56.1 for API-ORD-003 (Q6-A, plan C-1a steps 9, 10 and 11): every response of the
// Operation, whatever produced it, carries `Cache-Control: no-store, private, max-age=0` and `Pragma: no-cache`, each as a
// single line (an equality check on the exact value also catches a header that was appended twice, because a duplicated
// header is read back as "a, a"). The Operation is registered in the base ROUTES as class self_read with no resource
// reference (Stage 3 has nothing to read), and the body names no Internal ID, Stripe ID or address. Written before the
// route, the header table and the Pragma exist, so each case fails until PR-L1-2e-1a C4. Synthetic data only.

const CACHE = "no-store, private, max-age=0";
const PRAGMA = "no-cache";
const selfRead = (burst: number, sustained: number, ip = 240) => ({
  self_read: {
    burst_limit: burst,
    sustained_limit: sustained,
    additional: { "self_read.ip": { limit: ip, window_seconds: 60 } },
  },
});
const headersOf = (res: Response) => [res.headers.get("Cache-Control"), res.headers.get("Pragma")];
const protectedHeaders = [CACHE, PRAGMA];

describe("TC-SEC-API-029-201 (a) every response of API-ORD-003 carries the two protective headers, as one line each (SEC-WEB-009, SEC-AUTH-013, Q6-A)", () => {
  it("TC-SEC-API-029-201 200, 404, 400, 401 and both 403s", async () => {
    const attempts: [string, number, () => Promise<Response>][] = [
      ["200", 200, () => ownerOrderRig().get(ORDER_REF)],
      ["404 missing", 404, () => ownerOrderRig().get(MISSING_ORDER_REF)],
      [
        "404 another Profile's",
        404,
        () =>
          ownerOrderRig({
            store: createRecordingOwnerOrderStore([
              storedConfirmed("00000000-0000-4000-8000-0000000000a4"),
            ]),
          }).get(ORDER_REF),
      ],
      ["400 reference", 400, () => ownerOrderRig().get("not-a-uuid")],
      ["401 no token", 401, () => ownerOrderRig().get(ORDER_REF, "", {})],
      [
        "401 bad token",
        401,
        () => ownerOrderRig().get(ORDER_REF, "", { Authorization: "Bearer e30.e30.YmFk" }),
      ],
      [
        "403 unverified Email",
        403,
        () => ownerOrderRig({ principal: () => principalRow("unverified") }).get(ORDER_REF),
      ],
      [
        "403 no Profile",
        403,
        () => ownerOrderRig({ principal: () => principalRow("no_profile") }).get(ORDER_REF),
      ],
    ];
    for (const [label, status, run] of attempts) {
      const res = await run();
      expect(res.status, label).toBe(status);
      expect(headersOf(res), label).toEqual(protectedHeaders);
    }
  });

  it("TC-SEC-API-029-201 a missing dependency (503), a database failure (503), a thrown error (500) and a row that fails the schema (500)", async () => {
    const missing = await ownerOrderRig({ omitStore: true }).get(ORDER_REF);
    expect([missing.status, ...headersOf(missing)]).toEqual([503, CACHE, PRAGMA]);
    const database = ownerOrderRig();
    database.store.inject("FP.DB.INSIDE_STATEMENT");
    const unavailable = await database.get(ORDER_REF);
    expect([unavailable.status, ...headersOf(unavailable)]).toEqual([503, CACHE, PRAGMA]);
    const timeout = ownerOrderRig();
    timeout.store.inject("ORDER.STATEMENT_TIMEOUT");
    const timedOut = await timeout.get(ORDER_REF);
    expect([timedOut.status, ...headersOf(timedOut)]).toEqual([503, CACHE, PRAGMA]);
    const thrown = ownerOrderRig();
    thrown.store.inject("ORDER.STORE_THROWS");
    const failed = await thrown.get(ORDER_REF);
    expect([failed.status, ...headersOf(failed)]).toEqual([500, CACHE, PRAGMA]);
    const [line] = confirmedRow().lines;
    if (!line) throw new Error("fixture");
    const invalid = ownerOrderRig({
      store: createRecordingOwnerOrderStore([
        { ...storedConfirmed(), order: confirmedRow({ lines: [{ ...line, quantity: 0 }] }) },
      ]),
    });
    const mismatch = await invalid.get(ORDER_REF);
    expect([mismatch.status, ...headersOf(mismatch)]).toEqual([500, CACHE, PRAGMA]);
  });

  it("TC-SEC-API-029-201 the Stage 1 and Stage 2 429 and a rate limit store failure (503)", async () => {
    const stage1 = ownerOrderRig({ overrides: selfRead(30, 120, 1) });
    await stage1.get(ORDER_REF);
    const first = await stage1.get(ORDER_REF);
    expect([first.status, ...headersOf(first)]).toEqual([429, CACHE, PRAGMA]);
    const stage2 = ownerOrderRig({ overrides: selfRead(1, 120) });
    await stage2.get(ORDER_REF);
    const second = await stage2.get(ORDER_REF);
    expect([second.status, ...headersOf(second)]).toEqual([429, CACHE, PRAGMA]);
    const down = ownerOrderRig();
    down.trs.faults.inject("FP.RATELIMIT.STORE_UNAVAILABLE");
    const unavailable = await down.get(ORDER_REF);
    expect([unavailable.status, ...headersOf(unavailable)]).toEqual([503, CACHE, PRAGMA]);
  });

  it("TC-SEC-API-029-201 a draining 503 and a Host mismatch 400, both decided before the route", async () => {
    const draining = ownerOrderRig({ drain: true });
    draining.state.draining = true;
    const drained = await draining.get(ORDER_REF);
    expect([drained.status, ...headersOf(drained)]).toEqual([503, CACHE, PRAGMA]);
    const hosted = ownerOrderRig({ allowedHosts: ["api.example.test"] });
    const mismatch = await hosted.send(`https://evil.example.test${orderPath(ORDER_REF)}`, {
      headers: { ...bearer, Origin: WEB },
    });
    expect([mismatch.status, ...headersOf(mismatch)]).toEqual([400, CACHE, PRAGMA]);
  });

  it("TC-SEC-API-029-201 a request with a query, an upper-case reference and a 200 repeated are the same", async () => {
    expect(LETTERED_ORDER_REF.toUpperCase()).not.toBe(LETTERED_ORDER_REF);
    const r = ownerOrderRig({
      store: createRecordingOwnerOrderStore([
        storedConfirmed(),
        { ...storedConfirmed(), order: confirmedRow({ orderRef: LETTERED_ORDER_REF }) },
      ]),
    });
    for (const [reference, query] of [
      [LETTERED_ORDER_REF.toUpperCase(), ""],
      [ORDER_REF, "?session_id=cs_test_synthetic&foo=1"],
    ] as const) {
      const res = await r.get(reference, query);
      expect([res.status, ...headersOf(res)], reference + query).toEqual([200, CACHE, PRAGMA]);
    }
  });
});

describe("TC-SEC-API-029-201 (b) other Operations keep their values (regression)", () => {
  it("TC-SEC-API-029-201 the purchase eligibility Operation stays `private, no-store` with no Pragma; public reads, the health check, principal and profile stay `no-store` with no Pragma", async () => {
    const r = ownerOrderRig({
      dependencies: { purchaseEligibility: createRecordingPurchaseEligibilityStore() },
    });
    const eligibility = await r.send(ELIGIBILITY_PATH, {
      method: "POST",
      headers: { ...bearer, Origin: WEB, "Content-Type": "application/json" },
      body: JSON.stringify(mixedBody()),
    });
    expect([eligibility.status, ...headersOf(eligibility)]).toEqual([
      200,
      "private, no-store",
      null,
    ]);
    for (const path of [
      "/api/v1/public/event",
      "/internal/health/live",
      "/internal/health/ready",
      "/api/v1/self/principal",
      "/api/v1/self/profile",
    ]) {
      const res = await r.send(path, { headers: bearer });
      expect(res.headers.get("Cache-Control"), path).toBe("no-store");
      expect(res.headers.get("Pragma"), path).toBeNull();
    }
    const unknown = await r.send("/api/v1/self/orders", { headers: bearer });
    expect([unknown.status, ...headersOf(unknown)]).toEqual([404, "no-store", null]);
    const elsewhere = await r.send("/api/v1/missing", { headers: bearer });
    expect([elsewhere.status, ...headersOf(elsewhere)]).toEqual([404, "no-store", null]);
  });
});

describe("TC-SEC-API-029-201 (c) the route registry (API-RLC-001, DEV-RLM-005, SPEC-110 §56.1)", () => {
  const TEMPLATE = "/api/v1/self/orders/:order_ref";
  it("TC-SEC-API-029-201 the base ROUTES has GET /api/v1/self/orders/:order_ref once, as API-ORD-003 in class self_read, with no resource reference (Stage 3 has nothing to read)", () => {
    const matches = ROUTES.filter((route) => route.path === TEMPLATE);
    expect(matches).toEqual([
      { method: "GET", path: TEMPLATE, operationId: "API-ORD-003", rateLimitClass: "self_read" },
    ]);
    expect(matches[0]).not.toHaveProperty("resourceReferences");
    expect(ROUTES.filter((route) => route.operationId === "API-ORD-003")).toHaveLength(1);
  });

  it("TC-SEC-API-029-201 classifyRequest gives a concrete path self_read and API-ORD-003 for GET only, and the collection path no class", () => {
    expect(classifyRequest("GET", `/api/v1/self/orders/${ORDER_REF}`)).toEqual({
      classId: "self_read",
      operationId: "API-ORD-003",
    });
    expect(LETTERED_ORDER_REF.toUpperCase()).not.toBe(LETTERED_ORDER_REF);
    expect(
      classifyRequest("GET", `/api/v1/self/orders/${LETTERED_ORDER_REF.toUpperCase()}`),
    ).toEqual({
      classId: "self_read",
      operationId: "API-ORD-003",
    });
    for (const method of ["POST", "PUT", "PATCH", "DELETE"])
      expect(classifyRequest(method, `/api/v1/self/orders/${ORDER_REF}`), method).toBeUndefined();
    expect(classifyRequest("GET", "/api/v1/self/orders")).toBeUndefined();
    expect(classifyRequest("GET", `/api/v1/self/orders/${ORDER_REF}/cancel`)).toBeUndefined();
  });

  it("TC-SEC-API-029-201 assertRouteRegistry accepts the base ROUTES, and the template is one of the logged http_route values", () => {
    expect(() => assertRouteRegistry(ROUTES)).not.toThrow();
    expect(LOGGED_ROUTE_TEMPLATES).toContain(TEMPLATE);
  });
});

describe("TC-SEC-API-029-201 (d) the 200 body shows no internal identifier, Stripe ID or address (SEC-API-029, UCR-110-019, §55)", () => {
  const TOP_KEYS = [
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
  ];
  /** Walks a 200 body: the key set is the schema's, and no value or key looks like an internal identifier. */
  async function inspect(res: Response) {
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Record<string, unknown> };
    expect(orderStatusResponseSchema.safeParse(body.data).success).toBe(true);
    expect(Object.keys(body.data).sort()).toEqual(TOP_KEYS);
    const numbers: string[] = [];
    const strings: string[] = [];
    const keys: string[] = [];
    const walk = (value: unknown, key: string) => {
      if (typeof value === "number") numbers.push(key);
      else if (typeof value === "string") strings.push(value);
      else if (Array.isArray(value)) for (const item of value) walk(item, key);
      else if (value && typeof value === "object")
        for (const [k, v] of Object.entries(value)) {
          keys.push(k);
          walk(v, k);
        }
    };
    walk(body.data, "data");
    expect([...new Set(numbers)].sort()).toEqual(["line_no", "quantity"]);
    for (const text of strings) {
      expect(text, text).not.toMatch(/^(cs|pi|ch|re|evt|cus|sub|in)_/);
      expect(text, text).not.toContain("@");
    }
    for (const key of keys)
      expect(key, key).not.toMatch(
        /(^|_)(id|ids|email|recipient|address|customer)$|^(id|customer_profile_id)$/,
      );
    expect(keys).not.toContain("id");
    expect(strings).not.toContain(PROFILE_REF);
    return body.data;
  }

  it("TC-SEC-API-029-201 the key set equals the schema's, the body parses with it, no value is a number except line_no and quantity, and no string looks like a Stripe ID or an address", async () => {
    await inspect(await ownerOrderRig().get(ORDER_REF));
  });

  it("TC-SEC-API-029-201 a Karaoke body (plan v6.3): the same key set, items[].slot has exactly usage_start and usage_end, no number but line_no and quantity, and the 200 carries both protective headers", async () => {
    const r = ownerOrderRig({ store: createRecordingOwnerOrderStore([storedKaraoke()]) });
    const res = await r.get(ORDER_REF);
    expect(headersOf(res)).toEqual(protectedHeaders);
    const data = (await inspect(res)) as { items: { kind: string; slot: unknown }[] };
    expect(data.items.map((item) => item.kind)).toEqual(["KARAOKE"]);
    for (const item of data.items)
      expect(Object.keys(item.slot as object).sort()).toEqual(["usage_end", "usage_start"]);
    const entry = await inspect(await ownerOrderRig().get(ORDER_REF));
    for (const item of (entry as { items: { slot: unknown }[] }).items)
      expect(item.slot).toBeNull();
  });

  it("TC-SEC-API-029-201 a Karaoke body in a State other than CONFIRMED has the same shape (slot present, reservation_ref null, receipt null), and a Karaoke 404 is the same as any other and carries both headers", async () => {
    const unconfirmed = ownerOrderRig({
      store: createRecordingOwnerOrderStore([
        { ...storedKaraoke(), order: karaokeRow({ state: "AWAITING_PAYMENT" }) },
      ]),
    });
    const data = (await inspect(await unconfirmed.get(ORDER_REF))) as {
      entitlements: { reservation_ref: unknown };
      receipt: unknown;
      items: { slot: unknown }[];
    };
    expect(data.entitlements.reservation_ref).toBeNull();
    expect(data.receipt).toBeNull();
    expect(data.items[0]?.slot).not.toBeNull();
    const foreign = ownerOrderRig({
      store: createRecordingOwnerOrderStore([
        storedKaraoke("00000000-0000-4000-8000-0000000000a4"),
      ]),
    });
    const res = await foreign.get(ORDER_REF);
    expect([res.status, ...headersOf(res)]).toEqual([404, CACHE, PRAGMA]);
    const text = await res.text();
    for (const word of ["usage_start", "reservation_ref", "KARAOKE", "slot"])
      expect(text, word).not.toContain(word);
  });
});
