// SPEC-030 BR-EVT-006 (UCR-030-008): the Event name is one line. Pure rule shared by the initial data input; no
// external or framework import. The Administrator API (API-ADM-CNT-002) applies the same condition in its request
// schema. The database CHECK ck_events_name_single_line (SPEC-100 section 13.1), the last line of defence, comes in a
// later migration that is released after this validation (SPEC-180 INF-RBK-002).

// CR (U+000D) and LF (U+000A) only. Other Cc, U+0085, U+2028 and U+2029, surrounding white space and the length are not
// judged by this rule (UCR-030-008, out of scope 1).
const LINE_BREAK = /[\r\n]/;

/** BR-EVT-006: the value holds no CR and no LF. It never trims or repairs; emptiness is ck_events_name's rule. */
export function isSingleLineEventName(value: string): boolean {
  return !LINE_BREAK.test(value);
}
