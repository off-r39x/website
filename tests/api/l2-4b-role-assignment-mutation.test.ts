import { describe, expect, it } from "vitest";
import {
  createRecordingAuditWriteFailureMetrics,
  METRIC_FAILURE_MARKER,
} from "../harness/api/audit-write-failure-metrics.ts";
import {
  ASSIGNMENT_REF,
  assignmentRow,
  auditWriteFailures,
  expectedDeactivateClaim,
  expectedGrantClaim,
  KEY,
  lastAdminProtections,
  OTHER_KEY,
  PROFILE_REF,
  type RoleAssignmentRigOptions,
  type RoleAssignmentRowLike,
  type RoleDeactivateResultLike,
  type RoleGrantResultLike,
  type RolePrincipalKind,
  ref,
  roleAssignmentRig,
  rolePrincipal,
  SUMMARY_KEYS,
  summaryData,
  TARGET_PROFILE_REF,
} from "../harness/api/role-assignment-rig.ts";

// PR-L2-4b C1 (TC-API-ADM-ROL-002-002, TC-API-ADM-ROL-003-002, TC-OBS-AUTH-004-001, TC-API-ADM-ROL-002-007, TC-RLM-004-298 and
// TC-TST-OBS-005-001, G4): the HTTP contract of API-ADM-ROL-002 (POST /api/v1/admin/role-assignments, Grant Role Assignment) and
// API-ADM-ROL-003 (POST .../{role_assignment_ref}/deactivate), SPEC-110 §48 (UCR-110-024), §18.1 / §24.1 / §51 / §56.1, API-IDM-011,
// API-RLC-007, SEC-ABU-008 / 013 / 029, SPEC-160 §24 / §36.3 / §37 (OBS-AUTH-004) on createApp with a stub Principal source and a
// recording Role Assignment store (tests/harness/api/role-assignment-rig.ts: the store contract is declared there, not imported),
// the in-memory rate limit and no database. The real-PostgreSQL proof of the same table is tests/db/l2-4b-role-assignment-api.test.ts;
// this file fixes what the route and the service decide from what the store reports, and that they never reach a store function
// the table forbids (TST-GEN-002). Written before the routes exist: the paths are 404 (or 503) until PR-L2-4b C4. Synthetic data only.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const GRANT_BODY = { target_profile_ref: TARGET_PROFILE_REF, role: "STAFF" } as const;
type Envelope = {
  data?: Record<string, unknown>;
  meta?: { request_id: string };
  error?: { code: string; request_id: string; retryable: boolean; details: unknown };
};
const bodyOf = async (res: Response): Promise<Envelope> => (await res.json()) as Envelope;
const rigOf = (options: RoleAssignmentRigOptions = {}) => roleAssignmentRig(options);

/** The row a created or an existing Role Assignment of the grant shows. */
const grantedRow = (overrides: Partial<RoleAssignmentRowLike> = {}): RoleAssignmentRowLike =>
  assignmentRow(5, {
    roleAssignmentRef: ASSIGNMENT_REF,
    targetProfileRef: TARGET_PROFILE_REF,
    grantedByProfileRef: PROFILE_REF,
    ...overrides,
  });
const revokedRow = (overrides: Partial<RoleAssignmentRowLike> = {}): RoleAssignmentRowLike =>
  grantedRow({
    state: "REVOKED",
    revokedAt: "2026-12-01T00:00:09.000Z",
    revokedByProfileRef: ref(0x902),
    ...overrides,
  });
/** What a refusal after the guard writes as the denial audit (plan D-9). */
const denialOf = (
  operationId: "API-ADM-ROL-002" | "API-ADM-ROL-003",
  reasonCode: "AUTHORIZATION_DENIED" | "LAST_ADMINISTRATOR_PROTECTION",
  targetRef: string | null,
  role: "STAFF" | "ADMINISTRATOR" = "STAFF",
  targetProfileRef: string = TARGET_PROFILE_REF,
) => ({
  operationId,
  requestId: expect.stringMatching(UUID),
  operationExecutionId: expect.stringMatching(UUID),
  actorType: "ADMINISTRATOR",
  actorProfileRef: PROFILE_REF,
  effectiveRole: "ADMINISTRATOR",
  reasonCode,
  targetRef,
  summary: { role, targetProfileRef },
});

