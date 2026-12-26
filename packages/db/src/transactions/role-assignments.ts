// SPEC-110 §48 API-ADM-ROL-001 (UCR-110-024, §48.3.7, §12), SPEC-100 app.role_assignments: the Administrator's list of
// Role Assignments. ONE autocommit statement (no transaction, no lock, no write). The Operation is not scoped to an owner:
// who may read is decided by the Role and Capability guard before this module is reached (AR-ROLE-006), so the statement
// has no actor parameter. Every filter is a bound parameter of one constant statement text. The order is
// `granted_at DESC, public_ref DESC`; the next page is a keyset after the (microsecond granted_at, public_ref) position and
// `limit + 1` rows are read to know `hasMore`. The period filters compare the instant the client sent, both ends inclusive.
// Only Public References leave this module (a granter and a revoker are the Business Profiles' Public References; no Email,
// display name, Auth Subject or internal id is selected). A failure is logged here once under `role_assignments.list`, and a
// temporary one is `unavailable`, never an empty page (REL-DB-009).

import { performance } from "node:perf_hooks";
import type { Pool } from "pg";
import { isDatabaseTemporaryFailure, typeDirectQueryFailure } from "../errors.ts";
import { logDirectQueryFailure } from "../observability.ts";

export type RoleAssignmentRoleValue = "STAFF" | "ADMINISTRATOR";
export type RoleAssignmentStateValue = "ACTIVE" | "REVOKED";

export type RoleAssignmentListFilter = {
  role?: RoleAssignmentRoleValue | undefined;
  state?: RoleAssignmentStateValue | undefined;
  /** The Public Reference of the target Business Profile, lower case. */
  targetProfileRef?: string | undefined;
  /** An instant as the client sent it (year 0000 is 1 BC: postgresInstant); the comparison is inclusive. */
  grantedFrom?: string | undefined;
  /** An instant as the client sent it (year 0000 is 1 BC: postgresInstant); the comparison is inclusive. */
  grantedTo?: string | undefined;
};

export type RoleAssignmentListPage = {
  /** Continue after this position (`grantedAt` is the microsecond sort key); undefined is the first page. */
  after: { grantedAt: string; roleAssignmentRef: string } | undefined;
  /** 1 to 100. */
  limit: number;
};

export type RoleAssignmentRow = {
  roleAssignmentRef: string;
  targetProfileRef: string;
  role: RoleAssignmentRoleValue;
  state: RoleAssignmentStateValue;
  /** `YYYY-MM-DDTHH:mm:ss.sssZ`. */
  grantedAt: string;
  /** `YYYY-MM-DDTHH:mm:ss.ffffffZ`: the position of the next page. */
  sortKey: string;
  /** `YYYY-MM-DDTHH:mm:ss.sssZ`, or null while ACTIVE. */
  revokedAt: string | null;
  grantedByProfileRef: string | null;
  revokedByProfileRef: string | null;
};

export type RoleAssignmentList =
  | { kind: "listed"; assignments: RoleAssignmentRow[]; hasMore: boolean }
  | { kind: "unavailable" };

const LIST_QUERY = "role_assignments.list";
const wireTime = (column: string, precision: "MS" | "US") =>
  `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.${precision}"Z"')`;

/**
 * The PostgreSQL input form of a canonical filter instant (`YYYY-MM-DDTHH:MM:SS.ffffffZ`, or `10000-01-01T00:00:00.000000Z`
 * after a round-up). PostgreSQL reads a year of five digits as written but has no year 0: ISO 8601 year 0000 is 1 BC, written
 * `0001-...Z BC`. Every other year is passed as written (SPEC-110 §48.3, UCR-110-025 item 5).
 */
export function postgresInstant(canonical: string): string {
  return canonical.startsWith("0000-") ? `0001-${canonical.slice(5)} BC` : canonical;
}

const LIST_STATEMENT = `
  SELECT ra.public_ref::text AS role_assignment_ref, t.public_ref::text AS target_profile_ref, ra.role, ra.state,
    ${wireTime("ra.granted_at", "MS")} AS granted_at,
    ${wireTime("ra.granted_at", "US")} AS sort_key,
    ${wireTime("ra.revoked_at", "MS")} AS revoked_at,
    g.public_ref::text AS granted_by_profile_ref, v.public_ref::text AS revoked_by_profile_ref
  FROM app.role_assignments ra
  JOIN app.business_profiles t ON t.id = ra.profile_id
  LEFT JOIN app.business_profiles g ON g.id = ra.granted_by_profile_id
  LEFT JOIN app.business_profiles v ON v.id = ra.revoked_by_profile_id
  WHERE ($1::text IS NULL OR ra.role = $1::text)
    AND ($2::text IS NULL OR ra.state = $2::text)
    AND ($3::uuid IS NULL OR t.public_ref = $3::uuid)
    AND ($4::timestamptz IS NULL OR ra.granted_at >= $4::timestamptz)
    AND ($5::timestamptz IS NULL OR ra.granted_at <= $5::timestamptz)
    AND ($6::timestamptz IS NULL OR (ra.granted_at, ra.public_ref) < ($6::timestamptz, $7::uuid))
  ORDER BY ra.granted_at DESC, ra.public_ref DESC
  LIMIT $8::int`;

type ListStatementRow = {
  role_assignment_ref: string;
  target_profile_ref: string;
  role: RoleAssignmentRoleValue;
  state: RoleAssignmentStateValue;
  granted_at: string;
  sort_key: string;
  revoked_at: string | null;
  granted_by_profile_ref: string | null;
  revoked_by_profile_ref: string | null;
};

export function createRoleAssignmentRepository(pool: Pool) {
  return {
    /** API-ADM-ROL-001. One page of Role Assignments, newest first; reads `limit + 1` rows to know whether there is more. */
    async list(
      filter: RoleAssignmentListFilter,
      page: RoleAssignmentListPage,
    ): Promise<RoleAssignmentList> {
      if (!Number.isInteger(page.limit) || page.limit < 1 || page.limit > 100)
        throw new RangeError("limit must be an integer from 1 to 100");
      const startedAt = performance.now();
      let rows: ListStatementRow[];
      try {
        const result = await pool.query<ListStatementRow>(LIST_STATEMENT, [
          filter.role ?? null,
          filter.state ?? null,
          filter.targetProfileRef ?? null,
          filter.grantedFrom === undefined ? null : postgresInstant(filter.grantedFrom),
          filter.grantedTo === undefined ? null : postgresInstant(filter.grantedTo),
          page.after?.grantedAt ?? null,
          page.after?.roleAssignmentRef ?? null,
          page.limit + 1,
        ]);
        rows = result.rows;
      } catch (error) {
        const typed = typeDirectQueryFailure(error);
        logDirectQueryFailure(pool, typed, { queryName: LIST_QUERY, startedAt });
        if (isDatabaseTemporaryFailure(typed)) return { kind: "unavailable" };
        throw error;
      }
      return {
        kind: "listed",
        hasMore: rows.length > page.limit,
        assignments: rows.slice(0, page.limit).map((row) => ({
          roleAssignmentRef: row.role_assignment_ref,
          targetProfileRef: row.target_profile_ref,
          role: row.role,
          state: row.state,
          grantedAt: row.granted_at,
          sortKey: row.sort_key,
          revokedAt: row.revoked_at,
          grantedByProfileRef: row.granted_by_profile_ref,
          revokedByProfileRef: row.revoked_by_profile_ref,
        })),
      };
    },
  };
}
