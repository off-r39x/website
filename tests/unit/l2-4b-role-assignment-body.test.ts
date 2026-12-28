import * as contract from "@off-r39x/api-contract";
import { assertRouteRegistry } from "@off-r39x/security";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { classifyRequest, LOGGED_ROUTE_TEMPLATES, ROUTES } from "../../apps/api/src/api/routes.ts";

// PR-L2-4b C1 (TC-API-ADM-ROL-002-001 and TC-API-ADM-ROL-003-001, G1): the request schemas and the route registry entries of
// API-ADM-ROL-002 (POST /api/v1/admin/role-assignments, Grant Role Assignment) and API-ADM-ROL-003 (POST
// /api/v1/admin/role-assignments/{role_assignment_ref}/deactivate), SPEC-110 §48 (UCR-110-024), §9 publicRefInput, §56.1,
// SPEC-140 SEC-ABU-029 (the Stage 3 resource reference) and SPEC-170 TST-API-001 / TST-API-002. Written before they exist
// (@off-r39x/api-contract has no roleAssignmentGrantRequestSchema or roleAssignmentRefParamSchema and ROUTES has no POST admin
// route), so every case fails until PR-L2-4b C4. The schemas are read from the package namespace by name, so this file compiles
// before the exports exist; a missing export is a failure that names it. Synthetic values only; no clock, network or database.

const exported = contract as unknown as Record<string, unknown>;
const schemaOf = (name: string): z.ZodType => {
  const schema = exported[name];
  if (schema === undefined) throw new Error(`@off-r39x/api-contract does not export ${name} yet`);
  return schema as z.ZodType;
};
const body = () => schemaOf("roleAssignmentGrantRequestSchema");
const refParam = () => schemaOf("roleAssignmentRefParamSchema");
const deactivateBody = () => schemaOf("roleAssignmentDeactivateRequestSchema");

const ref = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const NIL_UUID = "00000000-0000-0000-0000-000000000000";
const MAX_UUID = "ffffffff-ffff-ffff-ffff-ffffffffffff";
const ROL_PATH = "/api/v1/admin/role-assignments";
const DEACTIVATE_TEMPLATE = `${ROL_PATH}/:role_assignment_ref/deactivate`;
const TARGET = ref(0x8ab);

describe("TC-API-ADM-ROL-002-001 roleAssignmentGrantRequestSchema is the strict body of SPEC-110 §48 API-ADM-ROL-002 (API-ADM-ROL-002, TST-API-002, DB-AUTH-002)", () => {
  it("TC-API-ADM-ROL-002-001 a Staff and an Administrator grant parse to exactly { target_profile_ref, role }", () => {
    for (const role of ["STAFF", "ADMINISTRATOR"])
      expect(body().parse({ target_profile_ref: TARGET, role }), role).toEqual({
        target_profile_ref: TARGET,
        role,
      });
  });

  it("TC-API-ADM-ROL-002-001 target_profile_ref is a canonical UUID of any case, lower-cased; nil, max, a non-UUID and an empty value are refused (SPEC-110 §9 publicRefInput)", () => {
    expect(body().parse({ target_profile_ref: TARGET.toUpperCase(), role: "STAFF" })).toEqual({
      target_profile_ref: TARGET,
      role: "STAFF",
    });
    for (const value of [
      NIL_UUID,
      MAX_UUID,
      "not-a-uuid",
      "",
      TARGET.replaceAll("-", ""),
      `${TARGET} `,
      ` ${TARGET}`,
      `{${TARGET}}`,
      "00000000-0000-0000-8000-0000000008ab",
      "00000000-0000-9000-8000-0000000008ab",
      "00000000-0000-4000-c000-0000000008ab",
    ])
      expect(
        body().safeParse({ target_profile_ref: value, role: "STAFF" }).success,
        JSON.stringify(value),
      ).toBe(false);
    for (const value of [null, 1, true, ["a"], { ref: TARGET }, undefined])
      expect(
        body().safeParse({ target_profile_ref: value, role: "STAFF" }).success,
        JSON.stringify(value),
      ).toBe(false);
  });

  it("TC-API-ADM-ROL-002-001 role is STAFF or ADMINISTRATOR and nothing else: no lower case, no padding, no list, no other Role, no empty value", () => {
    for (const role of [
      "staff",
      "administrator",
      "Staff",
      "ADMIN",
      "CUSTOMER",
      "AUTHENTICATED_USER",
      "OWNER",
      "",
      " STAFF",
      "STAFF ",
      "STAFF,ADMINISTRATOR",
    ])
      expect(
        body().safeParse({ target_profile_ref: TARGET, role }).success,
        JSON.stringify(role),
      ).toBe(false);
    for (const role of [null, 1, true, ["STAFF"], ["STAFF", "ADMINISTRATOR"], { role: "STAFF" }])
      expect(
        body().safeParse({ target_profile_ref: TARGET, role }).success,
        JSON.stringify(role),
      ).toBe(false);
  });

  it("TC-API-ADM-ROL-002-001 both keys are required: a body without either of them, an empty object, an array and null are refused", () => {
    expect(body().safeParse({ target_profile_ref: TARGET }).success).toBe(false);
    expect(body().safeParse({ role: "STAFF" }).success).toBe(false);
    expect(body().safeParse({}).success).toBe(false);
    expect(body().safeParse([]).success).toBe(false);
    expect(body().safeParse([{ target_profile_ref: TARGET, role: "STAFF" }]).success).toBe(false);
    expect(body().safeParse(null).success).toBe(false);
    expect(body().safeParse("STAFF").success).toBe(false);
  });

  it("TC-API-ADM-ROL-002-001 the body is strict: a Client permission union, a capability checkbox, an internal id, a state, a granter or any other extra field is refused, whatever its value (DB-AUTH-002, TST-API-002)", () => {
    const base = { target_profile_ref: TARGET, role: "STAFF" };
    for (const [key, value] of [
      ["capabilities", ["role_assignment.manage"]],
      ["capability", "role_assignment.manage"],
      ["permissions", ["checkin.scan"]],
      ["roles", ["ADMINISTRATOR"]],
      ["profile_id", "1"],
      ["target_profile_id", "1"],
      ["profile_ref", TARGET],
      ["role_assignment_ref", ref(0x701)],
      ["state", "ACTIVE"],
      ["granted_by_profile_ref", ref(0x900)],
      ["granted_by_profile_id", "1"],
      ["granted_at", "2026-12-01T00:00:00.000Z"],
      ["email", "synthetic@example.test"],
      ["auth_subject", ref(0xa1)],
      ["id", "1"],
      ["foo", 1],
      ["", "x"],
    ] as const)
      expect(body().safeParse({ ...base, [key]: value }).success, `extra key ${key}`).toBe(false);
  });
});

