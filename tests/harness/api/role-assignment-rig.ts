// Test double and rig for API-ADM-ROL-001 (PR-L2-4a, SPEC-110 §48, §48.3.7, §12, UCR-110-024). Test only: a recording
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
import {
  type CursorKey,
  defineListCursor,
  listCursorBinding,
} from "../../../apps/api/src/api/pagination.ts";
import type { PrincipalRecord } from "../../../packages/auth/src/index.ts";
import {
  bearer,
  LIST_KEY,
  MICRO_UTC,
  type OwnerOrderRig,
  ownerOrderRig,
  PROFILE_REF,
  principalRow,
  ref,
  sortKeyOf,
} from "./owner-order-detail.ts";

export { bearer, LIST_KEY, MICRO_UTC, PROFILE_REF, principalRow, ref, sortKeyOf };

/** API-ADM-ROL-001 (SPEC-110 §48). */
export const ROL_PATH = "/api/v1/admin/role-assignments";
export const rolPath = (query = ""): string => `${ROL_PATH}${query}`;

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
  | "ROLE.STATEMENT_TIMEOUT";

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
}

export function createRecordingRoleAssignmentStore(
  initial: RoleAssignmentRowLike[] = [],
): RecordingRoleAssignmentStore {
  let rows: RoleAssignmentRowLike[] = [];
  let listResult: RoleAssignmentListLike | undefined;
  let fault: RoleFaultPoint | undefined;
  const listCalls: RoleAssignmentListInputLike[] = [];
  const setRows = (next: RoleAssignmentRowLike[]) => {
    rows = next.map((row) => structuredClone(row));
  };
  setRows(initial);
  return {
    listCalls,
    setRows,
    setList: (result) => {
      listResult = result === undefined ? undefined : structuredClone(result);
    },
    inject: (point) => {
      fault = point;
    },
    async list(filter, page): Promise<RoleAssignmentListLike> {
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
  readonly drain?: boolean;
  readonly allowedHosts?: readonly string[];
}
export interface RoleAssignmentRig extends OwnerOrderRig {
  readonly roles: RecordingRoleAssignmentStore;
  /** GET /api/v1/admin/role-assignments{query} with the Bearer token unless `headers` replaces it. */
  listRoles(query?: string, headers?: Record<string, string>): Promise<Response>;
}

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
    dependencies: options.omitStore ? {} : { roleAssignments: roles },
  });
  return {
    ...base,
    roles,
    listRoles: (query = "", headers = bearer) => base.send(rolPath(query), { headers }),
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
