// SPEC-110 §6 / §14 / §48.1: Administrator sales condition management: API-ADM-ENT-SALES-001 (the Entry Ticket Offering list),
// 002 (the detail) and 003 (the update). A route added here must also be registered in ../routes.ts ROUTES (DEV-RLM-005), and its
// Browser RPC type is declared through @off-r39x/api-contract (DEV-API-002).
import { randomUUID } from "node:crypto";
import {
  createAdminSalesRpc,
  type EntryOfferingUpdateRequest,
  entryOfferingListQuerySchema,
  entryOfferingListResponseSchema,
  entryOfferingRefParamSchema,
  entryOfferingUpdateRequestSchema,
} from "@off-r39x/api-contract";
import { AuthFailure, type PrincipalStore, type TokenVerifier } from "@off-r39x/auth";
import type { AuditWriteFailureMetrics } from "@off-r39x/observability";
import type { Context, MiddlewareHandler } from "hono";
import { z } from "zod";
import { type ApiEnvironment, ApiFailure } from "../failure.ts";
import { requireCapability } from "../middleware/capability.ts";
import { requireTransportIdempotency } from "../middleware/idempotency.ts";
import { validateJson } from "../middleware/json.ts";
import { requirePrincipal, requireVerifiedEmail } from "../middleware/principal.ts";
import { auditWriteFailed } from "../middleware/public-content-guard.ts";
import { validateQuery } from "../middleware/query.ts";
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
import {
  type EntryOfferingAdminStore,
  type EntryOfferingChanges,
  type EntrySalesOperationId,
  listEntryOfferingsForAdmin,
  readEntryOfferingForAdmin,
  recordEntrySalesDenial,
  updateEntryOffering,
} from "../services/index.ts";

// API-ADM-ENT-SALES-001: the one sort key is `created_at` to the microsecond (UTC), not a millisecond, so rows created in the same
// instant are neither skipped nor repeated (plan D-10).
const MICROSECOND_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const entryOfferingCursor = defineListCursor({
  operationId: "API-ADM-ENT-SALES-001",
  keys: z.tuple([z.string().regex(MICROSECOND_UTC)]),
});

// The key schema above guarantees a string; the check narrows the type the cursor codec widens to a scalar.
function sortKeyOf(keys: readonly unknown[]): string {
  const [key] = keys;
  if (typeof key !== "string") throw new ApiFailure("VALIDATION_FAILED");
  return key;
}

/** The fields of the validated body that are present, by name: a fixed allowlist, never the body itself (SEC-API-013). */
function changesOf(body: EntryOfferingUpdateRequest): EntryOfferingChanges {
  return {
    ...(body.name === undefined ? {} : { name: body.name }),
    ...(body.description === undefined ? {} : { description: body.description }),
    ...(body.unit_amount === undefined ? {} : { unitAmount: body.unit_amount }),
    ...(body.currency === undefined ? {} : { currency: body.currency }),
    ...(body.sales_starts_at === undefined ? {} : { salesStartsAt: body.sales_starts_at }),
    ...(body.sales_ends_at === undefined ? {} : { salesEndsAt: body.sales_ends_at }),
    ...(body.sale_control_state === undefined ? {} : { saleControlState: body.sale_control_state }),
    ...(body.sales_capacity === undefined ? {} : { salesCapacity: body.sales_capacity }),
    ...(body.purchase_limit === undefined ? {} : { purchaseLimit: body.purchase_limit }),
    ...(body.checkin_opens_at === undefined ? {} : { checkinOpensAt: body.checkin_opens_at }),
    ...(body.checkin_closes_at === undefined ? {} : { checkinClosesAt: body.checkin_closes_at }),
  };
}

export interface AdminSalesRouteDependencies {
  readonly app: {
    readonly auth?: { verifier: TokenVerifier; store: PrincipalStore } | undefined;
    readonly rateLimit?: AppRateLimit | undefined;
    /** API-ADM-ENT-SALES-001 / 002 / 003. Absent => the routes fail closed (503). */
    readonly entryOfferingsAdmin?: EntryOfferingAdminStore | undefined;
    /** API-ADM-ENT-SALES-001. Absent => the list fails closed (503), the first page included. */
    readonly listCursorKey?: CursorKey | undefined;
    /** SPEC-160 §36.3 / §42: counts an Audit Event that could not be written. Absent => not counted. */
    readonly auditWriteFailures?: AuditWriteFailureMetrics | undefined;
  };
  readonly principalHooks: PrincipalRateLimitHooks | undefined;
}