describe("TC-API-ADM-ROL-002-001 roleAssignmentDeactivateRequestSchema is the strict empty body of API-ADM-ROL-003 (SPEC-110 §48, UCR-110-026, TST-API-002, DB-AUTH-002)", () => {
  it("TC-API-ADM-ROL-002-001 (F-1) { } is the only value it accepts, and the parsed value is an empty object", () => {
    expect(deactivateBody().parse({})).toEqual({});
  });

  it("TC-API-ADM-ROL-002-001 (F-1) a target state, a Role, a revoker, a Capability list and any other field are refused, and so are an array, null, a string and a number", () => {
    for (const value of [
      { state: "REVOKED" },
      { role: "STAFF" },
      { revoked_by_profile_ref: ref(0x900) },
      { capabilities: [] },
      { target_profile_ref: TARGET },
      { "": "x" },
      [],
      [{}],
      null,
      "",
      "{}",
      0,
      true,
      undefined,
    ])
      expect(deactivateBody().safeParse(value).success, JSON.stringify(value)).toBe(false);
  });
});

describe("TC-API-ADM-ROL-002-001 roleAssignmentRefParamSchema is the path reference of API-ADM-ROL-003 (SPEC-110 §9 publicRefInput, API-ADM-ROL-003)", () => {
  it("TC-API-ADM-ROL-002-001 a canonical UUID of any case parses to the lower-case text", () => {
    expect(refParam().parse(ref(0x7ab))).toBe(ref(0x7ab));
    expect(refParam().parse(ref(0x7ab).toUpperCase())).toBe(ref(0x7ab));
  });

  it("TC-API-ADM-ROL-002-001 nil, max, a non-UUID, an empty value, a padded value, a value of another version or variant and a non-string are refused", () => {
    for (const value of [
      NIL_UUID,
      MAX_UUID,
      "not-a-uuid",
      "",
      ref(0x7ab).replaceAll("-", ""),
      `${ref(0x7ab)} `,
      `${ref(0x7ab)}/`,
      "00000000-0000-0000-8000-0000000007ab",
      "00000000-0000-9000-8000-0000000007ab",
      "00000000-0000-4000-c000-0000000007ab",
    ])
      expect(refParam().safeParse(value).success, JSON.stringify(value)).toBe(false);
    for (const value of [null, undefined, 1, ["a"], { ref: ref(0x7ab) }])
      expect(refParam().safeParse(value).success, JSON.stringify(value)).toBe(false);
  });
});

const adminRoutes = () =>
  ROUTES.filter((route) => route.path.startsWith("/api/v1/admin")).map((route) => ({
    method: route.method,
    path: route.path,
    operationId: route.operationId,
  }));

