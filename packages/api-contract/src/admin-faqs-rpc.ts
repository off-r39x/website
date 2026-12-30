import { type Context, type Env, Hono, type MiddlewareHandler } from "hono";
import type { z } from "zod";
import { envelope } from "./envelope.ts";
import type { publicationCommandRequestSchema } from "./schemas/admin-content-common.ts";
import {
  type AdminFaqDetail,
  type AdminFaqList,
  type adminFaqCreateRequestSchema,
  adminFaqDetailSchema,
  adminFaqListResponseSchema,
  type adminFaqUpdateRequestSchema,
  type faqListQuerySchema,
} from "./schemas/faq-admin.ts";

// Only `in` is declared, as for the other list queries: validateQuery stores the parsed query outside Hono's validated data.
type FaqListQueryInput = { in: { query?: z.input<typeof faqListQuerySchema> } };
// Only `in` is declared, as for the other bodies (validateJson stores the parsed body outside Hono's validated data).
type FaqCreateInput = { in: { json: z.input<typeof adminFaqCreateRequestSchema> } };
type FaqUpdateInput = { in: { json: z.input<typeof adminFaqUpdateRequestSchema> } };
type FaqCommandInput = { in: { json: z.input<typeof publicationCommandRequestSchema> } };
const FAQS = "/api/v1/admin/faqs";
const FAQ = "/api/v1/admin/faqs/:faq_ref";
const FAQ_PUBLISH = "/api/v1/admin/faqs/:faq_ref/publish";
const FAQ_ARCHIVE = "/api/v1/admin/faqs/:faq_ref/archive";
const FAQ_RESTORE_DRAFT = "/api/v1/admin/faqs/:faq_ref/restore-draft";

/** One command POST: the chain of an update, with the body `{ expected_updated_at }`. */
type FaqCommandRoute<E extends Env, P extends string> = {
  guard: MiddlewareHandler<E>;
  body: MiddlewareHandler<E, P, FaqCommandInput>;
  param: MiddlewareHandler<E>;
  admission: MiddlewareHandler<E>;
  command: (c: Context<E, P, FaqCommandInput>) => Promise<AdminFaqDetail>;
};

/**
 * SPEC-110 §46: the Administrator's FAQ Operations: API-ADM-CNT-003 (the list), API-ADM-CNT-004 (the detail),
 * API-ADM-CNT-005 (create), API-ADM-CNT-006 (update), API-ADM-CNT-007 (publish), API-ADM-CNT-008 (archive) and
 * API-ADM-CNT-015 (restore-draft). The server mounts this same builder (DEV-API-002). Each mutation takes `guard`, the request
 * check (`body`, and `param` where the path names a row), `admission` (Stage 3 and the Idempotency-Key) and then the handler.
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
  /** API-ADM-CNT-005. `create` reports whether the FAQ was created (201) or is a replay (200). */
  create: {
    guard: MiddlewareHandler<E>;
    body: MiddlewareHandler<E, typeof FAQS, FaqCreateInput>;
    admission: MiddlewareHandler<E>;
    create: (
      c: Context<E, typeof FAQS, FaqCreateInput>,
    ) => Promise<{ created: boolean; data: AdminFaqDetail }>;
  };
  /** API-ADM-CNT-006. `param` validates the path reference after the body. */
  update: {
    guard: MiddlewareHandler<E>;
    body: MiddlewareHandler<E, typeof FAQ, FaqUpdateInput>;
    param: MiddlewareHandler<E>;
    admission: MiddlewareHandler<E>;
    update: (c: Context<E, typeof FAQ, FaqUpdateInput>) => Promise<AdminFaqDetail>;
  };
  /** API-ADM-CNT-007. */
  publish: FaqCommandRoute<E, typeof FAQ_PUBLISH>;
  /** API-ADM-CNT-008. */
  archive: FaqCommandRoute<E, typeof FAQ_ARCHIVE>;
  /** API-ADM-CNT-015. */
  restoreDraft: FaqCommandRoute<E, typeof FAQ_RESTORE_DRAFT>;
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
    )
    .post(
      FAQS,
      dependencies.create.guard,
      dependencies.create.body,
      dependencies.create.admission,
      async (c: Context<E, typeof FAQS, FaqCreateInput>) => {
        const result = await dependencies.create.create(c);
        return c.json(
          envelope(adminFaqDetailSchema, result.data, dependencies.requestId(c)),
          result.created ? 201 : 200,
        );
      },
    )
    .patch(
      FAQ,
      dependencies.update.guard,
      dependencies.update.body,
      dependencies.update.param,
      dependencies.update.admission,
      async (c: Context<E, typeof FAQ, FaqUpdateInput>) =>
        c.json(
          envelope(
            adminFaqDetailSchema,
            await dependencies.update.update(c),
            dependencies.requestId(c),
          ),
        ),
    )
    .post(
      FAQ_PUBLISH,
      dependencies.publish.guard,
      dependencies.publish.body,
      dependencies.publish.param,
      dependencies.publish.admission,
      async (c: Context<E, typeof FAQ_PUBLISH, FaqCommandInput>) =>
        c.json(
          envelope(
            adminFaqDetailSchema,
            await dependencies.publish.command(c),
            dependencies.requestId(c),
          ),
        ),
    )
    .post(
      FAQ_ARCHIVE,
      dependencies.archive.guard,
      dependencies.archive.body,
      dependencies.archive.param,
      dependencies.archive.admission,
      async (c: Context<E, typeof FAQ_ARCHIVE, FaqCommandInput>) =>
        c.json(
          envelope(
            adminFaqDetailSchema,
            await dependencies.archive.command(c),
            dependencies.requestId(c),
          ),
        ),
    )
    .post(
      FAQ_RESTORE_DRAFT,
      dependencies.restoreDraft.guard,
      dependencies.restoreDraft.body,
      dependencies.restoreDraft.param,
      dependencies.restoreDraft.admission,
      async (c: Context<E, typeof FAQ_RESTORE_DRAFT, FaqCommandInput>) =>
        c.json(
          envelope(
            adminFaqDetailSchema,
            await dependencies.restoreDraft.command(c),
            dependencies.requestId(c),
          ),
        ),
    );
}
