// PR-GK-5 C1. TC-API-011-003 (G1): the public Karaoke sales state and Slot availability (SPEC-110 §26.3
// API-PUB-KRK-003 / 004, §27, UCR-110-004, SPEC-090 KRK-AVL-001 / 004 / 005, BR-KRK-003 / 005 / 012) and the
// Karaoke public read service (API-PUB-KRK-001 / 005 / 006, A-1 / A-2 of the plan supplement). Pure functions
// and a stub store; no database, no clock. The functions below do not exist yet, so this file fails until
// PR-GK-5 C4. Synthetic data only.
//
// Contract the implementation must meet (plan 5.4, fixed here):
//   @off-r39x/domain:
//     evaluatePublicKaraokeSalesAvailability(input: PurchaseSaleConditions)
//       -> { availability: "AVAILABLE"; reason: null }
//        | { availability: "UNAVAILABLE"; reason: "SALES_NOT_STARTED" | "SALES_CLOSED" | "SALES_STOPPED" }
//     evaluatePublicKaraokeSlotAvailability(
//       input: PurchaseSaleConditions & { slotState: KaraokeSlotState; paymentWindowTooShort: boolean })
//       -> { availability: "AVAILABLE"; reason: null }
//        | { availability: "UNAVAILABLE"; reason: HELD | SOLD | SALES_STOPPED | SALES_NOT_STARTED
//                                                | SALES_CLOSED | PAYMENT_WINDOW_TOO_SHORT }
//   apps/api services (exported from services/index.ts), each `(store, ..., { purchaseRouteMounted })`:
//     readKaraokeSales(store, options)             -> PublicReadResult<KaraokeSalesRecord>
//     listKaraokeBuckets(store, date, options)     -> PublicReadResult<{ hour, totalCount, availableCount }[]>
//     listKaraokeSlots(store, date, options)       -> PublicReadResult<KaraokeSlotSaleRecord[]>
//     readKaraokeSlot(store, slotRef, options)     -> PublicReadResult<KaraokeSlotDetailRecord>
//   Records (camel case; no state, flag, hour, businessDate, configuration or counter leaves the service):
//     KaraokeSalesRecord      { name, unitAmount, currency, salesStartsAt, salesEndsAt, purchaseLimit,
//                               standardUsageMinutes, standardMaintenanceMinutes, availability, reason, saleDates }
//     KaraokeSlotSaleRecord   { publicRef, usageStart, usageEnd, availability, reason }
//     KaraokeSlotDetailRecord KaraokeSlotSaleRecord & { unitAmount, currency, purchaseLimit }
import {
  evaluatePublicKaraokeSalesAvailability,
  evaluatePublicKaraokeSlotAvailability,
  evaluatePublicSaleAvailability,
  evaluatePurchaseEligibility,
  type KaraokeSlotState,
  type PurchaseSaleConditions,
} from "@off-r39x/domain";
import { describe, expect, expectTypeOf, it } from "vitest";
import { isPurchaseMounted } from "../../apps/api/src/api/routes/public.ts";
import { ROUTES } from "../../apps/api/src/api/routes.ts";
import {
  listKaraokeBuckets,
  listKaraokeSlots,
  type PublicContentStore,
  readKaraokeSales,
  readKaraokeSlot,
} from "../../apps/api/src/api/services/index.ts";
import {
  KARAOKE_DATE,
  KARAOKE_SALE_DATES,
  KARAOKE_SLOT_REFS,
  type KaraokeConfigurationRowFixture,
  type KaraokeSlotRowFixture,
  karaokeConfigurationRow,
  karaokeSlotRows,
  registryWithKaraokePurchase,
} from "../harness/api/public-read.ts";

const STATES = [
  "AVAILABLE",
  "HELD",
  "SOLD",
  "SALES_STOPPED",
] as const satisfies readonly KaraokeSlotState[];
const FLAGS = [true, false] as const;

type SlotInput = PurchaseSaleConditions & {
  slotState: KaraokeSlotState;
  paymentWindowTooShort: boolean;
};
/** API-PUB-KRK-004 spelled out from the specification, independent of the implementation. */
const expectedSlotReason = (i: SlotInput) => {
  if (i.slotState === "HELD") return "HELD";
  if (i.slotState === "SOLD") return "SOLD";
  if (i.slotState === "SALES_STOPPED" || !i.purchaseRouteMounted) return "SALES_STOPPED";
  if (i.salesNotStarted) return "SALES_NOT_STARTED";
  if (i.salesClosed) return "SALES_CLOSED";
  if (i.saleControlState === "SUSPENDED") return "SALES_STOPPED";
  if (i.paymentWindowTooShort) return "PAYMENT_WINDOW_TOO_SHORT";
  return null;
};
const everySlotInput = (): SlotInput[] => {
  const out: SlotInput[] = [];
  for (const slotState of STATES)
    for (const purchaseRouteMounted of FLAGS)
      for (const salesNotStarted of FLAGS)
        for (const salesClosed of FLAGS)
          for (const saleControlState of ["ENABLED", "SUSPENDED"] as const)
            for (const paymentWindowTooShort of FLAGS)
              out.push({
                slotState,
                purchaseRouteMounted,
                salesNotStarted,
                salesClosed,
                saleControlState,
                paymentWindowTooShort,
              });
  return out;
};

