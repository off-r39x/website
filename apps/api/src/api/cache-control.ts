import type { Context } from "hono";
import type { ApiEnvironment } from "./failure.ts";
import { classifyRequest } from "./routes.ts";

/** SPEC-110 §28: every response of these Operations, success or failure, is `private, no-store`. */
const PRIVATE_NO_STORE_OPERATIONS: ReadonlySet<string> = new Set(["API-PUR-ELG-001"]);

/**
 * The Cache-Control of a response. Looked up by method and path from the route registry, so it also holds for
 * the responses produced before the rate limit stage names the Operation (drain, Host mismatch).
 */
export function cacheControlFor(c: Context<ApiEnvironment>): string {
  const operationId = classifyRequest(c.req.method, c.req.path)?.operationId;
  return operationId && PRIVATE_NO_STORE_OPERATIONS.has(operationId)
    ? "private, no-store"
    : "no-store";
}
