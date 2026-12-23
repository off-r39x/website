import { describe, expect, it } from "vitest";
import {
  ASSIGNMENT_REF,
  capabilityDenials,
  KEY,
  PROFILE_REF,
  type RoleAssignmentRigOptions,
  type RolePrincipalKind,
  roleAssignmentRig,
  rolePrincipal,
  TARGET_PROFILE_REF,
} from "../harness/api/role-assignment-rig.ts";

// PR-L2-4b C1 (TC-AR-ROLE-007-001, G5): SPEC-060 AR-ROLE-006 / AR-ROLE-007 (only an active Administrator holding
// role_assignment.manage manages Role Assignments), SPEC-140 SEC-AZ-009 / SEC-AZ-010, SPEC-110 §24 / §48 and SPEC-160 §24 / §34 /
// §36.3 / §37 (OBS-AUD-005: the Capability denial of a signed-in Actor is auditable) for the three Role Assignment Operations
// ROL-001 (GET), ROL-002 (POST) and ROL-003 (POST .../deactivate) on createApp with a recording Role Assignment store (no database).
// Every refusal asserts that no store function that reads or writes a Role Assignment was called (TST-GEN-002) and that Stage 3 was
// not consumed; the Capability denial of an Actor who has a Business Profile is written as one denial audit (plan G-5), and the
// refusals that come before an Actor can be resolved (401, Email not verified, no Business Profile) write none (SPEC-160 §34).
// Written before the denial audit exists: the cases that expect it fail until PR-L2-4b C4. Synthetic data only.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
type Rig = ReturnType<typeof roleAssignmentRig>;
const rigFor = (kind: RolePrincipalKind, options: RoleAssignmentRigOptions = {}) =>
  roleAssignmentRig({ principal: () => rolePrincipal(kind), ...options });

const OPERATIONS: {
  operationId: "API-ADM-ROL-001" | "API-ADM-ROL-002" | "API-ADM-ROL-003";
  send: (r: Rig, headers?: Record<string, string | undefined>) => Promise<Response>;
}[] = [
  {
    operationId: "API-ADM-ROL-001",
    send: (r, headers) =>
      headers === undefined
        ? r.listRoles()
        : r.send("/api/v1/admin/role-assignments", {
            headers: Object.fromEntries(
              Object.entries(headers).filter(
                (entry): entry is [string, string] => entry[1] !== undefined,
              ),
            ),
          }),
  },
  {
    operationId: "API-ADM-ROL-002",
    send: (r, headers) =>
      r.grantRole({ target_profile_ref: TARGET_PROFILE_REF, role: "STAFF" }, KEY, headers),
  },
  {
    operationId: "API-ADM-ROL-003",
    send: (r, headers) => r.deactivateRole(ASSIGNMENT_REF, KEY, headers),
  },
];

const errorBody = async (res: Response) =>
  (await res.json()) as {
    data?: unknown;
    error: { code: string; request_id: string; retryable: boolean; details: unknown };
  };
/** No store function was called, except that the denial audit may have been (it is the only thing a refusal may write). */
const storeUntouched = (r: Rig) =>
  expect(r.roles.sequence.filter((call) => call !== "denial")).toEqual([]);