describe("TC-API-ADM-ROL-002-002 the grant answers what the store reports: 201, 200, 409, 404, 403, 503 or 500, and a refusal is written as a denial audit only when it is a refusal of the Actor (SPEC-110 §48 ROL-002, §51, OBS-AUD-009)", () => {
  it("TC-API-ADM-ROL-002-002 (a) a created assignment is 201 with { data: summary, meta: { request_id } } and Cache-Control no-store; the store is asked once with the claim of the request, the Actor, the target, the role and the audit context; no denial is written", async () => {
    const r = rigOf();
    const res = await r.grantRole(GRANT_BODY);
    expect(res.status).toBe(201);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = await bodyOf(res);
    expect(Object.keys(body.data ?? {}).sort()).toEqual(SUMMARY_KEYS);
    expect(body.data).toEqual(
      summaryData(
        assignmentRow(9, {
          targetProfileRef: TARGET_PROFILE_REF,
          grantedByProfileRef: PROFILE_REF,
        }),
      ),
    );
    expect(body.meta?.request_id).toMatch(UUID);
    expect(r.roles.grantCalls).toEqual([
      {
        claim: expectedGrantClaim(TARGET_PROFILE_REF, "STAFF"),
        actorProfileRef: PROFILE_REF,
        targetProfileRef: TARGET_PROFILE_REF,
        role: "STAFF",
        audit: {
          requestId: body.meta?.request_id,
          operationExecutionId: expect.stringMatching(UUID),
        },
      },
    ]);
    expect(r.roles.deactivateCalls).toEqual([]);
    expect(r.roles.denialCalls).toEqual([]);
    expect(lastAdminProtections(r.records)).toEqual([]);
  });

  it("TC-API-ADM-ROL-002-002 (a2) an Administrator grant is 201 too; an upper-case target reference reaches the store (and the claim digest) lower-cased, and the Administrator's own Principal decides the Actor (a header or a field naming another Profile changes nothing)", async () => {
    const r = rigOf();
    const res = await r.grantRole(
      { target_profile_ref: TARGET_PROFILE_REF.toUpperCase(), role: "ADMINISTRATOR" },
      KEY,
      { "X-Profile-Ref": ref(0x999), "X-Role": "ADMINISTRATOR" },
    );
    expect(res.status).toBe(201);
    expect(r.roles.grantCalls).toHaveLength(1);
    expect(r.roles.grantCalls[0]).toMatchObject({
      claim: expectedGrantClaim(TARGET_PROFILE_REF, "ADMINISTRATOR"),
      actorProfileRef: PROFILE_REF,
      targetProfileRef: TARGET_PROFILE_REF,
      role: "ADMINISTRATOR",
    });
  });

  it("TC-API-ADM-ROL-002-002 (b) an existing active assignment (another key, or a lost race) and a replay are 200 with the eight-key summary of the row the store returns; a replay of a grant that was deactivated since shows REVOKED (plan S-3), and neither writes a denial", async () => {
    for (const [status, row] of [
      ["existing", grantedRow()],
      ["replay", grantedRow()],
      ["replay", revokedRow()],
    ] as const) {
      const r = rigOf();
      r.roles.setGrant({ status, assignment: row });
      const res = await r.grantRole(GRANT_BODY);
      expect(res.status, `${status} ${row.state}`).toBe(200);
      const body = await bodyOf(res);
      expect(Object.keys(body.data ?? {}).sort(), `${status} ${row.state}`).toEqual(SUMMARY_KEYS);
      expect(body.data, `${status} ${row.state}`).toEqual(summaryData(row));
      expect(r.roles.denialCalls, `${status} ${row.state}`).toEqual([]);
    }
  });

  it("TC-API-ADM-ROL-002-002 (c) a key used for another request is 409 IDEMPOTENCY_KEY_REUSED (details null, not retryable, no data) and no denial is written", async () => {
    const r = rigOf();
    r.roles.setGrant({ status: "reused" });
    const res = await r.grantRole(GRANT_BODY, OTHER_KEY);
    expect(res.status).toBe(409);
    const body = await bodyOf(res);
    expect(body.error).toMatchObject({
      code: "IDEMPOTENCY_KEY_REUSED",
      details: null,
      retryable: false,
    });
    expect(body).not.toHaveProperty("data");
    expect(r.roles.denialCalls).toEqual([]);
  });

  it("TC-API-ADM-ROL-002-002 (d) a target that does not exist or has no Auth Identity is 404 RESOURCE_NOT_FOUND (details null, no data), and no denial audit is written for it", async () => {
    const r = rigOf();
    r.roles.setGrant({ status: "not_found" });
    const res = await r.grantRole(GRANT_BODY);
    expect(res.status).toBe(404);
    const body = await bodyOf(res);
    expect(body.error).toMatchObject({ code: "RESOURCE_NOT_FOUND", details: null });
    expect(body).not.toHaveProperty("data");
    expect(r.roles.denialCalls).toEqual([]);
  });

  it("TC-API-ADM-ROL-002-002 (e) a grant to oneself and a grant by an Actor whose Administrator Role is no longer active are 403 AUTHORIZATION_DENIED (details null, no data) and each writes exactly one denial audit with reason AUTHORIZATION_DENIED, no target assignment and the role and the target Profile as the summary (plan D-9)", async () => {
    for (const status of ["self", "actor_revoked"] as const) {
      for (const role of ["STAFF", "ADMINISTRATOR"] as const) {
        const r = rigOf();
        r.roles.setGrant({ status });
        const res = await r.grantRole({ target_profile_ref: TARGET_PROFILE_REF, role });
        expect(res.status, `${status} ${role}`).toBe(403);
        const body = await bodyOf(res);
        expect(body.error, `${status} ${role}`).toMatchObject({
          code: "AUTHORIZATION_DENIED",
          details: null,
          retryable: false,
        });
        expect(body, `${status} ${role}`).not.toHaveProperty("data");
        expect(r.roles.denialCalls, `${status} ${role}`).toEqual([
          {
            ...denialOf("API-ADM-ROL-002", "AUTHORIZATION_DENIED", null, role),
            requestId: body.error?.request_id,
          },
        ]);
        expect(lastAdminProtections(r.records), `${status} ${role}`).toEqual([]);
      }
    }
  });

  it("TC-API-ADM-ROL-002-002 (f) an unavailable database and an outcome that is not known are 503 DATABASE_TEMPORARY_FAILURE (retryable, details null, no data, never a success and never a replay of an unknown result), and no denial is written", async () => {
    for (const status of ["unavailable", "commit_unknown"] as const) {
      const r = rigOf();
      r.roles.setGrant({ status });
      const res = await r.grantRole(GRANT_BODY);
      expect(res.status, status).toBe(503);
      const body = await bodyOf(res);
      expect(body.error, status).toMatchObject({
        code: "DATABASE_TEMPORARY_FAILURE",
        retryable: true,
        details: null,
      });
      expect(body, status).not.toHaveProperty("data");
      expect(r.roles.denialCalls, status).toEqual([]);
    }
  });

  it("TC-API-ADM-ROL-002-002 (g) a row that does not fit the summary schema is 500 INTERNAL_ERROR with no data, whichever success the store reports (DEV-API-003): an ACTIVE row with revoked_at, a REVOKED row without revoked_at, an upper-case reference, a granted_at without milliseconds and an unknown Role", async () => {
    const bad: RoleAssignmentRowLike[] = [
      grantedRow({ revokedAt: "2026-12-01T00:00:09.000Z" }),
      grantedRow({ state: "REVOKED", revokedAt: null }),
      grantedRow({ roleAssignmentRef: ASSIGNMENT_REF.toUpperCase() }),
      grantedRow({ grantedAt: "2026-12-01T00:00:05Z" }),
      grantedRow({ role: "CUSTOMER" as unknown as "STAFF" }),
    ];
    for (const status of ["created", "existing", "replay"] as const)
      for (const assignment of bad) {
        const r = rigOf();
        r.roles.setGrant({ status, assignment });
        const res = await r.grantRole(GRANT_BODY);
        expect(res.status, `${status} ${JSON.stringify(assignment)}`).toBe(500);
        const body = await bodyOf(res);
        expect(body.error?.code).toBe("INTERNAL_ERROR");
        expect(body).not.toHaveProperty("data");
      }
  });

  it("TC-API-ADM-ROL-002-002 (h) a store that throws is 500 INTERNAL_ERROR and one that throws SQLSTATE 57014 is 503 DATABASE_TEMPORARY_FAILURE, neither with data; an unavailable database injected as FP.DB.INSIDE_STATEMENT is 503", async () => {
    for (const [point, status, code] of [
      ["ROLE.STORE_THROWS", 500, "INTERNAL_ERROR"],
      ["ROLE.STATEMENT_TIMEOUT", 503, "DATABASE_TEMPORARY_FAILURE"],
      ["FP.DB.INSIDE_STATEMENT", 503, "DATABASE_TEMPORARY_FAILURE"],
    ] as const) {
      const r = rigOf();
      r.roles.inject(point);
      const res = await r.grantRole(GRANT_BODY);
      expect(res.status, point).toBe(status);
      const body = await bodyOf(res);
      expect(body.error?.code, point).toBe(code);
      expect(body, point).not.toHaveProperty("data");
    }
  });

  it("TC-API-ADM-ROL-002-002 (i) an app given no roleAssignments dependency is 503 TEMPORARY_UNAVAILABLE (retryable, details null) for an Administrator: the grant fails closed", async () => {
    const r = rigOf({ omitStore: true });
    const res = await r.grantRole(GRANT_BODY);
    expect(res.status).toBe(503);
    const body = await bodyOf(res);
    expect(body.error).toMatchObject({
      code: "TEMPORARY_UNAVAILABLE",
      retryable: true,
      details: null,
    });
    expect(body).not.toHaveProperty("data");
  });

  it("TC-API-ADM-ROL-002-002 (j) an invalid body is 400 before the store: VALIDATION_FAILED for an extra field, a Role that is not STAFF or ADMINISTRATOR, a missing key, a non-UUID target and an array, MALFORMED_REQUEST for a body that is not JSON and an empty body (SPEC-110 §21); no store function is called", async () => {
    const bad: [string, string, string?][] = [
      ["extra", JSON.stringify({ ...GRANT_BODY, capabilities: ["role_assignment.manage"] })],
      ["role", JSON.stringify({ ...GRANT_BODY, role: "OWNER" })],
      ["lower role", JSON.stringify({ ...GRANT_BODY, role: "staff" })],
      ["no role", JSON.stringify({ target_profile_ref: TARGET_PROFILE_REF })],
      ["no target", JSON.stringify({ role: "STAFF" })],
      ["bad target", JSON.stringify({ target_profile_ref: "not-a-uuid", role: "STAFF" })],
      [
        "nil target",
        JSON.stringify({
          target_profile_ref: "00000000-0000-0000-0000-000000000000",
          role: "STAFF",
        }),
      ],
      ["not json", "{target_profile_ref", "MALFORMED_REQUEST"],
      ["empty", "", "MALFORMED_REQUEST"],
      ["array", JSON.stringify([GRANT_BODY])],
    ];
    for (const [name, text, code = "VALIDATION_FAILED"] of bad) {
      // One rig per request: the Stage 2 burst of the class is not what this case is about.
      const r = rigOf();
      const res = await r.grantRaw(text);
      expect(res.status, name).toBe(400);
      const body = await bodyOf(res);
      expect(body.error, name).toMatchObject({ code, details: null });
      expect(body, name).not.toHaveProperty("data");
      expect(r.roles.sequence, name).toEqual([]);
    }
  });
});

