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
// PR-L2-5c-2 adds the create and update half (API-ADM-CNT-011 / 012): `createAnnouncement(input)` and
// `updateAnnouncement(input)`, declared here from the plan's repository section (C3: 3, 4, 8, 10 and v2.5) before the
// production port exists.
//
// PR-L2-5c-3 adds the command half (API-ADM-CNT-013 publish / 014 archive / 016 restore-draft):
// `changeAnnouncementPublication(input)`, declared here from the plan's v2.6 section 3 before the production port exists.

import { keyDigest, requestDigest } from "../../../apps/api/src/api/middleware/idempotency.ts";
import type { PrincipalRecord } from "../../../packages/auth/src/index.ts";
import type { RecordingAuditWriteFailureMetrics } from "./audit-write-failure-metrics.ts";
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
import { mutationHeaders, type RolePrincipalKind, rolePrincipal } from "./role-assignment-rig.ts";

export type { CapabilityDenialMode, RecordingCapabilityDenialStore, RolePrincipalKind };
export {
  API,
  bearer,
  createRecordingCapabilityDenialStore,
  GOOD,
  LIST_KEY,
  mutationHeaders,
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

/** Idempotency-Keys (16 to 128 printable ASCII). */
export const KEY = "synthetic-announcement-key-0001";
export const OTHER_KEY = "synthetic-announcement-key-0002";

// ---- PR-L2-5c-2: the mutation half of the store (plan C3 3, 4, 8, 10 and v2.5) ------------------------------------

export interface AnnouncementTransportClaimLike {
  principalProfileRef: string;
  operationId: string;
  keyDigest: Uint8Array;
  requestDigest: Uint8Array;
}
export interface AnnouncementAuditContextLike {
  requestId: string;
  operationExecutionId: string;
}
/** `acceptsDetail` receives the detail as the repository holds it (camelCase, the shape of `getAnnouncement`). */
export type AcceptsDetailLike = (detail: AnnouncementRowLike) => boolean;
export interface AnnouncementCreateInputLike {
  claim: AnnouncementTransportClaimLike;
  actorProfileRef: string;
  /** The validated (trimmed) values. */
  title: string;
  body: string;
  audit: AnnouncementAuditContextLike;
  acceptsDetail: AcceptsDetailLike;
}
export interface AnnouncementUpdateInputLike {
  claim: AnnouncementTransportClaimLike;
  actorProfileRef: string;
  /** Lower case. */
  announcementRef: string;
  /** Only the fields the request holds, trimmed. */
  changes: { title?: string; body?: string };
  /** The `expected_updated_at` as received (canonical millisecond instant). */
  expectedUpdatedAt: string;
  audit: AnnouncementAuditContextLike;
  acceptsDetail: AcceptsDetailLike;
}
export type AnnouncementAuditFailureLike = {
  status: "audit_write_failed";
  failure: "temporary" | "unexpected";
};
export type AnnouncementCreateResultLike =
  | { status: "created" | "replay"; announcement: AnnouncementRowLike }
  | {
      status:
        | "reused"
        | "state_conflict"
        | "internal"
        | "stored_value_invalid"
        | "commit_unknown"
        | "unavailable";
    }
  | AnnouncementAuditFailureLike;
export type AnnouncementUpdateResultLike =
  | { status: "updated" | "unchanged" | "replay"; announcement: AnnouncementRowLike }
  | {
      status:
        | "reused"
        | "not_found"
        | "state_conflict"
        | "stored_value_invalid"
        | "commit_unknown"
        | "unavailable";
    }
  | AnnouncementAuditFailureLike;

// ---- PR-L2-5c-3: the command half of the store (plan v2.6 3 and 4) ---------------------------------------------

export type AnnouncementPublicationCommandLike = "publish" | "archive" | "restore-draft";

/** SPEC-030 §8.2 / SPEC-110 §46: each command's Operation and target state. */
export const PUBLICATION_COMMAND_CASES = [
  { command: "publish", operationId: "API-ADM-CNT-013", target: "PUBLISHED" },
  { command: "archive", operationId: "API-ADM-CNT-014", target: "ARCHIVED" },
  { command: "restore-draft", operationId: "API-ADM-CNT-016", target: "DRAFT" },
] as const;
const publicationCaseOf = (command: AnnouncementPublicationCommandLike) => {
  const found = PUBLICATION_COMMAND_CASES.find((candidate) => candidate.command === command);
  if (!found) throw new RangeError("unknown command");
  return found;
};
export const publicationPath = (
  command: AnnouncementPublicationCommandLike,
  announcementRef: string,
): string => `${ANNOUNCEMENT_PATH}/${announcementRef}/${command}`;

export interface AnnouncementPublicationInputLike {
  claim: AnnouncementTransportClaimLike;
  actorProfileRef: string;
  /** Lower case. */
  announcementRef: string;
  command: AnnouncementPublicationCommandLike;
  /** The `expected_updated_at` as received. */
  expectedUpdatedAt: string;
  audit: AnnouncementAuditContextLike;
  acceptsDetail: AcceptsDetailLike;
}
export type AnnouncementPublicationResultLike =
  | { status: "transitioned" | "unchanged" | "replay"; announcement: AnnouncementRowLike }
  | {
      status:
        | "reused"
        | "not_found"
        | "state_conflict"
        | "stored_value_invalid"
        | "commit_unknown"
        | "unavailable";
    }
  | AnnouncementAuditFailureLike;

/** The claim of a command: its Operation, the path reference (lower case) and the validated body. */
export const expectedPublicationClaim = (
  command: AnnouncementPublicationCommandLike,
  announcementRef: string,
  body: Record<string, unknown>,
  key: string = KEY,
  profileRef: string = PROFILE_REF,
): AnnouncementTransportClaimLike => ({
  principalProfileRef: profileRef,
  operationId: publicationCaseOf(command).operationId,
  keyDigest: keyDigest(key),
  requestDigest: requestDigest({
    params: { announcement_ref: announcementRef.toLowerCase() },
    query: {},
    body,
  }),
});

/** The claim the route must hand the store for a create (API-IDM-005: the digest is of the validated body). */
export const expectedCreateClaim = (
  body: { title: string; body: string },
  key: string = KEY,
  profileRef: string = PROFILE_REF,
): AnnouncementTransportClaimLike => ({
  principalProfileRef: profileRef,
  operationId: "API-ADM-CNT-011",
  keyDigest: keyDigest(key),
  requestDigest: requestDigest({ params: {}, query: {}, body }),
});
/** The claim of an update: the path reference (lower case) and the validated body. */
export const expectedUpdateClaim = (
  announcementRef: string,
  body: Record<string, unknown>,
  key: string = KEY,
  profileRef: string = PROFILE_REF,
): AnnouncementTransportClaimLike => ({
  principalProfileRef: profileRef,
  operationId: "API-ADM-CNT-012",
  keyDigest: keyDigest(key),
  requestDigest: requestDigest({
    params: { announcement_ref: announcementRef.toLowerCase() },
    query: {},
    body,
  }),
});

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
  /** Every call of `createAnnouncement` / `updateAnnouncement`, in order (the function is kept as given). */
  readonly createCalls: AnnouncementCreateInputLike[];
  readonly updateCalls: AnnouncementUpdateInputLike[];
  /** By default `created`: a DRAFT built from the input. `setCreate` changes what it answers. */
  createAnnouncement(input: AnnouncementCreateInputLike): Promise<AnnouncementCreateResultLike>;
  /** By default `updated`: a DRAFT with the reference and the changes of the input. `setUpdate` changes what it answers. */
  updateAnnouncement(input: AnnouncementUpdateInputLike): Promise<AnnouncementUpdateResultLike>;
  setCreate(result: AnnouncementCreateResultLike | undefined): void;
  setUpdate(result: AnnouncementUpdateResultLike | undefined): void;
  /** Every call of `changeAnnouncementPublication`, in order (the function is kept as given). */
  readonly publicationCalls: AnnouncementPublicationInputLike[];
  /** By default `transitioned`: the Announcement with the reference of the input, in the command's target state. */
  changeAnnouncementPublication(
    input: AnnouncementPublicationInputLike,
  ): Promise<AnnouncementPublicationResultLike>;
  setPublication(result: AnnouncementPublicationResultLike | undefined): void;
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
  const createCalls: AnnouncementCreateInputLike[] = [];
  const updateCalls: AnnouncementUpdateInputLike[] = [];
  let createResult: AnnouncementCreateResultLike | undefined;
  let updateResult: AnnouncementUpdateResultLike | undefined;
  const publicationCalls: AnnouncementPublicationInputLike[] = [];
  let publicationResult: AnnouncementPublicationResultLike | undefined;
  const copyInput = <
    T extends
      | AnnouncementCreateInputLike
      | AnnouncementUpdateInputLike
      | AnnouncementPublicationInputLike,
  >(
    input: T,
  ): T => {
    const { acceptsDetail, claim, ...rest } = input;
    return {
      ...structuredClone(rest),
      claim: {
        ...claim,
        keyDigest: Buffer.from(claim.keyDigest),
        requestDigest: Buffer.from(claim.requestDigest),
      },
      acceptsDetail,
    } as unknown as T;
  };
  return {
    listCalls,
    getCalls,
    createCalls,
    updateCalls,
    publicationCalls,
    setPublication: (result) => {
      publicationResult = result === undefined ? undefined : structuredClone(result);
    },
    async changeAnnouncementPublication(input) {
      publicationCalls.push(copyInput(input));
      if (publicationResult !== undefined) return structuredClone(publicationResult);
      const { target } = publicationCaseOf(input.command);
      const { sortKey: _sortKey, ...row } = announcementRow(1, {
        announcementRef: input.announcementRef,
        state: target,
        publishedAt: target === "PUBLISHED" ? "2026-12-03T00:00:01.789Z" : null,
      });
      return { status: "transitioned", announcement: row };
    },
    setCreate: (result) => {
      createResult = result === undefined ? undefined : structuredClone(result);
    },
    setUpdate: (result) => {
      updateResult = result === undefined ? undefined : structuredClone(result);
    },
    async createAnnouncement(input) {
      createCalls.push(copyInput(input));
      if (createResult !== undefined) return structuredClone(createResult);
      const { sortKey: _sortKey, ...row } = announcementRow(1, {
        title: input.title,
        body: input.body,
      });
      return { status: "created", announcement: row };
    },
    async updateAnnouncement(input) {
      updateCalls.push(copyInput(input));
      if (updateResult !== undefined) return structuredClone(updateResult);
      const { sortKey: _sortKey, ...row } = announcementRow(1, {
        ...input.changes,
        announcementRef: input.announcementRef,
      });
      return { status: "updated", announcement: row };
    },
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
  /** Pass no `rateLimit` dependency to createApp (fail-closed case: 503). */
  readonly omitRateLimit?: boolean;
  readonly denials?: RecordingCapabilityDenialStore;
  /** The Principal source's answer (default: a verified Administrator). */
  readonly principal?: () => PrincipalRecord;
  /** The `auditWriteFailures` metrics port of createApp (default: none). */
  readonly auditWriteFailures?: RecordingAuditWriteFailureMetrics;
}
export interface AnnouncementRig extends OwnerOrderRig {
  readonly announcements: RecordingAnnouncementStore;
  readonly denials: RecordingCapabilityDenialStore;
  /** GET /api/v1/admin/announcements{query} with the Bearer token unless `headers` replaces it. */
  listAnnouncements(query?: string, headers?: Record<string, string>): Promise<Response>;
  /** GET /api/v1/admin/announcements/{ref}. */
  getAnnouncement(announcementRef: string, headers?: Record<string, string>): Promise<Response>;
  /** POST /api/v1/admin/announcements with the Bearer token, the Origin, JSON and `Idempotency-Key: key`. */
  createRequest(
    body: unknown,
    key?: string | null,
    headers?: Record<string, string | undefined>,
  ): Promise<Response>;
  /** The same with the body text as given. */
  createRaw(
    text: string | Uint8Array<ArrayBuffer>,
    key?: string | null,
    headers?: Record<string, string | undefined>,
  ): Promise<Response>;
  /** PATCH /api/v1/admin/announcements/{ref}. */
  updateRequest(
    announcementRef: string,
    body: unknown,
    key?: string | null,
    headers?: Record<string, string | undefined>,
  ): Promise<Response>;
  updateRaw(
    announcementRef: string,
    text: string | Uint8Array<ArrayBuffer>,
    key?: string | null,
    headers?: Record<string, string | undefined>,
  ): Promise<Response>;
  /** POST /api/v1/admin/announcements/{ref}/{command} with the Bearer token, the Origin, JSON and `Idempotency-Key: key`. */
  publicationRequest(
    command: AnnouncementPublicationCommandLike,
    announcementRef: string,
    body: unknown,
    key?: string | null,
    headers?: Record<string, string | undefined>,
  ): Promise<Response>;
  /** The same with the body text as given. */
  publicationRaw(
    command: AnnouncementPublicationCommandLike,
    announcementRef: string,
    text: string | Uint8Array<ArrayBuffer>,
    key?: string | null,
    headers?: Record<string, string | undefined>,
  ): Promise<Response>;
  /** The Stage 3 counters written for the resource rule of `admin_mutation`. */
  stage3Keys(): string[];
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
      ...(options.omitRateLimit ? { rateLimit: undefined } : {}),
      ...(options.auditWriteFailures ? { auditWriteFailures: options.auditWriteFailures } : {}),
    },
  });
  const createRaw: AnnouncementRig["createRaw"] = (text, key = KEY, headers = {}) =>
    base.send(ANNOUNCEMENT_PATH, {
      method: "POST",
      headers: mutationHeaders(key, headers),
      body: text,
    });
  const updateRaw: AnnouncementRig["updateRaw"] = (
    announcementRef,
    text,
    key = KEY,
    headers = {},
  ) =>
    base.send(announcementPath(announcementRef), {
      method: "PATCH",
      headers: mutationHeaders(key, headers),
      body: text,
    });
  const publicationRaw: AnnouncementRig["publicationRaw"] = (
    command,
    announcementRef,
    text,
    key = KEY,
    headers = {},
  ) =>
    base.send(publicationPath(command, announcementRef), {
      method: "POST",
      headers: mutationHeaders(key, headers),
      body: text,
    });
  return {
    ...base,
    announcements,
    denials,
    listAnnouncements: (query = "", headers = bearer) =>
      base.send(announcementListPath(query), { headers }),
    getAnnouncement: (announcementRef, headers = bearer) =>
      base.send(announcementPath(announcementRef), { headers }),
    createRaw,
    updateRaw,
    publicationRaw,
    publicationRequest: (command, announcementRef, body, key, headers) =>
      publicationRaw(command, announcementRef, JSON.stringify(body), key, headers),
    createRequest: (body, key, headers) => createRaw(JSON.stringify(body), key, headers),
    updateRequest: (announcementRef, body, key, headers) =>
      updateRaw(announcementRef, JSON.stringify(body), key, headers),
    stage3Keys: () =>
      base.trs.store
        .keys()
        .filter(
          (name) => name.includes("admin_mutation.resource") && base.trs.store.count(name) > 0,
        ),
  };
}
