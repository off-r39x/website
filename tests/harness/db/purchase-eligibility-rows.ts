// Synthetic rows for the PR-L1-2b real-PostgreSQL tests (TC-API-005-207, TC-API-005-208, TC-TST-SEED-001-008).
// Test only: every row is inserted by the setup identity (a plain `pg` Client, never the runtime role) and read
// back through the repository as app_api_runtime. The minimal rows satisfy the composite foreign keys of
// migrations 0003, 0004, 0006, 0007 and 0008 (an Order, its Order Item, then the Allocation / Goods Order Item
// / Hold / Reservation that point at the pair). Synthetic values, reserved example domains only; no real names.
import type { Client } from "pg";
import { insertEvent } from "./public-content-rows.ts";

export { dbNow } from "./public-content-rows.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
export const iso = (ms: number): string => new Date(ms).toISOString();
export { DAY, HOUR, MINUTE };

/** Children first: every table the helpers below fill (all ON DELETE RESTRICT). */
const RESET_ORDER = [
  "refund_records",
  "payment_bindings",
  "checkout_attempts",
  "entry_tickets",
  "karaoke_reservations",
  "karaoke_holds",
  "goods_sales_allocations",
  "goods_order_items",
  "entry_sales_allocations",
  "order_items",
  "orders",
  "karaoke_slots",
  "karaoke_exclusive_scopes",
  "karaoke_sales_configurations",
  "goods_inventory",
  "goods",
  "entry_ticket_offerings",
  "business_profiles",
  "events",
];

export async function resetEligibilityRows(admin: Client): Promise<void> {
  for (const table of RESET_ORDER) await admin.query(`DELETE FROM app.${table}`);
}

export async function insertEligibilityEvent(admin: Client, ref: string): Promise<string> {
  return insertEvent(admin, { ref });
}

export async function insertProfile(
  admin: Client,
  seed: { authSubject: string; ref: string },
): Promise<string> {
  const result = await admin.query(
    `INSERT INTO app.business_profiles(public_ref, auth_subject) VALUES ($1, $2) RETURNING id::text AS id`,
    [seed.ref, seed.authSubject],
  );
  return result.rows[0].id as string;
}

export interface SaleSeed {
  ref: string;
  startsAt: string;
  endsAt: string;
  control?: "ENABLED" | "SUSPENDED";
  purchaseLimit?: number;
}
/** A period one day either side of `now` (ms): pass the database clock (dbNow), not the test machine's. */
const inPeriod = (now: number): Pick<SaleSeed, "startsAt" | "endsAt"> => ({
  startsAt: iso(now - DAY),
  endsAt: iso(now + DAY),
});

export { inPeriod };

export async function insertOfferingRow(
  admin: Client,
  eventId: string,
  seed: SaleSeed & { capacity: number; held?: number; committed?: number },
): Promise<string> {
  const result = await admin.query(
    `INSERT INTO app.entry_ticket_offerings(public_ref, event_id, name, unit_amount, currency, sales_starts_at,
        sales_ends_at, sale_control_state, sales_capacity, held_quantity, committed_quantity, purchase_limit)
     VALUES ($1, $2, $3, 1000, 'JPY', $4, $5, $6, $7, $8, $9, $10) RETURNING id::text AS id`,
    [
      seed.ref,
      eventId,
      `Synthetic ticket ${seed.ref.slice(-2)}`,
      seed.startsAt,
      seed.endsAt,
      seed.control ?? "ENABLED",
      seed.capacity,
      seed.held ?? 0,
      seed.committed ?? 0,
      seed.purchaseLimit ?? 4,
    ],
  );
  return result.rows[0].id as string;
}