describe("TC-API-ADM-ROL-003-002 the deactivation answers what the store reports after the lookup (SPEC-110 §48 ROL-003, §51, API-IDM-006 / 007, SEC-ABU-029)", () => {
  it("TC-API-ADM-ROL-003-002 (a) an assignment the lookup does not find is 404 RESOURCE_NOT_FOUND (details null, no data); neither the store's deactivate nor the denial audit is called, and the lookup got the reference lower-cased", async () => {
    const r = rigOf();
    r.roles.setLookup({ kind: "not_found" });
    const res = await r.deactivateRole(ASSIGNMENT_REF.toUpperCase());
    expect(res.status).toBe(404);
    const body = await bodyOf(res);
    expect(body.error).toMatchObject({ code: "RESOURCE_NOT_FOUND", details: null });
    expect(body).not.toHaveProperty("data");
    expect(r.roles.lookupCalls).toEqual([ASSIGNMENT_REF]);
    expect(r.roles.deactivateCalls).toEqual([]);
    expect(r.roles.denialCalls).toEqual([]);
  });

  it("TC-API-ADM-ROL-003-002 (b) a revocation, an assignment that was already REVOKED and a replay are 200 with the summary of the row the store returns; the store is asked once with the claim, the Actor, the reference, the target Profile and the Role the lookup found, and the audit context", async () => {
    for (const [status, row] of [
      ["revoked", revokedRow()],
      ["already_revoked", revokedRow()],
      ["replay", revokedRow()],
      ["replay", grantedRow()],
    ] as const) {
      const r = rigOf();
      r.roles.setLookup({
        kind: "found",
        roleAssignmentRef: ASSIGNMENT_REF,
        targetProfileRef: TARGET_PROFILE_REF,
        role: "STAFF",
      });
      r.roles.setDeactivate({ status, assignment: row });
      const res = await r.deactivateRole(ASSIGNMENT_REF);
      expect(res.status, `${status} ${row.state}`).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      const body = await bodyOf(res);
      expect(Object.keys(body.data ?? {}).sort(), status).toEqual(SUMMARY_KEYS);
      expect(body.data, `${status} ${row.state}`).toEqual(summaryData(row));
      expect(r.roles.deactivateCalls, status).toEqual([
        {
          claim: expectedDeactivateClaim(ASSIGNMENT_REF),
          actorProfileRef: PROFILE_REF,
          roleAssignmentRef: ASSIGNMENT_REF,
          targetProfileRef: TARGET_PROFILE_REF,
          role: "STAFF",
          audit: {
            requestId: body.meta?.request_id,
            operationExecutionId: expect.stringMatching(UUID),
          },
        },
      ]);
      expect(r.roles.denialCalls, status).toEqual([]);
      expect(lastAdminProtections(r.records), status).toEqual([]);
    }
  });

  it("TC-API-ADM-ROL-003-002 (c) a key used for another request is 409 IDEMPOTENCY_KEY_REUSED (details null) and no denial is written", async () => {
    const r = rigOf();
    r.roles.setDeactivate({ status: "reused" });
    const res = await r.deactivateRole(ASSIGNMENT_REF, OTHER_KEY);
    expect(res.status).toBe(409);
    expect((await bodyOf(res)).error).toMatchObject({
      code: "IDEMPOTENCY_KEY_REUSED",
      details: null,
    });
    expect(r.roles.denialCalls).toEqual([]);
  });

  it("TC-API-ADM-ROL-003-002 (d) a deactivation of one's own assignment and one by an Actor whose Administrator Role is no longer active are 403 AUTHORIZATION_DENIED (details null, no data); each writes exactly one denial audit (reason AUTHORIZATION_DENIED, the assignment as the target, the Role and the target Profile as the summary)", async () => {
    for (const status of ["self", "actor_revoked"] as const) {
      for (const role of ["STAFF", "ADMINISTRATOR"] as const) {
        const r = rigOf();
        r.roles.setLookup({
          kind: "found",
          roleAssignmentRef: ASSIGNMENT_REF,
          targetProfileRef: TARGET_PROFILE_REF,
          role,
        });
        r.roles.setDeactivate({ status });
        const res = await r.deactivateRole(ASSIGNMENT_REF);
        expect(res.status, `${status} ${role}`).toBe(403);
        const body = await bodyOf(res);
        expect(body.error, `${status} ${role}`).toMatchObject({
          code: "AUTHORIZATION_DENIED",
          details: null,
        });
        expect(body, `${status} ${role}`).not.toHaveProperty("data");
        expect(r.roles.denialCalls, `${status} ${role}`).toEqual([
          {
            ...denialOf("API-ADM-ROL-003", "AUTHORIZATION_DENIED", ASSIGNMENT_REF, role),
            requestId: body.error?.request_id,
          },
        ]);
        expect(lastAdminProtections(r.records), `${status} ${role}`).toEqual([]);
      }
    }
  });

  it("TC-API-ADM-ROL-003-002 (e) an unavailable lookup is 503 DATABASE_TEMPORARY_FAILURE and deactivate is not called; an unavailable database and an unknown outcome in the transaction are 503 too (retryable, details null, no data, no denial)", async () => {
    const lookup = rigOf();
    lookup.roles.setLookup({ kind: "unavailable" });
    const res = await lookup.deactivateRole(ASSIGNMENT_REF);
    expect(res.status).toBe(503);
    expect((await bodyOf(res)).error).toMatchObject({
      code: "DATABASE_TEMPORARY_FAILURE",
      retryable: true,
      details: null,
    });
    expect(lookup.roles.deactivateCalls).toEqual([]);
    for (const status of ["unavailable", "commit_unknown"] as const) {
      const r = rigOf();
      r.roles.setDeactivate({ status });
      const out = await r.deactivateRole(ASSIGNMENT_REF);
      expect(out.status, status).toBe(503);
      const body = await bodyOf(out);
      expect(body.error?.code, status).toBe("DATABASE_TEMPORARY_FAILURE");
      expect(body, status).not.toHaveProperty("data");
      expect(r.roles.denialCalls, status).toEqual([]);
    }
  });

  it("TC-API-ADM-ROL-003-002 (f) a path reference that is not a UUID (or is nil or max) is 400 VALIDATION_FAILED before the lookup: neither the lookup nor the store is called", async () => {
    for (const path of [
      "not-a-uuid",
      "00000000-0000-0000-0000-000000000000",
      "ffffffff-ffff-ffff-ffff-ffffffffffff",
      "12345",
    ]) {
      const r = rigOf();
      const res = await r.deactivateRole(path);
      expect(res.status, path).toBe(400);
      const body = await bodyOf(res);
      expect(body.error, path).toMatchObject({ code: "VALIDATION_FAILED", details: null });
      expect(body, path).not.toHaveProperty("data");
      expect(r.roles.sequence, path).toEqual([]);
    }
  });

  /** The body of a deactivation is refused before the lookup, the store and Stage 3 (F-1 case A, SPEC-110 UCR-110-026). */
  const expectBodyRefused = (r: ReturnType<typeof rigOf>, label: string) => {
    expect(r.roles.lookupCalls, label).toEqual([]);
    expect(r.roles.deactivateCalls, label).toEqual([]);
    expect(r.roles.denialCalls, label).toEqual([]);
    expect(r.roles.sequence, label).toEqual([]);
    expect(r.stage3Keys(), label).toEqual([]);
  };

  it("TC-API-ADM-ROL-003-002 (i) a Content-Type that is missing or not JSON is 415 UNSUPPORTED_MEDIA_TYPE before the lookup; application/json with a charset and {} is accepted (SPEC-110 §21)", async () => {
    for (const [name, contentType] of [
      ["missing", undefined],
      ["text/plain", "text/plain"],
    ] as const) {
      const r = rigOf();
      const res = await r.deactivateRaw(ASSIGNMENT_REF, "{}", KEY, { "Content-Type": contentType });
      expect(res.status, name).toBe(415);
      const body = await bodyOf(res);
      expect(body.error, name).toMatchObject({ code: "UNSUPPORTED_MEDIA_TYPE", details: null });
      expect(body, name).not.toHaveProperty("data");
      expectBodyRefused(r, name);
    }
    const ok = rigOf();
    const res = await ok.deactivateRaw(ASSIGNMENT_REF, "{}", KEY, {
      "Content-Type": "application/json; charset=utf-8",
    });
    expect(res.status).toBe(200);
    expect(ok.roles.deactivateCalls).toHaveLength(1);
  });

  it("TC-API-ADM-ROL-003-002 (j) a body that is not JSON, an empty body and a body with a duplicate key are 400 MALFORMED_REQUEST before the lookup: nothing is read, nothing is written, no Stage 3 counter", async () => {
    for (const [name, text] of [
      ["not json", "{state"],
      ["empty", ""],
      ["duplicate key", '{"a":1,"a":2}'],
    ] as const) {
      const r = rigOf();
      const res = await r.deactivateRaw(ASSIGNMENT_REF, text);
      expect(res.status, name).toBe(400);
      const body = await bodyOf(res);
      expect(body.error, name).toMatchObject({ code: "MALFORMED_REQUEST", details: null });
      expect(body, name).not.toHaveProperty("data");
      expectBodyRefused(r, name);
    }
  });

  it("TC-API-ADM-ROL-003-002 (k) a field the strict {} does not have, an array and null are 400 VALIDATION_FAILED (details null, no data) before the lookup: nothing is read, nothing is written, no Stage 3 counter", async () => {
    for (const [name, text] of [
      ["state", JSON.stringify({ state: "REVOKED" })],
      ["role", JSON.stringify({ role: "ADMINISTRATOR" })],
      ["revoker", JSON.stringify({ revoked_by_profile_ref: TARGET_PROFILE_REF })],
      ["array", "[]"],
      ["null", "null"],
    ] as const) {
      const r = rigOf();
      const res = await r.deactivateRaw(ASSIGNMENT_REF, text);
      expect(res.status, name).toBe(400);
      const body = await bodyOf(res);
      expect(body.error, name).toMatchObject({ code: "VALIDATION_FAILED", details: null });
      expect(body, name).not.toHaveProperty("data");
      expectBodyRefused(r, name);
    }
  });

  it("TC-API-ADM-ROL-003-002 (l) the order is the guard, the body, the path, the lookup: a bad body wins over a bad path, a bad body for an assignment that does not exist is 400 (not 404), and {} with a bad path is the 400 of (f)", async () => {
    const bad = "not-a-uuid";
    const cases = [
      [
        "415 over path",
        {
          raw: "{}",
          headers: { "Content-Type": "text/plain" },
          status: 415,
          code: "UNSUPPORTED_MEDIA_TYPE",
        },
      ],
      ["malformed over path", { raw: "{x", headers: {}, status: 400, code: "MALFORMED_REQUEST" }],
      [
        "unknown field over path",
        { raw: '{"state":"REVOKED"}', headers: {}, status: 400, code: "VALIDATION_FAILED" },
      ],
    ] as const;
    for (const [name, c] of cases) {
      const r = rigOf();
      const res = await r.deactivateRaw(bad, c.raw, KEY, c.headers);
      expect(res.status, name).toBe(c.status);
      expect((await bodyOf(res)).error?.code, name).toBe(c.code);
      expectBodyRefused(r, name);
    }
    const missing = rigOf();
    missing.roles.setLookup({ kind: "not_found" });
    const res = await missing.deactivateRaw(ASSIGNMENT_REF, '{"state":"REVOKED"}');
    expect(res.status).toBe(400);
    expect((await bodyOf(res)).error?.code).toBe("VALIDATION_FAILED");
    expectBodyRefused(missing, "missing assignment");
    const path = rigOf();
    const pathRes = await path.deactivateRaw(bad, "{}");
    expect(pathRes.status).toBe(400);
    expect((await bodyOf(pathRes)).error?.code).toBe("VALIDATION_FAILED");
    expect(path.roles.sequence).toEqual([]);
  });

  it("TC-API-ADM-ROL-003-002 (g) a row that does not fit the summary schema is 500 INTERNAL_ERROR with no data, and a store that throws is 500 while SQLSTATE 57014 is 503", async () => {
    const bad = grantedRow({ revokedAt: "2026-12-01T00:00:09.000Z" });
    for (const status of ["revoked", "already_revoked", "replay"] as const) {
      const r = rigOf();
      r.roles.setDeactivate({ status, assignment: bad });
      const res = await r.deactivateRole(ASSIGNMENT_REF);
      expect(res.status, status).toBe(500);
      const body = await bodyOf(res);
      expect(body.error?.code, status).toBe("INTERNAL_ERROR");
      expect(body, status).not.toHaveProperty("data");
    }
    for (const [point, status] of [
      ["ROLE.STORE_THROWS", 500],
      ["ROLE.STATEMENT_TIMEOUT", 503],
    ] as const) {
      const r = rigOf();
      r.roles.inject(point);
      expect((await r.deactivateRole(ASSIGNMENT_REF)).status, point).toBe(status);
    }
  });

  it("TC-API-ADM-ROL-003-002 (h) an app given no roleAssignments dependency is 503 TEMPORARY_UNAVAILABLE for an Administrator: the deactivation fails closed", async () => {
    const r = rigOf({ omitStore: true });
    const res = await r.deactivateRole(ASSIGNMENT_REF);
    expect(res.status).toBe(503);
    expect((await bodyOf(res)).error).toMatchObject({
      code: "TEMPORARY_UNAVAILABLE",
      details: null,
    });
  });
});

