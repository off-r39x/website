import {
  isSaleName,
  isWithinSaleAmountLimit,
  normalizeSaleName,
  SALE_AMOUNT_LIMIT,
  saleTotal,
} from "@off-r39x/domain";
import { describe, expect, it } from "vitest";

// UCR-030-005 / UCR-030-006 C1 (SPEC-030 BR-SAL-010 and BR-SAL-011, SPEC-100 DB-SAL-003 and DB-MNY-003): the pure
// predicates of the sale name and the amount limit. Written before the implementation: until
// packages/domain/src/sales-limits.ts exists and is exported, every case fails because the exports are missing
// (and typecheck fails on the import, which is intended). Synthetic values only.

const SMILE = "\u{1F600}"; // one code point, two UTF-16 code units, four bytes in UTF-8
const NBSP = "\u00A0";
const IDEOGRAPHIC_SPACE = "\u3000";
const BOM = "\uFEFF";
const LINE_SEPARATOR = "\u2028";

// The 25 code points String.prototype.trim() removes (SPEC-100 DB-SAL-003, Node.js 24 / Unicode 16.0).
const TRIMMED = [
  "\u0009",
  "\u000A",
  "\u000B",
  "\u000C",
  "\u000D",
  " ",
  "\u00A0",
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
  "\u200A",
  "\u2028",
  "\u2029",
  "\u202F",
  "\u205F",
  "\u3000",
  "\uFEFF",
];

