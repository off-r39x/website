// PR-A C2 (TC-OBS-SEC-010-003, G4 / G7): security.fail_closed.triggered of the auth refusals of `/api/v1/*` carries the
// Security Control that refused (SPEC-160 v2.7.0 section 22.2 OBS-SEC-010, SPEC-110 section 24 / 24.1, SPEC-140
// section 15) and the Operation of the request (OBS-SEC-011). One refusal is one event, whose `operation_execution_id`
// is the one of the same request's http.request.completed. The answers (status, error code) and the event's
// error_code / failure_class are those of today: only control_category (and, where it was missing, operation_id) is new.
// `/auth/*` requests are covered by the rate limit and origin tests (HTTP.UNMATCHED_ROUTE). createApp with the in-memory rate limit and stub Principal rows; synthetic data only.
//
// Written before the implementation: every `control_category` assertion fails until PR-A C3 to C5.
import { describe, expect, it } from "vitest";
import {
  requireCapability,
  requirePrincipal,
  requireVerifiedEmail,
} from "../../apps/api/src/api/app.ts";
import { AuthFailure } from "../../packages/auth/src/index.ts";
import { BusinessProfileNotFoundError } from "../../packages/db/src/index.ts";
import {
  authenticated,
  BAD,
  bearer,
  FAIL_CLOSED_EVENT,
  type FailClosedRig,
  failClosedRig,
  GOOD,
  PEER_IP,
  principalRow,
  SUBJECT,
  UUID,
  WEB,
} from "../harness/api/fail-closed-rig.ts";
import {
  createRecordingPurchaseEligibilityStore,
  ENTRY_REF,
} from "../harness/api/purchase-eligibility.ts";
import {
  errorOf,
  SUBJECT as PURCHASE_SUBJECT,
  purchaseStartRig,
} from "../harness/api/purchase-start-rig.ts";
import { createRecordingProfileStore, REVIEW_CASE_REF } from "../harness/api/self-profile.ts";
import { testAuthSubjectRef } from "../harness/rate-limit/api.ts";

type Control = "authentication" | "email_verification" | "business_profile" | "authorization";
type FailureClass = "SECURITY_FAILURE" | "TEMPORARY_FAILURE" | "CONSISTENCY_FAILURE";

const PROFILE = "/api/v1/self/profile";
const PROVISION = "/api/v1/self/profile/provision";
const ELIGIBILITY = "/api/v1/self/purchases/eligibility";
const ELIGIBILITY_BODY = JSON.stringify({
  items: [
    {
      kind: "ENTRY",
      target_ref: "00000000-0000-4000-8000-0000000005e1",
      requested_quantity: 1,
    },
  ],
});

const profileOf = (authSubject: string, publicRef = "00000000-0000-4000-8000-0000000000a3") => ({
  id: "1",
  publicRef,
  authSubject,
});
const directoryOf = (authSubject = SUBJECT) => ({ authSubject, emailVerified: true });

interface Case {
  readonly label: string;
  readonly request: { path: string; init: RequestInit };
  readonly options?: Parameters<typeof failClosedRig>[0];
  readonly status: number;
  /** The code of the HTTP error envelope (unchanged by this work). */
  readonly code: string;
  readonly control: Control;
  readonly failureClass: FailureClass;
  readonly operation: string;
}
const get = (path: string, headers: Record<string, string> = bearer): Case["request"] => ({
  path,
  init: { headers },
});

