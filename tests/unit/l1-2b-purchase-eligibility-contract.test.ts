import {
  purchaseEligibilityRequestSchema,
  purchaseEligibilityResponseSchema,
} from "@off-r39x/api-contract";
import { describe, expect, it } from "vitest";
import { PURCHASE_REASONS } from "../harness/purchase-reasons.ts";

// PR-L1-2b C1 (TC-API-005-201, TC-API-005-202, G1): the request and response schemas of API-PUR-ELG-001
// (SPEC-110 §28, §9 publicRefInput, §54). Written before the schemas exist (packages/api-contract has no
// purchaseEligibility* export yet), so every case fails with a missing export until PR-L1-2b C4. Only the
// package name is imported, as in api-contract-surface.test.ts. Synthetic UUIDs only; no clock, network
// or database.

const ref = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const REF_A = ref(0x11);
const REF_B = ref(0x12);
const REF_UPPER = "ABCDEF00-0000-4000-8000-0000000000AB";
const INT_MAX = 2147483647;
const item = (overrides: Record<string, unknown> = {}) => ({
  kind: "ENTRY",
  target_ref: REF_A,
  requested_quantity: 1,
  ...overrides,
});
const request = (items: unknown) => ({ items });
const parses = (value: unknown) => purchaseEligibilityRequestSchema.safeParse(value).success;

