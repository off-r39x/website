import type { Context } from "hono";
import type { ApiEnvironment } from "./failure.ts";
import { classifyRequest } from "./routes.ts";

/** SPEC-110 §28: every response of these Operations, success or failure, is `private, no-store`. */
const PRIVATE_NO_STORE_OPERATIONS: ReadonlySet<string> = new Set(["API-PUR-ELG-001"]);

/**
 * SPEC-110 §31 (UCR-110-019), §30, §33, SEC-AUTH-013, SEC-WEB-009: the owner Order reads, the cancellation answer and
 * the owner Entry Ticket reads, the QR included, are `no-store, private, max-age=0` and carry `Pragma: no-cache`, whatever the status.
 */
const OWNER_DATA_OPERATIONS: ReadonlySet<string> = new Set([
  "API-ORD-001",
  "API-ORD-002",
  "API-ORD-003",
  "API-TKT-001",
  "API-TKT-002",
  "API-TKT-003",
]);

// The early classification when it ran (a miss included), so the route is not matched again; otherwise looked up by
// method and path, so it also holds for the responses produced before the rate limit stage (drain, Host mismatch).
function operationOf(c: Context<ApiEnvironment>): string | undefined {
  const early = c.get("routeClassification");
  const operationId =
    early === undefined
      ? classifyRequest(c.req.method, c.req.path)?.operationId
      : early?.operationId;
  return operationId ?? undefined;
}

/** The Cache-Control of a response. */
export function cacheControlFor(c: Context<ApiEnvironment>): string {
  const operationId = operationOf(c);
  if (operationId && OWNER_DATA_OPERATIONS.has(operationId)) return "no-store, private, max-age=0";
  return operationId && PRIVATE_NO_STORE_OPERATIONS.has(operationId)
    ? "private, no-store"
    : "no-store";
}

/** The Pragma of a response: `no-cache` for the owner data Operations above, none otherwise. */
export function pragmaFor(c: Context<ApiEnvironment>): "no-cache" | undefined {
  const operationId = operationOf(c);
  return operationId && OWNER_DATA_OPERATIONS.has(operationId) ? "no-cache" : undefined;
}
