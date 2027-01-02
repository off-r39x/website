// PR-L2-6 (TC-API-ADM-ENT-SALES-003-042, G1), plan v1.13 (user decision J-10): the response schemas of API-ADM-ENT-SALES-001 / 002 /
// 003 accept a sales period and a check-in window whose two ends are the same millisecond (a CHECK-satisfying row truncated by
// SPEC-110 §10) and refuse only a reversal; the request body keeps `<` (§48.1 Zod). Public values of @off-r39x/api-contract only;
// synthetic values; no database, clock or network.
import {
  entryOfferingDetailSchema,
  entryOfferingListResponseSchema,
  entryOfferingUpdateRequestSchema,
} from "@off-r39x/api-contract";
import { describe, expect, it } from "vitest";
import {
  detailData,
  type EntryOfferingRowLike,
  listItemData,
  offeringRow,
} from "../harness/api/entry-sales-rig.ts";

const AT = "2026-12-20T00:00:00.000Z";
const AT_PLUS_1 = "2026-12-20T00:00:00.001Z";

const listOf = (row: EntryOfferingRowLike) => ({
  items: [listItemData(row)],
  page: { next_cursor: null, has_more: false },
});

describe("TC-API-ADM-ENT-SALES-003-042 the response schemas compare the truncated instants with <=, the request body with < (DEV-API-003, SPEC-110 §10, §48.1, J-10)", () => {
  it.each<[string, Partial<EntryOfferingRowLike>, boolean]>([
    ["equal ends", { salesStartsAt: AT, salesEndsAt: AT }, true],
    ["a start one millisecond after the end", { salesStartsAt: AT_PLUS_1, salesEndsAt: AT }, false],
  ])(
    "TC-API-ADM-ENT-SALES-003-042 (a) a sales period with %s, in the list and in the detail",
    (_label, overrides, expected) => {
      const row = offeringRow(1, overrides);
      expect(entryOfferingListResponseSchema.safeParse(listOf(row)).success).toBe(expected);
      expect(entryOfferingDetailSchema.safeParse(detailData(row)).success).toBe(expected);
    },
  );

  it.each<[string, Partial<EntryOfferingRowLike>, boolean]>([
    ["equal ends", { checkinOpensAt: AT, checkinClosesAt: AT }, true],
    [
      "an opening one millisecond after the closing",
      { checkinOpensAt: AT_PLUS_1, checkinClosesAt: AT },
      false,
    ],
    ["no opening", { checkinOpensAt: null }, true],
    ["no closing", { checkinClosesAt: null }, true],
    ["neither end", { checkinOpensAt: null, checkinClosesAt: null }, true],
  ])(
    "TC-API-ADM-ENT-SALES-003-042 (b) a check-in window with %s, in the detail",
    (_label, overrides, expected) => {
      const row = offeringRow(1, overrides);
      expect(entryOfferingDetailSchema.safeParse(detailData(row)).success).toBe(expected);
    },
  );

  it.each<[string, string, string]>([
    ["sales period", "sales_starts_at", "sales_ends_at"],
    ["check-in window", "checkin_opens_at", "checkin_closes_at"],
  ])(
    "TC-API-ADM-ENT-SALES-003-042 (c) a request body with equal ends of the %s is refused; one millisecond apart is accepted",
    (_label, start, end) => {
      expect(entryOfferingUpdateRequestSchema.safeParse({ [start]: AT, [end]: AT }).success).toBe(
        false,
      );
      expect(
        entryOfferingUpdateRequestSchema.safeParse({ [start]: AT, [end]: AT_PLUS_1 }).success,
      ).toBe(true);
    },
  );
});
