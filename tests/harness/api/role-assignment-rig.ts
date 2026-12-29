// Test double and rig for API-ADM-ROL-001 (PR-L2-4a) and API-ADM-ROL-002 / 003 (PR-L2-4b, SPEC-110 §48, §48.3.7, §12, UCR-110-024). Test only: a recording
// Role Assignment store, its DI fault injection (SPEC-170 TST-FLT: FP.DB.*; ROLE.* are this harness's own injection
// points, not SPEC-170 Fault Points), the signed list cursor of the Operation (so that a test can issue, decode and forge
// one) and a createApp rig built on the owner Order rig (tests/harness/api/owner-order-detail.ts). Synthetic data only;
// nothing here is reachable from production code.
//
// The store contract below is declared by PR-L2-4a C1 from the plan's repository section (C3: `list(filter, page)` of
// `createRoleAssignmentRepository`): the plan names the columns, this file names the fields (camelCase, as the other
// repositories do). The port is declared here, not imported, because the production type does not exist before C3 / C4.
// The result shape ({ kind: "listed" | "unavailable" }) and the app dependency name (`roleAssignments`) follow the owner
// Order list (PR-L1-2e-1b); the field names of the row are this harness's declaration and C3 / C4 follow them (the DB tests
// go through HTTP and do not depend on them).
import { z } from "zod";
import { createApp } from "../../../apps/api/src/api/app.ts";
import { keyDigest, requestDigest } from "../../../apps/api/src/api/middleware/idempotency.ts";
import {
  type CursorKey,
  defineListCursor,
  listCursorBinding,
} from "../../../apps/api/src/api/pagination.ts";
import type {
  PrincipalRecord,
  PrincipalStore,
  TokenVerifier,
} from "../../../packages/auth/src/index.ts";
import { createLogger } from "../../../packages/observability/src/index.ts";
import { createTestRateLimit, peer } from "../rate-limit/api.ts";
import {
  API,
  bearer,
  GOOD,
  LIST_KEY,
  MICRO_UTC,
  type OwnerOrderRig,
  ownerOrderRig,
  PROFILE_REF,
  principalRow,
  ref,
  sortKeyOf,
  WEB,
} from "./owner-order-detail.ts";

export { bearer, GOOD, LIST_KEY, MICRO_UTC, PROFILE_REF, principalRow, ref, sortKeyOf };

/** API-ADM-ROL-001 (SPEC-110 §48). */
export const ROL_PATH = "/api/v1/admin/role-assignments";
export const rolPath = (query = ""): string => `${ROL_PATH}${query}`;

/** API-ADM-ROL-003 (PR-L2-4b). */
export const deactivatePath = (roleAssignmentRef: string, query = ""): string =>
  `${ROL_PATH}/${roleAssignmentRef}/deactivate${query}`;
/** An Idempotency-Key of 16 to 128 printable ASCII characters (API-IDM-011). */
export const KEY = "synthetic-key-0000000001";
export const OTHER_KEY = "synthetic-key-0000000002";
/** The Business Profile a grant names and a deactivation lookup finds by default (not the Administrator of the rig). */
export const TARGET_PROFILE_REF = ref(0x8f1);
/** The Role Assignment a deactivation names by default. */
export const ASSIGNMENT_REF = ref(0x7f1);

export type RoleLike = "STAFF" | "ADMINISTRATOR";
export type RoleStateLike = "ACTIVE" | "REVOKED";

/** A row of the list as the repository returns it (a Role Assignment and the Public References of its Profiles). */
export interface RoleAssignmentRowLike {
  roleAssignmentRef: string;
  targetProfileRef: string;
  role: RoleLike;
  state: RoleStateLike;
  /** Milliseconds, UTC, `...Z` (`wireTime`): what the item shows. */
  grantedAt: string;
  /** Microseconds, UTC, `...ffffffZ`: the sort key the cursor carries. */
  sortKey: string;
  /** Milliseconds, UTC, or null while ACTIVE. */
  revokedAt: string | null;
  /** null for a row nobody granted through the API (the initial Administrator bootstrap, SPEC-150 §20). */
  grantedByProfileRef: string | null;
  revokedByProfileRef: string | null;
}
export interface RoleAssignmentFilterLike {
  role?: RoleLike | undefined;
  state?: RoleStateLike | undefined;
  /** Lower case (publicRefInput normalizes). */
  targetProfileRef?: string | undefined;
  /** An instant as the client sent it, inclusive. */
  grantedFrom?: string | undefined;
  /** An instant as the client sent it, inclusive. */
  grantedTo?: string | undefined;
}
export interface RoleAssignmentPageLike {
  after: { grantedAt: string; roleAssignmentRef: string } | undefined;
  limit: number;
}
export interface RoleAssignmentListInputLike {
  filter: RoleAssignmentFilterLike;
  page: RoleAssignmentPageLike;
}
export type RoleAssignmentListLike =
  | { kind: "listed"; assignments: RoleAssignmentRowLike[]; hasMore: boolean }
  | { kind: "unavailable" };

