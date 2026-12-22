import { purchaseEligibilityResponseSchema } from "@off-r39x/api-contract";
import { describe, expect, it } from "vitest";
import { evaluateOwnPurchaseEligibility } from "../../apps/api/src/api/services/index.ts";
import {
  createRecordingPurchaseEligibilityStore,
  ENTRY_REF,
  entryRow,
  GOODS_REF,
  goodsRow,
  KARAOKE_REF,
  karaokeRow,
  MISSING_REF,
  ref,
  SUBJECT,
} from "../harness/api/purchase-eligibility.ts";

// PR-L1-2b C1 (TC-API-005-203, G1): evaluateOwnPurchaseEligibility (apps/api service, plan C4 step 5) with a
// recording stub store. API-PUR-ELG-001, SPEC-030 §7.4-§7.6 (BR-SAL-003..006), UCR-110-004 (the mount flag is
// injected: no purchase route is registered in this release, so the route layer passes all false). The
// service imports no database or HTTP code; the judgement is packages/domain's evaluatePurchaseEligibility,
// so the cases here check the wiring (one read, input order, mount flag, own counts) and not the domain
// table (TC-API-005-101..108). Written before the service exists: every case fails on the missing export.
// The item input shape ({ kind, targetRef, requestedQuantity }) and the result shape are the plan's.

const ALL_STOPPED = { ENTRY: false, GOODS: false, KARAOKE: false } as const;
const ALL_MOUNTED = { ENTRY: true, GOODS: true, KARAOKE: true } as const;
type Item = { kind: "ENTRY" | "GOODS" | "KARAOKE"; targetRef: string; requestedQuantity: number };
const item = (kind: Item["kind"], targetRef: string, requestedQuantity = 1): Item => ({
  kind,
  targetRef,
  requestedQuantity,
});
const ok = (value: Awaited<ReturnType<typeof evaluateOwnPurchaseEligibility>>) => {
  if (value.kind !== "ok") throw new Error(`expected ok, got ${value.kind}`);
  return value.items;
};

describe("TC-API-005-203 evaluateOwnPurchaseEligibility reads once and keeps the input order (API-PUR-ELG-001)", () => {
  it("TC-API-005-203 the store is called once, with the verified subject and the refs split by kind", async () => {
    const store = createRecordingPurchaseEligibilityStore();
    const items = [
      item("KARAOKE", KARAOKE_REF),
      item("ENTRY", ENTRY_REF),
      item("GOODS", GOODS_REF, 2),
      item("ENTRY", MISSING_REF),
    ];
    await evaluateOwnPurchaseEligibility(store, SUBJECT, items, ALL_STOPPED);
    expect(store.calls).toEqual([
      {
        authSubject: SUBJECT,
        entryRefs: [ENTRY_REF, MISSING_REF],
        goodsRefs: [GOODS_REF],
        karaokeRefs: [KARAOKE_REF],
      },
    ]);
  });

  it("TC-API-005-203 an item list of one kind still reads once, with empty arrays for the others", async () => {
    const store = createRecordingPurchaseEligibilityStore();
    await evaluateOwnPurchaseEligibility(store, SUBJECT, [item("GOODS", GOODS_REF)], ALL_STOPPED);
    expect(store.calls).toEqual([
      { authSubject: SUBJECT, entryRefs: [], goodsRefs: [GOODS_REF], karaokeRefs: [] },
    ]);
  });

  it("TC-API-005-203 the result keeps the input order across kinds, with a missing ref in between", async () => {
    const store = createRecordingPurchaseEligibilityStore();
    const items = ok(
      await evaluateOwnPurchaseEligibility(
        store,
        SUBJECT,
        [
          item("KARAOKE", KARAOKE_REF),
          item("ENTRY", MISSING_REF),
          item("GOODS", GOODS_REF),
          item("ENTRY", ENTRY_REF),
        ],
        ALL_STOPPED,
      ),
    );
    expect(items.map((entry) => [entry.kind, entry.targetRef])).toEqual([
      ["KARAOKE", KARAOKE_REF],
      ["ENTRY", MISSING_REF],
      ["GOODS", GOODS_REF],
      ["ENTRY", ENTRY_REF],
    ]);
  });

  it("TC-API-005-203 a ref the store has no row for (not found, or the ref of another kind) is NOT_PUBLIC_OR_NOT_FOUND with a maximum of 0", async () => {
    const store = createRecordingPurchaseEligibilityStore();
    const items = ok(
      await evaluateOwnPurchaseEligibility(
        store,
        SUBJECT,
        // The Goods ref asked as ENTRY is a row of another kind: the store has no ENTRY row for it.
        [item("ENTRY", MISSING_REF), item("ENTRY", GOODS_REF), item("KARAOKE", ENTRY_REF)],
        ALL_MOUNTED,
      ),
    );
    for (const entry of items)
      expect(entry).toMatchObject({
        purchasable: false,
        reasons: ["NOT_PUBLIC_OR_NOT_FOUND"],
        maxPurchasableQuantity: 0,
      });
  });

  // UCR-030-006 (plan S-3): the service result carries the read unit price as an internal sixth field (`unitAmount`,
  // a decimal string, null for a target with no row and for a Karaoke) for the purchase start pre-check. The five fields
  // are unchanged and the HTTP response of API-PUR-ELG-001 still has the five keys only (TC-API-005-209 and
  // TC-RLM-004-296 assert the response).
  it("TC-API-005-203 every item has the five fields and the internal unitAmount, nothing else", async () => {
    const store = createRecordingPurchaseEligibilityStore();
    const items = ok(
      await evaluateOwnPurchaseEligibility(
        store,
        SUBJECT,
        [item("ENTRY", ENTRY_REF), item("ENTRY", MISSING_REF)],
        ALL_MOUNTED,
      ),
    );
    for (const entry of items)
      expect(Object.keys(entry).sort()).toEqual(
        [
          "kind",
          "maxPurchasableQuantity",
          "purchasable",
          "reasons",
          "targetRef",
          "unitAmount",
        ].sort(),
      );
  });
});

