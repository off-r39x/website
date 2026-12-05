// SPEC-110 §31 API-ORD-003 (UCR-110-019), SPEC-100 §16-§17, SPEC-120 §7.2: the signed-in owner's read of one Order for
// the detail / purchase status. Database work only, and read only: no transaction, no lock, no write (BR-ORD-004,
// PAY-BRW-002). Both statements are autocommit statements on the pool.
//
// Statement 1 reads the Order, its lines, the Ticket and Goods Order Item references and the Receipt URL in ONE
// statement, so one snapshot (DEV-DB-008): were the entitlements read apart from the state, an Order seen as
// AWAITING_PAYMENT could be shown the Tickets of a later confirmation (BR-ORD-004). The owner is in the same WHERE
// (DB-SEC-001, AR-OWN-007): another Profile's Order and a missing one are both zero rows. No internal ID leaves this
// module except through the second statement's own parameter.
//
// Statement 2 reads the notification rows. It is separate on purpose: a failure of it alone leaves the Order readable
// and the summary null (SPEC-110 §31, §50), so it is answered `failed`, never thrown.

import { performance } from "node:perf_hooks";
import type { Pool } from "pg";
import { isDatabaseTemporaryFailure, typeDirectQueryFailure } from "../errors.ts";
import { logDirectQueryTimeout } from "../observability.ts";

export type OwnerOrderLineRow = {
  lineNo: number;
  kind: "ENTRY" | "GOODS" | "KARAOKE";
  /** The Public Reference of the Entry Ticket Offering or the Goods. */
  targetRef: string;
  name: string;
  quantity: number;
  /** bigint as a decimal string (lossless, DEV-DB-006). */
  unitAmount: string;
  lineTotalAmount: string;
};

export type OwnerOrderRow = {
  orderRef: string;
  purpose: "ENTRY_TICKET_PURCHASE" | "GOODS_PURCHASE" | "ENTRY_GOODS_PURCHASE" | "KARAOKE_PURCHASE";
  state:
    | "PREPARED"
    | "AWAITING_PAYMENT"
    | "CONFIRMED"
    | "PAYMENT_FAILED"
    | "CANCELED"
    | "EXPIRED"
    | "REVIEW_REQUIRED";
  /** `YYYY-MM-DDTHH:mm:ss.sssZ`. */
  createdAt: string;
  totalAmount: string;
  currency: string;
  lines: OwnerOrderLineRow[];
  /** Every Ticket of the Order, whatever the Order state (the service shows them for CONFIRMED only). */
  entryTicketRefs: string[];
  goodsItemRefs: string[];
  /** The earliest completed Payment Binding that has a URL (Q14(b)); the form of the URL is not judged here. */
  receiptUrl: string | null;
};

export type OwnerOrderNotificationRead =
  | { kind: "read"; rows: { type: string; state: string }[] }
  | { kind: "failed" };

export type OwnerOrderRead =
  | { kind: "found"; order: OwnerOrderRow; notifications: OwnerOrderNotificationRead }
  | { kind: "not_found" }
  | { kind: "unavailable" };

export type OwnerOrderReadInput = {
  /** The Public Reference of the verified Principal's Business Profile (lowercase UUID). */
  profileRef: string;
  /** The Public Reference of the Order (lowercase UUID). */
  orderRef: string;
};