const at = (n: number) => `2026-12-01T00:00:0${n}.000Z`;
/** A row of the list. `n` fixes every reference and the instant (row 3 is newer than row 2). */
export const assignmentRow = (
  n: number,
  overrides: Partial<RoleAssignmentRowLike> = {},
): RoleAssignmentRowLike => ({
  roleAssignmentRef: ref(0x700 + n),
  targetProfileRef: ref(0x800 + n),
  role: "STAFF",
  state: "ACTIVE",
  grantedAt: at(n),
  sortKey: sortKeyOf(overrides.grantedAt ?? at(n)),
  revokedAt: null,
  grantedByProfileRef: ref(0x900),
  revokedByProfileRef: null,
  ...overrides,
});
/** The Public Reference of the Business Profile the stub Principal is (the Administrator who reads the list). */
export const ADMIN_PROFILE_REF = PROFILE_REF;

/** The wire item of a row (SPEC-110 §48, UCR-110-024: eight keys, always present). */
export const summaryData = (row: RoleAssignmentRowLike) => ({
  role_assignment_ref: row.roleAssignmentRef,
  target_profile_ref: row.targetProfileRef,
  role: row.role,
  state: row.state,
  granted_at: row.grantedAt,
  revoked_at: row.revokedAt,
  granted_by_profile_ref: row.grantedByProfileRef,
  revoked_by_profile_ref: row.revokedByProfileRef,
});
export const SUMMARY_KEYS = [
  "granted_at",
  "granted_by_profile_ref",
  "revoked_at",
  "revoked_by_profile_ref",
  "role",
  "role_assignment_ref",
  "state",
  "target_profile_ref",
];

// ---- Principals -------------------------------------------------------------------------------------------------------

export type RolePrincipalKind =
  | "admin"
  | "admin_and_staff"
  | "staff_only"
  | "no_role"
  | "admin_unverified"
  | "admin_no_profile";
/** A Principal source answer: the verified Profile of the rig with the given Roles (the Role Assignments are read per request). */
export const rolePrincipal = (kind: RolePrincipalKind): PrincipalRecord => {
  switch (kind) {
    case "admin":
      return principalRow("admin");
    case "admin_and_staff":
      return { ...principalRow("admin"), roles: ["ADMINISTRATOR", "STAFF"] };
    case "staff_only":
      return { ...principalRow("verified"), roles: ["STAFF"] };
    case "no_role":
      return principalRow("verified");
    case "admin_unverified":
      return { ...principalRow("unverified"), roles: ["ADMINISTRATOR"] };
    case "admin_no_profile":
      return { ...principalRow("no_profile"), roles: ["ADMINISTRATOR"] };
  }
};

// ---- The cursor of the Operation --------------------------------------------------------------------------------------

/**
 * The cursor definition of API-ADM-ROL-001 (plan D-3): the Operation ID and the key shape (one microsecond UTC `granted_at`)
 * are authenticated; the Public Reference is the Role Assignment's.
 */
export const roleListCursor = defineListCursor({
  operationId: "API-ADM-ROL-001",
  keys: z.tuple([z.string().regex(MICRO_UTC)]),
});
/** The query values a cursor is bound to (plan D-3): the normalized filter only, no `limit` or `cursor`, no Profile scope. */
export type RoleListQueryLike = Partial<
  Record<"role" | "state" | "target_profile_ref" | "granted_from" | "granted_to", string>
>;
export const roleListBinding = (query: RoleListQueryLike = {}) =>
  listCursorBinding({ limit: 30, ...query });
/** A cursor the Operation would issue after the row at (`sortKey`, `roleAssignmentRef`) for a query with this filter. */
export const issueRoleCursor = (
  position: { sortKey: string; roleAssignmentRef: string },
  query: RoleListQueryLike = {},
  key: CursorKey = LIST_KEY,
): string =>
  roleListCursor.encode(
    key,
    { keys: [position.sortKey], publicRef: position.roleAssignmentRef },
    roleListBinding(query),
  );
