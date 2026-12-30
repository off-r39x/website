import { isSingleLineEventName } from "@off-r39x/domain";
import { describe, expect, it } from "vitest";
import { lineBreakNames, singleLineNames } from "../../harness/event-name-cases.ts";

// UCR-030-008 C1 (TC-BR-EVT-006-001, G1; SPEC-030 BR-EVT-006): the pure predicate of the Event name. It refuses a
// value with CR (U+000D) or LF (U+000A) anywhere and accepts every other value; the emptiness of the name is the
// separate rule of SPEC-100 section 13.1 (ck_events_name), so the empty string is accepted here. Written before the
// implementation: until packages/domain exports isSingleLineEventName, every case fails on the missing export.
// Synthetic values only.

const BASE = "合成データ イベント";

describe("TC-BR-EVT-006-001 isSingleLineEventName refuses CR and LF only (SPEC-030 BR-EVT-006, UCR-030-008)", () => {
  for (const [label, name] of lineBreakNames(BASE)) {
    it(`TC-BR-EVT-006-001 ${label} is refused`, () => {
      expect(isSingleLineEventName(name)).toBe(false);
    });
  }

  it("TC-BR-EVT-006-001 a lone CR, a lone LF and a name of line breaks only are refused", () => {
    for (const name of ["\r", "\n", "\r\n", "\n\n", "\r\r\n"])
      expect(isSingleLineEventName(name)).toBe(false);
  });

  for (const [label, name] of singleLineNames(BASE)) {
    it(`TC-BR-EVT-006-001 ${label} is accepted`, () => {
      expect(isSingleLineEventName(name)).toBe(true);
    });
  }

  it("TC-BR-EVT-006-001 a plain name, a four-byte character and the empty string are accepted (emptiness is ck_events_name's)", () => {
    for (const name of [BASE, "A", "\u{1F600}", ""]) expect(isSingleLineEventName(name)).toBe(true);
  });
});
