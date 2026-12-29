import * as contract from "@off-r39x/api-contract";
import { describe, expect, it } from "vitest";
import type { z } from "zod";

// PR-L2-5b-1 C1 (TC-API-ADM-CNT-003-001, TC-API-ADM-CNT-004-001, G1): the request and response schemas of the FAQ
// administration reads (SPEC-110 §46, §48.3.9, §9, §10, §41 API-ADM-READ-004 item 1). Static only, synthetic values only.
// The schemas are read through the package root and looked up by name, so that the file compiles before they exist and
// each case fails until PR-L2-5b-1 C4.

const exported = contract as unknown as Record<string, unknown>;
const schema = (name: string): z.ZodType => {
  const found = exported[name];
  if (found === undefined) throw new Error(`@off-r39x/api-contract does not export ${name} yet`);
  return found as z.ZodType;
};
const accepts = (name: string, value: unknown): boolean => schema(name).safeParse(value).success;

const REF = "00000000-0000-4000-8000-000000000a01";
const NIL = "00000000-0000-0000-0000-000000000000";
const MAX = "ffffffff-ffff-ffff-ffff-ffffffffffff";
const AT = "2026-12-01T00:00:00.000Z";

const item = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  faq_ref: REF,
  question: "合成の質問",
  state: "DRAFT",
  sort_order: 0,
  published_at: null,
  updated_at: AT,
  ...overrides,
});
const detail = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  ...item(),
  answer: "合成の回答\n二行目",
  ...overrides,
});
const without = (value: Record<string, unknown>, key: string) => {
  const copy = { ...value };
  delete copy[key];
  return copy;
};

/** The stored values the response schema refuses (SPEC-110 §41 API-ADM-READ-004 item 1). */
const REFUSED: [string, Record<string, unknown>][] = [
  ["updated_at out-of-range", { updated_at: "out-of-range" }],
  ["published_at out-of-range", { state: "ARCHIVED", published_at: "out-of-range" }],
  ["updated_at null", { updated_at: null }],
  ["updated_at with microseconds", { updated_at: "2026-12-01T00:00:00.000000Z" }],
  ["updated_at with an offset", { updated_at: "2026-12-01T09:00:00.000+09:00" }],
  ["published_at infinity", { published_at: "infinity" }],
  ["published_at of an impossible date", { published_at: "2026-02-30T00:00:00.000Z" }],
  ["updated_at year 0000", { updated_at: "0000-01-01T00:00:00.000Z" }],
  ["published_at year 0000", { state: "ARCHIVED", published_at: "0000-12-31T23:59:59.999Z" }],
  ["faq_ref nil", { faq_ref: NIL }],
  ["faq_ref max", { faq_ref: MAX }],
  ["faq_ref upper case", { faq_ref: REF.toUpperCase() }],
  ["faq_ref not a UUID", { faq_ref: "faq-1" }],
  ["sort_order negative", { sort_order: -1 }],
  ["sort_order above int4", { sort_order: 2147483648 }],
  ["sort_order fraction", { sort_order: 1.5 }],
  ["sort_order string", { sort_order: "1" }],
  ["state unknown", { state: "DELETED" }],
  ["state lower case", { state: "draft" }],
  ["PUBLISHED with published_at null", { state: "PUBLISHED", published_at: null }],
  ["question not a string", { question: null }],
];
const ACCEPTED: [string, Record<string, unknown>][] = [
  ["DRAFT with published_at null", {}],
  ["DRAFT that was published before", { published_at: AT }],
  ["PUBLISHED", { state: "PUBLISHED", published_at: AT }],
  ["ARCHIVED with published_at null", { state: "ARCHIVED" }],
  ["ARCHIVED with published_at", { state: "ARCHIVED", published_at: AT }],
  ["sort_order at int4 max", { sort_order: 2147483647 }],
  ["first instant of year 0001", { updated_at: "0001-01-01T00:00:00.000Z" }],
  ["last instant of year 9999", { updated_at: "9999-12-31T23:59:59.999Z" }],
  [
    "published_at first instant of year 0001",
    { state: "PUBLISHED", published_at: "0001-01-01T00:00:00.000Z" },
  ],
  // Length, control characters and surrounding white space are rules of writing (§46.1 item 7), not of reading.
  ["question with surrounding spaces", { question: "  前後の空白 " }],
  ["question with TAB", { question: "a\tb" }],
  ["question of 5001 code points", { question: "あ".repeat(5001) }],
  ["empty question", { question: "" }],
];

