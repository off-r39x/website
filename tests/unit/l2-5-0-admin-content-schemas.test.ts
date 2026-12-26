import {
  expectedUpdatedAtSchema,
  publicationCommandRequestSchema,
  publicContentTextSchema,
} from "@off-r39x/api-contract";
import { describe, expect, it } from "vitest";

// PR-L2-5-0 C1 (TC-SPEC-110-46-1-001, G1 / G5 input validation): the shared request parts of the FAQ and Announcement administration
// (H6, packages/api-contract): SPEC-110 §46.1 の 1 (the strict body of a command POST), の 3 and §10 (`expected_updated_at` is
// accepted in the canonical form YYYY-MM-DDTHH:mm:ss.sssZ only; everything else is 400 VALIDATION_FAILED, UCR-100-007 / PR #178 and
// UCR-110-027), の 7 (trimmed, well-formed text; U+000A is the only control character a long text may hold), SEC-API-011 /
// SEC-API-012 (strict objects, no client-supplied state or Internal ID). The schemas only judge; the route turns a failure into
// 400. Written before packages/api-contract/src/schemas/admin-content-common.ts exists: every case fails until PR-L2-5-0 C2.
// Synthetic data only.

const GOOD_AT = "2026-12-26T01:02:03.456Z";
const accepts = (schema: { safeParse(value: unknown): { success: boolean } }, value: unknown) =>
  schema.safeParse(value).success;

describe("TC-SPEC-110-46-1-001 expectedUpdatedAtSchema accepts the canonical instant YYYY-MM-DDTHH:mm:ss.sssZ only and returns it unchanged (SPEC-110 §10, §46.1 の 3, UCR-100-007)", () => {
  it("TC-SPEC-110-46-1-001 (a) real instants with exactly three fraction digits and a Z are accepted and not transformed (the request digest is of the received string)", () => {
    for (const value of [
      GOOD_AT,
      "2026-12-26T00:00:00.000Z",
      "2026-12-31T23:59:59.999Z",
      "2028-02-29T12:00:00.001Z",
      "1970-01-01T00:00:00.000Z",
    ]) {
      const parsed = expectedUpdatedAtSchema.safeParse(value);
      expect(parsed.success, value).toBe(true);
      expect(parsed.success && parsed.data, value).toBe(value);
    }
  });

  it("TC-SPEC-110-46-1-001 (b) a fraction that is not three digits is refused, microsecond precision included: no fraction, one or two digits, four, six or nine digits (400 VALIDATION_FAILED, never a 409)", () => {
    for (const value of [
      "2026-12-26T01:02:03Z",
      "2026-12-26T01:02:03.4Z",
      "2026-12-26T01:02:03.45Z",
      "2026-12-26T01:02:03.4560Z",
      "2026-12-26T01:02:03.4567Z",
      "2026-12-26T01:02:03.456000Z",
      "2026-12-26T01:02:03.456789Z",
      "2026-12-26T01:02:03.456789012Z",
    ])
      expect(accepts(expectedUpdatedAtSchema, value), value).toBe(false);
  });

  it("TC-SPEC-110-46-1-001 (c) an offset, a lower-case z, a missing zone, a space separator, a date alone and surrounding whitespace are refused", () => {
    for (const value of [
      "2026-12-26T10:02:03.456+09:00",
      "2026-12-26T01:02:03.456+00:00",
      "2026-12-26T01:02:03.456-00:00",
      "2026-12-26T01:02:03.456z",
      "2026-12-26T01:02:03.456",
      "2026-12-26 01:02:03.456Z",
      "2026-12-26",
      ` ${GOOD_AT}`,
      `${GOOD_AT} `,
      `${GOOD_AT}\n`,
      "",
    ])
      expect(accepts(expectedUpdatedAtSchema, value), JSON.stringify(value)).toBe(false);
  });

  it("TC-SPEC-110-46-1-001 (d) an instant that does not exist is refused by the round trip through Date: 02-30, a non-leap 02-29, hour 24, month 13, minute 60, second 60", () => {
    for (const value of [
      "2026-02-30T00:00:00.000Z",
      "2027-02-29T00:00:00.000Z",
      "2026-12-26T24:00:00.000Z",
      "2026-13-01T00:00:00.000Z",
      "2026-12-26T01:60:00.000Z",
      "2026-12-26T01:02:60.000Z",
    ])
      expect(accepts(expectedUpdatedAtSchema, value), value).toBe(false);
  });

  it("TC-SPEC-110-46-1-001 (e) only a string is accepted: null, a number (an epoch), a Date, an array, an object, a boolean and undefined are refused; `.optional()` accepts undefined only for a resource that allows it", () => {
    for (const value of [null, 1767229323456, new Date(GOOD_AT), [GOOD_AT], { at: GOOD_AT }, true])
      expect(accepts(expectedUpdatedAtSchema, value), String(value)).toBe(false);
    expect(accepts(expectedUpdatedAtSchema, undefined)).toBe(false);
    expect(accepts(expectedUpdatedAtSchema.optional(), undefined)).toBe(true);
    expect(accepts(expectedUpdatedAtSchema.optional(), GOOD_AT)).toBe(true);
    expect(accepts(expectedUpdatedAtSchema.optional(), "2026-12-26T01:02:03Z")).toBe(false);
  });
});

