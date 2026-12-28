import * as contract from "@off-r39x/api-contract";
import { assertRouteRegistry } from "@off-r39x/security";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { classifyRequest, LOGGED_ROUTE_TEMPLATES, ROUTES } from "../../apps/api/src/api/routes.ts";

// PR-L2-4a C1 (TC-API-ADM-READ-001-001, TC-API-ADM-ROL-001-005 and TC-API-ADM-ROL-001-006, G1): the query schema, the response
// schema and the route registry entry of API-ADM-ROL-001 (GET /api/v1/admin/role-assignments, SPEC-110 §48, §48.3.7, §12,
// §56.1, UCR-110-024). Written before they exist (packages/api-contract has no roleAssignmentListQuerySchema or
// roleAssignmentListResponseSchema and ROUTES has no admin route), so every case fails until PR-L2-4a C4. The schemas are read
// from the package namespace by name, so this file compiles before the exports exist; a missing export is a failure that
// names it. The item is the Role Assignment summary of UCR-110-024 (eight keys, always present, strict). Synthetic values only;
// no clock, network or database.

const exported = contract as unknown as Record<string, unknown>;
const schemaOf = (name: string): z.ZodType => {
  const schema = exported[name];
  if (schema === undefined) throw new Error(`@off-r39x/api-contract does not export ${name} yet`);
  return schema as z.ZodType;
};
const querySchema = () => schemaOf("roleAssignmentListQuerySchema");
const responseSchema = () => schemaOf("roleAssignmentListResponseSchema");

const ref = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const NIL_UUID = "00000000-0000-0000-0000-000000000000";
const MAX_UUID = "ffffffff-ffff-ffff-ffff-ffffffffffff";
const NEXT = "synthetic-cursor-token";
const ROL_PATH = "/api/v1/admin/role-assignments";

