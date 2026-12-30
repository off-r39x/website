import * as contract from "@off-r39x/api-contract";
import { assertRouteRegistry } from "@off-r39x/security";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { classifyRequest, LOGGED_ROUTE_TEMPLATES, ROUTES } from "../../apps/api/src/api/routes.ts";

// PR-L2-5a C1 (TC-API-ADM-CNT-002-001, TC-API-ADM-CNT-001-001 and TC-API-ADM-CNT-001-002, G1): the request body, the response
// and the query schema and the route registry entries of API-ADM-CNT-001 / 002 (GET and PATCH /api/v1/admin/event, SPEC-110 §46,
// UCR-110-030, §41 API-ADM-READ-004). The schemas are read from the package namespace by name, so this file compiles before the
// exports exist; a missing export is a failure that names it. Written before they exist: every case fails until PR-L2-5a C4.
// Synthetic values only; no clock, network or database.

const PATH = "/api/v1/admin/event";
const exported = contract as unknown as Record<string, unknown>;
const schemaNamed = (name: string): z.ZodType => {
  const schema = exported[name];
  if (schema === undefined) throw new Error(`@off-r39x/api-contract does not export ${name} yet`);
  return schema as z.ZodType;
};
const bodySchema = () => schemaNamed("adminEventUpdateRequestSchema");
const accepts = (body: unknown): boolean => bodySchema().safeParse(body).success;
const output = (body: unknown): unknown => bodySchema().parse(body);

const TEXT_FIELDS = [
  "summary",
  "venue_name",
  "venue_details",
  "access_information",
  "participant_notices",
] as const;
const TIME_FIELDS = ["starts_at", "ends_at"] as const;
const ALL_FIELDS = ["name", ...TEXT_FIELDS, ...TIME_FIELDS] as const;
const INSTANT = "2026-12-27T01:02:03.456Z";
const sampleOf = (field: string): string =>
  (TIME_FIELDS as readonly string[]).includes(field) ? INSTANT : `synthetic ${field}`;

