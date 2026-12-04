import { type Context, type Env, Hono, type MiddlewareHandler } from "hono";
import type { z } from "zod";
import { envelope } from "./envelope.ts";
import {
  type CartPurchaseStart,
  type cartPurchaseRequestSchema,
  cartPurchaseResponseSchema,
  type EntryPurchaseStart,
  type entryPurchaseRequestSchema,
  entryPurchaseResponseSchema,
} from "./schemas/orders.ts";

// Only `in` is declared: validateJson stores the parsed body outside Hono's validated data (see rpc.ts).
type EntryInput = { in: { json: z.input<typeof entryPurchaseRequestSchema> } };
const ENTRY = "/api/v1/self/purchases/entry";

/**
 * SPEC-110 API-PUR-ENTRY-001: the Entry purchase start. A separate builder so the server can mount the route
 * conditionally (only when a purchase start dependency exists); the server mounts this same builder (DEV-API-002).
 * `admission` is the idempotency header check plus the purchase start pre-check and Stage 3; `start` reports whether
 * the Order was created (201) or found (200).
 */
export function createSelfPurchaseStartRpc<E extends Env>(dependencies: {
  requestId: (c: Context<E>) => string;
  entry: {
    guard: MiddlewareHandler<E>;
    body: MiddlewareHandler<E, typeof ENTRY, EntryInput>;
    admission: MiddlewareHandler<E>;
    start: (
      c: Context<E, typeof ENTRY, EntryInput>,
    ) => Promise<{ created: boolean; data: EntryPurchaseStart }>;
  };
}) {
  return new Hono<E>().post(
    ENTRY,
    dependencies.entry.guard,
    dependencies.entry.body,
    dependencies.entry.admission,
    async (c: Context<E, typeof ENTRY, EntryInput>) => {
      const result = await dependencies.entry.start(c);
      return c.json(
        envelope(entryPurchaseResponseSchema, result.data, dependencies.requestId(c)),
        result.created ? 201 : 200,
      );
    },
  );
}

type CartInput = { in: { json: z.input<typeof cartPurchaseRequestSchema> } };
const CART = "/api/v1/self/purchases/cart";

/**
 * SPEC-110 API-PUR-CART-001: the Cart purchase start. A separate builder from the Entry one so that each route is
 * mounted conditionally and the Entry builder is unchanged (DEV-API-002).
 */
export function createSelfCartPurchaseRpc<E extends Env>(dependencies: {
  requestId: (c: Context<E>) => string;
  cart: {
    guard: MiddlewareHandler<E>;
    body: MiddlewareHandler<E, typeof CART, CartInput>;
    admission: MiddlewareHandler<E>;
    start: (
      c: Context<E, typeof CART, CartInput>,
    ) => Promise<{ created: boolean; data: CartPurchaseStart }>;
  };
}) {
  return new Hono<E>().post(
    CART,
    dependencies.cart.guard,
    dependencies.cart.body,
    dependencies.cart.admission,
    async (c: Context<E, typeof CART, CartInput>) => {
      const result = await dependencies.cart.start(c);
      return c.json(
        envelope(cartPurchaseResponseSchema, result.data, dependencies.requestId(c)),
        result.created ? 201 : 200,
      );
    },
  );
}
