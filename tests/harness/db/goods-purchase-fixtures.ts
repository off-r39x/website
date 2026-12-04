import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import {
  digestOf,
  type EntryItemInput,
  type Seeded,
  type Snapshot,
  snapshot,
} from "./entry-purchase-fixtures.ts";

// PR-L1-2c-2 test harness for acquirePurchaseAllocationsAndCreateOrder (SPEC-100 §38-§40, §47-§49, SPEC-110
// API-PUR-CART-001, SPEC-030 BR-GDS-*, SPEC-170 TST-CON-001..003). It adds the Goods side to the Entry fixtures of
// entry-purchase-fixtures.ts (imported, not changed): Goods and Inventory rows, earlier Goods purchases, a Cart input
// that may hold Goods Items, and observations that include the Goods Order Items and Goods Allocations. Synthetic rows
// only (no real name, Email address or Secret), created by the setup identity (administrator connection); the function
// under test runs as app_api_runtime. Nothing here is reachable from production code (production-no-tests).

// ---- Goods and Inventory -----------------------------------------------------------------------------

export type GoodsOptions = {
  readonly ref?: string;
  /** An explicit internal id (OVERRIDING SYSTEM VALUE), for cases that need ids of different digit counts. */
  readonly id?: string;
  readonly name?: string;
  readonly unitAmount?: string | number;
  readonly currency?: string;
  /** PostgreSQL interval literals, relative to now(). The default period [now - 1 day, now + 1 day) is on sale. */
  readonly startsIn?: string;
  readonly endsIn?: string;
  readonly state?: "ENABLED" | "SUSPENDED";
  readonly capacity?: number;
  readonly purchaseLimit?: number;
  /** false creates no Inventory row (a DB-GDS-001 violation, for the defect case). */
  readonly inventory?: boolean;
};