describe("TC-API-011-003 evaluatePublicKaraokeSlotAvailability (API-PUB-KRK-004, UCR-110-004, KRK-AVL-001)", () => {
  it("covers 128 inputs (4 states x mounted x not started x closed x SUSPENDED x payment window)", () => {
    expect(everySlotInput()).toHaveLength(128);
  });

  it("answers the first applicable reason in the order HELD, SOLD, Slot stop or no purchase route, not started, closed, SUSPENDED, payment window, else AVAILABLE with a null reason, for every input", () => {
    for (const input of everySlotInput()) {
      const reason = expectedSlotReason(input);
      expect(evaluatePublicKaraokeSlotAvailability(input), JSON.stringify(input)).toEqual(
        reason === null
          ? { availability: "AVAILABLE", reason: null }
          : { availability: "UNAVAILABLE", reason },
      );
    }
  });

  it("spot checks of the order: HELD and SOLD beat everything, a Slot stop and a missing purchase route beat the period, the period beats SUSPENDED and the payment window", () => {
    const base: SlotInput = {
      slotState: "AVAILABLE",
      purchaseRouteMounted: true,
      salesNotStarted: false,
      salesClosed: false,
      saleControlState: "ENABLED",
      paymentWindowTooShort: false,
    };
    const worst = {
      purchaseRouteMounted: false,
      salesNotStarted: true,
      salesClosed: true,
      saleControlState: "SUSPENDED" as const,
      paymentWindowTooShort: true,
    };
    const reasonOf = (input: SlotInput) => evaluatePublicKaraokeSlotAvailability(input).reason;
    expect(reasonOf({ ...base, ...worst, slotState: "HELD" })).toBe("HELD");
    expect(reasonOf({ ...base, ...worst, slotState: "SOLD" })).toBe("SOLD");
    expect(reasonOf({ ...base, ...worst, slotState: "SALES_STOPPED" })).toBe("SALES_STOPPED");
    expect(reasonOf({ ...base, ...worst })).toBe("SALES_STOPPED"); // unmounted, period ignored
    expect(reasonOf({ ...base, ...worst, purchaseRouteMounted: true })).toBe("SALES_NOT_STARTED");
    expect(
      reasonOf({ ...base, ...worst, purchaseRouteMounted: true, salesNotStarted: false }),
    ).toBe("SALES_CLOSED");
    expect(
      reasonOf({
        ...base,
        ...worst,
        purchaseRouteMounted: true,
        salesNotStarted: false,
        salesClosed: false,
      }),
    ).toBe("SALES_STOPPED"); // SUSPENDED
    expect(reasonOf({ ...base, paymentWindowTooShort: true, slotState: "AVAILABLE" })).toBe(
      "PAYMENT_WINDOW_TOO_SHORT",
    );
    expect(reasonOf(base)).toBeNull();
  });

  it("is AVAILABLE exactly when the purchase eligibility (KARAOKE, no own Hold or Reservation, limit 1) is purchasable, for every input (KRK-AVL-002 / 003: the public state is the eligibility without the per-user conditions)", () => {
    for (const input of everySlotInput()) {
      const { slotState, paymentWindowTooShort, ...conditions } = input;
      const eligibility = evaluatePurchaseEligibility({
        kind: "KARAOKE",
        requestedQuantity: 1,
        target: {
          ...conditions,
          slotState,
          paymentWindowTooShort,
          purchaseLimit: 1,
          ownActiveHoldCount: 0,
          ownConfirmedReservationCount: 0,
        },
      });
      expect(
        evaluatePublicKaraokeSlotAvailability(input).availability === "AVAILABLE",
        JSON.stringify(input),
      ).toBe(eligibility.purchasable);
    }
  });

  it("no input is AVAILABLE while the Karaoke purchase Operation is not registered (this release)", () => {
    for (const input of everySlotInput().filter((i) => !i.purchaseRouteMounted))
      expect(evaluatePublicKaraokeSlotAvailability(input).availability).toBe("UNAVAILABLE");
  });

  it("states every Slot State and Sale Control State (DEV-TS-010): an unknown one throws instead of being treated as AVAILABLE", () => {
    const base: SlotInput = {
      slotState: "AVAILABLE",
      purchaseRouteMounted: true,
      salesNotStarted: false,
      salesClosed: false,
      saleControlState: "ENABLED",
      paymentWindowTooShort: false,
    };
    expect(() =>
      evaluatePublicKaraokeSlotAvailability({
        ...base,
        slotState: "PAUSED" as unknown as KaraokeSlotState,
      }),
    ).toThrow(/Unexpected value: PAUSED/);
    expect(() =>
      evaluatePublicKaraokeSlotAvailability({
        ...base,
        saleControlState: "PAUSED" as unknown as SlotInput["saleControlState"],
      }),
    ).toThrow(/Unexpected value: PAUSED/);
  });

  it("takes the sale conditions of the purchase eligibility plus the Slot State and the payment window flag", () => {
    expectTypeOf<Parameters<typeof evaluatePublicKaraokeSlotAvailability>[0]>().toEqualTypeOf<
      PurchaseSaleConditions & { slotState: KaraokeSlotState; paymentWindowTooShort: boolean }
    >();
  });
});

