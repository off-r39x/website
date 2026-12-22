import {
  orderOutcomeOf,
  orderRefParamSchema,
  orderStatusResponseSchema,
} from "@off-r39x/api-contract";
import { notificationSummaryOf } from "@off-r39x/application";
import { describe, expect, it } from "vitest";

// PR-L1-2e-1a C1 (TC-API-003-206, TC-API-008-201, G1): the response schema and the state-to-outcome table of
// API-ORD-003 (SPEC-110 §31, UCR-110-019, §9 publicRefInput) and the pure notification summary projection
// (SPEC-120 §7.2, EML-NTF-003; plan O-24). Written before any of it exists (packages/api-contract has no
// orderStatusResponseSchema, packages/application has no notificationSummaryOf), so every case fails with a missing
// export until PR-L1-2e-1a C4. Decisions of the user (G-a 2026-12-06): Q13-A the response has no support_reference and
// a schema refuses it as an unknown key; Q14(c)-A a Receipt URL must be an absolute https: URL. Synthetic values only;
// no clock, network or database.

const ref = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const ORDER_REF = ref(0x501);
const money = (amount: string) => ({ amount, currency: "JPY" });
const URL_OK = "https://receipt.example.test/r/synthetic-order-501";

const STATES = [
  "PREPARED",
  "AWAITING_PAYMENT",
  "CONFIRMED",
  "PAYMENT_FAILED",
  "CANCELED",
  "EXPIRED",
  "REVIEW_REQUIRED",
] as const;
type State = (typeof STATES)[number];
// SPEC-110 §31 (API-ORD-001 "outcome"): PREPARED / AWAITING_PAYMENT -> PENDING, CONFIRMED -> CONFIRMED,
// PAYMENT_FAILED / CANCELED / EXPIRED -> TERMINAL_FAILURE, REVIEW_REQUIRED -> REVIEW_REQUIRED.
const OUTCOME: Record<State, string> = {
  PREPARED: "PENDING",
  AWAITING_PAYMENT: "PENDING",
  CONFIRMED: "CONFIRMED",
  PAYMENT_FAILED: "TERMINAL_FAILURE",
  CANCELED: "TERMINAL_FAILURE",
  EXPIRED: "TERMINAL_FAILURE",
  REVIEW_REQUIRED: "REVIEW_REQUIRED",
};

const line = (overrides: Record<string, unknown> = {}) => ({
  line_no: 1,
  kind: "ENTRY",
  target_ref: ref(0x511),
  name: "synthetic-entry-ticket",
  quantity: 2,
  unit_price: money("3000"),
  subtotal: money("6000"),
  slot: null,
  ...overrides,
});

/** A correct body of the given state: filled entitlements and receipt for CONFIRMED only. */
const body = (state: State, overrides: Record<string, unknown> = {}) => ({
  order_ref: ORDER_REF,
  purpose: "ENTRY_GOODS_PURCHASE",
  state,
  outcome: OUTCOME[state],
  created_at: "2026-12-01T01:02:03.456Z",
  total: money("7500"),
  items: [line(), line({ line_no: 2, kind: "GOODS", target_ref: ref(0x512), quantity: 1 })],
  notification_summary: { status: "NONE" },
  receipt: state === "CONFIRMED" ? { url: URL_OK } : null,
  entitlements:
    state === "CONFIRMED"
      ? {
          entry_ticket_refs: [ref(0x521), ref(0x522)],
          reservation_ref: null,
          goods_item_refs: [ref(0x531)],
        }
      : { entry_ticket_refs: [], reservation_ref: null, goods_item_refs: [] },
  ...overrides,
});
const parses = (value: unknown) => orderStatusResponseSchema.safeParse(value).success;

describe("TC-API-003-206 orderOutcomeOf is the SPEC-110 §31 correspondence for all seven states (API-ORD-003, BR-ORD-004)", () => {
  for (const state of STATES)
    it(`TC-API-003-206 ${state} -> ${OUTCOME[state]}`, () => {
      expect(orderOutcomeOf(state)).toBe(OUTCOME[state]);
    });
});

