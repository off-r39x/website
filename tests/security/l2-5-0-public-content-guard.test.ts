import { type Context, Hono } from "hono";
import { describe, expect, it } from "vitest";
import { type ApiEnvironment, ApiFailure } from "../../apps/api/src/api/failure.ts";
import { createPublicContentGuard } from "../../apps/api/src/api/middleware/public-content-guard.ts";
import { requestContextMiddleware } from "../../apps/api/src/api/middleware/request-context.ts";
import {
  auditCapabilityDenial,
  capabilityDenialActorTypeOf,
} from "../../apps/api/src/api/services/capability-denial.ts";
import {
  AuthFailure,
  type PrincipalRecord,
  type PrincipalStore,
  type TokenVerifier,
} from "../../packages/auth/src/index.ts";
import { createLogger } from "../../packages/observability/src/index.ts";
import {
  createRecordingAuditWriteFailureMetrics,
  METRIC_FAILURE_MARKER,
  type RecordingAuditWriteFailureMetrics,
} from "../harness/api/audit-write-failure-metrics.ts";
import {
  type CapabilityDenialMode,
  createRecordingCapabilityDenialStore,
  type RecordingCapabilityDenialStore,
} from "../harness/api/capability-denial-store.ts";
import { GOOD, PROFILE_REF, principalRow, SUBJECT } from "../harness/api/self-profile.ts";

// PR-L2-5-0 C1 (TC-SEC-AZ-009-001, G5): the guard of the public content administration (H3, SPEC-110 §46.1 の 10, §24, SPEC-160 §34 /
// §36.3 / §37 OBS-AUD-005, SPEC-060 AR-ROLE-012, SPEC-140 SEC-AZ-009 / SEC-ABU-029) on a small Hono app (the guard, the request
// context and an onError that records the thrown ApiFailure / AuthFailure), a signed-in Principal source and the recording
// Capability denial store (no database). The Capability public_content.manage belongs to the Administrator Role only: a Staff-only
// Principal and a Principal with no Role are refused with the existing AuthFailure("denied") and that refusal is audited once, the
// Actor being the Principal's Business Profile; the refusals that come before an Actor can be resolved (503, 401, Email not
// verified, no Business Profile) write nothing. The Audit never changes the answer. After the guard a 400 / 404 / 409 writes no denial.
// Written before apps/api/src/api/middleware/public-content-guard.ts and services/capability-denial.ts exist: every case fails
// until PR-L2-5-0 C4. Synthetic data only.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EXECUTION_ID = "00000000-0000-4000-8000-0000000005e9";
const TARGET_REF = "00000000-0000-4000-8000-0000000005f1";
const BODY_MARKER = "body-marker-0001";
const QUERY_MARKER = "query-marker-0002";
const HEADER_MARKER = "header-marker-0003";

type Kind = "admin" | "admin_and_staff" | "staff_only" | "no_role" | "unverified" | "no_profile";
const principalOf = (kind: Kind): PrincipalRecord => {
  switch (kind) {
    case "admin":
      return principalRow("admin");
    case "admin_and_staff":
      return { ...principalRow("admin"), roles: ["ADMINISTRATOR", "STAFF"] };
    case "staff_only":
      return { ...principalRow("verified"), roles: ["STAFF"] };
    case "no_role":
      return principalRow("verified");
    case "unverified":
      return { ...principalRow("unverified"), roles: ["ADMINISTRATOR"] };
    case "no_profile":
      return { ...principalRow("no_profile"), roles: ["ADMINISTRATOR"] };
  }
};

interface RigOptions {
  kind?: Kind;
  mode?: CapabilityDenialMode;
  /** Leaves a dependency of the guard out (the guard must answer 503 before it reads a token). */
  omit?: "auth" | "principalHooks" | "capabilityDenials";
  ready?: () => void;
  denialTargetRef?: (c: Context<ApiEnvironment>) => string | null;
  /** Sets the execution and Operation of the request context, as the route table does for a registered route. */
  withExecution?: boolean;
  handler?: () => void;
  auditWriteFailures?: RecordingAuditWriteFailureMetrics;
}

