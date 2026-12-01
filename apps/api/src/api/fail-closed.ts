// SPEC-160 §22.2 OBS-SEC-010 / OBS-SEC-011: the one emitter of security.fail_closed.triggered in the API. It names the
// Security Control that stopped the request and the Operation of the request, and it never puts a token, Auth Subject,
// IP, Origin or Host value in the record. A logger failure never changes the answer (SPEC-160 §59 item 62).
import { randomUUID } from "node:crypto";
import type { FailClosedControlCategory, LogEvent } from "@off-r39x/observability";
import type { Context } from "hono";
import { actorContext } from "./actor-context.ts";
import type { ApiEnvironment } from "./failure.ts";
import { isRateLimitExempt, type RouteClassifier } from "./routes.ts";

type AppContext = Context<ApiEnvironment>;

export interface FailClosedFields {
  readonly errorCode: string;
  readonly failureClass: NonNullable<LogEvent["failure_class"]>;
  readonly level: LogEvent["level"];
  readonly result: LogEvent["result"];
  readonly classId?: string | undefined;
}

/**
 * OBS-SEC-011: the Operation of the route the request matched, or HTTP.UNMATCHED_ROUTE (no execution id) for a request
 * that matches no Operation (unmatched path, unsupported method, preflight). A matched route without an Operation ID
 * (`/auth/*`) carries no operation_id until UCR-160-004 (1) is decided.
 */
function operationOf(c: AppContext): Pick<LogEvent, "operation_id" | "operation_execution_id"> {
  const operation = c.get("operationId");
  const execution = c.get("operationExecutionId");
  if (operation && execution) return { operation_id: operation, operation_execution_id: execution };
  if (c.get("routeMatched")) return {};
  return { operation_id: "HTTP.UNMATCHED_ROUTE" };
}

export function logFailClosed(
  c: AppContext,
  control: FailClosedControlCategory,
  fields: FailClosedFields,
): void {
  try {
    c.get("logger")?.log({
      event_name: "security.fail_closed.triggered",
      level: fields.level,
      result: fields.result,
      is_retry: false,
      request_id: c.get("requestId"),
      ...operationOf(c),
      ...actorContext(c),
      control_category: control,
      ...(fields.classId ? { class_id: fields.classId } : {}),
      error_code: fields.errorCode,
      failure_class: fields.failureClass,
    });
  } catch {
    /* Logging is not business authority. */
  }
}

/**
 * Classifies the request against the route registry as soon as the request context exists (it runs inside
 * requestContextMiddleware), so every refusal that precedes rate limit Stage 1 (a Host refusal) still knows its
 * Operation. Stage 1 keeps what is set here.
 */
export function classifyEarly(c: AppContext, classify: RouteClassifier): void {
  if (isRateLimitExempt(c.req.method, c.req.path)) return;
  const route = classify(c.req.method, c.req.path);
  if (!route) return;
  c.set("routeMatched", true);
  c.set("rateLimitClass", route.classId);
  c.set("operationId", route.operationId ?? undefined);
  if (route.operationId) c.set("operationExecutionId", randomUUID());
}
