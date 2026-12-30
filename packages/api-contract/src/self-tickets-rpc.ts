import { type Context, type Env, Hono, type MiddlewareHandler } from "hono";
import type { z } from "zod";
import { envelope } from "./envelope.ts";
import {
  type EntryTicketDetail,
  type EntryTicketList,
  entryTicketDetailResponseSchema,
  type entryTicketListQuerySchema,
  entryTicketListResponseSchema,
} from "./schemas/entry-tickets.ts";

// Only `in` is declared, as for the public queries: validateQuery stores the parsed query outside Hono's validated data.
type TicketListQueryInput = { in: { query?: z.input<typeof entryTicketListQuerySchema> } };
const TICKET_LIST = "/api/v1/self/entry-tickets";
const TICKET_DETAIL = "/api/v1/self/entry-tickets/:ticket_ref";

/**
 * SPEC-110 §33: the signed-in owner's Entry Ticket reads, API-TKT-001 (the list) and API-TKT-002 (the detail). The
 * server mounts this same builder (DEV-API-002).
 */
export function createSelfEntryTicketsRpc<E extends Env>(dependencies: {
  requestId: (c: Context<E>) => string;
  /** API-TKT-001. `query` validates `limit` and `cursor` after the guard. */
  list: {
    guard: MiddlewareHandler<E>;
    query: MiddlewareHandler<E, string, TicketListQueryInput>;
    load: (c: Context<E, typeof TICKET_LIST, TicketListQueryInput>) => Promise<EntryTicketList>;
  };
  /** API-TKT-002. No query is read. */
  detail: {
    guard: MiddlewareHandler<E>;
    load: (c: Context<E>) => Promise<EntryTicketDetail>;
  };
}) {
  return new Hono<E>()
    .get(
      TICKET_LIST,
      dependencies.list.guard,
      dependencies.list.query,
      async (c: Context<E, typeof TICKET_LIST, TicketListQueryInput>) =>
        c.json(
          envelope(
            entryTicketListResponseSchema,
            await dependencies.list.load(c),
            dependencies.requestId(c),
          ),
        ),
    )
    .get(TICKET_DETAIL, dependencies.detail.guard, async (c: Context<E>) =>
      c.json(
        envelope(
          entryTicketDetailResponseSchema,
          await dependencies.detail.load(c),
          dependencies.requestId(c),
        ),
      ),
    );
}
