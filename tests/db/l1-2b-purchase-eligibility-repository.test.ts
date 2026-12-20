// PR-L1-2b-1 (TC-API-005-207, G3): createPurchaseEligibilityRepository (@off-r39x/db, plan C3) on a real
// PostgreSQL 17 as the runtime role app_api_runtime (verified TLS, own database per file). API-PUR-ELG-001,
// BR-SAL-003 / 004 / 006 (SPEC-030 §7.4-§7.6), DB-ENT-001 / 003, DB-GDS-001 / 003, KRK-AVL-001..003, KRK-CAN-014,
// BR-KRK-010 (SPEC-090 §9.2, SPEC-100 §30-§33): the Profile's own consumption is counted by state, a COMMITTED
// Allocation stays counted after the Order is canceled or refunded, a RELEASED one and another Profile's are
// not, the Karaoke counts are limited to the Slot's Sales Configuration (OI-11), the period and the payment
// window are judged on the database clock, and the read is one plain statement. Constraints, clocks and the
// SELECT privilege are never proven by a fake (TST-GEN-004, DEV-TST-003). Needs TEST_DATABASE_URL and
// TEST_DATABASE_CA; it fails (it does not skip) without them. Synthetic data only.
//
// The runtime role's SELECT on the six consumption tables (orders, entry_sales_allocations, goods_order_items,
// goods_sales_allocations, karaoke_holds, karaoke_reservations) comes from migration 0011 (the separate
// permission PR, OI-1). The privilege is deliberately not worked around here (no admin pool): without the
// grant the cases fail with 42501.
import { readFile } from "node:fs/promises";
import type { Pool } from "pg";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createDatabase,
  createPurchaseEligibilityRepository,
} from "../../packages/db/src/index.ts";
import { prepareFoundationDatabase } from "../harness/db/foundation.ts";
import {
  dbNow,
  fingerprintAllTables,
  giveCartOrder,
  giveEntryAllocation,
  giveGoodsAllocation,
  giveKaraokeHold,
  givePaymentBinding,
  HOUR,
  inPeriod,
  insertCanceledTicket,
  insertEligibilityEvent,
  insertGoodsRow,
  insertOfferingRow,
  insertProfile,
  insertRefundRecord,
  insertSalesConfiguration,
  insertScope,
  insertSlotRow,
  iso,
  MINUTE,
  resetEligibilityRows,
} from "../harness/db/purchase-eligibility-rows.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

const ref = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const EVENT_REF = ref(0xe1);
const ME_SUBJECT = ref(0xa1);
const OTHER_SUBJECT = ref(0xa2);
const ME_REF = ref(0xa3);
const OTHER_REF = ref(0xa4);

let admin: Client;
let runtime: ReturnType<typeof createDatabase>;
let repo: ReturnType<typeof createPurchaseEligibilityRepository>;
const ctx = { eventId: "", me: "", other: "" };
// Every instant of a case is positioned from the database clock (read once per case), never from the test
// machine's clock, so a skew between the two cannot change a result (the margins are 10 minutes or more).
let clock = 0;
const period = () => inPeriod(clock);

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  const runtimeUrl = new URL(url as string);
  runtimeUrl.username = "app_api_runtime";
  runtimeUrl.password = "";
  runtimeUrl.search = "";
  runtime = createDatabase({
    connectionString: runtimeUrl.href,
    environment: "test",
    service: "api",
    ca: await readFile(caPath as string, "utf8"),
  });
  repo = createPurchaseEligibilityRepository(runtime.pool);
});
afterAll(async () => {
  await runtime?.close();
  await admin?.end();
});
beforeEach(async () => {
  clock = (await dbNow(admin)).getTime();
  await resetEligibilityRows(admin);
  ctx.eventId = await insertEligibilityEvent(admin, EVENT_REF);
  ctx.me = await insertProfile(admin, { authSubject: ME_SUBJECT, ref: ME_REF });
  ctx.other = await insertProfile(admin, { authSubject: OTHER_SUBJECT, ref: OTHER_REF });
});

type Input = { entryRefs?: string[]; goodsRefs?: string[]; karaokeRefs?: string[] };
/** The ok result of a read as ME; any other status fails the case with the status named. */
async function readOk(input: Input, authSubject = ME_SUBJECT) {
  const result = await repo.readPurchaseTargets({
    authSubject,
    entryRefs: input.entryRefs ?? [],
    goodsRefs: input.goodsRefs ?? [],
    karaokeRefs: input.karaokeRefs ?? [],
  });
  if (result.status !== "ok") throw new Error(`unexpected status ${result.status}`);
  return result;
}
const byRef = <Row extends { publicRef: string }>(rows: readonly Row[]) =>
  [...rows].sort((a, b) => (a.publicRef < b.publicRef ? -1 : 1));
