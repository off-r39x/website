// SPEC-110 §6 / §14 / §48: Administrator Role Assignment management: API-ADM-ROL-001 (the list), API-ADM-ROL-002 (the grant) and
// API-ADM-ROL-003 (the deactivation). A route added here must also be registered in ../routes.ts ROUTES (DEV-RLM-005), and its
// Browser RPC type is declared through @off-r39x/api-contract (DEV-API-002).
import { randomUUID } from "node:crypto";
import {
  createAdminRolesRpc,
  roleAssignmentDeactivateRequestSchema,
  roleAssignmentGrantRequestSchema,
  roleAssignmentListQuerySchema,
  roleAssignmentListResponseSchema,
  roleAssignmentRefParamSchema,
} from "@off-r39x/api-contract";
import { AuthFailure, type PrincipalStore, type TokenVerifier } from "@off-r39x/auth";
import type { AuditWriteFailureMetrics } from "@off-r39x/observability";
import type { Context, MiddlewareHandler } from "hono";
import { z } from "zod";
import { actorContext } from "../actor-context.ts";
import { type ApiEnvironment, ApiFailure } from "../failure.ts";
import { requireCapability } from "../middleware/capability.ts";
import { requireTransportIdempotency } from "../middleware/idempotency.ts";
import { validateJson } from "../middleware/json.ts";
import { requirePrincipal, requireVerifiedEmail } from "../middleware/principal.ts";
import { validateQuery } from "../middleware/query.ts";
import { operationContext, securityEvent } from "../middleware/request-context.ts";
import {
  type CursorKey,
  defineListCursor,
  listCursorBinding,
  readListCursor,
  requireListCursorKey,
} from "../pagination.ts";
import {
  type AppRateLimit,
  type PrincipalRateLimitHooks,
  requireResourceRateLimit,
} from "../rate-limit.ts";
import { canonicalInstant } from "../role-assignment-instant.ts";
import {
  deactivateRoleAssignment,
  grantRoleAssignment,
  listRoleAssignments,
  type RoleAssignmentStore,
  type RoleMutationResult,
  type RoleName,
  type RoleOperationId,
  recordRoleDenial,
} from "../services/index.ts";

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

// What the lookup of API-ADM-ROL-003 found, per request (the Hono context is one object for the whole request).
const lookups = new WeakMap<
  object,
  { roleAssignmentRef: string; targetProfileRef: string; role: RoleName }
>();
const transportOf = (c: Context<ApiEnvironment>) => c.get("transportIdempotency");

