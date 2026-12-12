import { describe, expect, it } from "vitest";
import {
  ATTEMPT_REF,
  awaitingContext,
  CASE_REF_ENT,
  CASE_REF_GDS,
  errorOf,
  foundContext,
  KEY,
  MISSING_ORDER_REF,
  ORDER_REF,
  orderCancelRig,
  PROFILE_REF,
  principalRow,
  releasedResult,
  reviewOf,
  reviewRequiredResult,
  SESSION_ID,
  SUBJECT,
  WEB,
} from "../harness/api/order-cancel-rig.ts";

// PR-L1-2e-3 C1 (TC-API-003-203 security half, TC-SEC-API-029-202, G5, critical): API-ORD-002 on createApp with a recording
// stand-in of the store, the scripted Provider port and the in-memory rate limit (no database). SPEC-140 SEC-API-029 (a
// response and a log carry no Stripe Session ID, Attempt reference, Case reference, Internal ID or raw key), SEC-WEB-009 and
// SEC-AUTH-013 (Q-D=A, decided 2026-12-12: every response of the Operation carries `Cache-Control: no-store, private,
// max-age=0` and `Pragma: no-cache`, each as one line), SEC-API-004 / 005 (the Origin check of a state-changing request),
// SPEC-110 §30 Auth (the 404 of a missing Order and of another Profile's Order are the same), §24.1, API-RLC-006 and
// SEC-ABU-029. The route exists only when the app is given the Provider port (Q8-A, Q-A=A). Written before the route exists:
// the path is 404 until PR-L1-2e-3 C4. Synthetic data only.

function headerPairs(res: Response): [string, string][] {
  const pairs: [string, string][] = [];
  res.headers.forEach((value, name) => {
    pairs.push([name, value]);
  });
  return pairs;
}
const headerLines = (res: Response) =>
  headerPairs(res)
    .map(([name, value]) => `${name}: ${value}`)
    .join("\n");
const CACHE = "no-store, private, max-age=0";
const PRAGMA = "no-cache";
const EVIL = "https://evil.example.com";
const FAIL_CLOSED = "security.fail_closed.triggered";
const stage3Limit = (limit: number) => ({
  purchase_checkout: {
    burst_limit: 3,
    sustained_limit: 12,
    additional: { "purchase_checkout.resource": { limit, window_seconds: 60 } },
  },
});
/** Everything that must never reach a body or a log line of this Operation (SEC-API-029, SPEC-110 §29 and §49). */
const SECRETS = [SESSION_ID, "cs_test_", ATTEMPT_REF, CASE_REF_ENT, CASE_REF_GDS, KEY, SUBJECT];

