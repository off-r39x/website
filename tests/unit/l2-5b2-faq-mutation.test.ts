import type { AppType, adminFaqDetailSchema } from "@off-r39x/api-contract";
import * as contract from "@off-r39x/api-contract";
import { assertRouteRegistry } from "@off-r39x/security";
import { hc, type InferRequestType, type InferResponseType } from "hono/client";
import { describe, expect, expectTypeOf, it } from "vitest";
import type { z } from "zod";
import { classifyRequest, LOGGED_ROUTE_TEMPLATES, ROUTES } from "../../apps/api/src/api/routes.ts";

// PR-L2-5b-2 C1 (TC-API-ADM-CNT-005-001 and TC-API-ADM-CNT-005-002, G1): the request schemas, the route registry entries and
// the Browser RPC types of API-ADM-CNT-005 (POST /api/v1/admin/faqs) and API-ADM-CNT-006 (PATCH /api/v1/admin/faqs/{faq_ref}),
// SPEC-110 §46, §46.1 items 2 and 7, §10, §56.1, DEV-API-002. Written before they exist (packages/api-contract has no
// adminFaqCreateRequestSchema / adminFaqUpdateRequestSchema and ROUTES has no FAQ mutation), so every case fails until the
// implementation. The schemas are read from the package namespace by name, so this file runs before the exports exist; the
// types of the client are checked by `pnpm typecheck` of the tests workspace. Synthetic values only.

const exported = contract as unknown as Record<string, unknown>;
const schemaOf = (name: string): z.ZodType => {
  const schema = exported[name];
  if (schema === undefined) throw new Error(`@off-r39x/api-contract does not export ${name} yet`);
  return schema as z.ZodType;
};
const createSchema = () => schemaOf("adminFaqCreateRequestSchema");
const updateSchema = () => schemaOf("adminFaqUpdateRequestSchema");

const AT = "2026-12-02T00:00:01.456Z";
const CREATE = { question: "合成の質問", answer: "合成の回答\nsecond line" };
const EDIT = { question: "合成の質問", expected_updated_at: AT };
const createAccepts = (value: unknown) => createSchema().safeParse(value).success;
const updateAccepts = (value: unknown) => updateSchema().safeParse(value).success;
const output = (schema: z.ZodType, value: unknown) =>
  schema.parse(value) as Record<string, unknown>;

const LIST = "/api/v1/admin/faqs";
const DETAIL = "/api/v1/admin/faqs/:faq_ref";
const FAQ_REF = "00000000-0000-4000-8000-000000000a01";

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

// Never invoked.
function typeOnly(): void {
  const client = hc<AppType>("http://api.example.test");
  const faqs = client.api.v1.admin.faqs;

  expectTypeOf(faqs.$post).toBeFunction();
  expectTypeOf(faqs[":faq_ref"].$patch).toBeFunction();

  expectTypeOf<InferRequestType<typeof faqs.$post>["json"]>().toEqualTypeOf<{
    question: string;
    answer: string;
  }>();
  expectTypeOf<InferRequestType<(typeof faqs)[":faq_ref"]["$patch"]>["param"]>().toEqualTypeOf<{
    faq_ref: string;
  }>();
  expectTypeOf<keyof InferRequestType<(typeof faqs)[":faq_ref"]["$patch"]>["json"]>().toEqualTypeOf<
    "expected_updated_at" | "question" | "answer" | "sort_order"
  >();
  type Envelope = { data: z.infer<typeof adminFaqDetailSchema>; meta: { request_id: string } };
  const created: Same<InferResponseType<typeof faqs.$post, 201>, Envelope> = true;
  const updated: Same<InferResponseType<(typeof faqs)[":faq_ref"]["$patch"], 200>, Envelope> = true;
  void [created, updated];
}