describe("TC-API-003-206 the response schema accepts a correct body of each state (SPEC-110 §31, DEV-API-003)", () => {
  for (const state of STATES)
    it(`TC-API-003-206 accepts a ${state} body, with every key present`, () => {
      expect(parses(body(state))).toBe(true);
    });

  it("TC-API-003-206 accepts an unavailable notification summary (null), a CONFIRMED body with no Receipt (null) and a KARAOKE-shaped slot", () => {
    expect(parses(body("CONFIRMED", { notification_summary: null }))).toBe(true);
    expect(parses(body("CONFIRMED", { receipt: null }))).toBe(true);
    for (const status of ["NONE", "PENDING", "SENT", "ATTENTION_REQUIRED"])
      expect(parses(body("AWAITING_PAYMENT", { notification_summary: { status } }))).toBe(true);
    expect(
      parses(
        body("CONFIRMED", {
          items: [
            line({
              kind: "KARAOKE",
              quantity: 1,
              slot: {
                usage_start: "2026-12-20T03:00:00.000Z",
                usage_end: "2026-12-20T03:30:00.000Z",
              },
            }),
          ],
        }),
      ),
    ).toBe(true);
  });

  it("TC-API-003-206 accepts every Purpose and an empty reservation / ticket / goods list for a CONFIRMED Order", () => {
    for (const purpose of [
      "ENTRY_TICKET_PURCHASE",
      "KARAOKE_PURCHASE",
      "GOODS_PURCHASE",
      "ENTRY_GOODS_PURCHASE",
    ])
      expect(parses(body("CONFIRMED", { purpose }))).toBe(true);
    expect(
      parses(
        body("CONFIRMED", {
          entitlements: { entry_ticket_refs: [], reservation_ref: null, goods_item_refs: [] },
        }),
      ),
    ).toBe(true);
  });
});

// PR-L1-2e-1a review (plan v6.3, C-1a-K): a KARAOKE line carries its Slot's usage window in every State (SPEC-110 §31
// lines 1045-1046) and the Karaoke Reservation's reference is shown only for a CONFIRMED KARAOKE_PURCHASE (line 1049).
const SLOT = { usage_start: "2026-12-20T03:00:00.000Z", usage_end: "2026-12-20T03:30:00.000Z" };
const karaokeLine = (overrides: Record<string, unknown> = {}) =>
  line({ kind: "KARAOKE", target_ref: ref(0x513), quantity: 1, slot: SLOT, ...overrides });
const karaokeBody = (state: State, overrides: Record<string, unknown> = {}) =>
  body(state, {
    purpose: "KARAOKE_PURCHASE",
    items: [karaokeLine()],
    total: money("3000"),
    entitlements:
      state === "CONFIRMED"
        ? { entry_ticket_refs: [], reservation_ref: ref(0x541), goods_item_refs: [] }
        : { entry_ticket_refs: [], reservation_ref: null, goods_item_refs: [] },
    ...overrides,
  });

describe("TC-API-003-206 a Karaoke body: the slot of a KARAOKE line and the reservation_ref (SPEC-110 §31, BR-ORD-004; plan C-1a-K)", () => {
  for (const state of STATES)
    it(`TC-API-003-206 accepts a ${state} KARAOKE_PURCHASE body whose KARAOKE line has a slot`, () => {
      expect(parses(karaokeBody(state))).toBe(true);
    });

  it("TC-API-003-206 accepts a CONFIRMED KARAOKE_PURCHASE body with a lower-case reservation_ref and with a null one (Q15(a)-A)", () => {
    expect(parses(karaokeBody("CONFIRMED"))).toBe(true);
    expect(
      parses(
        karaokeBody("CONFIRMED", {
          entitlements: { entry_ticket_refs: [], reservation_ref: null, goods_item_refs: [] },
        }),
      ),
    ).toBe(true);
  });

  it("TC-API-003-206 refuses a reservation_ref that is not a lower-case UUID", () => {
    const lettered = ref(0x5ab);
    expect(lettered.toUpperCase()).not.toBe(lettered);
    for (const reservation_ref of [lettered.toUpperCase(), "not-a-uuid", 1])
      expect(
        parses(
          karaokeBody("CONFIRMED", {
            entitlements: { entry_ticket_refs: [], reservation_ref, goods_item_refs: [] },
          }),
        ),
        String(reservation_ref),
      ).toBe(false);
  });

  it("TC-API-003-206 refuses a KARAOKE line whose slot is null, in every State", () => {
    for (const state of STATES)
      expect(parses(karaokeBody(state, { items: [karaokeLine({ slot: null })] })), state).toBe(
        false,
      );
  });

  it("TC-API-003-206 refuses an ENTRY or GOODS line that has a slot, in every State", () => {
    for (const state of STATES)
      for (const kind of ["ENTRY", "GOODS"])
        expect(
          parses(body(state, { items: [line({ kind, slot: SLOT })] })),
          `${state} ${kind}`,
        ).toBe(false);
  });

  it("TC-API-003-206 refuses a reservation_ref in a CONFIRMED body whose Purpose is not KARAOKE_PURCHASE", () => {
    for (const purpose of ["ENTRY_TICKET_PURCHASE", "GOODS_PURCHASE", "ENTRY_GOODS_PURCHASE"])
      expect(
        parses(
          body("CONFIRMED", {
            purpose,
            entitlements: {
              entry_ticket_refs: [],
              reservation_ref: ref(0x541),
              goods_item_refs: [],
            },
          }),
        ),
        purpose,
      ).toBe(false);
  });

  it("TC-API-003-206 refuses a slot with an unknown key, a missing key, or a usage time that is not a UTC instant in milliseconds", () => {
    const bad: Record<string, unknown>[] = [
      { ...SLOT, extra: 1 },
      { usage_start: SLOT.usage_start },
      { usage_end: SLOT.usage_end },
      { ...SLOT, usage_start: "2026-12-20T03:00:00Z" },
      { ...SLOT, usage_end: "2026-12-20T03:30:00.5Z" },
      { ...SLOT, usage_start: "2026-12-20T12:00:00.000+09:00" },
      { ...SLOT, usage_end: 1797000000000 },
      {},
    ];
    for (const slot of bad)
      expect(
        parses(karaokeBody("CONFIRMED", { items: [karaokeLine({ slot })] })),
        JSON.stringify(slot),
      ).toBe(false);
  });
});