describe("TC-API-ADM-CNT-003-001 faqListQuery, the FAQ list item and the list envelope are strict and change no value (API-ADM-CNT-003, API-QRY-001, API-ADM-READ-003, API-ADM-READ-004, SPEC-110 §48.3.9)", () => {
  it("TC-API-ADM-CNT-003-001 (a) the query takes state (three values), limit (1 to 100, default 30) and cursor (1 to 512) only", () => {
    const query = schema("faqListQuerySchema");
    expect(query.parse({})).toEqual({ limit: 30 });
    for (const state of ["DRAFT", "PUBLISHED", "ARCHIVED"])
      expect(query.parse({ state }), state).toEqual({ state, limit: 30 });
    expect(query.parse({ limit: "1" })).toEqual({ limit: 1 });
    expect(query.parse({ limit: "100", cursor: "a" })).toEqual({ limit: 100, cursor: "a" });
    expect(accepts("faqListQuerySchema", { cursor: "a".repeat(512) })).toBe(true);
    for (const refused of [
      { state: "" },
      { state: "draft" },
      { state: "DELETED" },
      { state: ["DRAFT", "DRAFT"] },
      { limit: "" },
      { limit: "0" },
      { limit: "101" },
      { limit: "1.5" },
      { limit: "abc" },
      { cursor: "" },
      { cursor: "a".repeat(513) },
      { sort: "sort_order" },
      { order_by: "sort_order" },
      { offset: "0" },
      { page: "1" },
      { event_id: "1" },
      { sort_order: "1" },
      { foo: "1" },
    ])
      expect(accepts("faqListQuerySchema", refused), JSON.stringify(refused)).toBe(false);
  });

  it("TC-API-ADM-CNT-003-001 (b) the item has exactly six keys (the question summary is `question`); a missing or unknown key is refused", () => {
    expect(accepts("adminFaqListItemSchema", item())).toBe(true);
    for (const key of Object.keys(item()))
      expect(accepts("adminFaqListItemSchema", without(item(), key)), key).toBe(false);
    for (const key of ["answer", "question_excerpt", "created_at", "event_id", "id"])
      expect(accepts("adminFaqListItemSchema", item({ [key]: "x" })), key).toBe(false);
  });

  it("TC-API-ADM-CNT-003-001 (c) a stored value that the response cannot carry is refused and nothing is defaulted", () => {
    for (const [label, overrides] of REFUSED)
      expect(accepts("adminFaqListItemSchema", item(overrides)), label).toBe(false);
  });

  it("TC-API-ADM-CNT-003-001 (d) what it accepts comes out unchanged: no trim, truncation, default or transform", () => {
    for (const [label, overrides] of ACCEPTED) {
      const value = item(overrides);
      expect(schema("adminFaqListItemSchema").parse(value), label).toStrictEqual(value);
    }
  });

  it("TC-API-ADM-CNT-003-001 (e) the list envelope is strict: at most 100 items, has_more follows next_cursor, one bad item refuses the whole list", () => {
    const list = "adminFaqListResponseSchema";
    const end = { next_cursor: null, has_more: false };
    expect(accepts(list, { items: [], page: end })).toBe(true);
    expect(accepts(list, { items: Array.from({ length: 100 }, () => item()), page: end })).toBe(
      true,
    );
    expect(accepts(list, { items: [item()], page: { next_cursor: "a", has_more: true } })).toBe(
      true,
    );
    for (const [label, value] of [
      ["101 items", { items: Array.from({ length: 101 }, () => item()), page: end }],
      ["has_more without a cursor", { items: [], page: { next_cursor: null, has_more: true } }],
      ["a cursor without has_more", { items: [], page: { next_cursor: "a", has_more: false } }],
      ["an unknown key", { items: [], page: end, total: 0 }],
      ["an unknown page key", { items: [], page: { ...end, offset: 0 } }],
      ["one bad item", { items: [item(), item({ sort_order: -1 })], page: end }],
    ] as const)
      expect(accepts(list, value), label).toBe(false);
  });
});

describe("TC-API-ADM-CNT-004-001 the faq_ref path value and the FAQ detail schema (API-ADM-CNT-004, API-ADM-READ-004, SPEC-110 §9, §10)", () => {
  it("TC-API-ADM-CNT-004-001 (a) faq_ref is a Public Reference of §9: upper case is lower-cased; nil, max, non-UUID and surrounding white space are refused", () => {
    const param = schema("faqRefParamSchema");
    expect(param.parse(REF)).toBe(REF);
    expect(param.parse(REF.toUpperCase())).toBe(REF);
    for (const refused of [
      NIL,
      MAX,
      MAX.toUpperCase(),
      ` ${REF}`,
      `${REF} `,
      `{${REF}}`,
      `urn:uuid:${REF}`,
      REF.replaceAll("-", ""),
      "00000000-0000-9000-8000-000000000a01",
      "00000000-0000-4000-c000-000000000a01",
      "faq-1",
      "",
    ])
      expect(accepts("faqRefParamSchema", refused), JSON.stringify(refused)).toBe(false);
  });

  it("TC-API-ADM-CNT-004-001 (b) the detail has exactly seven keys, published_at is nullable, and created_at, event_id and id are refused", () => {
    expect(accepts("adminFaqDetailSchema", detail())).toBe(true);
    for (const key of Object.keys(detail()))
      expect(accepts("adminFaqDetailSchema", without(detail(), key)), key).toBe(false);
    for (const key of ["created_at", "event_id", "id", "question_excerpt"])
      expect(accepts("adminFaqDetailSchema", detail({ [key]: "x" })), key).toBe(false);
    expect(accepts("adminFaqDetailSchema", detail({ answer: null }))).toBe(false);
  });

  it("TC-API-ADM-CNT-004-001 (c) a stored value that the response cannot carry is refused", () => {
    for (const [label, overrides] of REFUSED)
      expect(accepts("adminFaqDetailSchema", detail(overrides)), label).toBe(false);
  });

  it("TC-API-ADM-CNT-004-001 (d) question and answer are only strings and every accepted value comes out unchanged", () => {
    for (const [label, overrides] of [
      ...ACCEPTED,
      ["answer with surrounding white space", { answer: " \n前後\n " }],
      ["answer with TAB and NUL", { answer: "a\tb\u0000c" }],
      ["answer of 5001 code points", { answer: "あ".repeat(5001) }],
    ] as [string, Record<string, unknown>][]) {
      const value = detail(overrides);
      expect(schema("adminFaqDetailSchema").parse(value), label).toStrictEqual(value);
    }
  });
});
