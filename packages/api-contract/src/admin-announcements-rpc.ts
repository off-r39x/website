import { type Context, type Env, Hono, type MiddlewareHandler } from "hono";
import type { z } from "zod";
import { envelope } from "./envelope.ts";
import {
  type AdminAnnouncementDetail,
  type AdminAnnouncementList,
  adminAnnouncementDetailSchema,
  type adminAnnouncementListQuerySchema,
  adminAnnouncementListResponseSchema,
} from "./schemas/announcement.ts";

// Only `in` is declared, as for the other list queries: validateQuery stores the parsed query outside Hono's validated data.
type AnnouncementListQueryInput = {
  in: { query?: z.input<typeof adminAnnouncementListQuerySchema> };
};
const ANNOUNCEMENTS = "/api/v1/admin/announcements";
const ANNOUNCEMENT = "/api/v1/admin/announcements/:announcement_ref";

/**
 * SPEC-110 §46: the Administrator's Announcement reads: API-ADM-CNT-009 (the list) and API-ADM-CNT-010 (one Announcement). The
 * server mounts this same builder (DEV-API-002).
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
    );
}
