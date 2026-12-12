import { type Context, type Env, Hono, type MiddlewareHandler } from "hono";
import type { z } from "zod";
import { envelope } from "./envelope.ts";
import {
  type OrderCancelResponse,
  type orderCancelRequestSchema,
  orderCancelResponseSchema,
} from "./schemas/orders.ts";

// Only `in` is declared: validateJson stores the parsed body outside Hono's validated data (see rpc.ts).
type CancelInput = { in: { json: z.input<typeof orderCancelRequestSchema> } };
const CANCEL = "/api/v1/self/orders/:order_ref/cancel";

/**
 * SPEC-110 §30 API-ORD-002: the owner's cancellation of an Order that has not been paid. A separate builder so the
 * server can mount the route conditionally (only when a cancellation dependency exists); the server mounts this same
 * builder (DEV-API-002). `admission` is the Idempotency-Key check and Stage 3; `cancel` answers one Order item.
 */
export function createSelfOrderCancelRpc<E extends Env>(dependencies: {
  requestId: (c: Context<E>) => string;
  cancel: {
    guard: MiddlewareHandler<E>;
    body: MiddlewareHandler<E, typeof CANCEL, CancelInput>;
    admission: MiddlewareHandler<E>;
    cancel: (c: Context<E, typeof CANCEL, CancelInput>) => Promise<OrderCancelResponse>;
  };
}) {
  return new Hono<E>().post(
    CANCEL,
    dependencies.cancel.guard,
    dependencies.cancel.body,
    dependencies.cancel.admission,
    async (c: Context<E, typeof CANCEL, CancelInput>) =>
      c.json(
        envelope(
          orderCancelResponseSchema,
          await dependencies.cancel.cancel(c),
          dependencies.requestId(c),
        ),
      ),
  );
}
