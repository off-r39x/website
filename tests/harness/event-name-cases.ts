// UCR-030-008 (SPEC-030 BR-EVT-006): the Event names the tests of the rule share. A name is built around a synthetic
// base so that every case is a distinct, non-empty value; the base is never a real event or person.
//
// BR-EVT-006 refuses CR (U+000D) and LF (U+000A) only. The "single line" cases are names with other characters that
// look like a line break or white space (other Cc, U+0085, U+2028, U+2029, tabs, surrounding spaces): the rule does not
// refuse them (nor will the CHECK ck_events_name_single_line of SPEC-100 section 13.1), and nothing trims or repairs them.

export type NameCase = readonly [label: string, name: string];

const BREAKS: readonly (readonly [string, string])[] = [
  ["LF (U+000A)", "\n"],
  ["CR (U+000D)", "\r"],
  ["CRLF", "\r\n"],
];

/** LF, CR and CRLF at the start, in the middle and at the end of `base` (nine names). */
export function lineBreakNames(base: string): NameCase[] {
  const half = Math.max(1, Math.floor(base.length / 2));
  return BREAKS.flatMap(([label, value]) => [
    [`${label} at the start`, `${value}${base}`] as const,
    [`${label} in the middle`, `${base.slice(0, half)}${value}${base.slice(half)}`] as const,
    [`${label} at the end`, `${base}${value}`] as const,
  ]);
}

/** Names without CR or LF that the rule accepts as they are (not trimmed, not repaired). */
export function singleLineNames(base: string): NameCase[] {
  return [
    ["an inner U+0020", `${base} 合成`],
    ["an inner U+3000", `${base}\u3000合成`],
    ["an inner tab (U+0009)", `${base}\t合成`],
    ["an inner U+000B (VT)", `${base}\u000b合成`],
    ["an inner U+000C (FF)", `${base}\u000c合成`],
    ["an inner U+0085 (NEL)", `${base}\u0085合成`],
    ["an inner U+2028 (LINE SEPARATOR)", `${base}\u2028合成`],
    ["an inner U+2029 (PARAGRAPH SEPARATOR)", `${base}\u2029合成`],
    ["surrounding spaces", `  ${base}  `],
    ["a leading U+3000 and a trailing tab", `\u3000${base}\t`],
  ];
}