/** No key is an Internal ID (`id`, `xxxId`) in any row of the result. */
const internalIdKeys = (value: unknown): string[] =>
  JSON.stringify(value)
    .match(/"([A-Za-z_]+)":/g)
    ?.map((match) => match.slice(1, -2))
    .filter((key) => key === "id" || key.endsWith("Id") || key.endsWith("_id")) ?? [];

const ENTRY_A = ref(0x11);
const ENTRY_B = ref(0x12);
const GOODS_A = ref(0x21);
const GOODS_NO_STOCK = ref(0x22);
const GOODS_B = ref(0x23);
const SLOT_1 = ref(0x31);

describe("TC-API-005-207 ENTRY: the Profile's own HELD and COMMITTED are counted apart, by state (BR-SAL-006, DB-ENT-001, DB-ENT-003)", () => {
  it("TC-API-005-207 own HELD and COMMITTED are summed separately; RELEASED, another Profile's and another Offering's are not counted; counters are every Profile's", async () => {
    const a = await insertOfferingRow(admin, ctx.eventId, {
      ref: ENTRY_A,
      ...period(),
      capacity: 40,
      held: 7,
      committed: 5,
      purchaseLimit: 6,
    });
    const b = await insertOfferingRow(admin, ctx.eventId, {
      ref: ENTRY_B,
      ...period(),
      capacity: 40,
      held: 9,
      committed: 0,
      purchaseLimit: 9,
    });
    await giveEntryAllocation(admin, {
      profileId: ctx.me,
      offeringId: a,
      quantity: 2,
      state: "HELD",
    });
    await giveEntryAllocation(admin, {
      profileId: ctx.me,
      offeringId: a,
      quantity: 1,
      state: "HELD",
    });
    await giveEntryAllocation(admin, {
      profileId: ctx.me,
      offeringId: a,
      quantity: 3,
      state: "COMMITTED",
    });
    await giveEntryAllocation(admin, {
      profileId: ctx.me,
      offeringId: a,
      quantity: 4,
      state: "RELEASED",
    });
    await giveEntryAllocation(admin, {
      profileId: ctx.other,
      offeringId: a,
      quantity: 5,
      state: "HELD",
    });
    await giveEntryAllocation(admin, {
      profileId: ctx.other,
      offeringId: a,
      quantity: 6,
      state: "COMMITTED",
    });
    await giveEntryAllocation(admin, {
      profileId: ctx.me,
      offeringId: b,
      quantity: 9,
      state: "HELD",
    });

    const result = await readOk({ entryRefs: [ENTRY_A, ENTRY_B] });
    expect(byRef(result.entries)).toEqual([
      {
        publicRef: ENTRY_A,
        // UCR-030-006: the read unit price (a decimal string) is part of the row for the purchase start pre-check.
        unitAmount: "1000",
        saleControlState: "ENABLED",
        salesCapacity: 40,
        heldQuantity: 7,
        committedQuantity: 5,
        purchaseLimit: 6,
        salesNotStarted: false,
        salesClosed: false,
        ownHeldQuantity: 3,
        ownCommittedQuantity: 3,
      },
      {
        publicRef: ENTRY_B,
        unitAmount: "1000",
        saleControlState: "ENABLED",
        salesCapacity: 40,
        heldQuantity: 9,
        committedQuantity: 0,
        purchaseLimit: 9,
        salesNotStarted: false,
        salesClosed: false,
        ownHeldQuantity: 9,
        ownCommittedQuantity: 0,
      },
    ]);
    expect(result.goods).toEqual([]);
    expect(result.karaoke).toEqual([]);
    expect(internalIdKeys(result)).toEqual([]);
  });

  it("TC-API-005-207 a HELD Allocation past its payment deadline is still counted (counted by state, never by a deadline)", async () => {
    const a = await insertOfferingRow(admin, ctx.eventId, {
      ref: ENTRY_A,
      ...period(),
      capacity: 10,
      held: 2,
    });
    const { orderId } = await giveEntryAllocation(admin, {
      profileId: ctx.me,
      offeringId: a,
      quantity: 2,
      state: "HELD",
    });
    // The deadline is the Payment Binding's (checkout_session_created_at + 30 minutes), not the Allocation's.
    await givePaymentBinding(admin, { orderId, now: clock, sessionCreatedMsAgo: HOUR });
    const premise = await admin.query(
      `SELECT payment_deadline_at < now() AS past, is_active FROM app.payment_bindings WHERE order_id = $1`,
      [orderId],
    );
    expect(premise.rows).toEqual([{ past: true, is_active: true }]);
    const states = await admin.query("SELECT state FROM app.entry_sales_allocations");
    expect(states.rows).toEqual([{ state: "HELD" }]);
    const [row] = (await readOk({ entryRefs: [ENTRY_A] })).entries;
    expect(row?.ownHeldQuantity).toBe(2);
    expect(row?.ownCommittedQuantity).toBe(0);
  });

  it("TC-API-005-207 a COMMITTED Allocation stays counted after the Order is canceled or expired, its Entry Ticket is CANCELED and a full Refund succeeded (DB-ENT-003)", async () => {
    const a = await insertOfferingRow(admin, ctx.eventId, {
      ref: ENTRY_A,
      ...period(),
      capacity: 10,
      committed: 6,
    });
    for (const orderState of ["CONFIRMED", "CANCELED", "EXPIRED"] as const)
      await giveEntryAllocation(admin, {
        profileId: ctx.me,
        offeringId: a,
        quantity: 1,
        state: "COMMITTED",
        orderState,
      });
    const canceled = await giveEntryAllocation(admin, {
      profileId: ctx.me,
      offeringId: a,
      quantity: 2,
      state: "COMMITTED",
      orderState: "CANCELED",
    });
    await insertCanceledTicket(admin, { ...canceled, profileId: ctx.me });
    await insertRefundRecord(admin, { orderId: canceled.orderId, profileId: ctx.me });
    // The state of the Allocation is untouched by the cancellation and the refund.
    const states = await admin.query("SELECT DISTINCT state FROM app.entry_sales_allocations");
    expect(states.rows).toEqual([{ state: "COMMITTED" }]);
    const [row] = (await readOk({ entryRefs: [ENTRY_A] })).entries;
    expect(row?.ownCommittedQuantity).toBe(5);
    expect(row?.ownHeldQuantity).toBe(0);
  });
});