describe("TC-OBS-AUTH-004-001 the last Administrator's protection: a deactivation the store refuses as `last_administrator` is 409 STATE_CONFLICT, writes the denial audit with reason LAST_ADMINISTRATOR_PROTECTION and emits the canonical security event once (SPEC-110 §48 ROL-003, SPEC-160 §24 / §37, OBS-AUTH-004, AR-ROLE-009, SEC-AZ-012)", () => {
  const lastAdministrator = () => {
    const r = rigOf();
    r.roles.setLookup({
      kind: "found",
      roleAssignmentRef: ASSIGNMENT_REF,
      targetProfileRef: TARGET_PROFILE_REF,
      role: "ADMINISTRATOR",
    });
    r.roles.setDeactivate({ status: "last_administrator" });
    return r;
  };

  it("TC-OBS-AUTH-004-001 (a) the answer is 409 STATE_CONFLICT with details null, not retryable and no data; the store is asked once and the assignment is not reported as changed", async () => {
    const r = lastAdministrator();
    const res = await r.deactivateRole(ASSIGNMENT_REF);
    expect(res.status).toBe(409);
    const body = await bodyOf(res);
    expect(body.error).toMatchObject({ code: "STATE_CONFLICT", details: null, retryable: false });
    expect(body).not.toHaveProperty("data");
    expect(r.roles.deactivateCalls).toHaveLength(1);
  });

  it("TC-OBS-AUTH-004-001 (b) one denial audit is written: reason LAST_ADMINISTRATOR_PROTECTION, the assignment as the target, the Role ADMINISTRATOR and the target Profile as the summary, the Actor as an Administrator who was authorized (effective role ADMINISTRATOR), the request id of the response", async () => {
    const r = lastAdministrator();
    const body = await bodyOf(await r.deactivateRole(ASSIGNMENT_REF));
    expect(r.roles.denialCalls).toEqual([
      {
        ...denialOf(
          "API-ADM-ROL-003",
          "LAST_ADMINISTRATOR_PROTECTION",
          ASSIGNMENT_REF,
          "ADMINISTRATOR",
        ),
        requestId: body.error?.request_id,
      },
    ]);
  });

  it("TC-OBS-AUTH-004-001 (c) exactly one authorization.last_admin_protection.triggered event is logged: WARN, REJECTED, error_code LAST_ADMINISTRATOR_PROTECTION, failure_class SECURITY_FAILURE, operation API-ADM-ROL-003, the request id; it carries no Email, Auth Subject, token or key", async () => {
    const r = lastAdministrator();
    const body = await bodyOf(await r.deactivateRole(ASSIGNMENT_REF));
    const events = lastAdminProtections(r.records);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      event_name: "authorization.last_admin_protection.triggered",
      level: "WARN",
      result: "REJECTED",
      error_code: "LAST_ADMINISTRATOR_PROTECTION",
      failure_class: "SECURITY_FAILURE",
      operation_id: "API-ADM-ROL-003",
      request_id: body.error?.request_id,
    });
    const text = JSON.stringify(events[0]);
    expect(text).not.toContain(KEY);
    expect(text).not.toContain("example.");
    expect(text).not.toContain("Bearer");
  });

  it("TC-OBS-AUTH-004-001 (d) no other refusal emits the event: a grant to oneself, a deactivation of one's own assignment, an Actor whose Role is no longer active and a key used for another request leave it out", async () => {
    const grantSelf = rigOf();
    grantSelf.roles.setGrant({ status: "self" });
    expect((await grantSelf.grantRole(GRANT_BODY)).status).toBe(403);
    expect(lastAdminProtections(grantSelf.records)).toEqual([]);
    for (const [status, http] of [
      ["self", 403],
      ["actor_revoked", 403],
      ["reused", 409],
    ] as const) {
      const r = rigOf();
      r.roles.setDeactivate({ status });
      expect((await r.deactivateRole(ASSIGNMENT_REF)).status, status).toBe(http);
      expect(r.roles.deactivateCalls, status).toHaveLength(1);
      expect(lastAdminProtections(r.records), status).toEqual([]);
    }
  });
});

