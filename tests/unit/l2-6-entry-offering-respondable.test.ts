// PR-L2-6 (TC-API-ADM-ENT-SALES-003-028 / 032, G1): the predicate `updateEntryOffering` hands the store so that the row is checked against
// the response schema before the commit (plan v1.9 D-10, DEV-API-003, SPEC-110 §48.1). Written before it exists: the store gets no
// `respondable` until the fix. 032 (plan v1.10) is the check-in window, written before the detail schema compares it. Recording store only (tests/harness/api/entry-sales-rig.ts); synthetic values; no clock, network or DB.
// Plan v1.13: the expectation of the equal ends (the same millisecond) in 028 and 032 is turned to true by the user's decision J-10,
// a reading of SPEC-110 §10 (truncation keeps the order, so a CHECK-satisfying row is never reversed); it is not a match to the
// implementation. A reversal stays refused.
import { entryOfferingDetailSchema } from "@off-r39x/api-contract";
import { describe, expect, it } from "vitest";
import { updateEntryOffering } from "../../apps/api/src/api/services/entry-offering-admin.ts";
import {
  createRecordingEntrySalesStore,
  detailData,
  type EntryOfferingRowLike,
  expectedUpdateClaim,
  OFFERING_REF,
  offeringRow,
  PROFILE_REF,
} from "../harness/api/entry-sales-rig.ts";

const respondableOfTheService = async () => {
  const store = createRecordingEntrySalesStore([offeringRow(1)]);
  await updateEntryOffering(store, {
    claim: expectedUpdateClaim(OFFERING_REF, { sales_capacity: 50 }),
    actor: {
      profileRef: PROFILE_REF,
      requestId: "00000000-0000-4000-8000-0000000000e1",
      operationExecutionId: "00000000-0000-4000-8000-0000000000e2",
    },
    offeringRef: OFFERING_REF,
    changes: { salesCapacity: 50 },
    expectedUpdatedAt: undefined,
  });
  return store.updateCalls[0]?.respondable;
};

const CASES: [string, Partial<EntryOfferingRowLike>, boolean][] = [
  ["the default row", {}, true],
  [
    "a start one millisecond before the end",
    { salesStartsAt: "2026-12-19T23:59:59.999Z", salesEndsAt: "2026-12-20T00:00:00.000Z" },
    true,
  ],
  [
    "held + committed equal to the capacity",
    { salesCapacity: 5, heldQuantity: 3, committedQuantity: 2 },
    true,
  ],
  [
    "the same millisecond for the start and the end (J-10)",
    { salesStartsAt: "2026-12-20T00:00:00.000Z", salesEndsAt: "2026-12-20T00:00:00.000Z" },
    true,
  ],
  [
    "a start after the end",
    { salesStartsAt: "2026-12-20T00:00:00.001Z", salesEndsAt: "2026-12-20T00:00:00.000Z" },
    false,
  ],
  [
    "held + committed above the capacity",
    { salesCapacity: 4, heldQuantity: 3, committedQuantity: 2 },
    false,
  ],
  [
    "an instant in microseconds, not milliseconds",
    { salesStartsAt: "2026-12-10T00:00:00.000500Z" },
    false,
  ],
];

describe("TC-API-ADM-ENT-SALES-003-028 the service hands the store a respondable that agrees with the response schema of the Operation (DEV-API-003, SPEC-110 §48.1)", () => {
  it("TC-API-ADM-ENT-SALES-003-028 the store is given a function", async () => {
    expect(await respondableOfTheService()).toEqual(expect.any(Function));
  });

  it.each(CASES)("TC-API-ADM-ENT-SALES-003-028 %s", async (_name, overrides, expected) => {
    const respondable = await respondableOfTheService();
    const row = offeringRow(1, overrides);
    expect(entryOfferingDetailSchema.safeParse(detailData(row)).success).toBe(expected);
    expect(respondable?.(row)).toBe(expected);
  });
});

const CHECKIN_CASES: [string, Partial<EntryOfferingRowLike>, boolean][] = [
  [
    "the same millisecond for the opening and the closing (J-10)",
    { checkinOpensAt: "2026-12-20T09:00:00.000Z", checkinClosesAt: "2026-12-20T09:00:00.000Z" },
    true,
  ],
  [
    "an opening after the closing",
    { checkinOpensAt: "2026-12-20T09:00:00.001Z", checkinClosesAt: "2026-12-20T09:00:00.000Z" },
    false,
  ],
  [
    "an opening one millisecond before the closing",
    { checkinOpensAt: "2026-12-20T08:59:59.999Z", checkinClosesAt: "2026-12-20T09:00:00.000Z" },
    true,
  ],
  ["no opening", { checkinOpensAt: null }, true],
  ["no closing", { checkinClosesAt: null }, true],
  ["neither an opening nor a closing", { checkinOpensAt: null, checkinClosesAt: null }, true],
];

describe("TC-API-ADM-ENT-SALES-003-032 the respondable and the response schema compare the check-in window when both ends are set (DEV-API-003, SPEC-110 §48.1, SPEC-100 §15.1)", () => {
  it.each(CHECKIN_CASES)("TC-API-ADM-ENT-SALES-003-032 %s", async (_name, overrides, expected) => {
    const respondable = await respondableOfTheService();
    const row = offeringRow(1, overrides);
    expect(entryOfferingDetailSchema.safeParse(detailData(row)).success).toBe(expected);
    expect(respondable?.(row)).toBe(expected);
  });
});