describe("TC-API-005-207 CART: the Entry and Goods Allocations of an ENTRY_GOODS_PURCHASE Order are the Profile's consumption too (SPEC-100 §17, BR-SAL-006)", () => {
  it("TC-API-005-207 Cart Order Allocations are counted with the single-purpose Orders' by state; another Profile's Cart is not", async () => {
    const offering = await insertOfferingRow(admin, ctx.eventId, {
      ref: ENTRY_A,
      ...period(),
      capacity: 40,
      held: 4,
      committed: 12,
    });
    const goods = await insertGoodsRow(admin, ctx.eventId, {
      ref: GOODS_A,
      ...period(),
      inventory: { capacity: 30, held: 4, committed: 12 },
    });
    await giveCartOrder(admin, {
      profileId: ctx.me,
      entry: { offeringId: offering, quantity: 2, state: "HELD" },
      goods: { goodsId: goods, quantity: 3, state: "COMMITTED" },
    });
    await giveCartOrder(admin, {
      profileId: ctx.me,
      entry: { offeringId: offering, quantity: 4, state: "COMMITTED" },
      goods: { goodsId: goods, quantity: 1, state: "HELD" },
    });
    await giveCartOrder(admin, {
      profileId: ctx.me,
      entry: { offeringId: offering, quantity: 5, state: "RELEASED" },
      goods: { goodsId: goods, quantity: 6, state: "RELEASED" },
    });
    await giveCartOrder(admin, {
      profileId: ctx.other,
      entry: { offeringId: offering, quantity: 8, state: "COMMITTED" },
      goods: { goodsId: goods, quantity: 9, state: "HELD" },
    });
    // A single-purpose Entry Order adds to the same Offering's count.
    await giveEntryAllocation(admin, {
      profileId: ctx.me,
      offeringId: offering,
      quantity: 1,
      state: "HELD",
    });
    const result = await readOk({ entryRefs: [ENTRY_A], goodsRefs: [GOODS_A] });
    expect(result.entries[0]?.ownHeldQuantity).toBe(3);
    expect(result.entries[0]?.ownCommittedQuantity).toBe(4);
    expect(result.goods[0]?.ownHeldQuantity).toBe(1);
    expect(result.goods[0]?.ownCommittedQuantity).toBe(3);
  });
});