/** `inventory: null` inserts no Goods Inventory row (a DB-GDS-001 violation, for the undeterminable case). */
export async function insertGoodsRow(
  admin: Client,
  eventId: string,
  seed: SaleSeed & {
    inventory: { capacity: number; held?: number; committed?: number } | null;
  },
): Promise<string> {
  const result = await admin.query(
    `INSERT INTO app.goods(public_ref, event_id, name, unit_amount, currency, sales_starts_at, sales_ends_at,
        sale_control_state, purchase_limit)
     VALUES ($1, $2, $3, 300, 'JPY', $4, $5, $6, $7) RETURNING id::text AS id`,
    [
      seed.ref,
      eventId,
      `Synthetic goods ${seed.ref.slice(-2)}`,
      seed.startsAt,
      seed.endsAt,
      seed.control ?? "ENABLED",
      seed.purchaseLimit ?? 4,
    ],
  );
  const id = result.rows[0].id as string;
  if (seed.inventory)
    await admin.query(
      `INSERT INTO app.goods_inventory(goods_id, saleable_capacity, held_quantity, committed_quantity)
       VALUES ($1, $2, $3, $4)`,
      [id, seed.inventory.capacity, seed.inventory.held ?? 0, seed.inventory.committed ?? 0],
    );
  return id;
}

export async function insertSalesConfiguration(
  admin: Client,
  eventId: string,
  seed: SaleSeed,
): Promise<string> {
  const result = await admin.query(
    `INSERT INTO app.karaoke_sales_configurations(public_ref, event_id, name, unit_amount, currency,
        sales_starts_at, sales_ends_at, sale_control_state, purchase_limit)
     VALUES ($1, $2, $3, 500, 'JPY', $4, $5, $6, $7) RETURNING id::text AS id`,
    [
      seed.ref,
      eventId,
      `Synthetic karaoke ${seed.ref.slice(-2)}`,
      seed.startsAt,
      seed.endsAt,
      seed.control ?? "ENABLED",
      seed.purchaseLimit ?? 1,
    ],
  );
  return result.rows[0].id as string;
}

export async function insertScope(admin: Client, eventId: string, name = "Synthetic scope") {
  const result = await admin.query(
    `INSERT INTO app.karaoke_exclusive_scopes(event_id, name) VALUES ($1, $2) RETURNING id::text AS id`,
    [eventId, name],
  );
  return result.rows[0].id as string;
}

/** `usageEnd` is an instant (ms); the usage lasts 15 minutes and the cycle ends 5 minutes later. */
export async function insertSlotRow(
  admin: Client,
  seed: {
    ref: string;
    scopeId: string;
    configurationId: string;
    state?: "AVAILABLE" | "HELD" | "SOLD" | "SALES_STOPPED";
    usageEnd: number;
  },
): Promise<string> {
  const result = await admin.query(
    `INSERT INTO app.karaoke_slots(public_ref, exclusive_scope_id, sales_configuration_id, state, usage_start,
        usage_end, cycle_end, generation_cause_key, generation_candidate_no)
     VALUES ($1, $2, $3, $4, $5, $6, $7, gen_random_uuid(), 0) RETURNING id::text AS id`,
    [
      seed.ref,
      seed.scopeId,
      seed.configurationId,
      seed.state ?? "AVAILABLE",
      iso(seed.usageEnd - 15 * MINUTE),
      iso(seed.usageEnd),
      iso(seed.usageEnd + 5 * MINUTE),
    ],
  );
  return result.rows[0].id as string;
}

type Purpose =
  | "ENTRY_TICKET_PURCHASE"
  | "KARAOKE_PURCHASE"
  | "GOODS_PURCHASE"
  | "ENTRY_GOODS_PURCHASE";
type OrderState = "AWAITING_PAYMENT" | "CONFIRMED" | "CANCELED" | "EXPIRED";

/** An Order of the Profile; the state fills the columns its CHECK constraints tie to it. */
export async function insertOrderRow(
  admin: Client,
  seed: { profileId: string; purpose: Purpose; state?: OrderState },
): Promise<string> {
  const state = seed.state ?? "AWAITING_PAYMENT";
  const result = await admin.query(
    `INSERT INTO app.orders(purchase_cause_key, customer_profile_id, purpose, state, currency, total_amount,
        confirmed_at, terminal_at)
     VALUES (gen_random_uuid(), $1, $2, $3, 'JPY', 0,
             CASE WHEN $3 = 'CONFIRMED' THEN transaction_timestamp() END,
             CASE WHEN $3 IN ('CANCELED', 'EXPIRED') THEN transaction_timestamp() END)
     RETURNING id::text AS id`,
    [seed.profileId, seed.purpose, state],
  );
  return result.rows[0].id as string;
}

