import { type Context, type Env, Hono, type MiddlewareHandler } from "hono";
import type { z } from "zod";
import { envelope } from "./envelope.ts";
import type { publicationCommandRequestSchema } from "./schemas/admin-content-common.ts";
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
type AnnouncementCommandInput = {
  in: { json: z.input<typeof publicationCommandRequestSchema> };
};
const ANNOUNCEMENTS = "/api/v1/admin/announcements";
const ANNOUNCEMENT = "/api/v1/admin/announcements/:announcement_ref";
const PUBLISH = "/api/v1/admin/announcements/:announcement_ref/publish";
const ARCHIVE = "/api/v1/admin/announcements/:announcement_ref/archive";
const RESTORE_DRAFT = "/api/v1/admin/announcements/:announcement_ref/restore-draft";

/** One command POST: the chain of an update, with the body `{ expected_updated_at }`. */
type AnnouncementCommandRoute<E extends Env, P extends string> = {
  guard: MiddlewareHandler<E>;
  body: MiddlewareHandler<E, P, AnnouncementCommandInput>;
  param: MiddlewareHandler<E>;
  admission: MiddlewareHandler<E>;
  command: (c: Context<E, P, AnnouncementCommandInput>) => Promise<AdminAnnouncementDetail>;
};

/**
 * SPEC-110 §46: the Administrator's Announcement Operations: API-ADM-CNT-009 (the list), API-ADM-CNT-010 (one Announcement),
 * API-ADM-CNT-011 (create), API-ADM-CNT-012 (update), API-ADM-CNT-013 (publish), API-ADM-CNT-014 (archive) and
 * API-ADM-CNT-016 (restore-draft). The server mounts this same builder (DEV-API-002). Each mutation takes `guard`, the request
 * check (`body`, and `param` where the path names a row), `admission` (Stage 3 and the Idempotency-Key) and then the handler.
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
  /** API-ADM-CNT-013. */
  publish: AnnouncementCommandRoute<E, typeof PUBLISH>;
  /** API-ADM-CNT-014. */
  archive: AnnouncementCommandRoute<E, typeof ARCHIVE>;
  /** API-ADM-CNT-016. */
  restoreDraft: AnnouncementCommandRoute<E, typeof RESTORE_DRAFT>;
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
    )
    .post(
      PUBLISH,
      dependencies.publish.guard,
      dependencies.publish.body,
      dependencies.publish.param,
      dependencies.publish.admission,
      async (c: Context<E, typeof PUBLISH, AnnouncementCommandInput>) =>
        c.json(
          envelope(
            adminAnnouncementDetailSchema,
            await dependencies.publish.command(c),
            dependencies.requestId(c),
          ),
        ),
    )
    .post(
      ARCHIVE,
      dependencies.archive.guard,
      dependencies.archive.body,
      dependencies.archive.param,
      dependencies.archive.admission,
      async (c: Context<E, typeof ARCHIVE, AnnouncementCommandInput>) =>
        c.json(
          envelope(
            adminAnnouncementDetailSchema,
            await dependencies.archive.command(c),
            dependencies.requestId(c),
          ),
        ),
    )
    .post(
      RESTORE_DRAFT,
      dependencies.restoreDraft.guard,
      dependencies.restoreDraft.body,
      dependencies.restoreDraft.param,
      dependencies.restoreDraft.admission,
      async (c: Context<E, typeof RESTORE_DRAFT, AnnouncementCommandInput>) =>
        c.json(
          envelope(
            adminAnnouncementDetailSchema,
            await dependencies.restoreDraft.command(c),
            dependencies.requestId(c),
          ),
        ),
    );
}