describe("TC-API-005-207 GOODS: the same counting, and the Inventory is not guessed (DB-GDS-001 / 003, BR-GDS-001 / 003)", () => {
  it("TC-API-005-207 own HELD and COMMITTED (also with a CANCELED Goods Order Item), RELEASED excluded, another Profile's excluded, the Inventory counters returned", async () => {
    const g = await insertGoodsRow(admin, ctx.eventId, {
      ref: GOODS_A,
      ...period(),
      purchaseLimit: 5,
      inventory: { capacity: 30, held: 4, committed: 6 },
    });
    await giveGoodsAllocation(admin, { profileId: ctx.me, goodsId: g, quantity: 1, state: "HELD" });
    await giveGoodsAllocation(admin, {
      profileId: ctx.me,
      goodsId: g,
      quantity: 2,
      state: "COMMITTED",
    });
    await giveGoodsAllocation(admin, {
      profileId: ctx.me,
      goodsId: g,
      quantity: 3,
      state: "COMMITTED",
      itemState: "CANCELED",
    });
    await giveGoodsAllocation(admin, {
      profileId: ctx.me,
      goodsId: g,
      quantity: 4,
      state: "RELEASED",
    });
    await giveGoodsAllocation(admin, {
      profileId: ctx.other,
      goodsId: g,
      quantity: 7,
      state: "HELD",
    });
    await giveGoodsAllocation(admin, {
      profileId: ctx.other,
      goodsId: g,
      quantity: 8,
      state: "COMMITTED",
    });

    const result = await readOk({ goodsRefs: [GOODS_A] });
    expect(result.goods).toEqual([
      {
        publicRef: GOODS_A,
        unitAmount: "300",
        saleControlState: "ENABLED",
        purchaseLimit: 5,
        salesNotStarted: false,
        salesClosed: false,
        ownHeldQuantity: 1,
        ownCommittedQuantity: 5,
        inventory: { saleableCapacity: 30, heldQuantity: 4, committedQuantity: 6 },
      },
    ]);
    expect(internalIdKeys(result)).toEqual([]);
  });

  it("TC-API-005-207 two Goods in one read are counted apart: each Goods gets only its own Allocations (join on goods_id)", async () => {
    const a = await insertGoodsRow(admin, ctx.eventId, {
      ref: GOODS_A,
      ...period(),
      inventory: { capacity: 30, held: 3, committed: 5 },
    });
    const b = await insertGoodsRow(admin, ctx.eventId, {
      ref: GOODS_B,
      ...period(),
      inventory: { capacity: 20, held: 6, committed: 7 },
    });
    await giveGoodsAllocation(admin, { profileId: ctx.me, goodsId: a, quantity: 1, state: "HELD" });
    await giveGoodsAllocation(admin, {
      profileId: ctx.me,
      goodsId: a,
      quantity: 4,
      state: "COMMITTED",
    });
    await giveGoodsAllocation(admin, { profileId: ctx.me, goodsId: b, quantity: 2, state: "HELD" });
    await giveGoodsAllocation(admin, { profileId: ctx.me, goodsId: b, quantity: 3, state: "HELD" });
    await giveGoodsAllocation(admin, {
      profileId: ctx.me,
      goodsId: b,
      quantity: 6,
      state: "COMMITTED",
    });
    await giveGoodsAllocation(admin, {
      profileId: ctx.other,
      goodsId: b,
      quantity: 9,
      state: "COMMITTED",
    });
    const result = await readOk({ goodsRefs: [GOODS_A, GOODS_B] });
    expect(
      byRef(result.goods).map((row) => [
        row.publicRef,
        row.ownHeldQuantity,
        row.ownCommittedQuantity,
        row.inventory,
      ]),
    ).toEqual([
      [GOODS_A, 1, 4, { saleableCapacity: 30, heldQuantity: 3, committedQuantity: 5 }],
      [GOODS_B, 5, 6, { saleableCapacity: 20, heldQuantity: 6, committedQuantity: 7 }],
    ]);
  });

  it("TC-API-005-207 a Goods row without an Inventory row has inventory: null (nothing is filled in)", async () => {
    await insertGoodsRow(admin, ctx.eventId, {
      ref: GOODS_NO_STOCK,
      ...period(),
      inventory: null,
    });
    const result = await readOk({ goodsRefs: [GOODS_NO_STOCK] });
    expect(result.goods).toHaveLength(1);
    expect(result.goods[0]?.inventory).toBeNull();
  });
});

