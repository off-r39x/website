import { type Context, type Env, Hono, type MiddlewareHandler } from "hono";
import type { z } from "zod";
import { envelope } from "./envelope.ts";
import { adminEventSchema, type adminEventUpdateRequestSchema } from "./schemas/event.ts";

// Only `in` is declared, as for the other bodies (validateJson stores the parsed body outside Hono's validated data).
type AdminEventUpdateInput = { in: { json: z.input<typeof adminEventUpdateRequestSchema> } };
const EVENT = "/api/v1/admin/event";

/**
 * SPEC-110 §46: the Administrator's Event Operations, API-ADM-CNT-001 (read) and API-ADM-CNT-002 (partial update). The server mounts
 * this same builder (DEV-API-002). Both answer the Event's eleven items, checked against the schema before they are sent
 * (DEV-API-003).
 */
export function createAdminEventRpc<E extends Env>(dependencies: {
  requestId: (c: Context<E>) => string;
  /** API-ADM-CNT-001. `query` accepts no parameter. */
  read: {
    guard: MiddlewareHandler<E>;
    query: MiddlewareHandler<E>;
    load: (c: Context<E, typeof EVENT>) => Promise<unknown>;
  };
  /** API-ADM-CNT-002. `admission` is Stage 3 and the Idempotency-Key, after the body. */
  update: {
    guard: MiddlewareHandler<E>;
    query: MiddlewareHandler<E>;
    body: MiddlewareHandler<E, typeof EVENT, AdminEventUpdateInput>;
    admission: MiddlewareHandler<E>;
    update: (c: Context<E, typeof EVENT, AdminEventUpdateInput>) => Promise<unknown>;
  };
}) {
  return new Hono<E>()
    .get(
      EVENT,
      dependencies.read.guard,
      dependencies.read.query,
      async (c: Context<E, typeof EVENT>) =>
        c.json(
          envelope(adminEventSchema, await dependencies.read.load(c), dependencies.requestId(c)),
        ),
    )
    .patch(
      EVENT,
      dependencies.update.guard,
      dependencies.update.query,
      dependencies.update.body,
      dependencies.update.admission,
      async (c: Context<E, typeof EVENT, AdminEventUpdateInput>) =>
        c.json(
          envelope(
            adminEventSchema,
            await dependencies.update.update(c),
            dependencies.requestId(c),
          ),
        ),
    );
}