export interface AdminRolesRouteDependencies {
  readonly app: {
    readonly auth?: { verifier: TokenVerifier; store: PrincipalStore } | undefined;
    readonly rateLimit?: AppRateLimit | undefined;
    /** API-ADM-ROL-001 / 002 / 003. Absent => the routes fail closed (503). */
    readonly roleAssignments?: RoleAssignmentStore | undefined;
    /** API-ADM-ROL-001. Absent => the list fails closed (503), the first page included. */
    readonly listCursorKey?: CursorKey | undefined;
    /** SPEC-160 §36.3 / §42: counts a denial Audit that could not be written. Absent => not counted. */
    readonly auditWriteFailures?: AuditWriteFailureMetrics | undefined;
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
  const { auth, roleAssignments, listCursorKey, rateLimit, auditWriteFailures } = dependencies.app;
  // SPEC-160 §36.3: a failed denial Audit Event is an ERROR observability failure and is counted; the answer does not change.
  const auditWriteFailed = (
    c: Context<ApiEnvironment>,
    failure: "temporary" | "unexpected",
  ): void => {
    c.get("logger")?.log({
      event_name: "observability.audit.write_failed",
      level: "ERROR",
      result: "FAILED",
      ...(failure === "temporary"
        ? { failure_class: "TEMPORARY_FAILURE" as const }
        : { failure_class: null, error_code: "UNEXPECTED_INTERNAL_ERROR" }),
      is_retry: false,
      request_id: c.get("requestId"),
      ...operationContext(c),
      ...actorContext(c),
    });
    try {
      auditWriteFailures?.failure(
        c.get("operationId") ?? "",
        failure === "temporary" ? "temporary_failure" : "unexpected_error",
      );
    } catch {
      // A broken metric never changes the answer, and the thrown value is never logged.
    }
  };
  const executionIdOf = (c: Context<ApiEnvironment>): string =>
    c.get("operationExecutionId") ?? randomUUID();
  /**
   * `role_assignment.manage` (SPEC-110 §24 step 7). A Capability the Principal does not hold is audited once (plan G-5,
   * SPEC-160 §34, §36.3): the Actor is the Principal's Business Profile, a Staff or a plain signed-in user, and no Role was used
   * to authorize. The refusal itself (the security event, 403) is the existing one and is thrown again unchanged. A request that
   * is refused before a Business Profile is resolved (401, Email not verified, no Profile) never reaches this point.
   */
  const capabilityGate =
    (operationId: RoleOperationId): MiddlewareHandler<ApiEnvironment> =>
    async (c, next) => {
      try {
        await requireCapability("role_assignment.manage")(c, async () => {});
      } catch (error) {
        const principal = c.get("principal");
        if (
          roleAssignments &&
          principal &&
          error instanceof AuthFailure &&
          error.kind === "denied"
        ) {
          const failure = await recordRoleDenial(roleAssignments, {
            operationId,
            requestId: c.get("requestId"),
            operationExecutionId: executionIdOf(c),
            actorType: principal.roles.includes("STAFF") ? "STAFF" : "AUTHENTICATED_USER",
            actorProfileRef: principal.profileRef,
            effectiveRole: null,
            reasonCode: "CAPABILITY_DENIED",
            targetRef: null,
            summary: null,
          });
          if (failure !== null) auditWriteFailed(c, failure);
        }
        throw error;
      }
      await next();
    };
  const adminGuard =
    (operationId: RoleOperationId): MiddlewareHandler<ApiEnvironment> =>
    async (c, next) => {
      if (!auth || !principalHooks || !roleAssignments)
        throw new ApiFailure("TEMPORARY_UNAVAILABLE");
      // The list needs its cursor key; the mutations need the shared rate limit of Stage 3 instead.
      if (operationId === "API-ADM-ROL-001") requireListCursorKey(listCursorKey);
      else if (!rateLimit) throw new ApiFailure("TEMPORARY_UNAVAILABLE");
      await requirePrincipal(
        auth.verifier,
        auth.store,
        principalHooks,
      )(c, async () => {
        await requireVerifiedEmail()(c, async () => {
          await capabilityGate(operationId)(c, next);
        });
      });
    };
  const guard = adminGuard("API-ADM-ROL-001");
  const stageThree = (
    referencesOf: (c: Context<ApiEnvironment>) => { target_profile_ref: string },
  ): MiddlewareHandler<ApiEnvironment> => {
    // The guard already answered 503 without a limiter, so this is unreachable in a wired app.
    if (!rateLimit) throw new ApiFailure("TEMPORARY_UNAVAILABLE");
    return requireResourceRateLimit(rateLimit.limiter, referencesOf);
  };
  const grantBodyOf = (c: Context<ApiEnvironment>) =>
    roleAssignmentGrantRequestSchema.parse(c.get("validatedJson"));
  const roleAssignmentRefOf = (c: Context<ApiEnvironment>): string => {
    const parsed = roleAssignmentRefParamSchema.safeParse(c.req.param("role_assignment_ref"));
    if (!parsed.success) throw new ApiFailure("VALIDATION_FAILED");
    return parsed.data;
  };
  const claimOf = (transport: NonNullable<ReturnType<typeof transportOf>>) => ({
    principalProfileRef: transport.principalProfileRef,
    operationId: transport.operationId,
    keyDigest: transport.keyDigest,
    requestDigest: transport.requestDigest,
  });
  const actorOf = (c: Context<ApiEnvironment>) => ({
    profileRef: c.get("principal").profileRef,
    requestId: c.get("requestId"),
    operationExecutionId: executionIdOf(c),
  });
  /**
   * The HTTP answer of a mutation. The summary is checked against the summary schema by the shared builder's envelope (a row it
   * refuses is a producer defect, DEV-API-003: 500, never sent). A refusal of the Actor reports a denial audit that could not be
   * written, and the last Administrator's protection is the security event OBS-AUTH-004 requires; the answer is the refusal
   * either way.
   */
  const answerOf = (
    c: Context<ApiEnvironment>,
    result: RoleMutationResult,
  ): { created: boolean; data: unknown } => {
    switch (result.kind) {
      case "success":
        return { created: result.status === 201, data: result.data.summary };
      case "rejected":
      case "temporary":
        throw new ApiFailure(result.code);
      case "commit_unknown":
        // Never a success; the same key's replay settles it.
        throw new ApiFailure("DATABASE_TEMPORARY_FAILURE");
      case "denied":
        if (result.denialFailure !== null) auditWriteFailed(c, result.denialFailure);
        if (result.reasonCode === "LAST_ADMINISTRATOR_PROTECTION")
          securityEvent(
            c,
            "authorization.last_admin_protection.triggered",
            "LAST_ADMINISTRATOR_PROTECTION",
          );
        throw new ApiFailure(result.code);
    }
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
        // Every instant the schema accepts is a bound, year 0000 and a round-up into year 10000 included (UCR-110-025 item 5).
        const query: typeof wire = {
          ...wire,
          granted_from: canonicalInstant(wire.granted_from, "up"),
          granted_to: canonicalInstant(wire.granted_to, "down"),
        };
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
    grant: {
      guard: adminGuard("API-ADM-ROL-002"),
      body: validateJson(roleAssignmentGrantRequestSchema),
      admission: async (c, next) => {
        // API-ADM-ROL-002 (plan D-6a): Stage 3 on the body's `target_profile_ref`, then the Idempotency-Key.
        const body = grantBodyOf(c);
        await stageThree((): { target_profile_ref: string } => ({
          target_profile_ref: body.target_profile_ref,
        }))(c, async () => {
          await requireTransportIdempotency("API-ADM-ROL-002", () => ({
            params: {},
            query: {},
            body: { target_profile_ref: body.target_profile_ref, role: body.role },
          }))(c, next);
        });
      },
      grant: async (c) => {
        const transport = c.get("transportIdempotency");
        if (!roleAssignments || transport?.operationId !== "API-ADM-ROL-002")
          throw new ApiFailure("INTERNAL_ERROR");
        const body = grantBodyOf(c);
        return answerOf(
          c,
          await grantRoleAssignment(roleAssignments, {
            claim: claimOf(transport),
            actor: actorOf(c),
            targetProfileRef: body.target_profile_ref,
            role: body.role,
          }),
        );
      },
    },
    deactivate: {
      guard: adminGuard("API-ADM-ROL-003"),
      // UCR-110-026: the empty strict body is checked after the guard and before the path and the lookup, so a malformed
      // request never reads the database or spends Stage 3.
      body: validateJson(roleAssignmentDeactivateRequestSchema),
      param: async (c, next) => {
        roleAssignmentRefOf(c);
        await next();
      },
      admission: async (c, next) => {
        // API-ADM-ROL-003 (plan D-6b, like API-ORD-002). Order: guard, body, path (400), the lookup (404 and 503 end the
        // request before Stage 3), the Idempotency-Key, then Stage 3 on the target Profile the lookup found.
        if (!roleAssignments) throw new ApiFailure("TEMPORARY_UNAVAILABLE");
        const found = await roleAssignments.findForDeactivation(roleAssignmentRefOf(c));
        if (found.kind === "unavailable") throw new ApiFailure("DATABASE_TEMPORARY_FAILURE");
        if (found.kind === "not_found") throw new ApiFailure("RESOURCE_NOT_FOUND");
        lookups.set(c, found);
        await requireTransportIdempotency("API-ADM-ROL-003", () => ({
          params: { role_assignment_ref: roleAssignmentRefOf(c) },
          query: {},
          body: roleAssignmentDeactivateRequestSchema.parse(c.get("validatedJson")),
        }))(c, async () => {
          await stageThree(() => ({ target_profile_ref: found.targetProfileRef }))(c, next);
        });
      },
      deactivate: async (c) => {
        const transport = c.get("transportIdempotency");
        const found = lookups.get(c);
        if (!roleAssignments || found === undefined || transport?.operationId !== "API-ADM-ROL-003")
          throw new ApiFailure("INTERNAL_ERROR");
        return answerOf(
          c,
          await deactivateRoleAssignment(roleAssignments, {
            claim: claimOf(transport),
            actor: actorOf(c),
            found,
          }),
        ).data;
      },
    },
  });
}
