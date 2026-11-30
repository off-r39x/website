import { type Context, type Env, Hono, type MiddlewareHandler } from "hono";
import type { z } from "zod";
import { envelope } from "./envelope.ts";
import {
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
