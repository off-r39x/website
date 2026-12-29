// SPEC-110 §46 API-ADM-CNT-009 / 010 application service: the Administrator's Announcement reads. No hono, ApiFailure, routes,
// middleware or pagination here (DEV-DEP-001): the route decodes and encodes the cursor, checks the response schema and maps the
// result to HTTP. The store is a structural port; this layer does not import db.

export type AdminAnnouncementState = "DRAFT" | "PUBLISHED" | "ARCHIVED";

export type AdminAnnouncementRecord = {
  announcementRef: string;
  title: string;
  state: AdminAnnouncementState;
  /** Milliseconds, `YYYY-MM-DDTHH:mm:ss.sssZ`, or null when never published. */
  publishedAt: string | null;
  updatedAt: string;
};
export type AdminAnnouncementListRecord = AdminAnnouncementRecord & {
  /** Microseconds, or null: the position of the next page. */
  sortKey: string | null;
};
export type AdminAnnouncementDetailRecord = AdminAnnouncementRecord & { body: string };

export type AdminAnnouncementPosition = { publishedAt: string | null; announcementRef: string };
export type AdminAnnouncementListInput = {
  state?: AdminAnnouncementState | undefined;
  limit: number;
  after?: AdminAnnouncementPosition | undefined;
};

/** Port. Structurally satisfied by the @off-r39x/db repository, which reads `limit + 1` rows. */
export interface AnnouncementAdminStore {
  listAnnouncements(input: AdminAnnouncementListInput): Promise<
    | {
        kind: "listed";
        announcements: readonly AdminAnnouncementListRecord[];
        hasMore: boolean;
        /** The `limit + 1`th row read, or null: not part of the page. */
        lookahead: AdminAnnouncementListRecord | null;
      }
    | { kind: "internal" }
    | { kind: "unavailable" }
  >;
  getAnnouncement(
    announcementRef: string,
  ): Promise<
    | { kind: "found"; announcement: AdminAnnouncementDetailRecord }
    | { kind: "not_found" }
    | { kind: "internal" }
    | { kind: "unavailable" }
  >;
}

/** The list item (SPEC-110 §46): the five keys, built field by field. */
export function adminAnnouncementItemOf(row: AdminAnnouncementRecord): Record<string, unknown> {
  return {
    announcement_ref: row.announcementRef,
    title: row.title,
    state: row.state,
    published_at: row.publishedAt,
    updated_at: row.updatedAt,
  };
}
/** The detail (SPEC-110 §46): the item and the body. */
export function adminAnnouncementDetailOf(
  row: AdminAnnouncementDetailRecord,
): Record<string, unknown> {
  return { ...adminAnnouncementItemOf(row), body: row.body };
}

/**
 * `internal` is two or more Events (API-ADM-READ-004 item 2). The items are unchecked DTOs: the route checks each against the
 * response schema before it encodes `next`, the position after the last item (null when there is no next page). `lookahead`,
 * the unchecked DTO of the row read past the page (or null), is for that check only and is not part of the response.
 */
export async function listAdminAnnouncements(
  store: AnnouncementAdminStore,
  input: AdminAnnouncementListInput,
): Promise<
  | {
      kind: "listed";
      items: unknown[];
      lookahead: unknown | null;
      next: AdminAnnouncementPosition | null;
    }
  | { kind: "internal" }
  | { kind: "unavailable" }
> {
  const result = await store.listAnnouncements(input);
  if (result.kind !== "listed") return result;
  const last = result.announcements.at(-1);
  return {
    kind: "listed",
    items: result.announcements.map(adminAnnouncementItemOf),
    lookahead: result.lookahead === null ? null : adminAnnouncementItemOf(result.lookahead),
    next:
      result.hasMore && last
        ? { publishedAt: last.sortKey, announcementRef: last.announcementRef }
        : null,
  };
}

export async function readAdminAnnouncement(
  store: AnnouncementAdminStore,
  announcementRef: string,
): Promise<
  | { kind: "found"; data: unknown }
  | { kind: "not_found" }
  | { kind: "internal" }
  | { kind: "unavailable" }
> {
  const result = await store.getAnnouncement(announcementRef);
  if (result.kind !== "found") return result;
  return { kind: "found", data: adminAnnouncementDetailOf(result.announcement) };
}
