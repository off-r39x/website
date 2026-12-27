// PR-GK-5 C1. TC-API-011-002 (G1): the Karaoke public read response and Path schemas of
// @off-r39x/api-contract (SPEC-110 §26.3 API-PUB-KRK-002 / 005 / 006, §27, §9 publicRefInput, §10 Date-only).
// Pure schemas; no database, no clock. The schemas do not exist yet, so this file fails (an import of an
// undefined export) until PR-GK-5 C2. Synthetic data only.
import {
  publicBusinessDateParamSchema,
  publicKaraokeBucketListSchema,
  publicKaraokeSalesSchema,
  publicKaraokeSlotDetailSchema,
  publicKaraokeSlotListSchema,
  publicKaraokeSlotSchema,
  slotRefParamSchema,
} from "@off-r39x/api-contract";
import { describe, expect, it } from "vitest";

const SLOT = {
  slot_ref: "00000000-0000-4000-8000-000000000051",
  usage_start: "2030-06-15T01:00:00.000Z",
  usage_end: "2030-06-15T01:15:00.000Z",
  availability: "UNAVAILABLE",
  unavailable_reason: "SALES_STOPPED",
} as const;
const SALES = {
  name: "Synthetic karaoke",
  unit_price: { amount: "500", currency: "JPY" },
  sales_starts_at: "2030-06-01T00:00:00.000Z",
  sales_ends_at: "2030-06-30T00:00:00.000Z",
  purchase_limit: 1,
  standard_usage_minutes: 15,
  standard_maintenance_minutes: 5,
  availability: "UNAVAILABLE",
  unavailable_reason: "SALES_STOPPED",
  sale_dates: ["2030-06-15", "2030-06-16"],
} as const;
const BUCKET = { hour: 10, total_count: 3, available_count: 1 } as const;

describe("TC-API-011-002 publicBusinessDateParamSchema (API-PUB-007 / 008 Path {date}, API-PUB-KRK-002, SPEC-110 §10)", () => {
  it("keeps a real calendar date of year 0001..9999 as it is, a leap day included", () => {
    for (const date of ["2030-06-15", "2028-02-29", "2000-02-29", "0001-01-01", "9999-12-31"])
      expect(publicBusinessDateParamSchema.parse(date), date).toBe(date);
  });

  it("refuses a date that does not exist, year 0000 and year 10000 (PostgreSQL date has no year 0)", () => {
    for (const bad of [
      "2027-02-29",
      "2100-02-29",
      "2026-13-01",
      "2026-00-10",
      "2026-04-31",
      "2026-06-00",
      "2026-02-30",
      "0000-01-01",
      "10000-01-01",
      "10000-12-31",
    ])
      expect(publicBusinessDateParamSchema.safeParse(bad).success, bad).toBe(false);
  });

  it("refuses a value that is not exactly YYYY-MM-DD (no padding, no time part, no other separator, no trimming)", () => {
    for (const bad of [
      "",
      "2026-1-01",
      "2026-01-1",
      "26-01-01",
      "20260115",
      "2026/01/01",
      "2026.01.01",
      " 2026-06-15",
      "2026-06-15 ",
      "2026-06-15\n",
      "2026-06-15T00:00:00Z",
      "２０２６-06-15",
      "2026-06-15-",
      "abcd-ef-gh",
      "-2026-06-15",
      "+2026-06-15",
      null,
      undefined,
      20260615,
    ])
      expect(publicBusinessDateParamSchema.safeParse(bad).success, String(bad)).toBe(false);
  });
});

describe("TC-API-011-002 slotRefParamSchema (API-PUB-009 Path, SPEC-110 §9 publicRefInput)", () => {
  it("keeps a lower-case canonical UUID and lower-cases an upper- or mixed-case one", () => {
    expect(slotRefParamSchema.parse(SLOT.slot_ref)).toBe(SLOT.slot_ref);
    expect(slotRefParamSchema.parse(SLOT.slot_ref.toUpperCase())).toBe(SLOT.slot_ref);
    expect(slotRefParamSchema.parse("00000000-0000-4000-8000-00000000005A")).toBe(
      "00000000-0000-4000-8000-00000000005a",
    );
  });

  it("refuses a value that is not a canonical UUID after lower-casing (nil, max, version 0, variant c, no hyphens, URN, spaces)", () => {
    for (const bad of [
      "",
      " 00000000-0000-4000-8000-000000000051",
      "00000000-0000-4000-8000-000000000051 ",
      "00000000-0000-4000-8000-00000000005",
      "00000000000040008000000000000051",
      "00000000-0000-0000-0000-000000000000",
      "ffffffff-ffff-ffff-ffff-ffffffffffff",
      "FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF",
      "00000000-0000-0000-8000-000000000051",
      "00000000-0000-4000-c000-000000000051",
      "{00000000-0000-4000-8000-000000000051}",
      "urn:uuid:00000000-0000-4000-8000-000000000051",
      null,
      undefined,
      51,
    ])
      expect(slotRefParamSchema.safeParse(bad).success, String(bad)).toBe(false);
  });
});

