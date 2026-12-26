import { type Context, type Env, Hono, type MiddlewareHandler } from "hono";
import type { z } from "zod";
import { envelope } from "./envelope.ts";
import {
  type RoleAssignmentList,
  type roleAssignmentDeactivateRequestSchema,
  type roleAssignmentGrantRequestSchema,
  type roleAssignmentListQuerySchema,
  roleAssignmentListResponseSchema,
  roleAssignmentSummarySchema,
} from "./schemas/role-assignment.ts";

// Only `in` is declared, as for the other list queries: validateQuery stores the parsed query outside Hono's validated data.
type RoleAssignmentListQueryInput = {
  in: { query?: z.input<typeof roleAssignmentListQuerySchema> };
};
// API-ADM-ROL-002: only `in` is declared, as for the other bodies (validateJson stores the parsed body outside Hono's validated data).
type RoleAssignmentGrantInput = { in: { json: z.input<typeof roleAssignmentGrantRequestSchema> } };
// API-ADM-ROL-003: the empty strict body, declared the same way.
type RoleAssignmentDeactivateInput = {
  in: { json: z.input<typeof roleAssignmentDeactivateRequestSchema> };
};
const ROLE_ASSIGNMENTS = "/api/v1/admin/role-assignments";
const DEACTIVATE = "/api/v1/admin/role-assignments/:role_assignment_ref/deactivate";

/**
 * SPEC-110 §48: the Administrator's Role Assignment Operations: API-ADM-ROL-001 (the list), API-ADM-ROL-002 (the grant) and
 * API-ADM-ROL-003 (the deactivation). The server mounts this same builder (DEV-API-002). Each mutation takes `guard`, the
 * request check (`body` / `param`), `admission` (the Idempotency-Key and Stage 3, in the order the Operation needs) and then the
 * handler, which answers the Role Assignment summary.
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
  /** API-ADM-ROL-002. `grant` reports whether the assignment was created (201) or already existed (200). */
  grant: {
    guard: MiddlewareHandler<E>;
    body: MiddlewareHandler<E, typeof ROLE_ASSIGNMENTS, RoleAssignmentGrantInput>;
    admission: MiddlewareHandler<E>;
    grant: (
      c: Context<E, typeof ROLE_ASSIGNMENTS, RoleAssignmentGrantInput>,
    ) => Promise<{ created: boolean; data: unknown }>;
  };
  /** API-ADM-ROL-003. `body` validates the empty strict body after the guard, then `param` the path reference. */
  deactivate: {
    guard: MiddlewareHandler<E>;
    body: MiddlewareHandler<E, typeof DEACTIVATE, RoleAssignmentDeactivateInput>;
    param: MiddlewareHandler<E>;
    admission: MiddlewareHandler<E>;
    deactivate: (
      c: Context<E, typeof DEACTIVATE, RoleAssignmentDeactivateInput>,
    ) => Promise<unknown>;
  };
}) {
  return new Hono<E>()
    .get(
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
    )
    .post(
      ROLE_ASSIGNMENTS,
      dependencies.grant.guard,
      dependencies.grant.body,
      dependencies.grant.admission,
      async (c: Context<E, typeof ROLE_ASSIGNMENTS, RoleAssignmentGrantInput>) => {
        const result = await dependencies.grant.grant(c);
        return c.json(
          envelope(roleAssignmentSummarySchema, result.data, dependencies.requestId(c)),
          result.created ? 201 : 200,
        );
      },
    )
    .post(
      DEACTIVATE,
      dependencies.deactivate.guard,
      dependencies.deactivate.body,
      dependencies.deactivate.param,
      dependencies.deactivate.admission,
      async (c: Context<E, typeof DEACTIVATE, RoleAssignmentDeactivateInput>) =>
        c.json(
          envelope(
            roleAssignmentSummarySchema,
            await dependencies.deactivate.deactivate(c),
            dependencies.requestId(c),
          ),
        ),
    );
}