describe("TC-API-005-201 the API-PUR-ELG-001 request schema (SPEC-110 §28 Body, §9 publicRefInput, §54)", () => {
  it("TC-API-005-201 accepts one item and fifty items", () => {
    expect(parses(request([item()]))).toBe(true);
    const fifty = Array.from({ length: 50 }, (_unused, n) => item({ target_ref: ref(0x100 + n) }));
    expect(parses(request(fifty))).toBe(true);
  });

  it("TC-API-005-201 accepts ENTRY and GOODS quantities 1 and 2147483647, and a KARAOKE quantity 1", () => {
    for (const kind of ["ENTRY", "GOODS"])
      for (const quantity of [1, INT_MAX])
        expect(
          parses(request([item({ kind, requested_quantity: quantity })])),
          `${kind} ${quantity}`,
        ).toBe(true);
    expect(parses(request([item({ kind: "KARAOKE", requested_quantity: 1 })]))).toBe(true);
  });

  it("TC-API-005-201 an upper-case target_ref is accepted and the parsed value is lower case", () => {
    const parsed = purchaseEligibilityRequestSchema.safeParse(
      request([item({ target_ref: REF_UPPER })]),
    );
    expect(parsed.success).toBe(true);
    if (parsed.success)
      expect(parsed.data.items.map((entry) => entry.target_ref)).toEqual([REF_UPPER.toLowerCase()]);
  });

  it("TC-API-005-201 the same ref under different kinds is accepted (the duplicate key is kind plus ref)", () => {
    expect(
      parses(
        request([
          item({ kind: "ENTRY" }),
          item({ kind: "GOODS" }),
          item({ kind: "KARAOKE", requested_quantity: 1 }),
        ]),
      ),
    ).toBe(true);
  });

  it("TC-API-005-201 the parsed items keep the input order and the three fields only", () => {
    const parsed = purchaseEligibilityRequestSchema.safeParse(
      request([
        item({ kind: "GOODS", target_ref: REF_B, requested_quantity: 3 }),
        item({ kind: "ENTRY", target_ref: REF_A, requested_quantity: 2 }),
      ]),
    );
    expect(parsed.success).toBe(true);
    if (parsed.success)
      expect(parsed.data).toEqual({
        items: [
          { kind: "GOODS", target_ref: REF_B, requested_quantity: 3 },
          { kind: "ENTRY", target_ref: REF_A, requested_quantity: 2 },
        ],
      });
  });

  it("TC-API-005-201 rejects zero items, fifty-one items, and items that is not an array", () => {
    expect(parses(request([]))).toBe(false);
    const fiftyOne = Array.from({ length: 51 }, (_unused, n) =>
      item({ target_ref: ref(0x100 + n) }),
    );
    expect(parses(request(fiftyOne))).toBe(false);
    for (const value of [item(), "x", null, 1, {}]) expect(parses(request(value))).toBe(false);
  });

  const badQuantities: [string, unknown][] = [
    ["zero", 0],
    ["negative", -1],
    ["fractional", 1.5],
    ["above 2147483647", INT_MAX + 1],
    ["a string", "1"],
    ["null", null],
    ["NaN", Number.NaN],
  ];
  it.each(badQuantities)(
    "TC-API-005-201 rejects a requested_quantity that is %s",
    (_label, quantity) => {
      expect(parses(request([item({ requested_quantity: quantity })]))).toBe(false);
    },
  );

  it("TC-API-005-201 rejects a KARAOKE requested_quantity other than 1, and an unknown kind", () => {
    expect(parses(request([item({ kind: "KARAOKE", requested_quantity: 2 })]))).toBe(false);
    for (const kind of ["TICKET", "entry", "ENTRY ", "", null, 1])
      expect(parses(request([item({ kind })])), String(kind)).toBe(false);
  });

  it("TC-API-005-201 rejects an unknown field at the top level and in an item, including client authority fields", () => {
    for (const field of [
      "profile_ref",
      "customer_profile_id",
      "auth_subject",
      "unit_price",
      "owner",
      "extra",
    ]) {
      expect(parses({ items: [item()], [field]: "x" }), `top ${field}`).toBe(false);
      expect(parses(request([item({ [field]: "x" })])), `item ${field}`).toBe(false);
    }
  });

  it("TC-API-005-201 rejects a missing field and a non-object body or item", () => {
    expect(parses({})).toBe(false);
    expect(parses(null)).toBe(false);
    expect(parses([])).toBe(false);
    for (const field of ["kind", "target_ref", "requested_quantity"]) {
      const partial: Record<string, unknown> = item();
      delete partial[field];
      expect(parses(request([partial])), field).toBe(false);
    }
    for (const value of [null, "x", 1, []]) expect(parses(request([value]))).toBe(false);
  });

  it("TC-API-005-201 rejects a duplicate (kind, target_ref), also when the case alone differs", () => {
    expect(parses(request([item(), item()]))).toBe(false);
    expect(
      parses(
        request([item({ target_ref: REF_UPPER }), item({ target_ref: REF_UPPER.toLowerCase() })]),
      ),
    ).toBe(false);
    expect(
      parses(
        request([
          item({ kind: "GOODS", target_ref: REF_UPPER }),
          item({ kind: "GOODS", target_ref: REF_UPPER.toLowerCase() }),
        ]),
      ),
    ).toBe(false);
  });

  const badRefs: [string, unknown][] = [
    ["the nil UUID", "00000000-0000-0000-0000-000000000000"],
    ["the max UUID", "ffffffff-ffff-ffff-ffff-ffffffffffff"],
    ["a leading space", ` ${REF_A}`],
    ["a trailing space", `${REF_A} `],
    ["braces", `{${REF_A}}`],
    ["a URN prefix", `urn:uuid:${REF_A}`],
    ["version digit 0", "00000000-0000-0000-8000-000000000011"],
    ["variant digit c", "00000000-0000-4000-c000-000000000011"],
    ["no hyphens", REF_A.replaceAll("-", "")],
    ["empty", ""],
    ["a number", 17],
    ["null", null],
    ["a short string", "not-a-uuid"],
  ];
  it.each(badRefs)("TC-API-005-201 rejects a target_ref that is %s", (_label, value) => {
    expect(parses(request([item({ target_ref: value })]))).toBe(false);
  });
});

const outItem = (overrides: Record<string, unknown> = {}) => ({
  kind: "ENTRY",
  target_ref: REF_A,
  purchasable: false,
  reasons: ["SALES_STOPPED"],
  max_purchasable_quantity: 0,
  ...overrides,
});
const response = (items: unknown) => ({ items });
const accepts = (value: unknown) => purchaseEligibilityResponseSchema.safeParse(value).success;

