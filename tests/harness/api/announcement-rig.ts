// Test double and rig for API-ADM-CNT-009 / 010 (PR-L2-5c-1, SPEC-110 §46, §46.1, §48.3.10, §12, §41 API-ADM-READ-004). Test only: a
// recording Announcement administration store and a createApp rig built on the owner Order rig
// (tests/harness/api/owner-order-detail.ts), with the recording Capability denial store of PR-L2-5-0. Synthetic data only;
// nothing here is reachable from production code.
//
// The store contract below is declared by PR-L2-5c-1 C1 from the plan's repository section (C3: `listAnnouncements({state?,
// limit, after?})` and `getAnnouncement(ref)` of `createAnnouncementAdminRepository`): the plan names the functions and the
// input, this file names the fields (camelCase, as the other repositories do). The port is declared here, not imported,
// because the production type does not exist before C3 / C4. The result shapes ({ kind: "listed" | "found" | "not_found" |
// "internal" | "unavailable" }) and the app dependency name (`announcementAdmin`, plan C4) are the ones C3 / C4 follow (the DB
// tests go through HTTP and depend only on the repository factory and the dependency name).
//
// The mutation half of the store is added by PR-L2-5c-2 and PR-L2-5c-3.

import type { PrincipalRecord } from "../../../packages/auth/src/index.ts";
import {
  type CapabilityDenialMode,
  createRecordingCapabilityDenialStore,
  type RecordingCapabilityDenialStore,
} from "./capability-denial-store.ts";
import {
  API,
  bearer,
  GOOD,
  LIST_KEY,
  type OwnerOrderRig,
  ownerOrderRig,
  PROFILE_REF,
  ref,
} from "./owner-order-detail.ts";
import { type RolePrincipalKind, rolePrincipal } from "./role-assignment-rig.ts";

export type { CapabilityDenialMode, RecordingCapabilityDenialStore, RolePrincipalKind };
export {
  API,
  bearer,
  createRecordingCapabilityDenialStore,
  GOOD,
  LIST_KEY,
  PROFILE_REF,
  ref,
  rolePrincipal,
};

/** API-ADM-CNT-009 (the collection) and API-ADM-CNT-010 (one Announcement), SPEC-110 §46. */
export const ANNOUNCEMENT_PATH = "/api/v1/admin/announcements";
export const ANNOUNCEMENT_DETAIL_ROUTE = "/api/v1/admin/announcements/:announcement_ref";
export const announcementListPath = (query = ""): string => `${ANNOUNCEMENT_PATH}${query}`;
export const announcementPath = (announcementRef: string, query = ""): string =>
  `${ANNOUNCEMENT_PATH}/${announcementRef}${query}`;

export type AnnouncementState = "DRAFT" | "PUBLISHED" | "ARCHIVED";

/** An Announcement as `getAnnouncement` returns it. Times are wire instants (milliseconds, UTC, `...Z`; SPEC-110 §10). */
export interface AnnouncementRowLike {
  announcementRef: string;
  title: string;
  body: string;
  state: AnnouncementState;
  /** null until the Announcement was published once. */
  publishedAt: string | null;
  updatedAt: string;
}
/**
 * A row of `listAnnouncements`: the sort key is `published_at` to the microsecond (`...ffffffZ`) or null, which the cursor
 * carries. The body is not part of a list row; the double hands it over anyway, so that a case proves the item never shows it.
 */
export interface AnnouncementListRowLike extends AnnouncementRowLike {
  sortKey: string | null;
}
export interface AnnouncementPositionLike {
  /** The sort key of the last row of the previous page. */
  publishedAt: string | null;
  announcementRef: string;
}
export interface AnnouncementListInputLike {
  state?: AnnouncementState | undefined;
  limit: number;
  after?: AnnouncementPositionLike | undefined;
}
export type AnnouncementListLike =
  | {
      kind: "listed";
      announcements: AnnouncementListRowLike[];
      hasMore: boolean;
      /** The `limit + 1`th row read, or null. */
      lookahead: AnnouncementListRowLike | null;
    }
  /** Two or more Events: the Operation has no scope (API-ADM-READ-004 2: 500, never a guess). */
  | { kind: "internal" }
  | { kind: "unavailable" };
