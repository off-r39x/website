import * as contract from "@off-r39x/api-contract";
import { normalizeSaleName } from "@off-r39x/domain";
import { assertRouteRegistry } from "@off-r39x/security";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { classifyRequest, LOGGED_ROUTE_TEMPLATES, ROUTES } from "../../apps/api/src/api/routes.ts";

// PR-L2-6 C1 (G1): the request schemas and the route registry entries of API-ADM-ENT-SALES-001 (GET /api/v1/admin/entry-offerings),
// API-ADM-ENT-SALES-002 (GET .../{offering_ref}) and API-ADM-ENT-SALES-003 (PATCH .../{offering_ref}), SPEC-110 §48.1 (Body
// types, Zod, UCR-110-028), §48.3.11, §9 publicRefInput, §10 isoUtc, §56.1, SPEC-030 BR-SAL-003 / 010 / 011 (UCR-030-005 / 006) and
// SPEC-170 TST-API-001 / TST-API-002. Written before they exist (@off-r39x/api-contract has no entryOfferingUpdateRequestSchema and
// ROUTES has no entry-offerings route), so every case fails until PR-L2-6 C4. The schemas are read from the package namespace by name
// (the names are this file's declaration, C4 follows them), so the file compiles before the exports exist; a missing export is a
// failure that names it. Dates are isoUtc only (YYYY-MM-DDTHH:mm:ss.sssZ, plan v1.1). Synthetic values only; no clock, network or DB.

const exported = contract as unknown as Record<string, unknown>;
const schemaOf = (name: string): z.ZodType => {
  const schema = exported[name];
  if (schema === undefined) throw new Error(`@off-r39x/api-contract does not export ${name} yet`);
  return schema as z.ZodType;
};
const query = () => schemaOf("entryOfferingListQuerySchema");
const body = () => schemaOf("entryOfferingUpdateRequestSchema");
const refParam = () => schemaOf("entryOfferingRefParamSchema");

const ref = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const NIL_UUID = "00000000-0000-0000-0000-000000000000";
const MAX_UUID = "ffffffff-ffff-ffff-ffff-ffffffffffff";
const PATH = "/api/v1/admin/entry-offerings";
const DETAIL = `${PATH}/:offering_ref`;
const T1 = "2026-12-10T00:00:00.000Z";
const T2 = "2026-12-20T00:00:00.000Z";
const ok = (value: unknown) => body().safeParse(value).success;

describe("TC-API-ADM-READ-001-002 entryOfferingListQuerySchema is the SPEC-110 §48.3.11 allowlist (API-ADM-READ-001, API-ADM-READ-003, API-QRY-001, API-QRY-004)", () => {
  it("TC-API-ADM-READ-001-002 an empty query is { limit: 30 }, sale_control_state is ENABLED or SUSPENDED, and a string limit from 1 to 100 is coerced", () => {
    expect(query().parse({})).toEqual({ limit: 30 });
    expect(query().parse({ sale_control_state: "ENABLED", limit: "100" })).toEqual({
      sale_control_state: "ENABLED",
      limit: 100,
    });
    expect(query().parse({ sale_control_state: "SUSPENDED" })).toMatchObject({
      sale_control_state: "SUSPENDED",
    });
    for (const value of ["enabled", "ACTIVE", "", "ENABLED,SUSPENDED"])
      expect(query().safeParse({ sale_control_state: value }).success, value).toBe(false);
    for (const limit of ["0", "101", "-1", "1.5", "abc", ""])
      expect(query().safeParse({ limit }).success, `limit=${limit}`).toBe(false);
  });

  it("TC-API-ADM-READ-001-002 the cursor is 1 to 512 characters; the sort, offset, a column, an Event selector and any other key are refused", () => {
    expect(query().safeParse({ cursor: "" }).success).toBe(false);
    expect(query().safeParse({ cursor: "a".repeat(513) }).success).toBe(false);
    expect(query().safeParse({ cursor: "a".repeat(512) }).success).toBe(true);
    for (const key of [
      "sort",
      "order_by",
      "offset",
      "page",
      "name",
      "event_ref",
      "event_id",
      "currency",
    ])
      expect(query().safeParse({ [key]: "x" }).success, key).toBe(false);
  });
});

