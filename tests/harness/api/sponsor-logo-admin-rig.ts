// Test double and rig for API-ADM-CNT-017 / 018 (PR-L2-5d-1, SPEC-110 §47.1, §48.3.13, §12, §24, §24.1, §51, §56.1). Test only: a
// recording Sponsor Logo administration store, its DI fault injection (SPEC-170 TST-FLT: FP.DB.*; LOGO.* are this harness's own
// injection points, not SPEC-170 Fault Points), the signed list cursor of the Operation (so that a test can issue, decode and
// forge one) and a createApp rig built on the owner Order rig (tests/harness/api/owner-order-detail.ts). Synthetic data only;
// nothing here is reachable from production code.
//
// The store contract below is declared by PR-L2-5d-1 C1 from the plan's repository section (C3: `list(filter, page)`,
// `detail(ref)` and `recordDenial(input)` of `createSponsorLogoAdminRepository`): the plan names the functions, this file names
// the fields (camelCase, as the other repositories do). The port is declared here, not imported, because the production type
// does not exist before C3 / C4. The result shapes ({ kind: "listed" | "found" | ... }) and the app dependency name
// (`sponsorLogos`) follow the Role Assignment list (PR-L2-4a); the field names of the row are this harness's declaration and
// C3 / C4 follow them (the DB tests go through HTTP and do not depend on them).
//
// The mutation half of the store (create / update / changePublication, API-ADM-CNT-019..021) is added by PR-L2-5d-2 and
// PR-L2-5d-3 to this file; PR-L2-5d-1 declares only what the two reads and the Capability denial of all five Operations need.
import { z } from "zod";
import {
  type CursorKey,
  defineListCursor,
  listCursorBinding,
} from "../../../apps/api/src/api/pagination.ts";
import type { PrincipalRecord } from "../../../packages/auth/src/index.ts";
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