describe("TC-API-005-207 KARAOKE: ACTIVE Holds and Reservations of the Profile in the Slot's Sales Configuration (BR-KRK-010, KRK-CAN-014, OI-11)", () => {
  async function karaokeWorld() {
    const config = await insertSalesConfiguration(admin, ctx.eventId, {
      ref: ref(0x41),
      ...period(),
      purchaseLimit: 3,
    });
    const otherConfig = await insertSalesConfiguration(admin, ctx.eventId, {
      ref: ref(0x42),
      ...period(),
      purchaseLimit: 2,
    });
    const scope = await insertScope(admin, ctx.eventId);
    const slotAt = (n: number) => clock + 5 * HOUR + n * 20 * MINUTE;
    const slot = async (n: number, configurationId = config, state?: "AVAILABLE" | "HELD") =>
      insertSlotRow(admin, {
        ref: ref(0x50 + n),
        scopeId: scope,
        configurationId,
        usageEnd: slotAt(n),
        ...(state ? { state } : {}),
      });
    return { config, otherConfig, scope, slot };
  }

  it("TC-API-005-207 ACTIVE Holds are counted (also past hold_expires_at); COMMITTED, RELEASED and EXPIRED Holds are not; CONFIRMED and CANCELED Reservations are both counted", async () => {
    const w = await karaokeWorld();
    await w.slot(0);
    const s1 = await w.slot(1);
    const s2 = await w.slot(2);
    const s3 = await w.slot(3);
    const s4 = await w.slot(4);
    const s5 = await w.slot(5);
    const s6 = await w.slot(6);
    await giveKaraokeHold(admin, { profileId: ctx.me, slotId: s1, state: "ACTIVE" });
    // ACTIVE and 2 hours old: hold_expires_at (+45 minutes) has passed, the state is still ACTIVE.
    await giveKaraokeHold(admin, {
      profileId: ctx.me,
      slotId: s2,
      state: "ACTIVE",
      acquiredMsAgo: 2 * HOUR,
    });
    await giveKaraokeHold(admin, { profileId: ctx.me, slotId: s3, state: "RELEASED" });
    await giveKaraokeHold(admin, { profileId: ctx.me, slotId: s4, state: "EXPIRED" });
    // A COMMITTED Hold with its Reservation: the Reservation is counted, the Hold is not.
    await giveKaraokeHold(admin, {
      profileId: ctx.me,
      slotId: s5,
      state: "COMMITTED",
      reservation: "CONFIRMED",
    });
    await giveKaraokeHold(admin, {
      profileId: ctx.me,
      slotId: s6,
      state: "COMMITTED",
      reservation: "CANCELED",
    });

    const result = await readOk({ karaokeRefs: [ref(0x50)] });
    expect(result.karaoke).toEqual([
      {
        publicRef: ref(0x50),
        slotState: "AVAILABLE",
        paymentWindowTooShort: false,
        saleControlState: "ENABLED",
        salesNotStarted: false,
        salesClosed: false,
        purchaseLimit: 3,
        ownActiveHoldCount: 2,
        ownConfirmedReservationCount: 2,
      },
    ]);
    expect(internalIdKeys(result)).toEqual([]);
  });

  it("TC-API-005-207 another Profile's Holds and Reservations, and the Profile's own in another Sales Configuration's Slots, are not counted", async () => {
    const w = await karaokeWorld();
    await w.slot(0);
    const mine = await w.slot(1);
    const theirs = await w.slot(2);
    const foreign = await w.slot(3, w.otherConfig);
    await giveKaraokeHold(admin, { profileId: ctx.me, slotId: mine, state: "ACTIVE" });
    await giveKaraokeHold(admin, { profileId: ctx.other, slotId: theirs, state: "ACTIVE" });
    await giveKaraokeHold(admin, {
      profileId: ctx.other,
      slotId: await w.slot(4),
      state: "COMMITTED",
      reservation: "CONFIRMED",
    });
    await giveKaraokeHold(admin, { profileId: ctx.me, slotId: foreign, state: "ACTIVE" });
    await giveKaraokeHold(admin, {
      profileId: ctx.me,
      slotId: await w.slot(5, w.otherConfig),
      state: "COMMITTED",
      reservation: "CONFIRMED",
    });

    const [row] = (await readOk({ karaokeRefs: [ref(0x50)] })).karaoke;
    expect(row?.ownActiveHoldCount).toBe(1);
    expect(row?.ownConfirmedReservationCount).toBe(0);
    // The same Profile asking about a Slot of the other Sales Configuration sees that configuration's own count.
    const [foreignRow] = (await readOk({ karaokeRefs: [ref(0x53)] })).karaoke;
    expect(foreignRow?.purchaseLimit).toBe(2);
    expect(foreignRow?.ownActiveHoldCount).toBe(1);
    expect(foreignRow?.ownConfirmedReservationCount).toBe(1);
  });

  it("TC-API-005-207 the Slot state and the Sales Configuration's control state are returned as stored", async () => {
    const w = await karaokeWorld();
    await w.slot(0, w.config, "HELD");
    const suspended = await insertSalesConfiguration(admin, ctx.eventId, {
      ref: ref(0x43),
      ...period(),
      control: "SUSPENDED",
    });
    await insertSlotRow(admin, {
      ref: ref(0x60),
      scopeId: w.scope,
      configurationId: suspended,
      usageEnd: clock + 9 * HOUR,
    });
    const result = await readOk({ karaokeRefs: [ref(0x50), ref(0x60)] });
    expect(
      byRef(result.karaoke).map((row) => [row.publicRef, row.slotState, row.saleControlState]),
    ).toEqual([
      [ref(0x50), "HELD", "ENABLED"],
      [ref(0x60), "AVAILABLE", "SUSPENDED"],
    ]);
  });

  it("TC-API-005-207 paymentWindowTooShort is false 10 minutes before the window start (usage_end minus 30 minutes) and true 10 minutes after it (SPEC-090 §9.2 item 5, database clock; the exact instant is not pinned, statement_timestamp() cannot be fixed on a real PostgreSQL)", async () => {
    const w = await karaokeWorld();
    const now = clock;
    // Window start = usage_end - 30 min: 10 minutes ahead of now (not yet too short) / 10 minutes behind it.
    await insertSlotRow(admin, {
      ref: ref(0x70),
      scopeId: w.scope,
      configurationId: w.config,
      usageEnd: now + 40 * MINUTE,
    });
    await insertSlotRow(admin, {
      ref: ref(0x71),
      scopeId: w.scope,
      configurationId: w.config,
      usageEnd: now + 20 * MINUTE,
    });
    await insertSlotRow(admin, {
      ref: ref(0x72),
      scopeId: w.scope,
      configurationId: w.config,
      usageEnd: now - 2 * HOUR,
    });
    const result = await readOk({ karaokeRefs: [ref(0x70), ref(0x71), ref(0x72)] });
    expect(byRef(result.karaoke).map((row) => [row.publicRef, row.paymentWindowTooShort])).toEqual([
      [ref(0x70), false],
      [ref(0x71), true],
      [ref(0x72), true],
    ]);
  });
});