describe("TC-API-011-003 evaluatePublicKaraokeSalesAvailability (API-PUB-KRK-003, BR-SAL-003, UCR-110-004)", () => {
  const SALES_INPUTS = FLAGS.flatMap((salesNotStarted) =>
    FLAGS.flatMap((salesClosed) =>
      (["ENABLED", "SUSPENDED"] as const).flatMap((saleControlState) =>
        FLAGS.map((purchaseRouteMounted) => ({
          salesNotStarted,
          salesClosed,
          saleControlState,
          purchaseRouteMounted,
        })),
      ),
    ),
  );

  it("is evaluatePublicSaleAvailability with remaining capacity for each of the 16 inputs and never answers SOLD_OUT", () => {
    expect(SALES_INPUTS).toHaveLength(16);
    for (const input of SALES_INPUTS) {
      const result = evaluatePublicKaraokeSalesAvailability(input);
      expect(result, JSON.stringify(input)).toEqual(
        evaluatePublicSaleAvailability({ ...input, hasRemainingCapacity: true }),
      );
      expect(result.reason).not.toBe("SOLD_OUT");
    }
  });

  it("answers not started, closed, SUSPENDED or unmounted (SALES_STOPPED) in this order, else AVAILABLE", () => {
    const base = {
      salesNotStarted: false,
      salesClosed: false,
      saleControlState: "ENABLED" as const,
      purchaseRouteMounted: true,
    };
    expect(evaluatePublicKaraokeSalesAvailability(base)).toEqual({
      availability: "AVAILABLE",
      reason: null,
    });
    expect(
      evaluatePublicKaraokeSalesAvailability({
        salesNotStarted: true,
        salesClosed: true,
        saleControlState: "SUSPENDED",
        purchaseRouteMounted: false,
      }),
    ).toEqual({ availability: "UNAVAILABLE", reason: "SALES_NOT_STARTED" });
    expect(evaluatePublicKaraokeSalesAvailability({ ...base, salesClosed: true })).toEqual({
      availability: "UNAVAILABLE",
      reason: "SALES_CLOSED",
    });
    expect(
      evaluatePublicKaraokeSalesAvailability({ ...base, saleControlState: "SUSPENDED" }),
    ).toEqual({ availability: "UNAVAILABLE", reason: "SALES_STOPPED" });
    expect(
      evaluatePublicKaraokeSalesAvailability({ ...base, purchaseRouteMounted: false }),
    ).toEqual({ availability: "UNAVAILABLE", reason: "SALES_STOPPED" });
  });

  it("its reason type has no SOLD_OUT", () => {
    expectTypeOf<
      ReturnType<typeof evaluatePublicKaraokeSalesAvailability>["reason"]
    >().toEqualTypeOf<"SALES_NOT_STARTED" | "SALES_CLOSED" | "SALES_STOPPED" | null>();
  });

  it("an unknown Sale Control State throws", () => {
    expect(() =>
      evaluatePublicKaraokeSalesAvailability({
        salesNotStarted: false,
        salesClosed: false,
        saleControlState: "PAUSED" as unknown as "ENABLED",
        purchaseRouteMounted: true,
      }),
    ).toThrow(/Unexpected value: PAUSED/);
  });
});

describe("TC-API-011-003 the Karaoke purchase Operation in the route registry (UCR-110-004)", () => {
  it("is not registered in this release and is registered by API-PUR-KRK-001 alone", () => {
    expect(isPurchaseMounted(ROUTES, "KARAOKE")).toBe(false);
    expect(isPurchaseMounted(registryWithKaraokePurchase(), "KARAOKE")).toBe(true);
  });
});

