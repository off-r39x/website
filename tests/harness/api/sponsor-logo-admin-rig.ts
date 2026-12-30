// Test double and rig for API-ADM-CNT-017 / 018 (PR-L2-5d-1, SPEC-110 §47.1, §48.3.13, §12, §24, §24.1, §51, §56.1). Test only: a
// recording Sponsor Logo administration store, its DI fault injection (SPEC-170 TST-FLT: FP.DB.*; LOGO.* are this harness's own
// injection points, not SPEC-170 Fault Points), the signed list cursor of the Operation (so that a test can issue, decode and
// forge one) and a createApp rig built on the owner Order rig (tests/harness/api/owner-order-detail.ts). Synthetic data only;
// nothing here is reachable from production code.
//
// The store contract below is declared by PR-L2-5d-1 C1 from the plan's repository section (C3: `list(filter, page)` and
// `detail(ref)` of `createSponsorLogoAdminRepository`): the plan names the functions, this file names the fields (camelCase, as the other repositories do). The port is declared here, not imported, because the production type
// does not exist before C3 / C4. The result shapes ({ kind: "listed" | "found" | ... }) and the app dependency name
// (`sponsorLogos`) follow the Role Assignment list (PR-L2-4a); the field names of the row are this harness's declaration and
// C3 / C4 follow them (the DB tests go through HTTP and do not depend on them).
//
// PR-L2-5d-2 C1 adds the mutation half of the store (`create`, `update`; API-ADM-CNT-019 / 020), declared here from the plan's
// repository section (C3 / D-22 / D-24), and the two mutation methods of the rig. PR-L2-5d-3 C1 adds `changePublication`
// (API-ADM-CNT-021) from the 5d-3 plan (D-26 / D-32), declared here because the production types do not exist before C3 / C4.
// The Capability denial Audit of the five Operations is
// the shared one of PR-L2-5-0 (SPEC-110 §46.1 item 10, SPEC-160 §36.3): the rig wires a recording `capabilityDenials` store
// (tests/harness/api/capability-denial-store.ts) next to `sponsorLogos`, and no Sponsor Logo store function writes a denial.
import { z } from "zod";
import { createApp } from "../../../apps/api/src/api/app.ts";
import {
  type CursorKey,
  defineListCursor,
  listCursorBinding,
} from "../../../apps/api/src/api/pagination.ts";
import type { PrincipalRecord } from "../../../packages/auth/src/index.ts";
import { createLogger } from "../../../packages/observability/src/index.ts";
import { createTestRateLimit, peer } from "../rate-limit/api.ts";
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
  principalRow,
  ref,
  WEB,
} from "./owner-order-detail.ts";
import {
  auditWriteFailures,
  capabilityDenials,
  failClosedOf,
  type RolePrincipalKind,
  rolePrincipal,
} from "./role-assignment-rig.ts";

export type { CapabilityDenialMode, RecordingCapabilityDenialStore, RolePrincipalKind };
export {
  API,
  auditWriteFailures,
  bearer,
  capabilityDenials,
  createRecordingCapabilityDenialStore,
  failClosedOf,
  GOOD,
  LIST_KEY,
  PROFILE_REF,
  principalRow,
  ref,
  rolePrincipal,
  WEB,
};

/** API-ADM-CNT-017 (the collection) and API-ADM-CNT-018 (one Logo), SPEC-110 §47.1. */
export const LOGO_PATH = "/api/v1/admin/sponsor-logos";
export const logoListPath = (query = ""): string => `${LOGO_PATH}${query}`;
export const logoPath = (logoRef: string, query = ""): string => `${LOGO_PATH}/${logoRef}${query}`;
/** The path templates the completion log (`http_route`) and the registry use. */
export const LOGO_ROUTE = "/api/v1/admin/sponsor-logos";
export const LOGO_DETAIL_ROUTE = "/api/v1/admin/sponsor-logos/:logo_ref";
/** API-ADM-CNT-021 (PR-L2-5d-3). */
export const logoPublicationPath = (logoRef: string, query = ""): string =>
  `${LOGO_PATH}/${logoRef}/publication${query}`;
export const LOGO_PUBLICATION_ROUTE = "/api/v1/admin/sponsor-logos/:logo_ref/publication";

export type LogoState = "DRAFT" | "PUBLISHED" | "ARCHIVED";
export const LOGO_STATES: readonly LogoState[] = ["DRAFT", "PUBLISHED", "ARCHIVED"];

