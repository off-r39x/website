// UCR-030-005 / UCR-030-006 C1 (TC-BR-SAL-010-002 and TC-BR-SAL-011-002, G5 Security / Payment on the Stripe simulator
// double; SPEC-070 section 8 lines 162 and 163, PAY-ORD-005..007, SEC-PAY-003, SPEC-030 BR-SAL-010 / BR-SAL-011): the Checkout
// Session adapter does not refuse a name that BR-SAL-010 allows (1 to 200 Unicode code points, so 200 four-byte characters
// of 400 UTF-16 units are accepted), refuses a name it does not allow (more than 200 code points, white space only, a
// character `trim()` removes at an end, a control character, a lone surrogate) and refuses, without calling Stripe, a unit
// price, a line total or an order total above 99,999,999 (BR-SAL-011; the line total and the total are exact BigInt
// products, quantity range unchanged). Every refusal is BLOCKED INPUT_INVALID with invocations 0, no transport call and
// no Session. The Stripe contract test (G9) is not run: it needs a non-production Stripe credential, so what Stripe itself
// accepts for 200 four-byte characters is only what the double shows (plan O-3). Written before the adapter uses the
// shared rule: until then the adapter is narrower on names (UTF-16 length 250) and has no amount limit.
import type { CheckoutSessionRequest } from "@off-r39x/application";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, run, validRequest } from "../harness/providers/stripe-checkout-support.ts";