// ---- service -----------------------------------------------------------------------------------------------

const MOUNTED = { purchaseRouteMounted: true };
const UNMOUNTED = { purchaseRouteMounted: false };
const row = (
  index: number,
  overrides: Partial<KaraokeSlotRowFixture> = {},
): KaraokeSlotRowFixture => ({
  ...(karaokeSlotRows()[index] as KaraokeSlotRowFixture),
  ...overrides,
});
const config = (
  overrides: Partial<KaraokeConfigurationRowFixture> = {},
): KaraokeConfigurationRowFixture => ({ ...karaokeConfigurationRow(), ...overrides });

type Answers = {
  sales?: unknown;
  daySlots?: unknown;
  slot?: unknown;
};
/** A stub store answering exactly what is given (an omitted read answers a hard failure). */
const storeOf = (answers: Answers): PublicContentStore =>
  ({
    readKaraokeSales: async () => answers.sales ?? { status: "unavailable" },
    listKaraokeDaySlots: async () => answers.daySlots ?? { status: "unavailable" },
    readKaraokeSlot: async () => answers.slot ?? { status: "unavailable" },
  }) as unknown as PublicContentStore;
const salesOk = (overrides: Record<string, unknown> = {}) => ({
  status: "ok",
  configuration: config(),
  saleDates: [...KARAOKE_SALE_DATES],
  hasInvalidSlot: false,
  ...overrides,
});
const daySlotsOk = (items: KaraokeSlotRowFixture[], overrides: Record<string, unknown> = {}) => ({
  status: "ok",
  configuration: config(),
  hasUndatableSlot: false,
  items,
  ...overrides,
});
const slotFound = (slot: KaraokeSlotRowFixture, overrides: Record<string, unknown> = {}) => ({
  status: "found",
  configuration: config(),
  slot,
  ...overrides,
});
const ALL_ROWS = () => karaokeSlotRows();

/** Runs the four reads against the same configuration problem (the Slot-less answers of each). */
const runEmpty = async (configuration: KaraokeConfigurationRowFixture) => ({
  sales: await readKaraokeSales(storeOf({ sales: salesOk({ configuration }) }), UNMOUNTED),
  buckets: await listKaraokeBuckets(
    storeOf({ daySlots: daySlotsOk([], { configuration }) }),
    KARAOKE_DATE,
    UNMOUNTED,
  ),
  slots: await listKaraokeSlots(
    storeOf({ daySlots: daySlotsOk([], { configuration }) }),
    KARAOKE_DATE,
    UNMOUNTED,
  ),
  detail: await readKaraokeSlot(
    storeOf({ slot: { status: "not_found", configuration } }),
    KARAOKE_SLOT_REFS[0],
    UNMOUNTED,
  ),
});