describe("TC-API-003-206 the response schema refuses what a state may not show (BR-ORD-004, PAY-BRW-003)", () => {
  it("TC-API-003-206 an outcome that does not belong to the state is refused, in every combination", () => {
    for (const state of STATES)
      for (const outcome of new Set(Object.values(OUTCOME)))
        expect(parses(body(state, { outcome })), `${state} / ${outcome}`).toBe(
          outcome === OUTCOME[state],
        );
    expect(parses(body("CONFIRMED", { outcome: "SUCCESS" }))).toBe(false);
  });

  it("TC-API-003-206 a state other than CONFIRMED with a Receipt is refused", () => {
    for (const state of STATES.filter((value) => value !== "CONFIRMED"))
      expect(parses(body(state, { receipt: { url: URL_OK } })), state).toBe(false);
  });

  it("TC-API-003-206 a state other than CONFIRMED with a non-empty entitlement (ticket, reservation or goods item) is refused", () => {
    for (const state of STATES.filter((value) => value !== "CONFIRMED"))
      for (const entitlements of [
        { entry_ticket_refs: [ref(0x521)], reservation_ref: null, goods_item_refs: [] },
        { entry_ticket_refs: [], reservation_ref: ref(0x541), goods_item_refs: [] },
        { entry_ticket_refs: [], reservation_ref: null, goods_item_refs: [ref(0x531)] },
      ])
        expect(parses(body(state, { entitlements })), state).toBe(false);
  });

  it("TC-API-003-206 a state value outside the seven, and a Purpose outside the four, are refused", () => {
    expect(parses({ ...body("CONFIRMED"), state: "COMPLETED" })).toBe(false);
    expect(parses({ ...body("CONFIRMED"), state: "confirmed" })).toBe(false);
    expect(parses(body("CONFIRMED", { purpose: "TICKET_PURCHASE" }))).toBe(false);
  });
});