describe("TC-API-005-202 the API-PUR-ELG-001 response schema (SPEC-110 §28 Response, DEV-API-003, §55)", () => {
  it("TC-API-005-202 accepts a purchasable item with no reasons, an unpurchasable one, and a not-found one", () => {
    expect(
      accepts(response([outItem({ purchasable: true, reasons: [], max_purchasable_quantity: 4 })])),
    ).toBe(true);
    expect(accepts(response([outItem()]))).toBe(true);
    expect(
      accepts(
        response([outItem({ reasons: ["NOT_PUBLIC_OR_NOT_FOUND"], max_purchasable_quantity: 0 })]),
      ),
    ).toBe(true);
  });

  it("TC-API-005-202 accepts every reason alone and the nine reasons in their order (a Karaoke-free item)", () => {
    for (const reason of PURCHASE_REASONS)
      expect(accepts(response([outItem({ reasons: [reason] })])), reason).toBe(true);
    expect(accepts(response([outItem({ reasons: PURCHASE_REASONS.slice(1) })]))).toBe(true);
  });

  it("TC-API-005-202 a KARAOKE item accepts a maximum of 0 and 1 and refuses 2", () => {
    const karaoke = (max: number) =>
      response([
        outItem({
          kind: "KARAOKE",
          purchasable: max === 1,
          reasons: max === 1 ? [] : ["SALES_STOPPED"],
          max_purchasable_quantity: max,
        }),
      ]);
    expect(accepts(karaoke(0))).toBe(true);
    expect(accepts(karaoke(1))).toBe(true);
    expect(accepts(karaoke(2))).toBe(false);
  });

  it("TC-API-005-202 refuses a key outside the five, in an item and at the top level (no counter, limit or internal ID)", () => {
    for (const field of [
      "held_quantity",
      "committed_quantity",
      "remaining",
      "purchase_limit",
      "own_held_quantity",
      "id",
      "order_id",
      "profile_ref",
    ]) {
      expect(accepts(response([outItem({ [field]: 1 })])), `item ${field}`).toBe(false);
      expect(accepts({ items: [outItem()], [field]: 1 }), `top ${field}`).toBe(false);
    }
  });

  it("TC-API-005-202 refuses a missing key in an item", () => {
    for (const field of [
      "kind",
      "target_ref",
      "purchasable",
      "reasons",
      "max_purchasable_quantity",
    ]) {
      const partial: Record<string, unknown> = outItem();
      delete partial[field];
      expect(accepts(response([partial])), field).toBe(false);
    }
  });

  it("TC-API-005-202 refuses reasons that are out of order, duplicated or unknown", () => {
    expect(accepts(response([outItem({ reasons: ["SOLD_OUT", "SALES_STOPPED"] })]))).toBe(false);
    expect(accepts(response([outItem({ reasons: ["SALES_STOPPED", "SALES_STOPPED"] })]))).toBe(
      false,
    );
    expect(accepts(response([outItem({ reasons: ["NOT_A_REASON"] })]))).toBe(false);
    expect(accepts(response([outItem({ reasons: "SALES_STOPPED" })]))).toBe(false);
  });

  it("TC-API-005-202 refuses purchasable true with reasons and purchasable false without reasons", () => {
    expect(accepts(response([outItem({ purchasable: true, reasons: ["SALES_STOPPED"] })]))).toBe(
      false,
    );
    expect(accepts(response([outItem({ purchasable: false, reasons: [] })]))).toBe(false);
  });

  it("TC-API-005-202 refuses NOT_PUBLIC_OR_NOT_FOUND together with another reason", () => {
    expect(
      accepts(response([outItem({ reasons: ["NOT_PUBLIC_OR_NOT_FOUND", "SALES_STOPPED"] })])),
    ).toBe(false);
  });

  it("TC-API-005-202 refuses a negative or fractional maximum", () => {
    for (const max of [-1, 0.5, "1", null, Number.NaN, INT_MAX + 1])
      expect(accepts(response([outItem({ max_purchasable_quantity: max })])), String(max)).toBe(
        false,
      );
  });

  // Review finding B (SPEC-110 API-PUR-ELG-001 Reasons): the max is 0 for a target that is not public or
  // not found, and while it cannot be purchased now. SOLD_OUT, SLOT_UNAVAILABLE and PAYMENT_WINDOW_TOO_SHORT
  // are 0 in packages/domain's evaluatePurchaseEligibility in every case, so they are in the same set.
  // INSUFFICIENT_QUANTITY and PURCHASE_LIMIT_EXCEEDED can come with a positive max (a smaller quantity).
  const ZERO_MAX_REASONS = [
    "NOT_PUBLIC_OR_NOT_FOUND",
    "SALES_NOT_STARTED",
    "SALES_CLOSED",
    "SALES_STOPPED",
    "SOLD_OUT",
    "SLOT_UNAVAILABLE",
    "PAYMENT_WINDOW_TOO_SHORT",
  ] as const;
  const POSITIVE_MAX_REASONS = ["INSUFFICIENT_QUANTITY", "PURCHASE_LIMIT_EXCEEDED"] as const;

  it.each(ZERO_MAX_REASONS)(
    "TC-API-005-202 refuses a maximum of 1 on an item whose reasons include %s, and accepts 0",
    (reason) => {
      expect(accepts(response([outItem({ reasons: [reason], max_purchasable_quantity: 1 })]))).toBe(
        false,
      );
      expect(accepts(response([outItem({ reasons: [reason], max_purchasable_quantity: 0 })]))).toBe(
        true,
      );
    },
  );

  it("TC-API-005-202 refuses a positive maximum when a zero-maximum reason is one of several reasons, on any kind", () => {
    for (const kind of ["ENTRY", "GOODS", "KARAOKE"])
      for (const reasons of [
        ["SALES_STOPPED", "PURCHASE_LIMIT_EXCEEDED"],
        ["SOLD_OUT", "PURCHASE_LIMIT_EXCEEDED"],
        ["INSUFFICIENT_QUANTITY", "PURCHASE_LIMIT_EXCEEDED", "SLOT_UNAVAILABLE"],
        ["SALES_NOT_STARTED", "SALES_STOPPED", "INSUFFICIENT_QUANTITY"],
      ])
        expect(
          accepts(response([outItem({ kind, reasons, max_purchasable_quantity: 1 })])),
          `${kind} ${reasons.join(",")}`,
        ).toBe(false);
  });

  it("TC-API-005-202 refuses a positive maximum with a zero-maximum reason in a later item (every item is checked)", () => {
    expect(
      accepts(
        response([
          outItem({ purchasable: true, reasons: [], max_purchasable_quantity: 4 }),
          outItem({ target_ref: REF_B, reasons: ["SALES_CLOSED"], max_purchasable_quantity: 2 }),
        ]),
      ),
    ).toBe(false);
  });

  // Review finding (PR #109): a requested quantity is at least 1 and a purchasable item's request is within its
  // maximum (SPEC-110 API-PUR-ELG-001 Response 200), so a purchasable item cannot have a maximum of 0.
  it("TC-API-005-202 refuses a purchasable item whose maximum is 0, and accepts 1 or more", () => {
    for (const kind of ["ENTRY", "GOODS", "KARAOKE"])
      expect(
        accepts(
          response([
            outItem({ kind, purchasable: true, reasons: [], max_purchasable_quantity: 0 }),
          ]),
        ),
        kind,
      ).toBe(false);
    expect(
      accepts(response([outItem({ purchasable: true, reasons: [], max_purchasable_quantity: 1 })])),
    ).toBe(true);
    expect(
      accepts(
        response([
          outItem({ kind: "GOODS", purchasable: true, reasons: [], max_purchasable_quantity: 7 }),
        ]),
      ),
    ).toBe(true);
  });

  it.each(POSITIVE_MAX_REASONS)(
    "TC-API-005-202 still accepts a positive maximum on an item whose only reason is %s",
    (reason) => {
      expect(accepts(response([outItem({ reasons: [reason], max_purchasable_quantity: 3 })]))).toBe(
        true,
      );
      expect(accepts(response([outItem({ reasons: [reason], max_purchasable_quantity: 0 })]))).toBe(
        true,
      );
    },
  );

  it("TC-API-005-202 accepts a positive maximum with INSUFFICIENT_QUANTITY and PURCHASE_LIMIT_EXCEEDED together", () => {
    expect(
      accepts(
        response([
          outItem({
            reasons: ["INSUFFICIENT_QUANTITY", "PURCHASE_LIMIT_EXCEEDED"],
            max_purchasable_quantity: 2,
          }),
        ]),
      ),
    ).toBe(true);
  });

  it("TC-API-005-202 refuses an upper-case or non-canonical target_ref and an unknown kind", () => {
    for (const target of [REF_UPPER, "00000000-0000-0000-0000-000000000000", "not-a-uuid"])
      expect(accepts(response([outItem({ target_ref: target })])), target).toBe(false);
    expect(accepts(response([outItem({ kind: "TICKET" })]))).toBe(false);
  });

  it("TC-API-005-202 refuses zero items, more than fifty items, and a non-array", () => {
    expect(accepts(response([]))).toBe(false);
    const many = Array.from({ length: 51 }, (_unused, n) =>
      outItem({ target_ref: ref(0x100 + n) }),
    );
    expect(accepts(response(many))).toBe(false);
    expect(accepts(response(outItem()))).toBe(false);
  });
});