describe("TC-API-ADM-ENT-SALES-003-001 entryOfferingUpdateRequestSchema is a strict body that has an edit field (SPEC-110 §48.1 Zod and Body types, SEC-API-012, TST-API-002)", () => {
  it("TC-API-ADM-ENT-SALES-003-001 every allowlisted field parses to itself (name trimmed) and is optional; expected_updated_at rides along", () => {
    const full = {
      name: "合成 入場券",
      description: "合成の説明",
      unit_amount: 3000,
      currency: "JPY",
      sales_starts_at: T1,
      sales_ends_at: T2,
      sale_control_state: "SUSPENDED",
      sales_capacity: 50,
      purchase_limit: 4,
      checkin_opens_at: T2,
      checkin_closes_at: "2026-12-20T09:00:00.000Z",
      expected_updated_at: "2026-12-05T01:02:03.456Z",
    };
    expect(body().parse(full)).toEqual(full);
    for (const [key, value] of Object.entries(full))
      if (key !== "expected_updated_at")
        expect(body().parse({ [key]: value }), key).toEqual({ [key]: value });
    expect(body().parse({ name: "  合成  ", expected_updated_at: T1 })).toEqual({
      name: "合成",
      expected_updated_at: T1,
    });
  });

  it("TC-API-ADM-ENT-SALES-003-001 held_quantity, committed_quantity, an Event or Internal ID, the reference, the price object and a timestamp the server owns are refused whatever the value, alone or with a valid field (BR-SAL-008, SEC-API-012)", () => {
    for (const [key, value] of [
      ["held_quantity", 0],
      ["committed_quantity", 0],
      ["held_quantity", 3],
      ["event_id", "1"],
      ["event_ref", ref(1)],
      ["id", "1"],
      ["offering_ref", ref(0x6a1)],
      ["unit_price", { amount: "1", currency: "JPY" }],
      ["created_at", T1],
      ["updated_at", T1],
      ["role", "ADMINISTRATOR"],
      ["capability", "entry_sales.manage"],
      ["foo", 1],
      ["", "x"],
    ] as const) {
      expect(ok({ [key]: value }), `${key} alone`).toBe(false);
      expect(ok({ name: "合成", [key]: value }), `${key} with name`).toBe(false);
    }
  });

  it("TC-API-ADM-ENT-SALES-003-001 an empty body and a body of expected_updated_at only are refused (no edit field); an array, null and a scalar are refused", () => {
    expect(ok({})).toBe(false);
    expect(ok({ expected_updated_at: T1 })).toBe(false);
    for (const value of [[], [{ name: "x" }], null, "x", 1, true, undefined])
      expect(ok(value), JSON.stringify(value)).toBe(false);
  });

  it("TC-API-ADM-ENT-SALES-003-001 offeringRefParam is a canonical UUID of any case, lower-cased; nil, max, a non-UUID and a padded value are refused (SPEC-110 §9 publicRefInput)", () => {
    expect(refParam().parse(ref(0x6a1))).toBe(ref(0x6a1));
    expect(refParam().parse(ref(0x6a1).toUpperCase())).toBe(ref(0x6a1));
    for (const value of [
      NIL_UUID,
      MAX_UUID,
      "not-a-uuid",
      "",
      `${ref(1)} `,
      ref(1).replaceAll("-", ""),
    ])
      expect(refParam().safeParse(value).success, JSON.stringify(value)).toBe(false);
  });
});

