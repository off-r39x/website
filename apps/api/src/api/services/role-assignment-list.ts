// SPEC-110 §48 API-ADM-ROL-001 application service: the Administrator's Role Assignment list. No hono, ApiFailure, routes,
// middleware or pagination here (DEV-DEP-001): the route decodes and encodes the cursor and maps the result to HTTP, this layer
// passes the filter and the position only. The store is a structural port; this layer does not import db.
import type { ServiceResult } from "./result.ts";

export type RoleAssignmentListRecord = {
  roleAssignmentRef: string;
  targetProfileRef: string;
  role: "STAFF" | "ADMINISTRATOR";
  state: "ACTIVE" | "REVOKED";
  /** Milliseconds, `YYYY-MM-DDTHH:mm:ss.sssZ`. */
  grantedAt: string;
  /** Microseconds, `YYYY-MM-DDTHH:mm:ss.ffffffZ`: the position of the next page. */
  sortKey: string;
  /** Milliseconds, or null while ACTIVE. */
  revokedAt: string | null;
  grantedByProfileRef: string | null;
  revokedByProfileRef: string | null;
};

export type RoleAssignmentListFilter = {
  role?: "STAFF" | "ADMINISTRATOR" | undefined;
  state?: "ACTIVE" | "REVOKED" | undefined;
  targetProfileRef?: string | undefined;
  grantedFrom?: string | undefined;
  grantedTo?: string | undefined;
};

export type RoleAssignmentListPosition = { grantedAt: string; roleAssignmentRef: string };

/** Port. Structurally satisfied by the @off-r39x/db repository, which reads `limit + 1` rows. */
export interface RoleAssignmentListStore {
  list(
    filter: RoleAssignmentListFilter,
    page: { after: RoleAssignmentListPosition | undefined; limit: number },
  ): Promise<
    | { kind: "listed"; assignments: readonly RoleAssignmentListRecord[]; hasMore: boolean }
    | { kind: "unavailable" }
  >;
}

/** The Role Assignment summary (SPEC-110 §48, UCR-110-024): the eight keys, built field by field. */
export function roleAssignmentSummaryOf(row: RoleAssignmentListRecord): Record<string, unknown> {
  return {
    role_assignment_ref: row.roleAssignmentRef,
    target_profile_ref: row.targetProfileRef,
    role: row.role,
    state: row.state,
    granted_at: row.grantedAt,
    revoked_at: row.revokedAt,
    granted_by_profile_ref: row.grantedByProfileRef,
    revoked_by_profile_ref: row.revokedByProfileRef,
  };
}

/**
 * The result is the unvalidated item DTOs and the position after the last one (null when there is no next page); the route signs
 * the cursor and checks the response against the schema (DEV-API-003). Who may call it is decided before this function.
 */
export async function listRoleAssignments(
  store: RoleAssignmentListStore,
  input: {
    filter: RoleAssignmentListFilter;
    after: RoleAssignmentListPosition | undefined;
    limit: number;
  },
): Promise<ServiceResult<{ items: unknown[]; next: RoleAssignmentListPosition | null }>> {
  const result = await store.list(input.filter, { after: input.after, limit: input.limit });
  if (result.kind === "unavailable")
    return { kind: "temporary", code: "DATABASE_TEMPORARY_FAILURE" };
  const last = result.assignments.at(-1);
  return {
    kind: "success",
    status: 200,
    data: {
      items: result.assignments.map(roleAssignmentSummaryOf),
      next:
        result.hasMore && last
          ? { grantedAt: last.sortKey, roleAssignmentRef: last.roleAssignmentRef }
          : null,
    },
  };
}