describe("TC-API-011-003 readKaraokeSales service (API-PUB-006, API-PUB-KRK-003 / 005)", () => {
  it("in this release (no purchase route) an ENABLED configuration in its period is SALES_STOPPED, with the sale dates and without the flags, the control state or any count", async () => {
    const result = await readKaraokeSales(storeOf({ sales: salesOk() }), UNMOUNTED);
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.data).toMatchObject({
      name: "Synthetic karaoke",
      unitAmount: "500",
      currency: "JPY",
      salesStartsAt: "2030-06-01T00:00:00.000Z",
      salesEndsAt: "2030-06-30T00:00:00.000Z",
      purchaseLimit: 1,
      standardUsageMinutes: 15,
      standardMaintenanceMinutes: 5,
      availability: "UNAVAILABLE",
      reason: "SALES_STOPPED",
      saleDates: ["2030-06-15", "2030-06-16"],
    });
    for (const key of [
      "saleControlState",
      "salesNotStarted",
      "salesClosed",
      "hasInvalidSlot",
      "hasUndatableSlot",
      "configuration",
    ])
      expect(result.data, key).not.toHaveProperty(key);
  });

  it("follows the period before the missing purchase route: not started and closed keep their own reasons (API-PUB-KRK-003)", async () => {
    const reason = async (overrides: Partial<KaraokeConfigurationRowFixture>, mounted: boolean) => {
      const result = await readKaraokeSales(
        storeOf({ sales: salesOk({ configuration: config(overrides) }) }),
        { purchaseRouteMounted: mounted },
      );
      if (result.kind !== "ok") throw new Error(result.kind);
      return result.data.reason;
    };
    expect(await reason({ salesNotStarted: true }, false)).toBe("SALES_NOT_STARTED");
    expect(await reason({ salesClosed: true }, false)).toBe("SALES_CLOSED");
    expect(await reason({ saleControlState: "SUSPENDED" }, false)).toBe("SALES_STOPPED");
    expect(await reason({}, true)).toBeNull();
    expect(await reason({ salesNotStarted: true }, true)).toBe("SALES_NOT_STARTED");
    expect(await reason({ salesClosed: true }, true)).toBe("SALES_CLOSED");
    expect(await reason({ saleControlState: "SUSPENDED" }, true)).toBe("SALES_STOPPED");
  });

  it("an empty sale_dates is a successful answer (a configuration without Slots)", async () => {
    const result = await readKaraokeSales(storeOf({ sales: salesOk({ saleDates: [] }) }), MOUNTED);
    if (result.kind !== "ok") throw new Error(result.kind);
    expect(result.data.saleDates).toEqual([]);
  });

  it("maps the store statuses: no Event or no configuration is not_found (404), two Events or two configurations are inconsistent (500), a database failure is database_unavailable (503)", async () => {
    const run = (sales: unknown) => readKaraokeSales(storeOf({ sales }), UNMOUNTED);
    expect(await run({ status: "no_configuration" })).toEqual({ kind: "not_found" });
    expect(await run({ status: "multiple_events" })).toEqual({ kind: "inconsistent" });
    expect(await run({ status: "multiple_configurations" })).toEqual({ kind: "inconsistent" });
    expect(await run({ status: "unavailable" })).toEqual({ kind: "database_unavailable" });
  });

  it("a Slot without a business date anywhere in the Event makes the whole Operation invalid_row (API-PUB-KRK-006, A-2), also with sale dates present", async () => {
    expect(
      await readKaraokeSales(storeOf({ sales: salesOk({ hasInvalidSlot: true }) }), UNMOUNTED),
    ).toEqual({ kind: "invalid_row" });
    expect(
      await readKaraokeSales(
        storeOf({ sales: salesOk({ hasInvalidSlot: true, saleDates: [] }) }),
        MOUNTED,
      ),
    ).toEqual({ kind: "invalid_row" });
  });

  it("a configuration value the contract cannot carry is invalid_row, never a guessed state (A-1)", async () => {
    for (const bad of [
      config({ salesStartsAt: "infinity" }),
      config({ salesStartsAt: "-infinity" }),
      config({ salesEndsAt: "infinity" }),
      config({ salesEndsAt: "-infinity" }),
      config({ saleControlState: "PAUSED" as unknown as "ENABLED" }),
    ])
      expect(
        await readKaraokeSales(storeOf({ sales: salesOk({ configuration: bad }) }), UNMOUNTED),
        JSON.stringify(bad),
      ).toEqual({ kind: "invalid_row" });
  });
});

