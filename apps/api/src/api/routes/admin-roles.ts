// SPEC-110 §6 / §14 / §48: Administrator Role Assignment management. API-ADM-ROL-001 (the list) is registered; the grant and the
// deactivation are not (PR-L2-4b). A route added here must also be registered in ../routes.ts ROUTES (DEV-RLM-005), and its
// Browser RPC type is declared through @off-r39x/api-contract (DEV-API-002).
import {
  createAdminRolesRpc,
  roleAssignmentListQuerySchema,
  roleAssignmentListResponseSchema,
} from "@off-r39x/api-contract";
import type { PrincipalStore, TokenVerifier } from "@off-r39x/auth";
import type { MiddlewareHandler } from "hono";
import { z } from "zod";
import { type ApiEnvironment, ApiFailure } from "../failure.ts";
import { requireCapability } from "../middleware/capability.ts";
import { requirePrincipal, requireVerifiedEmail } from "../middleware/principal.ts";
import { validateQuery } from "../middleware/query.ts";
import {
  type CursorKey,
  defineListCursor,
  listCursorBinding,
  readListCursor,
  requireListCursorKey,
} from "../pagination.ts";
import type { PrincipalRateLimitHooks } from "../rate-limit.ts";
import { canonicalInstant, InstantOutOfRangeError } from "../role-assignment-instant.ts";
import { listRoleAssignments, type RoleAssignmentListStore } from "../services/index.ts";

// API-ADM-ROL-001: the one sort key is `granted_at` to the microsecond (UTC), not the millisecond of the wire value, so rows
// granted in the same millisecond are neither skipped nor repeated.
const MICROSECOND_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const roleAssignmentCursor = defineListCursor({
  operationId: "API-ADM-ROL-001",
  keys: z.tuple([z.string().regex(MICROSECOND_UTC)]),
});

// The key schema above guarantees a string; the check narrows the type the cursor codec widens to a scalar.
function sortKeyOf(keys: readonly unknown[]): string {
  const [key] = keys;
  if (typeof key !== "string") throw new ApiFailure("VALIDATION_FAILED");
  return key;
}

export interface AdminRolesRouteDependencies {
  readonly app: {
    readonly auth?: { verifier: TokenVerifier; store: PrincipalStore } | undefined;
    /** API-ADM-ROL-001. Absent => the route fails closed (503). */
    readonly roleAssignments?: RoleAssignmentListStore | undefined;
    /** API-ADM-ROL-001. Absent => the list fails closed (503), the first page included. */
    readonly listCursorKey?: CursorKey | undefined;
  };
  readonly principalHooks: PrincipalRateLimitHooks | undefined;
}

/**
 * API-ADM-ROL-001 (SPEC-110 §48, §12, §24, UCR-110-024). Order: the list cursor key (503 when absent, before the Principal
 * store), token, Principal (the Role and Business Profile), Email, `role_assignment.manage`, then the query, the cursor (400,
 * never the first page) and the read. The cursor is bound to the Operation and the normalized filter (API-QRY-005); the
 * Operation has no per-owner scope. Nothing is written.
 */
export function createAdminRolesRoutes(dependencies: AdminRolesRouteDependencies) {
  const { principalHooks } = dependencies;
  const { auth, roleAssignments, listCursorKey } = dependencies.app;
  const guard: MiddlewareHandler<ApiEnvironment> = async (c, next) => {
    if (!auth || !principalHooks || !roleAssignments) throw new ApiFailure("TEMPORARY_UNAVAILABLE");
    requireListCursorKey(listCursorKey);
    await requirePrincipal(
      auth.verifier,
      auth.store,
      principalHooks,
    )(c, async () => {
      await requireVerifiedEmail()(c, async () => {
        await requireCapability("role_assignment.manage")(c, next);
      });
    });
  };
  const listQuery = validateQuery(roleAssignmentListQuerySchema);
  return createAdminRolesRpc<ApiEnvironment>({
    requestId: (c) => c.get("requestId"),
    list: {
      guard,
      query: listQuery,
      load: async (c) => {
        if (!roleAssignments) throw new ApiFailure("TEMPORARY_UNAVAILABLE");
        const wire = listQuery.read(c);
        // The two dates are the canonical microsecond instants from here on: the cursor binding and the database comparison.
        // They are compared as sent, never widened to an Asia/Tokyo business day (SPEC-110 §48.3, UCR-110-025).
        // An instant outside the years 0001 to 9999 is 400, before the cursor and the store (plan v1.3 F-4).
        let query: typeof wire;
        try {
          query = {
            ...wire,
            granted_from: canonicalInstant(wire.granted_from, "up"),
            granted_to: canonicalInstant(wire.granted_to, "down"),
          };
        } catch (error) {
          if (error instanceof InstantOutOfRangeError) throw new ApiFailure("VALIDATION_FAILED");
          throw error;
        }
        const key = requireListCursorKey(listCursorKey);
        const binding = listCursorBinding(query);
        // A rejected cursor is a 400 here, before the database: never the first page.
        const position = readListCursor(roleAssignmentCursor, key, query);
        const result = await listRoleAssignments(roleAssignments, {
          filter: {
            role: query.role,
            state: query.state,
            targetProfileRef: query.target_profile_ref,
            grantedFrom: query.granted_from,
            grantedTo: query.granted_to,
          },
          after: position && {
            grantedAt: sortKeyOf(position.keys),
            roleAssignmentRef: position.publicRef,
          },
          limit: query.limit,
        });
        if (result.kind === "temporary") throw new ApiFailure(result.code);
        if (result.kind !== "success") throw new ApiFailure("INTERNAL_ERROR");
        const { items, next } = result.data;
        // An unencodable position (a sort key of the wrong form) throws: a producer defect, 500.
        const nextCursor = next
          ? roleAssignmentCursor.encode(
              key,
              { keys: [next.grantedAt], publicRef: next.roleAssignmentRef },
              binding,
            )
          : null;
        // A response the schema refuses is a producer defect (DEV-API-003): fail closed, never send it.
        const parsed = roleAssignmentListResponseSchema.safeParse({
          items,
          page: { next_cursor: nextCursor, has_more: nextCursor !== null },
        });
        if (!parsed.success) throw new ApiFailure("INTERNAL_ERROR");
        return parsed.data;
      },
    },
  });
}
