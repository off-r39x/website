import * as contract from "@off-r39x/api-contract";
import { assertRouteRegistry } from "@off-r39x/security";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { classifyRequest, LOGGED_ROUTE_TEMPLATES, ROUTES } from "../../apps/api/src/api/routes.ts";

// PR-L2-5c-2 C1 (TC-API-ADM-CNT-011-001 and TC-API-ADM-CNT-011-002, G1): the request schemas and the route registry entries of
// API-ADM-CNT-011 (POST /api/v1/admin/announcements) and API-ADM-CNT-012 (PATCH /api/v1/admin/announcements/{announcement_ref}),
// SPEC-110 §46, §46.1 items 2, 7 and 8, §10, §56.1. Written before they exist (packages/api-contract has no
// adminAnnouncementCreateRequestSchema / adminAnnouncementUpdateRequestSchema and ROUTES has no mutation entry), so every case
// fails until PR-L2-5c-2 C4. The schemas are read from the package namespace by name, so this file compiles before the exports
// exist. Synthetic values only; no clock, network or database.

const exported = contract as unknown as Record<string, unknown>;
const schemaOf = (name: string): z.ZodType => {
  const schema = exported[name];
  if (schema === undefined) throw new Error(`@off-r39x/api-contract does not export ${name} yet`);
  return schema as z.ZodType;
};
const createSchema = () => schemaOf("adminAnnouncementCreateRequestSchema");
const updateSchema = () => schemaOf("adminAnnouncementUpdateRequestSchema");

const AT = "2026-12-02T00:00:01.456Z";
const TITLE = "synthetic-announcement-title";
const BODY = "synthetic-announcement-body\nsecond line";
const CREATE = { title: TITLE, body: BODY };
const EDIT = { title: TITLE, expected_updated_at: AT };
const createAccepts = (value: unknown) => createSchema().safeParse(value).success;
const updateAccepts = (value: unknown) => updateSchema().safeParse(value).success;
const output = (schema: z.ZodType, value: unknown) =>
  schema.parse(value) as Record<string, unknown>;

const LIST = "/api/v1/admin/announcements";
const DETAIL = "/api/v1/admin/announcements/:announcement_ref";
const ANNOUNCEMENT_REF = "00000000-0000-4000-8000-000000000c01";

