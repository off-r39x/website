// SPEC-110 §6 / §14 / §46: Administrator management of the Event's public fields: API-ADM-CNT-001 (read) and API-ADM-CNT-002 (partial
// update). A route added here must also be registered in ../routes.ts ROUTES (DEV-RLM-005), and its Browser RPC type is declared
// through @off-r39x/api-contract (DEV-API-002).
import { randomUUID } from "node:crypto";
import {
  adminEventQuerySchema,
  adminEventSchema,
  adminEventUpdateRequestSchema,
  createAdminEventRpc,
} from "@off-r39x/api-contract";
import type { PrincipalStore, TokenVerifier } from "@off-r39x/auth";
import type { AuditWriteFailureMetrics } from "@off-r39x/observability";
import type { Context } from "hono";
import { type ApiEnvironment, ApiFailure } from "../failure.ts";
import { requireTransportIdempotency } from "../middleware/idempotency.ts";
import { validateJson } from "../middleware/json.ts";
import { auditWriteFailed, createPublicContentGuard } from "../middleware/public-content-guard.ts";
import { validateQuery } from "../middleware/query.ts";
import {
  type AppRateLimit,
  type PrincipalRateLimitHooks,
  requireResourceRateLimit,
} from "../rate-limit.ts";
import {
  type AdminEventRecord,
  type AdminEventResult,
  type CapabilityDenialStore,
  type EventAdminStore,
  readAdminEvent,
  updateAdminEvent,
} from "../services/index.ts";

export interface AdminEventRouteDependencies {
  readonly app: {
    readonly auth?: { verifier: TokenVerifier; store: PrincipalStore } | undefined;
    readonly rateLimit?: AppRateLimit | undefined;
    /** SPEC-160 §36.3: the Audit of a Capability denial. Absent => the routes fail closed (503). */
    readonly capabilityDenials?: CapabilityDenialStore | undefined;
    readonly auditWriteFailures?: AuditWriteFailureMetrics | undefined;
    /** API-ADM-CNT-001 / 002. Absent => the routes fail closed (503). */
    readonly events?: EventAdminStore | undefined;
  };
  readonly principalHooks: PrincipalRateLimitHooks | undefined;
}

// SPEC-110 §50 / API-ADM-READ-004: a 500 carries no value of the row and writes no Audit Event.
function dataOf(result: AdminEventResult): AdminEventRecord {
  switch (result.kind) {
    case "success":
      return result.data;
    case "rejected":
    case "temporary":
      throw new ApiFailure(result.code);
    case "commit_unknown":
      // Never a success; the same key's replay settles it.
      throw new ApiFailure("DATABASE_TEMPORARY_FAILURE");
    case "internal":
    case "stored_value_invalid":
      throw new ApiFailure("INTERNAL_ERROR");
    case "audit_write_failed":
      // Recorded by the caller (auditWriteFailed) before this; the answer is the failure it was before the record existed.
      throw new ApiFailure(
        result.failure === "temporary" ? "DATABASE_TEMPORARY_FAILURE" : "INTERNAL_ERROR",
      );
  }
}

/**
 * Order of both: the guard of the public content administration (503, token, Principal, Email, `public_content.manage`), then the
 * query; the PATCH goes on with the body, Stage 3 on the fixed reference `event` and the Idempotency-Key.
 */
export function createAdminEventRoutes(dependencies: AdminEventRouteDependencies) {
  const { principalHooks } = dependencies;
  const { auth, rateLimit, capabilityDenials, auditWriteFailures, events } = dependencies.app;
  const guard = createPublicContentGuard({
    auth,
    principalHooks,
    capabilityDenials,
    auditWriteFailures,
  });
  const unavailable = () => new ApiFailure("TEMPORARY_UNAVAILABLE");
  const query = validateQuery(adminEventQuerySchema);
  const bodyOf = (c: Context<ApiEnvironment>) =>
    adminEventUpdateRequestSchema.parse(c.get("validatedJson"));
  return createAdminEventRpc<ApiEnvironment>({
    requestId: (c) => c.get("requestId"),
    read: {
      guard: guard("API-ADM-CNT-001", {
        ready: () => {
          if (!events) throw unavailable();
        },
      }),
      query,
      load: async () => {
        if (!events) throw unavailable();
        // A row the response schema refuses is 500, never sent, completed or dropped (API-ADM-READ-004).
        const parsed = adminEventSchema.safeParse(dataOf(await readAdminEvent(events)));
        if (!parsed.success) throw new ApiFailure("INTERNAL_ERROR");
        return parsed.data;
      },
    },
    update: {
      guard: guard("API-ADM-CNT-002", {
        ready: () => {
          if (!events || !rateLimit) throw unavailable();
        },
      }),
      query,
      body: validateJson(adminEventUpdateRequestSchema),
      admission: async (c, next) => {
        if (!rateLimit) throw unavailable();
        await requireResourceRateLimit(rateLimit.limiter, () => ({ event: "event" }))(
          c,
          async () => {
            await requireTransportIdempotency("API-ADM-CNT-002", () => ({
              params: {},
              query: {},
              body: bodyOf(c),
            }))(c, next);
          },
        );
      },
      update: async (c) => {
        const transport = c.get("transportIdempotency");
        if (!events || transport?.operationId !== "API-ADM-CNT-002")
          throw new ApiFailure("INTERNAL_ERROR");
        const body = bodyOf(c);
        const { expected_updated_at: expectedUpdatedAt, ...fields } = body;
        const actorProfileRef = c.get("principal").profileRef;
        const result = await updateAdminEvent(events, {
          claim: {
            principalProfileRef: transport.principalProfileRef,
            operationId: transport.operationId,
            keyDigest: transport.keyDigest,
            requestDigest: transport.requestDigest,
          },
          actorProfileRef,
          audit: {
            requestId: c.get("requestId"),
            operationExecutionId: c.get("operationExecutionId") ?? randomUUID(),
          },
          // Only the fields the body holds: an absent key stays absent in the parsed body.
          changes: fields as Record<string, string | null>,
          ...(expectedUpdatedAt === undefined ? {} : { expectedUpdatedAt }),
        });
        // SPEC-160 §36.1 / §42: the update rolled back because its Audit Event could not be written (OBS-ALT-035).
        if (result.kind === "audit_write_failed")
          auditWriteFailed(c, result.failure, "API-ADM-CNT-002", auditWriteFailures);
        return dataOf(result);
      },
    },
  });
}
