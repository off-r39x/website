import * as contract from "@off-r39x/api-contract";
import { assertRouteRegistry } from "@off-r39x/security";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { classifyRequest, LOGGED_ROUTE_TEMPLATES, ROUTES } from "../../apps/api/src/api/routes.ts";

// PR-L2-5c-1 C1 (TC-API-ADM-CNT-009-001 and TC-API-ADM-CNT-009-002, G1): the list query schema and the route registry entries of
// API-ADM-CNT-009 (GET /api/v1/admin/announcements) and API-ADM-CNT-010 (GET /api/v1/admin/announcements/{announcement_ref}),
// SPEC-110 §46, §48.3.10, §12, §56.1. Written before they exist (packages/api-contract has no
// adminAnnouncementListQuerySchema and ROUTES has no Announcement administration route), so every case fails until PR-L2-5c-1
// C4. The schema is read from the package namespace by name, so this file compiles before the export exists. Synthetic values
// only; no clock, network or database.

const exported = contract as unknown as Record<string, unknown>;
const querySchema = (): z.ZodType => {
  const schema = exported.adminAnnouncementListQuerySchema;
  if (schema === undefined)
    throw new Error("@off-r39x/api-contract does not export adminAnnouncementListQuerySchema yet");
  return schema as z.ZodType;
};

const LIST = "/api/v1/admin/announcements";
const DETAIL = "/api/v1/admin/announcements/:announcement_ref";
const ANNOUNCEMENT_REF = "00000000-0000-4000-8000-000000000c01";

describe("TC-API-ADM-CNT-009-001 adminAnnouncementListQuerySchema is the SPEC-110 §48.3.10 allowlist: state, limit and cursor only (API-ADM-CNT-009, API-QRY-001, API-ADM-READ-001, API-ADM-READ-003)", () => {
  it("TC-API-ADM-CNT-009-001 an empty query is { limit: 30 } and a string limit from 1 to 100 is coerced to the integer", () => {
    expect(querySchema().parse({})).toEqual({ limit: 30 });
    expect(querySchema().parse({ limit: "1" })).toEqual({ limit: 1 });
    expect(querySchema().parse({ limit: "100" })).toEqual({ limit: 100 });
    expect(querySchema().parse({ limit: "7", cursor: "synthetic-cursor" })).toEqual({
      limit: 7,
      cursor: "synthetic-cursor",
    });
  });

  it("TC-API-ADM-CNT-009-001 state is DRAFT, PUBLISHED or ARCHIVED and nothing else (no lower case, no list, no empty value)", () => {
    for (const state of ["DRAFT", "PUBLISHED", "ARCHIVED"])
      expect(querySchema().parse({ state }), state).toEqual({ state, limit: 30 });
    for (const state of ["draft", "Published", "DELETED", "", "DRAFT,PUBLISHED", ["DRAFT"]])
      expect(querySchema().safeParse({ state }).success, String(state)).toBe(false);
  });

  it("TC-API-ADM-CNT-009-001 a limit outside 1..100, a fraction or a non-number, an empty cursor and a cursor of 513 characters are refused", () => {
    for (const limit of ["0", "101", "-1", "1.5", "abc", "", "NaN"])
      expect(querySchema().safeParse({ limit }).success, `limit=${limit}`).toBe(false);
    expect(querySchema().safeParse({ cursor: "" }).success).toBe(false);
    expect(querySchema().safeParse({ cursor: "a".repeat(513) }).success).toBe(false);
    expect(querySchema().safeParse({ cursor: "a".repeat(512) }).success).toBe(true);
  });

  it("TC-API-ADM-CNT-009-001 any other key is refused: a sort, an offset, a column, a search and an Event selector are not parameters of the Operation", () => {
    for (const key of [
      "sort",
      "order_by",
      "order",
      "offset",
      "page",
      "fields",
      "title",
      "q",
      "published_at",
      "event_id",
      "event_ref",
      "include_archived",
      "foo",
    ])
      expect(querySchema().safeParse({ [key]: "x" }).success, key).toBe(false);
  });
});

describe("TC-API-ADM-CNT-009-002 the route registry holds the two Announcement administration reads (API-RLC-007, SPEC-110 §56.1, DEV-RLM-005)", () => {
  it("TC-API-ADM-CNT-009-002 the base ROUTES has GET /api/v1/admin/announcements and GET /api/v1/admin/announcements/:announcement_ref once each, in class self_read with no resource reference", () => {
    for (const [path, operationId] of [
      [LIST, "API-ADM-CNT-009"],
      [DETAIL, "API-ADM-CNT-010"],
    ] as const) {
      const matches = ROUTES.filter((route) => route.path === path && route.method === "GET");
      expect(matches, operationId).toEqual([
        { method: "GET", path, operationId, rateLimitClass: "self_read" },
      ]);
      expect(matches[0]).not.toHaveProperty("resourceReferences");
      expect(ROUTES.filter((route) => route.operationId === operationId)).toHaveLength(1);
    }
  });

  it("TC-API-ADM-CNT-009-002 classifyRequest gives each path its Operation (HEAD like GET), a trailing slash is unclassified, assertRouteRegistry accepts the base ROUTES and both templates are logged http_route values", () => {
    expect(classifyRequest("GET", LIST)).toEqual({
      classId: "self_read",
      operationId: "API-ADM-CNT-009",
    });
    expect(classifyRequest("GET", `${LIST}/${ANNOUNCEMENT_REF}`)).toEqual({
      classId: "self_read",
      operationId: "API-ADM-CNT-010",
    });
    expect(classifyRequest("HEAD", LIST)).toEqual(classifyRequest("GET", LIST));
    expect(classifyRequest("GET", `${LIST}/`)).toBeUndefined();
    expect(classifyRequest("DELETE", `${LIST}/${ANNOUNCEMENT_REF}`)).toBeUndefined();
    expect(() => assertRouteRegistry(ROUTES)).not.toThrow();
    expect(LOGGED_ROUTE_TEMPLATES.has(LIST)).toBe(true);
    expect(LOGGED_ROUTE_TEMPLATES.has(DETAIL)).toBe(true);
  });
});
