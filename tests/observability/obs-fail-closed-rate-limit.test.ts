// PR-A C2 (TC-OBS-SEC-010-005, G7): security.fail_closed.triggered of the rate_limit control (SPEC-160 v2.7.0 section
// 22.2 and section 24.1: store_unavailable, a Client IP that cannot be derived (SEC-API-031), and a rate limit
// configuration that is missing while a request is handled (SEC-ABU-031); OBS-SEC-010 clause 3, OBS-SEC-011,
// SEC-ABU-019, OBS-SEC-009). The event carries the Operation ID of the matching route, or HTTP.UNMATCHED_ROUTE with no
// execution id for a request that matches no Operation. An undeterminable Client IP is still not a store decision:
// it adds no count to r39x_rate_limit_decisions_total and never reaches the store. No IP, Subject or key reaches a log.
// A route that matches but has no Operation ID (`/auth/*`, SPEC-110 section 23.1) is a request that matches no Operation:
// HTTP.UNMATCHED_ROUTE with no execution id (OBS-SEC-011 clause 2; decision of the user, 2026-12-01).
// Hono rigs with the in-memory store double and DI fault injection (FP.RATELIMIT.*); synthetic data only.
//
// Written before the implementation: every case that expects an event fails until PR-A C3 to C5.
import { randomUUID } from "node:crypto";
import { type Handler, Hono } from "hono";
import { describe, expect, it } from "vitest";
import { type ApiEnvironment, ApiFailure } from "../../apps/api/src/api/app.ts";
import { requestContextMiddleware } from "../../apps/api/src/api/middleware/request-context.ts";
import {
  createPrincipalRateLimitHooks,
  createRateLimitMetricsObserver,
  createRateLimitStageOne,
  markAuthorizationConfirmed,
  requireResourceRateLimit,
  requireWebhookGlobalRateLimit,
} from "../../apps/api/src/api/rate-limit.ts";
import type { RouteClassification } from "../../apps/api/src/api/routes.ts";
import { AuthFailure } from "../../packages/auth/src/index.ts";
import { createLogger, createRateLimitMetrics } from "../../packages/observability/src/index.ts";
import { RATE_LIMIT_CLASS_IDS, type RouteClassId } from "../../packages/security/src/index.ts";
import {
  EVIL_HOST,
  EVIL_ORIGIN,
  FAIL_CLOSED_EVENT,
  failClosedRig,
  PEER_IP,
  UUID,
  WEB,
} from "../harness/api/fail-closed-rig.ts";
import { createTestRateLimit, peer, type TestRateLimit } from "../harness/rate-limit/api.ts";

const SUBJECT = "00000000-0000-4000-8000-0000000006a1";
const ENTRY_OPERATION = "API-PUR-ENTRY-001";

interface MiniOptions {
  readonly operationId?: string;
  readonly noLimiter?: boolean;
}
/** The Stage 1 rig of the rate limit tests: routes by prefix, the real middleware, a recording schema-checked logger. */
function mini(
  trs: TestRateLimit,
  routes: Record<string, RouteClassId>,
  options: MiniOptions = {},
  setup: (app: Hono<ApiEnvironment>) => void = () => {},
) {
  const lines: string[] = [];
  const metrics = createRateLimitMetrics({ environment: "test", classIds: RATE_LIMIT_CLASS_IDS });
  const app = new Hono<ApiEnvironment>();
  const logger = createLogger(
    { service: "API", environment: "test", actor_type: "GUEST" },
    (line) => {
      lines.push(line);
    },
  );
  app.use("*", async (c, next) => {
    c.set("requestId", randomUUID());
    c.set("logger", logger);
    await next();
    // The completion log of the real app: its Operation is the request's own, never an internal key.
    logger.log({
      event_name: "http.request.completed",
      level: "INFO",
      result: "SUCCESS",
      is_retry: false,
      request_id: c.get("requestId"),
      ...(c.get("operationId") && c.get("operationExecutionId")
        ? {
            operation_id: c.get("operationId") as string,
            operation_execution_id: c.get("operationExecutionId") as string,
          }
        : {}),
      http_method: "GET",
      http_route: "/",
      http_status: c.res.status,
    });
  });
  app.use(
    "*",
    createRateLimitStageOne({
      rateLimit: options.noLimiter ? undefined : trs.rateLimit,
      classify: (_method, path) => {
        const classId = routes[path.split("/").slice(0, 2).join("/")];
        return classId ? { classId, operationId: options.operationId ?? null } : undefined;
      },
    }),
  );
  app.onError((error, c) => {
    if (error instanceof ApiFailure) return c.json({ code: error.code }, 503);
    return c.json({ code: "INTERNAL_ERROR" }, 500);
  });
  setup(app);
  return {
    app,
    lines,
    metrics,
    events: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>),
    failClosed: () =>
      lines
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((event) => event.event_name === FAIL_CLOSED_EVENT),
  };
}