describe("TC-SEC-API-029-202 every response of API-ORD-002 carries the two protective headers and nothing it must not show (SEC-WEB-009, SEC-AUTH-013, SEC-API-029, Q-D=A)", () => {
  type Build = () => { r: ReturnType<typeof orderCancelRig>; send: () => Promise<Response> };
  const cases: [string, number, Build][] = [
    [
      "200 released",
      200,
      () => {
        const r = orderCancelRig();
        r.store.respond("context", awaitingContext());
        r.store.respond("release", releasedResult());
        return { r, send: () => r.cancel(ORDER_REF) };
      },
    ],
    [
      "400 key",
      400,
      () => {
        const r = orderCancelRig();
        return { r, send: () => r.cancel(ORDER_REF, { "Idempotency-Key": "short" }) };
      },
    ],
    [
      "401",
      401,
      () => {
        const r = orderCancelRig();
        return { r, send: () => r.cancel(ORDER_REF, { Authorization: undefined }) };
      },
    ],
    [
      "403 unverified Email",
      403,
      () => {
        const r = orderCancelRig({ principal: () => principalRow("unverified") });
        return { r, send: () => r.cancel(ORDER_REF) };
      },
    ],
    [
      "404 missing Order",
      404,
      () => {
        const r = orderCancelRig();
        r.store.respond("context", { kind: "not_found" });
        return { r, send: () => r.cancel(MISSING_ORDER_REF) };
      },
    ],
    [
      "409 PAID",
      409,
      () => {
        const r = orderCancelRig();
        r.store.respond("context", awaitingContext());
        r.closer.fallback({ kind: "PAID" });
        return { r, send: () => r.cancel(ORDER_REF) };
      },
    ],
    [
      "409 key reused",
      409,
      () => {
        const r = orderCancelRig();
        r.store.respond("context", awaitingContext());
        r.store.respond("readRecord", { status: "reused" });
        return { r, send: () => r.cancel(ORDER_REF) };
      },
    ],
    [
      "409 consistency review",
      409,
      () => {
        const r = orderCancelRig();
        r.store.respond("context", awaitingContext());
        r.store.respond("release", reviewRequiredResult([reviewOf()]));
        return { r, send: () => r.cancel(ORDER_REF) };
      },
    ],
    [
      "424 Provider unresolved",
      424,
      () => {
        const r = orderCancelRig();
        r.store.respond("context", awaitingContext());
        r.closer.fallback({ kind: "UNRESOLVED" });
        return { r, send: () => r.cancel(ORDER_REF) };
      },
    ],
    [
      "500 port threw",
      500,
      () => {
        const r = orderCancelRig();
        r.store.respond("context", awaitingContext());
        r.closer.fallback({ kind: "throw", error: new Error(`failure ${SESSION_ID}`) });
        return { r, send: () => r.cancel(ORDER_REF) };
      },
    ],
    [
      "500 no active Binding",
      500,
      () => {
        const r = orderCancelRig();
        r.store.respond(
          "context",
          foundContext("AWAITING_PAYMENT", {
            attempts: [{ ref: ATTEMPT_REF, creationResult: "SUCCEEDED" }],
          }),
        );
        return { r, send: () => r.cancel(ORDER_REF) };
      },
    ],
    [
      "503 database",
      503,
      () => {
        const r = orderCancelRig();
        r.store.respond("context", awaitingContext());
        r.store.respond("record", { status: "unavailable" });
        return { r, send: () => r.cancel(ORDER_REF) };
      },
    ],
  ];

  it.each(cases)(
    "TC-SEC-API-029-202 %s (%i): `Cache-Control: no-store, private, max-age=0` and `Pragma: no-cache` as one line each; no Session ID, Attempt reference, Case reference, Auth Subject or key in the body, the headers or any log line",
    async (_name, status, build) => {
      const { r, send } = build();
      const res = await send();
      expect(res.status).toBe(status);
      expect(res.headers.get("Cache-Control")).toBe(CACHE);
      expect(res.headers.get("Pragma")).toBe(PRAGMA);
      const text = await res.text();
      const headers = headerLines(res);
      for (const secret of SECRETS) {
        expect(text, `body ${secret}`).not.toContain(secret);
        expect(headers, `headers ${secret}`).not.toContain(secret);
        for (const line of r.lines) {
          // The lifecycle line itself names the Case in target_ref / consistency_review_ref (SPEC-160 OBS-REC-006, TC-OBS-REC-005-003);
          // every other line, and every other marker in that line, must not carry it.
          const isCaseRef = secret === CASE_REF_ENT || secret === CASE_REF_GDS;
          if (isCaseRef && line.includes("consistency_review.lifecycle.changed")) continue;
          expect(line, `log ${secret}`).not.toContain(secret);
        }
      }
    },
  );

  it("TC-SEC-API-029-202 429 (Stage 3 over its limit) carries the same headers and a Retry-After, and the store and the port are not reached by the refused request", async () => {
    const r = orderCancelRig({ overrides: stage3Limit(1) });
    r.store.respond("context", foundContext());
    expect((await r.cancel(ORDER_REF)).status).toBe(200);
    const calls = [r.store.calls.readRecord.length, r.store.calls.release.length];
    const res = await r.cancel(ORDER_REF);
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).not.toBeNull();
    expect(res.headers.get("Cache-Control")).toBe(CACHE);
    expect(res.headers.get("Pragma")).toBe(PRAGMA);
    expect([r.store.calls.readRecord.length, r.store.calls.release.length]).toEqual(calls);
    expect(r.closer.calls).toEqual([]);
  });

  it("TC-SEC-API-029-202 the success body is exactly the seven keys of an API-ORD-001 item: no Internal ID, no owner, no Stripe object, no Attempt, no Binding, no record, no Case", async () => {
    const r = orderCancelRig();
    r.store.respond("context", awaitingContext());
    r.store.respond("release", releasedResult());
    const res = await r.cancel(ORDER_REF);
    const body = (await res.json()) as {
      data: Record<string, unknown>;
      meta: Record<string, unknown>;
    };
    expect(Object.keys(body).sort()).toEqual(["data", "meta"]);
    expect(Object.keys(body.meta)).toEqual(["request_id"]);
    expect(Object.keys(body.data).sort()).toEqual([
      "created_at",
      "items",
      "order_ref",
      "outcome",
      "purpose",
      "state",
      "total",
    ]);
    for (const item of body.data.items as Record<string, unknown>[])
      expect(Object.keys(item).sort()).toEqual(["kind", "name", "quantity"]);
  });
});