describe("TC-API-ADM-READ-001-001 roleAssignmentListQuerySchema is the SPEC-110 §48.3.7 allowlist (API-ADM-READ-001, API-ADM-READ-003, API-QRY-001, API-QRY-004)", () => {
  it("TC-API-ADM-READ-001-001 an empty query is { limit: 30 } and a string limit from 1 to 100 is coerced to the integer", () => {
    expect(querySchema().parse({})).toEqual({ limit: 30 });
    expect(querySchema().parse({ limit: "1" })).toEqual({ limit: 1 });
    expect(querySchema().parse({ limit: "100" })).toEqual({ limit: 100 });
    expect(querySchema().parse({ limit: "7", cursor: NEXT })).toEqual({ limit: 7, cursor: NEXT });
  });

  it("TC-API-ADM-READ-001-001 a limit outside 1..100, a fraction or a non-number is refused", () => {
    for (const limit of ["0", "101", "-1", "1.5", "abc", "", "1e2x", "NaN"])
      expect(querySchema().safeParse({ limit }).success, `limit=${limit}`).toBe(false);
  });

  it("TC-API-ADM-READ-001-001 an empty cursor and a cursor of 513 characters are refused, one of 512 is not a schema failure", () => {
    expect(querySchema().safeParse({ cursor: "" }).success).toBe(false);
    expect(querySchema().safeParse({ cursor: "a".repeat(513) }).success).toBe(false);
    expect(querySchema().safeParse({ cursor: "a".repeat(512) }).success).toBe(true);
  });

  it("TC-API-ADM-READ-001-001 any other key is refused: the sort, the offset, a column, a Profile selector and an Email are not parameters of the Operation (API-QRY-001, API-QRY-002, API-QRY-003)", () => {
    for (const key of [
      "sort",
      "order_by",
      "order",
      "offset",
      "page",
      "fields",
      "email",
      "display_name",
      "profile_ref",
      "target_profile_id",
      "profile_id",
      "granted_by_profile_ref",
      "revoked_by_profile_ref",
      "capability",
      "foo",
    ])
      expect(querySchema().safeParse({ [key]: "x" }).success, key).toBe(false);
  });

  it("TC-API-ADM-READ-001-001 role is STAFF or ADMINISTRATOR and state is ACTIVE or REVOKED, nothing else (no lower case, no list)", () => {
    for (const role of ["STAFF", "ADMINISTRATOR"])
      expect(querySchema().parse({ role }), role).toEqual({ limit: 30, role });
    for (const state of ["ACTIVE", "REVOKED"])
      expect(querySchema().parse({ state }), state).toEqual({ limit: 30, state });
    for (const role of ["staff", "administrator", "ADMIN", "CUSTOMER", "", "STAFF,ADMINISTRATOR"])
      expect(querySchema().safeParse({ role }).success, `role=${role}`).toBe(false);
    for (const state of ["active", "revoked", "PENDING", "", "ACTIVE,REVOKED"])
      expect(querySchema().safeParse({ state }).success, `state=${state}`).toBe(false);
    expect(querySchema().safeParse({ role: ["STAFF", "ADMINISTRATOR"] }).success).toBe(false);
    expect(querySchema().safeParse({ state: ["ACTIVE", "REVOKED"] }).success).toBe(false);
  });

  it("TC-API-ADM-READ-001-001 target_profile_ref is a canonical UUID of any case, lower-cased; nil, max, a non-UUID and an empty value are refused before any lookup (SPEC-110 §9 publicRefInput)", () => {
    const lower = ref(0x8ab);
    expect(querySchema().parse({ target_profile_ref: lower })).toEqual({
      limit: 30,
      target_profile_ref: lower,
    });
    expect(querySchema().parse({ target_profile_ref: lower.toUpperCase() })).toEqual({
      limit: 30,
      target_profile_ref: lower,
    });
    for (const value of [
      NIL_UUID,
      MAX_UUID,
      "not-a-uuid",
      "",
      lower.replaceAll("-", ""),
      `${lower} `,
      "00000000-0000-0000-8000-0000000008ab",
      "00000000-0000-9000-8000-0000000008ab",
      "00000000-0000-4000-c000-0000000008ab",
    ])
      expect(querySchema().safeParse({ target_profile_ref: value }).success, value).toBe(false);
  });

  it("TC-API-ADM-READ-001-001 granted_from and granted_to are UTC instants in ISO 8601 (`Z`): milliseconds, whole seconds and microseconds are accepted, an offset, a date alone, a local time and free text are refused", () => {
    for (const value of [
      "2026-11-01T00:00:00.500Z",
      "2026-11-01T00:00:00Z",
      "2026-11-01T00:00:00.500123Z",
      "2026-11-01T00:00:00.0000001Z",
      "2026-11-01T00:00:00.123456789Z",
    ]) {
      expect(querySchema().safeParse({ granted_from: value }).success, value).toBe(true);
      expect(querySchema().safeParse({ granted_to: value }).success, value).toBe(true);
    }
    for (const value of [
      "2026-11-01T09:00:00.000+09:00",
      "2026-11-01T00:00:00.000+00:00",
      "2026-11-01T00:00:00.0000001+00:00",
      "2026-11-01T00:00Z",
      "2026-11-01T00:00:00.Z",
      "2026-11-01",
      "2026-11-01T00:00:00",
      "2026-11-01 00:00:00Z",
      "yesterday",
      "",
      "2026-13-01T00:00:00Z",
      "2026-11-01T25:00:00Z",
    ]) {
      expect(querySchema().safeParse({ granted_from: value }).success, `from ${value}`).toBe(false);
      expect(querySchema().safeParse({ granted_to: value }).success, `to ${value}`).toBe(false);
    }
  });

  it("TC-API-ADM-READ-001-001 every filter together with a cursor and a limit is one valid query, and a range whose from is after its to is not a schema failure (no 400 is specified for it; the answer is an empty page, plan G-8)", () => {
    const query = {
      role: "STAFF",
      state: "REVOKED",
      target_profile_ref: ref(0x8ab),
      granted_from: "2026-12-01T00:00:00.000Z",
      granted_to: "2026-11-01T00:00:00.000Z",
      limit: "5",
      cursor: NEXT,
    };
    expect(querySchema().parse(query)).toEqual({ ...query, limit: 5 });
  });
});