describe("TC-API-005-203 the mount flag decides SALES_STOPPED (UCR-110-004, SPEC-110 API-PUR-ELG-001)", () => {
  it("TC-API-005-203 with no kind mounted every existing target has SALES_STOPPED and a maximum of 0", async () => {
    const store = createRecordingPurchaseEligibilityStore();
    const items = ok(
      await evaluateOwnPurchaseEligibility(
        store,
        SUBJECT,
        [item("ENTRY", ENTRY_REF), item("GOODS", GOODS_REF), item("KARAOKE", KARAOKE_REF)],
        ALL_STOPPED,
      ),
    );
    for (const entry of items) {
      expect(entry.purchasable, entry.kind).toBe(false);
      expect(entry.reasons, entry.kind).toContain("SALES_STOPPED");
      expect(entry.maxPurchasableQuantity, entry.kind).toBe(0);
    }
  });

  it("TC-API-005-203 with ENTRY mounted, an Offering in its period with room is purchasable and the maximum is min(remaining, limit - own held - own committed)", async () => {
    const store = createRecordingPurchaseEligibilityStore({
      entries: [
        entryRow({ salesCapacity: 10, heldQuantity: 2, committedQuantity: 1, purchaseLimit: 4 }),
      ],
    });
    const items = ok(
      await evaluateOwnPurchaseEligibility(store, SUBJECT, [item("ENTRY", ENTRY_REF, 2)], {
        ...ALL_STOPPED,
        ENTRY: true,
      }),
    );
    expect(items).toEqual([
      {
        kind: "ENTRY",
        targetRef: ENTRY_REF,
        purchasable: true,
        reasons: [],
        maxPurchasableQuantity: 4,
        unitAmount: "1000",
      },
    ]);
  });

  it("TC-API-005-203 the flag is per kind: ENTRY mounted does not make GOODS or KARAOKE purchasable", async () => {
    const store = createRecordingPurchaseEligibilityStore();
    const items = ok(
      await evaluateOwnPurchaseEligibility(
        store,
        SUBJECT,
        [item("ENTRY", ENTRY_REF), item("GOODS", GOODS_REF), item("KARAOKE", KARAOKE_REF)],
        { ENTRY: true, GOODS: false, KARAOKE: false },
      ),
    );
    expect(items.map((entry) => [entry.kind, entry.purchasable])).toEqual([
      ["ENTRY", true],
      ["GOODS", false],
      ["KARAOKE", false],
    ]);
    expect(items[1]?.reasons).toContain("SALES_STOPPED");
    expect(items[2]?.reasons).toContain("SALES_STOPPED");
  });

  it("TC-API-005-203 with GOODS mounted, Goods uses the Inventory counters and its own limit", async () => {
    const store = createRecordingPurchaseEligibilityStore({
      goods: [
        goodsRow({
          purchaseLimit: 3,
          inventory: { saleableCapacity: 5, heldQuantity: 1, committedQuantity: 1 },
        }),
      ],
    });
    const items = ok(
      await evaluateOwnPurchaseEligibility(store, SUBJECT, [item("GOODS", GOODS_REF, 1)], {
        ...ALL_STOPPED,
        GOODS: true,
      }),
    );
    expect(items[0]).toMatchObject({ purchasable: true, reasons: [], maxPurchasableQuantity: 3 });
  });

  it("TC-API-005-203 with KARAOKE mounted, an AVAILABLE Slot is purchasable with a maximum of 1; a HELD Slot is SLOT_UNAVAILABLE with 0", async () => {
    const heldRef = ref(0x14);
    const store = createRecordingPurchaseEligibilityStore({
      karaoke: [karaokeRow(), karaokeRow({ publicRef: heldRef, slotState: "HELD" })],
    });
    const items = ok(
      await evaluateOwnPurchaseEligibility(
        store,
        SUBJECT,
        [item("KARAOKE", KARAOKE_REF), item("KARAOKE", heldRef)],
        { ...ALL_STOPPED, KARAOKE: true },
      ),
    );
    expect(items[0]).toMatchObject({ purchasable: true, reasons: [], maxPurchasableQuantity: 1 });
    expect(items[1]).toMatchObject({
      purchasable: false,
      reasons: ["SLOT_UNAVAILABLE"],
      maxPurchasableQuantity: 0,
    });
  });

  it("TC-API-005-203 the database period flags and the Sale Control State are reasons even when mounted", async () => {
    const store = createRecordingPurchaseEligibilityStore({
      entries: [entryRow({ salesNotStarted: true })],
      goods: [goodsRow({ salesClosed: true })],
      karaoke: [karaokeRow({ saleControlState: "SUSPENDED" })],
    });
    const items = ok(
      await evaluateOwnPurchaseEligibility(
        store,
        SUBJECT,
        [item("ENTRY", ENTRY_REF), item("GOODS", GOODS_REF), item("KARAOKE", KARAOKE_REF)],
        ALL_MOUNTED,
      ),
    );
    expect(items.map((entry) => entry.reasons)).toEqual([
      ["SALES_NOT_STARTED"],
      ["SALES_CLOSED"],
      ["SALES_STOPPED"],
    ]);
    for (const entry of items) expect(entry.maxPurchasableQuantity).toBe(0);
  });
});