beforeEach(() => {
  vi.useFakeTimers({
    now: 0,
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
});
afterEach(() => {
  vi.useRealTimers();
});

const SMILE = "\u{1F600}"; // one code point, two UTF-16 units, four bytes in UTF-8
type Line = { name: string; unitAmount: number; quantity: number };
const requestWith = (lineItems: Line[]): CheckoutSessionRequest =>
  ({ ...validRequest(), lineItems }) as CheckoutSessionRequest;
const NAME_KEY = (index: number) => `line_items[${index}][price_data][product_data][name]`;
const UNIT_KEY = (index: number) => `line_items[${index}][price_data][unit_amount]`;
const QUANTITY_KEY = (index: number) => `line_items[${index}][quantity]`;

async function expectBlocked(lineItems: Line[], label: string) {
  const harness = createHarness();
  const { result } = await run(vi, harness, requestWith(lineItems));
  expect(result, label).toMatchObject({
    kind: "BLOCKED",
    errorCode: "INPUT_INVALID",
    invocations: 0,
  });
  expect(harness.transport.calls, label).toBe(0);
  expect(harness.double.requests, label).toHaveLength(0);
  expect(harness.double.sessionsCreated, label).toBe(0);
}

describe("TC-BR-SAL-010-002 the adapter accepts every name BR-SAL-010 allows and sends it unchanged (SPEC-070 section 8, BR-SAL-010)", () => {
  const accepted: [string, string][] = [
    ["one character", "A"],
    ["200 Japanese characters", "あ".repeat(200)],
    ["200 four-byte characters (400 UTF-16 units)", SMILE.repeat(200)],
    ["199 Latin letters and one four-byte character", `${"a".repeat(199)}${SMILE}`],
    ["inner spaces and an ideographic space", "合成 入場券\u3000Alpha"],
    ["an inner no-break space", "Synthetic\u00A0Ticket"],
  ];
  for (const [label, name] of accepted) {
    it(`TC-BR-SAL-010-002 ${label}: SUCCEEDED, one Stripe call, and the name sent is the input`, async () => {
      const harness = createHarness();
      const { result } = await run(
        vi,
        harness,
        requestWith([{ name, unitAmount: 3000, quantity: 1 }]),
      );
      expect(result).toMatchObject({ kind: "SUCCEEDED", invocations: 1, amountTotal: 3000 });
      expect(harness.double.requests).toHaveLength(1);
      expect(harness.double.requests[0]?.form[NAME_KEY(0)]).toBe(name);
    });
  }

  it("TC-BR-SAL-010-002 a name of 200 four-byte characters next to other lines: every name is sent as given and in order", async () => {
    const harness = createHarness();
    const names = [SMILE.repeat(200), "あ".repeat(200), "Synthetic Goods Beta"];
    const { result } = await run(
      vi,
      harness,
      requestWith(names.map((name) => ({ name, unitAmount: 100, quantity: 1 }))),
    );
    expect(result).toMatchObject({ kind: "SUCCEEDED", invocations: 1 });
    names.forEach((name, index) => {
      expect(harness.double.requests[0]?.form[NAME_KEY(index)]).toBe(name);
    });
  });
});

describe("TC-BR-SAL-010-002 the adapter refuses a name BR-SAL-010 does not allow with BLOCKED INPUT_INVALID and calls Stripe 0 times", () => {
  const refused: [string, string][] = [
    ["201 Japanese characters", "あ".repeat(201)],
    ["201 four-byte characters", SMILE.repeat(201)],
    ["an empty name", ""],
    ["spaces only", "   "],
    ["an ideographic space only", "\u3000"],
    ["a leading ideographic space", "\u3000Synthetic"],
    ["a trailing ideographic space", "Synthetic\u3000"],
    ["a leading space", " Synthetic"],
    ["a trailing space", "Synthetic "],
    ["a trailing no-break space", "Synthetic\u00A0"],
    ["a leading byte order mark", "\uFEFFSynthetic"],
    ["a trailing line separator", "Synthetic\u2028"],
    ["a C1 character at the start (U+0085)", "\u0085Synthetic"],
    ["a C1 character at the end (U+009F)", "Synthetic\u009F"],
    ["a C1 character inside (U+0085)", "Syn\u0085thetic"],
    ["a C0 character inside (U+0001)", "Syn\u0001thetic"],
    ["a tab inside", "Syn\tthetic"],
    ["a newline inside", "Syn\nthetic"],
    ["DEL inside (U+007F)", "Syn\u007Fthetic"],
    ["a lone high surrogate", "Synthetic\uD800"],
    ["a lone low surrogate", "\uDC00Synthetic"],
  ];
  for (const [label, name] of refused) {
    it(`TC-BR-SAL-010-002 ${label}`, async () => {
      await expectBlocked([{ name, unitAmount: 3000, quantity: 1 }], label);
    });
  }

  it("TC-BR-SAL-010-002 one bad name among 99 good lines refuses the whole request: no line is sent", async () => {
    const lines: Line[] = Array.from({ length: 100 }, (_, i) => ({
      name: i === 57 ? "Synthetic item\u3000" : `Synthetic item ${i}`,
      unitAmount: 1,
      quantity: 1,
    }));
    await expectBlocked(lines, "one bad name in 100");
  });
});

describe("TC-BR-SAL-011-002 the adapter accepts a unit price, a line total and an order total up to 99,999,999 and sends the values unchanged (SPEC-070 section 8, PAY-ORD-007, BR-SAL-011)", () => {
  const accepted: [string, Line[], number][] = [
    [
      "a unit price of exactly 99,999,999 x 1",
      [{ name: "A", unitAmount: 99_999_999, quantity: 1 }],
      99_999_999,
    ],
    [
      "a line total of exactly 99,999,999 (33,333,333 x 3)",
      [{ name: "A", unitAmount: 33_333_333, quantity: 3 }],
      99_999_999,
    ],
    [
      "an order total of exactly 99,999,999 across two lines (50,000,000 + 49,999,999)",
      [
        { name: "A", unitAmount: 50_000_000, quantity: 1 },
        { name: "B", unitAmount: 49_999_999, quantity: 1 },
      ],
      99_999_999,
    ],
    [
      "a unit price of 0 at the largest quantity 2,147,483,647",
      [{ name: "A", unitAmount: 0, quantity: 2_147_483_647 }],
      0,
    ],
    [
      "99 lines of 1 and one of 99,999,900 (total 99,999,999)",
      [
        ...Array.from({ length: 99 }, (_, i) => ({
          name: `Item ${i}`,
          unitAmount: 1,
          quantity: 1,
        })),
        { name: "Big", unitAmount: 99_999_900, quantity: 1 },
      ],
      99_999_999,
    ],
  ];
  for (const [label, lines, total] of accepted) {
    it(`TC-BR-SAL-011-002 ${label}: SUCCEEDED, one Stripe call, the unit prices and quantities sent are the input`, async () => {
      const harness = createHarness();
      const { result } = await run(vi, harness, requestWith(lines));
      expect(result).toMatchObject({ kind: "SUCCEEDED", invocations: 1, amountTotal: total });
      const form = harness.double.requests[0]?.form ?? {};
      lines.forEach((line, index) => {
        expect(form[UNIT_KEY(index)]).toBe(String(line.unitAmount));
        expect(form[QUANTITY_KEY(index)]).toBe(String(line.quantity));
      });
    });
  }
});

describe("TC-BR-SAL-011-002 the adapter refuses an amount above 99,999,999 with BLOCKED INPUT_INVALID and calls Stripe 0 times", () => {
  const refused: [string, Line[]][] = [
    ["a unit price of 100,000,000", [{ name: "A", unitAmount: 100_000_000, quantity: 1 }]],
    [
      "a line total of 100,000,000 (50,000,000 x 2) with every unit price within the limit",
      [{ name: "A", unitAmount: 50_000_000, quantity: 2 }],
    ],
    [
      "an order total of 100,000,000 across two lines (50,000,000 + 50,000,000)",
      [
        { name: "A", unitAmount: 50_000_000, quantity: 1 },
        { name: "B", unitAmount: 50_000_000, quantity: 1 },
      ],
    ],
    [
      "a unit price of 99,999,999 x quantity 2,147,483,647 (a line total beyond 2^53)",
      [{ name: "A", unitAmount: 99_999_999, quantity: 2_147_483_647 }],
    ],
    [
      "an order total of 100,000,000 reached by many small lines (99 x 1 and one 99,999,902)",
      [
        ...Array.from({ length: 99 }, (_, i) => ({
          name: `Item ${i}`,
          unitAmount: 1,
          quantity: 1,
        })),
        { name: "Big", unitAmount: 99_999_902, quantity: 1 },
      ],
    ],
    ["a unit price of 2^53", [{ name: "A", unitAmount: 2 ** 53, quantity: 1 }]],
    [
      "a unit price of the largest safe integer",
      [{ name: "A", unitAmount: Number.MAX_SAFE_INTEGER, quantity: 1 }],
    ],
  ];
  for (const [label, lines] of refused) {
    it(`TC-BR-SAL-011-002 ${label}`, async () => {
      await expectBlocked(lines, label);
    });
  }

  it("TC-BR-SAL-011-002 the quantity range is unchanged: a quantity of 0, a fraction and a quantity beyond the safe integers are still refused, and 2,147,483,647 is accepted at a price of 0", async () => {
    await expectBlocked([{ name: "A", unitAmount: 0, quantity: 0 }], "quantity 0");
    await expectBlocked([{ name: "A", unitAmount: 1, quantity: 1.5 }], "quantity 1.5");
    await expectBlocked([{ name: "A", unitAmount: 0, quantity: 2 ** 53 }], "quantity 2^53");
    const harness = createHarness();
    const { result } = await run(
      vi,
      harness,
      requestWith([{ name: "A", unitAmount: 0, quantity: 2_147_483_647 }]),
    );
    expect(result).toMatchObject({ kind: "SUCCEEDED", amountTotal: 0 });
  });

  it("TC-BR-SAL-011-002 a refused amount leaves no value in a log line: the request is refused before any transport and the log carries no amount", async () => {
    const harness = createHarness({ withLogger: true });
    const { result } = await run(
      vi,
      harness,
      requestWith([{ name: "A", unitAmount: 100_000_000, quantity: 1 }]),
    );
    expect(result).toMatchObject({ kind: "BLOCKED", errorCode: "INPUT_INVALID" });
    for (const line of harness.logLines) expect(line).not.toContain("100000000");
  });
});