describe("TC-API-003-206 the response schema is strict and every key is required (SPEC-110 §31, DEV-API-003, Q13-A)", () => {
  it("TC-API-003-206 an unknown key is refused at every level, support_reference included (Q13-A)", () => {
    expect(parses({ ...body("CONFIRMED"), support_reference: null })).toBe(false);
    expect(parses({ ...body("REVIEW_REQUIRED"), support_reference: null })).toBe(false);
    expect(parses({ ...body("CONFIRMED"), customer_profile_id: "1" })).toBe(false);
    expect(parses({ ...body("CONFIRMED"), id: 1 })).toBe(false);
    expect(parses(body("CONFIRMED", { total: { ...money("7500"), extra: 1 } }))).toBe(false);
    expect(
      parses(body("CONFIRMED", { items: [line({ stripe_checkout_session_id: "cs_test_x" })] })),
    ).toBe(false);
    expect(
      parses(body("CONFIRMED", { notification_summary: { status: "SENT", recipient: "x" } })),
    ).toBe(false);
    expect(parses(body("CONFIRMED", { receipt: { url: URL_OK, id: "1" } }))).toBe(false);
    expect(
      parses(
        body("CONFIRMED", {
          entitlements: {
            entry_ticket_refs: [],
            reservation_ref: null,
            goods_item_refs: [],
            qr: "x",
          },
        }),
      ),
    ).toBe(false);
  });

  it("TC-API-003-206 a missing key is refused: each top-level key, each line key (slot included), and a null is not an omission", () => {
    for (const key of Object.keys(body("CONFIRMED"))) {
      const without: Record<string, unknown> = { ...body("CONFIRMED") };
      delete without[key];
      expect(parses(without), key).toBe(false);
    }
    for (const key of Object.keys(line())) {
      const without: Record<string, unknown> = line();
      delete without[key];
      expect(parses(body("CONFIRMED", { items: [without] })), `item.${key}`).toBe(false);
    }
    expect(parses(body("CONFIRMED", { notification_summary: undefined }))).toBe(false);
    expect(parses(body("CONFIRMED", { receipt: undefined }))).toBe(false);
    expect(parses(body("CONFIRMED", { entitlements: { entry_ticket_refs: [] } }))).toBe(false);
  });

  it("TC-API-003-206 an order_ref or a target_ref in upper case, a ticket ref that is not a UUID and a nil UUID are refused", () => {
    // The refs carry hexadecimal letters so that toUpperCase() really changes them.
    const lettered = ref(0x5ab);
    expect(lettered.toUpperCase()).not.toBe(lettered);
    expect(parses(body("CONFIRMED", { order_ref: lettered }))).toBe(true);
    expect(parses(body("CONFIRMED", { order_ref: lettered.toUpperCase() }))).toBe(false);
    expect(parses(body("CONFIRMED", { order_ref: "not-a-uuid" }))).toBe(false);
    const letteredTarget = ref(0x5bc);
    expect(letteredTarget.toUpperCase()).not.toBe(letteredTarget);
    expect(parses(body("CONFIRMED", { items: [line({ target_ref: letteredTarget })] }))).toBe(true);
    expect(
      parses(body("CONFIRMED", { items: [line({ target_ref: letteredTarget.toUpperCase() })] })),
    ).toBe(false);
    expect(
      parses(
        body("CONFIRMED", {
          entitlements: {
            entry_ticket_refs: ["1"],
            reservation_ref: null,
            goods_item_refs: [],
          },
        }),
      ),
    ).toBe(false);
  });

  it("TC-API-003-206 Money must be a decimal string with a three-letter currency, not a number", () => {
    expect(parses(body("CONFIRMED", { total: { amount: 7500, currency: "JPY" } }))).toBe(false);
    expect(parses(body("CONFIRMED", { total: money("07500") }))).toBe(false);
    expect(parses(body("CONFIRMED", { total: money("-1") }))).toBe(false);
    expect(parses(body("CONFIRMED", { total: money("75.5") }))).toBe(false);
    expect(parses(body("CONFIRMED", { total: { amount: "7500", currency: "jpy" } }))).toBe(false);
    expect(
      parses(
        body("CONFIRMED", { items: [line({ unit_price: { amount: 3000, currency: "JPY" } })] }),
      ),
    ).toBe(false);
    expect(parses(body("CONFIRMED", { items: [line({ subtotal: money("6000.0") })] }))).toBe(false);
  });

  it("TC-API-003-206 created_at must be a UTC instant in milliseconds", () => {
    for (const created_at of [
      "2026-12-01T01:02:03Z",
      "2026-12-01T01:02:03.4Z",
      "2026-12-01T01:02:03.456+09:00",
      "2026-12-01 01:02:03.456Z",
      "2026-13-01T01:02:03.456Z",
      1796000000000,
    ])
      expect(parses(body("CONFIRMED", { created_at })), String(created_at)).toBe(false);
  });

  it("TC-API-003-206 a line needs a positive integer line_no and quantity, a string name and a known kind", () => {
    for (const bad of [
      { line_no: 0 },
      { line_no: 1.5 },
      { quantity: 0 },
      { quantity: -1 },
      { quantity: 1.5 },
      { name: null },
      { name: 1 },
      { kind: "TICKET" },
    ])
      expect(parses(body("CONFIRMED", { items: [line(bad)] })), JSON.stringify(bad)).toBe(false);
    const withoutName: Record<string, unknown> = line();
    delete withoutName.name;
    expect(parses(body("CONFIRMED", { items: [withoutName] }))).toBe(false);
  });

  it("TC-API-003-206 a line whose name is the empty string is accepted and stays empty (SPEC-100 section 17 item_name_snapshot is text NOT NULL with no length rule; PR #151 review)", () => {
    for (const items of [[line({ name: "" })], [karaokeLine({ name: "" })]]) {
      const parsed = orderStatusResponseSchema.safeParse(body("CONFIRMED", { items }));
      expect(parsed.success).toBe(true);
      if (parsed.success) expect(parsed.data.items[0]?.name).toBe("");
    }
  });

  it("TC-API-003-206 a notification summary status outside the four is refused", () => {
    for (const status of ["FAILED_RETRYABLE", "CANCELED", "sent", "", 1, null])
      expect(parses(body("CONFIRMED", { notification_summary: { status } })), String(status)).toBe(
        false,
      );
  });

  it("TC-API-003-206 a Receipt URL must be an absolute https: URL (Q14(c)-A): http:, a relative path, a bare string and another scheme are refused", () => {
    expect(parses(body("CONFIRMED", { receipt: { url: URL_OK } }))).toBe(true);
    expect(parses(body("CONFIRMED", { receipt: { url: `${URL_OK}?s=ap` } }))).toBe(true);
    for (const url of [
      "http://receipt.example.test/r/synthetic-order-501",
      "/r/synthetic-order-501",
      "receipt.example.test/r/synthetic-order-501",
      "//receipt.example.test/r/synthetic-order-501",
      "javascript:void(0)",
      "data:text/plain,synthetic",
      "ftp://receipt.example.test/r/synthetic-order-501",
      "",
    ])
      expect(parses(body("CONFIRMED", { receipt: { url } })), url).toBe(false);
  });
});

