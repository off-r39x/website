import type { Context } from "hono";
import type { ApiEnvironment } from "./failure.ts";
import { classifyRequest } from "./routes.ts";

/** SPEC-110 §28: every response of these Operations, success or failure, is `private, no-store`. */
const PRIVATE_NO_STORE_OPERATIONS: ReadonlySet<string> = new Set(["API-PUR-ELG-001"]);

/**
 * The Cache-Control of a response. Taken from the early classification of the request (the app's route registry),
 * or looked up by method and path when it did not run, so it also holds for the responses produced before the rate
 * limit stage (drain, Host mismatch).
 */
export function cacheControlFor(c: Context<ApiEnvironment>): string {
  // The early classification when it ran (a miss included), so the route is not matched again.
  const early = c.get("routeClassification");
  const operationId =
    early === undefined
      ? classifyRequest(c.req.method, c.req.path)?.operationId
      : early?.operationId;
  return operationId && PRIVATE_NO_STORE_OPERATIONS.has(operationId)
    ? "private, no-store"
    : "no-store";
}
