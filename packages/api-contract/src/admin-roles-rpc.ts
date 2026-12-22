import { type Context, type Env, Hono, type MiddlewareHandler } from "hono";
import type { z } from "zod";
import { envelope } from "./envelope.ts";
import {
  type RoleAssignmentList,
  type roleAssignmentListQuerySchema,
  roleAssignmentListResponseSchema,
} from "./schemas/role-assignment.ts";

// Only `in` is declared, as for the other list queries: validateQuery stores the parsed query outside Hono's validated data.
type RoleAssignmentListQueryInput = {
  in: { query?: z.input<typeof roleAssignmentListQuerySchema> };
};
const ROLE_ASSIGNMENTS = "/api/v1/admin/role-assignments";

/**
 * SPEC-110 §48: the Administrator's Role Assignment Operations. Only API-ADM-ROL-001 (the list) so far. The server mounts this
 * same builder (DEV-API-002).
 */
export function createAdminRolesRpc<E extends Env>(dependencies: {
  requestId: (c: Context<E>) => string;
  /** API-ADM-ROL-001. `query` validates the filter, `limit` and `cursor` after the guard. */
  list: {
    guard: MiddlewareHandler<E>;
    query: MiddlewareHandler<E, string, RoleAssignmentListQueryInput>;
    load: (
      c: Context<E, typeof ROLE_ASSIGNMENTS, RoleAssignmentListQueryInput>,
    ) => Promise<RoleAssignmentList>;
  };
}) {
  return new Hono<E>().get(
    ROLE_ASSIGNMENTS,
    dependencies.list.guard,
    dependencies.list.query,
    async (c: Context<E, typeof ROLE_ASSIGNMENTS, RoleAssignmentListQueryInput>) =>
      c.json(
        envelope(
          roleAssignmentListResponseSchema,
          await dependencies.list.load(c),
          dependencies.requestId(c),
        ),
      ),
  );
}
