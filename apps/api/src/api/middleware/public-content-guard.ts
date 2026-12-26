// SPEC-110 section 46.1 item 10 / section 24, SPEC-160 section 34 / section 36.3, SPEC-140 SEC-AZ-009: the guard of the public
// content administration (`API-ADM-CNT-*`). Order: dependencies (503), the resource prerequisite, token, Principal, Email, then
// `public_content.manage`. A Capability the signed-in Principal does not hold is audited once (the Actor is the Principal's Business
// Profile; no Role authorized anything) and the existing refusal is thrown again unchanged: the Audit never changes the answer.
// Refusals before an Actor can be resolved, and any 400 / 404 / 409 after the guard, write no denial.
import { randomUUID } from "node:crypto";
import { AuthFailure, type PrincipalStore, type TokenVerifier } from "@off-r39x/auth";
import type { OperationId } from "@off-r39x/security";
import type { Context, MiddlewareHandler } from "hono";
import { actorContext } from "../actor-context.ts";
import { type ApiEnvironment, ApiFailure } from "../failure.ts";
import type { PrincipalRateLimitHooks } from "../rate-limit.ts";
import {
  auditCapabilityDenial,
  type CapabilityDenialFailure,
  type CapabilityDenialStore,
  capabilityDenialActorTypeOf,
} from "../services/index.ts";
import { requireCapability } from "./capability.ts";
import { requirePrincipal, requireVerifiedEmail } from "./principal.ts";
import { operationContext } from "./request-context.ts";

const CAPABILITY = "public_content.manage";
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type PublicContentOperationId = Extract<OperationId, `API-ADM-CNT-${string}`>;

export interface PublicContentGuardDependencies {
  readonly auth?: { verifier: TokenVerifier; store: PrincipalStore } | undefined;
  readonly principalHooks: PrincipalRateLimitHooks | undefined;
  readonly capabilityDenials?: CapabilityDenialStore | undefined;
}

export interface PublicContentGuardOptions {
  /** Resource prerequisites checked before the token: throw ApiFailure("TEMPORARY_UNAVAILABLE") when absent. */
  readonly ready?: () => void;
  /** The Public Reference recorded as the target of the denial. Only a lower-case canonical UUID is recorded; else none. */
  readonly denialTargetRef?: (c: Context<ApiEnvironment>) => string | null;
}

// SPEC-160 section 36.3: a failed denial Audit Event is an ERROR observability failure; the answer does not change.
function auditWriteFailed(
  c: Context<ApiEnvironment>,
  failure: Exclude<CapabilityDenialFailure, null>,
): void {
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
}

export function createPublicContentGuard(dependencies: PublicContentGuardDependencies) {
  const { auth, principalHooks, capabilityDenials } = dependencies;
  return (
    operationId: PublicContentOperationId,
    options: PublicContentGuardOptions = {},
  ): MiddlewareHandler<ApiEnvironment> =>
    async (c, next) => {
      if (!auth || !principalHooks || !capabilityDenials)
        throw new ApiFailure("TEMPORARY_UNAVAILABLE");
      options.ready?.();
      await requirePrincipal(
        auth.verifier,
        auth.store,
        principalHooks,
      )(c, async () => {
        await requireVerifiedEmail()(c, async () => {
          try {
            await requireCapability(CAPABILITY)(c, async () => {});
          } catch (error) {
            const principal = c.get("principal");
            if (principal && error instanceof AuthFailure && error.kind === "denied") {
              // The resource side may throw; the original refusal still wins, and the thrown value is never logged.
              let supplied: string | null | undefined = null;
              try {
                supplied = options.denialTargetRef?.(c);
              } catch {
                supplied = null;
              }
              const failure = await auditCapabilityDenial(capabilityDenials, {
                operationId,
                capability: CAPABILITY,
                requestId: c.get("requestId"),
                operationExecutionId: c.get("operationExecutionId") ?? randomUUID(),
                actorType: capabilityDenialActorTypeOf(principal.roles),
                actorProfileRef: principal.profileRef,
                targetType: "PUBLIC_CONTENT",
                targetRef:
                  typeof supplied === "string" && CANONICAL_UUID.test(supplied) ? supplied : null,
              });
              if (failure !== null) auditWriteFailed(c, failure);
            }
            throw error;
          }
          await next();
        });
      });
    };
}