describe("TC-API-ADM-ENT-SALES-003-002 the type and range of each field (SPEC-110 §48.1 Body types, UCR-110-028, SPEC-110 §10 isoUtc)", () => {
  it("TC-API-ADM-ENT-SALES-003-002 unit_amount is a JSON integer 0..99,999,999: 100,000,000, -1, 1.5, a string and null are refused", () => {
    expect(ok({ unit_amount: 0 })).toBe(true);
    expect(ok({ unit_amount: 99_999_999 })).toBe(true);
    for (const value of [100_000_000, -1, 1.5, "100", "", null, true, [1], 1e9])
      expect(ok({ unit_amount: value }), JSON.stringify(value)).toBe(false);
  });

  it("TC-API-ADM-ENT-SALES-003-002 sales_capacity is 0..2,147,483,647 and purchase_limit is 1..2,147,483,647 (integers, not null)", () => {
    expect(ok({ sales_capacity: 0 })).toBe(true);
    expect(ok({ sales_capacity: 2_147_483_647 })).toBe(true);
    expect(ok({ purchase_limit: 1 })).toBe(true);
    expect(ok({ purchase_limit: 2_147_483_647 })).toBe(true);
    for (const value of [-1, 2_147_483_648, 1.5, "5", null])
      expect(ok({ sales_capacity: value }), `capacity ${JSON.stringify(value)}`).toBe(false);
    for (const value of [0, -1, 2_147_483_648, 1.5, "5", null])
      expect(ok({ purchase_limit: value }), `limit ${JSON.stringify(value)}`).toBe(false);
  });

  it("TC-API-ADM-ENT-SALES-003-002 currency is three upper-case letters: JPY and USD pass; jpy, JP, JPYY, a digit and null are refused", () => {
    expect(ok({ currency: "JPY" })).toBe(true);
    expect(ok({ currency: "USD" })).toBe(true);
    for (const value of ["jpy", "Jpy", "JP", "JPYY", "J1Y", " JPY", "", null])
      expect(ok({ currency: value }), JSON.stringify(value)).toBe(false);
  });

  it("TC-API-ADM-ENT-SALES-003-002 sale_control_state is ENABLED or SUSPENDED and nothing else", () => {
    expect(ok({ sale_control_state: "ENABLED" })).toBe(true);
    expect(ok({ sale_control_state: "SUSPENDED" })).toBe(true);
    for (const value of ["enabled", "DISABLED", "PUBLIC", "", null, 1])
      expect(ok({ sale_control_state: value }), JSON.stringify(value)).toBe(false);
  });

  it("TC-API-ADM-ENT-SALES-003-002 every instant is isoUtc with exactly three fractional digits and Z: whole seconds, one, two and four digits, an offset, a space, a date only and a non-string are refused, for the sales, the check-in and the expected_updated_at fields", () => {
    for (const field of [
      "sales_starts_at",
      "sales_ends_at",
      "checkin_opens_at",
      "checkin_closes_at",
      "expected_updated_at",
    ]) {
      const extra = field === "expected_updated_at" ? { name: "合成" } : {};
      expect(ok({ ...extra, [field]: "2026-12-10T00:00:00.000Z" }), field).toBe(true);
      for (const value of [
        "2026-12-10T00:00:00Z",
        "2026-12-10T00:00:00.0Z",
        "2026-12-10T00:00:00.00Z",
        "2026-12-10T00:00:00.0000Z",
        "2026-12-10T00:00:00.000+09:00",
        "2026-12-10T09:00:00.000+09:00",
        "2026-12-10 00:00:00.000Z",
        "2026-12-10",
        "2026-02-30T00:00:00.000Z",
        "2026-12-10T24:00:00.000Z",
        "",
        20261210,
      ])
        expect(ok({ ...extra, [field]: value }), `${field} ${JSON.stringify(value)}`).toBe(false);
    }
  });

  it("TC-API-ADM-ENT-SALES-003-002 the year of every instant is 0001 to 9999 (UCR-110-028): year 0000 is refused, and 0001-01-01 and the end of 9999 are accepted, for the sales, the check-in and the expected_updated_at fields", () => {
    for (const field of [
      "sales_starts_at",
      "sales_ends_at",
      "checkin_opens_at",
      "checkin_closes_at",
      "expected_updated_at",
    ]) {
      const extra = field === "expected_updated_at" ? { name: "合成" } : {};
      for (const value of [
        "0000-12-10T00:00:00.000Z",
        "0000-01-01T00:00:00.000Z",
        "0000-12-31T23:59:59.999Z",
      ])
        expect(ok({ ...extra, [field]: value }), `${field} ${value}`).toBe(false);
      for (const value of ["0001-01-01T00:00:00.000Z", "9999-12-31T23:59:59.999Z"])
        expect(ok({ ...extra, [field]: value }), `${field} ${value}`).toBe(true);
    }
  });

  it("TC-API-ADM-ENT-SALES-003-002 null is refused for name, unit_amount, currency, sales_*, sale_control_state, sales_capacity, purchase_limit and expected_updated_at, and accepted for description, checkin_opens_at and checkin_closes_at (null clears the value)", () => {
    for (const field of [
      "name",
      "unit_amount",
      "currency",
      "sales_starts_at",
      "sales_ends_at",
      "sale_control_state",
      "sales_capacity",
      "purchase_limit",
    ])
      expect(ok({ [field]: null }), field).toBe(false);
    expect(ok({ name: "合成", expected_updated_at: null })).toBe(false);
    for (const field of ["description", "checkin_opens_at", "checkin_closes_at"])
      expect(body().parse({ [field]: null }), field).toEqual({ [field]: null });
  });

  it("TC-API-ADM-ENT-SALES-003-002 description is not trimmed; a lone surrogate and U+0000 are refused; a surrogate pair, a newline and an empty string are kept", () => {
    expect(body().parse({ description: "  合成  " })).toEqual({ description: "  合成  " });
    expect(body().parse({ description: "" })).toEqual({ description: "" });
    expect(body().parse({ description: "a\nb" })).toEqual({ description: "a\nb" });
    expect(body().parse({ description: "😀" })).toEqual({ description: "😀" });
    for (const value of ["a\u0000b", "\ud800", "x\udc00y", 1, ["a"]])
      expect(ok({ description: value }), JSON.stringify(value)).toBe(false);
  });
});