describe("TC-API-ADM-ROL-002-007 the Idempotency-Key of API-ADM-ROL-002 and API-ADM-ROL-003 is required and 16 to 128 printable ASCII characters (API-IDM-011, SPEC-110 §18.1, §24)", () => {
  const BAD_KEYS: [string, string | null][] = [
    ["missing", null],
    ["15 characters", "a".repeat(15)],
    ["129 characters", "a".repeat(129)],
    ["non-ASCII", "é".repeat(16)],
    ["a tab", `${"a".repeat(15)}\t`],
    ["empty", ""],
  ];

  it("TC-API-ADM-ROL-002-007 (a) the grant with a bad key is 400 VALIDATION_FAILED (details null, no data) and no store function that writes is called", async () => {
    for (const [name, key] of BAD_KEYS) {
      const r = rigOf();
      const res = await r.grantRole(GRANT_BODY, key);
      expect(res.status, name).toBe(400);
      const body = await bodyOf(res);
      expect(body.error, name).toMatchObject({ code: "VALIDATION_FAILED", details: null });
      expect(body, name).not.toHaveProperty("data");
      expect(r.roles.mutations(), name).toBe(0);
      expect(r.roles.denialCalls, name).toEqual([]);
    }
  });

  it("TC-API-ADM-ROL-002-007 (b) the deactivation with a bad key is 400 VALIDATION_FAILED (details null, no data) and the store's deactivate is not called", async () => {
    for (const [name, key] of BAD_KEYS) {
      const r = rigOf();
      const res = await r.deactivateRole(ASSIGNMENT_REF, key);
      expect(res.status, name).toBe(400);
      const body = await bodyOf(res);
      expect(body.error, name).toMatchObject({ code: "VALIDATION_FAILED", details: null });
      expect(body, name).not.toHaveProperty("data");
      expect(r.roles.mutations(), name).toBe(0);
      expect(r.roles.denialCalls, name).toEqual([]);
    }
  });

  it("TC-API-ADM-ROL-002-007 (c) a key of exactly 16 and of exactly 128 printable ASCII characters is accepted by both Operations", async () => {
    for (const key of [
      "k".repeat(16),
      "k".repeat(128),
      "synthetic key with spaces 01",
      "~".repeat(16),
    ]) {
      const grant = rigOf();
      expect((await grant.grantRole(GRANT_BODY, key)).status, `grant ${key.length}`).toBe(201);
      const deactivate = rigOf();
      expect(
        (await deactivate.deactivateRole(ASSIGNMENT_REF, key)).status,
        `deactivate ${key.length}`,
      ).toBe(200);
    }
  });

  it("TC-API-ADM-ROL-002-007 (d) the key is judged after the caller: no token is 401 AUTHENTICATION_REQUIRED and a Staff-only Principal is 403 AUTHORIZATION_DENIED even with a bad key, for both Operations, and the store is not called", async () => {
    const none = rigOf();
    const grant = await none.grantRole(GRANT_BODY, "short", { Authorization: undefined });
    expect(grant.status).toBe(401);
    expect((await bodyOf(grant)).error?.code).toBe("AUTHENTICATION_REQUIRED");
    const deactivate = await none.deactivateRole(ASSIGNMENT_REF, "short", {
      Authorization: undefined,
    });
    expect(deactivate.status).toBe(401);
    expect(none.roles.sequence).toEqual([]);
    for (const kind of ["staff_only", "no_role"] as const) {
      const r = rigOf({ principal: () => rolePrincipal(kind) });
      const g = await r.grantRole(GRANT_BODY, "short");
      expect(g.status, kind).toBe(403);
      expect((await bodyOf(g)).error?.code, kind).toBe("AUTHORIZATION_DENIED");
      const d = await r.deactivateRole(ASSIGNMENT_REF, "short");
      expect(d.status, kind).toBe(403);
      expect(r.roles.mutations(), kind).toBe(0);
      expect(r.roles.lookupCalls, kind).toEqual([]);
    }
  });
});

