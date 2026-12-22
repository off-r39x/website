import { randomUUID } from "node:crypto";
import { type createLogger, type LogEvent, withLogCorrelation } from "@off-r39x/observability";
import type { Context, MiddlewareHandler } from "hono";
import { actorContext } from "../actor-context.ts";
import { cacheControlFor, pragmaFor } from "../cache-control.ts";
import { classifyEarly } from "../fail-closed.ts";
import type { ApiEnvironment } from "../failure.ts";
import { LOGGED_ROUTE_TEMPLATES, type RouteClassifier } from "../routes.ts";

/**
 * SPEC-110 §17: a canonical UUID (lower-case, 36 characters, version 1-8, RFC 9562 variant; not nil or
 * max) is adopted as is. Anything else is dropped (never logged or echoed) and replaced by a generated UUID.
 */
const CANONICAL_REQUEST_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function adoptableRequestId(value: string | undefined): string | undefined {
  return value !== undefined && CANONICAL_REQUEST_ID.test(value) ? value : undefined;
}

export function requestContextMiddleware(dependencies: {
  readonly logger?: ReturnType<typeof createLogger> | undefined;
  /** The route registry classifier: the Operation of the request is known from the start (OBS-SEC-011). */
  readonly classify?: RouteClassifier;
}): MiddlewareHandler<ApiEnvironment> {
  return async (c, next) => {
    const started = Date.now();
    c.set("requestId", adoptableRequestId(c.req.header("X-Request-Id")) ?? randomUUID());
    c.set("logger", dependencies.logger);
    c.set("operationExecutionId", undefined);
    c.set("operationId", undefined);
    c.set("rateLimitClass", undefined);
    c.set("routeMatched", undefined);
    c.set("routeClassification", undefined);
    c.set("clientIp", undefined);
    c.set("guardSaturated", undefined);
    c.set("verificationSlot", undefined);
    c.set("authSubjectRef", undefined);
    c.set("authorizationConfirmed", false);
    c.set("provisioningSubject", undefined);
    if (dependencies.classify) classifyEarly(c, dependencies.classify);
    c.header("X-Request-Id", c.get("requestId"));
    c.header("Cache-Control", cacheControlFor(c));
    const pragma = pragmaFor(c);
    if (pragma) c.header("Pragma", pragma);
    // OBS-GEN-002 (Issue #127): everything the request does, its database log events included, takes its request_id
    // and, once a route is matched, its Operation and execution. Read at log time: the Operation can be set later
    // (rate limit Stage 1).
    await withLogCorrelation(
      () => ({ request_id: c.get("requestId"), ...operationContext(c) }),
      () => next(),
    );
    dependencies.logger?.log({
      event_name: "http.request.completed",
      level: c.res.status >= 500 ? "ERROR" : "INFO",
      result: c.res.status < 400 ? "SUCCESS" : c.res.status >= 500 ? "FAILED" : "REJECTED",
      is_retry: false,
      request_id: c.get("requestId"),
      ...operationContext(c),
      ...actorContext(c),
      http_method: (["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"].includes(
        c.req.method,
      )
        ? c.req.method
        : "GET") as "GET",
      http_route: LOGGED_ROUTE_TEMPLATES.has(c.req.routePath) ? c.req.routePath : "/",
      http_status: c.res.status,
      duration_ms: Math.max(0, Date.now() - started),
    });
  };
}

export function operationContext(c: Context<ApiEnvironment>) {
  const execution = c.get("operationExecutionId");
  const operation = c.get("operationId");
  return execution && operation
    ? { operation_id: operation, operation_execution_id: execution }
    : {};
}

export function securityEvent(
  c: Context<ApiEnvironment>,
  event_name: LogEvent["event_name"],
  error_code?: string,
): void {
  c.get("logger")?.log({
    event_name,
    level: error_code ? "WARN" : "INFO",
    result: error_code ? "REJECTED" : "SUCCESS",
    is_retry: false,
    request_id: c.get("requestId"),
    ...operationContext(c),
    ...actorContext(c),
    ...(error_code
      ? {
          error_code,
          failure_class: error_code.endsWith("UNAVAILABLE")
            ? "TEMPORARY_FAILURE"
            : "SECURITY_FAILURE",
        }
      : {}),
  });
}