describe("TC-API-ADM-ROL-003-001 the route registry holds API-ADM-ROL-002 and API-ADM-ROL-003 (SPEC-110 §56.1, API-RLC-001, API-RLC-007, SEC-ABU-029, DEV-RLM-005, TST-API-001)", () => {
  it("TC-API-ADM-ROL-003-001 the base ROUTES has POST /api/v1/admin/role-assignments once, as API-ADM-ROL-002 in class role_assignment with the Stage 3 reference target_profile_ref", () => {
    const matches = ROUTES.filter((route) => route.path === ROL_PATH && route.method === "POST");
    expect(matches).toEqual([
      {
        method: "POST",
        path: ROL_PATH,
        operationId: "API-ADM-ROL-002",
        rateLimitClass: "role_assignment",
        resourceReferences: ["target_profile_ref"],
      },
    ]);
    expect(ROUTES.filter((route) => route.operationId === "API-ADM-ROL-002")).toHaveLength(1);
  });

  it("TC-API-ADM-ROL-003-001 the base ROUTES has POST /api/v1/admin/role-assignments/:role_assignment_ref/deactivate once, as API-ADM-ROL-003 in class role_assignment with the same Stage 3 reference", () => {
    const matches = ROUTES.filter((route) => route.path === DEACTIVATE_TEMPLATE);
    expect(matches).toEqual([
      {
        method: "POST",
        path: DEACTIVATE_TEMPLATE,
        operationId: "API-ADM-ROL-003",
        rateLimitClass: "role_assignment",
        resourceReferences: ["target_profile_ref"],
      },
    ]);
    expect(ROUTES.filter((route) => route.operationId === "API-ADM-ROL-003")).toHaveLength(1);
  });

  // Revised for PR-L2-6 (SPEC-110 section 48.1, section 56.1): the three Entry Offering Operations API-ADM-ENT-SALES-001 / 002 / 003
  // join the list. These expectations changed by the specification (new Operations), not by the implementation; no other admin
  // Operation is registered.
  it("TC-API-ADM-ROL-003-001 the admin routes of ROUTES are exactly the three Role Assignment Operations (the list, the grant and the deactivation) and the three Entry Offering Operations of SPEC-110 §48.1 (no other admin Operation is registered)", () => {
    expect(adminRoutes()).toEqual([
      { method: "GET", path: ROL_PATH, operationId: "API-ADM-ROL-001" },
      { method: "POST", path: ROL_PATH, operationId: "API-ADM-ROL-002" },
      { method: "POST", path: DEACTIVATE_TEMPLATE, operationId: "API-ADM-ROL-003" },
      {
        method: "GET",
        path: "/api/v1/admin/entry-offerings",
        operationId: "API-ADM-ENT-SALES-001",
      },
      {
        method: "GET",
        path: "/api/v1/admin/entry-offerings/:offering_ref",
        operationId: "API-ADM-ENT-SALES-002",
      },
      {
        method: "PATCH",
        path: "/api/v1/admin/entry-offerings/:offering_ref",
        operationId: "API-ADM-ENT-SALES-003",
      },
    ]);
  });

  it("TC-API-ADM-ROL-003-001 classifyRequest gives each method and path its class and Operation, and only that method: the list is still self_read, a PUT, a PATCH, a DELETE, a GET of the deactivate path, a trailing slash and an unregistered admin path are unclassified", () => {
    expect(classifyRequest("GET", ROL_PATH)).toEqual({
      classId: "self_read",
      operationId: "API-ADM-ROL-001",
    });
    expect(classifyRequest("POST", ROL_PATH)).toEqual({
      classId: "role_assignment",
      operationId: "API-ADM-ROL-002",
    });
    expect(classifyRequest("POST", `${ROL_PATH}/${ref(0x701)}/deactivate`)).toEqual({
      classId: "role_assignment",
      operationId: "API-ADM-ROL-003",
    });
    for (const method of ["PUT", "PATCH", "DELETE"])
      expect(classifyRequest(method, ROL_PATH), method).toBeUndefined();
    expect(classifyRequest("GET", `${ROL_PATH}/${ref(0x701)}/deactivate`)).toBeUndefined();
    expect(classifyRequest("DELETE", `${ROL_PATH}/${ref(0x701)}/deactivate`)).toBeUndefined();
    expect(classifyRequest("POST", `${ROL_PATH}/`)).toBeUndefined();
    expect(classifyRequest("POST", `${ROL_PATH}/${ref(0x701)}`)).toBeUndefined();
    expect(classifyRequest("POST", `${ROL_PATH}/${ref(0x701)}/deactivate/`)).toBeUndefined();
    expect(classifyRequest("POST", `${ROL_PATH}/${ref(0x701)}/activate`)).toBeUndefined();
    expect(classifyRequest("POST", "/api/v1/admin/orders")).toBeUndefined();
  });

  it("TC-API-ADM-ROL-003-001 assertRouteRegistry accepts the base ROUTES (class, Stage 3 reference and uniqueness match SPEC-110 §56.1 and API-RLC-006 / 007), and both paths are logged http_route values", () => {
    expect(() => assertRouteRegistry(ROUTES)).not.toThrow();
    expect(LOGGED_ROUTE_TEMPLATES.has(ROL_PATH)).toBe(true);
    expect(LOGGED_ROUTE_TEMPLATES.has(DEACTIVATE_TEMPLATE)).toBe(true);
  });
});