describe("TC-BR-SAL-010-001 a sale name is trimmed, 1 to 200 code points, free of Cc and well-formed (BR-SAL-010, UCR-030-005)", () => {
  it("TC-BR-SAL-010-001 accepts a one-character name, a Japanese name, and a name of exactly 200 code points", () => {
    expect(isSaleName("A")).toBe(true);
    expect(isSaleName("合成 入場券")).toBe(true);
    expect(isSaleName("あ".repeat(200))).toBe(true);
  });

  it("TC-BR-SAL-010-001 counts code points, not UTF-16 units: 200 four-byte characters (400 units) are accepted, 201 are not", () => {
    const edge = SMILE.repeat(200);
    expect(edge.length).toBe(400);
    expect(isSaleName(edge)).toBe(true);
    expect(isSaleName(SMILE.repeat(201))).toBe(false);
    // A mix: 199 BMP characters and one supplementary character is 200 code points.
    expect(isSaleName(`${"a".repeat(199)}${SMILE}`)).toBe(true);
    expect(isSaleName(`${"a".repeat(200)}${SMILE}`)).toBe(false);
    expect(isSaleName("あ".repeat(201))).toBe(false);
  });

  it("TC-BR-SAL-010-001 accepts a space or an ideographic space that is inside the name", () => {
    expect(isSaleName("Synthetic Ticket")).toBe(true);
    expect(isSaleName(`合成${IDEOGRAPHIC_SPACE}入場券`)).toBe(true);
    expect(isSaleName(`A${NBSP}B`)).toBe(true);
  });

  it("TC-BR-SAL-010-001 rejects the empty string and a name of whitespace only (a space, an ideographic space)", () => {
    expect(isSaleName("")).toBe(false);
    expect(isSaleName(" ")).toBe(false);
    expect(isSaleName("   ")).toBe(false);
    expect(isSaleName(IDEOGRAPHIC_SPACE)).toBe(false);
    expect(isSaleName(`${IDEOGRAPHIC_SPACE}${IDEOGRAPHIC_SPACE}`)).toBe(false);
  });

  it("TC-BR-SAL-010-001 rejects a value whose first or last character is one that String.prototype.trim() removes (all 25 code points, both ends)", () => {
    for (const space of TRIMMED) {
      const label = `U+${space.codePointAt(0)?.toString(16).toUpperCase().padStart(4, "0")}`;
      expect(isSaleName(`${space}Name`), `${label} first`).toBe(false);
      expect(isSaleName(`Name${space}`), `${label} last`).toBe(false);
      // Inside the name it is not a leading or trailing character; the Cc ones among them are rejected anyway.
      if (!/\p{Cc}/u.test(space)) expect(isSaleName(`Na${space}me`), `${label} inside`).toBe(true);
    }
    expect(isSaleName(` ${"a".repeat(199)}`)).toBe(false);
    expect(isSaleName(`${NBSP}Name`)).toBe(false);
    expect(isSaleName(`Name${BOM}`)).toBe(false);
    expect(isSaleName(`Name${LINE_SEPARATOR}`)).toBe(false);
  });

  it("TC-BR-SAL-010-001 rejects a control character (Cc) anywhere: C0, DEL, C1, and a tab or a newline inside the name", () => {
    for (const code of [0x01, 0x07, 0x09, 0x0a, 0x0d, 0x1f, 0x7f, 0x80, 0x85, 0x9f]) {
      const control = String.fromCharCode(code);
      expect(isSaleName(`Na${control}me`), `U+${code.toString(16)} inside`).toBe(false);
    }
    // U+0085 and U+009F are not removed by trim(), so at an end they are rejected as Cc, not trimmed away.
    expect(isSaleName("\u0085Name")).toBe(false);
    expect(isSaleName("Name\u0085")).toBe(false);
    expect(isSaleName("\u009FName")).toBe(false);
    expect(isSaleName("Name\u009F")).toBe(false);
    expect(isSaleName("Tab\there")).toBe(false);
    expect(isSaleName("Line\nbreak")).toBe(false);
  });

  it("TC-BR-SAL-010-001 rejects a lone surrogate (high, low, and a reversed pair) and accepts a well-formed pair", () => {
    expect(isSaleName("a\uD800")).toBe(false);
    expect(isSaleName("\uD800a")).toBe(false);
    expect(isSaleName("a\uDC00b")).toBe(false);
    expect(isSaleName("\uDC00\uD800")).toBe(false);
    expect(isSaleName(`${SMILE}\uD800`)).toBe(false);
    expect(isSaleName(`ok ${SMILE}`)).toBe(true);
  });

  it("TC-BR-SAL-010-001 normalizeSaleName trims and returns the trimmed value, or null when the trimmed value breaks the rule", () => {
    expect(normalizeSaleName("\t商品\n")).toBe("商品");
    expect(normalizeSaleName(`${IDEOGRAPHIC_SPACE} 商品${NBSP}`)).toBe("商品");
    expect(normalizeSaleName("商品")).toBe("商品");
    expect(normalizeSaleName("  ")).toBeNull();
    expect(normalizeSaleName(IDEOGRAPHIC_SPACE)).toBeNull();
    expect(normalizeSaleName("")).toBeNull();
    // The limit applies after trimming: 200 code points plus spaces are fine, 201 are not.
    expect(normalizeSaleName(`  ${SMILE.repeat(200)}  `)).toBe(SMILE.repeat(200));
    expect(normalizeSaleName(`  ${SMILE.repeat(201)}  `)).toBeNull();
    // U+0085 and U+009F stay at the ends after trim(), so the value is rejected, not repaired.
    expect(normalizeSaleName("\u0085Name")).toBeNull();
    expect(normalizeSaleName(" Name\u009F ")).toBeNull();
    expect(normalizeSaleName("Na\u0001me")).toBeNull();
    expect(normalizeSaleName("a\uD800")).toBeNull();
    expect(normalizeSaleName(` \uDC00 `)).toBeNull();
  });

  it("TC-BR-SAL-010-001 applies no Unicode normalization: a composed and a decomposed character stay what they were", () => {
    const composed = "é"; // e with acute (one code point)
    const decomposed = "é"; // e + combining acute (two code points)
    expect(normalizeSaleName(composed)).toBe(composed);
    expect(normalizeSaleName(decomposed)).toBe(decomposed);
    expect(normalizeSaleName(composed)).not.toBe(normalizeSaleName(decomposed));
    expect(normalizeSaleName(` ${decomposed} `)?.length).toBe(2);
    // The decomposed form counts two code points: 100 of them are exactly 200, 101 are over the limit.
    expect(isSaleName(decomposed.repeat(100))).toBe(true);
    expect(isSaleName(decomposed.repeat(101))).toBe(false);
  });

  it("TC-BR-SAL-010-001 the predicate does not trim: a value that normalizeSaleName would repair is not a sale name as it is", () => {
    expect(isSaleName(" 商品 ")).toBe(false);
    expect(normalizeSaleName(" 商品 ")).toBe("商品");
    expect(isSaleName(normalizeSaleName(" 商品 ") ?? "")).toBe(true);
  });
});