describe("TC-SPEC-110-46-1-001 publicationCommandRequestSchema is the strict body { expected_updated_at } of publish, archive and restore-draft (SPEC-110 §46.1 の 1, §54, SEC-API-011, SEC-API-012)", () => {
  it("TC-SPEC-110-46-1-001 (f) { expected_updated_at } with a canonical instant is accepted and returned as it is", () => {
    const parsed = publicationCommandRequestSchema.safeParse({ expected_updated_at: GOOD_AT });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data).toEqual({ expected_updated_at: GOOD_AT });
  });

  it("TC-SPEC-110-46-1-001 (g) the body is required and expected_updated_at is required: {}, null, an array, a string, undefined and an explicit null or undefined value are refused", () => {
    for (const value of [
      {},
      null,
      undefined,
      [],
      [{ expected_updated_at: GOOD_AT }],
      "expected_updated_at",
      { expected_updated_at: null },
      { expected_updated_at: undefined },
      { expected_updated_at: "" },
      { expected_updated_at: "2026-12-26T01:02:03.456789Z" },
    ])
      expect(accepts(publicationCommandRequestSchema, value), JSON.stringify(value)).toBe(false);
  });

  it("TC-SPEC-110-46-1-001 (h) no other key is accepted, a valid expected_updated_at notwithstanding: state, published_at, action, id, event_id, an unknown key and a prototype-style key", () => {
    for (const extra of [
      { state: "PUBLISHED" },
      { published_at: GOOD_AT },
      { action: "PUBLISH" },
      { id: "1" },
      { event_id: "1" },
      { faq_ref: "00000000-0000-4000-8000-000000000001" },
      { unknown: 1 },
    ]) {
      const body = { expected_updated_at: GOOD_AT, ...extra };
      expect(accepts(publicationCommandRequestSchema, body), JSON.stringify(body)).toBe(false);
    }
    // The same through plain JSON text, the form a request carries.
    for (const text of [
      `{"expected_updated_at":"${GOOD_AT}","state":"PUBLISHED"}`,
      `{"expected_updated_at":"${GOOD_AT}","published_at":null}`,
      `{"expected_updated_at":"${GOOD_AT}","action":"PUBLISH"}`,
    ])
      expect(accepts(publicationCommandRequestSchema, JSON.parse(text)), text).toBe(false);
  });
});