describe("TC-API-011-003 listKaraokeSlots service (API-PUB-008, API-PUB-KRK-004 / 005)", () => {
  it("in this release returns every Slot in the store's order: HELD and SOLD keep their reasons and the others are SALES_STOPPED, without the state, the flag, the hour or any date field", async () => {
    const result = await listKaraokeSlots(
      storeOf({ daySlots: daySlotsOk(ALL_ROWS()) }),
      KARAOKE_DATE,
      UNMOUNTED,
    );
    if (result.kind !== "ok") throw new Error(result.kind);
    expect(result.data.map((slot) => [slot.publicRef, slot.availability, slot.reason])).toEqual([
      [KARAOKE_SLOT_REFS[0], "UNAVAILABLE", "SALES_STOPPED"],
      [KARAOKE_SLOT_REFS[1], "UNAVAILABLE", "SALES_STOPPED"],
      [KARAOKE_SLOT_REFS[2], "UNAVAILABLE", "HELD"],
      [KARAOKE_SLOT_REFS[3], "UNAVAILABLE", "SOLD"],
      [KARAOKE_SLOT_REFS[4], "UNAVAILABLE", "SALES_STOPPED"],
      [KARAOKE_SLOT_REFS[5], "UNAVAILABLE", "SALES_STOPPED"],
    ]);
    expect(result.data[0]).toMatchObject({
      usageStart: "2030-06-15T01:00:00.000Z",
      usageEnd: "2030-06-15T01:15:00.000Z",
    });
    for (const slot of result.data)
      for (const key of ["state", "paymentWindowTooShort", "hour", "businessDate", "cycleEnd"])
        expect(slot, key).not.toHaveProperty(key);
  });

  it("with the purchase route registered each Slot follows API-PUB-KRK-004 with the configuration's flags", async () => {
    const reasons = async (
      configuration: KaraokeConfigurationRowFixture,
      rows: KaraokeSlotRowFixture[],
    ) => {
      const result = await listKaraokeSlots(
        storeOf({ daySlots: daySlotsOk(rows, { configuration }) }),
        KARAOKE_DATE,
        MOUNTED,
      );
      if (result.kind !== "ok") throw new Error(result.kind);
      return result.data.map((slot) => slot.reason);
    };
    const rows = [
      row(0),
      row(1, { paymentWindowTooShort: true }),
      row(2),
      row(3),
      row(4),
      row(5, { state: "SALES_STOPPED" }),
    ];
    expect(await reasons(config(), rows)).toEqual([
      null,
      "PAYMENT_WINDOW_TOO_SHORT",
      "HELD",
      "SOLD",
      "SALES_STOPPED",
      "SALES_STOPPED",
    ]);
    expect((await reasons(config({ salesNotStarted: true }), rows)).slice(0, 2)).toEqual([
      "SALES_NOT_STARTED",
      "SALES_NOT_STARTED",
    ]);
    expect((await reasons(config({ salesClosed: true }), rows)).slice(0, 2)).toEqual([
      "SALES_CLOSED",
      "SALES_CLOSED",
    ]);
    expect((await reasons(config({ saleControlState: "SUSPENDED" }), rows)).slice(0, 2)).toEqual([
      "SALES_STOPPED",
      "SALES_STOPPED",
    ]);
  });

  it("an empty day is a successful empty list; no Event or no configuration is an empty list too (404 only for 006 and 009)", async () => {
    expect(
      await listKaraokeSlots(storeOf({ daySlots: daySlotsOk([]) }), KARAOKE_DATE, UNMOUNTED),
    ).toEqual({ kind: "ok", data: [] });
    expect(
      await listKaraokeSlots(
        storeOf({ daySlots: { status: "no_configuration" } }),
        KARAOKE_DATE,
        UNMOUNTED,
      ),
    ).toEqual({ kind: "ok", data: [] });
  });

  it("maps the failures: two Events or two configurations are inconsistent, a database failure is database_unavailable", async () => {
    const run = (daySlots: unknown) =>
      listKaraokeSlots(storeOf({ daySlots }), KARAOKE_DATE, UNMOUNTED);
    expect(await run({ status: "multiple_events" })).toEqual({ kind: "inconsistent" });
    expect(await run({ status: "multiple_configurations" })).toEqual({ kind: "inconsistent" });
    expect(await run({ status: "unavailable" })).toEqual({ kind: "database_unavailable" });
  });

  it("a Slot of the Event without a business date makes the Operation invalid_row, with or without Slots on the requested day (A-2)", async () => {
    for (const items of [[], ALL_ROWS()])
      expect(
        await listKaraokeSlots(
          storeOf({ daySlots: daySlotsOk(items, { hasUndatableSlot: true }) }),
          KARAOKE_DATE,
          UNMOUNTED,
        ),
      ).toEqual({ kind: "invalid_row" });
  });

  it("a row the contract cannot carry is invalid_row for the whole list: an unknown state, a non-finite usage_start or usage_end, or no hour (never skipped, never AVAILABLE)", async () => {
    for (const bad of [
      row(1, { state: "PAUSED" as unknown as "AVAILABLE" }),
      row(1, { usageStart: "infinity" }),
      row(1, { usageStart: "-infinity" }),
      row(1, { usageEnd: "infinity" }),
      row(1, { usageEnd: "-infinity" }),
      row(1, { hour: null, businessDate: null }),
    ])
      for (const mounted of [UNMOUNTED, MOUNTED])
        expect(
          await listKaraokeSlots(
            storeOf({ daySlots: daySlotsOk([row(0), bad, row(2)]) }),
            KARAOKE_DATE,
            mounted,
          ),
          JSON.stringify(bad),
        ).toEqual({ kind: "invalid_row" });
  });

  it("a configuration value the contract cannot carry is invalid_row even when the day has no Slot (A-1)", async () => {
    const { slots } = await runEmpty(config({ salesStartsAt: "infinity" }));
    expect(slots).toEqual({ kind: "invalid_row" });
    expect(
      (await runEmpty(config({ saleControlState: "PAUSED" as unknown as "ENABLED" }))).slots,
    ).toEqual({
      kind: "invalid_row",
    });
  });
});

