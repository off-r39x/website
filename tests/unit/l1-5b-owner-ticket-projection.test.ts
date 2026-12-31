import {
  entryTicketDetailResponseSchema,
  entryTicketListQuerySchema,
  entryTicketListResponseSchema,
  ticketRefParamSchema,
} from "@off-r39x/api-contract";
import { describe, expect, it } from "vitest";
import {
  listOwnEntryTickets,
  readOwnEntryTicket,
} from "../../apps/api/src/api/services/owner-tickets.ts";
import {
  CHECKED_IN_AT,
  createRecordingOwnerTicketStore,
  detailData,
  itemData,
  PROFILE_REF,
  ref,
  sortKeyOf,
  stored,
  ticketRow,
} from "../harness/api/owner-ticket-read.ts";

// PR-L1-5b C1 (TC-API-003-221, G1): the service mapping and the strict schemas of API-TKT-001 / API-TKT-002 (SPEC-110
// §33, UCR-110-034, DEV-API-003). Written before the service and the schemas exist, so every case fails until PR-L1-5b
// C4. Synthetic values only; no clock, network or database.

const at = (n: number) => `2026-12-01T00:00:0${n}.000Z`;
const item = (overrides: Record<string, unknown> = {}) => ({
  ...itemData(ticketRow()),
  ...overrides,
});
const detail = (overrides: Record<string, unknown> = {}) => ({
  ...detailData(ticketRow()),
  ...overrides,
});
const page = (items: unknown[], next: string | null = null) => ({
  items,
  page: { next_cursor: next, has_more: next !== null },
});

describe("TC-API-003-221 the services build the DTO field by field (API-TKT-001, API-TKT-002, DEV-API-003)", () => {
  // Fields a repository row must never carry into an answer (issuance ordinal, internal and owner identifiers, validity).
  const extras = {
    issuanceOrdinal: 7,
    id: "41",
    ownerProfileId: "42",
    validFrom: at(1),
    validUntil: at(2),
  };

  it("TC-API-003-221 the detail is the five item keys and check_in, whatever else the row holds", async () => {
    const row = ticketRow({ state: "USED", checkIn: { checkedInAt: CHECKED_IN_AT } });
    const store = createRecordingOwnerTicketStore([]);
    store.readOwnerEntryTicket = async () => ({
      kind: "found",
      ticket: {
        ...row,
        ...extras,
        offering: { ...row.offering, id: "43" },
        checkIn: { checkedInAt: CHECKED_IN_AT, staffProfileId: "44" },
      } as never,
    });
    const result = await readOwnEntryTicket(store, {
      profileRef: PROFILE_REF,
      ticketRef: row.ticketRef,
    });
    expect(result).toEqual({ kind: "success", status: 200, data: detailData(row) });
  });

  it("TC-API-003-221 the list items are the five keys only (no check_in, no sort key), and `next` is the last row's sort key and reference only when there is more", async () => {
    const rows = [1, 2, 3].map((n) => stored({ ticketRef: ref(0x700 + n), issuedAt: at(n) }));
    const store = createRecordingOwnerTicketStore(rows);
    const first = await listOwnEntryTickets(store, {
      profileRef: PROFILE_REF,
      after: undefined,
      limit: 2,
    });
    expect(first).toEqual({
      kind: "success",
      status: 200,
      data: {
        items: [itemData(rows[2]?.row ?? ticketRow()), itemData(rows[1]?.row ?? ticketRow())],
        next: { issuedAt: sortKeyOf(at(2)), ticketRef: ref(0x702) },
      },
    });
    const last = await listOwnEntryTickets(store, {
      profileRef: PROFILE_REF,
      after: { issuedAt: sortKeyOf(at(2)), ticketRef: ref(0x702) },
      limit: 2,
    });
    expect(last).toEqual({
      kind: "success",
      status: 200,
      data: { items: [itemData(rows[0]?.row ?? ticketRow())], next: null },
    });
    expect(store.listCalls.map((call) => call.profileRef)).toEqual([PROFILE_REF, PROFILE_REF]);
  });

  it("TC-API-003-221 not_found is the RESOURCE_NOT_FOUND refusal and unavailable is the temporary database failure, for both reads; an unavailable list is not an empty list", async () => {
    const store = createRecordingOwnerTicketStore([]);
    const input = { profileRef: PROFILE_REF, ticketRef: ref(0x701) };
    expect(await readOwnEntryTicket(store, input)).toEqual({
      kind: "rejected",
      code: "RESOURCE_NOT_FOUND",
    });
    store.inject("FP.DB.INSIDE_STATEMENT");
    const temporary = { kind: "temporary", code: "DATABASE_TEMPORARY_FAILURE" };
    expect(await readOwnEntryTicket(store, input)).toEqual(temporary);
    expect(
      await listOwnEntryTickets(store, { profileRef: PROFILE_REF, after: undefined, limit: 30 }),
    ).toEqual(temporary);
  });
});