const summary = (overrides: Record<string, unknown> = {}) => ({
  role_assignment_ref: ref(0x701),
  target_profile_ref: ref(0x801),
  role: "STAFF",
  state: "ACTIVE",
  granted_at: "2026-12-01T01:02:03.456Z",
  revoked_at: null,
  granted_by_profile_ref: ref(0x900),
  revoked_by_profile_ref: null,
  ...overrides,
});
const revoked = (overrides: Record<string, unknown> = {}) =>
  summary({
    state: "REVOKED",
    revoked_at: "2026-12-02T01:02:03.456Z",
    revoked_by_profile_ref: ref(0x901),
    ...overrides,
  });
const page = (items: unknown[], next: string | null = null, hasMore = next !== null) => ({
  items,
  page: { next_cursor: next, has_more: hasMore },
});
const parses = (value: unknown) => responseSchema().safeParse(value).success;
const parsesItem = (value: unknown) => parses(page([value]));

describe("TC-API-ADM-ROL-001-005 roleAssignmentListResponseSchema accepts the Role Assignment summary of SPEC-110 §48 (UCR-110-024, API-ADM-ROL-001, API-QRY-004)", () => {
  it("TC-API-ADM-ROL-001-005 accepts an ACTIVE row (revoked_at and revoked_by_profile_ref null) and a REVOKED row (both set), for each of the two Roles", () => {
    for (const role of ["STAFF", "ADMINISTRATOR"]) {
      expect(parsesItem(summary({ role })), `ACTIVE ${role}`).toBe(true);
      expect(parsesItem(revoked({ role })), `REVOKED ${role}`).toBe(true);
    }
  });

  it("TC-API-ADM-ROL-001-005 accepts a row nobody granted through the API (the bootstrap Administrator): granted_by_profile_ref null, with the key present", () => {
    expect(parsesItem(summary({ role: "ADMINISTRATOR", granted_by_profile_ref: null }))).toBe(true);
    expect(parsesItem(revoked({ granted_by_profile_ref: null }))).toBe(true);
  });

  it("TC-API-ADM-ROL-001-005 accepts an empty page with no next cursor, a page with a next cursor and a page of 100 items", () => {
    expect(parses(page([]))).toBe(true);
    expect(parses(page([summary()], NEXT))).toBe(true);
    expect(parses(page(Array.from({ length: 100 }, () => summary())))).toBe(true);
  });
});