describe("TC-API-005-203 the Purchase Limit counts the Profile's own consumption only (BR-SAL-006, SPEC-030 §7.5)", () => {
  const mountedEntry = { ...ALL_STOPPED, ENTRY: true };

  it("TC-API-005-203 limit 4, own HELD 1 and COMMITTED 2: a request of 1 passes, a request of 2 is PURCHASE_LIMIT_EXCEEDED", async () => {
    const store = createRecordingPurchaseEligibilityStore({
      entries: [entryRow({ purchaseLimit: 4, ownHeldQuantity: 1, ownCommittedQuantity: 2 })],
    });
    const one = ok(
      await evaluateOwnPurchaseEligibility(
        store,
        SUBJECT,
        [item("ENTRY", ENTRY_REF, 1)],
        mountedEntry,
      ),
    );
    expect(one[0]).toMatchObject({ purchasable: true, reasons: [], maxPurchasableQuantity: 1 });
    const two = ok(
      await evaluateOwnPurchaseEligibility(
        store,
        SUBJECT,
        [item("ENTRY", ENTRY_REF, 2)],
        mountedEntry,
      ),
    );
    expect(two[0]).toMatchObject({
      purchasable: false,
      reasons: ["PURCHASE_LIMIT_EXCEEDED"],
      maxPurchasableQuantity: 1,
    });
  });

  it("TC-API-005-203 another Profile's consumption is in the counters only: limit 4, own 0, counter held 3 of 5: 2 is purchasable, 3 is INSUFFICIENT_QUANTITY and nothing else", async () => {
    const store = createRecordingPurchaseEligibilityStore({
      entries: [entryRow({ salesCapacity: 5, heldQuantity: 3, purchaseLimit: 4 })],
    });
    const two = ok(
      await evaluateOwnPurchaseEligibility(
        store,
        SUBJECT,
        [item("ENTRY", ENTRY_REF, 2)],
        mountedEntry,
      ),
    );
    expect(two[0]).toMatchObject({ purchasable: true, reasons: [], maxPurchasableQuantity: 2 });
    const three = ok(
      await evaluateOwnPurchaseEligibility(
        store,
        SUBJECT,
        [item("ENTRY", ENTRY_REF, 3)],
        mountedEntry,
      ),
    );
    expect(three[0]).toMatchObject({
      purchasable: false,
      reasons: ["INSUFFICIENT_QUANTITY"],
      maxPurchasableQuantity: 2,
    });
  });

  it("TC-API-005-203 Karaoke: the own ACTIVE Holds and confirmed Reservations reach the limit", async () => {
    const store = createRecordingPurchaseEligibilityStore({
      karaoke: [
        karaokeRow({ purchaseLimit: 2, ownActiveHoldCount: 1, ownConfirmedReservationCount: 1 }),
      ],
    });
    const items = ok(
      await evaluateOwnPurchaseEligibility(store, SUBJECT, [item("KARAOKE", KARAOKE_REF)], {
        ...ALL_STOPPED,
        KARAOKE: true,
      }),
    );
    expect(items[0]).toMatchObject({
      purchasable: false,
      reasons: ["PURCHASE_LIMIT_EXCEEDED"],
      maxPurchasableQuantity: 0,
    });
  });
});