describe("TC-AR-ROLE-007-001 only an active Administrator with role_assignment.manage reaches ROL-001, ROL-002 and ROL-003; every other signed-in caller is 403 AUTHORIZATION_DENIED before any Role Assignment is read or written, and the denial is audited once (AR-ROLE-006, AR-ROLE-007, SEC-AZ-009, SEC-AZ-010, TST-AUTH-002, OBS-AUD-005)", () => {
  for (const { operationId, send } of OPERATIONS) {
    it(`TC-AR-ROLE-007-001 (a) ${operationId}: a Staff-only Principal and a Principal with no Role are 403 AUTHORIZATION_DENIED (details null, retryable false, no data, no reference in the body); no store function is called, no Stage 3 counter is written, one CAPABILITY_DENIED event is logged`, async () => {
      for (const kind of ["staff_only", "no_role"] as const) {
        const r = rigFor(kind);
        const res = await send(r);
        expect(res.status, kind).toBe(403);
        const text = await res.clone().text();
        const body = await errorBody(res);
        expect(body.error, kind).toMatchObject({
          code: "AUTHORIZATION_DENIED",
          details: null,
          retryable: false,
        });
        expect(body, kind).not.toHaveProperty("data");
        expect(text, kind).not.toContain(TARGET_PROFILE_REF);
        expect(text, kind).not.toContain(ASSIGNMENT_REF);
        storeUntouched(r);
        expect(r.stage3Keys(), kind).toEqual([]);
        expect(capabilityDenials(r.records), kind).toHaveLength(1);
      }
    });

    it(`TC-AR-ROLE-007-001 (b) ${operationId}: the Capability denial is written as one denial audit: PRIVILEGED_OPERATION_DENIED data (reason CAPABILITY_DENIED), the Actor's Business Profile, actor type STAFF for a Staff-only Principal and AUTHENTICATED_USER for one with no Role, no effective role (no Role was used to authorize), no target, no summary, the request id of the response`, async () => {
      for (const [kind, actorType] of [
        ["staff_only", "STAFF"],
        ["no_role", "AUTHENTICATED_USER"],
      ] as const) {
        const r = rigFor(kind);
        const res = await send(r);
        const body = await errorBody(res);
        expect(r.roles.denialCalls, kind).toEqual([
          {
            operationId,
            requestId: body.error.request_id,
            operationExecutionId: expect.stringMatching(UUID),
            actorType,
            actorProfileRef: PROFILE_REF,
            effectiveRole: null,
            reasonCode: "CAPABILITY_DENIED",
            targetRef: null,
            summary: null,
          },
        ]);
      }
    });

    it(`TC-AR-ROLE-007-001 (c) ${operationId}: a Principal who holds both the Administrator and the Staff Role and a plain Administrator are allowed: no CAPABILITY_DENIED event and no denial audit, and the Operation reaches the store`, async () => {
      for (const kind of ["admin", "admin_and_staff"] as const) {
        const r = rigFor(kind);
        const res = await send(r);
        expect(res.status, kind).toBeLessThan(300);
        expect(capabilityDenials(r.records), kind).toEqual([]);
        expect(r.roles.denialCalls, kind).toEqual([]);
        expect(r.roles.sequence.length, kind).toBeGreaterThan(0);
      }
    });

    it(`TC-AR-ROLE-007-001 (d) ${operationId}: a refusal before an Actor can be resolved writes no denial audit and reads nothing: no token (401 AUTHENTICATION_REQUIRED), an Email that is not verified (403 EMAIL_VERIFICATION_REQUIRED) and a verified Principal with no Business Profile (403 AUTHORIZATION_DENIED)`, async () => {
      const none = rigFor("admin");
      const unauthenticated = await send(none, { Authorization: undefined });
      expect(unauthenticated.status).toBe(401);
      expect((await errorBody(unauthenticated)).error.code).toBe("AUTHENTICATION_REQUIRED");
      expect(none.roles.denialCalls).toEqual([]);
      storeUntouched(none);
      expect(none.principalReads()).toBe(0);

      const unverified = rigFor("admin_unverified");
      const email = await send(unverified);
      expect(email.status).toBe(403);
      expect((await errorBody(email)).error.code).toBe("EMAIL_VERIFICATION_REQUIRED");
      expect(unverified.roles.denialCalls).toEqual([]);
      storeUntouched(unverified);

      const noProfile = rigFor("admin_no_profile");
      const profile = await send(noProfile);
      expect(profile.status).toBe(403);
      expect((await errorBody(profile)).error.code).toBe("AUTHORIZATION_DENIED");
      expect(noProfile.roles.denialCalls).toEqual([]);
      storeUntouched(noProfile);
    });

    it(`TC-AR-ROLE-007-001 (e) ${operationId}: the Role is evaluated on every request from the Principal source, never remembered: after the Administrator Role is revoked the next request is 403 and audited, and the Operation does not reach the store again (AR-ROLE-005, AR-ROLE-010, INV-010-08)`, async () => {
      let kind: RolePrincipalKind = "admin";
      const r = roleAssignmentRig({ principal: () => rolePrincipal(kind) });
      expect((await send(r)).status).toBeLessThan(300);
      const reached = r.roles.sequence.length;
      expect(reached).toBeGreaterThan(0);
      r.trs.store.advance(11_000);
      kind = "staff_only";
      const after = await send(r);
      expect(after.status).toBe(403);
      expect((await errorBody(after)).error.code).toBe("AUTHORIZATION_DENIED");
      expect(r.roles.sequence.filter((call) => call !== "denial")).toHaveLength(reached);
      expect(r.roles.denialCalls).toHaveLength(1);
      expect(r.principalReads()).toBe(2);
    });
  }

  it("TC-AR-ROLE-007-001 (g) the guard comes before the body of ROL-003 (F-1 case A): a Staff-only Principal sending a malformed body, an unknown field or a text/plain Content-Type gets 403 AUTHORIZATION_DENIED, never 400 or 415, and no store function is called", async () => {
    for (const [name, raw, headers] of [
      ["malformed", "{x", {}],
      ["unknown field", '{"state":"REVOKED"}', {}],
      ["empty", "", {}],
      ["text/plain", "{}", { "Content-Type": "text/plain" }],
    ] as const) {
      const r = rigFor("staff_only");
      const res = await r.deactivateRaw(ASSIGNMENT_REF, raw, KEY, headers);
      expect(res.status, name).toBe(403);
      expect((await errorBody(res)).error.code, name).toBe("AUTHORIZATION_DENIED");
      storeUntouched(r);
      expect(r.stage3Keys(), name).toEqual([]);
    }
  });

  it("TC-AR-ROLE-007-001 (f) what the request says does not decide who the Actor is: a header, a body field or a query naming a Role, a Capability or another Profile does not turn a Staff-only Principal into an Administrator (DEV-API-005, AR-ROLE-004, TST-API-002)", async () => {
    const r = rigFor("staff_only");
    const headers = {
      "X-Role": "ADMINISTRATOR",
      "X-Capabilities": "role_assignment.manage",
      "X-Profile-Ref": TARGET_PROFILE_REF,
    };
    const grant = await r.grantRaw(
      JSON.stringify({ target_profile_ref: TARGET_PROFILE_REF, role: "STAFF", capabilities: [] }),
      KEY,
      headers,
    );
    expect(grant.status).toBe(403);
    expect((await errorBody(grant)).error.code).toBe("AUTHORIZATION_DENIED");
    r.trs.store.advance(11_000);
    const deactivate = await r.deactivateRole(ASSIGNMENT_REF, KEY, headers);
    expect(deactivate.status).toBe(403);
    storeUntouched(r);
    expect(r.roles.denialCalls.map((call) => call.actorProfileRef)).toEqual([
      PROFILE_REF,
      PROFILE_REF,
    ]);
  });
});