describe("TC-API-ADM-ENT-SALES-003-003 the period is judged by Zod only when both fields are in the body (SPEC-110 §48.1 Zod, BR-SAL-003, UCR-110-028)", () => {
  it("TC-API-ADM-ENT-SALES-003-003 sales_starts_at must be before sales_ends_at when both are present: equal and reversed are refused, one millisecond earlier passes", () => {
    expect(ok({ sales_starts_at: T1, sales_ends_at: T2 })).toBe(true);
    expect(
      ok({
        sales_starts_at: "2026-12-10T00:00:00.000Z",
        sales_ends_at: "2026-12-10T00:00:00.001Z",
      }),
    ).toBe(true);
    expect(ok({ sales_starts_at: T1, sales_ends_at: T1 })).toBe(false);
    expect(ok({ sales_starts_at: T2, sales_ends_at: T1 })).toBe(false);
  });

  it("TC-API-ADM-ENT-SALES-003-003 checkin_opens_at must be before checkin_closes_at when both are non-null; a null on either side is not compared", () => {
    expect(ok({ checkin_opens_at: T1, checkin_closes_at: T2 })).toBe(true);
    expect(ok({ checkin_opens_at: T1, checkin_closes_at: T1 })).toBe(false);
    expect(ok({ checkin_opens_at: T2, checkin_closes_at: T1 })).toBe(false);
    expect(ok({ checkin_opens_at: T2, checkin_closes_at: null })).toBe(true);
    expect(ok({ checkin_opens_at: null, checkin_closes_at: T1 })).toBe(true);
    expect(ok({ checkin_opens_at: null, checkin_closes_at: null })).toBe(true);
  });

  it("TC-API-ADM-ENT-SALES-003-003 a body with only one end of a period passes Zod whatever the instant is (the current row decides, 422 in the transaction)", () => {
    expect(ok({ sales_starts_at: "2099-01-01T00:00:00.000Z" })).toBe(true);
    expect(ok({ sales_ends_at: "2000-01-01T00:00:00.000Z" })).toBe(true);
    expect(ok({ checkin_opens_at: "2099-01-01T00:00:00.000Z" })).toBe(true);
    expect(ok({ checkin_closes_at: "2000-01-01T00:00:00.000Z" })).toBe(true);
  });
});