describe("TC-API-003-206 orderRefParamSchema (SPEC-110 §9 publicRefInput)", () => {
  const parse = (value: unknown) => orderRefParamSchema.safeParse(value);

  it("TC-API-003-206 lower-cases an upper-case UUID and keeps a lower-case one", () => {
    expect(parse(ORDER_REF.toUpperCase())).toEqual({ success: true, data: ORDER_REF });
    expect(parse(ORDER_REF)).toEqual({ success: true, data: ORDER_REF });
    expect(parse("ABCDEF00-0000-4000-8000-0000000000AB")).toEqual({
      success: true,
      data: "abcdef00-0000-4000-8000-0000000000ab",
    });
  });

  it("TC-API-003-206 refuses the nil UUID, the max UUID, a malformed value, surrounding spaces, a 37-character value and a non-string", () => {
    for (const value of [
      "00000000-0000-0000-0000-000000000000",
      "ffffffff-ffff-ffff-ffff-ffffffffffff",
      "FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF",
      "not-a-uuid",
      "",
      ` ${ORDER_REF}`,
      `${ORDER_REF} `,
      `${ORDER_REF}0`,
      ORDER_REF.replaceAll("-", ""),
      undefined,
      null,
      1,
    ])
      expect(parse(value).success, String(value)).toBe(false);
  });
});

// ---- TC-API-008-201 ----------------------------------------------------------------------------------------------

type Purpose = "ENTRY_TICKET_PURCHASE" | "GOODS_PURCHASE" | "ENTRY_GOODS_PURCHASE";
type AnyPurpose = Purpose | "KARAOKE_PURCHASE";
const TARGET_TYPE: Record<AnyPurpose, string> = {
  ENTRY_TICKET_PURCHASE: "ENTRY_PURCHASE_CONFIRMED",
  GOODS_PURCHASE: "GOODS_PURCHASE_CONFIRMED",
  ENTRY_GOODS_PURCHASE: "ENTRY_GOODS_PURCHASE_CONFIRMED",
  KARAOKE_PURCHASE: "KARAOKE_RESERVATION_CONFIRMED",
};
// The three Purposes that have no Reservation; Karaoke is covered by its own cases below (plan v6.3, step 6).
const PURPOSES: Purpose[] = ["ENTRY_TICKET_PURCHASE", "GOODS_PURCHASE", "ENTRY_GOODS_PURCHASE"];
// A type that is none of the Purpose's own (SPEC-120 §9): never counted.
const foreignType = (purpose: Purpose) =>
  purpose === "GOODS_PURCHASE" ? "ENTRY_PURCHASE_CONFIRMED" : "GOODS_PURCHASE_CONFIRMED";
type Status = "NONE" | "PENDING" | "SENT" | "ATTENTION_REQUIRED";
const NOTIFICATION_STATES = ["PENDING", "SENT", "FAILED_RETRYABLE", "CANCELED"] as const;
type NotificationState = (typeof NOTIFICATION_STATES)[number];
const row = (type: string, state: string) => ({ type, state });
const subsets = (): NotificationState[][] =>
  Array.from({ length: 1 << NOTIFICATION_STATES.length }, (_, mask) =>
    NOTIFICATION_STATES.filter((_, index) => (mask & (1 << index)) !== 0),
  );