describe("TC-API-005-207 the sales period is judged on the database clock in timestamptz, for all three kinds (BR-SAL-003, API-PUB-005)", () => {
  it("TC-API-005-207 not started / closed / in period, ahead and behind by hours, in all three kinds", async () => {
    const now = clock;
    const cases = [
      ["ahead", iso(now + 2 * HOUR), iso(now + 3 * HOUR), true, false],
      ["behind", iso(now - 3 * HOUR), iso(now - 2 * HOUR), false, true],
      ["inside", iso(now - 1 * HOUR), iso(now + 1 * HOUR), false, false],
    ] as const;
    const scope = await insertScope(admin, ctx.eventId);
    for (const [index, [, startsAt, endsAt]] of cases.entries()) {
      await insertOfferingRow(admin, ctx.eventId, {
        ref: ref(0x80 + index),
        startsAt,
        endsAt,
        capacity: 5,
      });
      await insertGoodsRow(admin, ctx.eventId, {
        ref: ref(0x90 + index),
        startsAt,
        endsAt,
        inventory: { capacity: 5 },
      });
      const config = await insertSalesConfiguration(admin, ctx.eventId, {
        ref: ref(0xa0 + index),
        startsAt,
        endsAt,
      });
      await insertSlotRow(admin, {
        ref: ref(0xb0 + index),
        scopeId: scope,
        configurationId: config,
        usageEnd: now + (6 + index) * HOUR,
      });
    }
    const result = await readOk({
      entryRefs: [ref(0x80), ref(0x81), ref(0x82)],
      goodsRefs: [ref(0x90), ref(0x91), ref(0x92)],
      karaokeRefs: [ref(0xb0), ref(0xb1), ref(0xb2)],
    });
    const flags = (
      rows: readonly { publicRef: string; salesNotStarted: boolean; salesClosed: boolean }[],
    ) => byRef(rows).map((row) => [row.salesNotStarted, row.salesClosed]);
    const expected = cases.map(([, , , notStarted, closed]) => [notStarted, closed]);
    expect(flags(result.entries)).toEqual(expected);
    expect(flags(result.goods)).toEqual(expected);
    expect(flags(result.karaoke)).toEqual(expected);
  });

  it("TC-API-005-207 a start in the year 2999 is not started and an end in the year 2000 is closed, read back from timestamptz (the < / >= boundary itself is not reached: statement_timestamp() cannot be fixed on a real PostgreSQL)", async () => {
    // Far enough away that no clock reading makes the answer ambiguous. The microsecond digits only prove that
    // the values are stored and returned in timestamptz; they do not exercise the boundary.
    await insertOfferingRow(admin, ctx.eventId, {
      ref: ref(0xc7),
      startsAt: "2999-01-01T00:00:00.000001Z",
      endsAt: "2999-01-02T00:00:00.000900Z",
      capacity: 5,
    });
    await insertOfferingRow(admin, ctx.eventId, {
      ref: ref(0xc8),
      startsAt: "2000-01-01T00:00:00.000900Z",
      endsAt: "2000-01-02T00:00:00.000100Z",
      capacity: 5,
    });
    const result = await readOk({ entryRefs: [ref(0xc7), ref(0xc8)] });
    expect(
      byRef(result.entries).map((row) => [row.publicRef, row.salesNotStarted, row.salesClosed]),
    ).toEqual([
      [ref(0xc7), true, false],
      [ref(0xc8), false, true],
    ]);
  });

  it("TC-API-005-207 a SUSPENDED Offering, Goods and Sales Configuration report SUSPENDED (BR-SAL-004)", async () => {
    await insertOfferingRow(admin, ctx.eventId, {
      ref: ENTRY_A,
      ...period(),
      capacity: 5,
      control: "SUSPENDED",
    });
    await insertGoodsRow(admin, ctx.eventId, {
      ref: GOODS_A,
      ...period(),
      control: "SUSPENDED",
      inventory: { capacity: 5 },
    });
    const result = await readOk({ entryRefs: [ENTRY_A], goodsRefs: [GOODS_A] });
    expect(result.entries[0]?.saleControlState).toBe("SUSPENDED");
    expect(result.goods[0]?.saleControlState).toBe("SUSPENDED");
  });
});