/** What `setList` takes: `lookahead` may be left out, and is then null. */
export type AnnouncementListSetting =
  | Exclude<AnnouncementListLike, { kind: "listed" }>
  | (Omit<Extract<AnnouncementListLike, { kind: "listed" }>, "lookahead"> & {
      lookahead?: AnnouncementListRowLike | null | undefined;
    });
export type AnnouncementDetailLike =
  | { kind: "found"; announcement: AnnouncementRowLike }
  | { kind: "not_found" }
  | { kind: "internal" }
  | { kind: "unavailable" };

export const TITLE_MARKER = "synthetic-announcement";

const microsOf = (instant: string | null): string | null =>
  instant === null ? null : instant.replace(/Z$/, "000Z");

/** An Announcement. `n` fixes the reference, the title, the body and the instants. A DRAFT by default (never published). */
export const announcementRow = (
  n: number,
  overrides: Partial<AnnouncementListRowLike> = {},
): AnnouncementListRowLike => {
  const publishedAt = overrides.publishedAt ?? null;
  return {
    announcementRef: ref(0xc00 + n),
    title: `${TITLE_MARKER}-${String(n).padStart(4, "0")}`,
    body: `${TITLE_MARKER}-body-${String(n).padStart(4, "0")}\nsecond line`,
    state: "DRAFT",
    updatedAt: `2026-12-02T00:00:0${n % 10}.456Z`,
    sortKey: microsOf(publishedAt),
    ...overrides,
    publishedAt,
  };
};
export const publishedRow = (
  n: number,
  overrides: Partial<AnnouncementListRowLike> = {},
): AnnouncementListRowLike =>
  announcementRow(n, {
    state: "PUBLISHED",
    publishedAt: `2026-12-03T00:00:0${n % 10}.789Z`,
    ...overrides,
  });

/** The wire item of a row (SPEC-110 §46 API-ADM-CNT-009: five keys). */
export const itemData = (row: AnnouncementRowLike) => ({
  announcement_ref: row.announcementRef,
  title: row.title,
  state: row.state,
  published_at: row.publishedAt,
  updated_at: row.updatedAt,
});
export const ITEM_KEYS = ["announcement_ref", "published_at", "state", "title", "updated_at"];
/** The wire detail (SPEC-110 §46 API-ADM-CNT-010: six keys). */
export const detailData = (row: AnnouncementRowLike) => ({ ...itemData(row), body: row.body });
export const DETAIL_KEYS = [
  "announcement_ref",
  "body",
  "published_at",
  "state",
  "title",
  "updated_at",
];

export interface RecordingAnnouncementStore {
  /** Every call of `listAnnouncements`, in order (copies). */
  readonly listCalls: AnnouncementListInputLike[];
  /** Every reference `getAnnouncement` was asked for, in order. */
  readonly getCalls: string[];
  /**
   * By default the stored rows of the asked state, in `published_at DESC NULLS FIRST, public_ref DESC` order (§48.3.10), after
   * `after`, `limit + 1` read and `limit` returned with `hasMore`. `setList` changes what it answers.
   */
  listAnnouncements(input: AnnouncementListInputLike): Promise<AnnouncementListLike>;
  /** By default the stored row with the reference, or `not_found`. `setDetail` changes what it answers. */
  getAnnouncement(announcementRef: string): Promise<AnnouncementDetailLike>;
  setList(result: AnnouncementListSetting | undefined): void;
  setDetail(result: AnnouncementDetailLike | undefined): void;
}

/** Negative when `a` comes before `b` in the list order (NULL first, then `published_at` desc, then reference desc). */
const compareAt = (a: AnnouncementPositionLike, b: AnnouncementPositionLike): number => {
  if (a.publishedAt !== b.publishedAt) {
    if (a.publishedAt === null) return -1;
    if (b.publishedAt === null) return 1;
    return a.publishedAt < b.publishedAt ? 1 : -1;
  }
  if (a.announcementRef === b.announcementRef) return 0;
  return a.announcementRef < b.announcementRef ? 1 : -1;
};
const positionOf = (row: AnnouncementListRowLike): AnnouncementPositionLike => ({
  publishedAt: row.sortKey,
  announcementRef: row.announcementRef,
});

