import { type Context, type Env, Hono, type MiddlewareHandler } from "hono";
import type { z } from "zod";
import { envelope } from "./envelope.ts";
import {
  type OrderList,
  type OrderStatusResponse,
  type orderListQuerySchema,
  orderListResponseSchema,
  orderStatusResponseSchema,
  type PurchaseEligibilityList,
  type purchaseEligibilityRequestSchema,
  purchaseEligibilityResponseSchema,
} from "./schemas/orders.ts";

// Only `in` is declared: validateJson stores the parsed body outside Hono's validated data (see rpc.ts).
type EligibilityInput = {
  in: { json: z.input<typeof purchaseEligibilityRequestSchema> };
};
const ELIGIBILITY = "/api/v1/self/purchases/eligibility";

/**
 * SPEC-110 §28: the signed-in owner's purchase Operations. Only API-PUR-ELG-001 so far; the purchase start
 * Operations join this builder when they are mounted. The server mounts this same builder (DEV-API-002).
 */
export function createSelfOrdersRpc<E extends Env>(dependencies: {
  requestId: (c: Context<E>) => string;
  /** API-PUR-ELG-001. `body` validates the request after the guard (authenticate, then validate). */
  eligibility: {
    guard: MiddlewareHandler<E>;
    body: MiddlewareHandler<E, typeof ELIGIBILITY, EligibilityInput>;
    load: (c: Context<E>) => Promise<PurchaseEligibilityList>;
  };
}) {
  return new Hono<E>().post(
    ELIGIBILITY,
    dependencies.eligibility.guard,
    dependencies.eligibility.body,
    async (c: Context<E, typeof ELIGIBILITY, EligibilityInput>) =>
      c.json(
        envelope(
          purchaseEligibilityResponseSchema,
          await dependencies.eligibility.load(c),
          dependencies.requestId(c),
        ),
      ),
  );
}

// Only `in` is declared, as for the public queries: validateQuery stores the parsed query outside Hono's validated data.
type OrderListQueryInput = { in: { query?: z.input<typeof orderListQuerySchema> } };
const ORDER_LIST = "/api/v1/self/orders";
const ORDER_DETAIL = "/api/v1/self/orders/:order_ref";

/**
 * SPEC-110 §31: the signed-in owner's Order reads, API-ORD-003 (the detail / Purchase Status) and API-ORD-001 (the
 * list). The server mounts this same builder (DEV-API-002).
 */
export function createSelfOrderStatusRpc<E extends Env>(dependencies: {
  requestId: (c: Context<E>) => string;
  /** API-ORD-003. No query is read. */
  detail: {
    guard: MiddlewareHandler<E>;
    load: (c: Context<E>) => Promise<OrderStatusResponse>;
  };
  /** API-ORD-001. `query` validates `limit` and `cursor` after the guard. */
  list: {
    guard: MiddlewareHandler<E>;
    query: MiddlewareHandler<E, string, OrderListQueryInput>;
    load: (c: Context<E, typeof ORDER_LIST, OrderListQueryInput>) => Promise<OrderList>;
  };
}) {
  return new Hono<E>()
    .get(ORDER_DETAIL, dependencies.detail.guard, async (c: Context<E>) =>
      c.json(
        envelope(
          orderStatusResponseSchema,
          await dependencies.detail.load(c),
          dependencies.requestId(c),
        ),
      ),
    )
    .get(
      ORDER_LIST,
      dependencies.list.guard,
      dependencies.list.query,
      async (c: Context<E, typeof ORDER_LIST, OrderListQueryInput>) =>
        c.json(
          envelope(
            orderListResponseSchema,
            await dependencies.list.load(c),
            dependencies.requestId(c),
          ),
        ),
    );
}