describe("TC-API-005-207 absent targets, absent Profile and the shape of the result", () => {
  it("TC-API-005-207 an unknown ref, and the ref of another kind, produce no row; the other refs are still answered", async () => {
    await insertOfferingRow(admin, ctx.eventId, { ref: ENTRY_A, ...period(), capacity: 5 });
    await insertGoodsRow(admin, ctx.eventId, {
      ref: GOODS_A,
      ...period(),
      inventory: { capacity: 5 },
    });
    const result = await readOk({
      entryRefs: [ENTRY_A, ref(0xdd), GOODS_A],
      goodsRefs: [ENTRY_A, GOODS_A],
      karaokeRefs: [ENTRY_A, GOODS_A],
    });
    expect(result.entries.map((row) => row.publicRef)).toEqual([ENTRY_A]);
    expect(result.goods.map((row) => row.publicRef)).toEqual([GOODS_A]);
    expect(result.karaoke).toEqual([]);
  });

  it("TC-API-005-207 empty ref lists answer ok with empty lists", async () => {
    const result = await readOk({});
    expect(result).toEqual({ status: "ok", entries: [], goods: [], karaoke: [] });
  });

  it("TC-API-005-207 an Auth Subject with no Business Profile is profile_missing, with no row", async () => {
    await insertOfferingRow(admin, ctx.eventId, { ref: ENTRY_A, ...period(), capacity: 5 });
    const result = await repo.readPurchaseTargets({
      authSubject: ref(0xa9),
      entryRefs: [ENTRY_A],
      goodsRefs: [],
      karaokeRefs: [],
    });
    expect(result).toEqual({ status: "profile_missing" });
  });

  it("TC-API-005-207 the read writes nothing: every row of every app table is unchanged (fingerprint before and after)", async () => {
    const a = await insertOfferingRow(admin, ctx.eventId, {
      ref: ENTRY_A,
      ...period(),
      capacity: 9,
      held: 2,
    });
    const g = await insertGoodsRow(admin, ctx.eventId, {
      ref: GOODS_A,
      ...period(),
      inventory: { capacity: 9, held: 1 },
    });
    await giveEntryAllocation(admin, {
      profileId: ctx.me,
      offeringId: a,
      quantity: 2,
      state: "HELD",
    });
    await giveGoodsAllocation(admin, { profileId: ctx.me, goodsId: g, quantity: 1, state: "HELD" });
    const before = await fingerprintAllTables(admin);
    const result = await readOk({ entryRefs: [ENTRY_A], goodsRefs: [GOODS_A] });
    expect(result.entries[0]?.ownHeldQuantity).toBe(2);
    expect(await fingerprintAllTables(admin)).toEqual(before);
  });
});

/**
 * A stand-in pool that records every statement. It fails each one with `failure`, or, when `rows` is given,
 * answers each with them (never a PostgreSQL proof: only the statement count and text are checked).
 */
function recordingPool(failure: Error | { rows: unknown[] }) {
  const queries: string[] = [];
  let connects = 0;
  const pool = {
    connect: async () => {
      connects += 1;
      throw new Error("a transaction was started");
    },
    query: async (statement: unknown) => {
      queries.push(
        typeof statement === "string" ? statement : String((statement as { text?: string }).text),
      );
      if (failure instanceof Error) throw failure;
      return { rows: failure.rows, rowCount: failure.rows.length, fields: [] };
    },
    on: () => undefined,
  } as unknown as Pool;
  return { pool, queries, connects: () => connects };
}
const syntheticInput = {
  authSubject: ME_SUBJECT,
  entryRefs: [ENTRY_A],
  goodsRefs: [GOODS_A],
  karaokeRefs: [SLOT_1],
};