/** What a cursor of the Operation carries once opened with the right key, Operation and filter (or `undefined`). */
export const openRoleCursor = (
  token: string,
  query: RoleListQueryLike = {},
  key: CursorKey = LIST_KEY,
): { sortKey: string; roleAssignmentRef: string } | undefined => {
  const result = roleListCursor.decode(key, token, roleListBinding(query));
  return result.ok
    ? { sortKey: result.position.keys[0], roleAssignmentRef: result.position.publicRef }
    : undefined;
};

// ---- The store --------------------------------------------------------------------------------------------------------

export type RoleFaultPoint =
  | "FP.DB.INSIDE_STATEMENT"
  | "ROLE.STORE_THROWS"
  | "ROLE.STATEMENT_TIMEOUT"
  /** PR-L2-4b: `recordDenial` answers `failed` (the denial audit could not be written; plan C1, harness own point). */
  | "ROLE.DENIAL_UNAVAILABLE"
  /** PR-L2-4b: `recordDenial` throws (harness own point). */
  | "ROLE.DENIAL_THROWS";

export interface RecordingRoleAssignmentStore {
  /** Every call of `list`, in order. */
  readonly listCalls: RoleAssignmentListInputLike[];
  /**
   * By default the stored rows that match the filter (role and state equal, the target Profile equal, `granted_at` from
   * and to inclusive), in the SPEC-110 §48.3.7 order (`sortKey` desc, then `roleAssignmentRef` desc), after `page.after`
   * (strictly smaller), `limit + 1` read and `limit` returned with `hasMore`. `setList` changes what it answers.
   */
  list(
    filter: RoleAssignmentFilterLike,
    page: RoleAssignmentPageLike,
  ): Promise<RoleAssignmentListLike>;
  inject(point: RoleFaultPoint | undefined): void;
  /** Replaces the rows the stub holds (copies). */
  setRows(rows: RoleAssignmentRowLike[]): void;
  /** Makes `list` answer this result whatever the input is (`undefined` restores the store behaviour). */
  setList(result: RoleAssignmentListLike | undefined): void;

  // ---- PR-L2-4b: the mutation half of the store (plan C1 "harness に足すもの", C4 `RoleAssignmentMutationStore`) ----
  /** Every call of `grant` / `deactivate` / `findForDeactivation` / `recordDenial`, in order (copies). */
  readonly grantCalls: RoleGrantInputLike[];
  readonly deactivateCalls: RoleDeactivateInputLike[];
  readonly lookupCalls: string[];
  readonly denialCalls: RoleDenialInputLike[];
  /** The four mutation functions and `list` by name, in call order. */
  readonly sequence: RoleStoreCall[];
  /** `grant` + `deactivate`: the calls that write (or may write) a Role Assignment. */
  mutations(): number;
  grant(input: RoleGrantInputLike): Promise<RoleGrantResultLike>;
  deactivate(input: RoleDeactivateInputLike): Promise<RoleDeactivateResultLike>;
  findForDeactivation(roleAssignmentRef: string): Promise<RoleLookupLike>;
  recordDenial(input: RoleDenialInputLike): Promise<RoleDenialResultLike>;
  /** Makes `grant` answer this result (or what the function makes of the input); `undefined` restores a `created` row. */
  setGrant(
    result: RoleGrantResultLike | ((input: RoleGrantInputLike) => RoleGrantResultLike) | undefined,
  ): void;
  /** Makes `deactivate` answer this result; `undefined` restores a `revoked` row. */
  setDeactivate(
    result:
      | RoleDeactivateResultLike
      | ((input: RoleDeactivateInputLike) => RoleDeactivateResultLike)
      | undefined,
  ): void;
  /** Makes `findForDeactivation` answer this result; `undefined` restores a `found` STAFF assignment of TARGET_PROFILE_REF. */
  setLookup(result: RoleLookupLike | undefined): void;
  /** Makes `recordDenial` answer this result; `undefined` restores `written`. */
  setDenial(result: RoleDenialResultLike | undefined): void;
}

// ---- PR-L2-4b: the contract of the mutation store (declared by C1; C3 / C4 follow these names) -----------------------------
//
// The plan (C1, "harness に足すもの" and C4) names the four functions, `findForDeactivation(ref)` and the result words
// (`created`, `existing`, `replay`, `revoked`, `already_revoked`, `reused`, `not_found`, `self`, `actor_revoked`,
// `last_administrator`, `unavailable`, `commit_unknown`; `written` / `failed`; `found` / `not_found` / `unavailable`); this file
// names the fields (camelCase, as the other repositories do) the way PR-L1-2e-3 declared `OrderCancellationStoreLike`. The ports
// are declared here, not imported, because the production types do not exist before C3 / C4. The DB tests that go through HTTP
// do not depend on these names; the two repository-level cases (TC-DB-008-002) do, through `grantInput` / `deactivateInput`.