describe("TC-BR-SAL-010-101 the name of API-ADM-ENT-SALES-003 is trimmed and then judged by BR-SAL-010 (SPEC-030 BR-SAL-010, UCR-030-005, SPEC-100 DB-SAL-003)", () => {
  // The 25 code points ECMAScript String.prototype.trim() removes.
  const TRIMMED = [
    "\u0009",
    "\u000a",
    "\u000b",
    "\u000c",
    "\u000d",
    "\u0020",
    "\u00a0",
    "\u1680",
    "\u2000",
    "\u2001",
    "\u2002",
    "\u2003",
    "\u2004",
    "\u2005",
    "\u2006",
    "\u2007",
    "\u2008",
    "\u2009",
    "\u200a",
    "\u2028",
    "\u2029",
    "\u202f",
    "\u205f",
    "\u3000",
    "\ufeff",
  ];
  it("TC-BR-SAL-010-101 the parsed name is the trimmed value, for each of the 25 trimmed code points on both sides; 200 code points (with a surrogate pair) pass", () => {
    expect(TRIMMED).toHaveLength(25);
    for (const space of TRIMMED)
      expect(body().parse({ name: `${space}合成${space}` }), JSON.stringify(space)).toEqual({
        name: "合成",
      });
    expect(ok({ name: "a".repeat(200) })).toBe(true);
    expect(ok({ name: `${"😀".repeat(100)}${"a".repeat(100)}` })).toBe(true);
  });

  it("TC-BR-SAL-010-101 an empty or white-space-only name, null, 201 code points, a Cc inside (U+0000, U+0085, a tab), a lone surrogate and a non-string are refused, never repaired", () => {
    for (const value of [
      "",
      "   ",
      ...TRIMMED,
      null,
      "a".repeat(201),
      `${"😀".repeat(100)}${"a".repeat(101)}`,
      "a\u0000b",
      "a\u0085b",
      "a\tb",
      "a\u007fb",
      "\ud800",
      "ab\udc00",
      1,
      ["a"],
    ])
      expect(ok({ name: value }), JSON.stringify(value)).toBe(false);
  });

  it("TC-BR-SAL-010-101 the request schema and the domain normalizeSaleName agree on every value of this set (api-contract keeps its own copy of the rule and does not import the domain, so a divergence must fail here): the same accept / refuse and, when accepted, the same trimmed name", () => {
    const values = [
      "",
      "   ",
      ...TRIMMED,
      ...TRIMMED.map((space) => `${space}合成${space}`),
      "合成",
      " 合成 ",
      "a".repeat(200),
      "a".repeat(201),
      `${"😀".repeat(100)}${"a".repeat(100)}`,
      `${"😀".repeat(100)}${"a".repeat(101)}`,
      "a\u0000b",
      "a\u0085b",
      "a\tb",
      "a\u007fb",
      "\ud800",
      "ab\udc00",
      " \ud800 ",
      "a\u200bb",
    ];
    for (const value of values) {
      const parsed = body().safeParse({ name: value });
      const normalized = normalizeSaleName(value);
      expect(parsed.success, JSON.stringify(value)).toBe(normalized !== null);
      if (parsed.success)
        expect((parsed.data as { name: string }).name, JSON.stringify(value)).toBe(normalized);
    }
  });
});

