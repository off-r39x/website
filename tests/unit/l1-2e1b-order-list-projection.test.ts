import { orderListQuerySchema, orderListResponseSchema } from "@off-r39x/api-contract";
import { describe, expect, it } from "vitest";

// PR-L1-2e-1b C1 (TC-API-003-208, G1): the query schema and the response schema of API-ORD-001 (GET /api/v1/self/orders,
// SPEC-110 §31, §12, §48.3, UCR-110-019). Written before they exist (packages/api-contract has no orderListQuerySchema or
// orderListResponseSchema), so every case fails with a missing export until PR-L1-2e-1b C4. The item is the seven keys of
// §31 (no receipt, notification_summary or entitlements: they are detail-only), a line is { kind, name, quantity } and
// nothing else. Synthetic values only; no clock, network or database.

const ref = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const money = (amount: string) => ({ amount, currency: "JPY" });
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
// SPEC-110 §31 (API-ORD-001 "outcome").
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
  kind: "ENTRY",
  name: "synthetic-entry-ticket",
  quantity: 2,
  ...overrides,
});
const item = (state: State = "CONFIRMED", overrides: Record<string, unknown> = {}) => ({
  order_ref: ref(0x501),
  purpose: "ENTRY_GOODS_PURCHASE",
  state,
  outcome: OUTCOME[state],
  created_at: "2026-12-01T01:02:03.456Z",
  total: money("7500"),
  items: [line(), line({ kind: "GOODS", name: "synthetic-goods", quantity: 1 })],
  ...overrides,
});
const page = (items: unknown[], next: string | null = null, hasMore = next !== null) => ({
  items,
  page: { next_cursor: next, has_more: hasMore },
});
const parses = (value: unknown) => orderListResponseSchema.safeParse(value).success;
const parsesItem = (value: unknown) => parses(page([value]));
const NEXT = "synthetic-cursor-token";

describe("TC-API-003-208 orderListQuerySchema is limit and cursor only (SPEC-110 §12, §48.3, §31, API-QRY-001)", () => {
  it("TC-API-003-208 an empty query is { limit: 30 } and a string limit from 1 to 100 is coerced to the integer", () => {
    expect(orderListQuerySchema.parse({})).toEqual({ limit: 30 });
    expect(orderListQuerySchema.parse({ limit: "1" })).toEqual({ limit: 1 });
    expect(orderListQuerySchema.parse({ limit: "100" })).toEqual({ limit: 100 });
    expect(orderListQuerySchema.parse({ limit: "7", cursor: NEXT })).toEqual({
      limit: 7,
      cursor: NEXT,
    });
  });

  it("TC-API-003-208 a limit outside 1..100, a fraction or a non-number is refused", () => {
    for (const limit of ["0", "101", "-1", "1.5", "abc", "", "1e2x", "NaN"])
      expect(orderListQuerySchema.safeParse({ limit }).success, `limit=${limit}`).toBe(false);
  });

  it("TC-API-003-208 an empty cursor and a cursor of 513 characters are refused, one of 512 is not a schema failure", () => {
    expect(orderListQuerySchema.safeParse({ cursor: "" }).success).toBe(false);
    expect(orderListQuerySchema.safeParse({ cursor: "a".repeat(513) }).success).toBe(false);
    expect(orderListQuerySchema.safeParse({ cursor: "a".repeat(512) }).success).toBe(true);
  });

  it("TC-API-003-208 any other key is refused: the sort, the filter, the offset and a Profile are not parameters of the Operation (API-QRY-001, API-QRY-004, DEV-API-005)", () => {
    for (const key of [
      "profile_ref",
      "customer_profile_id",
      "sort",
      "order_by",
      "offset",
      "page",
      "state",
      "purpose",
      "session_id",
      "foo",
    ])
      expect(orderListQuerySchema.safeParse({ [key]: "x" }).success, key).toBe(false);
  });
});