describe("TC-API-003-203 authorization, owner-safety and the Origin of API-ORD-002 (SPEC-110 §30 Auth, §21, §24, §24.1, API-RLC-006, SEC-ABU-029, AR-OWN-001..007, DEV-API-005, PAY-AZ-004 / 005, SEC-API-004 / 005)", () => {
  it("TC-API-003-203 a missing Order and another Profile's Order are indistinguishable: the same status, the same body but for request_id and the same headers but for X-Request-Id; Stage 3 is not consumed; no write, no port call", async () => {
    const snapshot = async (orderRef: string) => {
      const r = orderCancelRig();
      r.store.respond("context", { kind: "not_found" });
      const res = await r.cancel(orderRef);
      const { error } = (await res.json()) as { error: Record<string, unknown> };
      const { request_id: _id, ...rest } = error;
      const headers = headerPairs(res).filter(([name]) => name !== "x-request-id");
      return { status: res.status, body: rest, headers, r };
    };
    const missing = await snapshot(MISSING_ORDER_REF);
    const foreign = await snapshot(ORDER_REF);
    expect(missing.status).toBe(404);
    expect({ ...foreign, r: undefined }).toEqual({ ...missing, r: undefined });
    for (const { r } of [missing, foreign]) {
      expect(r.resourceCalls()).toEqual([]);
      expect(r.store.writes()).toBe(0);
      expect(r.closer.calls).toEqual([]);
      expect(r.store.calls.readRecord).toEqual([]);
    }
  });

  it("TC-API-003-203 the selector is the verified Principal's Profile only: a Profile, owner or customer named in the query, a header or the path's neighbours changes nothing, and the lookup gets the verified Profile", async () => {
    const r = orderCancelRig();
    r.store.respond("context", foundContext());
    await r.cancel(
      ORDER_REF,
      { "X-Profile-Ref": "00000000-0000-4000-8000-0000000000a4", "X-Customer": "1" },
      {},
      "?profile_ref=00000000-0000-4000-8000-0000000000a4&customer_profile_id=1",
    );
    expect(r.store.calls.context).toEqual([{ profileRef: PROFILE_REF, orderRef: ORDER_REF }]);
    for (const input of r.store.calls.release) {
      expect(input.actor).toEqual({ kind: "CUSTOMER", principalProfileRef: PROFILE_REF });
    }
  });

  it("TC-API-003-203 a Principal that fails closed does not reach the lookup: an unverified Email is 403 EMAIL_VERIFICATION_REQUIRED, no Business Profile is 403, (never a 404, never a 400 first)", async () => {
    const cases: [string, ReturnType<typeof orderCancelRig>, number, string][] = [
      [
        "unverified",
        orderCancelRig({ principal: () => principalRow("unverified") }),
        403,
        "EMAIL_VERIFICATION_REQUIRED",
      ],
      [
        "no profile",
        orderCancelRig({ principal: () => principalRow("no_profile") }),
        403,
        "AUTHORIZATION_DENIED",
      ],
    ];
    for (const [name, r, status, code] of cases) {
      const res = await r.cancel(ORDER_REF, { "Idempotency-Key": undefined });
      expect(res.status, name).toBe(status);
      expect((await errorOf(res)).code, name).toBe(code);
      expect(r.store.calls.context, name).toEqual([]);
    }
  });

  it("TC-API-003-203 the Origin of a state-changing request is checked first: no Origin and a foreign Origin are 403 AUTHORIZATION_DENIED, cross-site is 403 with the Web Origin; the Principal source, the store and the port are not called", async () => {
    for (const extra of [
      { Origin: undefined },
      { Origin: EVIL },
      { Origin: WEB, "Sec-Fetch-Site": "cross-site" },
    ]) {
      const r = orderCancelRig();
      const res = await r.cancel(ORDER_REF, extra);
      expect(res.status, JSON.stringify(extra)).toBe(403);
      expect((await errorOf(res)).code).toBe("AUTHORIZATION_DENIED");
      expect(r.principalReads()).toBe(0);
      expect(r.store.sequence).toEqual([]);
      expect(r.closer.calls).toEqual([]);
      expect(
        r.records.filter((record) => record.event_name === FAIL_CLOSED).length,
      ).toBeGreaterThanOrEqual(1);
    }
  });

  it("TC-API-003-203 without the Provider port the path is not registered: 404 RESOURCE_NOT_FOUND with no Origin as well (a path no route matches is 404 whatever the Origin), reading nothing", async () => {
    const r = orderCancelRig({ omitOrderCancellation: true });
    for (const extra of [{}, { Origin: undefined }]) {
      const res = await r.cancel(ORDER_REF, extra);
      expect(res.status).toBe(404);
      expect((await errorOf(res)).code).toBe("RESOURCE_NOT_FOUND");
    }
    expect(r.principalReads()).toBe(0);
    expect(r.store.sequence).toEqual([]);
  });

  it("TC-API-003-203 the other methods of the path are refused: GET, PUT, PATCH and DELETE on …/cancel are 405 METHOD_NOT_ALLOWED with Allow: POST (SPEC-110 §21) and never reach the store; the Operation answers POST only", async () => {
    const r = orderCancelRig();
    for (const method of ["GET", "PUT", "PATCH", "DELETE"]) {
      const res = await r.send(`/api/v1/self/orders/${ORDER_REF}/cancel`, {
        method,
        headers: {
          Authorization: "Bearer e30.e30.c2ln",
          Origin: WEB,
          "Content-Type": "application/json",
        },
        ...(method === "GET" ? {} : { body: "{}" }),
      });
      expect(res.status, method).toBe(405);
      expect(res.headers.get("Allow"), method).toBe("POST");
      expect((await errorOf(res)).code, method).toBe("METHOD_NOT_ALLOWED");
    }
    expect(r.store.sequence).toEqual([]);
  });
});