describe("TC-API-011-003 listKaraokeBuckets service (API-PUB-007, KRK-AVL-004 / 005, KRK-TIM-004)", () => {
  it("counts every Slot of a state-independent hour in total_count, in hour order, and none is available in this release", async () => {
    const result = await listKaraokeBuckets(
      storeOf({ daySlots: daySlotsOk(ALL_ROWS()) }),
      KARAOKE_DATE,
      UNMOUNTED,
    );
    expect(result).toEqual({
      kind: "ok",
      data: [
        { hour: 10, totalCount: 3, availableCount: 0 },
        { hour: 11, totalCount: 2, availableCount: 0 },
        { hour: 23, totalCount: 1, availableCount: 0 },
      ],
    });
  });

  it("with the purchase route registered available_count is the number of Slots that API-PUB-KRK-004 makes AVAILABLE", async () => {
    const rows = [row(0), row(1, { paymentWindowTooShort: true }), row(2), row(3), row(4), row(5)];
    const result = await listKaraokeBuckets(
      storeOf({ daySlots: daySlotsOk(rows) }),
      KARAOKE_DATE,
      MOUNTED,
    );
    expect(result).toEqual({
      kind: "ok",
      data: [
        { hour: 10, totalCount: 3, availableCount: 1 },
        { hour: 11, totalCount: 2, availableCount: 0 },
        { hour: 23, totalCount: 1, availableCount: 1 },
      ],
    });
    const closed = await listKaraokeBuckets(
      storeOf({ daySlots: daySlotsOk(rows, { configuration: config({ salesClosed: true }) }) }),
      KARAOKE_DATE,
      MOUNTED,
    );
    if (closed.kind !== "ok") throw new Error(closed.kind);
    expect(closed.data.map((bucket) => bucket.availableCount)).toEqual([0, 0, 0]);
  });

  it("sorts the hours ascending whatever the store's order, returns only hours that have a Slot and counts a Slot once, by its own hour (a cycle that runs into the next hour does not add it there)", async () => {
    const rows = [row(5), row(3), row(0)];
    const result = await listKaraokeBuckets(
      storeOf({ daySlots: daySlotsOk(rows) }),
      KARAOKE_DATE,
      UNMOUNTED,
    );
    expect(result).toEqual({
      kind: "ok",
      data: [
        { hour: 10, totalCount: 1, availableCount: 0 },
        { hour: 11, totalCount: 1, availableCount: 0 },
        { hour: 23, totalCount: 1, availableCount: 0 },
      ],
    });
  });

  it("an empty day, no Event and no configuration are a successful empty list, never a bucket with a zero count", async () => {
    expect(
      await listKaraokeBuckets(storeOf({ daySlots: daySlotsOk([]) }), KARAOKE_DATE, UNMOUNTED),
    ).toEqual({ kind: "ok", data: [] });
    expect(
      await listKaraokeBuckets(
        storeOf({ daySlots: { status: "no_configuration" } }),
        KARAOKE_DATE,
        UNMOUNTED,
      ),
    ).toEqual({ kind: "ok", data: [] });
  });

  it("maps the failures and never turns one into available_count 0 or an empty list (KRK-AVL-005): inconsistent, database_unavailable, invalid_row", async () => {
    const run = (daySlots: unknown) =>
      listKaraokeBuckets(storeOf({ daySlots }), KARAOKE_DATE, UNMOUNTED);
    expect(await run({ status: "multiple_events" })).toEqual({ kind: "inconsistent" });
    expect(await run({ status: "multiple_configurations" })).toEqual({ kind: "inconsistent" });
    expect(await run({ status: "unavailable" })).toEqual({ kind: "database_unavailable" });
    expect(await run(daySlotsOk([], { hasUndatableSlot: true }))).toEqual({ kind: "invalid_row" });
    expect(await run(daySlotsOk(ALL_ROWS(), { hasUndatableSlot: true }))).toEqual({
      kind: "invalid_row",
    });
    expect(await run(daySlotsOk([row(0, { state: "PAUSED" as unknown as "AVAILABLE" })]))).toEqual({
      kind: "invalid_row",
    });
    expect(await run(daySlotsOk([row(0, { usageEnd: "infinity" })]))).toEqual({
      kind: "invalid_row",
    });
    expect(await run(daySlotsOk([row(0, { hour: null, businessDate: null })]))).toEqual({
      kind: "invalid_row",
    });
  });

  it("a configuration value the contract cannot carry is invalid_row even when the day has no Slot (A-1)", async () => {
    expect((await runEmpty(config({ salesEndsAt: "-infinity" }))).buckets).toEqual({
      kind: "invalid_row",
    });
    expect(
      (await runEmpty(config({ saleControlState: "PAUSED" as unknown as "ENABLED" }))).buckets,
    ).toEqual({ kind: "invalid_row" });
  });
});

