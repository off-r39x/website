// SPEC-110 §46 / §46.1: the Administrator's Announcement reads: API-ADM-CNT-009 (the list) and API-ADM-CNT-010 (one
// Announcement). A route added here must also be registered in ../routes.ts ROUTES (DEV-RLM-005), and its Browser RPC type is
// declared through @off-r39x/api-contract (DEV-API-002).
import {
  adminAnnouncementDetailSchema,
  adminAnnouncementListItemSchema,
  adminAnnouncementListQuerySchema,
  announcementRefParamSchema,
  createAdminAnnouncementsRpc,
} from "@off-r39x/api-contract";
import type { PrincipalStore, TokenVerifier } from "@off-r39x/auth";
import type { AuditWriteFailureMetrics } from "@off-r39x/observability";
import { z } from "zod";
import { type ApiEnvironment, ApiFailure } from "../failure.ts";
import { createPublicContentGuard } from "../middleware/public-content-guard.ts";
import { validateQuery } from "../middleware/query.ts";
import {
  type CursorKey,
  defineListCursor,
  listCursorBinding,
  readListCursor,
  requireListCursorKey,
} from "../pagination.ts";
import type { PrincipalRateLimitHooks } from "../rate-limit.ts";
import {
  type AnnouncementAdminStore,
  type CapabilityDenialStore,
  listAdminAnnouncements,
  readAdminAnnouncement,
} from "../services/index.ts";

// API-ADM-CNT-009: the one sort key is `published_at` to the microsecond (UTC), or null for a never published row.
const MICROSECOND_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const announcementCursor = defineListCursor({
  operationId: "API-ADM-CNT-009",
  keys: z.tuple([z.string().regex(MICROSECOND_UTC).nullable()]),
});

// The key schema above guarantees a string or null; the check narrows the type the cursor codec widens to a scalar.
function sortKeyOf(keys: readonly unknown[]): string | null {
  const [key] = keys;
  if (key !== null && typeof key !== "string") throw new ApiFailure("VALIDATION_FAILED");
  return key;
}

export interface AdminAnnouncementsRouteDependencies {
  readonly app: {
    readonly auth?: { verifier: TokenVerifier; store: PrincipalStore } | undefined;
    /** API-ADM-CNT-009 / 010. Absent => the routes fail closed (503). */
    readonly announcementAdmin?: AnnouncementAdminStore | undefined;
    /** SPEC-160 §36.3: the Audit of a Capability denial. Absent => the routes fail closed (503). */
    readonly capabilityDenials?: CapabilityDenialStore | undefined;
    /** SPEC-160 §36.3 / §42: counts a denial Audit that could not be written. Absent => not counted. */
    readonly auditWriteFailures?: AuditWriteFailureMetrics | undefined;
    /** API-ADM-CNT-009. Absent => the list fails closed (503), the first page included. */
    readonly listCursorKey?: CursorKey | undefined;
  };
  readonly principalHooks: PrincipalRateLimitHooks | undefined;
}

/**
 * SPEC-110 §46 / §46.1. Order: the dependencies and the cursor key (503), token, Principal, Email, `public_content.manage`, then
 * the query or the path reference (400) and the read. A row that does not match the response schema, and two or more Events, are
 * 500 `INTERNAL_ERROR` with no detail of the row (API-ADM-READ-004); nothing is written and no Audit Event is made for it. The
 * list answers as a whole: one refused row fails it, the look-ahead row past the page included, and every row read is checked
 * before a cursor is built.
 */
export function createAdminAnnouncementsRoutes(dependencies: AdminAnnouncementsRouteDependencies) {
  const { principalHooks } = dependencies;
  const { auth, announcementAdmin, capabilityDenials, auditWriteFailures, listCursorKey } =
    dependencies.app;
  const guard = createPublicContentGuard({
    auth,
    principalHooks,
    capabilityDenials,
    auditWriteFailures,
  });
  const storeOf = (): AnnouncementAdminStore => {
    if (!announcementAdmin) throw new ApiFailure("TEMPORARY_UNAVAILABLE");
    return announcementAdmin;
  };
  const listQuery = validateQuery(adminAnnouncementListQuerySchema);
  return createAdminAnnouncementsRpc<ApiEnvironment>({
    requestId: (c) => c.get("requestId"),
    list: {
      guard: guard("API-ADM-CNT-009", {
        ready: () => {
          storeOf();
          requireListCursorKey(listCursorKey);
        },
      }),
      query: listQuery,
      load: async (c) => {
        const query = listQuery.read(c);
        const key = requireListCursorKey(listCursorKey);
        const binding = listCursorBinding(query);
        // A rejected cursor is a 400 here, before the database: never the first page.
        const position = readListCursor(announcementCursor, key, query);
        const result = await listAdminAnnouncements(storeOf(), {
          state: query.state,
          limit: query.limit,
          after: position && {
            publishedAt: sortKeyOf(position.keys),
            announcementRef: position.publicRef,
          },
        });
        if (result.kind === "unavailable") throw new ApiFailure("DATABASE_TEMPORARY_FAILURE");
        if (result.kind === "internal") throw new ApiFailure("INTERNAL_ERROR");
        const checked = (item: unknown) => {
          const parsed = adminAnnouncementListItemSchema.safeParse(item);
          if (!parsed.success) throw new ApiFailure("INTERNAL_ERROR");
          return parsed.data;
        };
        const items = result.items.map(checked);
        // The row past the page was read too (API-ADM-READ-004 item 1): checked, never returned.
        if (result.lookahead !== null) checked(result.lookahead);
        const { next } = result;
        // An unencodable position throws: a producer defect, 500.
        const nextCursor = next
          ? announcementCursor.encode(
              key,
              { keys: [next.publishedAt], publicRef: next.announcementRef },
              binding,
            )
          : null;
        return { items, page: { next_cursor: nextCursor, has_more: nextCursor !== null } };
      },
    },
    detail: {
      guard: guard("API-ADM-CNT-010", {
        ready: () => {
          storeOf();
        },
        denialTargetRef: (c) => c.req.param("announcement_ref") ?? null,
      }),
      load: async (c) => {
        const reference = announcementRefParamSchema.safeParse(c.req.param("announcement_ref"));
        if (!reference.success) throw new ApiFailure("VALIDATION_FAILED");
        const result = await readAdminAnnouncement(storeOf(), reference.data);
        if (result.kind === "unavailable") throw new ApiFailure("DATABASE_TEMPORARY_FAILURE");
        if (result.kind === "not_found") throw new ApiFailure("RESOURCE_NOT_FOUND");
        if (result.kind === "internal") throw new ApiFailure("INTERNAL_ERROR");
        const parsed = adminAnnouncementDetailSchema.safeParse(result.data);
        if (!parsed.success) throw new ApiFailure("INTERNAL_ERROR");
        return parsed.data;
      },
    },
  });
}