describe("TC-API-011-002 publicKaraokeSlotSchema / publicKaraokeSlotListSchema (SPEC-110 §27, API-PUB-KRK-005 / 006)", () => {
  it("accepts the §27 shape: AVAILABLE with a null reason and UNAVAILABLE with each of the six reasons", () => {
    expect(publicKaraokeSlotSchema.safeParse(SLOT).success).toBe(true);
    expect(
      publicKaraokeSlotSchema.safeParse({
        ...SLOT,
        availability: "AVAILABLE",
        unavailable_reason: null,
      }).success,
    ).toBe(true);
    for (const reason of [
      "HELD",
      "SOLD",
      "SALES_STOPPED",
      "SALES_NOT_STARTED",
      "SALES_CLOSED",
      "PAYMENT_WINDOW_TOO_SHORT",
    ])
      expect(
        publicKaraokeSlotSchema.safeParse({ ...SLOT, unavailable_reason: reason }).success,
        reason,
      ).toBe(true);
    expect(publicKaraokeSlotListSchema.safeParse({ items: [] }).success).toBe(true);
    expect(publicKaraokeSlotListSchema.safeParse({ items: [SLOT, SLOT] }).success).toBe(true);
  });

  it("refuses an inconsistent availability, a reason outside the list, a missing key and every key the public contract withholds", () => {
    for (const bad of [
      { ...SLOT, availability: "AVAILABLE" },
      { ...SLOT, unavailable_reason: null },
      { ...SLOT, unavailable_reason: "SOLD_OUT" },
      { ...SLOT, unavailable_reason: "INSUFFICIENT_QUANTITY" },
      { ...SLOT, unavailable_reason: "sold" },
      { ...SLOT, availability: "unavailable" },
      { ...SLOT, state: "SOLD" },
      { ...SLOT, cycle_end: "2030-06-15T01:20:00.000Z" },
      { ...SLOT, scope_ref: "00000000-0000-4000-8000-0000000000b1" },
      { ...SLOT, exclusive_scope_id: "1" },
      { ...SLOT, sale_control_state: "SUSPENDED" },
      { ...SLOT, generation_cause_key: "00000000-0000-4000-8000-0000000000c1" },
      { ...SLOT, hold_ref: "00000000-0000-4000-8000-0000000000d1" },
      { ...SLOT, order_ref: "00000000-0000-4000-8000-0000000000d2" },
      { ...SLOT, held_by: "synthetic" },
      { ...SLOT, id: "1" },
      (({ usage_end: _u, ...rest }) => rest)(SLOT),
      (({ unavailable_reason: _r, ...rest }) => rest)(SLOT),
    ])
      expect(publicKaraokeSlotSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    expect(
      publicKaraokeSlotListSchema.safeParse({ items: [SLOT], next_cursor: null }).success,
    ).toBe(false);
  });

  it("refuses a slot_ref that is not lower-case canonical and an instant the contract cannot carry", () => {
    for (const bad of [
      { ...SLOT, slot_ref: "00000000-0000-4000-8000-00000000005A" },
      { ...SLOT, slot_ref: "00000000-0000-0000-0000-000000000000" },
      { ...SLOT, usage_start: "infinity" },
      { ...SLOT, usage_end: "-infinity" },
      { ...SLOT, usage_start: "2030-06-15T01:00:00.000001Z" },
      { ...SLOT, usage_end: "2030-06-15T10:15:00+09:00" },
      { ...SLOT, usage_end: "2030-02-30T01:15:00.000Z" },
    ])
      expect(publicKaraokeSlotSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });
});

describe("TC-API-011-002 publicKaraokeSlotDetailSchema (API-PUB-009, API-PUB-KRK-005)", () => {
  const DETAIL = { ...SLOT, unit_price: { amount: "500", currency: "JPY" }, purchase_limit: 1 };

  it("accepts the §27 Slot plus unit_price and purchase_limit", () => {
    expect(publicKaraokeSlotDetailSchema.safeParse(DETAIL).success).toBe(true);
    expect(
      publicKaraokeSlotDetailSchema.safeParse({
        ...DETAIL,
        availability: "AVAILABLE",
        unavailable_reason: null,
        unit_price: { amount: "9007199254740993", currency: "JPY" },
        purchase_limit: 2147483647,
      }).success,
    ).toBe(true);
  });

  it("refuses a missing price or limit, a limit outside 1..2147483647, a bad price, an inconsistent availability and the withheld keys", () => {
    for (const bad of [
      SLOT,
      (({ unit_price: _p, ...rest }) => rest)(DETAIL),
      (({ purchase_limit: _l, ...rest }) => rest)(DETAIL),
      { ...DETAIL, purchase_limit: 0 },
      { ...DETAIL, purchase_limit: 2147483648 },
      { ...DETAIL, purchase_limit: 1.5 },
      { ...DETAIL, unit_price: { amount: "-1", currency: "JPY" } },
      { ...DETAIL, unit_price: { amount: 500, currency: "JPY" } },
      { ...DETAIL, unit_price: { amount: "500", currency: "jpy" } },
      { ...DETAIL, availability: "AVAILABLE" },
      { ...DETAIL, unavailable_reason: null },
      { ...DETAIL, state: "HELD" },
      { ...DETAIL, cycle_end: "2030-06-15T01:20:00.000Z" },
      { ...DETAIL, name: "Synthetic karaoke" },
      { ...DETAIL, sales_starts_at: "2030-06-01T00:00:00.000Z" },
      { ...DETAIL, sales_configuration_ref: "00000000-0000-4000-8000-0000000000b2" },
    ])
      expect(publicKaraokeSlotDetailSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });
});

describe("TC-API-011-002 publicKaraokeSalesSchema (API-PUB-006, API-PUB-KRK-005)", () => {
  it("accepts the documented shape: each of the three reasons, AVAILABLE with null, an empty or a long sale_dates", () => {
    expect(publicKaraokeSalesSchema.safeParse(SALES).success).toBe(true);
    for (const reason of ["SALES_NOT_STARTED", "SALES_CLOSED", "SALES_STOPPED"])
      expect(
        publicKaraokeSalesSchema.safeParse({ ...SALES, unavailable_reason: reason }).success,
        reason,
      ).toBe(true);
    expect(
      publicKaraokeSalesSchema.safeParse({
        ...SALES,
        availability: "AVAILABLE",
        unavailable_reason: null,
      }).success,
    ).toBe(true);
    expect(publicKaraokeSalesSchema.safeParse({ ...SALES, sale_dates: [] }).success).toBe(true);
    expect(
      publicKaraokeSalesSchema.safeParse({
        ...SALES,
        unit_price: { amount: "9007199254740993", currency: "JPY" },
        purchase_limit: 2147483647,
      }).success,
    ).toBe(true);
  });

  it("refuses the Slot reasons and SOLD_OUT, an inconsistent availability, standard minutes other than 15 and 5, and a limit outside 1..2147483647", () => {
    for (const bad of [
      { ...SALES, unavailable_reason: "HELD" },
      { ...SALES, unavailable_reason: "SOLD" },
      { ...SALES, unavailable_reason: "SOLD_OUT" },
      { ...SALES, unavailable_reason: "PAYMENT_WINDOW_TOO_SHORT" },
      { ...SALES, availability: "AVAILABLE" },
      { ...SALES, unavailable_reason: null },
      { ...SALES, standard_usage_minutes: 16 },
      { ...SALES, standard_maintenance_minutes: 4 },
      { ...SALES, standard_usage_minutes: "15" },
      { ...SALES, purchase_limit: 0 },
      { ...SALES, purchase_limit: 2147483648 },
      { ...SALES, purchase_limit: 1.5 },
      { ...SALES, unit_price: { amount: "-1", currency: "JPY" } },
      { ...SALES, unit_price: { amount: "500", currency: "jpy" } },
      { ...SALES, sales_starts_at: "infinity" },
      { ...SALES, sales_ends_at: "2030-06-30T00:00:00.000001Z" },
    ])
      expect(publicKaraokeSalesSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });

  it("refuses sale_dates that are not ascending and distinct real calendar dates", () => {
    for (const sale_dates of [
      ["2030-06-16", "2030-06-15"],
      ["2030-06-15", "2030-06-15"],
      ["2030-06-15", "2030-06-16", "2030-06-16"],
      ["2030-02-30"],
      ["2030-6-15"],
      ["2030-06-15T00:00:00.000Z"],
      ["0000-01-01"],
      ["10000-01-01"],
      [20300615],
      "2030-06-15",
      null,
    ])
      expect(
        publicKaraokeSalesSchema.safeParse({ ...SALES, sale_dates }).success,
        JSON.stringify(sale_dates),
      ).toBe(false);
  });

  it("refuses a missing key and every key the public contract withholds (state, counters, scope, sale_control_state, refs, Internal ID, next/previous date)", () => {
    for (const bad of [
      (({ name: _n, ...rest }) => rest)(SALES),
      (({ sale_dates: _s, ...rest }) => rest)(SALES),
      { ...SALES, description: "Synthetic" },
      { ...SALES, sale_control_state: "SUSPENDED" },
      { ...SALES, sales_configuration_ref: "00000000-0000-4000-8000-0000000000b2" },
      { ...SALES, scope_ref: "00000000-0000-4000-8000-0000000000b1" },
      { ...SALES, slot_count: 3 },
      { ...SALES, previous_date: "2030-06-14" },
      { ...SALES, next_date: "2030-06-16" },
      { ...SALES, created_at: "2030-01-01T00:00:00.000Z" },
      { ...SALES, id: "1" },
    ])
      expect(publicKaraokeSalesSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });
});

describe("TC-API-011-002 publicKaraokeBucketListSchema (API-PUB-007, API-PUB-KRK-005, KRK-AVL-004)", () => {
  it("accepts an empty list, one bucket, the hour range 0..23 and available_count from 0 to total_count", () => {
    expect(publicKaraokeBucketListSchema.safeParse({ items: [] }).success).toBe(true);
    expect(publicKaraokeBucketListSchema.safeParse({ items: [BUCKET] }).success).toBe(true);
    expect(
      publicKaraokeBucketListSchema.safeParse({
        items: [
          { hour: 0, total_count: 1, available_count: 0 },
          { hour: 10, total_count: 3, available_count: 3 },
          { hour: 23, total_count: 2, available_count: 1 },
        ],
      }).success,
    ).toBe(true);
  });

  it("refuses an hour outside 0..23, a total below 1, an available_count above the total or negative, and non-integers", () => {
    for (const bad of [
      { hour: -1, total_count: 1, available_count: 0 },
      { hour: 24, total_count: 1, available_count: 0 },
      { hour: 1.5, total_count: 1, available_count: 0 },
      { hour: "10", total_count: 1, available_count: 0 },
      { hour: 10, total_count: 0, available_count: 0 },
      { hour: 10, total_count: -1, available_count: 0 },
      { hour: 10, total_count: 3, available_count: 4 },
      { hour: 10, total_count: 3, available_count: -1 },
      { hour: 10, total_count: 3, available_count: 1.5 },
      { hour: 10, total_count: 3 },
      { total_count: 3, available_count: 1 },
    ])
      expect(
        publicKaraokeBucketListSchema.safeParse({ items: [bad] }).success,
        JSON.stringify(bad),
      ).toBe(false);
  });

  it("refuses buckets whose hours are not ascending and distinct, and any key a bucket does not have (slots, start instant, state counts, cursor)", () => {
    const at = (hour: number) => ({ hour, total_count: 1, available_count: 0 });
    expect(publicKaraokeBucketListSchema.safeParse({ items: [at(11), at(10)] }).success).toBe(
      false,
    );
    expect(publicKaraokeBucketListSchema.safeParse({ items: [at(10), at(10)] }).success).toBe(
      false,
    );
    for (const extra of [
      { slots: [] },
      { starts_at: "2030-06-15T01:00:00.000Z" },
      { held_count: 1 },
      { sold_count: 1 },
      { state: "SOLD" },
      { id: "1" },
    ])
      expect(
        publicKaraokeBucketListSchema.safeParse({ items: [{ ...BUCKET, ...extra }] }).success,
        JSON.stringify(extra),
      ).toBe(false);
    expect(
      publicKaraokeBucketListSchema.safeParse({ items: [BUCKET], next_cursor: null }).success,
    ).toBe(false);
  });
});