export interface RoleTransportClaimLike {
  principalProfileRef: string;
  operationId: string;
  keyDigest: Uint8Array;
  requestDigest: Uint8Array;
}
/** What the Audit Event of the Operation carries from the request (SPEC-160 §33: request_id and operation_execution_id). */
export interface RoleAuditContextLike {
  requestId: string;
  operationExecutionId: string;
}
export interface RoleGrantInputLike {
  claim: RoleTransportClaimLike;
  /** The Public Reference of the Administrator who grants (the Principal's Business Profile). */
  actorProfileRef: string;
  targetProfileRef: string;
  role: RoleLike;
  audit: RoleAuditContextLike;
}
export interface RoleDeactivateInputLike {
  claim: RoleTransportClaimLike;
  actorProfileRef: string;
  roleAssignmentRef: string;
  /** What `findForDeactivation` answered for the reference (it does not change: plan C3). */
  targetProfileRef: string;
  role: RoleLike;
  audit: RoleAuditContextLike;
}
export type RoleGrantResultLike =
  | { status: "created" | "existing" | "replay"; assignment: RoleAssignmentRowLike }
  | {
      status: "reused" | "not_found" | "self" | "actor_revoked" | "commit_unknown" | "unavailable";
    };
export type RoleDeactivateResultLike =
  | { status: "revoked" | "already_revoked" | "replay"; assignment: RoleAssignmentRowLike }
  | {
      status:
        | "reused"
        | "self"
        | "actor_revoked"
        | "last_administrator"
        | "commit_unknown"
        | "unavailable";
    };
export type RoleLookupLike =
  | { kind: "found"; roleAssignmentRef: string; targetProfileRef: string; role: RoleLike }
  | { kind: "not_found" }
  | { kind: "unavailable" };
/** SPEC-160 §24 safe reason codes the Operations use (plan D-9). */
export type RoleDenialReason =
  | "AUTHORIZATION_DENIED"
  | "LAST_ADMINISTRATOR_PROTECTION"
  | "CAPABILITY_DENIED";
export interface RoleDenialInputLike {
  operationId: "API-ADM-ROL-001" | "API-ADM-ROL-002" | "API-ADM-ROL-003";
  requestId: string;
  operationExecutionId: string;
  /** A Capability denial: STAFF when the Principal holds the Staff Role, else AUTHENTICATED_USER; otherwise ADMINISTRATOR. */
  actorType: "ADMINISTRATOR" | "STAFF" | "AUTHENTICATED_USER";
  actorProfileRef: string;
  /** ADMINISTRATOR for a refusal after the guard; null for a Capability denial (no Role was used to authorize; OBS-COR-010). */
  effectiveRole: "ADMINISTRATOR" | null;
  reasonCode: RoleDenialReason;
  /** The Public Reference of the Role Assignment the request named, or null (a grant has none yet; a Capability denial names none). */
  targetRef: string | null;
  /** `role` and `target_profile_ref` of the safe summary, or null for a Capability denial. */
  summary: { role: RoleLike; targetProfileRef: string } | null;
}
export type RoleDenialResultLike =
  | { status: "written" }
  | { status: "failed"; failure: "temporary" | "unexpected" };
export type RoleStoreCall = "list" | "grant" | "deactivate" | "lookup" | "denial";

/** A copy of a mutation input for the call log (structuredClone turns a Buffer into a plain Uint8Array; the digests are put back). */
function copyMutation<T extends { claim: RoleTransportClaimLike }>(input: T): T {
  const copy = structuredClone(input);
  copy.claim.keyDigest = Buffer.from(input.claim.keyDigest);
  copy.claim.requestDigest = Buffer.from(input.claim.requestDigest);
  return copy;
}