const ORDER_QUERY = "owner_orders.read_order";
const NOTIFICATION_QUERY = "owner_orders.read_notification_summary";
const WIRE_TIME = `to_char(o.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

const ORDER_STATEMENT = `
  SELECT o.id::text AS id, o.public_ref::text AS order_ref, o.purpose, o.state,
    ${WIRE_TIME} AS created_at, o.total_amount::text AS total_amount, o.currency,
    COALESCE((
      SELECT json_agg(json_build_object(
        'lineNo', oi.line_no,
        'kind', CASE WHEN oi.entry_offering_id IS NOT NULL THEN 'ENTRY'
                     WHEN oi.goods_id IS NOT NULL THEN 'GOODS' ELSE 'KARAOKE' END,
        'targetRef', COALESCE(eo.public_ref::text, g.public_ref::text),
        'name', oi.item_name_snapshot,
        'quantity', oi.quantity,
        'unitAmount', oi.unit_amount::text,
        'lineTotalAmount', oi.line_total_amount::text) ORDER BY oi.line_no)
      FROM app.order_items oi
      LEFT JOIN app.entry_ticket_offerings eo ON eo.id = oi.entry_offering_id
      LEFT JOIN app.goods g ON g.id = oi.goods_id
      WHERE oi.order_id = o.id), '[]'::json) AS lines,
    COALESCE((
      SELECT json_agg(t.public_ref::text ORDER BY oi.line_no, t.issuance_ordinal)
      FROM app.entry_tickets t JOIN app.order_items oi ON oi.id = t.order_item_id
      WHERE t.order_id = o.id), '[]'::json) AS entry_ticket_refs,
    COALESCE((
      SELECT json_agg(gi.public_ref::text ORDER BY oi.line_no)
      FROM app.goods_order_items gi JOIN app.order_items oi ON oi.id = gi.order_item_id
      WHERE gi.order_id = o.id), '[]'::json) AS goods_item_refs,
    (SELECT b.stripe_receipt_url FROM app.payment_bindings b
      WHERE b.order_id = o.id AND b.payment_completed_at IS NOT NULL AND b.stripe_receipt_url IS NOT NULL
      ORDER BY b.payment_completed_at, b.stripe_receipt_url COLLATE "C" LIMIT 1) AS receipt_url
  FROM app.orders o JOIN app.business_profiles p ON p.id = o.customer_profile_id
  WHERE o.public_ref = $1::uuid AND p.public_ref = $2::uuid`;

const NOTIFICATION_STATEMENT = `
  SELECT notification_type, state FROM app.notification_requests WHERE source_order_id = $1::bigint`;

type OrderStatementRow = {
  id: string;
  order_ref: string;
  purpose: OwnerOrderRow["purpose"];
  state: OwnerOrderRow["state"];
  created_at: string;
  total_amount: string;
  currency: string;
  lines: OwnerOrderLineRow[];
  entry_ticket_refs: string[];
  goods_item_refs: string[];
  receipt_url: string | null;
};

export function createOwnerOrderReadRepository(pool: Pool) {
  return {
    /** API-ORD-003. A KARAOKE_PURCHASE Order is not readable here (no creation path exists): it throws (500). */
    async readOwnerOrder(input: OwnerOrderReadInput): Promise<OwnerOrderRead> {
      const startedAt = performance.now();
      let row: OrderStatementRow | undefined;
      try {
        const result = await pool.query<OrderStatementRow>(ORDER_STATEMENT, [
          input.orderRef,
          input.profileRef,
        ]);
        row = result.rows[0];
      } catch (error) {
        logDirectQueryTimeout(pool, error, { queryName: ORDER_QUERY, startedAt });
        // A rejection without a server SQLSTATE (a refused connection, a pool timeout) is typed as unavailable first.
        if (isDatabaseTemporaryFailure(typeDirectQueryFailure(error)))
          return { kind: "unavailable" };
        throw error;
      }
      if (row === undefined) return { kind: "not_found" };
      if (row.purpose === "KARAOKE_PURCHASE" || row.lines.some((line) => line.kind === "KARAOKE"))
        throw new Error("A Karaoke Order is not readable by API-ORD-003");

      const order: OwnerOrderRow = {
        orderRef: row.order_ref,
        purpose: row.purpose,
        state: row.state,
        createdAt: row.created_at,
        totalAmount: row.total_amount,
        currency: row.currency,
        lines: row.lines,
        entryTicketRefs: row.entry_ticket_refs,
        goodsItemRefs: row.goods_item_refs,
        receiptUrl: row.receipt_url,
      };

      // SPEC-110 §31, §50: a failure of this statement alone, whatever its SQLSTATE, leaves the Order readable.
      const notificationStartedAt = performance.now();
      try {
        const result = await pool.query<{ notification_type: string; state: string }>(
          NOTIFICATION_STATEMENT,
          [row.id],
        );
        return {
          kind: "found",
          order,
          notifications: {
            kind: "read",
            rows: result.rows.map((r) => ({ type: r.notification_type, state: r.state })),
          },
        };
      } catch (error) {
        logDirectQueryTimeout(pool, error, {
          queryName: NOTIFICATION_QUERY,
          startedAt: notificationStartedAt,
        });
        return { kind: "found", order, notifications: { kind: "failed" } };
      }
    },
  };
}