/** A Goods row and its Inventory row, created in one transaction (DB-GDS-001). */
export async function seedGoods(
  admin: Client,
  eventId: string,
  options: GoodsOptions = {},
): Promise<Seeded> {
  const hasId = options.id !== undefined;
  await admin.query("BEGIN");
  try {
    const row = (
      await admin.query(
        `INSERT INTO app.goods(${hasId ? "id, " : ""}public_ref, event_id, name, unit_amount, currency,
                               sales_starts_at, sales_ends_at, sale_control_state, purchase_limit)
         ${hasId ? "OVERRIDING SYSTEM VALUE" : ""}
         VALUES (${hasId ? "$10::bigint, " : ""}coalesce($1::uuid, gen_random_uuid()), $2::bigint, $3, $4::bigint, $5,
                 now() + $6::interval, now() + $7::interval, $8, $9)
         RETURNING id::text AS id, public_ref::text AS ref`,
        [
          options.ref ?? null,
          eventId,
          options.name ?? "synthetic-goods",
          String(options.unitAmount ?? 1500),
          options.currency ?? "JPY",
          options.startsIn ?? "-1 day",
          options.endsIn ?? "1 day",
          options.state ?? "ENABLED",
          options.purchaseLimit ?? 2,
          ...(hasId ? [options.id] : []),
        ],
      )
    ).rows[0] as Seeded;
    if (options.inventory !== false)
      await admin.query(
        "INSERT INTO app.goods_inventory(goods_id, saleable_capacity) VALUES ($1::bigint, $2)",
        [row.id, options.capacity ?? 10],
      );
    await admin.query("COMMIT");
    return { id: row.id, ref: row.ref };
  } catch (error) {
    await admin.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

export type PastGoodsAllocation = {
  readonly profileId: string;
  readonly goodsId: string;
  readonly quantity: number;
  readonly allocationState: "HELD" | "COMMITTED" | "RELEASED";
  readonly orderState: "PREPARED" | "AWAITING_PAYMENT" | "CONFIRMED" | "CANCELED" | "EXPIRED";
  readonly itemState?: "PENDING_PAYMENT" | "FULFILLABLE" | "CANCELED";
};

/**
 * One Order, one Order Item, one Goods Order Item and one Goods Allocation written directly by the administrator, as an
 * earlier Goods purchase of a Profile. The Inventory counters follow the Allocation (HELD -> held_quantity, COMMITTED ->
 * committed_quantity, RELEASED -> neither), so ck_goods_inventory_capacity and the counters stay consistent.
 */
export async function seedPastGoodsAllocation(
  admin: Client,
  past: PastGoodsAllocation,
): Promise<void> {
  const goods = (
    await admin.query(
      "SELECT name, unit_amount::text AS unit_amount, currency FROM app.goods WHERE id = $1::bigint",
      [past.goodsId],
    )
  ).rows[0] as { name: string; unit_amount: string; currency: string };
  const total = (BigInt(goods.unit_amount) * BigInt(past.quantity)).toString();
  const orderId = (
    await admin.query(
      `INSERT INTO app.orders(purchase_cause_key, customer_profile_id, purpose, state, currency, total_amount,
                              confirmed_at, terminal_at)
       VALUES (gen_random_uuid(), $1::bigint, 'GOODS_PURCHASE', $2, $3, $4::bigint,
               CASE WHEN $2 = 'CONFIRMED' THEN now() END,
               CASE WHEN $2 IN ('CANCELED','EXPIRED') THEN now() END)
       RETURNING id::text`,
      [past.profileId, past.orderState, goods.currency, total],
    )
  ).rows[0].id as string;
  const itemId = (
    await admin.query(
      `INSERT INTO app.order_items(order_id, purpose, line_no, quantity, unit_amount, currency, item_name_snapshot,
                                   goods_id)
       VALUES ($1::bigint, 'GOODS_PURCHASE', 1, $2, $3::bigint, $4, $5, $6::bigint)
       RETURNING id::text`,
      [orderId, past.quantity, goods.unit_amount, goods.currency, goods.name, past.goodsId],
    )
  ).rows[0].id as string;
  await admin.query(
    `INSERT INTO app.goods_order_items(order_item_id, order_id, order_purpose, customer_profile_id, goods_id, state)
     VALUES ($1::bigint, $2::bigint, 'GOODS_PURCHASE', $3::bigint, $4::bigint, $5)`,
    [
      itemId,
      orderId,
      past.profileId,
      past.goodsId,
      past.itemState ??
        (past.orderState === "CONFIRMED"
          ? "FULFILLABLE"
          : past.orderState === "CANCELED" || past.orderState === "EXPIRED"
            ? "CANCELED"
            : "PENDING_PAYMENT"),
    ],
  );
  await admin.query(
    `INSERT INTO app.goods_sales_allocations(goods_order_item_id, goods_id, quantity, state, committed_at, released_at)
     VALUES ($1::bigint, $2::bigint, $3, $4,
             CASE WHEN $4 = 'COMMITTED' THEN now() END, CASE WHEN $4 = 'RELEASED' THEN now() END)`,
    [itemId, past.goodsId, past.quantity, past.allocationState],
  );
  if (past.allocationState !== "RELEASED")
    await admin.query(
      `UPDATE app.goods_inventory
          SET held_quantity = held_quantity + CASE WHEN $2 = 'HELD' THEN $3::int ELSE 0 END,
              committed_quantity = committed_quantity + CASE WHEN $2 = 'COMMITTED' THEN $3::int ELSE 0 END
        WHERE goods_id = $1::bigint`,
      [past.goodsId, past.allocationState, past.quantity],
    );
}

// ---- inputs ---------------------------------------------------------------------------------------

export type GoodsItemInput = { kind: "GOODS"; goodsRef: string; quantity: number };
export type CartItemInput = EntryItemInput | GoodsItemInput;
export type CartInputLike = {
  principalProfileRef: string;
  purchaseCauseKey: string;
  items: CartItemInput[];
  idempotency: {
    operationId: "API-PUR-ENTRY-001" | "API-PUR-CART-001";
    keyDigest: Uint8Array;
    requestDigest: Uint8Array;
  };
};

export const goodsItem = (goodsRef: string, quantity: number): GoodsItemInput => ({
  kind: "GOODS",
  goodsRef,
  quantity,
});

export type CartInputOptions = {
  readonly key?: string;
  readonly request?: string;
  readonly cause?: string;
  /** API-PUR-CART-001 unless given: Goods Items are only allowed under it (plan Q5). */
  readonly operationId?: "API-PUR-ENTRY-001" | "API-PUR-CART-001";
};

/** The input of one Cart: a fresh Idempotency-Key digest, request digest and cause key unless given. */
export function cartInput(
  principalProfileRef: string,
  items: CartItemInput[],
  options: CartInputOptions = {},
): CartInputLike {
  const unique = randomUUID();
  return {
    principalProfileRef,
    purchaseCauseKey: options.cause ?? randomUUID(),
    items,
    idempotency: {
      operationId: options.operationId ?? "API-PUR-CART-001",
      keyDigest: digestOf(options.key ?? `key-${unique}`),
      requestDigest: digestOf(options.request ?? `request-${unique}`),
    },
  };
}

// ---- observations (fresh administrator connection) --------------------------------------------------

export type CartScope = {
  readonly profileIds: readonly string[];
  readonly offeringIds: readonly string[];
  readonly goodsIds: readonly string[];
};

export type InventoryRow = { id: string; held: number; committed: number; updatedAt: string };

export type CartSnapshot = Snapshot & {
  readonly goodsOrderItems: number;
  readonly goodsAllocations: number;
  readonly inventories: readonly InventoryRow[];
  /** goods.updated_at: a purchase never changes the Goods row itself. */
  readonly goodsRows: readonly { id: string; updatedAt: string; state: string }[];
};

/**
 * The Entry snapshot (orders and Order Items of the Profiles, Entry Allocations and counters of the Offerings, records)
 * plus the Goods Order Items of the Profiles, the Goods Allocations of the Goods, and the Inventory counters.
 */
export async function cartSnapshot(admin: Client, scope: CartScope): Promise<CartSnapshot> {
  const goods = [...scope.goodsIds];
  const count = async (text: string, values: unknown[]) =>
    Number((await admin.query(text, values)).rows[0].n);
  return {
    ...(await snapshot(admin, scope)),
    goodsOrderItems: await count(
      "SELECT count(*) AS n FROM app.goods_order_items WHERE customer_profile_id = ANY($1::bigint[])",
      [[...scope.profileIds]],
    ),
    goodsAllocations: await count(
      "SELECT count(*) AS n FROM app.goods_sales_allocations WHERE goods_id = ANY($1::bigint[])",
      [goods],
    ),
    inventories: (
      await admin.query(
        `SELECT goods_id::text AS id, held_quantity AS held, committed_quantity AS committed,
                updated_at::text AS "updatedAt"
           FROM app.goods_inventory WHERE goods_id = ANY($1::bigint[]) ORDER BY goods_id`,
        [goods],
      )
    ).rows,
    goodsRows: (
      await admin.query(
        `SELECT id::text AS id, updated_at::text AS "updatedAt", sale_control_state AS state
           FROM app.goods WHERE id = ANY($1::bigint[]) ORDER BY app.goods.id`,
        [goods],
      )
    ).rows,
  };
}

export type CartObservation = {
  readonly order: Record<string, unknown>;
  /** Every Item with its Entry Offering reference or its Goods reference (the other is null), by line number. */
  readonly items: Record<string, unknown>[];
  readonly entryAllocations: Record<string, unknown>[];
  readonly goodsOrderItems: Record<string, unknown>[];
  readonly goodsAllocations: Record<string, unknown>[];
  readonly records: Record<string, unknown>[];
};

/** Everything stored for one Order (by its public reference), Entry and Goods, read on a fresh administrator connection. */
export async function observeCart(
  admin: Client,
  orderRef: string,
  principalProfileId: string,
): Promise<CartObservation> {
  const order = (
    await admin.query(
      `SELECT id::text AS id, public_ref::text AS ref, purchase_cause_key::text AS cause, customer_profile_id::text AS customer,
              purpose, state, currency, total_amount::text AS total, confirmed_at, terminal_at,
              created_at::text AS created_at, updated_at::text AS updated_at
         FROM app.orders WHERE public_ref = $1::uuid`,
      [orderRef],
    )
  ).rows[0] as Record<string, unknown>;
  const items = (
    await admin.query(
      `SELECT i.id::text AS id, i.line_no, i.quantity, i.unit_amount::text AS unit_amount, i.currency,
              i.item_name_snapshot, i.purpose, i.entry_offering_id::text AS entry_offering_id,
              i.goods_id::text AS goods_id, e.public_ref::text AS offering_ref, g.public_ref::text AS goods_ref,
              i.line_total_amount::text AS line_total
         FROM app.order_items i
         LEFT JOIN app.entry_ticket_offerings e ON e.id = i.entry_offering_id
         LEFT JOIN app.goods g ON g.id = i.goods_id
        WHERE i.order_id = $1::bigint ORDER BY i.line_no`,
      [order?.id],
    )
  ).rows;
  const entryAllocations = (
    await admin.query(
      `SELECT a.order_item_id::text AS order_item_id, a.offering_id::text AS offering_id, a.quantity, a.state,
              a.purpose, a.held_at::text AS held_at, a.committed_at, a.released_at
         FROM app.entry_sales_allocations a WHERE a.order_id = $1::bigint ORDER BY a.order_item_id`,
      [order?.id],
    )
  ).rows;
  const goodsOrderItems = (
    await admin.query(
      `SELECT order_item_id::text AS order_item_id, order_id::text AS order_id, order_purpose,
              customer_profile_id::text AS customer_profile_id, goods_id::text AS goods_id, state
         FROM app.goods_order_items WHERE order_id = $1::bigint ORDER BY app.goods_order_items.order_item_id`,
      [order?.id],
    )
  ).rows;
  const goodsAllocations = (
    await admin.query(
      `SELECT a.goods_order_item_id::text AS goods_order_item_id, a.goods_id::text AS goods_id, a.quantity, a.state,
              a.held_at::text AS held_at, a.committed_at, a.released_at
         FROM app.goods_sales_allocations a
         JOIN app.goods_order_items i ON i.order_item_id = a.goods_order_item_id
        WHERE i.order_id = $1::bigint ORDER BY a.goods_order_item_id`,
      [order?.id],
    )
  ).rows;
  const records = (
    await admin.query(
      `SELECT operation_id, encode(key_digest, 'hex') AS key_digest, encode(request_digest, 'hex') AS request_digest,
              result_ref_type, result_refs::text[] AS result_refs
         FROM app.idempotency_records WHERE principal_profile_id = $1::bigint ORDER BY id`,
      [principalProfileId],
    )
  ).rows;
  return {
    order: order as Record<string, unknown>,
    items,
    entryAllocations,
    goodsOrderItems,
    goodsAllocations,
    records,
  };
}

export async function inventoryCounters(
  admin: Client,
  goodsId: string,
): Promise<{ held: number; committed: number }> {
  const row = (
    await admin.query(
      "SELECT held_quantity AS held, committed_quantity AS committed FROM app.goods_inventory WHERE goods_id = $1::bigint",
      [goodsId],
    )
  ).rows[0];
  return { held: Number(row.held), committed: Number(row.committed) };
}

/** The sum of the HELD Goods Allocation quantities (and their row count) of one Goods. */
export async function heldGoodsAllocations(
  admin: Client,
  goodsId: string,
): Promise<{ n: number; rows: number }> {
  return (
    await admin.query(
      `SELECT coalesce(sum(quantity), 0)::int AS n, count(*)::int AS rows FROM app.goods_sales_allocations
        WHERE goods_id = $1::bigint AND state = 'HELD'`,
      [goodsId],
    )
  ).rows[0] as { n: number; rows: number };
}