export async function insertOrderItemRow(
  admin: Client,
  seed: {
    orderId: string;
    purpose: Purpose;
    lineNo?: number;
    quantity: number;
    entryOfferingId?: string;
    goodsId?: string;
    karaokeSlotId?: string;
  },
): Promise<string> {
  const result = await admin.query(
    `INSERT INTO app.order_items(order_id, purpose, line_no, quantity, unit_amount, currency, item_name_snapshot,
        entry_offering_id, karaoke_slot_id, goods_id)
     VALUES ($1, $2, $3, $4, 0, 'JPY', 'Synthetic item', $5, $6, $7) RETURNING id::text AS id`,
    [
      seed.orderId,
      seed.purpose,
      seed.lineNo ?? 1,
      seed.quantity,
      seed.entryOfferingId ?? null,
      seed.karaokeSlotId ?? null,
      seed.goodsId ?? null,
    ],
  );
  return result.rows[0].id as string;
}

export type AllocationState = "HELD" | "COMMITTED" | "RELEASED";

/**
 * An Entry Allocation of the Profile on the Offering, with its own Order and Order Item (the Order's state is
 * independent of the Allocation's: DB-ENT-003, a COMMITTED Allocation stays COMMITTED when the Order is
 * canceled or refunded, so `orderState` can be set to show that).
 */
export async function giveEntryAllocation(
  admin: Client,
  seed: {
    profileId: string;
    offeringId: string;
    quantity: number;
    state: AllocationState;
    orderState?: OrderState;
  },
): Promise<{ orderId: string; itemId: string }> {
  const orderId = await insertOrderRow(admin, {
    profileId: seed.profileId,
    purpose: "ENTRY_TICKET_PURCHASE",
    ...(seed.orderState ? { state: seed.orderState } : {}),
  });
  const itemId = await insertOrderItemRow(admin, {
    orderId,
    purpose: "ENTRY_TICKET_PURCHASE",
    quantity: seed.quantity,
    entryOfferingId: seed.offeringId,
  });
  await admin.query(
    `INSERT INTO app.entry_sales_allocations(order_item_id, order_id, purpose, offering_id, quantity, state,
        committed_at, released_at)
     VALUES ($1, $2, 'ENTRY_TICKET_PURCHASE', $3, $4, $5,
             CASE WHEN $5 = 'COMMITTED' THEN transaction_timestamp() END,
             CASE WHEN $5 = 'RELEASED' THEN transaction_timestamp() END)`,
    [itemId, orderId, seed.offeringId, seed.quantity, seed.state],
  );
  return { orderId, itemId };
}

/**
 * One Cart Order (Purpose ENTRY_GOODS_PURCHASE, SPEC-100 §17) with an Entry item (line 1) and a Goods item
 * (line 2), each with its own Allocation. ck_order_items_source allows one source per item, so the two are two
 * Order Items; the Goods Order Item's order_purpose is the Order's (0008 ck_goods_order_items_order_purpose).
 */
export async function giveCartOrder(
  admin: Client,
  seed: {
    profileId: string;
    entry: { offeringId: string; quantity: number; state: AllocationState };
    goods: { goodsId: string; quantity: number; state: AllocationState };
  },
): Promise<void> {
  const orderId = await insertOrderRow(admin, {
    profileId: seed.profileId,
    purpose: "ENTRY_GOODS_PURCHASE",
  });
  const entryItemId = await insertOrderItemRow(admin, {
    orderId,
    purpose: "ENTRY_GOODS_PURCHASE",
    lineNo: 1,
    quantity: seed.entry.quantity,
    entryOfferingId: seed.entry.offeringId,
  });
  await admin.query(
    `INSERT INTO app.entry_sales_allocations(order_item_id, order_id, purpose, offering_id, quantity, state,
        committed_at, released_at)
     VALUES ($1, $2, 'ENTRY_GOODS_PURCHASE', $3, $4, $5,
             CASE WHEN $5 = 'COMMITTED' THEN transaction_timestamp() END,
             CASE WHEN $5 = 'RELEASED' THEN transaction_timestamp() END)`,
    [entryItemId, orderId, seed.entry.offeringId, seed.entry.quantity, seed.entry.state],
  );
  const goodsItemId = await insertOrderItemRow(admin, {
    orderId,
    purpose: "ENTRY_GOODS_PURCHASE",
    lineNo: 2,
    quantity: seed.goods.quantity,
    goodsId: seed.goods.goodsId,
  });
  await admin.query(
    `INSERT INTO app.goods_order_items(order_item_id, order_id, order_purpose, customer_profile_id, goods_id, state)
     VALUES ($1, $2, 'ENTRY_GOODS_PURCHASE', $3, $4, 'PENDING_PAYMENT')`,
    [goodsItemId, orderId, seed.profileId, seed.goods.goodsId],
  );
  await admin.query(
    `INSERT INTO app.goods_sales_allocations(goods_order_item_id, goods_id, quantity, state, committed_at,
        released_at)
     VALUES ($1, $2, $3, $4,
             CASE WHEN $4 = 'COMMITTED' THEN transaction_timestamp() END,
             CASE WHEN $4 = 'RELEASED' THEN transaction_timestamp() END)`,
    [goodsItemId, seed.goods.goodsId, seed.goods.quantity, seed.goods.state],
  );
}