const CASES: Case[] = [
  {
    label: "no token (step 2)",
    request: get(PROFILE, {}),
    status: 401,
    code: "AUTHENTICATION_REQUIRED",
    control: "authentication",
    failureClass: "SECURITY_FAILURE",
    operation: "API-AUTH-002",
  },
  {
    label: "an invalid token (step 2)",
    request: get(PROFILE, { Authorization: `Bearer ${BAD}` }),
    status: 401,
    code: "AUTHENTICATION_REQUIRED",
    control: "authentication",
    failureClass: "SECURITY_FAILURE",
    operation: "API-AUTH-002",
  },
  {
    label: "the Auth service / JWKS is unavailable (step 2, OBS-SEC-010 clause 2)",
    request: get(PROFILE),
    options: {
      verifier: {
        verify: async () => {
          throw new AuthFailure("unavailable");
        },
      },
    },
    status: 503,
    code: "AUTH_SERVICE_TEMPORARY_FAILURE",
    control: "authentication",
    failureClass: "TEMPORARY_FAILURE",
    operation: "API-AUTH-002",
  },
  {
    label: "the one directory read fails (the first step that needs the database is step 3)",
    request: get(PROFILE),
    options: {
      principal: () => {
        throw new Error("synthetic directory failure");
      },
    },
    status: 503,
    code: "DATABASE_TEMPORARY_FAILURE",
    control: "email_verification",
    failureClass: "TEMPORARY_FAILURE",
    operation: "API-AUTH-002",
  },
  {
    // PR #126 review: step 3 judges whether the Identity exists (SPEC-110 section 24.1; UCR-160-004 (2)).
    label: "no directory row for the Auth Subject (step 3)",
    request: get(PROFILE),
    options: { principal: () => ({ directory: null, profile: null, roles: [] }) },
    status: 401,
    code: "AUTHENTICATION_REQUIRED",
    control: "email_verification",
    failureClass: "SECURITY_FAILURE",
    operation: "API-AUTH-002",
  },
  {
    label: "the Email is not verified (step 3)",
    request: get(PROFILE),
    options: { principal: () => principalRow("unverified") },
    status: 403,
    code: "EMAIL_VERIFICATION_REQUIRED",
    control: "email_verification",
    failureClass: "SECURITY_FAILURE",
    operation: "API-AUTH-002",
  },
  {
    label: "the directory row is of another subject (step 3)",
    request: get(PROFILE),
    options: { principal: () => principalRow("directory_mismatch") },
    status: 409,
    code: "CONSISTENCY_REVIEW_REQUIRED",
    control: "email_verification",
    failureClass: "CONSISTENCY_FAILURE",
    operation: "API-AUTH-002",
  },
  {
    label: "emailVerified is not a boolean (step 3)",
    request: get(PROFILE),
    options: { principal: () => principalRow("email_flag_not_boolean") },
    status: 409,
    code: "CONSISTENCY_REVIEW_REQUIRED",
    control: "email_verification",
    failureClass: "CONSISTENCY_FAILURE",
    operation: "API-AUTH-002",
  },
  {
    label: "there is no Business Profile (step 5)",
    request: get(PROFILE),
    options: { principal: () => principalRow("no_profile") },
    status: 403,
    code: "AUTHORIZATION_DENIED",
    control: "business_profile",
    failureClass: "SECURITY_FAILURE",
    operation: "API-AUTH-002",
  },
  {
    label: "the Profile is of another subject (step 5)",
    request: get(PROFILE),
    options: { principal: () => principalRow("inconsistent") },
    status: 409,
    code: "CONSISTENCY_REVIEW_REQUIRED",
    control: "business_profile",
    failureClass: "CONSISTENCY_FAILURE",
    operation: "API-AUTH-002",
  },
  {
    label: "the Profile's public reference is not a UUID (step 5)",
    request: get(PROFILE),
    options: { principal: () => principalRow("profile_bad_ref") },
    status: 409,
    code: "CONSISTENCY_REVIEW_REQUIRED",
    control: "business_profile",
    failureClass: "CONSISTENCY_FAILURE",
    operation: "API-AUTH-002",
  },
  {
    label: "a Role value that is not STAFF or ADMINISTRATOR (the current Role Assignment, step 6)",
    request: get(PROFILE),
    options: { principal: () => principalRow("unknown_role") },
    status: 409,
    code: "CONSISTENCY_REVIEW_REQUIRED",
    control: "authorization",
    failureClass: "CONSISTENCY_FAILURE",
    operation: "API-AUTH-002",
  },
  {
    label: "the Profile and a Role are both wrong (the Profile is decided first)",
    request: get(PROFILE),
    options: {
      principal: () => ({
        directory: directoryOf(),
        profile: profileOf(SUBJECT, "not-a-uuid"),
        roles: ["CUSTOMER"],
      }),
    },
    status: 409,
    code: "CONSISTENCY_REVIEW_REQUIRED",
    control: "business_profile",
    failureClass: "CONSISTENCY_FAILURE",
    operation: "API-AUTH-002",
  },
  {
    label: "API-AUTH-003: a Role with no Profile (the provisioning guard, AR-ID-006)",
    request: {
      path: PROVISION,
      init: { method: "POST", headers: authenticated(), body: "{}" },
    },
    options: {
      principal: () => ({ directory: directoryOf(), profile: null, roles: ["STAFF"] }),
    },
    status: 409,
    code: "CONSISTENCY_REVIEW_REQUIRED",
    control: "business_profile",
    failureClass: "CONSISTENCY_FAILURE",
    operation: "API-AUTH-003",
  },
  {
    label: "API-AUTH-003: the Email is not verified",
    request: {
      path: PROVISION,
      init: { method: "POST", headers: authenticated(), body: "{}" },
    },
    options: { principal: () => principalRow("unverified_no_profile") },
    status: 403,
    code: "EMAIL_VERIFICATION_REQUIRED",
    control: "email_verification",
    failureClass: "SECURITY_FAILURE",
    operation: "API-AUTH-003",
  },
  {
    label: "API-AUTH-004: the Profile is of another subject",
    request: {
      path: PROFILE,
      init: { method: "PATCH", headers: authenticated(), body: '{"display_name":"x"}' },
    },
    options: { principal: () => principalRow("inconsistent") },
    status: 409,
    code: "CONSISTENCY_REVIEW_REQUIRED",
    control: "business_profile",
    failureClass: "CONSISTENCY_FAILURE",
    operation: "API-AUTH-004",
  },
];

