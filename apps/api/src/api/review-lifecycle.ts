// SPEC-160 §22.1 consistency_review.lifecycle.changed for API-AUTH-003, API-ORD-002 and API-TKT-003 (OBS-REC-004..008). Called from the route
// only after the transaction that recorded the Case has committed (OBS-REC-007); never from inside a transaction.
// Raw Auth Subject, dedupe_key, epoch, Internal ID and details are not inputs here (OBS-REC-008).
import { type LogEvent, REVIEW_LIFECYCLE_TABLE } from "@off-r39x/observability";
import type { Context } from "hono";
import type { ApiEnvironment } from "./failure.ts";
import { operationContext } from "./middleware/request-context.ts";

export interface ReviewLifecycleInput {
  readonly action: "OPEN" | "RECURRENCE" | "DEDUPE";
  readonly caseRef: string;
  readonly reasonCode: string;
  readonly requestId: string;
  readonly operationId: string;
  readonly operationExecutionId: string;
  /** auth-subject fingerprint; undefined or null when no correlation key exists. */
  readonly actorRef?: string | null | undefined;
  /** The resolved Actor Type of a Principal with a Business Profile; AUTHENTICATED_USER when absent. */
  readonly actorType?: LogEvent["actor_type"] | undefined;
}

/** Pure. Every field is listed explicitly (no spread of a result object). The actor is never GUEST (OBS-REC-008). */
export function reviewLifecycleRecord(input: ReviewLifecycleInput): LogEvent {
  return {
    event_name: "consistency_review.lifecycle.changed",
    ...REVIEW_LIFECYCLE_TABLE[input.action],
    review_lifecycle_action: input.action,
    error_code: input.reasonCode,
    target_type: "CONSISTENCY_REVIEW",
    target_ref: input.caseRef,
    consistency_review_ref: input.caseRef,
    business_cause_ref: null,
    request_id: input.requestId,
    operation_id: input.operationId,
    operation_execution_id: input.operationExecutionId,
    actor_type: input.actorType ?? "AUTHENTICATED_USER",
    actor_ref: input.actorRef ?? null,
    is_retry: false,
  };
}

/** Writes the event for a committed Case. A logging failure never changes the 409 (the Case is already committed). */
export function emitReviewLifecycle(
  c: Context<ApiEnvironment>,
  review: { action: ReviewLifecycleInput["action"]; caseRef: string; reasonCode: string },
  /** The actor reference to record; without it the auth-subject fingerprint of the request (API-AUTH-003). */
  options?: { actorRef?: string | null; actorType?: LogEvent["actor_type"] },
): void {
  try {
    const { operation_id, operation_execution_id } = operationContext(c);
    // Not reached for API-AUTH-003: rate limit Stage 1 sets both for every registered route (routes.ts) and fails
    // closed with 503 without a limiter. SPEC-160 OBS-REC-006 needs both (the logger itself refuses only an
    // operation_id without its execution id), so a record missing either one is not written.
    if (!operation_id || !operation_execution_id) return;
    c.get("logger")?.log(
      reviewLifecycleRecord({
        action: review.action,
        caseRef: review.caseRef,
        reasonCode: review.reasonCode,
        requestId: c.get("requestId"),
        operationId: operation_id,
        operationExecutionId: operation_execution_id,
        actorRef:
          options?.actorRef !== undefined ? options.actorRef : (c.get("authSubjectRef") ?? null),
        actorType: options?.actorType,
      }),
    );
  } catch {
    /* Logging is not business authority; the response is already decided. */
  }
}