/** A succeeded full Refund Record on the Order (SPEC-100 §23): the Allocation it refers to stays COMMITTED. */
export async function insertRefundRecord(
  admin: Client,
  seed: { orderId: string; profileId: string },
): Promise<void> {
  await admin.query(
    `INSERT INTO app.refund_records(order_id, business_cause_key, stripe_idempotency_key, state, requested_amount,
        currency, is_full_refund, requested_by_profile_id)
     VALUES ($1, gen_random_uuid(), $2, 'SUCCEEDED', 1000, 'JPY', true, $3)`,
    [seed.orderId, `synthetic-refund-key-${seed.orderId}`, seed.profileId],
  );
}

/**
 * A Checkout Attempt and an active Payment Binding on the Order (migration 0006: the composite foreign key
 * (checkout_attempt_id, order_id), the UNIQUE keys and ck_payment_bindings_*). `payment_deadline_at` is generated
 * (`checkout_session_created_at` + 30 minutes), so a Session created `sessionCreatedMsAgo` before `now` (the
 * database clock, ms) has its deadline `sessionCreatedMsAgo - 30 minutes` in the past when that exceeds 30 minutes.
 * Stripe ids are synthetic and unlike the real format.
 */
export async function givePaymentBinding(
  admin: Client,
  seed: { orderId: string; now: number; sessionCreatedMsAgo: number },
): Promise<void> {
  const attempt = await admin.query(
    `INSERT INTO app.checkout_attempts(order_id, attempt_no, stripe_idempotency_key, creation_result)
     VALUES ($1, 1, $2, 'SUCCEEDED') RETURNING id::text AS id`,
    [seed.orderId, `synthetic-idempotency-${seed.orderId}`],
  );
  await admin.query(
    `INSERT INTO app.payment_bindings(order_id, checkout_attempt_id, stripe_checkout_session_id,
        checkout_session_created_at, amount_total, currency)
     VALUES ($1, $2, $3, $4, 0, 'JPY')`,
    [
      seed.orderId,
      attempt.rows[0].id,
      `cs_test_synthetic_${seed.orderId}`,
      iso(seed.now - seed.sessionCreatedMsAgo),
    ],
  );
}

/** An Entry Ticket in state CANCELED for the Order Item (the Allocation stays COMMITTED: DB-ENT-003). */
export async function insertCanceledTicket(
  admin: Client,
  seed: { orderId: string; itemId: string; profileId: string },
): Promise<void> {
  await admin.query(
    `INSERT INTO app.entry_tickets(order_id, order_item_id, order_purpose, owner_profile_id, issuance_ordinal, state)
     VALUES ($1, $2, 'ENTRY_TICKET_PURCHASE', $3, 1, 'CANCELED')`,
    [seed.orderId, seed.itemId, seed.profileId],
  );
}

