// SPEC-110 §31 API-ORD-003 (UCR-110-019) application service: the signed-in owner's Order detail / Purchase Status.
// No hono, ApiFailure, routes or middleware here (DEV-DEP-001): the route maps the result to HTTP. The store is a
// structural port; this layer does not import db.
import { type OrderStatusResponse, orderOutcomeOf } from "@off-r39x/api-contract";
import { notificationSummaryOf } from "@off-r39x/application";
import type { ServiceResult } from "./result.ts";

/**
 * Q14(c): a stored Receipt URL is shown only when it parses as a WHATWG URL whose protocol is `https:`; nothing else is
 * judged (no host list, no query or fragment rule: a Stripe receipt URL may carry a query). The response schema applies
 * the same condition, so a URL refused here is `receipt: null`, never a 500.
 */
function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

export type OwnerOrderRecord = {
  orderRef: string;
  purpose: "ENTRY_TICKET_PURCHASE" | "GOODS_PURCHASE" | "ENTRY_GOODS_PURCHASE" | "KARAOKE_PURCHASE";
  state: OrderStatusResponse["state"];
  createdAt: string;
  totalAmount: string;
  currency: string;
  lines: readonly {
    lineNo: number;
    kind: "ENTRY" | "GOODS" | "KARAOKE";
    targetRef: string;
    name: string;
    quantity: number;
    unitAmount: string;
    lineTotalAmount: string;
    slot: { usageStart: string; usageEnd: string } | null;
  }[];
  entryTicketRefs: readonly string[];
  goodsItemRefs: readonly string[];
  receiptUrl: string | null;
  reservationRef: string | null;
};

/** Port. Structurally satisfied by the @off-r39x/db repository. */
export interface OwnerOrderReadStore {
  readOwnerOrder(input: { profileRef: string; orderRef: string }): Promise<
    | {
        kind: "found";
        order: OwnerOrderRecord;
        notifications:
          | {
              kind: "read";
              rows: readonly { type: string; state: string }[];
              reservationCanceled: boolean;
            }
          | { kind: "failed" };
      }
    | { kind: "not_found" }
    | { kind: "unavailable" }
  >;
}

/**
 * `profileRef` is the verified Principal's Business Profile; nothing the client sent selects the owner (DEV-API-005).
 * Another Profile's Order and a missing one are the same `RESOURCE_NOT_FOUND`. The result is the unvalidated DTO; the
 * route checks it against the response schema (DEV-API-003).
 */
export async function readOwnOrderStatus(
  store: OwnerOrderReadStore,
  input: { profileRef: string; orderRef: string },
): Promise<ServiceResult<unknown>> {
  const result = await store.readOwnerOrder(input);
  if (result.kind === "not_found") return { kind: "rejected", code: "RESOURCE_NOT_FOUND" };
  if (result.kind === "unavailable")
    return { kind: "temporary", code: "DATABASE_TEMPORARY_FAILURE" };
  const { order } = result;
  const confirmed = order.state === "CONFIRMED";
  const money = (amount: string) => ({ amount, currency: order.currency });
  return {
    kind: "success",
    status: 200,
    data: {
      order_ref: order.orderRef,
      purpose: order.purpose,
      state: order.state,
      outcome: orderOutcomeOf(order.state),
      created_at: order.createdAt,
      total: money(order.totalAmount),
      items: order.lines.map((line) => ({
        line_no: line.lineNo,
        kind: line.kind,
        target_ref: line.targetRef,
        name: line.name,
        quantity: line.quantity,
        unit_price: money(line.unitAmount),
        subtotal: money(line.lineTotalAmount),
        // A line field, shown whatever the State (SPEC-110 §31); the schema ties it to kind KARAOKE.
        slot:
          line.slot === null
            ? null
            : { usage_start: line.slot.usageStart, usage_end: line.slot.usageEnd },
      })),
      notification_summary:
        result.notifications.kind === "failed"
          ? null
          : {
              status: notificationSummaryOf({
                purpose: order.purpose,
                confirmed,
                reservationCanceled: result.notifications.reservationCanceled,
                requests: result.notifications.rows,
              }),
            },
      // Only a CONFIRMED Order shows a Receipt and its entitlements (BR-ORD-004); a URL that is not https is not shown (Q14(c)).
      receipt:
        confirmed && order.receiptUrl !== null && isHttpsUrl(order.receiptUrl)
          ? { url: order.receiptUrl }
          : null,
      entitlements: confirmed
        ? {
            entry_ticket_refs: [...order.entryTicketRefs],
            // §31: the Reservation of a KARAOKE_PURCHASE only; the Order's other Purposes show null.
            reservation_ref: order.purpose === "KARAOKE_PURCHASE" ? order.reservationRef : null,
            goods_item_refs: [...order.goodsItemRefs],
          }
        : { entry_ticket_refs: [], reservation_ref: null, goods_item_refs: [] },
    },
  };
}