export function createRecordingRoleAssignmentStore(
  initial: RoleAssignmentRowLike[] = [],
): RecordingRoleAssignmentStore {
  let rows: RoleAssignmentRowLike[] = [];
  let listResult: RoleAssignmentListLike | undefined;
  let fault: RoleFaultPoint | undefined;
  const listCalls: RoleAssignmentListInputLike[] = [];
  const grantCalls: RoleGrantInputLike[] = [];
  const deactivateCalls: RoleDeactivateInputLike[] = [];
  const lookupCalls: string[] = [];
  const denialCalls: RoleDenialInputLike[] = [];
  const sequence: RoleStoreCall[] = [];
  let grantResult: Parameters<RecordingRoleAssignmentStore["setGrant"]>[0];
  let deactivateResult: Parameters<RecordingRoleAssignmentStore["setDeactivate"]>[0];
  let lookupResult: RoleLookupLike | undefined;
  let denialResult: RoleDenialResultLike | undefined;
  const throwsIfInjected = () => {
    if (fault === "ROLE.STORE_THROWS") throw new Error("synthetic role assignment store failure");
    if (fault === "ROLE.STATEMENT_TIMEOUT")
      throw Object.assign(new Error("synthetic role assignment store failure"), { code: "57014" });
  };
  const setRows = (next: RoleAssignmentRowLike[]) => {
    rows = next.map((row) => structuredClone(row));
  };
  setRows(initial);
  return {
    listCalls,
    grantCalls,
    deactivateCalls,
    lookupCalls,
    denialCalls,
    sequence,
    mutations: () => grantCalls.length + deactivateCalls.length,
    setGrant: (result) => {
      grantResult = typeof result === "object" ? structuredClone(result) : result;
    },
    setDeactivate: (result) => {
      deactivateResult = typeof result === "object" ? structuredClone(result) : result;
    },
    setLookup: (result) => {
      lookupResult = result === undefined ? undefined : structuredClone(result);
    },
    setDenial: (result) => {
      denialResult = result === undefined ? undefined : structuredClone(result);
    },
    async grant(input) {
      sequence.push("grant");
      grantCalls.push(copyMutation(input));
      throwsIfInjected();
      if (fault === "FP.DB.INSIDE_STATEMENT") return { status: "unavailable" };
      const planned = typeof grantResult === "function" ? grantResult(input) : grantResult;
      if (planned !== undefined) return structuredClone(planned);
      return {
        status: "created",
        assignment: assignmentRow(9, {
          targetProfileRef: input.targetProfileRef,
          role: input.role,
          grantedByProfileRef: input.actorProfileRef,
        }),
      };
    },
    async deactivate(input) {
      sequence.push("deactivate");
      deactivateCalls.push(copyMutation(input));
      throwsIfInjected();
      if (fault === "FP.DB.INSIDE_STATEMENT") return { status: "unavailable" };
      const planned =
        typeof deactivateResult === "function" ? deactivateResult(input) : deactivateResult;
      if (planned !== undefined) return structuredClone(planned);
      return {
        status: "revoked",
        assignment: assignmentRow(8, {
          roleAssignmentRef: input.roleAssignmentRef,
          targetProfileRef: input.targetProfileRef,
          role: input.role,
          state: "REVOKED",
          revokedAt: at(9),
          grantedByProfileRef: ref(0x901),
          revokedByProfileRef: input.actorProfileRef,
        }),
      };
    },
    async findForDeactivation(roleAssignmentRef) {
      sequence.push("lookup");
      lookupCalls.push(roleAssignmentRef);
      throwsIfInjected();
      if (fault === "FP.DB.INSIDE_STATEMENT") return { kind: "unavailable" };
      if (lookupResult !== undefined) return structuredClone(lookupResult);
      return {
        kind: "found",
        roleAssignmentRef,
        targetProfileRef: TARGET_PROFILE_REF,
        role: "STAFF",
      };
    },
    async recordDenial(input) {
      sequence.push("denial");
      denialCalls.push(structuredClone(input));
      if (fault === "ROLE.DENIAL_THROWS") throw new Error("synthetic denial audit failure");
      if (fault === "ROLE.DENIAL_UNAVAILABLE") return { status: "failed", failure: "temporary" };
      return structuredClone(denialResult ?? { status: "written" });
    },
    setRows,
    setList: (result) => {
      listResult = result === undefined ? undefined : structuredClone(result);
    },
    inject: (point) => {
      fault = point;
    },
    async list(filter, page): Promise<RoleAssignmentListLike> {
      sequence.push("list");
      listCalls.push(
        structuredClone({
          filter,
          page: { after: page.after, limit: page.limit },
        }),
      );
      if (fault === "ROLE.STORE_THROWS") throw new Error("synthetic role assignment store failure");
      if (fault === "ROLE.STATEMENT_TIMEOUT")
        throw Object.assign(new Error("synthetic role assignment store failure"), {
          code: "57014",
        });
      if (fault === "FP.DB.INSIDE_STATEMENT") return { kind: "unavailable" };
      if (listResult !== undefined) return structuredClone(listResult);
      // Microsecond precision: the canonical instants and the sort keys are UTC strings of six fractional digits. A granted_from
      // rounded up past year 9999 has five year digits: padding every year to five keeps the text order the time order.
      const asKey = (instant: string): string => instant.padStart(28, "0");
      const from = filter.grantedFrom === undefined ? undefined : asKey(filter.grantedFrom);
      const to = filter.grantedTo === undefined ? undefined : asKey(filter.grantedTo);
      const matched = rows
        .filter(
          (row) =>
            (filter.role === undefined || row.role === filter.role) &&
            (filter.state === undefined || row.state === filter.state) &&
            (filter.targetProfileRef === undefined ||
              row.targetProfileRef === filter.targetProfileRef) &&
            (from === undefined || asKey(row.sortKey) >= from) &&
            (to === undefined || asKey(row.sortKey) <= to),
        )
        .filter(
          (row) =>
            page.after === undefined ||
            row.sortKey < page.after.grantedAt ||
            (row.sortKey === page.after.grantedAt &&
              row.roleAssignmentRef < page.after.roleAssignmentRef),
        )
        .sort((a, b) =>
          a.sortKey === b.sortKey
            ? a.roleAssignmentRef < b.roleAssignmentRef
              ? 1
              : -1
            : a.sortKey < b.sortKey
              ? 1
              : -1,
        );
      return {
        kind: "listed",
        assignments: structuredClone(matched.slice(0, page.limit)),
        hasMore: matched.length > page.limit,
      };
    },
  };
}