const EXPECTED = {
  event_name: FAIL_CLOSED_EVENT,
  control_category: "rate_limit",
  error_code: "TEMPORARY_UNAVAILABLE",
  failure_class: "SECURITY_FAILURE",
  is_retry: false,
} as const;

describe("TC-OBS-SEC-010-005 rate_limit: an undeterminable Client IP, a missing configuration and store_unavailable each write one event with the request's Operation (OBS-SEC-010 clause 3, OBS-SEC-011, SEC-API-031, SEC-ABU-031, SEC-ABU-019)", () => {
  it("TC-OBS-SEC-010-005 (a) no Client IP: one decision event then one fail-closed event per request, no counter, no store call", async () => {
    const metrics = createRateLimitMetrics({ environment: "test", classIds: RATE_LIMIT_CLASS_IDS });
    const trs = createTestRateLimit({
      limiter: { observer: createRateLimitMetricsObserver(metrics) },
    });
    const m = mini(trs, { "/buy": "purchase_checkout" }, { operationId: ENTRY_OPERATION });
    m.app.get("/buy/ok", (c) => c.json({ ok: true }));
    // No socket peer: the Client IP cannot be derived (SEC-API-031).
    const matched = await m.app.request("/buy/ok");
    const unmatched = await m.app.request("/unknown/path");
    expect([matched.status, unmatched.status]).toEqual([503, 503]);
    const own = m
      .events()
      .filter((e) => e.event_name !== "http.request.completed")
      .map((e) => e.event_name);
    expect(own).toEqual([
      "ratelimit.decision.completed",
      FAIL_CLOSED_EVENT,
      "ratelimit.decision.completed",
      FAIL_CLOSED_EVENT,
    ]);
    const [forRoute, forUnmatched] = m.failClosed() as [
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    expect(forRoute).toMatchObject({ ...EXPECTED, operation_id: ENTRY_OPERATION });
    expect(forRoute.operation_execution_id).toMatch(UUID);
    expect(forUnmatched).toMatchObject({ ...EXPECTED, operation_id: "HTTP.UNMATCHED_ROUTE" });
    expect(forUnmatched).not.toHaveProperty("operation_execution_id");
    // The event's execution id is the request's own (the completion log writes the same one).
    const completions = m.events().filter((e) => e.event_name === "http.request.completed");
    expect(completions[0]).toMatchObject({
      operation_id: ENTRY_OPERATION,
      operation_execution_id: forRoute.operation_execution_id,
    });
    expect(completions[1]).not.toHaveProperty("operation_id");
    // Not a store decision: no counter (OBS-SEC-009 exception, OBS-ALT-041 must not fire), no store call.
    expect(metrics.snapshot().decisions.reduce((n, d) => n + d.value, 0)).toBe(0);
    expect(trs.store.calls).toHaveLength(0);
    // No address, key or forwarded value in any record.
    expect(m.lines.join("\n")).not.toContain(PEER_IP);
  });

  it("TC-OBS-SEC-010-005 (a) the same through the real app: the Operation of the matching route, and the answer unchanged", async () => {
    const rig = failClosedRig();
    const res = await rig.send("/api/v1/public/event", {}, { withPeer: false });
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      "TEMPORARY_UNAVAILABLE",
    );
    expect(rig.failClosed()).toHaveLength(1);
    expect(rig.failClosed()[0]).toMatchObject({
      ...EXPECTED,
      operation_id: "API-PUB-001",
      request_id: res.headers.get("X-Request-Id"),
    });
    expect(rig.completed()[0]).toMatchObject({
      operation_id: "API-PUB-001",
      operation_execution_id: rig.failClosed()[0]?.operation_execution_id,
    });
    expect(rig.trs.store.calls).toHaveLength(0);
    expect(rig.lines.join("\n")).not.toContain(PEER_IP);
    const unmatched = await failClosedRig().send("/api/v1/nope", {}, { withPeer: false });
    expect(unmatched.status).toBe(503);
  });

  it("TC-OBS-SEC-010-005 (a) a failure of the logger does not change the 503, and the decision event is still written", async () => {
    const rig = failClosedRig({ throwOnEvent: FAIL_CLOSED_EVENT });
    const res = await rig.send("/api/v1/public/event", {}, { withPeer: false });
    expect(res.status).toBe(503);
    expect(rig.records.map((r) => r.event_name)).toEqual([
      "ratelimit.decision.completed",
      FAIL_CLOSED_EVENT,
      "http.request.completed",
    ]);
  });

  it("TC-OBS-SEC-010-005 (b) the rate limit is not configured: a registered route answers 503 with one event of its Operation", async () => {
    const rig = failClosedRig({ omitRateLimit: true });
    const res = await rig.send("/api/v1/public/event", { headers: { Origin: EVIL_ORIGIN } });
    // The configuration check comes first (Stage 1): the Origin is not looked at.
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      "TEMPORARY_UNAVAILABLE",
    );
    expect(rig.failClosed()).toHaveLength(1);
    expect(rig.failClosed()[0]).toMatchObject({
      ...EXPECTED,
      operation_id: "API-PUB-001",
      request_id: res.headers.get("X-Request-Id"),
    });
    expect(rig.failClosed()[0]?.operation_execution_id).toMatch(UUID);
    expect(rig.completed()[0]).toMatchObject({
      operation_id: "API-PUB-001",
      operation_execution_id: rig.failClosed()[0]?.operation_execution_id,
    });
    expect(rig.lines.join("\n")).not.toContain(EVIL_ORIGIN);
    expect(rig.lines.join("\n")).not.toContain(PEER_IP);
  });

  it("TC-OBS-SEC-010-005 (b) an auth_form_proxy route with no rate limit keeps Connection: close and writes one event", async () => {
    const trs = createTestRateLimit();
    const m = mini(trs, { "/auth": "auth_form_proxy" }, { noLimiter: true }, (app) => {
      app.post("/auth/form", (c) => c.json({ ok: true }));
    });
    const res = await m.app.request("/auth/form", { method: "POST", body: "{}" }, peer());
    expect(res.status).toBe(503);
    expect(res.headers.get("Connection")).toBe("close");
    expect(m.failClosed()).toHaveLength(1);
    expect(m.failClosed()[0]).toMatchObject({ ...EXPECTED, operation_id: "HTTP.UNMATCHED_ROUTE" });
    expect(m.failClosed()[0]).not.toHaveProperty("operation_execution_id");
    expect(m.lines.join("\n")).not.toContain(PEER_IP);
  });

  it("TC-OBS-SEC-010-005 (e) a `/auth/*` route (no Operation ID) writes HTTP.UNMATCHED_ROUTE with no execution id for no Client IP, no rate limit and store_unavailable", async () => {
    const path = "/auth/sign-in/email";
    const init = {
      method: "POST",
      headers: { Origin: WEB, "Content-Type": "application/json" },
      body: "{}",
    };
    const noIp = failClosedRig();
    const noLimiter = failClosedRig({ omitRateLimit: true });
    const storeDown = failClosedRig();
    storeDown.trs.faults.inject("FP.RATELIMIT.STORE_UNAVAILABLE");
    const runs = [
      { rig: noIp, res: await noIp.send(path, init, { withPeer: false }) },
      { rig: noLimiter, res: await noLimiter.send(path, init) },
      { rig: storeDown, res: await storeDown.send(path, init) },
    ];
    for (const { rig, res } of runs) {
      expect(res.status).toBe(503);
      expect(rig.failClosed()).toHaveLength(1);
      expect(rig.failClosed()[0]).toMatchObject({
        ...EXPECTED,
        operation_id: "HTTP.UNMATCHED_ROUTE",
        request_id: res.headers.get("X-Request-Id"),
      });
      expect(rig.failClosed()[0]).not.toHaveProperty("operation_execution_id");
      // The completion log never carries the internal key.
      expect(rig.completed()[0]).not.toHaveProperty("operation_id");
      expect(rig.completed()[0]).not.toHaveProperty("operation_execution_id");
      expect(rig.lines.join("\n")).not.toContain(PEER_IP);
    }
  });

  it("TC-OBS-SEC-010-005 (b) a route of the mini rig with the limiter missing writes one event with the Operation it was given", async () => {
    const m = mini(
      createTestRateLimit(),
      { "/buy": "purchase_checkout" },
      { operationId: ENTRY_OPERATION, noLimiter: true },
      (app) => {
        app.get("/buy/ok", (c) => c.json({ ok: true }));
      },
    );
    expect((await m.app.request("/buy/ok", {}, peer())).status).toBe(503);
    expect(m.failClosed()).toHaveLength(1);
    expect(m.failClosed()[0]).toMatchObject({ ...EXPECTED, operation_id: ENTRY_OPERATION });
    expect(m.failClosed()[0]?.operation_execution_id).toMatch(UUID);
    expect(m.lines.join("\n")).not.toContain(PEER_IP);
  });

  it("TC-OBS-SEC-010-005 (c) store_unavailable on a path that matches no route: the decision event and an event of HTTP.UNMATCHED_ROUTE", async () => {
    const rig = failClosedRig();
    rig.trs.faults.inject("FP.RATELIMIT.STORE_UNAVAILABLE");
    const res = await rig.send("/api/v1/nope");
    expect(res.status).toBe(503);
    const decisions = rig.records.filter((r) => r.event_name === "ratelimit.decision.completed");
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({ result: "FAILED", class_id: "public_read" });
    expect(rig.failClosed()).toHaveLength(1);
    expect(rig.failClosed()[0]).toMatchObject({
      ...EXPECTED,
      class_id: "public_read",
      operation_id: "HTTP.UNMATCHED_ROUTE",
      request_id: res.headers.get("X-Request-Id"),
    });
    expect(rig.failClosed()[0]).not.toHaveProperty("operation_execution_id");
    expect(rig.completed()[0]).not.toHaveProperty("operation_id");
    expect(rig.lines.join("\n")).not.toContain(PEER_IP);
  });

  it("TC-OBS-SEC-010-005 (c) store_unavailable on a registered route: the event carries the route's Operation and its execution id", async () => {
    const rig = failClosedRig();
    rig.trs.faults.inject("FP.RATELIMIT.STORE_UNAVAILABLE");
    const res = await rig.send("/api/v1/public/event");
    expect(res.status).toBe(503);
    expect(rig.failClosed()).toHaveLength(1);
    expect(rig.failClosed()[0]).toMatchObject({
      ...EXPECTED,
      class_id: "public_read",
      operation_id: "API-PUB-001",
    });
    expect(rig.failClosed()[0]?.operation_execution_id).toMatch(UUID);
    expect(rig.completed()[0]).toMatchObject({
      operation_id: "API-PUB-001",
      operation_execution_id: rig.failClosed()[0]?.operation_execution_id,
    });
    expect(rig.lines.join("\n")).not.toContain(PEER_IP);
  });

  it("TC-OBS-SEC-010-005 (c) a Host refusal and a store failure together: the Host refusal ends the request before the store is read", async () => {
    const rig = failClosedRig({ allowedHosts: ["api.example.test"] });
    rig.trs.faults.inject("FP.RATELIMIT.STORE_UNAVAILABLE");
    const res = await rig.send(`https://${EVIL_HOST}/api/v1/public/event`);
    expect(res.status).toBe(400);
    expect(rig.failClosed()).toHaveLength(1);
    expect(rig.failClosed()[0]).toMatchObject({
      control_category: "request_origin",
      operation_id: "API-PUB-001",
    });
    expect(rig.trs.faults.faultedCalls).toBe(0);
    expect(rig.lines.join("\n")).not.toContain(PEER_IP);
    expect(rig.lines.join("\n")).not.toContain(EVIL_HOST);
  });

  it("TC-OBS-SEC-010-005 (c) a rejection (429) is observed by ratelimit.decision.completed only: no fail-closed event", async () => {
    const rig = failClosedRig({
      overrides: {
        public_read: {
          burst_limit: 1,
          sustained_limit: 120,
          additional: { "public_read.global": { limit: 10000, window_seconds: 60 } },
        },
      },
    });
    expect((await rig.send("/api/v1/public/event")).status).toBe(200);
    expect((await rig.send("/api/v1/public/event")).status).toBe(429);
    expect(rig.records.some((r) => r.event_name === "ratelimit.decision.completed")).toBe(true);
    expect(rig.failClosed()).toEqual([]);
  });

  describe("(d) the 503 of a rate limit hook that has no Stage 1 context is observed too (defensive paths)", () => {
    const GUARDED = "purchase_checkout" as const;
    /** A route handler that runs one hook with the context it was given (no Stage 1 ran). */
    function hookRig(
      handler: (hooks: ReturnType<typeof createPrincipalRateLimitHooks>) => Handler<ApiEnvironment>,
      withClass?: RouteClassId,
    ) {
      const trs = createTestRateLimit();
      const hooks = createPrincipalRateLimitHooks(trs.rateLimit.limiter, {
        ...(trs.rateLimit.gate ? { gate: trs.rateLimit.gate } : {}),
        authSubjectRef: trs.rateLimit.authSubjectRef,
      });
      const m = mini(trs, {}, {}, (app) => {
        if (withClass)
          app.use("*", async (c, next) => {
            // Stage 1 derived the address; a context without it is what the hook is asked about.
            c.set("rateLimitClass", withClass);
            c.set("clientIp", undefined);
            await next();
          });
        app.get("/probe", handler(hooks));
      });
      return { m, trs };
    }
    const expectOneEvent = (m: ReturnType<typeof mini>) => {
      expect(m.failClosed()).toHaveLength(1);
      expect(m.failClosed()[0]).toMatchObject(EXPECTED);
      expect(m.lines.join("\n")).not.toContain(SUBJECT);
    };

    it("TC-OBS-SEC-010-005 (d) Stage 2 with no Class ID (verified)", async () => {
      const { m } = hookRig((hooks) => async (c) => {
        await hooks.verified(c, { subject: SUBJECT });
        return c.json({ ok: true });
      });
      expect((await m.app.request("/probe", {}, peer())).status).toBe(503);
      expectOneEvent(m);
    });

    it("TC-OBS-SEC-010-005 (d) the verification gate with no Class ID (beforeVerification)", async () => {
      const { m } = hookRig((hooks) => async (c) => {
        await hooks.beforeVerification(c);
        return c.json({ ok: true });
      });
      expect((await m.app.request("/probe", {}, peer())).status).toBe(503);
      expectOneEvent(m);
    });

    it("TC-OBS-SEC-010-005 (d) the verification gate with a guarded class but no Client IP", async () => {
      const { m } = hookRig(
        (hooks) => async (c) => {
          await hooks.beforeVerification(c);
          return c.json({ ok: true });
        },
        GUARDED,
      );
      expect((await m.app.request("/probe", {}, peer())).status).toBe(503);
      expectOneEvent(m);
    });

    it("TC-OBS-SEC-010-005 (d) a counted authentication failure with a guarded class but no Client IP", async () => {
      const { m } = hookRig(
        (hooks) => async (c) => {
          await hooks.verificationFailed(c, new AuthFailure("unauthenticated"));
          return c.json({ ok: true });
        },
        GUARDED,
      );
      expect((await m.app.request("/probe", {}, peer())).status).toBe(503);
      expectOneEvent(m);
    });

    it("TC-OBS-SEC-010-005 (d) Stage 3 after authorization with no Class ID", async () => {
      const trs = createTestRateLimit();
      const m = mini(trs, {}, {}, (app) => {
        app.get(
          "/probe",
          async (c, next) => {
            markAuthorizationConfirmed(c);
            await next();
          },
          requireResourceRateLimit(trs.rateLimit.limiter, () => ({})),
          (c) => c.json({ ok: true }),
        );
      });
      expect((await m.app.request("/probe", {}, peer())).status).toBe(503);
      expectOneEvent(m);
    });

    it("TC-OBS-SEC-010-005 (d) the Webhook global rule with no Class ID", async () => {
      const trs = createTestRateLimit();
      const m = mini(trs, {}, {}, (app) => {
        app.get("/probe", requireWebhookGlobalRateLimit(trs.rateLimit.limiter), (c) =>
          c.json({ ok: true }),
        );
      });
      expect((await m.app.request("/probe", {}, peer())).status).toBe(503);
      expectOneEvent(m);
    });

    it("TC-OBS-SEC-010-005 (d) a path with every context present writes no fail-closed event", async () => {
      const trs = createTestRateLimit();
      const m = mini(
        trs,
        { "/buy": "purchase_checkout" },
        { operationId: ENTRY_OPERATION },
        (app) => {
          app.get("/buy/ok", (c) => c.json({ ok: true }));
        },
      );
      expect((await m.app.request("/buy/ok", {}, peer())).status).toBe(200);
      expect(m.failClosed()).toEqual([]);
    });
  });

  // PR #126 review: the early classification (requestContextMiddleware) is kept, a miss included, and Stage 1 and the
  // Cache-Control lookup reuse it instead of matching the route again.
  describe("(f) Stage 1 and Cache-Control reuse the early classification", () => {
    function counted(routes: Record<string, RouteClassification>) {
      const calls: string[] = [];
      const classify = (method: string, path: string) => {
        calls.push(`${method} ${path}`);
        return routes[path];
      };
      const trs = createTestRateLimit();
      const app = new Hono<ApiEnvironment>();
      app.use("*", requestContextMiddleware({ classify }));
      app.use("*", createRateLimitStageOne({ rateLimit: trs.rateLimit, classify }));
      app.get("/matched", (c) => c.json({ operation: c.get("operationId") ?? null }));
      app.get("/eligibility-like", (c) => c.json({ operation: c.get("operationId") ?? null }));
      return { app, calls };
    }

    it("TC-OBS-SEC-010-005 (f) a matched request is classified once, and Stage 1 keeps its Operation", async () => {
      const r = counted({ "/matched": { classId: "public_read", operationId: "API-PUB-001" } });
      const res = await r.app.request("/matched", {}, peer());
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ operation: "API-PUB-001" });
      expect(r.calls).toEqual(["GET /matched"]);
    });

    it("TC-OBS-SEC-010-005 (f) an unmatched request is classified once too (the miss is kept)", async () => {
      const r = counted({});
      const res = await r.app.request("/nowhere", {}, peer());
      expect(res.status).toBe(404);
      expect(r.calls).toEqual(["GET /nowhere"]);
    });

    it("TC-OBS-SEC-010-005 (f) Cache-Control follows the early classification (an Operation answered private, no-store)", async () => {
      const r = counted({
        "/eligibility-like": { classId: "public_read", operationId: "API-PUR-ELG-001" },
      });
      const res = await r.app.request("/eligibility-like", {}, peer());
      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      expect(r.calls).toEqual(["GET /eligibility-like"]);
      const miss = await r.app.request("/matched", {}, peer());
      expect(miss.headers.get("Cache-Control")).toBe("no-store");
    });
  });
});
