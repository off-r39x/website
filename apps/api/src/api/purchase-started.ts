// SPEC-160 §25.1 payment.order.purchase_started (UCR-160-003, OBS-PAY-006..009). The purchase start service calls the
// route's recorder after Transaction A has committed and before the Checkout port (OBS-PAY-006); this file turns that
// notice into the record and writes it. No Checkout Attempt, Session, URL, Item, quantity, amount, Idempotency-Key or
// digest is an input here (OBS-PAY-007).
import type { LogEvent, PurchaseStartOutcome } from "@off-r39x/observability";
import type { Context } from "hono";
import { actorContext } from "./actor-context.ts";
import type { ApiEnvironment } from "./failure.ts";
import { operationContext } from "./middleware/request-context.ts";

export interface PurchaseStartedInput {
  readonly orderRef: string;
  /** The Order's purchase_cause_key (SPEC-100 §16), a safe server-derived UUID (SPEC-160 §10). */
  readonly purchaseCauseKey: string;
  readonly outcome: PurchaseStartOutcome;
  readonly requestId: string;
  readonly operationId: string;
  readonly operationExecutionId: string;
  readonly actorType: NonNullable<LogEvent["actor_type"]>;
  readonly actorRef?: string | null | undefined;
}

/** Pure. Every field is listed explicitly (OBS-PAY-007); is_retry is false for every request (also a replay). */
export function purchaseStartedRecord(input: PurchaseStartedInput): LogEvent {
  return {
    event_name: "payment.order.purchase_started",
    level: "INFO",
    result: "SUCCESS",
    failure_class: "SUCCESS",
    purchase_start_outcome: input.outcome,
    target_type: "ORDER",
    target_ref: input.orderRef,
    business_cause_ref: input.purchaseCauseKey,
    request_id: input.requestId,
    operation_id: input.operationId,
    operation_execution_id: input.operationExecutionId,
    actor_type: input.actorType,
    actor_ref: input.actorRef ?? null,
    is_retry: false,
  };
}

/** Writes the event for the request. A logging failure never changes the response or the Checkout start (OBS-PAY-008). */
export function emitPurchaseStarted(
  c: Context<ApiEnvironment>,
  notice: { orderRef: string; purchaseCauseKey: string; outcome: PurchaseStartOutcome },
): void {
  try {
    const { operation_id, operation_execution_id } = operationContext(c);
    // Not reached for a purchase start: rate limit Stage 1 sets both for every registered route (routes.ts) and fails
    // closed without a limiter. OBS-PAY-007 needs both, so a record missing either one is not written.
    if (!operation_id || !operation_execution_id) return;
    const actor = actorContext(c);
    c.get("logger")?.log(
      purchaseStartedRecord({
        ...notice,
        requestId: c.get("requestId"),
        operationId: operation_id,
        operationExecutionId: operation_execution_id,
        actorType: actor.actor_type,
        actorRef: actor.actor_ref ?? null,
      }),
    );
  } catch {
    /* Logging is not business authority; the Order is already committed (SPEC-160 §59 item 62). */
  }
}
