// SPEC-110 §31 API-ORD-003 (UCR-110-019), SPEC-100 §16-§17, SPEC-120 §7.2: the signed-in owner's read of one Order for
// the detail / purchase status. Database work only, and read only: no transaction, no lock, no write (BR-ORD-004,
// PAY-BRW-002). Both statements are autocommit statements on the pool.
//
// Statement 1 reads the Order, its lines, the Ticket and Goods Order Item references and the Receipt URL in ONE
// statement, so one snapshot (DEV-DB-008): were the entitlements read apart from the state, an Order seen as
// AWAITING_PAYMENT could be shown the Tickets of a later confirmation (BR-ORD-004). The owner is in the same WHERE
// (DB-SEC-001, AR-OWN-007): another Profile's Order and a missing one are both zero rows. No internal ID leaves this
// module except through the second statement's own parameter. Its failure is a 503 (temporary) or a 500 (any other),
// and is logged here once (`logDirectQueryFailure`): the HTTP boundary keeps only the status.
//
// Statement 2 reads the notification rows. It is separate on purpose: a failure of it alone leaves the Order readable
// and the summary null (SPEC-110 §31, §50), so it is answered `failed`, never thrown, and logged here once
// (`logDirectQueryFailure`; the 200 hides it from the HTTP boundary).
//
// SPEC-110 §12 / §31 API-ORD-001: the owner's Order list is ONE autocommit statement (no transaction, no lock, no
// write). The owner is in its WHERE (DB-SEC-001), the order is `created_at DESC, public_ref DESC` and the next page is a
// keyset after the (microsecond created_at, public_ref) position; `limit + 1` rows are read to know `hasMore`. Its
// failure is logged here once under `owner_orders.list_orders`, and a temporary one is `unavailable` (REL-DB-009).

import { performance } from "node:perf_hooks";
import type { Pool } from "pg";
import { isDatabaseTemporaryFailure, typeDirectQueryFailure } from "../errors.ts";
import { logDirectQueryFailure } from "../observability.ts";
import { timestampMicrosecondSql, timestampWireSql } from "../updated-at.ts";

export type OwnerOrderLineRow = {
  lineNo: number;
  kind: "ENTRY" | "GOODS" | "KARAOKE";
  /** The Public Reference of the Entry Ticket Offering, the Goods or the Karaoke Slot. */
  targetRef: string;
  name: string;
  quantity: number;
  /** bigint as a decimal string (lossless, DEV-DB-006). */
  unitAmount: string;
  lineTotalAmount: string;
  /** The Karaoke Slot's usage window (SPEC-100 §28, `YYYY-MM-DDTHH:mm:ss.sssZ`, or `out-of-range`) of a KARAOKE line; null on the others. */
  slot: { usageStart: string; usageEnd: string } | null;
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
  /** `YYYY-MM-DDTHH:mm:ss.sssZ`, or `out-of-range` (SPEC-110 §10 cannot express the stored instant). */
  createdAt: string;
  totalAmount: string;
  currency: string;
  lines: OwnerOrderLineRow[];
  /** Every Ticket of the Order, whatever the Order state (the service shows them for CONFIRMED only). */
  entryTicketRefs: string[];
  goodsItemRefs: string[];
  /** The earliest completed Payment Binding that has a URL (Q14(b)); the form of the URL is not judged here. */
  receiptUrl: string | null;
  /** The Public Reference of the Order's Karaoke Reservation, whatever its State; null when there is none (Q15(a)). */
  reservationRef: string | null;
};

export type OwnerOrderNotificationRead =
  | {
      kind: "read";
      rows: { type: string; state: string }[];
      /** Whether the Order's Karaoke Reservation is CANCELED, read in the same statement as the rows. */
      reservationCanceled: boolean;
    }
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

export type OwnerOrderListLineRow = {
  kind: "ENTRY" | "GOODS" | "KARAOKE";
  name: string;
  quantity: number;
};

export type OwnerOrderListRow = {
  orderRef: string;
  purpose: OwnerOrderRow["purpose"];
  state: OwnerOrderRow["state"];
  /** `YYYY-MM-DDTHH:mm:ss.sssZ` (SPEC-110 §10), or `out-of-range`. */
  createdAt: string;
  /** `YYYY-MM-DDTHH:mm:ss.ffffffZ`: the microsecond position the next page continues from, or `out-of-range`. */
  sortKey: string;
  totalAmount: string;
  currency: string;
  lines: OwnerOrderListLineRow[];
};

export type OwnerOrderListInput = {
  /** The Public Reference of the verified Principal's Business Profile (lowercase UUID). */
  profileRef: string;
  /** Continue after this position (`createdAt` is the microsecond sort key); undefined is the first page. */
  after: { createdAt: string; orderRef: string } | undefined;
  /** 1 to 100. */
  limit: number;
};