describe("TC-RLM-004-298 Stage 3 of the real routes: the role_assignment.profile counter is consumed after the authorization check, by the target Profile of both Operations (SPEC-110 §24.1, §56.1, API-RLC-007, SEC-ABU-008, SEC-ABU-013, SEC-ABU-029, TST-RLM-004)", () => {
  /** The next request is later than the burst window of Stage 2 (10 s), so that only the resource rule limits. */
  const later = (r: ReturnType<typeof rigOf>) => r.trs.store.advance(11_000);

  it("TC-RLM-004-298 (i) a caller who may not manage Role Assignments (Staff only, no Role) is 403 and consumes no role_assignment.profile counter: afterwards an Administrator still has all five of the target's allowed requests", async () => {
    let kind: RolePrincipalKind = "staff_only";
    const r = rigOf({ principal: () => rolePrincipal(kind) });
    for (const as of ["staff_only", "no_role"] as const) {
      kind = as;
      for (let i = 0; i < 3; i += 1) {
        later(r);
        const res = await r.grantRole(GRANT_BODY, `synthetic-key-${as}-${i}-000000`);
        expect(res.status, `${as} ${i}`).toBe(403);
      }
    }
    expect(r.stage3Keys()).toEqual([]);
    expect(r.roles.mutations()).toBe(0);
    kind = "admin";
    for (let i = 0; i < 5; i += 1) {
      later(r);
      const res = await r.grantRole(GRANT_BODY, `synthetic-key-admin-${i}-000000`);
      expect(res.status, `admin ${i}`).toBe(201);
    }
    expect(r.stage3Keys()).not.toEqual([]);
    expect(r.roles.mutations()).toBe(5);
  });

  it("TC-RLM-004-298 (ii) a deactivation of an assignment the lookup does not find is 404 and records no Stage 3 counter; one the lookup finds does", async () => {
    const r = rigOf();
    r.roles.setLookup({ kind: "not_found" });
    for (let i = 0; i < 3; i += 1) {
      later(r);
      expect(
        (await r.deactivateRole(ASSIGNMENT_REF, `synthetic-key-miss-${i}-0000000`)).status,
      ).toBe(404);
    }
    expect(r.stage3Keys()).toEqual([]);
    expect(r.roles.deactivateCalls).toEqual([]);
    r.roles.setLookup(undefined);
    later(r);
    expect((await r.deactivateRole(ASSIGNMENT_REF)).status).toBe(200);
    expect(r.stage3Keys()).not.toEqual([]);
  });

  it("TC-RLM-004-298 (iii) a grant and a deactivation naming the same target Profile share one counter of 5 per 600 seconds: together the sixth request is 429 RATE_LIMIT_EXCEEDED with Retry-After, whichever Operation it is", async () => {
    for (const sixth of ["grant", "deactivate"] as const) {
      const r = rigOf();
      const send = (n: number, operation: "grant" | "deactivate") => {
        later(r);
        const key = `synthetic-key-${operation}-${n}-000000`;
        return operation === "grant"
          ? r.grantRole(GRANT_BODY, key)
          : r.deactivateRole(ASSIGNMENT_REF, key);
      };
      for (const [n, operation] of [
        [0, "grant"],
        [1, "grant"],
        [2, "grant"],
        [3, "deactivate"],
        [4, "deactivate"],
      ] as const)
        expect((await send(n, operation)).status, `${operation} ${n}`).toBeLessThan(300);
      const sixthResponse = await send(5, sixth);
      expect(sixthResponse.status, sixth).toBe(429);
      expect((await bodyOf(sixthResponse)).error?.code, sixth).toBe("RATE_LIMIT_EXCEEDED");
      expect(Number(sixthResponse.headers.get("Retry-After")), sixth).toBeGreaterThanOrEqual(1);
    }
  });

  it("TC-RLM-004-298 (iv) a refused request (429) reaches no store function that writes and writes no denial audit: five requests were served and the sixth was not; another target Profile is not limited", async () => {
    const r = rigOf();
    for (let i = 0; i < 5; i += 1) {
      later(r);
      expect((await r.grantRole(GRANT_BODY, `synthetic-key-n-${i}-0000000000`)).status).toBe(201);
    }
    expect(r.roles.grantCalls).toHaveLength(5);
    later(r);
    expect((await r.grantRole(GRANT_BODY, "synthetic-key-n-5-0000000000")).status).toBe(429);
    expect(r.roles.grantCalls).toHaveLength(5);
    expect(r.roles.deactivateCalls).toEqual([]);
    expect(r.roles.denialCalls).toEqual([]);
    later(r);
    const other = await r.grantRole(
      { target_profile_ref: ref(0x8f2), role: "STAFF" },
      "synthetic-key-n-6-0000000000",
    );
    expect(other.status).toBe(201);
    expect(r.roles.grantCalls).toHaveLength(6);
  });

  it("TC-RLM-004-298 (v) the counter is by the target Profile's reference as the request names it (the grant's body, the deactivation's lookup), lower-cased: an upper-case spelling of the same Profile shares the counter", async () => {
    const r = rigOf();
    for (let i = 0; i < 5; i += 1) {
      later(r);
      const target = i % 2 === 0 ? TARGET_PROFILE_REF.toUpperCase() : TARGET_PROFILE_REF;
      const res = await r.grantRole(
        { target_profile_ref: target, role: "STAFF" },
        `synthetic-key-c-${i}-0000000000`,
      );
      expect(res.status, `${i}`).toBe(201);
    }
    later(r);
    expect(
      (
        await r.grantRole(
          { target_profile_ref: TARGET_PROFILE_REF.toUpperCase(), role: "ADMINISTRATOR" },
          "synthetic-key-c-5-0000000000",
        )
      ).status,
    ).toBe(429);
  });
});