export type { RolePrincipalKind };
export {
  API,
  auditWriteFailures,
  bearer,
  capabilityDenials,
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
  | { kind: "listed"; logos: SponsorLogoRowLike[]; hasMore: boolean }
  | { kind: "unavailable" }
  /** Two or more Events: the Operation has no scope to list (plan G-d-6: 500, never a guess). */
  | { kind: "multiple_events" };
export type SponsorLogoDetailLike =
  | { kind: "found"; logo: SponsorLogoRowLike }
  | { kind: "not_found" }
  | { kind: "unavailable" };

export type LogoOperationId =
  | "API-ADM-CNT-017"
  | "API-ADM-CNT-018"
  | "API-ADM-CNT-019"
  | "API-ADM-CNT-020"
  | "API-ADM-CNT-021";
/**
 * The Capability denial Audit Event (SPEC-160 §34, §36.3; plan G-d-7: written for all five Operations). The Actor is the
 * Principal's Business Profile, STAFF when the Principal holds the Staff Role, else AUTHENTICATED_USER; no Role was used to
 * authorize (effectiveRole null, OBS-COR-010); the request names no target (a reference of the path is not trusted before the
 * guard) and the Event carries no summary.
 */
export interface LogoDenialInputLike {
  operationId: LogoOperationId;
  requestId: string;
  operationExecutionId: string;
  actorType: "STAFF" | "AUTHENTICATED_USER";
  actorProfileRef: string;
  effectiveRole: null;
  reasonCode: "CAPABILITY_DENIED";
  targetRef: null;
}
export type LogoDenialResultLike =
  | { status: "written" }
  | { status: "failed"; failure: "temporary" | "unexpected" };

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

export type LogoFaultPoint =
  | "FP.DB.INSIDE_STATEMENT"
  | "LOGO.STORE_THROWS"
  | "LOGO.STATEMENT_TIMEOUT"
  /** `recordDenial` answers `failed` temporary (the denial Audit Event could not be written; harness own point). */
  | "LOGO.DENIAL_UNAVAILABLE"
  /** `recordDenial` throws (harness own point). */
  | "LOGO.DENIAL_THROWS";

export type LogoStoreCall = "list" | "detail" | "denial";

export interface RecordingSponsorLogoStore {
  /** Every call of `list` / `detail` / `recordDenial`, in order (copies). */
  readonly listCalls: SponsorLogoListInputLike[];
  readonly detailCalls: string[];
  readonly denialCalls: LogoDenialInputLike[];
  /** The three functions by name, in call order. */
  readonly sequence: LogoStoreCall[];
  /** `list` + `detail`: the calls that read a Logo. */
  reads(): number;
  /**
   * By default the stored rows that match the filter, in the SPEC-110 §48.3.13 order (`sortOrder` asc, then `logoRef` asc),
   * after `page.after` (strictly greater), `limit + 1` read and `limit` returned with `hasMore`. `setList` changes what it
   * answers.
   */
  list(filter: SponsorLogoFilterLike, page: SponsorLogoPageLike): Promise<SponsorLogoListLike>;
  /** By default the stored row of the reference (a lower-case Public Reference), else `not_found`. */
  detail(logoRef: string): Promise<SponsorLogoDetailLike>;
  recordDenial(input: LogoDenialInputLike): Promise<LogoDenialResultLike>;
  inject(point: LogoFaultPoint | undefined): void;
  /** Replaces the rows the stub holds (copies). */
  setRows(rows: SponsorLogoRowLike[]): void;
  /** Makes `list` answer this result whatever the input is (`undefined` restores the store behaviour). */
  setList(result: SponsorLogoListLike | undefined): void;
  /** Makes `detail` answer this result whatever the input is (`undefined` restores the store behaviour). */
  setDetail(result: SponsorLogoDetailLike | undefined): void;
  /** Makes `recordDenial` answer this result; `undefined` restores `written`. */
  setDenial(result: LogoDenialResultLike | undefined): void;
}

export function createRecordingSponsorLogoStore(
  initial: SponsorLogoRowLike[] = [],
): RecordingSponsorLogoStore {
  let rows: SponsorLogoRowLike[] = [];
  let listResult: SponsorLogoListLike | undefined;
  let detailResult: SponsorLogoDetailLike | undefined;
  let denialResult: LogoDenialResultLike | undefined;
  let fault: LogoFaultPoint | undefined;
  const listCalls: SponsorLogoListInputLike[] = [];
  const detailCalls: string[] = [];
  const denialCalls: LogoDenialInputLike[] = [];
  const sequence: LogoStoreCall[] = [];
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
    denialCalls,
    sequence,
    reads: () => listCalls.length + detailCalls.length,
    setRows,
    setList: (result) => {
      listResult = result === undefined ? undefined : structuredClone(result);
    },
    setDetail: (result) => {
      detailResult = result === undefined ? undefined : structuredClone(result);
    },
    setDenial: (result) => {
      denialResult = result === undefined ? undefined : structuredClone(result);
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
    async recordDenial(input): Promise<LogoDenialResultLike> {
      sequence.push("denial");
      denialCalls.push(structuredClone(input));
      if (fault === "LOGO.DENIAL_THROWS") throw new Error("synthetic denial audit failure");
      if (fault === "LOGO.DENIAL_UNAVAILABLE") return { status: "failed", failure: "temporary" };
      return structuredClone(denialResult ?? { status: "written" });
    },
  };
}

// ---- The rig ----------------------------------------------------------------------------------------------------------

export interface SponsorLogoRigOptions {
  /** Pass no `sponsorLogos` dependency to createApp (fail-closed case: 503). */
  readonly omitStore?: boolean;
  readonly store?: RecordingSponsorLogoStore;
  /** The Principal source's answer (default: a verified Administrator). */
  readonly principal?: () => PrincipalRecord;
  /** Pass no `listCursorKey` to createApp (the list fails closed: 503, INF-SEC-007). */
  readonly omitCursorKey?: boolean;
  /** The app's list cursor key (default: fill 13, version 1). */
  readonly cursorKey?: CursorKey;
  readonly overrides?: Record<string, unknown>;
  readonly drain?: boolean;
  readonly allowedHosts?: readonly string[];
}
export interface SponsorLogoRig extends OwnerOrderRig {
  readonly logos: RecordingSponsorLogoStore;
  /** GET /api/v1/admin/sponsor-logos{query} (API-ADM-CNT-017) with the Bearer token unless `headers` replaces it. */
  listLogos(query?: string, headers?: Record<string, string>): Promise<Response>;
  /** GET /api/v1/admin/sponsor-logos/{logoRef}{query} (API-ADM-CNT-018) with the Bearer token unless `headers` replaces it. */
  getLogo(logoRef: string, query?: string, headers?: Record<string, string>): Promise<Response>;
}

/** createApp with a recording Sponsor Logo store, the in-memory rate limit and a stub Principal source. */
export function sponsorLogoRig(options: SponsorLogoRigOptions = {}): SponsorLogoRig {
  const logos = options.store ?? createRecordingSponsorLogoStore();
  const base = ownerOrderRig({
    principal: options.principal ?? (() => rolePrincipal("admin")),
    ...(options.omitCursorKey === undefined ? {} : { omitCursorKey: options.omitCursorKey }),
    ...(options.cursorKey === undefined ? {} : { cursorKey: options.cursorKey }),
    ...(options.overrides === undefined ? {} : { overrides: options.overrides }),
    ...(options.drain === undefined ? {} : { drain: options.drain }),
    ...(options.allowedHosts === undefined ? {} : { allowedHosts: options.allowedHosts }),
    // Spread through `dependencies`, so that this file compiles before AppDependencies has `sponsorLogos` (PR-L2-5d-1 C4).
    dependencies: options.omitStore ? {} : { sponsorLogos: logos },
  });
  return {
    ...base,
    logos,
    listLogos: (query = "", headers = bearer) => base.send(logoListPath(query), { headers }),
    getLogo: (logoRef, query = "", headers = bearer) =>
      base.send(logoPath(logoRef, query), { headers }),
  };
}

/** The `http.request.completed` records of a rig (one per request). */
export const completions = (records: Record<string, unknown>[]) =>
  records.filter((record) => record.event_name === "http.request.completed");

export const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