export type OwnerOrderList =
  | { kind: "listed"; orders: OwnerOrderListRow[]; hasMore: boolean }
  | { kind: "unavailable" };

const ORDER_QUERY = "owner_orders.read_order";
const NOTIFICATION_QUERY = "owner_orders.read_notification_summary";
const LIST_QUERY = "owner_orders.list_orders";
// The kind of a line: the one reference it has (shared by the detail and the list).
const LINE_KIND = `CASE WHEN oi.entry_offering_id IS NOT NULL THEN 'ENTRY'
                     WHEN oi.goods_id IS NOT NULL THEN 'GOODS'
                     WHEN oi.karaoke_slot_id IS NOT NULL THEN 'KARAOKE' END`;

const ORDER_STATEMENT = `
  SELECT o.id::text AS id, o.public_ref::text AS order_ref, o.purpose, o.state,
    ${timestampWireSql("o.created_at")} AS created_at, o.total_amount::text AS total_amount, o.currency,
    COALESCE((
      SELECT json_agg(json_build_object(
        'lineNo', oi.line_no,
        'kind', ${LINE_KIND},
        'targetRef', COALESCE(eo.public_ref::text, g.public_ref::text, ks.public_ref::text),
        'name', oi.item_name_snapshot,
        'quantity', oi.quantity,
        'unitAmount', oi.unit_amount::text,
        'lineTotalAmount', oi.line_total_amount::text,
        'slot', CASE WHEN ks.id IS NULL THEN NULL ELSE json_build_object(
          'usageStart', ${timestampWireSql("ks.usage_start")},
          'usageEnd', ${timestampWireSql("ks.usage_end")}) END) ORDER BY oi.line_no)
      FROM app.order_items oi
      LEFT JOIN app.entry_ticket_offerings eo ON eo.id = oi.entry_offering_id
      LEFT JOIN app.goods g ON g.id = oi.goods_id
      LEFT JOIN app.karaoke_slots ks ON ks.id = oi.karaoke_slot_id
      WHERE oi.order_id = o.id), '[]'::json) AS lines,
    COALESCE((
      SELECT json_agg(t.public_ref::text ORDER BY oi.line_no, t.issuance_ordinal)
      FROM app.entry_tickets t JOIN app.order_items oi ON oi.id = t.order_item_id
      WHERE t.order_id = o.id), '[]'::json) AS entry_ticket_refs,
    COALESCE((
      SELECT json_agg(gi.public_ref::text ORDER BY oi.line_no)
      FROM app.goods_order_items gi JOIN app.order_items oi ON oi.id = gi.order_item_id
      WHERE gi.order_id = o.id), '[]'::json) AS goods_item_refs,
    COALESCE((
      SELECT json_agg(r.public_ref::text ORDER BY oi.line_no)
      FROM app.karaoke_reservations r JOIN app.order_items oi ON oi.id = r.order_item_id
      WHERE oi.order_id = o.id AND r.customer_profile_id = o.customer_profile_id), '[]'::json) AS reservation_refs,
    (SELECT b.stripe_receipt_url FROM app.payment_bindings b
      WHERE b.order_id = o.id AND b.payment_completed_at IS NOT NULL AND b.stripe_receipt_url IS NOT NULL
      ORDER BY b.payment_completed_at, b.stripe_receipt_url COLLATE "C" LIMIT 1) AS receipt_url
  FROM app.orders o JOIN app.business_profiles p ON p.id = o.customer_profile_id
  WHERE o.public_ref = $1::uuid AND p.public_ref = $2::uuid`;

// One row: the Order's notification rows and whether its Karaoke Reservation is CANCELED, in one snapshot (C-1a-K K-3).
// `source_reservation_id` is not readable by the API role, so the Reservation is reached through the Order Item.
const NOTIFICATION_STATEMENT = `
  SELECT COALESCE((
      SELECT json_agg(json_build_object('type', n.notification_type, 'state', n.state))
      FROM app.notification_requests n WHERE n.source_order_id = $1::bigint), '[]'::json) AS requests,
    EXISTS (
      SELECT 1 FROM app.karaoke_reservations r JOIN app.order_items oi ON oi.id = r.order_item_id
      WHERE oi.order_id = $1::bigint AND r.state = 'CANCELED') AS reservation_canceled`;

// API-ORD-001: one statement; `o.id` is not selected. The first page and the next page are two constant texts.
const LIST_SELECT = `
  SELECT o.public_ref::text AS order_ref, o.purpose, o.state,
    ${timestampWireSql("o.created_at")} AS created_at,
    ${timestampMicrosecondSql("o.created_at")} AS sort_key,
    o.total_amount::text AS total_amount, o.currency,
    COALESCE((
      SELECT json_agg(json_build_object('kind', ${LINE_KIND}, 'name', oi.item_name_snapshot,
        'quantity', oi.quantity) ORDER BY oi.line_no)
      FROM app.order_items oi WHERE oi.order_id = o.id), '[]'::json) AS lines
  FROM app.orders o JOIN app.business_profiles p ON p.id = o.customer_profile_id
  WHERE p.public_ref = $1::uuid`;