describe("TC-RLM-004-298 (vi) the body of a deactivation is refused before Stage 3 (F-1 case A, SEC-ABU-029)", () => {
  it("TC-RLM-004-298 (vi) a 415, a MALFORMED_REQUEST and a VALIDATION_FAILED body of ROL-003 consume no role_assignment.profile counter: afterwards the target still has all five of its allowed requests", async () => {
    const r = rigOf();
    const later = () => r.trs.store.advance(11_000);
    const refused: [string, string, Record<string, string | undefined>][] = [
      ["415", "{}", { "Content-Type": "text/plain" }],
      ["malformed", "{x", {}],
      ["unknown field", '{"state":"REVOKED"}', {}],
    ];
    for (const [i, [name, raw, headers]] of refused.entries()) {
      later();
      const res = await r.deactivateRaw(
        ASSIGNMENT_REF,
        raw,
        `synthetic-key-body-${i}-00000000`,
        headers,
      );
      expect(res.status, name).toBeGreaterThanOrEqual(400);
      expect(res.status, name).toBeLessThan(500);
    }
    expect(r.stage3Keys()).toEqual([]);
    expect(r.roles.sequence).toEqual([]);
    for (let i = 0; i < 5; i += 1) {
      later();
      const res = await r.deactivateRole(ASSIGNMENT_REF, `synthetic-key-ok-${i}-0000000000`);
      expect(res.status, `${i}`).toBe(200);
    }
    expect(r.stage3Keys()).not.toEqual([]);
  });
});