function rig(options: RigOptions = {}) {
  const records: Record<string, unknown>[] = [];
  const logger = createLogger(
    { service: "API", environment: "test", actor_type: "GUEST" },
    (line) => {
      records.push(JSON.parse(line) as Record<string, unknown>);
    },
  );
  const thrown: unknown[] = [];
  const order: string[] = [];
  let kind = options.kind ?? "admin";
  const verifier: TokenVerifier = {
    verify: async () => {
      order.push("verify");
      return { subject: SUBJECT };
    },
  };
  const store: PrincipalStore = {
    findByAuthSubject: async () => {
      order.push("principal");
      return principalOf(kind);
    },
  };
  const hooks = {
    beforeVerification: async () => undefined,
    verificationFailed: async () => undefined,
    verified: async () => undefined,
  };
  const denials: RecordingCapabilityDenialStore = createRecordingCapabilityDenialStore(
    options.mode ?? "written",
  );
  const guardOf = createPublicContentGuard({
    auth: options.omit === "auth" ? undefined : { verifier, store },
    principalHooks: options.omit === "principalHooks" ? undefined : hooks,
    ...(options.omit === "capabilityDenials" ? {} : { capabilityDenials: denials }),
    ...(options.auditWriteFailures ? { auditWriteFailures: options.auditWriteFailures } : {}),
  });
  const app = new Hono<ApiEnvironment>();
  app.use("*", requestContextMiddleware({ logger }));
  app.use("*", async (c, next) => {
    if (options.withExecution) {
      c.set("operationExecutionId", EXECUTION_ID);
      c.set("operationId", "API-ADM-CNT-007");
    }
    await next();
  });
  app.onError((error, c) => {
    thrown.push(error);
    const status =
      error instanceof AuthFailure
        ? error.kind === "unauthenticated"
          ? 401
          : 403
        : error instanceof ApiFailure
          ? error.code === "TEMPORARY_UNAVAILABLE"
            ? 503
            : error.code === "STATE_CONFLICT"
              ? 409
              : error.code === "RESOURCE_NOT_FOUND"
                ? 404
                : 400
          : 500;
    return c.json({ error: error instanceof Error ? error.message : "unknown" }, status);
  });
  const ready = options.ready
    ? () => {
        order.push("ready");
        options.ready?.();
      }
    : () => {
        order.push("ready");
      };
  app.post(
    "/api/v1/admin/faqs/:faq_ref/publish",
    guardOf("API-ADM-CNT-007", {
      ready,
      ...(options.denialTargetRef ? { denialTargetRef: options.denialTargetRef } : {}),
    }),
    (c) => {
      order.push("handler");
      options.handler?.();
      return c.json({ ok: true, confirmed: c.get("authorizationConfirmed") });
    },
  );
  app.get("/api/v1/admin/faqs", guardOf("API-ADM-CNT-003"), (c) => {
    order.push("handler");
    return c.json({ ok: true, confirmed: c.get("authorizationConfirmed") });
  });
  const send = (
    path = `/api/v1/admin/faqs/${TARGET_REF}/publish`,
    init: RequestInit & { token?: boolean } = {},
  ): Promise<Response> => {
    const { token = true, ...rest } = init;
    const headers = new Headers(rest.headers);
    if (token) headers.set("Authorization", `Bearer ${GOOD}`);
    return Promise.resolve(
      app.request(`https://api.example.test${path}`, {
        // The method follows the path without its query: a POST command may carry a query string.
        method: (path.split("?")[0] ?? "").endsWith("/publish") ? "POST" : "GET",
        ...rest,
        headers,
      }),
    );
  };
  return {
    records,
    thrown,
    order,
    denials,
    send,
    setKind: (next: Kind) => {
      kind = next;
    },
  };
}
const writeFailures = (records: Record<string, unknown>[]) =>
  records.filter((record) => record.event_name === "observability.audit.write_failed");
const decisions = (records: Record<string, unknown>[]) =>
  records.filter((record) => record.event_name === "authorization.decision.completed");

