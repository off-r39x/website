import { type Context, type Env, Hono, type MiddlewareHandler } from "hono";
import type { z } from "zod";
import { envelope } from "./envelope.ts";
import {
  type AdminFaqDetail,
  type AdminFaqList,
  adminFaqDetailSchema,
  adminFaqListResponseSchema,
  type faqListQuerySchema,
} from "./schemas/faq-admin.ts";

// Only `in` is declared, as for the other list queries: validateQuery stores the parsed query outside Hono's validated data.
type FaqListQueryInput = { in: { query?: z.input<typeof faqListQuerySchema> } };
const FAQS = "/api/v1/admin/faqs";
const FAQ = "/api/v1/admin/faqs/:faq_ref";

/**
 * SPEC-110 §46: the Administrator's FAQ Operations, so far the reads API-ADM-CNT-003 (the list) and API-ADM-CNT-004 (the
 * detail). The server mounts this same builder (DEV-API-002).
 */
export function createAdminFaqsRpc<E extends Env>(dependencies: {
  requestId: (c: Context<E>) => string;
  /** API-ADM-CNT-003. `query` validates `state`, `limit` and `cursor` after the guard. */
  list: {
    guard: MiddlewareHandler<E>;
    query: MiddlewareHandler<E, string, FaqListQueryInput>;
    load: (c: Context<E, typeof FAQS, FaqListQueryInput>) => Promise<AdminFaqList>;
  };
  /** API-ADM-CNT-004. The path parameter is validated by the loader (faqRefParamSchema). */
  detail: {
    guard: MiddlewareHandler<E>;
    load: (c: Context<E>) => Promise<AdminFaqDetail>;
  };
}) {
  return new Hono<E>()
    .get(
      FAQS,
      dependencies.list.guard,
      dependencies.list.query,
      async (c: Context<E, typeof FAQS, FaqListQueryInput>) =>
        c.json(
          envelope(
            adminFaqListResponseSchema,
            await dependencies.list.load(c),
            dependencies.requestId(c),
          ),
        ),
    )
    .get(FAQ, dependencies.detail.guard, async (c: Context<E>) =>
      c.json(
        envelope(
          adminFaqDetailSchema,
          await dependencies.detail.load(c),
          dependencies.requestId(c),
        ),
      ),
    );
}