describe("TC-TST-OBS-005-001 a denial audit that cannot be written does not change the answer: the refusal stays what it was and observability.audit.write_failed is logged once per refusal (SPEC-160 §36.3, TST-OBS-005, TST-FLT-002)", () => {
  // "FAILED_UNEXPECTED" is the store answering {status:"failed", failure:"unexpected"} without throwing (the db repository's own
  // classification of a 42501 and the like); the other two are harness points.
  const FAULTS = ["ROLE.DENIAL_UNAVAILABLE", "ROLE.DENIAL_THROWS", "FAILED_UNEXPECTED"] as const;
  type Fault = (typeof FAULTS)[number];
  const arm = (r: ReturnType<typeof rigOf>, fault: Fault) => {
    if (fault === "FAILED_UNEXPECTED")
      r.roles.setDenial({ status: "failed", failure: "unexpected" });
    else r.roles.inject(fault);
  };

  /**
   * SPEC-160 section 15: a temporary failure carries its failure_class and no error_code; an unexpected error has the key
   * failure_class explicitly null and error_code UNEXPECTED_INTERNAL_ERROR (plan C6, v1.5).
   */
  const expectClassified = (
    failure: Record<string, unknown> | undefined,
    fault: Fault,
    label: string,
  ) => {
    expect(failure, label).toBeDefined();
    if (fault === "ROLE.DENIAL_UNAVAILABLE") {
      expect(failure?.failure_class, label).toBe("TEMPORARY_FAILURE");
      expect(failure?.error_code, label).toBeUndefined();
    } else {
      expect(failure, label).toHaveProperty("failure_class", null);
      expect(failure?.error_code, label).toBe("UNEXPECTED_INTERNAL_ERROR");
    }
  };

  const refusals: {
    name: string;
    run: (r: ReturnType<typeof rigOf>) => Promise<Response>;
    status: number;
    code: string;
    arrange?: (r: ReturnType<typeof rigOf>) => void;
  }[] = [
    {
      name: "a grant to oneself",
      arrange: (r) => r.roles.setGrant({ status: "self" }),
      run: (r) => r.grantRole(GRANT_BODY),
      status: 403,
      code: "AUTHORIZATION_DENIED",
    },
    {
      name: "a grant by an Actor whose Role is no longer active",
      arrange: (r) => r.roles.setGrant({ status: "actor_revoked" }),
      run: (r) => r.grantRole(GRANT_BODY),
      status: 403,
      code: "AUTHORIZATION_DENIED",
    },
    {
      name: "a deactivation by an Actor whose Role is no longer active",
      arrange: (r) => r.roles.setDeactivate({ status: "actor_revoked" }),
      run: (r) => r.deactivateRole(ASSIGNMENT_REF),
      status: 403,
      code: "AUTHORIZATION_DENIED",
    },
    {
      name: "a deactivation of the last Administrator",
      arrange: (r) => {
        r.roles.setLookup({
          kind: "found",
          roleAssignmentRef: ASSIGNMENT_REF,
          targetProfileRef: TARGET_PROFILE_REF,
          role: "ADMINISTRATOR",
        });
        r.roles.setDeactivate({ status: "last_administrator" });
      },
      run: (r) => r.deactivateRole(ASSIGNMENT_REF),
      status: 409,
      code: "STATE_CONFLICT",
    },
  ];

  for (const fault of FAULTS)
    it(`TC-TST-OBS-005-001 (${fault}) each refusal after the guard keeps its status, code and details null, tries the denial audit once and logs observability.audit.write_failed (ERROR) once`, async () => {
      for (const refusal of refusals) {
        const r = rigOf();
        refusal.arrange?.(r);
        arm(r, fault);
        const res = await refusal.run(r);
        expect(res.status, refusal.name).toBe(refusal.status);
        const body = await bodyOf(res);
        expect(body.error, refusal.name).toMatchObject({ code: refusal.code, details: null });
        expect(body, refusal.name).not.toHaveProperty("data");
        expect(r.roles.denialCalls, refusal.name).toHaveLength(1);
        const failures = auditWriteFailures(r.records);
        expect(failures, refusal.name).toHaveLength(1);
        expect(failures[0], refusal.name).toMatchObject({
          event_name: "observability.audit.write_failed",
          level: "ERROR",
        });
        expectClassified(failures[0], fault, refusal.name);
        // The security event of the last Administrator's protection does not depend on the audit being written.
        expect(lastAdminProtections(r.records), refusal.name).toHaveLength(
          refusal.code === "STATE_CONFLICT" ? 1 : 0,
        );
      }
    });

  for (const fault of FAULTS)
    it(`TC-TST-OBS-005-001 (${fault}) a Capability denial at the guard (Staff only, no Role) of the list, the grant and the deactivation keeps its 403 AUTHORIZATION_DENIED, tries the denial audit once and logs observability.audit.write_failed once; the store reads and writes nothing`, async () => {
      for (const kind of ["staff_only", "no_role"] as const) {
        const requests = [
          (r: ReturnType<typeof rigOf>) => r.listRoles(),
          (r: ReturnType<typeof rigOf>) => r.grantRole(GRANT_BODY),
          (r: ReturnType<typeof rigOf>) => r.deactivateRole(ASSIGNMENT_REF),
        ];
        for (const [index, request] of requests.entries()) {
          const r = rigOf({ principal: () => rolePrincipal(kind) });
          arm(r, fault);
          const res = await request(r);
          expect(res.status, `${kind} ${index}`).toBe(403);
          expect((await bodyOf(res)).error, `${kind} ${index}`).toMatchObject({
            code: "AUTHORIZATION_DENIED",
            details: null,
          });
          expect(r.roles.denialCalls, `${kind} ${index}`).toHaveLength(1);
          expect(auditWriteFailures(r.records), `${kind} ${index}`).toHaveLength(1);
          expectClassified(auditWriteFailures(r.records)[0], fault, `${kind} ${index}`);
          expect(
            r.roles.sequence.filter((call) => call !== "denial"),
            `${kind} ${index}`,
          ).toEqual([]);
        }
      }
    });

  const reasonOf = (fault: Fault) =>
    fault === "ROLE.DENIAL_UNAVAILABLE" ? "temporary_failure" : "unexpected_error";
  const metricRig = (
    metrics: ReturnType<typeof createRecordingAuditWriteFailureMetrics>,
    options: Parameters<typeof rigOf>[0] = {},
  ) => rigOf({ ...options, dependencies: { auditWriteFailures: metrics } });
  const operationOf = (status: number, name: string) =>
    status === 409 || name.startsWith("a deactivation") ? "API-ADM-ROL-003" : "API-ADM-ROL-002";

  for (const fault of FAULTS)
    it(`TC-TST-OBS-005-001 (${fault}) each refusal after the guard counts r39x_audit_write_failures_total once with its Operation and the reason_category of the failure`, async () => {
      for (const refusal of refusals) {
        const metrics = createRecordingAuditWriteFailureMetrics();
        const r = metricRig(metrics);
        refusal.arrange?.(r);
        arm(r, fault);
        expect((await refusal.run(r)).status, refusal.name).toBe(refusal.status);
        expect(metrics.calls, refusal.name).toEqual([
          { operation: operationOf(refusal.status, refusal.name), reason: reasonOf(fault) },
        ]);
      }
    });

  for (const fault of FAULTS)
    it(`TC-TST-OBS-005-001 (${fault}) a Capability denial at the guard counts the metric once with the Operation of the list, the grant and the deactivation`, async () => {
      const requests = [
        ["API-ADM-ROL-001", (r: ReturnType<typeof rigOf>) => r.listRoles()],
        ["API-ADM-ROL-002", (r: ReturnType<typeof rigOf>) => r.grantRole(GRANT_BODY)],
        ["API-ADM-ROL-003", (r: ReturnType<typeof rigOf>) => r.deactivateRole(ASSIGNMENT_REF)],
      ] as const;
      for (const [operation, request] of requests) {
        const metrics = createRecordingAuditWriteFailureMetrics();
        const r = metricRig(metrics, { principal: () => rolePrincipal("staff_only") });
        arm(r, fault);
        expect((await request(r)).status, operation).toBe(403);
        expect(metrics.calls, operation).toEqual([{ operation, reason: reasonOf(fault) }]);
      }
    });

  it("TC-TST-OBS-005-001 a metric that throws changes no answer and no log: the Capability denial and each refusal after the guard keep their status and code", async () => {
    const check = async (
      r: ReturnType<typeof rigOf>,
      metrics: ReturnType<typeof createRecordingAuditWriteFailureMetrics>,
      request: Promise<Response>,
      status: number,
      code: string,
      label: string,
    ) => {
      const res = await request;
      expect(res.status, label).toBe(status);
      expect((await bodyOf(res)).error, label).toMatchObject({ code, details: null });
      expect(metrics.calls, label).toHaveLength(1);
      expect(auditWriteFailures(r.records), label).toHaveLength(1);
      expect(JSON.stringify(r.records), label).not.toContain(METRIC_FAILURE_MARKER);
    };
    for (const refusal of refusals) {
      const metrics = createRecordingAuditWriteFailureMetrics({ throws: true });
      const r = metricRig(metrics);
      refusal.arrange?.(r);
      arm(r, "ROLE.DENIAL_UNAVAILABLE");
      await check(r, metrics, refusal.run(r), refusal.status, refusal.code, refusal.name);
      expect(lastAdminProtections(r.records), refusal.name).toHaveLength(
        refusal.code === "STATE_CONFLICT" ? 1 : 0,
      );
    }
    const metrics = createRecordingAuditWriteFailureMetrics({ throws: true });
    const r = metricRig(metrics, { principal: () => rolePrincipal("no_role") });
    arm(r, "ROLE.DENIAL_THROWS");
    await check(r, metrics, r.listRoles(), 403, "AUTHORIZATION_DENIED", "Capability denial");
  });

  it("TC-TST-OBS-005-001 the metric is not counted when the denial audit is written or when no denial audit is tried", async () => {
    const metrics = createRecordingAuditWriteFailureMetrics();
    const written = metricRig(metrics);
    written.roles.setGrant({ status: "self" });
    expect((await written.grantRole(GRANT_BODY)).status).toBe(403);
    const gate = metricRig(metrics, { principal: () => rolePrincipal("staff_only") });
    expect((await gate.listRoles()).status).toBe(403);
    const reused = metricRig(metrics);
    reused.roles.setGrant({ status: "reused" });
    reused.roles.inject("ROLE.DENIAL_THROWS");
    expect((await reused.grantRole(GRANT_BODY)).status).toBe(409);
    expect(metrics.calls).toEqual([]);
  });

  it("TC-TST-OBS-005-001 a denial audit that is written logs no audit write failure, and a refusal that is not a refusal of the Actor (a key reused, a missing target) tries no denial audit at all", async () => {
    const written = rigOf();
    written.roles.setGrant({ status: "self" });
    expect((await written.grantRole(GRANT_BODY)).status).toBe(403);
    expect(written.roles.denialCalls).toHaveLength(1);
    expect(auditWriteFailures(written.records)).toEqual([]);
    for (const outcome of [
      { status: "reused" },
      { status: "not_found" },
    ] as RoleGrantResultLike[]) {
      const r = rigOf();
      r.roles.setGrant(outcome);
      r.roles.inject("ROLE.DENIAL_THROWS");
      await r.grantRole(GRANT_BODY);
      expect(r.roles.denialCalls, outcome.status).toEqual([]);
      expect(auditWriteFailures(r.records), outcome.status).toEqual([]);
    }
    const reusedDeactivate: RoleDeactivateResultLike = { status: "reused" };
    const d = rigOf();
    d.roles.setDeactivate(reusedDeactivate);
    d.roles.inject("ROLE.DENIAL_THROWS");
    await d.deactivateRole(ASSIGNMENT_REF);
    expect(d.roles.denialCalls).toEqual([]);
  });
});