const LEVEL_OF: Record<FailureClass, { level: string; result: string }> = {
  SECURITY_FAILURE: { level: "WARN", result: "REJECTED" },
  TEMPORARY_FAILURE: { level: "WARN", result: "FAILED" },
  CONSISTENCY_FAILURE: { level: "ERROR", result: "FAILED" },
};

const refusalOf = (rig: FailClosedRig, res: Response, expected: Case) => {
  const events = rig.failClosed();
  expect(events).toHaveLength(1);
  const [event] = events as [Record<string, unknown>];
  expect(event).toMatchObject({
    event_name: FAIL_CLOSED_EVENT,
    control_category: expected.control,
    operation_id: expected.operation,
    request_id: res.headers.get("X-Request-Id"),
    failure_class: expected.failureClass,
    is_retry: false,
    // SPEC-160 section 17 (PR #126 review): an ordinary security rejection is WARN / REJECTED, a retryable failure
    // WARN / FAILED and a Consistency Failure ERROR / FAILED.
    ...LEVEL_OF[expected.failureClass],
  });
  // SPEC-160 section 19.1 (PR #126 review): the Business Profile is unresolved, so the actor is the verified Auth
  // Subject's fingerprint as AUTHENTICATED_USER, never a Profile reference or a Role of the guard's Principal.
  if (expected.control === "business_profile")
    expect(event).toMatchObject({
      actor_type: "AUTHENTICATED_USER",
      actor_ref: testAuthSubjectRef(SUBJECT),
    });
  // The execution id is the request's own: the same value as in the request's completion log.
  expect(event.operation_execution_id).toMatch(UUID);
  const completions = rig.completed();
  expect(completions).toHaveLength(1);
  expect(completions[0]).toMatchObject({
    operation_id: expected.operation,
    operation_execution_id: event.operation_execution_id,
    http_status: expected.status,
  });
  return event;
};