// reservationCanceled: the Order's Karaoke Reservation is CANCELED (read in the same statement as the rows).
const summary = (
  purpose: AnyPurpose,
  confirmed: boolean,
  requests: readonly { type: string; state: string }[],
  reservationCanceled = false,
): Status => notificationSummaryOf({ purpose, confirmed, reservationCanceled, requests }) as Status;

/**
 * The rule written out from plan C-1a step 6 / O-24, over the own-type rows only: (1) a FAILED_RETRYABLE ->
 * ATTENTION_REQUIRED; (2) a confirmed Order with no row left once CANCELED rows are removed -> ATTENTION_REQUIRED
 * (a missing request); (3) PENDING; (4) SENT; (5) NONE.
 */
function expected(confirmed: boolean, states: readonly NotificationState[]): Status {
  const live = states.filter((state) => state !== "CANCELED");
  if (states.includes("FAILED_RETRYABLE")) return "ATTENTION_REQUIRED";
  if (confirmed && live.length === 0) return "ATTENTION_REQUIRED";
  if (live.includes("PENDING")) return "PENDING";
  if (live.includes("SENT")) return "SENT";
  return "NONE";
}

/**
 * The same rule for KARAOKE_PURCHASE (plan v6.3, step 6 (2) and K-4): the one exception to (2) is the legitimate
 * suppression of SPEC-120 §32.1 / §34.3, a CANCELED Reservation with at least one CANCELED own-type row.
 */
function expectedKaraoke(
  confirmed: boolean,
  reservationCanceled: boolean,
  states: readonly NotificationState[],
): Status {
  const live = states.filter((state) => state !== "CANCELED");
  if (states.includes("FAILED_RETRYABLE")) return "ATTENTION_REQUIRED";
  if (confirmed && live.length === 0) {
    const suppressed = reservationCanceled && states.includes("CANCELED");
    return suppressed ? "NONE" : "ATTENTION_REQUIRED";
  }
  if (live.includes("PENDING")) return "PENDING";
  if (live.includes("SENT")) return "SENT";
  return "NONE";
}