describe("TC-API-003-208 orderListResponseSchema accepts the §31 page (SPEC-110 §12, §31, DEV-API-003)", () => {
  for (const state of STATES)
    it(`TC-API-003-208 accepts a ${state} item with outcome ${OUTCOME[state]}`, () => {
      expect(parsesItem(item(state))).toBe(true);
    });

  it("TC-API-003-208 accepts the three line kinds, every Purpose and a Karaoke Order of one KARAOKE line", () => {
    for (const kind of ["ENTRY", "GOODS", "KARAOKE"])
      expect(parsesItem(item("CONFIRMED", { items: [line({ kind, quantity: 1 })] })), kind).toBe(
        true,
      );
    for (const purpose of [
      "ENTRY_TICKET_PURCHASE",
      "KARAOKE_PURCHASE",
      "GOODS_PURCHASE",
      "ENTRY_GOODS_PURCHASE",
    ])
      expect(parsesItem(item("CONFIRMED", { purpose })), purpose).toBe(true);
    expect(
      parsesItem(
        item("CONFIRMED", {
          purpose: "KARAOKE_PURCHASE",
          total: money("3000"),
          items: [line({ kind: "KARAOKE", name: "synthetic-karaoke-slot", quantity: 1 })],
        }),
      ),
    ).toBe(true);
  });

  it("TC-API-003-208 accepts an empty page with no next cursor, a page with a next cursor, and an item with no line (the schema sets no lower bound, like the detail)", () => {
    expect(parses(page([]))).toBe(true);
    expect(parses(page([item()], NEXT))).toBe(true);
    expect(parsesItem(item("CONFIRMED", { items: [] }))).toBe(true);
  });

  it("TC-API-003-208 accepts a page of 100 items and the seven states together", () => {
    expect(parses(page(Array.from({ length: 100 }, () => item())))).toBe(true);
    expect(parses(page(STATES.map((state) => item(state))))).toBe(true);
  });
});