/** A Goods Allocation of the Profile; `itemState` is the Goods Order Item's own state (CANCELED, for example). */
export async function giveGoodsAllocation(
  admin: Client,
  seed: {
    profileId: string;
    goodsId: string;
    quantity: number;
    state: AllocationState;
    itemState?: "PENDING_PAYMENT" | "FULFILLABLE" | "CANCELED";
  },
): Promise<void> {
  const orderId = await insertOrderRow(admin, {
    profileId: seed.profileId,
    purpose: "GOODS_PURCHASE",
  });
  const itemId = await insertOrderItemRow(admin, {
    orderId,
    purpose: "GOODS_PURCHASE",
    quantity: seed.quantity,
    goodsId: seed.goodsId,
  });
  await admin.query(
    `INSERT INTO app.goods_order_items(order_item_id, order_id, order_purpose, customer_profile_id, goods_id, state)
     VALUES ($1, $2, 'GOODS_PURCHASE', $3, $4, $5)`,
    [itemId, orderId, seed.profileId, seed.goodsId, seed.itemState ?? "PENDING_PAYMENT"],
  );
  await admin.query(
    `INSERT INTO app.goods_sales_allocations(goods_order_item_id, goods_id, quantity, state, committed_at,
        released_at)
     VALUES ($1, $2, $3, $4,
             CASE WHEN $4 = 'COMMITTED' THEN transaction_timestamp() END,
             CASE WHEN $4 = 'RELEASED' THEN transaction_timestamp() END)`,
    [itemId, seed.goodsId, seed.quantity, seed.state],
  );
}

export type HoldState = "ACTIVE" | "COMMITTED" | "RELEASED" | "EXPIRED";

/**
 * A Karaoke Hold of the Profile on the Slot (with its Order and Order Item), and, when `reservation` is given, the
 * Reservation made from it. `acquiredMsAgo` backdates `hold_acquired_at`, so `hold_expires_at` (+45 minutes)
 * can be in the past while the Hold is still ACTIVE.
 */
export async function giveKaraokeHold(
  admin: Client,
  seed: {
    profileId: string;
    slotId: string;
    state: HoldState;
    acquiredMsAgo?: number;
    reservation?: "CONFIRMED" | "CANCELED";
  },
): Promise<void> {
  const orderId = await insertOrderRow(admin, {
    profileId: seed.profileId,
    purpose: "KARAOKE_PURCHASE",
  });
  const itemId = await insertOrderItemRow(admin, {
    orderId,
    purpose: "KARAOKE_PURCHASE",
    quantity: 1,
    karaokeSlotId: seed.slotId,
  });
  const hold = await admin.query(
    `INSERT INTO app.karaoke_holds(order_id, order_item_id, customer_profile_id, slot_id, state,
        hold_acquired_at, committed_at, released_at, expired_at)
     VALUES ($1, $2, $3, $4, $5, transaction_timestamp() - ($6::bigint * interval '1 millisecond'),
             CASE WHEN $5 = 'COMMITTED' THEN transaction_timestamp() END,
             CASE WHEN $5 = 'RELEASED' THEN transaction_timestamp() END,
             CASE WHEN $5 = 'EXPIRED' THEN transaction_timestamp() END)
     RETURNING id::text AS id`,
    [orderId, itemId, seed.profileId, seed.slotId, seed.state, seed.acquiredMsAgo ?? 0],
  );
  if (seed.reservation)
    await admin.query(
      `INSERT INTO app.karaoke_reservations(order_id, order_item_id, hold_id, customer_profile_id, slot_id, state,
          usage_start_snapshot, usage_end_snapshot, canceled_at)
       SELECT $1::bigint, $2::bigint, $3::bigint, $4::bigint, $5::bigint, $6::text, s.usage_start, s.usage_end,
              CASE WHEN $6::text = 'CANCELED' THEN transaction_timestamp() END
         FROM app.karaoke_slots s WHERE s.id = $5::bigint`,
      [orderId, itemId, hold.rows[0].id, seed.profileId, seed.slotId, seed.reservation],
    );
}

/** Every `app` table's content as one md5 (rows serialized with `t::text`): any INSERT, UPDATE or DELETE shows. */
export async function fingerprintAllTables(admin: Client): Promise<Record<string, string>> {
  const tables = await admin.query(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'app' ORDER BY tablename",
  );
  const out: Record<string, string> = {};
  for (const { tablename } of tables.rows as { tablename: string }[]) {
    const result = await admin.query(
      `SELECT coalesce(md5(string_agg(t::text, '|' ORDER BY t::text)), 'empty') AS digest
         FROM app."${tablename.replaceAll('"', '""')}" t`,
    );
    out[tablename] = result.rows[0].digest as string;
  }
  return out;
}