describe("TC-SPEC-110-46-1-001 publicContentTextSchema trims, then accepts a well-formed text of 1 to maxCodePoints Unicode code points without control characters (SPEC-110 §46.1 の 7)", () => {
  const single = publicContentTextSchema({ maxCodePoints: 5, allowLineFeed: false });
  const long = publicContentTextSchema({ maxCodePoints: 5, allowLineFeed: true });
  const output = (schema: ReturnType<typeof publicContentTextSchema>, value: unknown) => {
    const parsed = schema.safeParse(value);
    return parsed.success ? parsed.data : "REFUSED";
  };

  it("TC-SPEC-110-46-1-001 (i) the value is trimmed as String.prototype.trim does (ASCII spaces, tabs and line breaks at the ends, no-break space, ideographic space, BOM) and the trimmed value is the output; inner spaces stay", () => {
    expect(output(single, "  abc  ")).toBe("abc");
    expect(output(single, "\tabc\n")).toBe("abc");
    expect(output(single, "\u3000abc\u00a0")).toBe("abc");
    expect(output(single, "\ufeffabc")).toBe("abc");
    expect(output(single, "a b")).toBe("a b");
    expect(output(long, "\n\nabc\n")).toBe("abc");
  });

  it("TC-SPEC-110-46-1-001 (j) the length is counted in Unicode code points after the trim: 1 and max are accepted, max + 1 is refused; a character outside the BMP counts once although it is two UTF-16 units", () => {
    expect(output(single, "a")).toBe("a");
    expect(output(single, "abcde")).toBe("abcde");
    expect(output(single, "abcdef")).toBe("REFUSED");
    expect(output(single, "  abcde  ")).toBe("abcde");
    // Five astral characters: 5 code points, 10 UTF-16 units. Six are over the limit.
    const astral = "\u{1f600}";
    expect(output(single, astral.repeat(5))).toBe(astral.repeat(5));
    expect(output(single, astral.repeat(6))).toBe("REFUSED");
    // A combining sequence counts per code point (no grapheme counting).
    expect(output(single, "e\u0301e\u0301e\u0301")).toBe("REFUSED");
    // The real limits of SPEC-110 §46.1 の 7: 200 for a question or a title, 5000 for an answer, 10000 for a body.
    for (const max of [200, 5000, 10000]) {
      const schema = publicContentTextSchema({ maxCodePoints: max, allowLineFeed: false });
      expect(accepts(schema, "あ".repeat(max)), String(max)).toBe(true);
      expect(accepts(schema, "あ".repeat(max + 1)), String(max)).toBe(false);
    }
  });

  it("TC-SPEC-110-46-1-001 (k) an empty text, a text of spaces only and a non-string value (null, a number, undefined, an array, an object) are refused, never corrected", () => {
    for (const value of [
      "",
      " ",
      "   ",
      "\n\t \u3000",
      null,
      0,
      12,
      undefined,
      ["a"],
      { a: "a" },
      true,
    ]) {
      expect(accepts(single, value), JSON.stringify(value)).toBe(false);
      expect(accepts(long, value), JSON.stringify(value)).toBe(false);
    }
  });

  it("TC-SPEC-110-46-1-001 (l) a control character (Cc) is refused: NUL, TAB, CR, U+0085, ESC, DEL and U+009F inside the text, whatever allowLineFeed says (an inner CR LF is refused for its CR)", () => {
    for (const control of [
      "\u0000",
      "\t",
      "\r",
      "\u0085",
      "\u001b",
      "\u007f",
      "\u009f",
      "\u000b",
    ]) {
      expect(accepts(single, `a${control}b`), JSON.stringify(control)).toBe(false);
      expect(accepts(long, `a${control}b`), JSON.stringify(control)).toBe(false);
    }
    expect(accepts(long, "a\r\nb")).toBe(false);
  });

  it("TC-SPEC-110-46-1-001 (m) U+000A is allowed inside the text only when allowLineFeed is true, and is kept as it is; at the ends it is trimmed first", () => {
    expect(accepts(single, "a\nb")).toBe(false);
    expect(output(long, "a\nb")).toBe("a\nb");
    expect(output(long, "line1\n\nline3")).toBe("line1\n\nline3");
    // The line feed counts as a code point.
    expect(output(long, "ab\ncd")).toBe("ab\ncd");
    expect(output(long, "ab\ncde")).toBe("REFUSED");
    // Trimmed first, so a line feed at an end is not a control character of the value.
    expect(output(single, "abc\n")).toBe("abc");
  });

  it("TC-SPEC-110-46-1-001 (n) a lone surrogate is refused where it stands (start, inside, end) and is not replaced by U+FFFD or removed; a well-formed pair is accepted", () => {
    for (const value of [
      "\ud800abc",
      "a\ud800b",
      "abc\ud83d",
      "a\udc00b",
      "\udc00",
      "\ud83d\ud83d",
    ]) {
      expect(accepts(single, value), JSON.stringify(value)).toBe(false);
      expect(accepts(long, value), JSON.stringify(value)).toBe(false);
    }
    expect(output(single, "a\ud83d\ude00b")).toBe("a\u{1f600}b");
    // A refusal leaves no output at all (no replacement character anywhere).
    const refused = single.safeParse("a\ud800b");
    expect(refused.success).toBe(false);
    expect(JSON.stringify(refused)).not.toContain("\ufffd");
  });

  it("TC-SPEC-110-46-1-001 (o) the options are checked when the schema is defined: a maxCodePoints that is not an integer of at least 1 (0, -1, 1.5, NaN, Infinity, a string) throws", () => {
    for (const maxCodePoints of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "5",
      undefined,
      null,
    ])
      expect(
        () =>
          publicContentTextSchema({
            maxCodePoints: maxCodePoints as unknown as number,
            allowLineFeed: false,
          }),
        String(maxCodePoints),
      ).toThrow();
    expect(() => publicContentTextSchema({ maxCodePoints: 1, allowLineFeed: false })).not.toThrow();
  });
});