// ---- The rig ----------------------------------------------------------------------------------------------------------

export interface RoleAssignmentRigOptions {
  /** Pass no `roleAssignments` dependency to createApp (fail-closed case: 503). */
  readonly omitStore?: boolean;
  readonly store?: RecordingRoleAssignmentStore;
  /** The Principal source's answer (default: a verified Administrator). */
  readonly principal?: () => PrincipalRecord;
  /** Pass no `listCursorKey` to createApp (the list fails closed: 503, INF-SEC-007). */
  readonly omitCursorKey?: boolean;
  /** The app's list cursor key (default: fill 13, version 1). */
  readonly cursorKey?: CursorKey;
  readonly overrides?: Record<string, unknown>;
  /** More createApp dependencies (for example the audit write failure metrics). */
  readonly dependencies?: Record<string, unknown>;
  readonly drain?: boolean;
  readonly allowedHosts?: readonly string[];
}
export interface RoleAssignmentRig extends OwnerOrderRig {
  readonly roles: RecordingRoleAssignmentStore;
  /** GET /api/v1/admin/role-assignments{query} with the Bearer token unless `headers` replaces it. */
  listRoles(query?: string, headers?: Record<string, string>): Promise<Response>;
  /**
   * POST /api/v1/admin/role-assignments (API-ADM-ROL-002) with the Bearer token, the Origin and `Idempotency-Key: key`
   * (`null` leaves the header out). A header set to `undefined` in `headers` is left out too.
   */
  grantRole(
    body: unknown,
    key?: string | null,
    headers?: Record<string, string | undefined>,
  ): Promise<Response>;
  /** The same with a raw string body (so that JSON escapes and duplicate keys can be sent verbatim). */
  grantRaw(
    body: string | Uint8Array<ArrayBuffer>,
    key?: string | null,
    headers?: Record<string, string | undefined>,
  ): Promise<Response>;
  /** POST /api/v1/admin/role-assignments/{ref}/deactivate (API-ADM-ROL-003); the body is empty (`{}`). */
  deactivateRole(
    roleAssignmentRef: string,
    key?: string | null,
    headers?: Record<string, string | undefined>,
  ): Promise<Response>;
  /** The same with a raw string body (PR-L2-4b F-1: an empty body, duplicate keys, a field the strict `{}` refuses). */
  deactivateRaw(
    roleAssignmentRef: string,
    body: string | Uint8Array<ArrayBuffer>,
    key?: string | null,
    headers?: Record<string, string | undefined>,
  ): Promise<Response>;
  /** Stage 3 counters written for the role_assignment class (SEC-ABU-029: none for a request refused before Stage 3). */
  stage3Keys(): string[];
}