export function createRecordingAnnouncementStore(
  initial: AnnouncementListRowLike[] = [],
): RecordingAnnouncementStore {
  const rows = initial.map((row) => structuredClone(row));
  const listCalls: AnnouncementListInputLike[] = [];
  const getCalls: string[] = [];
  let listResult: AnnouncementListLike | undefined;
  let detailResult: AnnouncementDetailLike | undefined;
  return {
    listCalls,
    getCalls,
    setList: (result) => {
      listResult =
        result === undefined
          ? undefined
          : result.kind === "listed"
            ? structuredClone({ ...result, lookahead: result.lookahead ?? null })
            : structuredClone(result);
    },
    setDetail: (result) => {
      detailResult = result === undefined ? undefined : structuredClone(result);
    },
    async listAnnouncements(input) {
      listCalls.push(structuredClone(input));
      if (listResult !== undefined) return structuredClone(listResult);
      const after = input.after;
      const matched = rows
        .filter((row) => input.state === undefined || row.state === input.state)
        .filter((row) => after === undefined || compareAt(positionOf(row), after) > 0)
        .sort((a, b) => compareAt(positionOf(a), positionOf(b)));
      return {
        kind: "listed",
        announcements: structuredClone(matched.slice(0, input.limit)),
        hasMore: matched.length > input.limit,
        lookahead: structuredClone(matched[input.limit] ?? null),
      };
    },
    async getAnnouncement(announcementRef) {
      getCalls.push(announcementRef);
      if (detailResult !== undefined) return structuredClone(detailResult);
      const row = rows.find((candidate) => candidate.announcementRef === announcementRef);
      if (!row) return { kind: "not_found" };
      const { sortKey: _sortKey, ...announcement } = row;
      return { kind: "found", announcement: structuredClone(announcement) };
    },
  };
}

export interface AnnouncementRigOptions {
  readonly store?: RecordingAnnouncementStore;
  /** Pass no `announcementAdmin` dependency to createApp (fail-closed case: 503). */
  readonly omitStore?: boolean;
  /** Pass no `listCursorKey` to createApp (the list fails closed: 503, INF-SEC-007). */
  readonly omitCursorKey?: boolean;
  readonly denials?: RecordingCapabilityDenialStore;
  /** The Principal source's answer (default: a verified Administrator). */
  readonly principal?: () => PrincipalRecord;
}
export interface AnnouncementRig extends OwnerOrderRig {
  readonly announcements: RecordingAnnouncementStore;
  readonly denials: RecordingCapabilityDenialStore;
  /** GET /api/v1/admin/announcements{query} with the Bearer token unless `headers` replaces it. */
  listAnnouncements(query?: string, headers?: Record<string, string>): Promise<Response>;
  /** GET /api/v1/admin/announcements/{ref}. */
  getAnnouncement(announcementRef: string, headers?: Record<string, string>): Promise<Response>;
}

/** createApp with a recording Announcement store, a recording denial store and the in-memory rate limit. */
export function announcementRig(options: AnnouncementRigOptions = {}): AnnouncementRig {
  const announcements = options.store ?? createRecordingAnnouncementStore();
  const denials = options.denials ?? createRecordingCapabilityDenialStore();
  const base = ownerOrderRig({
    principal: options.principal ?? (() => rolePrincipal("admin")),
    ...(options.omitCursorKey === undefined ? {} : { omitCursorKey: options.omitCursorKey }),
    dependencies: {
      ...(options.omitStore ? {} : { announcementAdmin: announcements }),
      capabilityDenials: denials,
    },
  });
  return {
    ...base,
    announcements,
    denials,
    listAnnouncements: (query = "", headers = bearer) =>
      base.send(announcementListPath(query), { headers }),
    getAnnouncement: (announcementRef, headers = bearer) =>
      base.send(announcementPath(announcementRef), { headers }),
  };
}