describe("TC-API-011-003 readKaraokeSlot service (API-PUB-009, API-PUB-KRK-004 / 005)", () => {
  it("returns the Slot with the configuration's price and limit and the reason of this release; a HELD or SOLD Slot keeps its own reason", async () => {
    const reasonOf = async (index: number) => {
      const result = await readKaraokeSlot(
        storeOf({ slot: slotFound(row(index)) }),
        KARAOKE_SLOT_REFS[index] as string,
        UNMOUNTED,
      );
      if (result.kind !== "ok") throw new Error(result.kind);
      expect(result.data).toMatchObject({
        publicRef: KARAOKE_SLOT_REFS[index],
        unitAmount: "500",
        currency: "JPY",
        purchaseLimit: 1,
        availability: "UNAVAILABLE",
      });
      for (const key of ["state", "paymentWindowTooShort", "hour", "businessDate", "configuration"])
        expect(result.data, key).not.toHaveProperty(key);
      return result.data.reason;
    };
    expect(await reasonOf(0)).toBe("SALES_STOPPED");
    expect(await reasonOf(2)).toBe("HELD");
    expect(await reasonOf(3)).toBe("SOLD");
    expect(await reasonOf(4)).toBe("SALES_STOPPED");
  });

  it("with the purchase route registered it is AVAILABLE (null reason), and the period, SUSPENDED and the payment window give their reasons in that order", async () => {
    const reason = async (
      configuration: KaraokeConfigurationRowFixture,
      slot: KaraokeSlotRowFixture,
    ) => {
      const result = await readKaraokeSlot(
        storeOf({ slot: slotFound(slot, { configuration }) }),
        slot.publicRef,
        MOUNTED,
      );
      if (result.kind !== "ok") throw new Error(result.kind);
      return result.data.reason;
    };
    expect(await reason(config(), row(0))).toBeNull();
    expect(await reason(config({ salesNotStarted: true }), row(0))).toBe("SALES_NOT_STARTED");
    expect(await reason(config({ salesClosed: true }), row(0))).toBe("SALES_CLOSED");
    expect(await reason(config({ saleControlState: "SUSPENDED" }), row(0))).toBe("SALES_STOPPED");
    expect(await reason(config(), row(0, { paymentWindowTooShort: true }))).toBe(
      "PAYMENT_WINDOW_TOO_SHORT",
    );
    expect(
      await reason(
        config({ saleControlState: "SUSPENDED" }),
        row(0, { paymentWindowTooShort: true }),
      ),
    ).toBe("SALES_STOPPED");
    expect(await reason(config({ salesClosed: true }), row(2))).toBe("HELD");
  });

  it("maps the store statuses: an absent Slot, no Event and no configuration are not_found; two Events or two configurations are inconsistent; a database failure is database_unavailable", async () => {
    const run = (slot: unknown) =>
      readKaraokeSlot(storeOf({ slot }), KARAOKE_SLOT_REFS[0], UNMOUNTED);
    expect(await run({ status: "not_found", configuration: config() })).toEqual({
      kind: "not_found",
    });
    expect(await run({ status: "no_configuration" })).toEqual({ kind: "not_found" });
    expect(await run({ status: "multiple_events" })).toEqual({ kind: "inconsistent" });
    expect(await run({ status: "multiple_configurations" })).toEqual({ kind: "inconsistent" });
    expect(await run({ status: "unavailable" })).toEqual({ kind: "database_unavailable" });
  });

  it("a Slot without a business date is invalid_row (A-2); another Slot's missing date is not this Operation's concern", async () => {
    expect(
      await readKaraokeSlot(
        storeOf({ slot: slotFound(row(0, { businessDate: null, hour: null })) }),
        KARAOKE_SLOT_REFS[0],
        UNMOUNTED,
      ),
    ).toEqual({ kind: "invalid_row" });
    const ok = await readKaraokeSlot(
      storeOf({ slot: slotFound(row(0), { hasUndatableSlot: true }) }),
      KARAOKE_SLOT_REFS[0],
      UNMOUNTED,
    );
    expect(ok.kind).toBe("ok");
  });

  it("a Slot value the contract cannot carry is invalid_row: an unknown state or a non-finite usage_start / usage_end", async () => {
    for (const bad of [
      row(0, { state: "PAUSED" as unknown as "AVAILABLE" }),
      row(0, { usageStart: "infinity" }),
      row(0, { usageEnd: "-infinity" }),
    ])
      expect(
        await readKaraokeSlot(storeOf({ slot: slotFound(bad) }), KARAOKE_SLOT_REFS[0], UNMOUNTED),
        JSON.stringify(bad),
      ).toEqual({ kind: "invalid_row" });
  });

  it("a configuration value the contract cannot carry is invalid_row also for a Slot that does not exist (A-1: 503, not 404)", async () => {
    expect((await runEmpty(config({ salesStartsAt: "infinity" }))).detail).toEqual({
      kind: "invalid_row",
    });
    expect(
      (await runEmpty(config({ saleControlState: "PAUSED" as unknown as "ENABLED" }))).detail,
    ).toEqual({ kind: "invalid_row" });
    expect((await runEmpty(config())).detail).toEqual({ kind: "not_found" });
  });
});