describe("TC-OBS-SEC-010-003 the control of an auth refusal, and the Operation, in security.fail_closed.triggered (OBS-SEC-010, OBS-SEC-011, SEC-AUTH-003, TST-OBS-001)", () => {
  it.each(CASES)(
    "TC-OBS-SEC-010-003 $label: one event with control $control, the answer unchanged",
    async (testCase) => {
      const rig = failClosedRig(testCase.options);
      const res = await rig.send(testCase.request.path, testCase.request.init);
      expect(res.status).toBe(testCase.status);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(testCase.code);
      const event = refusalOf(rig, res, testCase);
      // error_code is the one of the answer (kept): the HTTP code.
      expect(event.error_code).toBe(testCase.code);
      // Nothing that identifies the caller reaches the log (OBS-SEC-007, OBS-AUTH-001).
      for (const secret of [SUBJECT, GOOD, BAD, PEER_IP, WEB])
        expect(rig.lines.join("\n"), secret).not.toContain(secret);
    },
  );

  it("TC-OBS-SEC-010-003 API-PUR-ELG-001: a verified Email with no Profile is a 409 STATE_CONFLICT that is still the business_profile control (section 22.2)", async () => {
    const rig = failClosedRig({ principal: () => principalRow("no_profile") });
    const res = await rig.send(ELIGIBILITY, {
      method: "POST",
      headers: authenticated(),
      body: ELIGIBILITY_BODY,
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("STATE_CONFLICT");
    const event = refusalOf(rig, res, {
      label: "",
      request: get(ELIGIBILITY),
      status: 409,
      code: "STATE_CONFLICT",
      control: "business_profile",
      failureClass: "SECURITY_FAILURE",
      operation: "API-PUR-ELG-001",
    });
    expect(event.error_code).toBe("STATE_CONFLICT");
  });

  it("TC-OBS-SEC-010-003 API-PUR-ELG-001: a Profile that vanished after the guard (the read answers profile_missing) is the same 409 STATE_CONFLICT with one business_profile event of a Consistency Failure (section 22.2, section 17: ERROR / FAILED)", async () => {
    const store = createRecordingPurchaseEligibilityStore();
    store.inject("PURCHASE.PROFILE_MISSING");
    const rig = failClosedRig({ purchaseEligibility: store });
    const res = await rig.send(ELIGIBILITY, {
      method: "POST",
      headers: authenticated(),
      body: ELIGIBILITY_BODY,
    });
    // The answer is unchanged.
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("STATE_CONFLICT");
    expect(store.calls).toHaveLength(1);
    const event = refusalOf(rig, res, {
      label: "",
      request: get(ELIGIBILITY),
      status: 409,
      code: "STATE_CONFLICT",
      control: "business_profile",
      // PR #126 review: the guard resolved the Profile, so its absence here is an internal inconsistency.
      failureClass: "CONSISTENCY_FAILURE",
      operation: "API-PUR-ELG-001",
    });
    expect(event.error_code).toBe("STATE_CONFLICT");
    expect(rig.lines.join("\n")).not.toContain(SUBJECT);
  });

  // PR #126 review: API-AUTH-003 answers 409 CONSISTENCY_REVIEW_REQUIRED when the provisioning INSERT and its
  // reselect found no row and the repository committed a Case (REL-AUTH-009). The Business Profile could not be
  // resolved, so the refusal is the business_profile control (section 22.2), besides the lifecycle event of the Case.
  it.each([
    "PROFILE.REVIEW_REQUIRED",
    "PROFILE.REVIEW_RECURRENCE",
    "PROFILE.REVIEW_EXISTING",
    "PROFILE.REVIEW_EXISTING_RESOLVED",
  ] as const)(
    "TC-OBS-SEC-010-003 API-AUTH-003: a provisioning that ends in a consistency review (%s) is the same 409 with one business_profile event",
    async (point) => {
      // An empty store: the INSERT and its reselect find no row for the subject.
      const profiles = createRecordingProfileStore({});
      profiles.inject(point);
      const rig = failClosedRig({ principal: () => principalRow("no_profile"), profiles });
      const res = await rig.send(PROVISION, {
        method: "POST",
        headers: authenticated(),
        body: "{}",
      });
      // The answer is unchanged.
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
        "CONSISTENCY_REVIEW_REQUIRED",
      );
      expect(profiles.provisions).toHaveLength(1);
      const event = refusalOf(rig, res, {
        label: "",
        request: get(PROVISION),
        status: 409,
        code: "CONSISTENCY_REVIEW_REQUIRED",
        control: "business_profile",
        failureClass: "CONSISTENCY_FAILURE",
        operation: "API-AUTH-003",
      });
      expect(event.error_code).toBe("CONSISTENCY_REVIEW_REQUIRED");
      // The lifecycle event of the Case is still written, and the Case reference stays out of the refusal.
      expect(
        rig.records.filter((r) => r.event_name === "consistency_review.lifecycle.changed"),
      ).toHaveLength(1);
      expect(JSON.stringify(event)).not.toContain(REVIEW_CASE_REF);
      expect(rig.lines.join("\n")).not.toContain(SUBJECT);
    },
  );

  // PR #126 review: a Business Profile that the guard resolved and that a later read cannot find is a consistency
  // defect: the answer stays 500 INTERNAL_ERROR, and it is one business_profile event (section 22.2) of a Consistency
  // Failure (section 17: ERROR / FAILED), as the same defect of API-PUR-ELG-001 is.
  it.each([
    ["API-AUTH-002", { method: "GET", headers: authenticated() }],
    [
      "API-AUTH-004",
      { method: "PATCH", headers: authenticated(), body: JSON.stringify({ display_name: "x" }) },
    ],
  ] as const)(
    "TC-OBS-SEC-010-003 %s: a Profile that vanished after the guard is the same 500 with one business_profile event",
    async (operation, init) => {
      const profiles = createRecordingProfileStore();
      profiles.inject("PROFILE.ROW_MISSING");
      // An Administrator's Principal: the event must not carry the Role or the Profile the guard resolved.
      const rig = failClosedRig({
        profiles,
        principal: () => ({
          directory: directoryOf(),
          profile: profileOf(SUBJECT),
          roles: ["ADMINISTRATOR"],
        }),
      });
      const res = await rig.send(PROFILE, init);
      expect(res.status).toBe(500);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("INTERNAL_ERROR");
      const event = refusalOf(rig, res, {
        label: "",
        request: get(PROFILE),
        status: 500,
        code: "INTERNAL_ERROR",
        control: "business_profile",
        failureClass: "CONSISTENCY_FAILURE",
        operation,
      });
      expect(event.error_code).toBe("INTERNAL_ERROR");
      expect(rig.lines.join("\n")).not.toContain(SUBJECT);
    },
  );

  it("TC-OBS-SEC-010-003 API-PUR-ENTRY-001: a Profile that the eligibility pre-check cannot find is the same 500 with one business_profile event", async () => {
    const r = purchaseStartRig();
    r.eligibility.inject("PURCHASE.PROFILE_MISSING");
    const res = await r.post({ offering_ref: ENTRY_REF, quantity: 2 });
    expect(res.status).toBe(500);
    expect((await errorOf(res)).code).toBe("INTERNAL_ERROR");
    expect(r.entryStore.calls).toEqual([]);
    const events = r.records.filter((x) => x.event_name === FAIL_CLOSED_EVENT);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      control_category: "business_profile",
      operation_id: "API-PUR-ENTRY-001",
      error_code: "INTERNAL_ERROR",
      failure_class: "CONSISTENCY_FAILURE",
      level: "ERROR",
      result: "FAILED",
      request_id: res.headers.get("X-Request-Id"),
      // SPEC-160 section 19.1: the unresolved Profile is not named; the Auth Subject's fingerprint is.
      actor_type: "AUTHENTICATED_USER",
      actor_ref: testAuthSubjectRef(PURCHASE_SUBJECT),
    });
    expect(events[0]?.operation_execution_id).toMatch(UUID);
  });

  // PR #126 review: transaction A locks the Business Profile first (SPEC-100 section 47); a Profile that the guard and
  // the eligibility pre-check resolved and that the lock cannot find is the repository's typed defect. The answer
  // stays 500 INTERNAL_ERROR and the Checkout port is not called; it is one business_profile event.
  it("TC-OBS-SEC-010-003 API-PUR-ENTRY-001: a Profile that transaction A cannot lock is the same 500 with one business_profile event", async () => {
    const r = purchaseStartRig();
    r.entryStore.throws(new BusinessProfileNotFoundError());
    const res = await r.post({ offering_ref: ENTRY_REF, quantity: 2 });
    expect(res.status).toBe(500);
    expect((await errorOf(res)).code).toBe("INTERNAL_ERROR");
    expect(r.entryStore.calls).toHaveLength(1);
    expect(r.checkout.calls).toEqual([]);
    const events = r.records.filter((x) => x.event_name === FAIL_CLOSED_EVENT);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      control_category: "business_profile",
      operation_id: "API-PUR-ENTRY-001",
      error_code: "INTERNAL_ERROR",
      failure_class: "CONSISTENCY_FAILURE",
      level: "ERROR",
      result: "FAILED",
      request_id: res.headers.get("X-Request-Id"),
      // SPEC-160 section 19.1: the unresolved Profile is not named; the Auth Subject's fingerprint is.
      actor_type: "AUTHENTICATED_USER",
      actor_ref: testAuthSubjectRef(PURCHASE_SUBJECT),
    });
  });

  it("TC-OBS-SEC-010-003 API-PUR-ENTRY-001: another defect of transaction A stays a 500 with no fail-closed event", async () => {
    const r = purchaseStartRig();
    r.entryStore.throws(new Error("synthetic repository defect"));
    const res = await r.post({ offering_ref: ENTRY_REF, quantity: 2 });
    expect(res.status).toBe(500);
    expect((await errorOf(res)).code).toBe("INTERNAL_ERROR");
    expect(r.records.filter((x) => x.event_name === FAIL_CLOSED_EVENT)).toEqual([]);
  });

  it("TC-OBS-SEC-010-003 API-PUR-ELG-001: the Email check still refuses first, with email_verification", async () => {
    const rig = failClosedRig({ principal: () => principalRow("unverified_no_profile") });
    const res = await rig.send(ELIGIBILITY, {
      method: "POST",
      headers: authenticated(),
      body: ELIGIBILITY_BODY,
    });
    expect(res.status).toBe(403);
    expect(rig.failClosed()).toHaveLength(1);
    expect(rig.failClosed()[0]).toMatchObject({
      control_category: "email_verification",
      operation_id: "API-PUR-ELG-001",
      error_code: "EMAIL_VERIFICATION_REQUIRED",
    });
  });

  it("TC-OBS-SEC-010-003 a missing Capability is the authorization control (SPEC-140 section 15 step 6 / 7, CAPABILITY_DENIED)", async () => {
    // No registered Operation is capability-limited yet, so a harness-only route is mounted on the real app (as the
    // order tests do). The route is not in the registry, so what the event's operation_id is for it is not asserted.
    const rig = failClosedRig();
    const verifier = { verify: async () => ({ subject: SUBJECT }) };
    const store = { findByAuthSubject: async () => principalRow("verified") };
    rig.app.get(
      "/api/v1/test/cap",
      requirePrincipal(verifier, store),
      requireVerifiedEmail(),
      requireCapability("entry_checkin.execute"),
      (c) => c.json({ ok: true }),
    );
    const res = await rig.send("/api/v1/test/cap", { headers: bearer });
    expect(res.status).toBe(403);
    expect(rig.failClosed()).toHaveLength(1);
    expect(rig.failClosed()[0]).toMatchObject({
      control_category: "authorization",
      error_code: "AUTHORIZATION_DENIED",
      failure_class: "SECURITY_FAILURE",
      request_id: res.headers.get("X-Request-Id"),
    });
  });

  it("TC-OBS-SEC-010-003 an allowed request and a granted Capability write no fail-closed event", async () => {
    const rig = failClosedRig();
    expect((await rig.send(PROFILE, { headers: bearer })).status).toBe(200);
    expect(rig.failClosed()).toEqual([]);
    const staff = failClosedRig({ principal: () => principalRow("admin") });
    const verifier = { verify: async () => ({ subject: SUBJECT }) };
    const store = { findByAuthSubject: async () => principalRow("admin") };
    staff.app.get(
      "/api/v1/test/cap",
      requirePrincipal(verifier, store),
      requireVerifiedEmail(),
      requireCapability("orders.manage.read"),
      (c) => c.json({ ok: true }),
    );
    expect((await staff.send("/api/v1/test/cap", { headers: bearer })).status).toBe(200);
    expect(staff.failClosed()).toEqual([]);
  });

  it("TC-OBS-SEC-010-003 no control_category is written outside security.fail_closed.triggered, and no internal key outside it", async () => {
    for (const testCase of CASES) {
      const rig = failClosedRig(testCase.options);
      await rig.send(testCase.request.path, testCase.request.init);
      for (const record of rig.records.filter((r) => r.event_name !== FAIL_CLOSED_EVENT)) {
        expect(record, `${testCase.label}: ${String(record.event_name)}`).not.toHaveProperty(
          "control_category",
        );
        expect(String(record.operation_id ?? "")).not.toMatch(/^(HTTP|STARTUP|READINESS)\./);
      }
    }
  });
});