describe("TC-SEC-AZ-009-001 the guard of the public content administration refuses every caller without public_content.manage and audits the Capability denial of a signed-in Actor once, whatever the Audit's outcome (SEC-AZ-009, SPEC-160 §36.3, OBS-AUD-005, AR-ROLE-012, SEC-ABU-029)", () => {
  it("TC-SEC-AZ-009-001 (a) a missing dependency (the token verifier and Principal source, the rate limit hooks, the denial store) is 503 TEMPORARY_UNAVAILABLE before anything is read: no token verification, no Principal read, no resource check, no denial", async () => {
    for (const omit of ["auth", "principalHooks", "capabilityDenials"] as const) {
      const r = rig({ omit });
      const res = await r.send();
      expect(res.status, omit).toBe(503);
      expect(r.thrown[0], omit).toBeInstanceOf(ApiFailure);
      expect((r.thrown[0] as ApiFailure).code, omit).toBe("TEMPORARY_UNAVAILABLE");
      expect(r.order, omit).toEqual([]);
      expect(r.denials.calls, omit).toEqual([]);
    }
  });

  it("TC-SEC-AZ-009-001 (a-2) the resource prerequisite `ready` runs after the dependency check and before the token: a failure of it is its own 503, nothing is verified or read, and no denial is written; a passing one is followed by the verification", async () => {
    const failing = rig({
      ready: () => {
        throw new ApiFailure("TEMPORARY_UNAVAILABLE");
      },
    });
    const refused = await failing.send();
    expect(refused.status).toBe(503);
    expect(failing.order).toEqual(["ready"]);
    expect(failing.denials.calls).toEqual([]);

    const passing = rig();
    expect((await passing.send()).status).toBe(200);
    expect(passing.order).toEqual(["ready", "verify", "principal", "handler"]);
  });

  it("TC-SEC-AZ-009-001 (b) a refusal before an Actor can be resolved writes no denial: no token (401), an Email that is not verified (403 email) and a verified Principal with no Business Profile (403 denied) all leave the store untouched, and the handler is not reached", async () => {
    const none = rig();
    expect((await none.send(undefined, { token: false })).status).toBe(401);
    expect(none.thrown[0]).toBeInstanceOf(AuthFailure);
    expect((none.thrown[0] as AuthFailure).kind).toBe("unauthenticated");
    expect(none.denials.calls).toEqual([]);
    expect(none.order).not.toContain("verify");
    expect(none.order).not.toContain("handler");

    const unverified = rig({ kind: "unverified" });
    expect((await unverified.send()).status).toBe(403);
    expect((unverified.thrown[0] as AuthFailure).kind).toBe("email");
    expect(unverified.denials.calls).toEqual([]);
    expect(unverified.order).not.toContain("handler");

    const noProfile = rig({ kind: "no_profile" });
    expect((await noProfile.send()).status).toBe(403);
    expect(noProfile.thrown[0]).toBeInstanceOf(AuthFailure);
    expect((noProfile.thrown[0] as AuthFailure).kind).toBe("denied");
    expect(noProfile.denials.calls).toEqual([]);
    expect(noProfile.order).not.toContain("handler");
  });

  for (const [kind, actorType] of [
    ["staff_only", "STAFF"],
    ["no_role", "AUTHENTICATED_USER"],
  ] as const)
    it(`TC-SEC-AZ-009-001 (c) a ${kind} Principal gets the existing AuthFailure denied (403) rethrown unchanged and the denial store is called exactly once with the Operation (the guard's argument), the Capability, the request id of the response, an execution id, actor type ${actorType}, the Actor's Business Profile, target type PUBLIC_CONTENT and no target; the handler is not reached`, async () => {
      for (const withExecution of [false, true]) {
        const r = rig({ kind, withExecution });
        const res = await r.send();
        expect(res.status).toBe(403);
        expect(r.thrown).toHaveLength(1);
        expect(r.thrown[0]).toBeInstanceOf(AuthFailure);
        expect((r.thrown[0] as AuthFailure).kind).toBe("denied");
        expect((r.thrown[0] as AuthFailure).control).toBe("authorization");
        expect(r.order).not.toContain("handler");
        expect(r.denials.calls).toEqual([
          {
            operationId: "API-ADM-CNT-007",
            capability: "public_content.manage",
            requestId: res.headers.get("X-Request-Id"),
            operationExecutionId: withExecution ? EXECUTION_ID : expect.stringMatching(UUID),
            actorType,
            actorProfileRef: PROFILE_REF,
            targetType: "PUBLIC_CONTENT",
            targetRef: null,
          },
        ]);
        // CAPABILITY_DENIED is the security event of the refusal and the audit write does not log a failure.
        expect(
          decisions(r.records).filter((record) => record.error_code === "CAPABILITY_DENIED"),
        ).toHaveLength(1);
        expect(writeFailures(r.records)).toEqual([]);
      }
    });

  it("TC-SEC-AZ-009-001 (c-2) the Operation recorded is the argument of the guard of each route, and the input holds no body, query or header value (no text of a FAQ, no Idempotency-Key, no expected_updated_at)", async () => {
    const r = rig({ kind: "staff_only" });
    await r.send(`/api/v1/admin/faqs/${TARGET_REF}/publish?q=${QUERY_MARKER}`, {
      body: JSON.stringify({ expected_updated_at: BODY_MARKER, answer: BODY_MARKER }),
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": HEADER_MARKER,
        "X-Request-Id": "00000000-0000-4000-8000-0000000005c1",
      },
    });
    await r.send(`/api/v1/admin/faqs?cursor=${QUERY_MARKER}`, {
      headers: { "X-Marker": HEADER_MARKER },
    });
    expect(r.denials.calls.map((call) => call.operationId)).toEqual([
      "API-ADM-CNT-007",
      "API-ADM-CNT-003",
    ]);
    for (const call of r.denials.calls) {
      expect(Object.keys(call).sort()).toEqual([
        "actorProfileRef",
        "actorType",
        "capability",
        "operationExecutionId",
        "operationId",
        "requestId",
        "targetRef",
        "targetType",
      ]);
      const text = JSON.stringify(call);
      for (const marker of [BODY_MARKER, QUERY_MARKER, HEADER_MARKER, GOOD])
        expect(text).not.toContain(marker);
    }
    // An adopted X-Request-Id is the request id of the denial.
    expect(r.denials.calls[0]?.requestId).toBe("00000000-0000-4000-8000-0000000005c1");
  });

  it("TC-SEC-AZ-009-001 (c-3) the target of the denial is the route's value read as a §9 Public Reference (publicRefInput): a canonical UUID of any letter case is recorded lower-cased; anything else (not a UUID, spaces, nil, max, version 0 or 9, variant c, a non-string, null) records null, and the answer stays 403", async () => {
    const mixed = "ABCDEF01-2345-4ABC-8def-0123456789AB";
    const cases: [unknown, string | null][] = [
      [TARGET_REF, TARGET_REF],
      [TARGET_REF.toUpperCase(), TARGET_REF],
      [mixed, mixed.toLowerCase()],
      ["not-a-uuid", null],
      [` ${TARGET_REF}`, null],
      [`${TARGET_REF} `, null],
      ["00000000-0000-4000-8000-0000000005f", null],
      ["00000000-0000-0000-0000-000000000000", null],
      ["ffffffff-ffff-ffff-ffff-ffffffffffff", null],
      ["FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF", null],
      ["00000000-0000-0000-8000-0000000005f1", null],
      ["00000000-0000-9000-8000-0000000005f1", null],
      ["00000000-0000-4000-c000-0000000005f1", null],
      ["", null],
      [null, null],
      [undefined, null],
      [123, null],
    ];
    for (const [supplied, expected] of cases) {
      const r = rig({
        kind: "no_role",
        denialTargetRef: () => supplied as string | null,
      });
      expect((await r.send()).status, String(supplied)).toBe(403);
      expect(r.denials.calls, String(supplied)).toHaveLength(1);
      expect(r.denials.calls[0]?.targetRef, String(supplied)).toBe(expected);
      expect(r.denials.calls[0]?.targetType, String(supplied)).toBe("PUBLIC_CONTENT");
    }
    // The route's function receives the request context: it may read the path parameter and the guard does not query anything.
    const fromPath = rig({
      kind: "staff_only",
      denialTargetRef: (c) => c.req.param("faq_ref") ?? null,
    });
    await fromPath.send();
    expect(fromPath.denials.calls[0]?.targetRef).toBe(TARGET_REF);
  });

  it("TC-SEC-AZ-009-001 (c-4) the actor type is STAFF when the Principal holds the STAFF Role and AUTHENTICATED_USER otherwise (the rule of the Role Assignment denial); a Principal who is only listed with another Role value, or with none, is a plain signed-in user", () => {
    expect(capabilityDenialActorTypeOf(["STAFF"])).toBe("STAFF");
    expect(capabilityDenialActorTypeOf(["STAFF", "ADMINISTRATOR"])).toBe("STAFF");
    expect(capabilityDenialActorTypeOf([])).toBe("AUTHENTICATED_USER");
    expect(capabilityDenialActorTypeOf(["ADMINISTRATOR"])).toBe("AUTHENTICATED_USER");
    expect(capabilityDenialActorTypeOf(["staff"])).toBe("AUTHENTICATED_USER");
  });

  for (const mode of ["temporary", "unexpected", "throws"] as const)
    it(`TC-SEC-AZ-009-001 (d) with a denial store that ${mode === "throws" ? "throws" : `answers failed ${mode}`}, the refusal is the same 403 AuthFailure denied, the store is tried once and observability.audit.write_failed is logged once at ERROR with the request, Operation and Actor context and no value of the request`, async () => {
      for (const kind of ["staff_only", "no_role"] as const) {
        const r = rig({ kind, mode, withExecution: true });
        const res = await r.send(undefined, {
          body: JSON.stringify({ answer: BODY_MARKER }),
          headers: { "Content-Type": "application/json", "Idempotency-Key": HEADER_MARKER },
        });
        expect(res.status, kind).toBe(403);
        expect((r.thrown[0] as AuthFailure).kind, kind).toBe("denied");
        expect(r.denials.calls, kind).toHaveLength(1);
        const failures = writeFailures(r.records);
        expect(failures, kind).toHaveLength(1);
        expect(failures[0], kind).toMatchObject({
          event_name: "observability.audit.write_failed",
          level: "ERROR",
          result: "FAILED",
          is_retry: false,
          request_id: res.headers.get("X-Request-Id"),
          operation_id: "API-ADM-CNT-007",
          operation_execution_id: EXECUTION_ID,
          actor_ref: PROFILE_REF,
          actor_type: kind === "staff_only" ? "STAFF" : "AUTHENTICATED_USER",
        });
        if (mode === "temporary") {
          expect(failures[0]?.failure_class, kind).toBe("TEMPORARY_FAILURE");
          expect(failures[0]?.error_code, kind).toBeUndefined();
        } else {
          expect(failures[0], kind).toHaveProperty("failure_class", null);
          expect(failures[0]?.error_code, kind).toBe("UNEXPECTED_INTERNAL_ERROR");
        }
        const text = JSON.stringify(failures[0]);
        for (const marker of [BODY_MARKER, HEADER_MARKER, GOOD])
          expect(text, kind).not.toContain(marker);
        // The refusal is logged as before (CAPABILITY_DENIED), exactly once.
        expect(
          decisions(r.records).filter((record) => record.error_code === "CAPABILITY_DENIED"),
          kind,
        ).toHaveLength(1);
      }
    });

  for (const [mode, reason] of [
    ["temporary", "temporary_failure"],
    ["unexpected", "unexpected_error"],
    ["throws", "unexpected_error"],
  ] as const)
    it(`TC-SEC-AZ-009-001 (d-4) with a denial store in mode ${mode}, r39x_audit_write_failures_total is counted once with the Operation and reason_category ${reason}; the log is written as before and the answer stays 403`, async () => {
      const metrics = createRecordingAuditWriteFailureMetrics();
      const r = rig({
        kind: "staff_only",
        mode,
        withExecution: true,
        auditWriteFailures: metrics,
      });
      const res = await r.send();
      expect(res.status).toBe(403);
      expect((r.thrown[0] as AuthFailure).kind).toBe("denied");
      expect(metrics.calls).toEqual([{ operation: "API-ADM-CNT-007", reason }]);
      expect(writeFailures(r.records)).toHaveLength(1);
    });

  it("TC-SEC-AZ-009-001 (d-5) a metric that throws changes nothing: the answer is the same 403 AuthFailure denied, the write_failed log is still written once, and the thrown text reaches no log and no body", async () => {
    for (const mode of ["temporary", "unexpected", "throws"] as const) {
      const metrics = createRecordingAuditWriteFailureMetrics({ throws: true });
      const r = rig({ kind: "no_role", mode, auditWriteFailures: metrics });
      const res = await r.send();
      expect(res.status, mode).toBe(403);
      expect(r.thrown, mode).toHaveLength(1);
      expect(r.thrown[0], mode).toBeInstanceOf(AuthFailure);
      expect((r.thrown[0] as AuthFailure).kind, mode).toBe("denied");
      expect(metrics.calls, mode).toHaveLength(1);
      expect(writeFailures(r.records), mode).toHaveLength(1);
      expect(JSON.stringify(r.records), mode).not.toContain(METRIC_FAILURE_MARKER);
      expect(await res.text(), mode).not.toContain(METRIC_FAILURE_MARKER);
    }
  });

  it("TC-SEC-AZ-009-001 (d-6) the metric is not counted when the denial Audit is written, for a refusal before an Actor can be resolved, or for an Administrator", async () => {
    const metrics = createRecordingAuditWriteFailureMetrics();
    expect((await rig({ kind: "staff_only", auditWriteFailures: metrics }).send()).status).toBe(
      403,
    );
    for (const kind of ["unverified", "no_profile"] as const)
      expect(
        (await rig({ kind, mode: "temporary", auditWriteFailures: metrics }).send()).status,
        kind,
      ).toBe(403);
    expect(
      (await rig({ kind: "admin", mode: "temporary", auditWriteFailures: metrics }).send()).status,
    ).toBe(200);
    expect(metrics.calls).toEqual([]);
  });

  it("TC-SEC-AZ-009-001 (d-3) a denialTargetRef of the route that throws changes nothing: the answer is still the 403 denied, the store is called once with a null target, and no audit failure is logged", async () => {
    for (const kind of ["staff_only", "no_role"] as const) {
      const r = rig({
        kind,
        withExecution: true,
        denialTargetRef: () => {
          throw new Error("synthetic target failure");
        },
      });
      const res = await r.send();
      expect(res.status, kind).toBe(403);
      expect((r.thrown[0] as AuthFailure).kind, kind).toBe("denied");
      expect(r.thrown, kind).toHaveLength(1);
      expect(r.denials.calls, kind).toEqual([
        {
          operationId: "API-ADM-CNT-007",
          capability: "public_content.manage",
          requestId: res.headers.get("X-Request-Id"),
          operationExecutionId: EXECUTION_ID,
          actorType: kind === "staff_only" ? "STAFF" : "AUTHENTICATED_USER",
          actorProfileRef: PROFILE_REF,
          targetType: "PUBLIC_CONTENT",
          targetRef: null,
        },
      ]);
      expect(writeFailures(r.records), kind).toHaveLength(0);
      expect(r.order, kind).not.toContain("handler");
    }
  });

  it("TC-SEC-AZ-009-001 (d-2) auditCapabilityDenial never throws: null when written, the class of a failed answer, and `unexpected` for an exception of the store", async () => {
    const input = {
      operationId: "API-ADM-CNT-007",
      capability: "public_content.manage",
      requestId: "00000000-0000-4000-8000-0000000005c2",
      operationExecutionId: EXECUTION_ID,
      actorType: "STAFF" as const,
      actorProfileRef: PROFILE_REF,
      targetType: "PUBLIC_CONTENT" as const,
      targetRef: null,
    };
    const results: [CapabilityDenialMode, string | null][] = [
      ["written", null],
      ["temporary", "temporary"],
      ["unexpected", "unexpected"],
      ["throws", "unexpected"],
    ];
    for (const [mode, expected] of results) {
      const store = createRecordingCapabilityDenialStore(mode);
      await expect(auditCapabilityDenial(store, input), mode).resolves.toBe(expected);
      expect(store.calls, mode).toEqual([input]);
    }
  });

  it("TC-SEC-AZ-009-001 (e) an Administrator (also one who holds the Staff Role) passes: the denial store is not called, no audit failure is logged, authorizationConfirmed is set for the stages after the guard, and the handler is reached", async () => {
    for (const kind of ["admin", "admin_and_staff"] as const) {
      const r = rig({ kind });
      const res = await r.send();
      expect(res.status, kind).toBe(200);
      expect(await res.json(), kind).toEqual({ ok: true, confirmed: true });
      expect(r.denials.calls, kind).toEqual([]);
      expect(writeFailures(r.records), kind).toEqual([]);
      expect(r.order, kind).toEqual(["ready", "verify", "principal", "handler"]);
      expect(
        decisions(r.records).filter((record) => record.error_code === "CAPABILITY_DENIED"),
        kind,
      ).toEqual([]);
    }
    // The list guard has no `ready` and reaches its handler the same way.
    const list = rig();
    const res = await list.send("/api/v1/admin/faqs");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, confirmed: true });
  });

  it("TC-SEC-AZ-009-001 (e-2) the Role is read for every request and never remembered: after the Administrator Role is revoked the next request is refused and audited, and the handler is not reached again", async () => {
    const r = rig({ kind: "admin" });
    expect((await r.send()).status).toBe(200);
    expect(r.denials.calls).toEqual([]);
    r.setKind("staff_only");
    expect((await r.send()).status).toBe(403);
    expect(r.denials.calls).toHaveLength(1);
    expect(r.order.filter((entry) => entry === "handler")).toHaveLength(1);
    expect(r.order.filter((entry) => entry === "principal")).toHaveLength(2);
  });

  for (const [code, status] of [
    ["STATE_CONFLICT", 409],
    ["RESOURCE_NOT_FOUND", 404],
    ["VALIDATION_FAILED", 400],
  ] as const)
    it(`TC-SEC-AZ-009-001 (f) a ${status} ${code} thrown by the handler after the guard writes no denial: the denial is for a missing Capability only (SPEC-110 §46.1 の 10)`, async () => {
      const r = rig({
        kind: "admin",
        handler: () => {
          throw new ApiFailure(code);
        },
      });
      const res = await r.send();
      expect(res.status).toBe(status);
      expect((r.thrown[0] as ApiFailure).code).toBe(code);
      expect(r.denials.calls).toEqual([]);
      expect(writeFailures(r.records)).toEqual([]);
    });

  it("TC-SEC-AZ-009-001 (g) what the request says does not decide who the Actor is: a header, a query or a body naming a Role, a Capability or another Profile does not turn a Staff-only Principal into an Administrator, and the Actor of the denial is the Principal's Profile", async () => {
    const r = rig({ kind: "staff_only" });
    const res = await r.send(`/api/v1/admin/faqs/${TARGET_REF}/publish?role=ADMINISTRATOR`, {
      body: JSON.stringify({ role: "ADMINISTRATOR", capabilities: ["public_content.manage"] }),
      headers: {
        "Content-Type": "application/json",
        "X-Role": "ADMINISTRATOR",
        "X-Capabilities": "public_content.manage",
        "X-Profile-Ref": TARGET_REF,
      },
    });
    expect(res.status).toBe(403);
    expect(r.order).not.toContain("handler");
    expect(r.denials.calls.map((call) => call.actorProfileRef)).toEqual([PROFILE_REF]);
    expect(r.denials.calls[0]?.actorType).toBe("STAFF");
  });
});
