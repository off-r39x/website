import type { Client } from "pg";

// PR-L1-2e-2 stand-in for the Business Confirmation transaction of PR-L1-4 (SPEC-110 §32.1, SPEC-100 §47-§48), used only
// to race it against releaseOrderResources(). It is test code, NOT the confirmation (which does not exist yet): it
// issues no Ticket and no Handoff, writes no Payment state and calls no Provider. It takes the same locks as §32.1 in
// the same order (Order, then every Entry Allocation, then every Goods Allocation, then every Offering, then every
// Inventory, then the Goods Order Items) and does the one thing a release must lose to or win against: HELD ->
// COMMITTED with the counters moved, and the Order CONFIRMED. It runs as the setup identity (administrator
// connection), because app_api_runtime has no privilege to confirm (committed_at and confirmed_at are L1-4's, SPEC-180
// §22.2). The caller passes a dedicated, connected Client (one per concurrent call). Nothing here is reachable from
// production code (production-no-tests).

export type ConfirmationStandInResult =
  /** The Order was AWAITING_PAYMENT after the locks and is now CONFIRMED with every Allocation COMMITTED. */
  | { readonly status: "confirmed" }
  /** The Order was not AWAITING_PAYMENT once the Order lock was granted (a release won): nothing was written. */
  | { readonly status: "skipped"; readonly orderState: string }
  | { readonly status: "not_found" };

export async function confirmOrderStandIn(
  client: Client,
  orderRef: string,
): Promise<ConfirmationStandInResult> {
  await client.query("BEGIN");
  try {
    const order = (
      await client.query(
        "SELECT id::text AS id, state FROM app.orders WHERE public_ref = $1::uuid FOR UPDATE",
        [orderRef],
      )
    ).rows[0] as { id: string; state: string } | undefined;
    if (order === undefined) {
      await client.query("ROLLBACK");
      return { status: "not_found" };
    }
    if (order.state !== "AWAITING_PAYMENT") {
      await client.query("ROLLBACK");
      return { status: "skipped", orderState: order.state };
    }
    const entry = (
      await client.query(
        `SELECT id::text AS id, offering_id::text AS offering_id, quantity, state
           FROM app.entry_sales_allocations WHERE order_id = $1::bigint ORDER BY app.entry_sales_allocations.id FOR UPDATE`,
        [order.id],
      )
    ).rows as { id: string; offering_id: string; quantity: number; state: string }[];
    const goods = (
      await client.query(
        `SELECT a.id::text AS id, a.goods_id::text AS goods_id, a.quantity, a.state
           FROM app.goods_sales_allocations a
           JOIN app.goods_order_items gi ON gi.order_item_id = a.goods_order_item_id
          WHERE gi.order_id = $1::bigint ORDER BY a.id FOR UPDATE OF a`,
        [order.id],
      )
    ).rows as { id: string; goods_id: string; quantity: number; state: string }[];
    if ([...entry, ...goods].some((allocation) => allocation.state !== "HELD"))
      throw new Error("stand-in: an AWAITING_PAYMENT Order has an Allocation that is not HELD");
    await client.query(
      "SELECT id FROM app.entry_ticket_offerings WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE",
      [[...new Set(entry.map((allocation) => allocation.offering_id))]],
    );
    await client.query(
      "SELECT goods_id FROM app.goods_inventory WHERE goods_id = ANY($1::bigint[]) ORDER BY goods_id FOR UPDATE",
      [[...new Set(goods.map((allocation) => allocation.goods_id))]],
    );
    await client.query(
      `UPDATE app.entry_sales_allocations SET state = 'COMMITTED', committed_at = transaction_timestamp()
        WHERE order_id = $1::bigint AND state = 'HELD'`,
      [order.id],
    );
    await client.query(
      `UPDATE app.goods_sales_allocations a SET state = 'COMMITTED', committed_at = transaction_timestamp()
         FROM app.goods_order_items gi
        WHERE gi.order_item_id = a.goods_order_item_id AND gi.order_id = $1::bigint AND a.state = 'HELD'`,
      [order.id],
    );
    for (const allocation of entry)
      await client.query(
        `UPDATE app.entry_ticket_offerings
            SET held_quantity = held_quantity - $2::int, committed_quantity = committed_quantity + $2::int,
                updated_at = transaction_timestamp()
          WHERE id = $1::bigint`,
        [allocation.offering_id, allocation.quantity],
      );
    for (const allocation of goods)
      await client.query(
        `UPDATE app.goods_inventory
            SET held_quantity = held_quantity - $2::int, committed_quantity = committed_quantity + $2::int,
                updated_at = transaction_timestamp()
          WHERE goods_id = $1::bigint`,
        [allocation.goods_id, allocation.quantity],
      );
    await client.query(
      `UPDATE app.goods_order_items SET state = 'FULFILLABLE', updated_at = transaction_timestamp()
        WHERE order_id = $1::bigint AND state = 'PENDING_PAYMENT'`,
      [order.id],
    );
    await client.query(
      `UPDATE app.orders SET state = 'CONFIRMED', confirmed_at = transaction_timestamp(),
                              updated_at = transaction_timestamp()
        WHERE id = $1::bigint AND state = 'AWAITING_PAYMENT'`,
      [order.id],
    );
    await client.query("COMMIT");
    return { status: "confirmed" };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}