describe("TC-API-ADM-CNT-002-001 the body of the Event PATCH is a strict object of the eight edit fields and expected_updated_at (API-ADM-CNT-002, UCR-110-030, SPEC-110 §54 / §8 / §10, SEC-WEB-018, BR-EVT-001)", () => {
  it("TC-API-ADM-CNT-002-001 (a) each of the eight fields alone is accepted", () => {
    for (const field of ALL_FIELDS) expect(accepts({ [field]: sampleOf(field) }), field).toBe(true);
  });

  it("TC-API-ADM-CNT-002-001 (b) the five text fields accept null and the empty string, which stays the empty string; the two times accept null and refuse the empty string; name refuses null and the empty string and keeps a space untrimmed", () => {
    for (const field of TEXT_FIELDS) {
      expect(accepts({ [field]: null }), field).toBe(true);
      expect(output({ [field]: "" }), field).toEqual({ [field]: "" });
      expect(output({ [field]: "  padded  " }), field).toEqual({ [field]: "  padded  " });
    }
    for (const field of TIME_FIELDS) {
      expect(accepts({ [field]: null }), field).toBe(true);
      expect(accepts({ [field]: "" }), field).toBe(false);
    }
    expect(accepts({ name: null })).toBe(false);
    expect(accepts({ name: "" })).toBe(false);
    expect(output({ name: " " })).toEqual({ name: " " });
  });

  it("TC-API-ADM-CNT-002-001 (c) any other key is refused, next to a valid edit field", () => {
    for (const extra of [
      "event_ref",
      "id",
      "event_id",
      "business_timezone",
      "state",
      "created_at",
      "updated_at",
      "profile_id",
      "role",
    ])
      expect(accepts({ name: "synthetic", [extra]: "Asia/Tokyo" }), extra).toBe(false);
  });

  it("TC-API-ADM-CNT-002-001 (d) numbers, booleans, arrays and objects are refused for every field, and so is a body that is not an object", () => {
    for (const field of ALL_FIELDS)
      for (const value of [1, true, [sampleOf(field)], { value: sampleOf(field) }])
        expect(accepts({ [field]: value }), `${field} ${JSON.stringify(value)}`).toBe(false);
    for (const body of [null, [], "name", 1]) expect(accepts(body), String(body)).toBe(false);
  });

  it("TC-API-ADM-CNT-002-001 (e) a lone surrogate and U+0000 are refused in every text field and name; line feed, tab, other controls, a surrogate pair and markup are accepted unchanged (in name, CR and LF are refused instead: BR-EVT-006, TC-API-ADM-CNT-002-013)", () => {
    for (const field of ["name", ...TEXT_FIELDS]) {
      // UCR-030-008: the name holds no CR or LF (SPEC-110 API-ADM-CNT-002 Name); the other text fields keep them.
      const lineBreaks = ["a\nb", "a\rb"];
      for (const bad of ["\uD800", "a\uDC00b", "a\u0000b", ...(field === "name" ? lineBreaks : [])])
        expect(accepts({ [field]: bad }), `${field} ${JSON.stringify(bad)}`).toBe(false);
      for (const good of [
        ...(field === "name" ? [] : lineBreaks),
        "a\tb",
        "a\u0007b",
        "\u{1F600}",
        "<script>alert(1)</script>",
      ])
        expect(output({ [field]: good }), `${field} ${JSON.stringify(good)}`).toEqual({
          [field]: good,
        });
    }
  });

  it("TC-API-ADM-CNT-002-001 (f) starts_at and ends_at take only YYYY-MM-DDTHH:mm:ss.sssZ of a real date in the years 0001-9999 (year 0000 is refused, UCR-110-030); when both are non-null starts_at must be before ends_at", () => {
    for (const field of TIME_FIELDS)
      for (const bad of [
        "2026-12-27T01:02:03Z",
        "2026-12-27T01:02:03.456789Z",
        "2026-12-27T01:02:03.456+09:00",
        "2026-12-27",
        "2026-02-30T00:00:00.000Z",
        "0000-01-01T00:00:00.000Z",
        "0000-12-31T23:59:59.999Z",
      ])
        expect(accepts({ [field]: bad }), `${field} ${bad}`).toBe(false);
    for (const field of TIME_FIELDS)
      for (const good of ["0001-01-01T00:00:00.000Z", "9999-12-31T23:59:59.999Z"])
        expect(accepts({ [field]: good }), `${field} ${good}`).toBe(true);
    const later = "2026-12-27T01:02:03.457Z";
    expect(accepts({ starts_at: INSTANT, ends_at: later })).toBe(true);
    expect(accepts({ starts_at: INSTANT, ends_at: INSTANT })).toBe(false);
    expect(accepts({ starts_at: later, ends_at: INSTANT })).toBe(false);
    expect(accepts({ starts_at: null, ends_at: INSTANT })).toBe(true);
    expect(accepts({ starts_at: later, ends_at: null })).toBe(true);
  });

  it("TC-API-ADM-CNT-002-001 (g) expected_updated_at is optional and never null; it takes the canonical instant (year 0000 included) and no other form", () => {
    expect(accepts({ name: "synthetic" })).toBe(true);
    expect(accepts({ name: "synthetic", expected_updated_at: INSTANT })).toBe(true);
    expect(accepts({ name: "synthetic", expected_updated_at: "0000-01-01T00:00:00.000Z" })).toBe(
      true,
    );
    expect(accepts({ name: "synthetic", expected_updated_at: null })).toBe(false);
    expect(accepts({ name: "synthetic", expected_updated_at: "2026-12-27T01:02:03Z" })).toBe(false);
  });

  it("TC-API-ADM-CNT-002-001 (h) a body with no edit field is refused", () => {
    expect(accepts({})).toBe(false);
    expect(accepts({ expected_updated_at: INSTANT })).toBe(false);
  });
});

const detail = (): Record<string, unknown> => ({
  event_ref: "00000000-0000-4000-8000-0000000005e1",
  name: "synthetic event",
  summary: "synthetic summary",
  starts_at: "2030-06-15T03:00:00.000Z",
  ends_at: "2030-06-15T09:30:00.000Z",
  venue_name: "synthetic hall",
  venue_details: "synthetic floor",
  access_information: "",
  participant_notices: "synthetic notice",
  business_timezone: "Asia/Tokyo",
  updated_at: INSTANT,
});