describe("TC-BR-SAL-011-001 an amount and a total are 0 to 99,999,999 and are summed exactly as BigInt (BR-SAL-011, PAY-ORD-007, UCR-030-006)", () => {
  it("TC-BR-SAL-011-001 the limit is 99,999,999 and is a bigint", () => {
    expect(SALE_AMOUNT_LIMIT).toBe(99_999_999n);
  });

  it("TC-BR-SAL-011-001 accepts 0, 1 and 99,999,999; rejects 100,000,000, a negative amount and a huge one", () => {
    expect(isWithinSaleAmountLimit(0n)).toBe(true);
    expect(isWithinSaleAmountLimit(1n)).toBe(true);
    expect(isWithinSaleAmountLimit(99_999_999n)).toBe(true);
    expect(isWithinSaleAmountLimit(100_000_000n)).toBe(false);
    expect(isWithinSaleAmountLimit(-1n)).toBe(false);
    expect(isWithinSaleAmountLimit(9_223_372_036_854_775_807n)).toBe(false);
    expect(isWithinSaleAmountLimit(9_223_372_036_854_775_808n)).toBe(false);
  });

  it("TC-BR-SAL-011-001 a line total of unit x quantity and the sum of several lines are exact", () => {
    expect(saleTotal([])).toBe(0n);
    expect(saleTotal([{ unitAmount: 33_333_333n, quantity: 3n }])).toBe(99_999_999n);
    expect(
      saleTotal([
        { unitAmount: 50_000_000n, quantity: 1n },
        { unitAmount: 49_999_999n, quantity: 1n },
      ]),
    ).toBe(99_999_999n);
    expect(
      saleTotal([
        { unitAmount: 50_000_000n, quantity: 1n },
        { unitAmount: 50_000_000n, quantity: 1n },
      ]),
    ).toBe(100_000_000n);
    expect(isWithinSaleAmountLimit(saleTotal([{ unitAmount: 50_000_000n, quantity: 2n }]))).toBe(
      false,
    );
    expect(isWithinSaleAmountLimit(saleTotal([{ unitAmount: 33_333_333n, quantity: 3n }]))).toBe(
      true,
    );
  });

  it("TC-BR-SAL-011-001 50 lines of the largest unit price and the largest quantity are summed without a Number error", () => {
    const lines = Array.from({ length: 50 }, () => ({
      unitAmount: 99_999_999n,
      quantity: 2_147_483_647n,
    }));
    const expected = 50n * 99_999_999n * 2_147_483_647n; // about 1.07e19: beyond 2^53 and beyond the largest bigint of PostgreSQL
    expect(expected > BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(saleTotal(lines)).toBe(expected);
    expect(saleTotal(lines).toString()).toBe(expected.toString());
    expect(isWithinSaleAmountLimit(saleTotal(lines))).toBe(false);
    // One more unit would be lost by a Number sum: the exact result is odd, a double cannot hold it.
    const odd = [{ unitAmount: 99_999_999n, quantity: 2_147_483_647n }];
    expect(saleTotal(odd)).toBe(99_999_999n * 2_147_483_647n);
    expect(saleTotal(odd) % 2n).toBe(1n);
  });
});