const LIST_FIRST_PAGE_STATEMENT = `${LIST_SELECT}
  ORDER BY o.created_at DESC, o.public_ref DESC LIMIT $2::int`;
const LIST_NEXT_PAGE_STATEMENT = `${LIST_SELECT}
    AND (o.created_at, o.public_ref) < ($2::timestamptz, $3::uuid)
  ORDER BY o.created_at DESC, o.public_ref DESC LIMIT $4::int`;

type ListStatementRow = {
  order_ref: string;
  purpose: OwnerOrderRow["purpose"];
  state: OwnerOrderRow["state"];
  created_at: string;
  sort_key: string;
  total_amount: string;
  currency: string;
  lines: OwnerOrderListLineRow[];
};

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
  reservation_refs: string[];
  receipt_url: string | null;
};

export function createOwnerOrderReadRepository(pool: Pool) {
  return {
    /** API-ORD-001. One page of the owner's Orders, newest first; reads `limit + 1` rows to know whether there is more. */
    async listOwnerOrders(input: OwnerOrderListInput): Promise<OwnerOrderList> {
      if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100)
        throw new RangeError("limit must be an integer from 1 to 100");
      const startedAt = performance.now();
      let rows: ListStatementRow[];
      try {
        const result = input.after
          ? await pool.query<ListStatementRow>(LIST_NEXT_PAGE_STATEMENT, [
              input.profileRef,
              input.after.createdAt,
              input.after.orderRef,
              input.limit + 1,
            ])
          : await pool.query<ListStatementRow>(LIST_FIRST_PAGE_STATEMENT, [
              input.profileRef,
              input.limit + 1,
            ]);
        rows = result.rows;
      } catch (error) {
        const typed = typeDirectQueryFailure(error);
        logDirectQueryFailure(pool, typed, { queryName: LIST_QUERY, startedAt });
        if (isDatabaseTemporaryFailure(typed)) return { kind: "unavailable" };
        throw error;
      }
      return {
        kind: "listed",
        hasMore: rows.length > input.limit,
        orders: rows.slice(0, input.limit).map((row) => ({
          orderRef: row.order_ref,
          purpose: row.purpose,
          state: row.state,
          createdAt: row.created_at,
          sortKey: row.sort_key,
          totalAmount: row.total_amount,
          currency: row.currency,
          lines: row.lines,
        })),
      };
    },

    /** API-ORD-003. An Order with more than one Karaoke Reservation is a defect and throws (500, Q15(b)). */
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
        // A rejection without a server SQLSTATE (a refused connection, a pool timeout) is typed as unavailable first.
        const typed = typeDirectQueryFailure(error);
        // Nothing else records this failure: the 503 / 500 at the HTTP boundary keeps only the status. It is recorded
        // here, once, under the statement's name, as the notification statement's is (SPEC-160 §23, OBS-DB-001 / 002).
        logDirectQueryFailure(pool, typed, { queryName: ORDER_QUERY, startedAt });
        if (isDatabaseTemporaryFailure(typed)) return { kind: "unavailable" };
        throw error;
      }
      if (row === undefined) return { kind: "not_found" };
      if (row.reservation_refs.length > 1)
        throw new Error("An Order has more than one Karaoke Reservation");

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
        reservationRef: row.reservation_refs[0] ?? null,
      };

      // SPEC-110 §31, §50: a failure of this statement alone, whatever its SQLSTATE, leaves the Order readable. The
      // answer is then a 200, so the failure is recorded here, once, under the statement's name (SPEC-160 §23).
      const notificationStartedAt = performance.now();
      const notificationFailed = (error: unknown): OwnerOrderRead => {
        logDirectQueryFailure(pool, error, {
          queryName: NOTIFICATION_QUERY,
          startedAt: notificationStartedAt,
        });
        return { kind: "found", order, notifications: { kind: "failed" } };
      };
      let notificationRow:
        | { requests: { type: string; state: string }[]; reservation_canceled: boolean }
        | undefined;
      try {
        const result = await pool.query<{
          requests: { type: string; state: string }[];
          reservation_canceled: boolean;
        }>(NOTIFICATION_STATEMENT, [row.id]);
        notificationRow = result.rows[0];
      } catch (error) {
        return notificationFailed(typeDirectQueryFailure(error));
      }
      if (notificationRow === undefined)
        return notificationFailed(new Error("The notification statement returned no row"));
      return {
        kind: "found",
        order,
        notifications: {
          kind: "read",
          rows: notificationRow.requests,
          reservationCanceled: notificationRow.reservation_canceled,
        },
      };
    },
  };
}