/** A Logo as the repository returns it. Times are the wire instants (milliseconds, UTC, `...Z`; SPEC-110 §10). */
export interface SponsorLogoRowLike {
  logoRef: string;
  displayName: string;
  imageUrl: string;
  linkUrl: string | null;
  sortOrder: number;
  state: LogoState;
  /** null until the Logo was published once. */
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface SponsorLogoFilterLike {
  state?: LogoState | undefined;
}
export interface SponsorLogoPageLike {
  /** The position after which the page starts: the last row of the previous page. */
  after: { sortOrder: number; logoRef: string } | undefined;
  limit: number;
}
export interface SponsorLogoListInputLike {
  filter: SponsorLogoFilterLike;
  page: SponsorLogoPageLike;
}
export type SponsorLogoListLike =
  | {
      kind: "listed";
      logos: SponsorLogoRowLike[];
      hasMore: boolean;
      /** The `limit + 1`-th row, read only to know there is more; null when there is none (API-ADM-READ-004 1 checks it too). */
      lookahead: SponsorLogoRowLike | null;
    }
  | { kind: "unavailable" }
  /** Two or more Events: the Operation has no scope to list (plan G-d-6: 500, never a guess). */
  | { kind: "multiple_events" };
export type SponsorLogoDetailLike =
  | { kind: "found"; logo: SponsorLogoRowLike }
  | { kind: "not_found" }
  | { kind: "unavailable" }
  /** Two or more Events: the detail has no scope (API-ADM-READ-004 2: 500, never a guess). */
  | { kind: "multiple_events" };

export type LogoOperationId =
  | "API-ADM-CNT-017"
  | "API-ADM-CNT-018"
  | "API-ADM-CNT-019"
  | "API-ADM-CNT-020"
  | "API-ADM-CNT-021";
const at = (n: number) => `2026-12-01T00:00:0${n}.123Z`;
const touchedAt = (n: number) => `2026-12-02T00:00:0${n}.456Z`;
const LETTERS = "ABCDEFGHIJ";

/** A Logo. `n` (1..9) fixes every reference, the name, the URLs and the instants; `sortOrder` is `n * 10`. */
export const logoRow = (
  n: number,
  overrides: Partial<SponsorLogoRowLike> = {},
): SponsorLogoRowLike => ({
  logoRef: ref(0xa00 + n),
  displayName: `合成スポンサー ${LETTERS[n] ?? "Z"}`,
  imageUrl: `https://logos.example.com/sponsor-${n}.png`,
  linkUrl: `https://www.example.com/sponsor-${n}`,
  sortOrder: n * 10,
  state: "DRAFT",
  publishedAt: null,
  createdAt: at(n),
  updatedAt: touchedAt(n),
  ...overrides,
});
/** A PUBLISHED Logo (published_at is required by the CHECK ck_sponsor_logos_published_at). */
export const publishedLogoRow = (
  n: number,
  overrides: Partial<SponsorLogoRowLike> = {},
): SponsorLogoRowLike =>
  logoRow(n, { state: "PUBLISHED", publishedAt: `2026-12-03T00:00:0${n}.789Z`, ...overrides });
export const archivedLogoRow = (
  n: number,
  overrides: Partial<SponsorLogoRowLike> = {},
): SponsorLogoRowLike =>
  logoRow(n, { state: "ARCHIVED", publishedAt: `2026-12-03T00:00:0${n}.789Z`, ...overrides });

/** One Logo of each Publication State, in the §48.3.13 order (`sort_order ASC`): the DRAFT, the PUBLISHED and the ARCHIVED one. */
export const threeLogos = (): SponsorLogoRowLike[] => [
  logoRow(1),
  publishedLogoRow(2),
  archivedLogoRow(3),
];

/** The wire detail (SPEC-110 §47.1 Detail fields, plan D-5: nine keys, always present) of a row. */
export const detailData = (row: SponsorLogoRowLike) => ({
  logo_ref: row.logoRef,
  display_name: row.displayName,
  image_url: row.imageUrl,
  link_url: row.linkUrl,
  sort_order: row.sortOrder,
  state: row.state,
  published_at: row.publishedAt,
  created_at: row.createdAt,
  updated_at: row.updatedAt,
});
export const DETAIL_KEYS = [
  "created_at",
  "display_name",
  "image_url",
  "link_url",
  "logo_ref",
  "published_at",
  "sort_order",
  "state",
  "updated_at",
];

// ---- The cursor of the Operation --------------------------------------------------------------------------------------

/**
 * The cursor definition of API-ADM-CNT-017 (plan D-3, SPEC-110 §48.3.13): the Operation ID and the key shape (one integer
 * `sort_order`, 0..2147483647) are authenticated; the Public Reference is the Logo's. The binding is the `state` filter.
 */
export const logoListCursor = defineListCursor({
  operationId: "API-ADM-CNT-017",
  keys: z.tuple([z.number().int().min(0).max(2147483647)]),
});
/** The query values a cursor is bound to: the normalized filter only (`state`), no `limit` or `cursor`. */
export type LogoListQueryLike = Partial<Record<"state", string>>;
export const logoListBinding = (query: LogoListQueryLike = {}) =>
  listCursorBinding({ limit: 30, ...query });
/** A cursor the Operation would issue after the row at (`sortOrder`, `logoRef`) for a query with this filter. */
export const issueLogoCursor = (
  position: { sortOrder: number; logoRef: string },
  query: LogoListQueryLike = {},
  key: CursorKey = LIST_KEY,
): string =>
  logoListCursor.encode(
    key,
    { keys: [position.sortOrder], publicRef: position.logoRef },
    logoListBinding(query),
  );
/** What a cursor of the Operation carries once opened with the right key, Operation and filter (or `undefined`). */
export const openLogoCursor = (
  token: string,
  query: LogoListQueryLike = {},
  key: CursorKey = LIST_KEY,
): { sortOrder: number; logoRef: string } | undefined => {
  const result = logoListCursor.decode(key, token, logoListBinding(query));
  return result.ok
    ? { sortOrder: result.position.keys[0], logoRef: result.position.publicRef }
    : undefined;
};

// ---- The store --------------------------------------------------------------------------------------------------------

// ---- The mutations (PR-L2-5d-2) -------------------------------------------------------------------------------------

export interface LogoClaimLike {
  principalProfileRef: string;
  operationId: string;
  keyDigest: Uint8Array;
  requestDigest: Uint8Array;
}
export type LogoImageCheckLike = "ok" | "origin" | "misconfigured";
export interface LogoValuesLike {
  displayName: string;
  imageUrl: string;
  linkUrl: string | null;
  sortOrder: number;
}
/** Only the edit fields the body holds (absence and null differ: `linkUrl: null` clears the link). */
export type LogoChangesLike = Partial<LogoValuesLike>;
export interface LogoMutationCommonLike {
  claim: LogoClaimLike;
  /** The Public Reference of the Administrator's Business Profile. */
  actorProfileRef: string;
  audit: { requestId: string; operationExecutionId: string };
  checkImageOrigin: (imageUrl: string) => LogoImageCheckLike;
  /** D-18: does the detail satisfy the response schema? Asked before the commit. */
  acceptsDetail: (logo: SponsorLogoRowLike) => boolean;
}
export interface LogoCreateInputLike extends LogoMutationCommonLike {
  values: LogoValuesLike;
}
export interface LogoUpdateInputLike extends LogoMutationCommonLike {
  logoRef: string;
  changes: LogoChangesLike;
  expectedUpdatedAt: string;
}
export type LogoAuditWriteFailureLike = {
  status: "audit_write_failed";
  failure: "temporary" | "unexpected";
};
export type LogoCreateRefusalStatus =
  | "reused"
  | "no_event"
  | "multiple_events"
  | "origin"
  | "misconfigured"
  | "stored_value_invalid"
  | "unavailable"
  | "commit_unknown";
export type LogoUpdateRefusalStatus =
  | "reused"
  | "not_found"
  | "conflict"
  | "origin"
  | "misconfigured"
  | "stored_value_invalid"
  | "unavailable"
  | "commit_unknown";
export type LogoCreateResultLike =
  | { status: "created" | "replay"; logo: SponsorLogoRowLike }
  | { status: LogoCreateRefusalStatus }
  | LogoAuditWriteFailureLike;
export type LogoUpdateResultLike =
  | { status: "updated" | "unchanged" | "replay"; logo: SponsorLogoRowLike }
  | { status: LogoUpdateRefusalStatus }
  | LogoAuditWriteFailureLike;
// ---- The publication command (PR-L2-5d-3) -----------------------------------------------------------------------------

export type LogoPublicationAction = "PUBLISH" | "UNPUBLISH" | "ARCHIVE" | "RESTORE_DRAFT";
export const LOGO_PUBLICATION_ACTIONS: readonly LogoPublicationAction[] = [
  "PUBLISH",
  "UNPUBLISH",
  "ARCHIVE",
  "RESTORE_DRAFT",
];
/** SPEC-110 §47.1 Preconditions, written here independently of the code under test; a missing pair is a 409. */
export const LOGO_PUBLICATION_TARGETS: Readonly<
  Record<LogoPublicationAction, Partial<Record<LogoState, LogoState>>>
> = {
  PUBLISH: { DRAFT: "PUBLISHED" },
  UNPUBLISH: { PUBLISHED: "DRAFT" },
  ARCHIVE: { DRAFT: "ARCHIVED", PUBLISHED: "ARCHIVED" },
  RESTORE_DRAFT: { ARCHIVED: "DRAFT" },
};
export interface LogoPublicationInputLike extends LogoMutationCommonLike {
  logoRef: string;
  action: LogoPublicationAction;
  expectedUpdatedAt: string;
  /** D-28: are the stored values (not trimmed) ones the Input rules accept? Asked for PUBLISH only. */
  acceptsPublishedValues: (logo: SponsorLogoRowLike) => boolean;
}
export type LogoPublicationRefusalStatus =
  | "reused"
  | "not_found"
  | "conflict"
  | "not_publishable"
  | "origin"
  | "misconfigured"
  | "stored_value_invalid"
  | "unavailable"
  | "commit_unknown";
export type LogoPublicationResultLike =
  | { status: "changed" | "replay"; logo: SponsorLogoRowLike }
  | { status: LogoPublicationRefusalStatus }
  | LogoAuditWriteFailureLike;

type Planned<Result, Input> = Result | ((input: Input) => Result) | undefined;

/** The reference and the instants of a Logo the default `create` answers. */
export const CREATED_LOGO_REF = ref(0xb01);
export const createdLogoRow = (values: LogoValuesLike): SponsorLogoRowLike => ({
  logoRef: CREATED_LOGO_REF,
  ...values,
  state: "DRAFT",
  publishedAt: null,
  createdAt: "2026-12-04T00:00:00.001Z",
  updatedAt: "2026-12-04T00:00:00.001Z",
});

export type LogoFaultPoint =
  | "FP.DB.INSIDE_STATEMENT"
  | "LOGO.STORE_THROWS"
  | "LOGO.STATEMENT_TIMEOUT";

export type LogoStoreCall = "list" | "detail" | "create" | "update" | "changePublication";

export interface RecordingSponsorLogoStore {
  /** Every call of `list` / `detail`, in order (copies). */
  readonly listCalls: SponsorLogoListInputLike[];
  readonly detailCalls: string[];
  /** Every call of `create` / `update`, in order (values copied; the two functions the service passes are kept as they are). */
  readonly createCalls: LogoCreateInputLike[];
  readonly updateCalls: LogoUpdateInputLike[];
  /** Every call of `changePublication`, in order (the three functions the service passes are kept as they are). */
  readonly publicationCalls: LogoPublicationInputLike[];
  /** `create` + `update` + `changePublication`: the calls that write a Logo. */
  writes(): number;
  /** The functions by name, in call order. */
  readonly sequence: LogoStoreCall[];
  /** `list` + `detail`: the calls that read a Logo. */
  reads(): number;
  /**
   * By default the stored rows that match the filter, in the SPEC-110 §48.3.13 order (`sortOrder` asc, then `logoRef` asc),
   * after `page.after` (strictly greater), `limit + 1` read and `limit` returned with `hasMore` and the `limit + 1`-th row as
   * `lookahead`. `setList` changes what it answers.
   */
  list(filter: SponsorLogoFilterLike, page: SponsorLogoPageLike): Promise<SponsorLogoListLike>;
  /** By default the stored row of the reference (a lower-case Public Reference), else `not_found`. */
  detail(logoRef: string): Promise<SponsorLogoDetailLike>;
  /** By default `created` with the values as a DRAFT never published (CREATED_LOGO_REF). */
  create(input: LogoCreateInputLike): Promise<LogoCreateResultLike>;
  /** By default `updated` with the changes applied to the stored row of the reference (or to `logoRow(1)`). */
  update(input: LogoUpdateInputLike): Promise<LogoUpdateResultLike>;
  /**
   * By default `changed` with the state the action leads to (`conflict` when the stored state has none) on the stored row of the
   * reference (or `logoRow(1)`); PUBLISH sets a synthetic publication time.
   */
  changePublication(input: LogoPublicationInputLike): Promise<LogoPublicationResultLike>;
  /** What `changePublication` answers, or a function of the input (`undefined` restores the default). */
  setPublication(result: Planned<LogoPublicationResultLike, LogoPublicationInputLike>): void;
  /** What `create` answers, or a function of the input (`undefined` restores the default). */
  setCreate(result: Planned<LogoCreateResultLike, LogoCreateInputLike>): void;
  /** What `update` answers, or a function of the input (`undefined` restores the default). */
  setUpdate(result: Planned<LogoUpdateResultLike, LogoUpdateInputLike>): void;
  inject(point: LogoFaultPoint | undefined): void;
  /** Replaces the rows the stub holds (copies). */
  setRows(rows: SponsorLogoRowLike[]): void;
  /** Makes `list` answer this result whatever the input is (`undefined` restores the store behaviour). */
  setList(result: SponsorLogoListLike | undefined): void;
  /** Makes `detail` answer this result whatever the input is (`undefined` restores the store behaviour). */
  setDetail(result: SponsorLogoDetailLike | undefined): void;
}

export function createRecordingSponsorLogoStore(
  initial: SponsorLogoRowLike[] = [],
): RecordingSponsorLogoStore {
  let rows: SponsorLogoRowLike[] = [];
  let listResult: SponsorLogoListLike | undefined;
  let detailResult: SponsorLogoDetailLike | undefined;
  let fault: LogoFaultPoint | undefined;
  const listCalls: SponsorLogoListInputLike[] = [];
  const detailCalls: string[] = [];
  const sequence: LogoStoreCall[] = [];
  const createCalls: LogoCreateInputLike[] = [];
  const updateCalls: LogoUpdateInputLike[] = [];
  let createResult: Planned<LogoCreateResultLike, LogoCreateInputLike>;
  let updateResult: Planned<LogoUpdateResultLike, LogoUpdateInputLike>;
  const publicationCalls: LogoPublicationInputLike[] = [];
  let publicationResult: Planned<LogoPublicationResultLike, LogoPublicationInputLike>;
  const copyCommon = (input: LogoMutationCommonLike): LogoMutationCommonLike => ({
    claim: {
      ...input.claim,
      keyDigest: Buffer.from(input.claim.keyDigest),
      requestDigest: Buffer.from(input.claim.requestDigest),
    },
    actorProfileRef: input.actorProfileRef,
    audit: { ...input.audit },
    checkImageOrigin: input.checkImageOrigin,
    acceptsDetail: input.acceptsDetail,
  });
  const throwsIfInjected = () => {
    if (fault === "LOGO.STORE_THROWS") throw new Error("synthetic sponsor logo store failure");
    if (fault === "LOGO.STATEMENT_TIMEOUT")
      throw Object.assign(new Error("synthetic sponsor logo store failure"), { code: "57014" });
  };
  const setRows = (next: SponsorLogoRowLike[]) => {
    rows = next.map((row) => structuredClone(row));
  };
  setRows(initial);
  return {
    listCalls,
    detailCalls,
    createCalls,
    updateCalls,
    publicationCalls,
    sequence,
    reads: () => listCalls.length + detailCalls.length,
    writes: () => createCalls.length + updateCalls.length + publicationCalls.length,
    setPublication: (result) => {
      publicationResult = result;
    },
    async changePublication(input): Promise<LogoPublicationResultLike> {
      sequence.push("changePublication");
      publicationCalls.push({
        ...copyCommon(input),
        logoRef: input.logoRef,
        action: input.action,
        expectedUpdatedAt: input.expectedUpdatedAt,
        acceptsPublishedValues: input.acceptsPublishedValues,
      });
      throwsIfInjected();
      if (fault === "FP.DB.INSIDE_STATEMENT") return { status: "unavailable" };
      const planned =
        typeof publicationResult === "function" ? publicationResult(input) : publicationResult;
      if (planned !== undefined) return structuredClone(planned);
      const stored = rows.find((row) => row.logoRef === input.logoRef) ?? logoRow(1);
      const state = LOGO_PUBLICATION_TARGETS[input.action][stored.state];
      if (state === undefined) return { status: "conflict" };
      const publishedAt =
        input.action === "PUBLISH" ? "2026-12-05T00:00:00.001Z" : stored.publishedAt;
      return structuredClone({ status: "changed", logo: { ...stored, state, publishedAt } });
    },
    setCreate: (result) => {
      createResult = result;
    },
    setUpdate: (result) => {
      updateResult = result;
    },
    async create(input): Promise<LogoCreateResultLike> {
      sequence.push("create");
      createCalls.push({ ...copyCommon(input), values: structuredClone(input.values) });
      throwsIfInjected();
      if (fault === "FP.DB.INSIDE_STATEMENT") return { status: "unavailable" };
      const planned = typeof createResult === "function" ? createResult(input) : createResult;
      return structuredClone(planned ?? { status: "created", logo: createdLogoRow(input.values) });
    },
    async update(input): Promise<LogoUpdateResultLike> {
      sequence.push("update");
      updateCalls.push({
        ...copyCommon(input),
        logoRef: input.logoRef,
        changes: structuredClone(input.changes),
        expectedUpdatedAt: input.expectedUpdatedAt,
      });
      throwsIfInjected();
      if (fault === "FP.DB.INSIDE_STATEMENT") return { status: "unavailable" };
      const planned = typeof updateResult === "function" ? updateResult(input) : updateResult;
      if (planned !== undefined) return structuredClone(planned);
      const stored = rows.find((row) => row.logoRef === input.logoRef) ?? logoRow(1);
      return structuredClone({ status: "updated", logo: { ...stored, ...input.changes } });
    },
    setRows,
    setList: (result) => {
      listResult = result === undefined ? undefined : structuredClone(result);
    },
    setDetail: (result) => {
      detailResult = result === undefined ? undefined : structuredClone(result);
    },
    inject: (point) => {
      fault = point;
    },
    async list(filter, page): Promise<SponsorLogoListLike> {
      sequence.push("list");
      listCalls.push(structuredClone({ filter, page: { after: page.after, limit: page.limit } }));
      throwsIfInjected();
      if (fault === "FP.DB.INSIDE_STATEMENT") return { kind: "unavailable" };
      if (listResult !== undefined) return structuredClone(listResult);
      const matched = rows
        .filter((row) => filter.state === undefined || row.state === filter.state)
        .filter(
          (row) =>
            page.after === undefined ||
            row.sortOrder > page.after.sortOrder ||
            (row.sortOrder === page.after.sortOrder && row.logoRef > page.after.logoRef),
        )
        .sort((a, b) =>
          a.sortOrder === b.sortOrder
            ? a.logoRef < b.logoRef
              ? -1
              : 1
            : a.sortOrder < b.sortOrder
              ? -1
              : 1,
        );
      return {
        kind: "listed",
        logos: structuredClone(matched.slice(0, page.limit)),
        hasMore: matched.length > page.limit,
        lookahead: structuredClone(matched[page.limit] ?? null),
      };
    },
    async detail(logoRef): Promise<SponsorLogoDetailLike> {
      sequence.push("detail");
      detailCalls.push(logoRef);
      throwsIfInjected();
      if (fault === "FP.DB.INSIDE_STATEMENT") return { kind: "unavailable" };
      if (detailResult !== undefined) return structuredClone(detailResult);
      const found = rows.find((row) => row.logoRef === logoRef);
      return found ? { kind: "found", logo: structuredClone(found) } : { kind: "not_found" };
    },
  };
}

// ---- The rig ----------------------------------------------------------------------------------------------------------

/** The allowed image origins the rig gives createApp (SPEC-180 §13.2; synthetic, reserved names). */
export const LOGO_IMAGE_ORIGINS: readonly string[] = [
  "https://logos.example.com",
  "https://cdn.sponsor.test",
];
export const LOGO_KEY = "synthetic-logo-key-0001";
export const OTHER_LOGO_KEY = "synthetic-logo-key-0002";
/** A body API-ADM-CNT-019 accepts. */
export const createBody = (overrides: Record<string, unknown> = {}) => ({
  display_name: "合成スポンサー 新",
  image_url: "https://logos.example.com/new.png",
  link_url: "https://www.example.com/new",
  sort_order: 5,
  ...overrides,
});
/** A body API-ADM-CNT-020 accepts (it names the `updated_at` of `logoRow(1)`). */
export const patchBody = (overrides: Record<string, unknown> = {}) => ({
  display_name: "合成スポンサー 改",
  expected_updated_at: logoRow(1).updatedAt,
  ...overrides,
});
/** A body API-ADM-CNT-021 accepts (by default it names the `updated_at` of `logoRow(1)`). */
export const publicationBody = (
  action: LogoPublicationAction | string = "PUBLISH",
  expectedUpdatedAt: string = logoRow(1).updatedAt,
  overrides: Record<string, unknown> = {},
) => ({ action, expected_updated_at: expectedUpdatedAt, ...overrides });
/** The headers of a mutation: Bearer token, Origin, JSON and the key; `undefined` values are left out. */
export const logoMutationHeaders = (
  key: string | null = LOGO_KEY,
  extra: Record<string, string | undefined> = {},
): Record<string, string> =>
  Object.fromEntries(
    Object.entries({
      ...bearer,
      Origin: WEB,
      "Content-Type": "application/json",
      "Idempotency-Key": key ?? undefined,
      ...extra,
    }).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );

export interface SponsorLogoRigOptions {
  /** Pass no `sponsorLogos` dependency to createApp (fail-closed case: 503). */
  readonly omitStore?: boolean;
  readonly store?: RecordingSponsorLogoStore;
  /** The Capability denial store the app is given (default: a recording store that answers `written`). */
  readonly denials?: RecordingCapabilityDenialStore;
  /** The `auditWriteFailures` metric of createApp (SPEC-160 §36.3 / §42); absent => none is given. */
  readonly denialWriteMetrics?: RecordingAuditWriteFailureMetrics;
  /** The Principal source's answer (default: a verified Administrator). */
  readonly principal?: () => PrincipalRecord;
  /** Pass no `listCursorKey` to createApp (the list fails closed: 503, INF-SEC-007). */
  readonly omitCursorKey?: boolean;
  /** The app's list cursor key (default: fill 13, version 1). */
  readonly cursorKey?: CursorKey;
  readonly overrides?: Record<string, unknown>;
  readonly drain?: boolean;
  readonly allowedHosts?: readonly string[];
  /** `sponsorImageOrigins` of createApp (default LOGO_IMAGE_ORIGINS); the key present with `undefined` => none is given. */
  readonly sponsorImageOrigins?: readonly string[] | undefined;
}
export interface SponsorLogoRig extends OwnerOrderRig {
  readonly logos: RecordingSponsorLogoStore;
  /** The `capabilityDenials` store of the app (PR-L2-5-0): every denial Audit input the guard handed it. */
  readonly denials: RecordingCapabilityDenialStore;
  /** GET /api/v1/admin/sponsor-logos{query} (API-ADM-CNT-017) with the Bearer token unless `headers` replaces it. */
  listLogos(query?: string, headers?: Record<string, string>): Promise<Response>;
  /** GET /api/v1/admin/sponsor-logos/{logoRef}{query} (API-ADM-CNT-018) with the Bearer token unless `headers` replaces it. */
  getLogo(logoRef: string, query?: string, headers?: Record<string, string>): Promise<Response>;
  /** POST /api/v1/admin/sponsor-logos (API-ADM-CNT-019) with a JSON body. */
  createLogo(
    body: unknown,
    key?: string | null,
    headers?: Record<string, string | undefined>,
  ): Promise<Response>;
  /** PATCH /api/v1/admin/sponsor-logos/{logoRef} (API-ADM-CNT-020) with a JSON body. */
  patchLogo(
    logoRef: string,
    body: unknown,
    key?: string | null,
    headers?: Record<string, string | undefined>,
  ): Promise<Response>;
  /** POST /api/v1/admin/sponsor-logos/{logoRef}/publication (API-ADM-CNT-021) with a JSON body. */
  changeLogoPublication(
    logoRef: string,
    body: unknown,
    key?: string | null,
    headers?: Record<string, string | undefined>,
  ): Promise<Response>;
  /** All Stage 3 resource counters of the class admin_mutation that hold an entry (API-RLC-007). */
  stage3Keys(): string[];
}

/** A request body as given: text and bytes unchanged (Issue #201 sends bytes that are not UTF-8), anything else as JSON. */
const logoBody = (body: unknown): string | Uint8Array<ArrayBuffer> =>
  typeof body === "string" || body instanceof Uint8Array
    ? (body as string | Uint8Array<ArrayBuffer>)
    : JSON.stringify(body);

/** createApp with a recording Sponsor Logo store, the in-memory rate limit and a stub Principal source. */
export function sponsorLogoRig(options: SponsorLogoRigOptions = {}): SponsorLogoRig {
  const logos = options.store ?? createRecordingSponsorLogoStore();
  const denials = options.denials ?? createRecordingCapabilityDenialStore();
  const base = ownerOrderRig({
    principal: options.principal ?? (() => rolePrincipal("admin")),
    ...(options.omitCursorKey === undefined ? {} : { omitCursorKey: options.omitCursorKey }),
    ...(options.cursorKey === undefined ? {} : { cursorKey: options.cursorKey }),
    ...(options.overrides === undefined ? {} : { overrides: options.overrides }),
    ...(options.drain === undefined ? {} : { drain: options.drain }),
    ...(options.allowedHosts === undefined ? {} : { allowedHosts: options.allowedHosts }),
    // Spread through `dependencies`, so that this file compiles before AppDependencies has `sponsorLogos` (PR-L2-5d-1 C4).
    dependencies: {
      capabilityDenials: denials,
      ...(options.omitStore ? {} : { sponsorLogos: logos }),
      ...(options.denialWriteMetrics === undefined
        ? {}
        : { auditWriteFailures: options.denialWriteMetrics }),
      ...("sponsorImageOrigins" in options && options.sponsorImageOrigins === undefined
        ? {}
        : { sponsorImageOrigins: options.sponsorImageOrigins ?? LOGO_IMAGE_ORIGINS }),
    },
  });
  return {
    ...base,
    logos,
    denials,
    listLogos: (query = "", headers = bearer) => base.send(logoListPath(query), { headers }),
    getLogo: (logoRef, query = "", headers = bearer) =>
      base.send(logoPath(logoRef, query), { headers }),
    createLogo: (body, key = LOGO_KEY, headers = {}) =>
      base.send(LOGO_PATH, {
        method: "POST",
        headers: logoMutationHeaders(key, headers),
        body: logoBody(body),
      }),
    patchLogo: (logoRef, body, key = LOGO_KEY, headers = {}) =>
      base.send(logoPath(logoRef), {
        method: "PATCH",
        headers: logoMutationHeaders(key, headers),
        body: logoBody(body),
      }),
    changeLogoPublication: (logoRef, body, key = LOGO_KEY, headers = {}) =>
      base.send(logoPublicationPath(logoRef), {
        method: "POST",
        headers: logoMutationHeaders(key, headers),
        body: logoBody(body),
      }),
    stage3Keys: () =>
      base.trs.store
        .keys()
        .filter(
          (name) => name.includes("admin_mutation.resource") && base.trs.store.count(name) > 0,
        ),
  };
}

/** The `http.request.completed` records of a rig (one per request). */
export const completions = (records: Record<string, unknown>[]) =>
  records.filter((record) => record.event_name === "http.request.completed");

export const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// ---- createApp on the real repositories (the DB tests of PR-L2-5d-2) ---------------------------------------------------

export interface LogoDbAppOptions {
  /** `createSponsorLogoAdminRepository(pool)`. */
  readonly sponsorLogos: unknown;
  /** `createCapabilityDenialRepository(pool)`. */
  readonly capabilityDenials: unknown;
  readonly actor: { ref: string; authSubject: string };
  /** Default LOGO_IMAGE_ORIGINS; the key present with `undefined` => none is given (an invalid setting). */
  readonly sponsorImageOrigins?: readonly string[] | undefined;
  readonly auditWriteFailures?: RecordingAuditWriteFailureMetrics;
}
export interface LogoDbApp {
  readonly records: Record<string, unknown>[];
  readonly lines: string[];
  create(body: unknown, key?: string): Promise<Response>;
  patch(logoRef: string, body: unknown, key?: string): Promise<Response>;
  /** API-ADM-CNT-021 (PR-L2-5d-3). */
  publication(logoRef: string, body: unknown, key?: string): Promise<Response>;
  /** API-ADM-CNT-018, to read a Logo again after a conflict. */
  get(logoRef: string): Promise<Response>;
}

/** createApp on real repositories with its own in-memory rate limit and a stub Principal source (a verified Administrator). */
export function logoDbApp(options: LogoDbAppOptions): LogoDbApp {
  const records: Record<string, unknown>[] = [];
  const lines: string[] = [];
  const logger = createLogger(
    { service: "API", environment: "test", actor_type: "GUEST" },
    (line) => {
      lines.push(line);
      records.push(JSON.parse(line) as Record<string, unknown>);
    },
  );
  const app = createApp({
    webOrigin: WEB,
    ready: async () => true,
    logger,
    rateLimit: createTestRateLimit().rateLimit,
    auth: {
      verifier: { verify: async () => ({ subject: options.actor.authSubject }) },
      store: {
        findByAuthSubject: async (): Promise<PrincipalRecord> => ({
          directory: { authSubject: options.actor.authSubject, emailVerified: true },
          profile: {
            id: "1",
            publicRef: options.actor.ref,
            authSubject: options.actor.authSubject,
          },
          roles: ["ADMINISTRATOR"],
        }),
      },
    },
    // Spread, so that this file compiles before AppDependencies or the repository carry the writes (PR-L2-5d-2 C3 / C4).
    ...{
      sponsorLogos: options.sponsorLogos,
      capabilityDenials: options.capabilityDenials,
      ...("sponsorImageOrigins" in options && options.sponsorImageOrigins === undefined
        ? {}
        : { sponsorImageOrigins: options.sponsorImageOrigins ?? LOGO_IMAGE_ORIGINS }),
      ...(options.auditWriteFailures === undefined
        ? {}
        : { auditWriteFailures: options.auditWriteFailures }),
    },
  } as unknown as Parameters<typeof createApp>[0]);
  const send = async (method: string, path: string, body: unknown, key: string) =>
    app.request(
      `${API}${path}`,
      { method, headers: logoMutationHeaders(key), body: JSON.stringify(body) },
      peer(),
    );
  return {
    records,
    lines,
    create: (body, key = LOGO_KEY) => send("POST", LOGO_PATH, body, key),
    patch: (logoRef, body, key = LOGO_KEY) => send("PATCH", logoPath(logoRef), body, key),
    publication: (logoRef, body, key = LOGO_KEY) =>
      send("POST", logoPublicationPath(logoRef), body, key),
    get: async (logoRef) =>
      app.request(
        `${API}${logoPath(logoRef)}`,
        { headers: { Authorization: bearer.Authorization } },
        peer(),
      ),
  };
}