describe("TC-API-003-208 orderListResponseSchema refuses what §31 does not show (BR-ORD-004, PAY-BRW-003, SEC-API-029)", () => {
  it("TC-API-003-208 an outcome that does not belong to the state is refused, in every combination (a state is never shown as CONFIRMED unless it is)", () => {
    for (const state of STATES)
      for (const outcome of new Set(Object.values(OUTCOME)))
        expect(parsesItem(item(state, { outcome })), `${state} / ${outcome}`).toBe(
          outcome === OUTCOME[state],
        );
    expect(parsesItem(item("CONFIRMED", { outcome: "SUCCESS" }))).toBe(false);
  });

  it("TC-API-003-208 a state outside the seven and a Purpose outside the four are refused", () => {
    expect(parsesItem({ ...item(), state: "COMPLETED" })).toBe(false);
    expect(parsesItem({ ...item(), state: "confirmed" })).toBe(false);
    expect(parsesItem(item("CONFIRMED", { purpose: "TICKET_PURCHASE" }))).toBe(false);
  });

  it("TC-API-003-208 an item key that belongs to the detail only is refused: receipt, notification_summary, entitlements, support_reference", () => {
    for (const extra of [
      { receipt: null },
      { receipt: { url: "https://receipt.example.test/r/synthetic" } },
      { notification_summary: { status: "SENT" } },
      { entitlements: { entry_ticket_refs: [], reservation_ref: null, goods_item_refs: [] } },
      { support_reference: null },
      { id: 1 },
      { customer_profile_id: "1" },
    ])
      expect(parsesItem({ ...item(), ...extra }), JSON.stringify(extra)).toBe(false);
  });

  it("TC-API-003-208 a line key that belongs to the detail only is refused: target_ref, line_no, unit_price, subtotal, slot, reservation_ref", () => {
    for (const extra of [
      { target_ref: ref(0x511) },
      { line_no: 1 },
      { unit_price: money("3000") },
      { subtotal: money("6000") },
      { slot: null },
      { slot: { usage_start: "2026-12-20T03:00:00.000Z", usage_end: "2026-12-20T03:30:00.000Z" } },
      { reservation_ref: ref(0x541) },
    ])
      expect(parsesItem(item("CONFIRMED", { items: [line(extra)] })), JSON.stringify(extra)).toBe(
        false,
      );
  });

  it("TC-API-003-208 an unknown key is refused at every level: the page, `page`, the item, `total`", () => {
    expect(parses({ ...page([item()]), extra: 1 })).toBe(false);
    expect(
      parses({ items: [item()], page: { next_cursor: null, has_more: false, total: 1 } }),
    ).toBe(false);
    expect(parsesItem(item("CONFIRMED", { total: { ...money("7500"), extra: 1 } }))).toBe(false);
  });

  it("TC-API-003-208 a missing key is refused: each of the seven item keys, each line key, each page key", () => {
    expect(Object.keys(item()).sort()).toEqual([
      "created_at",
      "items",
      "order_ref",
      "outcome",
      "purpose",
      "state",
      "total",
    ]);
    for (const key of Object.keys(item())) {
      const without: Record<string, unknown> = { ...item() };
      delete without[key];
      expect(parsesItem(without), key).toBe(false);
    }
    for (const key of Object.keys(line())) {
      const without: Record<string, unknown> = line();
      delete without[key];
      expect(parsesItem(item("CONFIRMED", { items: [without] })), `line.${key}`).toBe(false);
    }
    expect(parses({ items: [] })).toBe(false);
    expect(parses({ page: { next_cursor: null, has_more: false } })).toBe(false);
    expect(parses({ items: [], page: { has_more: false } })).toBe(false);
    expect(parses({ items: [], page: { next_cursor: null } })).toBe(false);
  });

  it("TC-API-003-208 an order_ref in upper case, not a UUID or null, a Money that is a number, a created_at without milliseconds or a local time is refused", () => {
    const lettered = ref(0x5ab);
    expect(lettered.toUpperCase()).not.toBe(lettered);
    expect(parsesItem(item("CONFIRMED", { order_ref: lettered }))).toBe(true);
    for (const order_ref of [lettered.toUpperCase(), "not-a-uuid", null, 1])
      expect(parsesItem(item("CONFIRMED", { order_ref })), String(order_ref)).toBe(false);
    for (const total of [
      { amount: 7500, currency: "JPY" },
      { amount: "75.5", currency: "JPY" },
      { amount: "7500" },
      7500,
    ])
      expect(parsesItem(item("CONFIRMED", { total })), JSON.stringify(total)).toBe(false);
    for (const created_at of [
      "2026-12-01T01:02:03Z",
      "2026-12-01T01:02:03.456789Z",
      "2026-12-01T10:02:03.456+09:00",
      "2026-12-01",
      1796000000000,
    ])
      expect(parsesItem(item("CONFIRMED", { created_at })), String(created_at)).toBe(false);
  });

  it("TC-API-003-208 a kind outside ENTRY / GOODS / KARAOKE (null included), a quantity of 0, a fraction or a string, and a name that is not a string or is missing are refused", () => {
    for (const kind of ["TICKET", "entry", "", null, undefined])
      expect(parsesItem(item("CONFIRMED", { items: [line({ kind })] })), String(kind)).toBe(false);
    for (const quantity of [0, -1, 1.5, "2", null])
      expect(parsesItem(item("CONFIRMED", { items: [line({ quantity })] })), String(quantity)).toBe(
        false,
      );
    for (const name of [null, 1])
      expect(parsesItem(item("CONFIRMED", { items: [line({ name })] })), String(name)).toBe(false);
    const withoutName: Record<string, unknown> = line();
    delete withoutName.name;
    expect(parsesItem(item("CONFIRMED", { items: [withoutName] }))).toBe(false);
  });

  it("TC-API-003-208 a line whose name is the empty string is accepted and stays empty (SPEC-100 section 17 item_name_snapshot is text NOT NULL with no length rule; PR #151 review)", () => {
    const parsed = orderListResponseSchema.safeParse(
      page([item("CONFIRMED", { items: [line({ name: "" })] })]),
    );
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.items[0]?.items[0]?.name).toBe("");
  });

  it("TC-API-003-208 has_more must equal next_cursor !== null, and an empty next cursor is refused", () => {
    expect(parses(page([item()], NEXT, false))).toBe(false);
    expect(parses(page([item()], null, true))).toBe(false);
    expect(parses(page([], null, true))).toBe(false);
    expect(parses(page([item()], "", true))).toBe(false);
    expect(parses(page([item()], "a".repeat(513)))).toBe(false);
  });

  it("TC-API-003-208 101 items are refused (the page holds at most 100)", () => {
    expect(parses(page(Array.from({ length: 101 }, () => item())))).toBe(false);
  });
});
