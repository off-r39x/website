import type { ErrorDetails } from "@off-r39x/api-contract";
import type { Principal } from "@off-r39x/auth";
import type { createLogger } from "@off-r39x/observability";
import type { RouteClassId } from "@off-r39x/security";
import type { TransportIdempotencyInput } from "./middleware/idempotency.ts";
import type { RouteClassification } from "./routes.ts";
import type { ErrorCode } from "./schemas/common.ts";

export type ApiEnvironment = {
  Variables: {
    requestId: string;
    principal: Principal;
    validatedJson: unknown;
    validatedQuery: unknown;
    logger: ReturnType<typeof createLogger> | undefined;
    operationExecutionId: string | undefined;
    /** Set by the rate limit Stage 1 middleware from the route registry (SEC-ABU-017). */
    operationId: string | undefined;
    rateLimitClass: RouteClassId | undefined;
    /** Set when the request matched a registered route (an Operation may still be absent: `/auth/*`). */
    routeMatched: boolean | undefined;
    /**
     * The early classification of the request against the app's route registry: null when it matched no route,
     * undefined when it did not run (a rig without it, or a path exempt from the rate limit). Read instead of matching again.
     */
    routeClassification: RouteClassification | null | undefined;
    clientIp: string | undefined;
    /** SEC-ABU-021 (1): stage 1 read the IP's guard counter at its limit (selects the signature budget). */
    guardSaturated: boolean | undefined;
    /**
     * SEC-ABU-033 (b): the IP's concurrent verification slot taken in Stage 1 (released at the end of
     * the verification or the guard evaluation, and at the latest when the request ends).
     */
    verificationSlot: { release(): void } | undefined;
    /** SPEC-160 §24.1: fingerprint of the verified Auth Subject (before the Principal is resolved). */
    authSubjectRef: string | undefined;
    /** SEC-ABU-029: set once the target's authorization check (owner relation / Capability) passed. */
    authorizationConfirmed: boolean | undefined;
    /**
     * API-AUTH-003 (SPEC-110 §24 step 5, §25): the verified Auth Subject, set only by the provisioning guard
     * after the token, the directory and the Email decision. Never filled from client input.
     */
    provisioningSubject: string | undefined;
    /**
     * SPEC-110 section 18 / API-IDM-005 / API-IDM-011: set only on a target Operation's route by
     * requireTransportIdempotency. Carries digests, never the raw key.
     */
    transportIdempotency: TransportIdempotencyInput | undefined;
  };
};

export class ApiFailure extends Error {
  readonly retryAfterSeconds: number | undefined;
  readonly details: ErrorDetails<"STATE_CONFLICT"> | undefined;
  constructor(
    readonly code: ErrorCode,
    options: {
      /** The code's details (API-PUR-CART-001: STATE_CONFLICT item_failures); respond.ts still scopes them to the Operation. */
      readonly details?: ErrorDetails<"STATE_CONFLICT">;
      /** Only for RATE_LIMIT_EXCEEDED: the integer-second Retry-After value (SEC-ABU-007). */
      readonly retryAfterSeconds?: number;
      /** The refusal this failure answers for (API-PUR-ELG-001: the unresolved Profile's AuthFailure). */
      readonly cause?: unknown;
    } = {},
  ) {
    super(code, options.cause === undefined ? undefined : { cause: options.cause });
    this.retryAfterSeconds = options.retryAfterSeconds;
    this.details = options.details;
  }
}