describe("TC-BR-SAL-011-101 the unit_amount of API-ADM-ENT-SALES-003 is within 0..99,999,999 and is never cut (SPEC-030 BR-SAL-011, UCR-030-006, SPEC-100 DB-MNY-003)", () => {
  it("TC-BR-SAL-011-101 99,999,999 passes and is returned as it is; 100,000,000 and a larger value are refused (no clamp)", () => {
    expect(body().parse({ unit_amount: 99_999_999 })).toEqual({ unit_amount: 99_999_999 });
    expect(ok({ unit_amount: 100_000_000 })).toBe(false);
    expect(ok({ unit_amount: Number.MAX_SAFE_INTEGER })).toBe(false);
  });
});

describe("TC-API-001-302 the route registry holds API-ADM-ENT-SALES-001 / 002 / 003 (SPEC-110 §56.1, API-RLC-001, API-RLC-007, SEC-ABU-029, DEV-RLM-005, TST-API-001)", () => {
  it("TC-API-001-302 ROUTES has GET list and GET detail in class self_read and PATCH detail in class admin_mutation with the Stage 3 reference offering_ref, each once", () => {
    expect(ROUTES.filter((route) => route.path === PATH)).toEqual([
      {
        method: "GET",
        path: PATH,
        operationId: "API-ADM-ENT-SALES-001",
        rateLimitClass: "self_read",
      },
    ]);
    expect(ROUTES.filter((route) => route.path === DETAIL)).toEqual([
      {
        method: "GET",
        path: DETAIL,
        operationId: "API-ADM-ENT-SALES-002",
        rateLimitClass: "self_read",
      },
      {
        method: "PATCH",
        path: DETAIL,
        operationId: "API-ADM-ENT-SALES-003",
        rateLimitClass: "admin_mutation",
        resourceReferences: ["offering_ref"],
      },
    ]);
    for (const id of ["001", "002", "003"])
      expect(
        ROUTES.filter((route) => route.operationId === `API-ADM-ENT-SALES-${id}`),
      ).toHaveLength(1);
  });

  it("TC-API-001-302 classifyRequest gives each method and path its class and Operation, and only that method: POST and DELETE of the detail, PUT, PATCH of the list and a trailing slash are unclassified; no admin Karaoke or Goods sales route is registered by this change", () => {
    expect(classifyRequest("GET", PATH)).toEqual({
      classId: "self_read",
      operationId: "API-ADM-ENT-SALES-001",
    });
    expect(classifyRequest("GET", `${PATH}/${ref(1)}`)).toEqual({
      classId: "self_read",
      operationId: "API-ADM-ENT-SALES-002",
    });
    expect(classifyRequest("PATCH", `${PATH}/${ref(1)}`)).toEqual({
      classId: "admin_mutation",
      operationId: "API-ADM-ENT-SALES-003",
    });
    for (const method of ["POST", "PUT", "DELETE"]) {
      expect(classifyRequest(method, `${PATH}/${ref(1)}`), method).toBeUndefined();
      expect(classifyRequest(method, PATH), method).toBeUndefined();
    }
    expect(classifyRequest("PATCH", PATH)).toBeUndefined();
    expect(classifyRequest("PATCH", `${PATH}/`)).toBeUndefined();
    expect(classifyRequest("PATCH", `${PATH}/${ref(1)}/x`)).toBeUndefined();
    // Revised: only the admin paths. The public GET /api/v1/public/karaoke/sales (API-PUB-006, UCR-110-029, PR-GK-5) is a route
    // of the specification and is not an admin sales setting route.
    expect(
      ROUTES.some((route) => /^\/api\/v1\/admin\/(karaoke\/sales|goods)/.test(route.path)),
    ).toBe(false);
  });

  it("TC-API-001-302 assertRouteRegistry accepts the base ROUTES (class, Stage 3 reference and uniqueness match SPEC-110 §56.1 and API-RLC-006 / 007), and both templates are logged http_route values", () => {
    expect(() => assertRouteRegistry(ROUTES)).not.toThrow();
    expect(LOGGED_ROUTE_TEMPLATES.has(PATH)).toBe(true);
    expect(LOGGED_ROUTE_TEMPLATES.has(DETAIL)).toBe(true);
  });
});