describe("TC-API-ADM-CNT-001-001 the Event detail is a strict object of eleven keys that checks form and invariants only (API-ADM-CNT-001, API-ADM-READ-004, SPEC-110 §55 / §10)", () => {
  const ok = (value: unknown) => schemaNamed("adminEventSchema").safeParse(value).success;

  it("TC-API-ADM-CNT-001-001 (a) the eleven keys are all required, no other key is accepted and the nullable ones take null", () => {
    expect(ok(detail())).toBe(true);
    for (const key of Object.keys(detail())) {
      const missing = detail();
      delete missing[key];
      expect(ok(missing), `without ${key}`).toBe(false);
    }
    for (const extra of ["id", "created_at", "state"])
      expect(ok({ ...detail(), [extra]: "1" }), extra).toBe(false);
    for (const key of [...TEXT_FIELDS, ...TIME_FIELDS])
      expect(ok({ ...detail(), [key]: null }), key).toBe(true);
    for (const key of ["event_ref", "name", "business_timezone", "updated_at"])
      expect(ok({ ...detail(), [key]: null }), key).toBe(false);
  });

  it("TC-API-ADM-CNT-001-001 (b) business_timezone, event_ref, name and the times are refused outside their invariants", () => {
    expect(ok({ ...detail(), business_timezone: "UTC" })).toBe(false);
    expect(ok({ ...detail(), updated_at: "2026-12-27T01:02:03Z" })).toBe(false);
    expect(ok({ ...detail(), ends_at: "10000-01-01T00:00:00.000Z" })).toBe(false);
    expect(ok({ ...detail(), event_ref: "00000000-0000-0000-0000-000000000001" })).toBe(false);
    for (const key of ["starts_at", "ends_at", "updated_at"])
      expect(ok({ ...detail(), [key]: "out-of-range" }), key).toBe(false);
    expect(ok({ ...detail(), name: "" })).toBe(false);
  });

  it("TC-API-ADM-CNT-001-001 (b2) a stored time in year 0000 is refused and years 0001 and 9999 are accepted (SPEC-110 §41 API-ADM-READ-004 item 1: the years 0001-9999)", () => {
    for (const key of ["starts_at", "ends_at", "updated_at"]) {
      for (const year0 of ["0000-01-01T00:00:00.000Z", "0000-12-31T23:59:59.999Z"])
        expect(ok({ ...detail(), [key]: year0 }), `${key} ${year0}`).toBe(false);
      for (const inRange of ["0001-01-01T00:00:00.000Z", "9999-12-31T23:59:59.999Z"])
        expect(ok({ ...detail(), [key]: inRange }), `${key} ${inRange}`).toBe(true);
    }
  });

  it("TC-API-ADM-CNT-001-001 (c) the writing rules are not checked: a very long summary, a padded name and control characters are accepted", () => {
    expect(ok({ ...detail(), summary: "a".repeat(100_000) })).toBe(true);
    expect(ok({ ...detail(), name: "  padded  " })).toBe(true);
    expect(ok({ ...detail(), venue_details: "a\nb\tc\u0007d" })).toBe(true);
  });

  it("TC-API-ADM-CNT-001-001 (d) the query of both Operations accepts only { }", () => {
    const query = schemaNamed("adminEventQuerySchema");
    expect(query.safeParse({}).success).toBe(true);
    expect(query.safeParse({ event_ref: "x" }).success).toBe(false);
    expect(query.safeParse({ limit: "30" }).success).toBe(false);
  });
});

describe("TC-API-ADM-CNT-001-002 the route registry has exactly GET and PATCH /api/v1/admin/event (API-RLC-001 / 002 / 007, API-ADM-READ-001, TST-API-001)", () => {
  it("TC-API-ADM-CNT-001-002 (a) one route each: GET self_read with no Stage 3 reference, PATCH admin_mutation with the reference `event`", () => {
    expect(ROUTES.filter((route) => route.path === PATH)).toEqual([
      { method: "GET", path: PATH, operationId: "API-ADM-CNT-001", rateLimitClass: "self_read" },
      {
        method: "PATCH",
        path: PATH,
        operationId: "API-ADM-CNT-002",
        rateLimitClass: "admin_mutation",
        resourceReferences: ["event"],
      },
    ]);
    for (const id of ["API-ADM-CNT-001", "API-ADM-CNT-002"])
      expect(ROUTES.filter((route) => route.operationId === id)).toHaveLength(1);
    expect(() => assertRouteRegistry(ROUTES)).not.toThrow();
  });

  it("TC-API-ADM-CNT-001-002 (b) only GET, HEAD and PATCH of the exact path are classified, the path is a logged http_route and the builder is exported", () => {
    const read = { classId: "self_read", operationId: "API-ADM-CNT-001" };
    expect(classifyRequest("GET", PATH)).toEqual(read);
    expect(classifyRequest("HEAD", PATH)).toEqual(read);
    expect(classifyRequest("PATCH", PATH)).toEqual({
      classId: "admin_mutation",
      operationId: "API-ADM-CNT-002",
    });
    for (const method of ["POST", "PUT", "DELETE"])
      expect(classifyRequest(method, PATH), method).toBeUndefined();
    expect(classifyRequest("GET", `${PATH}/`)).toBeUndefined();
    expect(classifyRequest("GET", `${PATH}s`)).toBeUndefined();
    expect(LOGGED_ROUTE_TEMPLATES.has(PATH)).toBe(true);
    expect(typeof exported.createAdminEventRpc).toBe("function");
  });
});