describe("TC-API-ADM-CNT-011-001 the create and update bodies are strict, need at least one edit field and expected_updated_at for an update, and follow the title / body rules of SPEC-110 §46.1 item 7 (SEC-API-012, API-ADM-CNT-011, API-ADM-CNT-012)", () => {
  it("TC-API-ADM-CNT-011-001 a create takes title and body only; an update takes title and/or body and expected_updated_at; the values are accepted as sent", () => {
    expect(output(createSchema(), CREATE)).toEqual(CREATE);
    expect(output(updateSchema(), EDIT)).toEqual(EDIT);
    expect(output(updateSchema(), { body: BODY, expected_updated_at: AT })).toEqual({
      body: BODY,
      expected_updated_at: AT,
    });
    expect(output(updateSchema(), { ...CREATE, expected_updated_at: AT })).toEqual({
      ...CREATE,
      expected_updated_at: AT,
    });
  });

  it("TC-API-ADM-CNT-011-001 state, published_at, event_id, announcement_ref, updated_at, sort_order and any unknown key are refused in both bodies; a create has no expected_updated_at", () => {
    const fields: [string, unknown][] = [
      ["state", "PUBLISHED"],
      ["published_at", AT],
      ["event_id", "1"],
      ["event_ref", ANNOUNCEMENT_REF],
      ["announcement_ref", ANNOUNCEMENT_REF],
      ["updated_at", AT],
      ["created_at", AT],
      ["sort_order", 0],
      ["id", 1],
      ["foo", "bar"],
    ];
    for (const [key, value] of fields) {
      expect(createAccepts({ ...CREATE, [key]: value }), `create ${key}`).toBe(false);
      expect(updateAccepts({ ...EDIT, [key]: value }), `update ${key}`).toBe(false);
    }
    expect(createAccepts({ ...CREATE, expected_updated_at: AT })).toBe(false);
  });

  it("TC-API-ADM-CNT-011-001 an update with no edit field, without expected_updated_at, or with a field that is null or not a string is refused; a create needs both fields", () => {
    expect(updateAccepts({ expected_updated_at: AT })).toBe(false);
    expect(updateAccepts({ title: TITLE })).toBe(false);
    expect(updateAccepts({})).toBe(false);
    for (const value of [null, 1, true, ["a"], { a: 1 }]) {
      expect(updateAccepts({ title: value, expected_updated_at: AT }), `title ${value}`).toBe(
        false,
      );
      expect(updateAccepts({ body: value, expected_updated_at: AT }), `body ${value}`).toBe(false);
      expect(createAccepts({ title: value, body: BODY }), `create title ${value}`).toBe(false);
      expect(createAccepts({ title: TITLE, body: value }), `create body ${value}`).toBe(false);
    }
    expect(createAccepts({ title: TITLE })).toBe(false);
    expect(createAccepts({ body: BODY })).toBe(false);
    for (const value of [null, AT.replace(".456", ""), "2026-12-02T00:00:01.456+00:00", "", 1])
      expect(updateAccepts({ title: TITLE, expected_updated_at: value }), String(value)).toBe(
        false,
      );
  });

  it("TC-API-ADM-CNT-011-001 title is 1 to 200 and body 1 to 10000 Unicode code points after trim; a surrogate pair is one code point; the trimmed value is the output and nothing is cut", () => {
    for (const [field, max] of [
      ["title", 200],
      ["body", 10000],
    ] as const) {
      const create = (value: string) => createAccepts({ ...CREATE, [field]: value });
      const update = (value: string) => updateAccepts({ [field]: value, expected_updated_at: AT });
      for (const accepts of [create, update]) {
        expect(accepts(""), `${field} empty`).toBe(false);
        expect(accepts("   \n\t "), `${field} blank`).toBe(false);
        expect(accepts("a"), `${field} 1`).toBe(true);
        expect(accepts("a".repeat(max)), `${field} max`).toBe(true);
        expect(accepts("a".repeat(max + 1)), `${field} max + 1`).toBe(false);
        expect(accepts("\u{1f600}".repeat(max)), `${field} astral max`).toBe(true);
        expect(accepts("\u{1f600}".repeat(max + 1)), `${field} astral max + 1`).toBe(false);
        expect(accepts(`  ${"a".repeat(max)}  `), `${field} padded max`).toBe(true);
        expect(accepts("\ud800"), `${field} lone high surrogate`).toBe(false);
        expect(accepts("a\udc00b"), `${field} lone low surrogate`).toBe(false);
      }
      expect(output(createSchema(), { ...CREATE, [field]: `　\n value \t ` })[field]).toBe("value");
      expect(output(updateSchema(), { [field]: "  value  ", expected_updated_at: AT })[field]).toBe(
        "value",
      );
    }
  });

  it("TC-API-ADM-CNT-011-001 a title holds no control character; a body holds U+000A and no other control character", () => {
    const controls = ["\u0000", "\u0001", "\t", "\r", "\u001f", "\u007f", "\u0085", "\u009f"];
    for (const control of controls) {
      expect(createAccepts({ ...CREATE, title: `a${control}b` }), JSON.stringify(control)).toBe(
        false,
      );
      expect(createAccepts({ ...CREATE, body: `a${control}b` }), JSON.stringify(control)).toBe(
        false,
      );
      expect(updateAccepts({ title: `a${control}b`, expected_updated_at: AT })).toBe(false);
      expect(updateAccepts({ body: `a${control}b`, expected_updated_at: AT })).toBe(false);
    }
    expect(createAccepts({ ...CREATE, title: "a\nb" })).toBe(false);
    expect(createAccepts({ ...CREATE, body: "a\nb\n\nc" })).toBe(true);
    expect(createAccepts({ ...CREATE, body: "a\r\nb" })).toBe(false);
  });
});

describe("TC-API-ADM-CNT-011-002 the route registry holds the two Announcement mutations (API-RLC-007, SPEC-110 §56.1, DEV-RLM-005)", () => {
  it("TC-API-ADM-CNT-011-002 POST /api/v1/admin/announcements is API-ADM-CNT-011 in admin_mutation with no resource reference; PATCH .../:announcement_ref is API-ADM-CNT-012 with announcement_ref; each is registered once", () => {
    expect(ROUTES.filter((route) => route.operationId === "API-ADM-CNT-011")).toEqual([
      {
        method: "POST",
        path: LIST,
        operationId: "API-ADM-CNT-011",
        rateLimitClass: "admin_mutation",
        // API-RLC-007 "なし" is declared as an empty list: assertRouteRegistry refuses an admin_mutation route without one.
        resourceReferences: [],
      },
    ]);
    expect(ROUTES.filter((route) => route.operationId === "API-ADM-CNT-012")).toEqual([
      {
        method: "PATCH",
        path: DETAIL,
        operationId: "API-ADM-CNT-012",
        rateLimitClass: "admin_mutation",
        resourceReferences: ["announcement_ref"],
      },
    ]);
  });

  it("TC-API-ADM-CNT-011-002 classifyRequest gives each method its Operation, no DELETE is registered, assertRouteRegistry accepts ROUTES and both templates are logged http_route values", () => {
    expect(classifyRequest("POST", LIST)).toEqual({
      classId: "admin_mutation",
      operationId: "API-ADM-CNT-011",
    });
    expect(classifyRequest("PATCH", `${LIST}/${ANNOUNCEMENT_REF}`)).toEqual({
      classId: "admin_mutation",
      operationId: "API-ADM-CNT-012",
    });
    expect(classifyRequest("DELETE", LIST)).toBeUndefined();
    expect(classifyRequest("DELETE", `${LIST}/${ANNOUNCEMENT_REF}`)).toBeUndefined();
    expect(() => assertRouteRegistry(ROUTES)).not.toThrow();
    expect(LOGGED_ROUTE_TEMPLATES.has(LIST)).toBe(true);
    expect(LOGGED_ROUTE_TEMPLATES.has(DETAIL)).toBe(true);
  });
});
