import { type Context, type Env, Hono, type MiddlewareHandler } from "hono";
import type { z } from "zod";
import { envelope } from "./envelope.ts";
import {
  entryOfferingDetailSchema,
  type entryOfferingListQuerySchema,
  entryOfferingListResponseSchema,
  type entryOfferingUpdateRequestSchema,
} from "./schemas/entry-offering-admin.ts";

// Only `in` is declared, as for the other list queries and bodies: validateQuery / validateJson store the parsed value outside Hono's
// validated data.
type EntryOfferingListInput = { in: { query?: z.input<typeof entryOfferingListQuerySchema> } };
type EntryOfferingUpdateInput = {
  in: { json: z.input<typeof entryOfferingUpdateRequestSchema> };
};
const ENTRY_OFFERINGS = "/api/v1/admin/entry-offerings";
const ENTRY_OFFERING = "/api/v1/admin/entry-offerings/:offering_ref";

/**
 * SPEC-110 §48.1: the Administrator's sales condition Operations. Entry Ticket Offering: API-ADM-ENT-SALES-001 (list), 002 (detail)
 * and 003 (update). The server mounts this same builder (DEV-API-002). The Karaoke and Goods sales Operations are added to this
 * builder by their own changes.
 */
export function createAdminSalesRpc<E extends Env>(dependencies: {
  requestId: (c: Context<E>) => string;
  entry: {
    /** API-ADM-ENT-SALES-001. `query` validates the filter, `limit` and `cursor` after the guard. */
    list: {
      guard: MiddlewareHandler<E>;
      query: MiddlewareHandler<E, string, EntryOfferingListInput>;
      load: (c: Context<E, typeof ENTRY_OFFERINGS, EntryOfferingListInput>) => Promise<unknown>;
    };
    /** API-ADM-ENT-SALES-002. `param` validates the path reference after the guard. */
    read: {
      guard: MiddlewareHandler<E>;
      param: MiddlewareHandler<E>;
      load: (c: Context<E, typeof ENTRY_OFFERING>) => Promise<unknown>;
    };
    /** API-ADM-ENT-SALES-003. Order: `guard`, `body`, `param`, `admission` (Stage 3 and the Idempotency-Key), then the handler. */
    update: {
      guard: MiddlewareHandler<E>;
      body: MiddlewareHandler<E, typeof ENTRY_OFFERING, EntryOfferingUpdateInput>;
      param: MiddlewareHandler<E>;
      admission: MiddlewareHandler<E>;
      update: (c: Context<E, typeof ENTRY_OFFERING, EntryOfferingUpdateInput>) => Promise<unknown>;
    };
  };
}) {
  const { entry } = dependencies;
  return new Hono<E>()
    .get(
      ENTRY_OFFERINGS,
      entry.list.guard,
      entry.list.query,
      async (c: Context<E, typeof ENTRY_OFFERINGS, EntryOfferingListInput>) =>
        c.json(
          envelope(
            entryOfferingListResponseSchema,
            await entry.list.load(c),
            dependencies.requestId(c),
          ),
        ),
    )
    .get(
      ENTRY_OFFERING,
      entry.read.guard,
      entry.read.param,
      async (c: Context<E, typeof ENTRY_OFFERING>) =>
        c.json(
          envelope(entryOfferingDetailSchema, await entry.read.load(c), dependencies.requestId(c)),
        ),
    )
    .patch(
      ENTRY_OFFERING,
      entry.update.guard,
      entry.update.body,
      entry.update.param,
      entry.update.admission,
      async (c: Context<E, typeof ENTRY_OFFERING, EntryOfferingUpdateInput>) =>
        c.json(
          envelope(
            entryOfferingDetailSchema,
            await entry.update.update(c),
            dependencies.requestId(c),
          ),
        ),
    );
}