describe("TC-API-ADM-CNT-005-001 the create and update bodies are strict, need at least one edit field and expected_updated_at for an update, and follow the question / answer / sort_order rules (API-ADM-CNT-005, API-ADM-CNT-006, SPEC-110 §46.1 items 2 and 7, SEC-API-012)", () => {
  it("TC-API-ADM-CNT-005-001 a create takes question and answer only; an update takes any of question, answer, sort_order and expected_updated_at", () => {
    expect(output(createSchema(), CREATE)).toEqual(CREATE);
    expect(output(updateSchema(), EDIT)).toEqual(EDIT);
    for (const body of [
      { answer: "a", expected_updated_at: AT },
      { sort_order: 3, expected_updated_at: AT },
      { ...CREATE, sort_order: 0, expected_updated_at: AT },
      // Year 0000 is a canonical instant (the answer is 409, not 400).
      { sort_order: 1, expected_updated_at: "0000-01-01T00:00:00.000Z" },
    ])
      expect(output(updateSchema(), body)).toEqual(body);
  });

  it("TC-API-ADM-CNT-005-001 state, published_at, event_id, faq_ref, updated_at and any unknown key are refused in both bodies; a create has no sort_order and no expected_updated_at", () => {
    const fields: [string, unknown][] = [
      ["state", "PUBLISHED"],
      ["published_at", AT],
      ["event_id", "1"],
      ["event_ref", FAQ_REF],
      ["faq_ref", FAQ_REF],
      ["updated_at", AT],
      ["created_at", AT],
      ["id", 1],
      ["foo", "bar"],
    ];
    for (const [key, value] of fields) {
      expect(createAccepts({ ...CREATE, [key]: value }), `create ${key}`).toBe(false);
      expect(updateAccepts({ ...EDIT, [key]: value }), `update ${key}`).toBe(false);
    }
    expect(createAccepts({ ...CREATE, sort_order: 0 })).toBe(false);
    expect(createAccepts({ ...CREATE, expected_updated_at: AT })).toBe(false);
  });

  it("TC-API-ADM-CNT-005-001 no edit field, no expected_updated_at, a null or non-string field, or a non-canonical instant is refused; a create needs both fields", () => {
    expect(updateAccepts({ expected_updated_at: AT })).toBe(false);
    expect(updateAccepts({ question: "q" })).toBe(false);
    expect(updateAccepts({})).toBe(false);
    for (const value of [null, 1, true, ["a"], { a: 1 }]) {
      for (const field of ["question", "answer"]) {
        expect(updateAccepts({ [field]: value, expected_updated_at: AT }), `${field}`).toBe(false);
        expect(createAccepts({ ...CREATE, [field]: value }), `create ${field}`).toBe(false);
      }
    }
    expect(createAccepts({ question: "q" })).toBe(false);
    expect(createAccepts({ answer: "a" })).toBe(false);
    for (const value of [null, AT.replace(".456", ""), "2026-12-02T00:00:01.456+00:00", "", 1])
      expect(updateAccepts({ question: "q", expected_updated_at: value }), String(value)).toBe(
        false,
      );
  });

  it("TC-API-ADM-CNT-005-001 sort_order is an integer from 0 to 2147483647", () => {
    for (const value of [0, 1, 2147483647])
      expect(updateAccepts({ sort_order: value, expected_updated_at: AT }), `${value}`).toBe(true);
    for (const value of [-1, 2147483648, 1.5, "1", null, true])
      expect(updateAccepts({ sort_order: value, expected_updated_at: AT }), `${value}`).toBe(false);
  });

  it("TC-API-ADM-CNT-005-001 question is 1 to 200 and answer 1 to 5000 Unicode code points after trim; a surrogate pair is one code point; the trimmed value is the output and nothing is cut", () => {
    for (const [field, max] of [
      ["question", 200],
      ["answer", 5000],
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

  it("TC-API-ADM-CNT-005-001 a question holds no control character; an answer holds U+000A and no other control character", () => {
    const controls = ["\u0000", "\u0001", "\t", "\r", "\u001f", "\u007f", "\u0085", "\u009f"];
    for (const control of controls)
      for (const field of ["question", "answer"]) {
        expect(createAccepts({ ...CREATE, [field]: `a${control}b` }), field).toBe(false);
        expect(updateAccepts({ [field]: `a${control}b`, expected_updated_at: AT }), field).toBe(
          false,
        );
      }
    expect(createAccepts({ ...CREATE, question: "a\nb" })).toBe(false);
    expect(createAccepts({ ...CREATE, answer: "a\nb\n\nc" })).toBe(true);
    expect(createAccepts({ ...CREATE, answer: "a\r\nb" })).toBe(false);
  });
});

describe("TC-API-ADM-CNT-005-002 the route registry and the Browser RPC type hold the two FAQ mutations (API-RLC-007, SPEC-110 §56.1, DEV-API-002)", () => {
  it("TC-API-ADM-CNT-005-002 POST /api/v1/admin/faqs is API-ADM-CNT-005 in admin_mutation with no resource reference; PATCH .../:faq_ref is API-ADM-CNT-006 with faq_ref; each is registered once", () => {
    expect(typeof typeOnly).toBe("function");
    expect(ROUTES.filter((route) => route.operationId === "API-ADM-CNT-005")).toEqual([
      {
        method: "POST",
        path: LIST,
        operationId: "API-ADM-CNT-005",
        rateLimitClass: "admin_mutation",
        // API-RLC-007 "なし" is declared as an empty list: assertRouteRegistry refuses an admin_mutation route without one.
        resourceReferences: [],
      },
    ]);
    expect(ROUTES.filter((route) => route.operationId === "API-ADM-CNT-006")).toEqual([
      {
        method: "PATCH",
        path: DETAIL,
        operationId: "API-ADM-CNT-006",
        rateLimitClass: "admin_mutation",
        resourceReferences: ["faq_ref"],
      },
    ]);
  });

  it("TC-API-ADM-CNT-005-002 classifyRequest gives each method its Operation, no DELETE is registered, assertRouteRegistry accepts ROUTES and both templates are logged http_route values", () => {
    expect(classifyRequest("POST", LIST)).toEqual({
      classId: "admin_mutation",
      operationId: "API-ADM-CNT-005",
    });
    expect(classifyRequest("PATCH", `${LIST}/${FAQ_REF}`)).toEqual({
      classId: "admin_mutation",
      operationId: "API-ADM-CNT-006",
    });
    expect(classifyRequest("DELETE", LIST)).toBeUndefined();
    expect(classifyRequest("DELETE", `${LIST}/${FAQ_REF}`)).toBeUndefined();
    expect(() => assertRouteRegistry(ROUTES)).not.toThrow();
    expect(LOGGED_ROUTE_TEMPLATES.has(LIST)).toBe(true);
    expect(LOGGED_ROUTE_TEMPLATES.has(DETAIL)).toBe(true);
  });
});