/**
 * SPEC-110 §48.1. Every Operation first needs the Principal (token, Business Profile, verified Email) and the Capability
 * `entry_sales.manage` (SPEC-110 §24 step 7); no other Capability stands in for it (AR-ROLE-016 to 018). The list then validates its
 * query and its cursor (400, never the first page); the detail and the update validate the path (400). The update validates its
 * body first (415 / 400), then takes Stage 3 on `offering_ref` (SPEC-110 §24.1: before any existence check), then the
 * Idempotency-Key. Only the update writes.
 */
export function createAdminSalesRoutes(dependencies: AdminSalesRouteDependencies) {
  const { principalHooks } = dependencies;
  const { auth, entryOfferingsAdmin, listCursorKey, rateLimit, auditWriteFailures } =
    dependencies.app;
  const executionIdOf = (c: Context<ApiEnvironment>): string =>
    c.get("operationExecutionId") ?? randomUUID();
  /**
   * `entry_sales.manage`. A Capability the Principal does not hold is audited once (SPEC-160 §34, §36.3, OBS-AUD-012): the Actor is
   * the Principal's Business Profile, a Staff or a plain signed-in user, no Role was used to authorize, and the Offering is not
   * looked up for the audit (no target). The refusal itself (the security event, 403) is the existing one and is thrown again
   * unchanged. A request refused before a Business Profile is resolved (401, Email not verified, no Profile) never reaches this point.
   */
  const capabilityGate =
    (operationId: EntrySalesOperationId): MiddlewareHandler<ApiEnvironment> =>
    async (c, next) => {
      try {
        await requireCapability("entry_sales.manage")(c, async () => {});
      } catch (error) {
        const principal = c.get("principal");
        if (
          entryOfferingsAdmin &&
          principal &&
          error instanceof AuthFailure &&
          error.kind === "denied"
        ) {
          const failure = await recordEntrySalesDenial(entryOfferingsAdmin, {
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
          if (failure !== null) auditWriteFailed(c, failure, operationId, auditWriteFailures);
        }
        throw error;
      }
      await next();
    };
  const adminGuard =
    (operationId: EntrySalesOperationId): MiddlewareHandler<ApiEnvironment> =>
    async (c, next) => {
      if (!auth || !principalHooks || !entryOfferingsAdmin)
        throw new ApiFailure("TEMPORARY_UNAVAILABLE");
      // The list needs its cursor key; the update needs the shared rate limit of Stage 3 instead.
      if (operationId === "API-ADM-ENT-SALES-001") requireListCursorKey(listCursorKey);
      else if (operationId === "API-ADM-ENT-SALES-003" && !rateLimit)
        throw new ApiFailure("TEMPORARY_UNAVAILABLE");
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
  const offeringRefOf = (c: Context<ApiEnvironment>): string => {
    const parsed = entryOfferingRefParamSchema.safeParse(c.req.param("offering_ref"));
    if (!parsed.success) throw new ApiFailure("VALIDATION_FAILED");
    return parsed.data;
  };
  const checkPath: MiddlewareHandler<ApiEnvironment> = async (c, next) => {
    offeringRefOf(c);
    await next();
  };
  const bodyOf = (c: Context<ApiEnvironment>) =>
    entryOfferingUpdateRequestSchema.parse(c.get("validatedJson"));
  const listQuery = validateQuery(entryOfferingListQuerySchema);
  return createAdminSalesRpc<ApiEnvironment>({
    requestId: (c) => c.get("requestId"),
    entry: {
      list: {
        guard: adminGuard("API-ADM-ENT-SALES-001"),
        query: listQuery,
        load: async (c) => {
          if (!entryOfferingsAdmin) throw new ApiFailure("TEMPORARY_UNAVAILABLE");
          const query = listQuery.read(c);
          const key = requireListCursorKey(listCursorKey);
          const binding = listCursorBinding(query);
          // A rejected cursor is a 400 here, before the database: never the first page.
          const position = readListCursor(entryOfferingCursor, key, query);
          const result = await listEntryOfferingsForAdmin(entryOfferingsAdmin, {
            filter: { saleControlState: query.sale_control_state },
            after: position && {
              createdAt: sortKeyOf(position.keys),
              offeringRef: position.publicRef,
            },
            limit: query.limit,
          });
          if (result.kind === "temporary") throw new ApiFailure(result.code);
          if (result.kind !== "success") throw new ApiFailure("INTERNAL_ERROR");
          const { items, next } = result.data;
          // An unencodable position (a sort key of the wrong form) throws: a producer defect, 500.
          const nextCursor = next
            ? entryOfferingCursor.encode(
                key,
                { keys: [next.createdAt], publicRef: next.offeringRef },
                binding,
              )
            : null;
          // A response the schema refuses is a producer defect (DEV-API-003): fail closed, never send it.
          const parsed = entryOfferingListResponseSchema.safeParse({
            items,
            page: { next_cursor: nextCursor, has_more: nextCursor !== null },
          });
          if (!parsed.success) throw new ApiFailure("INTERNAL_ERROR");
          return parsed.data;
        },
      },
      read: {
        guard: adminGuard("API-ADM-ENT-SALES-002"),
        param: checkPath,
        load: async (c) => {
          if (!entryOfferingsAdmin) throw new ApiFailure("TEMPORARY_UNAVAILABLE");
          const result = await readEntryOfferingForAdmin(entryOfferingsAdmin, offeringRefOf(c));
          if (result.kind === "success") return result.data;
          if (result.kind === "rejected" || result.kind === "temporary")
            throw new ApiFailure(result.code);
          throw new ApiFailure("INTERNAL_ERROR");
        },
      },
      update: {
        guard: adminGuard("API-ADM-ENT-SALES-003"),
        body: validateJson(entryOfferingUpdateRequestSchema),
        param: checkPath,
        admission: async (c, next) => {
          // SPEC-110 §24.1 / API-IDM-011: Stage 3 on the path's `offering_ref`, then the Idempotency-Key. The request digest covers
          // the Zod-validated body (the name trimmed), so the same meaning is the same request (API-IDM-005).
          if (!rateLimit) throw new ApiFailure("TEMPORARY_UNAVAILABLE");
          const offeringRef = offeringRefOf(c);
          const body = bodyOf(c);
          await requireResourceRateLimit(rateLimit.limiter, () => ({ offering_ref: offeringRef }))(
            c,
            async () => {
              await requireTransportIdempotency("API-ADM-ENT-SALES-003", () => ({
                params: { offering_ref: offeringRef },
                query: {},
                body,
              }))(c, next);
            },
          );
        },
        update: async (c) => {
          const transport = c.get("transportIdempotency");
          if (!entryOfferingsAdmin || transport?.operationId !== "API-ADM-ENT-SALES-003")
            throw new ApiFailure("INTERNAL_ERROR");
          const body = bodyOf(c);
          const result = await updateEntryOffering(entryOfferingsAdmin, {
            claim: {
              principalProfileRef: transport.principalProfileRef,
              operationId: transport.operationId,
              keyDigest: transport.keyDigest,
              requestDigest: transport.requestDigest,
            },
            actor: {
              profileRef: c.get("principal").profileRef,
              requestId: c.get("requestId"),
              operationExecutionId: executionIdOf(c),
            },
            offeringRef: offeringRefOf(c),
            changes: changesOf(body),
            expectedUpdatedAt: body.expected_updated_at,
          });
          switch (result.kind) {
            case "success":
              return result.data;
            case "rejected":
            case "temporary":
              throw new ApiFailure(result.code);
            case "commit_unknown":
              // Never a success; the same key's replay settles it.
              throw new ApiFailure("DATABASE_TEMPORARY_FAILURE");
            case "denied":
              if (result.denialFailure !== null)
                auditWriteFailed(
                  c,
                  result.denialFailure,
                  "API-ADM-ENT-SALES-003",
                  auditWriteFailures,
                );
              throw new ApiFailure(result.code);
            case "audit_write_failed":
              // The store rolled the update back first. The answer is the one of a temporary database failure or of a defect.
              auditWriteFailed(c, result.failure, "API-ADM-ENT-SALES-003", auditWriteFailures);
              throw new ApiFailure(
                result.failure === "temporary" ? "DATABASE_TEMPORARY_FAILURE" : "INTERNAL_ERROR",
              );
          }
        },
      },
    },
  });
}
