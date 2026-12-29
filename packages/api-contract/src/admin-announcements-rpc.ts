import { type Context, type Env, Hono, type MiddlewareHandler } from "hono";
import type { z } from "zod";
import { envelope } from "./envelope.ts";
import {
  type AdminAnnouncementDetail,
  type AdminAnnouncementList,
  type adminAnnouncementCreateRequestSchema,
  adminAnnouncementDetailSchema,
  type adminAnnouncementListQuerySchema,
  adminAnnouncementListResponseSchema,
  type adminAnnouncementUpdateRequestSchema,
} from "./schemas/announcement.ts";

// Only `in` is declared, as for the other list queries: validateQuery stores the parsed query outside Hono's validated data.
type AnnouncementListQueryInput = {
  in: { query?: z.input<typeof adminAnnouncementListQuerySchema> };
};
// Only `in` is declared, as for the other bodies (validateJson stores the parsed body outside Hono's validated data).
type AnnouncementCreateInput = {
  in: { json: z.input<typeof adminAnnouncementCreateRequestSchema> };
};
type AnnouncementUpdateInput = {
  in: { json: z.input<typeof adminAnnouncementUpdateRequestSchema> };
};
const ANNOUNCEMENTS = "/api/v1/admin/announcements";
const ANNOUNCEMENT = "/api/v1/admin/announcements/:announcement_ref";

/**
 * SPEC-110 §46: the Administrator's Announcement Operations: API-ADM-CNT-009 (the list), API-ADM-CNT-010 (one Announcement),
 * API-ADM-CNT-011 (create) and API-ADM-CNT-012 (update). The server mounts this same builder (DEV-API-002). Each mutation takes
 * `guard`, the request check (`body`, and `param` for the update), `admission` (Stage 3 and the Idempotency-Key) and then the
 * handler.
 */
export function createAdminAnnouncementsRpc<E extends Env>(dependencies: {
  requestId: (c: Context<E>) => string;
  /** API-ADM-CNT-009. `query` validates `state`, `limit` and `cursor` after the guard. */
  list: {
    guard: MiddlewareHandler<E>;
    query: MiddlewareHandler<E, string, AnnouncementListQueryInput>;
    load: (
      c: Context<E, typeof ANNOUNCEMENTS, AnnouncementListQueryInput>,
    ) => Promise<AdminAnnouncementList>;
  };
  /** API-ADM-CNT-010. */
  detail: {
    guard: MiddlewareHandler<E>;
    load: (c: Context<E, typeof ANNOUNCEMENT>) => Promise<AdminAnnouncementDetail>;
  };
  /** API-ADM-CNT-011. `create` reports whether the Announcement was created (201) or is a replay (200). */
  create: {
    guard: MiddlewareHandler<E>;
    body: MiddlewareHandler<E, typeof ANNOUNCEMENTS, AnnouncementCreateInput>;
    admission: MiddlewareHandler<E>;
    create: (
      c: Context<E, typeof ANNOUNCEMENTS, AnnouncementCreateInput>,
    ) => Promise<{ created: boolean; data: AdminAnnouncementDetail }>;
  };
  /** API-ADM-CNT-012. `param` validates the path reference after the body. */
  update: {
    guard: MiddlewareHandler<E>;
    body: MiddlewareHandler<E, typeof ANNOUNCEMENT, AnnouncementUpdateInput>;
    param: MiddlewareHandler<E>;
    admission: MiddlewareHandler<E>;
    update: (
      c: Context<E, typeof ANNOUNCEMENT, AnnouncementUpdateInput>,
    ) => Promise<AdminAnnouncementDetail>;
  };
}) {
  return new Hono<E>()
    .get(
      ANNOUNCEMENTS,
      dependencies.list.guard,
      dependencies.list.query,
      async (c: Context<E, typeof ANNOUNCEMENTS, AnnouncementListQueryInput>) =>
        c.json(
          envelope(
            adminAnnouncementListResponseSchema,
            await dependencies.list.load(c),
            dependencies.requestId(c),
          ),
        ),
    )
    .get(ANNOUNCEMENT, dependencies.detail.guard, async (c: Context<E, typeof ANNOUNCEMENT>) =>
      c.json(
        envelope(
          adminAnnouncementDetailSchema,
          await dependencies.detail.load(c),
          dependencies.requestId(c),
        ),
      ),
    )
    .post(
      ANNOUNCEMENTS,
      dependencies.create.guard,
      dependencies.create.body,
      dependencies.create.admission,
      async (c: Context<E, typeof ANNOUNCEMENTS, AnnouncementCreateInput>) => {
        const result = await dependencies.create.create(c);
        return c.json(
          envelope(adminAnnouncementDetailSchema, result.data, dependencies.requestId(c)),
          result.created ? 201 : 200,
        );
      },
    )
    .patch(
      ANNOUNCEMENT,
      dependencies.update.guard,
      dependencies.update.body,
      dependencies.update.param,
      dependencies.update.admission,
      async (c: Context<E, typeof ANNOUNCEMENT, AnnouncementUpdateInput>) =>
        c.json(
          envelope(
            adminAnnouncementDetailSchema,
            await dependencies.update.update(c),
            dependencies.requestId(c),
          ),
        ),
    );
}