describe("TC-API-008-201 notificationSummaryOf (SPEC-120 §7.2 owner projection, EML-NTF-003, plan O-24)", () => {
  it("TC-API-008-201 named cases for each Purpose: no rows, one row of each state, and the CANCELED-only case, with the Order confirmed or not", () => {
    for (const purpose of PURPOSES) {
      const own = TARGET_TYPE[purpose];
      expect(summary(purpose, false, []), `${purpose} unconfirmed, none`).toBe("NONE");
      expect(summary(purpose, true, []), `${purpose} confirmed, none`).toBe("ATTENTION_REQUIRED");
      for (const confirmed of [false, true]) {
        expect(summary(purpose, confirmed, [row(own, "PENDING")])).toBe("PENDING");
        expect(summary(purpose, confirmed, [row(own, "SENT")])).toBe("SENT");
        expect(summary(purpose, confirmed, [row(own, "FAILED_RETRYABLE")])).toBe(
          "ATTENTION_REQUIRED",
        );
      }
      expect(summary(purpose, true, [row(own, "CANCELED")]), `${purpose} all canceled`).toBe(
        "ATTENTION_REQUIRED",
      );
      expect(summary(purpose, false, [row(own, "CANCELED")]), `${purpose} canceled, not yet`).toBe(
        "NONE",
      );
    }
  });

  it("TC-API-008-201 priority: FAILED_RETRYABLE beats SENT and PENDING, PENDING beats SENT, a CANCELED row does not hide a SENT one", () => {
    for (const purpose of PURPOSES) {
      const own = TARGET_TYPE[purpose];
      for (const confirmed of [false, true]) {
        expect(summary(purpose, confirmed, [row(own, "SENT"), row(own, "FAILED_RETRYABLE")])).toBe(
          "ATTENTION_REQUIRED",
        );
        expect(
          summary(purpose, confirmed, [row(own, "PENDING"), row(own, "FAILED_RETRYABLE")]),
        ).toBe("ATTENTION_REQUIRED");
        expect(summary(purpose, confirmed, [row(own, "SENT"), row(own, "PENDING")])).toBe(
          "PENDING",
        );
        expect(summary(purpose, confirmed, [row(own, "PENDING"), row(own, "SENT")])).toBe(
          "PENDING",
        );
        expect(summary(purpose, confirmed, [row(own, "CANCELED"), row(own, "SENT")])).toBe("SENT");
        expect(summary(purpose, confirmed, [row(own, "SENT"), row(own, "SENT")])).toBe("SENT");
      }
    }
  });

  it("TC-API-008-201 rows of a type that is not the Purpose's own are ignored, FAILED_RETRYABLE ones too (and so a confirmed Order with only those has no request)", () => {
    for (const purpose of PURPOSES) {
      const other = foreignType(purpose);
      for (const state of NOTIFICATION_STATES) {
        expect(summary(purpose, false, [row(other, state)]), `${purpose} ${state}`).toBe("NONE");
        expect(summary(purpose, true, [row(other, state)]), `${purpose} ${state}`).toBe(
          "ATTENTION_REQUIRED",
        );
      }
      expect(
        summary(purpose, true, [row(other, "FAILED_RETRYABLE"), row(TARGET_TYPE[purpose], "SENT")]),
      ).toBe("SENT");
      expect(
        summary(purpose, false, [
          row("ORDER_REFUND_SUCCEEDED", "PENDING"),
          row("KARAOKE_RESERVATION_CONFIRMED", "SENT"),
        ]),
      ).toBe("NONE");
    }
  });

  it("TC-API-008-201 every subset of the four states (own type), for the three Purposes and both values of confirmed, follows the written rule", () => {
    let checked = 0;
    for (const purpose of PURPOSES)
      for (const confirmed of [false, true])
        for (const states of subsets()) {
          const requests = states.map((state) => row(TARGET_TYPE[purpose], state));
          expect(
            summary(purpose, confirmed, requests),
            `${purpose} confirmed=${confirmed} [${states.join(",")}]`,
          ).toBe(expected(confirmed, states));
          checked += 1;
        }
    expect(checked).toBe(3 * 2 * 16);
  });

  it("TC-API-008-201 reservationCanceled is ignored by the three Purposes that have no Reservation: 3 x 2 x 16 results equal the ones with it false", () => {
    let checked = 0;
    for (const purpose of PURPOSES)
      for (const confirmed of [false, true])
        for (const states of subsets()) {
          const requests = states.map((state) => row(TARGET_TYPE[purpose], state));
          expect(
            summary(purpose, confirmed, requests, true),
            `${purpose} confirmed=${confirmed} [${states.join(",")}]`,
          ).toBe(summary(purpose, confirmed, requests, false));
          expect(summary(purpose, confirmed, requests, true)).toBe(expected(confirmed, states));
          checked += 1;
        }
    expect(checked).toBe(3 * 2 * 16);
  });

  it("TC-API-008-201 KARAOKE_PURCHASE: all 64 combinations of confirmed, reservationCanceled and the subset of the four own-type states follow the written rule (step 6 (2) exception included)", () => {
    let checked = 0;
    for (const confirmed of [false, true])
      for (const reservationCanceled of [false, true])
        for (const states of subsets()) {
          const requests = states.map((state) => row(TARGET_TYPE.KARAOKE_PURCHASE, state));
          expect(
            summary("KARAOKE_PURCHASE", confirmed, requests, reservationCanceled),
            `confirmed=${confirmed} reservationCanceled=${reservationCanceled} [${states.join(",")}]`,
          ).toBe(expectedKaraoke(confirmed, reservationCanceled, states));
          checked += 1;
        }
    expect(checked).toBe(64);
  });

  it("TC-API-008-201 KARAOKE_PURCHASE named cases: a CANCELED Reservation with only CANCELED rows is a legitimate suppression (NONE); a missing request, an active Reservation or a CANCELED row beside a live one is not", () => {
    const own = TARGET_TYPE.KARAOKE_PURCHASE;
    // Legitimate suppression (SPEC-120 §32.1, §34.3).
    expect(summary("KARAOKE_PURCHASE", true, [row(own, "CANCELED")], true)).toBe("NONE");
    expect(
      summary("KARAOKE_PURCHASE", true, [row(own, "CANCELED"), row(own, "CANCELED")], true),
    ).toBe("NONE");
    // K-4 (i): no own row at all is a missing request, not a suppression.
    expect(summary("KARAOKE_PURCHASE", true, [], true)).toBe("ATTENTION_REQUIRED");
    // K-4 (ii): the live rows decide as usual.
    expect(summary("KARAOKE_PURCHASE", true, [row(own, "CANCELED"), row(own, "SENT")], true)).toBe(
      "SENT",
    );
    expect(
      summary("KARAOKE_PURCHASE", true, [row(own, "CANCELED"), row(own, "FAILED_RETRYABLE")], true),
    ).toBe("ATTENTION_REQUIRED");
    expect(summary("KARAOKE_PURCHASE", true, [row(own, "PENDING")], true)).toBe("PENDING");
    // The Reservation is active: all CANCELED is a missing request.
    expect(summary("KARAOKE_PURCHASE", true, [row(own, "CANCELED")], false)).toBe(
      "ATTENTION_REQUIRED",
    );
    // Rows of KARAOKE_RESERVATION_CANCELED are never counted, whatever their State (K-4 (iv)).
    for (const state of NOTIFICATION_STATES) {
      const canceled = [row("KARAOKE_RESERVATION_CANCELED", state)];
      for (const reservationCanceled of [false, true]) {
        expect(summary("KARAOKE_PURCHASE", true, canceled, reservationCanceled), state).toBe(
          "ATTENTION_REQUIRED",
        );
        expect(summary("KARAOKE_PURCHASE", false, canceled, reservationCanceled), state).toBe(
          "NONE",
        );
      }
    }
    // A CANCELED KARAOKE_RESERVATION_CONFIRMED beside a KARAOKE_RESERVATION_CANCELED one is still a suppression.
    expect(
      summary(
        "KARAOKE_PURCHASE",
        true,
        [row(own, "CANCELED"), row("KARAOKE_RESERVATION_CANCELED", "SENT")],
        true,
      ),
    ).toBe("NONE");
  });

  it("TC-API-008-201 KARAOKE_PURCHASE ignores rows of the other Purposes' types, and the Entry / Goods types ignore a Karaoke row", () => {
    for (const confirmed of [false, true])
      for (const reservationCanceled of [false, true])
        for (const type of [
          "ENTRY_PURCHASE_CONFIRMED",
          "GOODS_PURCHASE_CONFIRMED",
          "ENTRY_GOODS_PURCHASE_CONFIRMED",
        ])
          for (const state of NOTIFICATION_STATES)
            expect(
              summary("KARAOKE_PURCHASE", confirmed, [row(type, state)], reservationCanceled),
              `${type} ${state}`,
            ).toBe(confirmed ? "ATTENTION_REQUIRED" : "NONE");
    for (const purpose of PURPOSES)
      for (const state of NOTIFICATION_STATES)
        expect(
          summary(purpose, true, [row("KARAOKE_RESERVATION_CONFIRMED", state)], true),
          `${purpose} ${state}`,
        ).toBe("ATTENTION_REQUIRED");
  });

  it("TC-API-008-201 a Purpose outside the four (cast) is a RangeError whatever else is given", () => {
    for (const purpose of ["TICKET_PURCHASE", "", "karaoke_purchase", "ENTRY_PURCHASE"])
      for (const confirmed of [false, true])
        for (const requests of [[], [row("KARAOKE_RESERVATION_CONFIRMED", "SENT")]])
          expect(
            () =>
              notificationSummaryOf({
                purpose: purpose as unknown as Purpose,
                confirmed,
                reservationCanceled: false,
                requests,
              }),
            purpose,
          ).toThrow(RangeError);
  });

  it("TC-API-008-201 a state outside the four (a defect: the table has a CHECK) is a RangeError, not NONE", () => {
    for (const purpose of PURPOSES)
      for (const state of ["QUEUED", "pending", "", "FAILED", "FAILED_PERMANENT"])
        expect(() => summary(purpose, true, [row(TARGET_TYPE[purpose], state)]), state).toThrow(
          RangeError,
        );
  });

  it("TC-API-008-201 the input is not changed: the same frozen array gives the same answer twice and stays as it was", () => {
    const requests = Object.freeze([
      Object.freeze(row("ENTRY_PURCHASE_CONFIRMED", "SENT")),
      Object.freeze(row("ENTRY_PURCHASE_CONFIRMED", "PENDING")),
      Object.freeze(row("GOODS_PURCHASE_CONFIRMED", "FAILED_RETRYABLE")),
    ]);
    const before = JSON.stringify(requests);
    expect(summary("ENTRY_TICKET_PURCHASE", true, requests)).toBe("PENDING");
    expect(summary("ENTRY_TICKET_PURCHASE", true, requests)).toBe("PENDING");
    expect(JSON.stringify(requests)).toBe(before);
    expect(requests).toHaveLength(3);
  });

  it("TC-API-008-201 the answer is one of the four statuses only (no internal Notification State leaks)", () => {
    const seen = new Set<string>();
    for (const purpose of PURPOSES)
      for (const confirmed of [false, true])
        for (const state of NOTIFICATION_STATES)
          seen.add(summary(purpose, confirmed, [row(TARGET_TYPE[purpose], state)]));
    for (const status of seen)
      expect(["NONE", "PENDING", "SENT", "ATTENTION_REQUIRED"]).toContain(status);
    expect(seen.has("FAILED_RETRYABLE")).toBe(false);
    expect(seen.has("CANCELED")).toBe(false);
  });
});