/** The headers of a mutation request: the Bearer token, the Origin, JSON and the key; `undefined` values are left out. */
export const mutationHeaders = (
  key: string | null,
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

/** createApp with a recording Role Assignment store, the in-memory rate limit and a stub Principal source. */
export function roleAssignmentRig(options: RoleAssignmentRigOptions = {}): RoleAssignmentRig {
  const roles = options.store ?? createRecordingRoleAssignmentStore();
  const base = ownerOrderRig({
    principal: options.principal ?? (() => rolePrincipal("admin")),
    ...(options.omitCursorKey === undefined ? {} : { omitCursorKey: options.omitCursorKey }),
    ...(options.cursorKey === undefined ? {} : { cursorKey: options.cursorKey }),
    ...(options.overrides === undefined ? {} : { overrides: options.overrides }),
    ...(options.drain === undefined ? {} : { drain: options.drain }),
    ...(options.allowedHosts === undefined ? {} : { allowedHosts: options.allowedHosts }),
    dependencies: {
      ...(options.omitStore ? {} : { roleAssignments: roles }),
      ...(options.dependencies ?? {}),
    },
  });
  return {
    ...base,
    roles,
    listRoles: (query = "", headers = bearer) => base.send(rolPath(query), { headers }),
    grantRaw: (body, key = KEY, headers = {}) =>
      base.send(ROL_PATH, { method: "POST", headers: mutationHeaders(key, headers), body }),
    grantRole: (body, key = KEY, headers = {}) =>
      base.send(ROL_PATH, {
        method: "POST",
        headers: mutationHeaders(key, headers),
        body: JSON.stringify(body),
      }),
    deactivateRole: (roleAssignmentRef, key = KEY, headers = {}) =>
      base.send(deactivatePath(roleAssignmentRef), {
        method: "POST",
        headers: mutationHeaders(key, headers),
        body: "{}",
      }),
    deactivateRaw: (roleAssignmentRef, body, key = KEY, headers = {}) =>
      base.send(deactivatePath(roleAssignmentRef), {
        method: "POST",
        headers: mutationHeaders(key, headers),
        body,
      }),
    stage3Keys: () =>
      base.trs.store
        .keys()
        .filter(
          (name) => name.includes("role_assignment.profile") && base.trs.store.count(name) > 0,
        ),
  };
}

/** Rows of the store (owned by nobody: the Operation lists every Role Assignment), newest first as the list shows them. */
export const threeAssignments = (): RoleAssignmentRowLike[] => [
  assignmentRow(1),
  assignmentRow(2),
  assignmentRow(3),
];

/** The security events of a rig that are fail-closed refusals (SPEC-160 §22.2), as the control category and error code. */
export const failClosedOf = (records: Record<string, unknown>[]) =>
  records
    .filter((record) => record.event_name === "security.fail_closed.triggered")
    .map((record) => ({
      control_category: record.control_category,
      error_code: record.error_code,
    }));
/** The `authorization.decision.completed` events with an error code (a refused Capability: CAPABILITY_DENIED). */
export const capabilityDenials = (records: Record<string, unknown>[]) =>
  records.filter(
    (record) =>
      record.event_name === "authorization.decision.completed" &&
      record.error_code === "CAPABILITY_DENIED",
  );

// ---- PR-L2-4b: expectations the route must meet --------------------------------------------------------------------------

/** The claim the route must hand the store for a grant (API-IDM-005: the body is the lower-case `target_profile_ref` and the role). */
export const expectedGrantClaim = (
  targetProfileRef: string,
  role: RoleLike,
  key: string = KEY,
  profileRef: string = PROFILE_REF,
): RoleTransportClaimLike => ({
  principalProfileRef: profileRef,
  operationId: "API-ADM-ROL-002",
  keyDigest: keyDigest(key),
  requestDigest: requestDigest({
    params: {},
    query: {},
    body: { target_profile_ref: targetProfileRef.toLowerCase(), role },
  }),
});
/** The claim for a deactivation (API-IDM-005: the lower-case path parameter, no query, the empty body). */
export const expectedDeactivateClaim = (
  roleAssignmentRef: string,
  key: string = KEY,
  profileRef: string = PROFILE_REF,
): RoleTransportClaimLike => ({
  principalProfileRef: profileRef,
  operationId: "API-ADM-ROL-003",
  keyDigest: keyDigest(key),
  requestDigest: requestDigest({
    params: { role_assignment_ref: roleAssignmentRef.toLowerCase() },
    query: {},
    body: {},
  }),
});

const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isUuidText = (value: unknown): boolean =>
  typeof value === "string" && UUID_TEXT.test(value);

/** `authorization.last_admin_protection.triggered` events (SPEC-160 §24, OBS-AUTH-004). */
export const lastAdminProtections = (records: Record<string, unknown>[]) =>
  records.filter((record) => record.event_name === "authorization.last_admin_protection.triggered");
/** `observability.audit.write_failed` events (SPEC-160 §36.3). */
export const auditWriteFailures = (records: Record<string, unknown>[]) =>
  records.filter((record) => record.event_name === "observability.audit.write_failed");

// ---- PR-L2-4b: createApp on a real repository (the DB tests) -------------------------------------------------------------

export interface RoleDbAppOptions {
  /** The repository under test (`createRoleAssignmentRepository(pool)`, or the same on a wrapped pool). */
  readonly store: unknown;
  /** The Business Profile the stub Principal source reports: its Public Reference and Auth Subject. */
  readonly actor: { ref: string; authSubject: string };
  /** The Roles the stub Principal source reports on each request (default: ADMINISTRATOR). */
  readonly roles?: () => readonly string[];
  /** The real Principal source (`createPrincipalRepository(pool)`) instead of the stub (TC-INV-010-08-002). */
  readonly principalStore?: PrincipalStore;
  readonly overrides?: Record<string, unknown>;
  readonly cursorKey?: CursorKey;
}
export interface RoleDbApp {
  readonly records: Record<string, unknown>[];
  readonly trs: ReturnType<typeof createTestRateLimit>;
  grant(
    body: unknown,
    key?: string | null,
    headers?: Record<string, string | undefined>,
  ): Promise<Response>;
  deactivate(
    roleAssignmentRef: string,
    key?: string | null,
    headers?: Record<string, string | undefined>,
  ): Promise<Response>;
  list(query?: string): Promise<Response>;
}

/**
 * createApp on a real Role Assignment repository, the in-memory rate limit (one per app, so that a race has no shared limiter)
 * and a recording logger. The verifier names the actor's Auth Subject; the Principal source is the stub (a verified Business
 * Profile with the Roles of `roles()`) unless `principalStore` is given.
 */
export function roleDbApp(options: RoleDbAppOptions): RoleDbApp {
  const records: Record<string, unknown>[] = [];
  const trs = createTestRateLimit({ overrides: options.overrides ?? {} });
  const logger = createLogger(
    { service: "API", environment: "test", actor_type: "GUEST" },
    (line) => {
      records.push(JSON.parse(line) as Record<string, unknown>);
    },
  );
  const verifier: TokenVerifier = { verify: async () => ({ subject: options.actor.authSubject }) };
  const stub: PrincipalStore = {
    findByAuthSubject: async () => ({
      directory: { authSubject: options.actor.authSubject, emailVerified: true },
      profile: {
        id: "1",
        publicRef: options.actor.ref,
        authSubject: options.actor.authSubject,
      },
      roles: [...(options.roles?.() ?? ["ADMINISTRATOR"])],
    }),
  };
  const app = createApp({
    webOrigin: WEB,
    ready: async () => true,
    logger,
    rateLimit: trs.rateLimit,
    auth: { verifier, store: options.principalStore ?? stub },
    // Spread, so that this file compiles before AppDependencies carries the mutation port (PR-L2-4b C4).
    ...{ roleAssignments: options.store, listCursorKey: options.cursorKey ?? LIST_KEY },
  } as unknown as Parameters<typeof createApp>[0]);
  const send = async (path: string, init: RequestInit): Promise<Response> =>
    app.request(`${API}${path}`, init, peer());
  return {
    records,
    trs,
    grant: (body, key = KEY, headers = {}) =>
      send(ROL_PATH, {
        method: "POST",
        headers: mutationHeaders(key, headers),
        body: JSON.stringify(body),
      }),
    deactivate: (roleAssignmentRef, key = KEY, headers = {}) =>
      send(deactivatePath(roleAssignmentRef), {
        method: "POST",
        headers: mutationHeaders(key, headers),
        body: "{}",
      }),
    list: (query = "") => send(rolPath(query), { headers: bearer }),
  };
}

/** What a repository-level case (TC-DB-008-002) hands `grant`: the claim, the actor, the target and the audit context. */
export const grantInput = (
  actorProfileRef: string,
  targetProfileRef: string,
  role: RoleLike,
  key: string = KEY,
): RoleGrantInputLike => ({
  claim: expectedGrantClaim(targetProfileRef, role, key, actorProfileRef),
  actorProfileRef,
  targetProfileRef,
  role,
  audit: {
    requestId: "00000000-0000-4000-8000-0000000000f1",
    operationExecutionId: "00000000-0000-4000-8000-0000000000f2",
  },
});
export const deactivateInput = (
  actorProfileRef: string,
  assignment: { roleAssignmentRef: string; targetProfileRef: string; role: RoleLike },
  key: string = KEY,
): RoleDeactivateInputLike => ({
  claim: expectedDeactivateClaim(assignment.roleAssignmentRef, key, actorProfileRef),
  actorProfileRef,
  ...assignment,
  audit: {
    requestId: "00000000-0000-4000-8000-0000000000f3",
    operationExecutionId: "00000000-0000-4000-8000-0000000000f4",
  },
});
