import { type Context, type Env, Hono, type MiddlewareHandler } from "hono";
import type { z } from "zod";
import { envelope } from "./envelope.ts";
import {
  type OrderStatusResponse,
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

const ORDER_DETAIL = "/api/v1/self/orders/:order_ref";

/**
 * SPEC-110 §31: the signed-in owner's Order reads. API-ORD-003 (the detail / Purchase Status) only so far; the list
 * (API-ORD-001) joins this builder when it is mounted. The server mounts this same builder (DEV-API-002).
 */
export function createSelfOrderStatusRpc<E extends Env>(dependencies: {
  requestId: (c: Context<E>) => string;
  /** API-ORD-003. No query is read. */
  detail: {
    guard: MiddlewareHandler<E>;
    load: (c: Context<E>) => Promise<OrderStatusResponse>;
  };
}) {
  return new Hono<E>().get(ORDER_DETAIL, dependencies.detail.guard, async (c: Context<E>) =>
    c.json(
      envelope(
        orderStatusResponseSchema,
        await dependencies.detail.load(c),
        dependencies.requestId(c),
      ),
    ),
  );
}