describe("TC-API-005-207 the read is one plain statement, with no lock and no transaction (OI-7, DEV-DB-008; auxiliary static check)", () => {
  it("TC-API-005-207 exactly one query, no connect() (a transaction would need one), no BEGIN / SET TRANSACTION, no row lock clause, no write", async () => {
    const fake = recordingPool(Object.assign(new Error("synthetic"), { code: "57P01" }));
    await createPurchaseEligibilityRepository(fake.pool).readPurchaseTargets(syntheticInput);
    expect(fake.queries).toHaveLength(1);
    expect(fake.connects()).toBe(0);
    const [text = ""] = fake.queries;
    expect(text).not.toMatch(/\b(BEGIN|START\s+TRANSACTION|SET\s+TRANSACTION|COMMIT|ROLLBACK)\b/i);
    expect(text).not.toMatch(/\bFOR\s+(UPDATE|SHARE|NO\s+KEY\s+UPDATE|KEY\s+SHARE)\b/i);
    expect(text).not.toMatch(/\b(INSERT|UPDATE|DELETE|LOCK\s+TABLE|pg_advisory)/i);
    // The values are bound, never spliced into the text.
    for (const value of [ME_SUBJECT, ENTRY_A, GOODS_A, SLOT_1]) expect(text).not.toContain(value);
  });

  it("TC-API-005-207 a normal answer is read with that one statement alone: ok, one query, no connect(), no BEGIN, no lock clause, no write", async () => {
    const fake = recordingPool({
      rows: [
        { kind: "PROFILE", data: null },
        {
          kind: "ENTRY",
          data: {
            public_ref: ENTRY_A,
            sale_control_state: "ENABLED",
            sales_capacity: 10,
            held_quantity: 1,
            committed_quantity: 2,
            purchase_limit: 4,
            sales_not_started: false,
            sales_closed: false,
            own_held: "1",
            own_committed: "0",
          },
        },
        {
          kind: "GOODS",
          data: {
            public_ref: GOODS_A,
            sale_control_state: "ENABLED",
            purchase_limit: 4,
            sales_not_started: false,
            sales_closed: false,
            own_held: "0",
            own_committed: "1",
            inventory: { saleable_capacity: 9, held_quantity: 0, committed_quantity: 1 },
          },
        },
        {
          kind: "KARAOKE",
          data: {
            public_ref: SLOT_1,
            slot_state: "AVAILABLE",
            payment_window_too_short: false,
            sale_control_state: "ENABLED",
            sales_not_started: false,
            sales_closed: false,
            purchase_limit: 1,
            own_active_holds: "0",
            own_reservations: "0",
          },
        },
      ],
    });
    const result = await createPurchaseEligibilityRepository(fake.pool).readPurchaseTargets(
      syntheticInput,
    );
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.entries.map((e) => [e.publicRef, e.ownHeldQuantity])).toEqual([[ENTRY_A, 1]]);
      expect(result.goods.map((g) => [g.publicRef, g.ownCommittedQuantity])).toEqual([
        [GOODS_A, 1],
      ]);
      expect(result.karaoke.map((k) => [k.publicRef, k.slotState])).toEqual([
        [SLOT_1, "AVAILABLE"],
      ]);
    }
    expect(fake.queries).toHaveLength(1);
    expect(fake.connects()).toBe(0);
    const [text = ""] = fake.queries;
    expect(text).not.toMatch(/\b(BEGIN|START\s+TRANSACTION|SET\s+TRANSACTION|COMMIT|ROLLBACK)\b/i);
    expect(text).not.toMatch(/\bFOR\s+(UPDATE|SHARE|NO\s+KEY\s+UPDATE|KEY\s+SHARE)\b/i);
    expect(text).not.toMatch(/\b(INSERT|UPDATE|DELETE|LOCK\s+TABLE|pg_advisory)/i);
  });

  it("TC-API-005-207 a database temporary failure (57P01) and a refused connection are unavailable", async () => {
    for (const failure of [
      Object.assign(new Error("synthetic"), { code: "57P01" }),
      Object.assign(new Error("synthetic"), { code: "ECONNREFUSED" }),
    ]) {
      const fake = recordingPool(failure);
      expect(
        await createPurchaseEligibilityRepository(fake.pool).readPurchaseTargets(syntheticInput),
      ).toEqual({
        status: "unavailable",
      });
    }
  });

  it("TC-API-005-207 any other SQLSTATE (22003 numeric out of range) is rethrown, not unavailable and not an empty result", async () => {
    const failure = Object.assign(new Error("synthetic"), { code: "22003" });
    const fake = recordingPool(failure);
    await expect(
      createPurchaseEligibilityRepository(fake.pool).readPurchaseTargets(syntheticInput),
    ).rejects.toBe(failure);
  });
});
