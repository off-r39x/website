// SPEC-110 §31 API-ORD-001 application service: the signed-in owner's Order list. No hono, ApiFailure, routes,
// middleware or pagination here (DEV-DEP-001): the route decodes and encodes the cursor and maps the result to HTTP,
// this layer passes the position only. The store is a structural port; this layer does not import db.
import { type OrderStatusResponse, orderOutcomeOf } from "@off-r39x/api-contract";
import type { ServiceResult } from "./result.ts";

export type OwnerOrderListRecord = {
  orderRef: string;
  purpose: "ENTRY_TICKET_PURCHASE" | "GOODS_PURCHASE" | "ENTRY_GOODS_PURCHASE" | "KARAOKE_PURCHASE";
  state: OrderStatusResponse["state"];
  /** Milliseconds, `YYYY-MM-DDTHH:mm:ss.sssZ`. */
  createdAt: string;
  /** Microseconds, `YYYY-MM-DDTHH:mm:ss.ffffffZ`: the position of the next page. */
  sortKey: string;
  totalAmount: string;
  currency: string;
  lines: readonly { kind: "ENTRY" | "GOODS" | "KARAOKE"; name: string; quantity: number }[];
};

/**
 * The API-ORD-001 item (SPEC-110 section 31) of an Order: the seven keys, built field by field. API-ORD-002 answers the
 * same item for the Order as it is after the cancellation (section 30 Success).
 */
export function orderListItemOf(
  order: Omit<OwnerOrderListRecord, "sortKey">,
): Record<string, unknown> {
  return {
    order_ref: order.orderRef,
    purpose: order.purpose,
    state: order.state,
    outcome: orderOutcomeOf(order.state),
    created_at: order.createdAt,
    total: { amount: order.totalAmount, currency: order.currency },
    items: order.lines.map(({ kind, name, quantity }) => ({ kind, name, quantity })),
  };
}

/** Port. Structurally satisfied by the @off-r39x/db repository, which reads `limit + 1` rows. */
export interface OwnerOrderListStore {
  listOwnerOrders(input: {
    profileRef: string;
    after: { createdAt: string; orderRef: string } | undefined;
    limit: number;
  }): Promise<
    | { kind: "listed"; orders: readonly OwnerOrderListRecord[]; hasMore: boolean }
    | { kind: "unavailable" }
  >;
}

/**
 * `profileRef` is the verified Principal's Business Profile; nothing the client sent selects the owner (DEV-API-005).
 * The result is the unvalidated item DTOs and the position after the last one (null when there is no next page); the
 * route signs the cursor and checks the response against the schema (DEV-API-003).
 */
export async function listOwnOrders(
  store: OwnerOrderListStore,
  input: {
    profileRef: string;
    after: { createdAt: string; orderRef: string } | undefined;
    limit: number;
  },
): Promise<
  ServiceResult<{ items: unknown[]; next: { createdAt: string; orderRef: string } | null }>
> {
  const result = await store.listOwnerOrders(input);
  if (result.kind === "unavailable")
    return { kind: "temporary", code: "DATABASE_TEMPORARY_FAILURE" };
  const last = result.orders.at(-1);
  return {
    kind: "success",
    status: 200,
    data: {
      items: result.orders.map(orderListItemOf),
      next: result.hasMore && last ? { createdAt: last.sortKey, orderRef: last.orderRef } : null,
    },
  };
}
