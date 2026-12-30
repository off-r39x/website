// SPEC-110 §46 API-ADM-CNT-009 to 014 and 016 application service: the Administrator's Announcement reads, create, update,
// publish, archive and restore-draft.
// No hono, ApiFailure, routes, middleware or pagination here (DEV-DEP-001): the route decodes and encodes the cursor, checks the
// response schema of the reads and maps the result to HTTP. A mutation hands the store `acceptsDetail`, the response schema the
// store asks before it commits (API-ADM-READ-004). The store is a structural port; this layer does not import db.
import { adminAnnouncementDetailSchema } from "@off-r39x/api-contract";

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

export type AdminAnnouncementClaim = {
  principalProfileRef: string;
  operationId: string;
  keyDigest: Uint8Array;
  requestDigest: Uint8Array;
};
type MutationContext = {
  claim: AdminAnnouncementClaim;
  actorProfileRef: string;
  audit: { requestId: string; operationExecutionId: string };
};
export type AdminAnnouncementCreateCommand = MutationContext & { title: string; body: string };
export type AdminAnnouncementUpdateCommand = MutationContext & {
  announcementRef: string;
  changes: { title?: string; body?: string };
  expectedUpdatedAt: string;
};
export type AdminAnnouncementPublicationCommand = MutationContext & {
  announcementRef: string;
  command: "publish" | "archive" | "restore-draft";
  expectedUpdatedAt: string;
};
type AcceptsDetail = (detail: AdminAnnouncementDetailRecord) => boolean;
type AuditWriteFailed = { status: "audit_write_failed"; failure: "temporary" | "unexpected" };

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
  createAnnouncement(
    input: AdminAnnouncementCreateCommand & { acceptsDetail: AcceptsDetail },
  ): Promise<
    | { status: "created" | "replay"; announcement: AdminAnnouncementDetailRecord }
    | {
        status:
          | "reused"
          | "state_conflict"
          | "internal"
          | "stored_value_invalid"
          | "commit_unknown"
          | "unavailable";
      }
    | AuditWriteFailed
  >;
  updateAnnouncement(
    input: AdminAnnouncementUpdateCommand & { acceptsDetail: AcceptsDetail },
  ): Promise<
    | {
        status: "updated" | "unchanged" | "replay";
        announcement: AdminAnnouncementDetailRecord;
      }
    | {
        status:
          | "reused"
          | "not_found"
          | "state_conflict"
          | "stored_value_invalid"
          | "commit_unknown"
          | "unavailable";
      }
    | AuditWriteFailed
  >;
  changeAnnouncementPublication(
    input: AdminAnnouncementPublicationCommand & { acceptsDetail: AcceptsDetail },
  ): Promise<
    | {
        status: "transitioned" | "unchanged" | "replay";
        announcement: AdminAnnouncementDetailRecord;
      }
    | {
        status:
          | "reused"
          | "not_found"
          | "state_conflict"
          | "stored_value_invalid"
          | "commit_unknown"
          | "unavailable";
      }
    | AuditWriteFailed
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

export type AdminAnnouncementMutationResult =
  /** `created` is true only for a first create (201); an update, a command and a replay are 200. */
  | { kind: "success"; created: boolean; data: unknown }
  | {
      kind:
        | "reused"
        | "not_found"
        | "state_conflict"
        | "internal"
        | "stored_value_invalid"
        | "commit_unknown"
        | "unavailable";
    }
  | { kind: "audit_write_failed"; failure: "temporary" | "unexpected" };

// SPEC-110 §41 API-ADM-READ-004: true or false only; no value is completed or changed.
const acceptsDetail: AcceptsDetail = (detail) =>
  adminAnnouncementDetailSchema.safeParse(adminAnnouncementDetailOf(detail)).success;

type StoreResult =
  | Awaited<ReturnType<AnnouncementAdminStore["createAnnouncement"]>>
  | Awaited<ReturnType<AnnouncementAdminStore["updateAnnouncement"]>>
  | Awaited<ReturnType<AnnouncementAdminStore["changeAnnouncementPublication"]>>;

function mutationResultOf(result: StoreResult): AdminAnnouncementMutationResult {
  switch (result.status) {
    case "created":
    case "updated":
    case "unchanged":
    case "transitioned":
    case "replay":
      return {
        kind: "success",
        created: result.status === "created",
        data: adminAnnouncementDetailOf(result.announcement),
      };
    case "audit_write_failed":
      return { kind: "audit_write_failed", failure: result.failure };
    default:
      return { kind: result.status };
  }
}

export async function createAdminAnnouncement(
  store: AnnouncementAdminStore,
  command: AdminAnnouncementCreateCommand,
): Promise<AdminAnnouncementMutationResult> {
  return mutationResultOf(await store.createAnnouncement({ ...command, acceptsDetail }));
}

export async function updateAdminAnnouncement(
  store: AnnouncementAdminStore,
  command: AdminAnnouncementUpdateCommand,
): Promise<AdminAnnouncementMutationResult> {
  return mutationResultOf(await store.updateAnnouncement({ ...command, acceptsDetail }));
}

export async function changeAdminAnnouncementPublication(
  store: AnnouncementAdminStore,
  command: AdminAnnouncementPublicationCommand,
): Promise<AdminAnnouncementMutationResult> {
  return mutationResultOf(await store.changeAnnouncementPublication({ ...command, acceptsDetail }));
}