describe("TC-API-005-203 a read that cannot decide is a failure, never a partial result (SPEC-110 API-PUR-ELG-001 Safety, §51)", () => {
  const items = [item("ENTRY", ENTRY_REF), item("GOODS", GOODS_REF)];

  it("TC-API-005-203 unavailable is database_unavailable", async () => {
    const store = createRecordingPurchaseEligibilityStore();
    store.inject("FP.DB.INSIDE_STATEMENT");
    expect(await evaluateOwnPurchaseEligibility(store, SUBJECT, items, ALL_MOUNTED)).toEqual({
      kind: "database_unavailable",
    });
  });

  it("TC-API-005-203 profile_missing is profile_missing", async () => {
    const store = createRecordingPurchaseEligibilityStore();
    store.inject("PURCHASE.PROFILE_MISSING");
    expect(await evaluateOwnPurchaseEligibility(store, SUBJECT, items, ALL_MOUNTED)).toEqual({
      kind: "profile_missing",
    });
  });

  it("TC-API-005-203 one Goods row without an Inventory row makes the whole result undeterminable, with no item", async () => {
    const store = createRecordingPurchaseEligibilityStore({
      entries: [entryRow()],
      goods: [goodsRow({ inventory: null })],
    });
    const result = await evaluateOwnPurchaseEligibility(store, SUBJECT, items, ALL_MOUNTED);
    expect(result).toEqual({ kind: "undeterminable" });
  });

  it("TC-API-005-203 a store that throws makes the service throw (the route answers 500)", async () => {
    const store = createRecordingPurchaseEligibilityStore();
    store.inject("PURCHASE.STORE_THROWS");
    await expect(
      evaluateOwnPurchaseEligibility(store, SUBJECT, items, ALL_MOUNTED),
    ).rejects.toThrow("synthetic purchase store failure");
  });
});