describe("TC-API-003-221 the schemas are strict (API-TKT-001, API-TKT-002, SPEC-110 §10, §12, §33)", () => {
  it("TC-API-003-221 the query is limit and cursor only, and a limit outside 1..100 is refused", () => {
    expect(entryTicketListQuerySchema.parse({})).toEqual({ limit: 30 });
    expect(entryTicketListQuerySchema.parse({ limit: "100" })).toEqual({ limit: 100 });
    for (const limit of ["0", "101", "abc", "1.5"])
      expect(entryTicketListQuerySchema.safeParse({ limit }).success, limit).toBe(false);
    for (const key of ["state", "sort", "offset", "page", "owner_profile_ref"])
      expect(entryTicketListQuerySchema.safeParse({ [key]: "x" }).success, key).toBe(false);
  });

  it("TC-API-003-221 the path reference is lower-cased; a nil, max or malformed UUID is refused", () => {
    expect(ticketRefParamSchema.parse(ref(0x7ab).toUpperCase())).toBe(ref(0x7ab));
    for (const value of [
      "not-a-uuid",
      "00000000-0000-0000-0000-000000000000",
      "ffffffff-ffff-ffff-ffff-ffffffffffff",
    ])
      expect(ticketRefParamSchema.safeParse(value).success, value).toBe(false);
  });

  it("TC-API-003-221 the list item and the detail accept each of the four stored States; the list item has no check_in and the detail requires it", () => {
    for (const state of ["VALID", "USED", "CANCELED", "EXPIRED"]) {
      expect(entryTicketListResponseSchema.safeParse(page([item({ state })])).success, state).toBe(
        true,
      );
      expect(entryTicketDetailResponseSchema.safeParse(detail({ state })).success, state).toBe(
        true,
      );
    }
    expect(
      entryTicketDetailResponseSchema.safeParse(
        detail({ check_in: { checked_in_at: CHECKED_IN_AT } }),
      ).success,
    ).toBe(true);
    expect(entryTicketListResponseSchema.safeParse(page([item({ check_in: null })])).success).toBe(
      false,
    );
    expect(entryTicketDetailResponseSchema.safeParse(item()).success).toBe(false);
  });

  it("TC-API-003-221 an extra key, an unknown State, another check_in form, an upper-case reference and an out-of-range or millisecond-less instant are refused", () => {
    const bad: [string, Record<string, unknown>][] = [
      ["extra key", { issuance_ordinal: 1 }],
      ["unknown state", { state: "REVOKED" }],
      ["upper-case reference", { ticket_ref: ref(0x7ab).toUpperCase() }],
      ["upper-case order_ref", { order_ref: ref(0x7ab).toUpperCase() }],
      ["extra offering key", { offering: { offering_ref: ref(0x511), name: "x", event: "y" } }],
      ["out-of-range", { issued_at: "out-of-range" }],
      ["no milliseconds", { issued_at: "2026-12-01T00:00:00Z" }],
    ];
    for (const [label, override] of bad) {
      expect(entryTicketListResponseSchema.safeParse(page([item(override)])).success, label).toBe(
        false,
      );
      expect(entryTicketDetailResponseSchema.safeParse(detail(override)).success, label).toBe(
        false,
      );
    }
    for (const checkIn of [
      {},
      { checked_in_at: null },
      { checked_in_at: "out-of-range" },
      { checked_in_at: CHECKED_IN_AT, staff_ref: ref(0x1) },
      true,
    ])
      expect(
        entryTicketDetailResponseSchema.safeParse(detail({ check_in: checkIn })).success,
        JSON.stringify(checkIn),
      ).toBe(false);
  });
});