describe("TC-API-ADM-ROL-001-005 roleAssignmentListResponseSchema refuses what §48 does not show (UCR-110-024, SPEC-110 §9, §10, §55, SPEC-130 §38.1)", () => {
  it("TC-API-ADM-ROL-001-005 an unknown key at any level is refused: an Email, a display name, an Auth Subject, an Internal ID, the granter's name and the old key names are not part of the summary", () => {
    for (const extra of [
      { email: "synthetic@example.com" },
      { display_name: "synthetic-display-name" },
      { target_display_name: "synthetic-display-name" },
      { auth_subject: ref(0x1) },
      { id: "1" },
      { profile_id: "1" },
      { granted_by_profile_id: "1" },
      { granted_by: { profile_ref: ref(0x900) } },
      { capabilities: ["role_assignment.manage"] },
      { created_at: "2026-12-01T01:02:03.456Z" },
      { assignment_ref: ref(0x701) },
    ])
      expect(parsesItem(summary(extra)), JSON.stringify(Object.keys(extra))).toBe(false);
    expect(parses({ ...page([summary()]), extra: 1 })).toBe(false);
    expect(
      parses({ items: [summary()], page: { next_cursor: null, has_more: false, total: 1 } }),
    ).toBe(false);
    expect(parses({ items: [summary()] })).toBe(false);
  });

  it("TC-API-ADM-ROL-001-005 each of the eight keys is required (an absent key is not a null): the key set is exactly the summary's", () => {
    const keys = Object.keys(summary());
    expect(keys.sort()).toEqual([
      "granted_at",
      "granted_by_profile_ref",
      "revoked_at",
      "revoked_by_profile_ref",
      "role",
      "role_assignment_ref",
      "state",
      "target_profile_ref",
    ]);
    for (const key of keys) {
      const item: Record<string, unknown> = summary({ state: "ACTIVE" });
      delete item[key];
      expect(parsesItem(item), `${key} missing`).toBe(false);
      const closed: Record<string, unknown> = revoked();
      delete closed[key];
      expect(parsesItem(closed), `${key} missing (REVOKED)`).toBe(false);
    }
  });

  it("TC-API-ADM-ROL-001-005 the three references are lower-case canonical UUIDs: an upper-case, nil, max, plain-hex or non-UUID value is refused, and so is a null where only a string is allowed", () => {
    for (const key of ["role_assignment_ref", "target_profile_ref"]) {
      for (const value of [
        ref(0x7ab).toUpperCase(),
        NIL_UUID,
        MAX_UUID,
        "synthetic",
        ref(0x7ab).replaceAll("-", ""),
        "",
        null,
        42,
      ])
        expect(parsesItem(summary({ [key]: value })), `${key}=${String(value)}`).toBe(false);
    }
    for (const key of ["granted_by_profile_ref", "revoked_by_profile_ref"]) {
      for (const value of [ref(0x9ab).toUpperCase(), NIL_UUID, MAX_UUID, "synthetic", "", 42]) {
        const item = key === "granted_by_profile_ref" ? summary() : revoked();
        expect(parsesItem({ ...item, [key]: value }), `${key}=${String(value)}`).toBe(false);
      }
    }
  });

  it("TC-API-ADM-ROL-001-005 role and state are the SPEC-060 enums only", () => {
    for (const role of ["staff", "ADMIN", "CUSTOMER", "", null])
      expect(parsesItem(summary({ role })), `role=${String(role)}`).toBe(false);
    for (const state of ["active", "PENDING", "DELETED", "", null])
      expect(parsesItem(summary({ state })), `state=${String(state)}`).toBe(false);
  });

  it("TC-API-ADM-ROL-001-005 granted_at and revoked_at are SPEC-110 §10 instants (UTC, milliseconds, `Z`): whole seconds, microseconds, an offset, a date alone, a number and null granted_at are refused", () => {
    for (const value of [
      "2026-12-01T01:02:03Z",
      "2026-12-01T01:02:03.456789Z",
      "2026-12-01T10:02:03.456+09:00",
      "2026-12-01",
      1796083323456,
      "",
      null,
    ])
      expect(parsesItem(summary({ granted_at: value })), `granted_at=${String(value)}`).toBe(false);
    for (const value of [
      "2026-12-02T01:02:03Z",
      "2026-12-02T01:02:03.456789Z",
      "2026-12-02T10:02:03.456+09:00",
      "2026-12-02",
      1796169723456,
      "",
    ])
      expect(parsesItem(revoked({ revoked_at: value })), `revoked_at=${String(value)}`).toBe(false);
  });

  it("TC-API-ADM-ROL-001-005 the state decides revoked_at and revoked_by_profile_ref: an ACTIVE row with either set, and a REVOKED row without revoked_at, are refused (the SPEC-110 §48 wording; the database CHECK ck_role_assignments_revocation is the same rule)", () => {
    expect(parsesItem(summary({ revoked_at: "2026-12-02T01:02:03.456Z" }))).toBe(false);
    expect(parsesItem(summary({ revoked_by_profile_ref: ref(0x901) }))).toBe(false);
    expect(
      parsesItem(
        summary({ revoked_at: "2026-12-02T01:02:03.456Z", revoked_by_profile_ref: ref(0x901) }),
      ),
    ).toBe(false);
    expect(parsesItem(revoked({ revoked_at: null }))).toBe(false);
  });

  it("TC-API-ADM-ROL-001-005 has_more must equal next_cursor !== null, an empty next_cursor is refused and so are 101 items", () => {
    expect(parses(page([summary()], NEXT, false))).toBe(false);
    expect(parses(page([summary()], null, true))).toBe(false);
    expect(parses(page([summary()], ""))).toBe(false);
    expect(parses(page(Array.from({ length: 101 }, () => summary())))).toBe(false);
  });
});