// Review finding B: the response schema refuses a positive maximum beside a zero-maximum reason, so every
// output of the domain judgement must satisfy it (the refine must not refuse a correct answer). The cases
// walk rows that produce every reason, for each kind, mounted and not, and check the schema on the output.
describe("TC-API-005-203 every output of the judgement satisfies the response schema (max 0 with NOT_PUBLIC, SALES_*, SOLD_OUT, SLOT_UNAVAILABLE, PAYMENT_WINDOW_TOO_SHORT)", () => {
  type Out = { purchasable: boolean; reasons: string[]; maxPurchasableQuantity: number };
  const accepted = (kinds: [string, string][], items: Out[]) =>
    purchaseEligibilityResponseSchema.safeParse({
      items: items.map((entry, position) => ({
        kind: kinds[position]?.[0],
        target_ref: kinds[position]?.[1],
        purchasable: entry.purchasable,
        reasons: entry.reasons,
        max_purchasable_quantity: entry.maxPurchasableQuantity,
      })),
    }).success;

  const stockVariants = [
    {},
    { salesNotStarted: true },
    { salesClosed: true },
    { saleControlState: "SUSPENDED" as const },
    { capacity: 10, held: 10 },
    { capacity: 10, held: 4, committed: 4 },
    { capacity: 10, held: 9 },
    { limit: 2, ownHeld: 1, ownCommitted: 1 },
    { limit: 3, ownCommitted: 1 },
    { salesNotStarted: true, capacity: 5, held: 5, limit: 1, ownHeld: 1 },
    { salesClosed: true, saleControlState: "SUSPENDED" as const, limit: 1, ownCommitted: 1 },
  ];
  const slotStates = ["AVAILABLE", "HELD", "SOLD", "SALES_STOPPED"] as const;
  const karaokeVariants = slotStates.flatMap((slotState) =>
    [false, true].flatMap((paymentWindowTooShort) =>
      [
        {},
        { ownActiveHoldCount: 1 },
        { ownConfirmedReservationCount: 1 },
        { salesClosed: true },
      ].map((extra) => ({ slotState, paymentWindowTooShort, ...extra })),
    ),
  );

  for (const mounted of [ALL_STOPPED, ALL_MOUNTED]) {
    const label = mounted.ENTRY ? "mounted" : "not mounted";

    it(`TC-API-005-203 ENTRY and GOODS, ${label}: every result is accepted by purchaseEligibilityResponseSchema, and the reasons occur`, async () => {
      const seen = new Set<string>();
      for (const [index, v] of stockVariants.entries()) {
        for (const requested of [1, 2, 3]) {
          const shared = {
            saleControlState: v.saleControlState ?? ("ENABLED" as const),
            salesNotStarted: v.salesNotStarted ?? false,
            salesClosed: v.salesClosed ?? false,
            purchaseLimit: v.limit ?? 4,
            ownHeldQuantity: v.ownHeld ?? 0,
            ownCommittedQuantity: v.ownCommitted ?? 0,
          };
          const store = createRecordingPurchaseEligibilityStore({
            entries: [
              entryRow({
                ...shared,
                salesCapacity: v.capacity ?? 10,
                heldQuantity: v.held ?? 0,
                committedQuantity: v.committed ?? 0,
              }),
            ],
            goods: [
              goodsRow({
                ...shared,
                inventory: {
                  saleableCapacity: v.capacity ?? 10,
                  heldQuantity: v.held ?? 0,
                  committedQuantity: v.committed ?? 0,
                },
              }),
            ],
          });
          const items = ok(
            await evaluateOwnPurchaseEligibility(
              store,
              SUBJECT,
              [item("ENTRY", ENTRY_REF, requested), item("GOODS", GOODS_REF, requested)],
              mounted,
            ),
          );
          for (const entry of items) for (const reason of entry.reasons) seen.add(reason);
          expect(
            accepted(
              [
                ["ENTRY", ENTRY_REF],
                ["GOODS", GOODS_REF],
              ],
              items,
            ),
            `variant ${index} requested ${requested} ${JSON.stringify(items)}`,
          ).toBe(true);
        }
      }
      for (const reason of [
        "SALES_NOT_STARTED",
        "SALES_CLOSED",
        "SALES_STOPPED",
        "SOLD_OUT",
        "INSUFFICIENT_QUANTITY",
        "PURCHASE_LIMIT_EXCEEDED",
      ])
        expect(seen.has(reason), reason).toBe(true);
    });

    it(`TC-API-005-203 KARAOKE, ${label}: every Slot state, payment window and own count gives a result the schema accepts, and a missing ref too`, async () => {
      const seen = new Set<string>();
      for (const [index, variant] of karaokeVariants.entries()) {
        const store = createRecordingPurchaseEligibilityStore({ karaoke: [karaokeRow(variant)] });
        const items = ok(
          await evaluateOwnPurchaseEligibility(
            store,
            SUBJECT,
            [item("KARAOKE", KARAOKE_REF), item("KARAOKE", MISSING_REF)],
            mounted,
          ),
        );
        for (const entry of items) for (const reason of entry.reasons) seen.add(reason);
        expect(
          accepted(
            [
              ["KARAOKE", KARAOKE_REF],
              ["KARAOKE", MISSING_REF],
            ],
            items,
          ),
          `variant ${index} ${JSON.stringify(items)}`,
        ).toBe(true);
      }
      for (const reason of [
        "NOT_PUBLIC_OR_NOT_FOUND",
        "SALES_STOPPED",
        "SLOT_UNAVAILABLE",
        "PAYMENT_WINDOW_TOO_SHORT",
        "PURCHASE_LIMIT_EXCEEDED",
      ])
        expect(seen.has(reason), reason).toBe(true);
    });
  }
});
