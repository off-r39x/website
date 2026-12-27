import { type Context, type Env, Hono, type MiddlewareHandler } from "hono";
import type { z } from "zod";
import { envelope } from "./envelope.ts";
import {
  type CheckoutResponse,
  type checkoutRequestSchema,
  checkoutResponseSchema,
} from "./schemas/orders.ts";

// Only `in` is declared: validateJson stores the parsed body outside Hono's validated data (see rpc.ts).
type CheckoutInput = { in: { json: z.input<typeof checkoutRequestSchema> } };
const CHECKOUT = "/api/v1/self/orders/:order_ref/checkout";

/**
 * SPEC-110 §29 API-CHK-001: starts or resumes the Checkout of the owner's Order. A separate builder so the server can mount the
 * route conditionally (only with a purchase start dependency); the server mounts this same builder (DEV-API-002). `admission` is the
 * owner-safe lookup, the Idempotency-Key check and Stage 3; `checkout` answers the Checkout of the Order.
 */
export function createSelfCheckoutRpc<E extends Env>(dependencies: {
  requestId: (c: Context<E>) => string;
  checkout: {
    guard: MiddlewareHandler<E>;
    body: MiddlewareHandler<E, typeof CHECKOUT, CheckoutInput>;
    admission: MiddlewareHandler<E>;
    start: (c: Context<E, typeof CHECKOUT, CheckoutInput>) => Promise<CheckoutResponse>;
  };
}) {
  return new Hono<E>().post(
    CHECKOUT,
    dependencies.checkout.guard,
    dependencies.checkout.body,
    dependencies.checkout.admission,
    async (c: Context<E, typeof CHECKOUT, CheckoutInput>) =>
      c.json(
        envelope(
          checkoutResponseSchema,
          await dependencies.checkout.start(c),
          dependencies.requestId(c),
        ),
      ),
  );
}