describe("TC-API-ADM-ROL-001-006 the route registry holds API-ADM-ROL-001 (SPEC-110 §56.1, API-RLC-001, DEV-RLM-005, TST-API-001)", () => {
  it("TC-API-ADM-ROL-001-006 the base ROUTES has GET /api/v1/admin/role-assignments once, as API-ADM-ROL-001 in class self_read, with no resource reference (Stage 3 has nothing to read)", () => {
    const matches = ROUTES.filter((route) => route.path === ROL_PATH && route.method === "GET");
    expect(matches).toEqual([
      {
        method: "GET",
        path: ROL_PATH,
        operationId: "API-ADM-ROL-001",
        rateLimitClass: "self_read",
      },
    ]);
    expect(matches[0]).not.toHaveProperty("resourceReferences");
    expect(ROUTES.filter((route) => route.operationId === "API-ADM-ROL-001")).toHaveLength(1);
  });

  // PR-L2-4b (plan O-5): the grant and the deactivation of SPEC-110 §48 join the list, so the three Role Assignment Operations are the
  // admin routes. The meaning of the case does not change: no route that exists only in a UCR or a draft is added (every other
  // admin Operation is still absent).
  // Revised for PR-L2-6 (SPEC-110 section 48.1, section 56.1): the three Entry Offering Operations API-ADM-ENT-SALES-001 / 002 / 003
  // join the list. These expectations changed by the specification (new Operations), not by the implementation; the meaning of
  // the case is unchanged.
  it("TC-API-ADM-ROL-001-006 no other admin Operation is registered: the admin routes of ROUTES are the three Role Assignment Operations of SPEC-110 §48 (the list, the grant and the deactivation, PR-L2-4b) and the three Entry Offering Operations of §48.1 (PR-L2-6)", () => {
    expect(
      ROUTES.filter((route) => route.path.startsWith("/api/v1/admin")).map((route) => [
        route.method,
        route.path,
        route.operationId,
      ]),
    ).toEqual([
      ["GET", ROL_PATH, "API-ADM-ROL-001"],
      ["POST", ROL_PATH, "API-ADM-ROL-002"],
      ["POST", `${ROL_PATH}/:role_assignment_ref/deactivate`, "API-ADM-ROL-003"],
      ["GET", "/api/v1/admin/entry-offerings", "API-ADM-ENT-SALES-001"],
      ["GET", "/api/v1/admin/entry-offerings/:offering_ref", "API-ADM-ENT-SALES-002"],
      ["PATCH", "/api/v1/admin/entry-offerings/:offering_ref", "API-ADM-ENT-SALES-003"],
    ]);
  });

  it("TC-API-ADM-ROL-001-006 classifyRequest gives the path self_read and API-ADM-ROL-001 for GET; a trailing slash, a path with a reference and an unregistered admin path are unclassified", () => {
    expect(classifyRequest("GET", ROL_PATH)).toEqual({
      classId: "self_read",
      operationId: "API-ADM-ROL-001",
    });
    expect(classifyRequest("GET", `${ROL_PATH}/`)).toBeUndefined();
    expect(classifyRequest("GET", `${ROL_PATH}/${ref(0x701)}`)).toBeUndefined();
    expect(classifyRequest("GET", `${ROL_PATH}/${ref(0x701)}/deactivate`)).toBeUndefined();
    expect(classifyRequest("GET", "/api/v1/admin/orders")).toBeUndefined();
    expect(classifyRequest("GET", "/api/v1/admin")).toBeUndefined();
  });

  it("TC-API-ADM-ROL-001-006 assertRouteRegistry accepts the base ROUTES, and the path is one of the logged http_route values", () => {
    expect(() => assertRouteRegistry(ROUTES)).not.toThrow();
    expect(LOGGED_ROUTE_TEMPLATES.has(ROL_PATH)).toBe(true);
  });
});
