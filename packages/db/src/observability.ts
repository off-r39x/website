import { performance } from "node:perf_hooks";
import type { LogEvent } from "@off-r39x/observability";
import type { Pool } from "pg";
import { classifyDatabaseError } from "./errors.ts";

export type DatabaseLogger = { log(event: LogEvent): void };
/** Observability failures must never alter database outcomes or cleanup. */
export function logDatabase(logger: DatabaseLogger | undefined, event: LogEvent): void {
  try {
    logger?.log(event);
  } catch {
    // Logging is best-effort at the DB boundary; the logger itself remains strict.
  }
}
const observers = new WeakMap<Pool, DatabaseLogger>();
export function observeDatabase(pool: Pool, logger: DatabaseLogger): void {
  observers.set(pool, logger);
}
export function databaseLogger(pool: Pool): DatabaseLogger | undefined {
  return observers.get(pool);
}

/**
 * Internal (not exported from the package index). A statement timeout (57014) on a single read sent
 * straight to the pool is answered `unavailable` by its repository and is also counted: one
 * `reliability.timeout.occurred` in the shape of a 57014 before COMMIT inside transaction()
 * (SPEC-160 sections 22-23, REL-DB-010, OBS-DB-002). `error` is the driver's own error (the `cause`
 * of DrizzleQueryError). Other errors log nothing. `queryName` is a source-controlled constant; the
 * error message and the SQL text are never logged.
 */
export function logDirectQueryTimeout(
  pool: Pool,
  error: unknown,
  observation: { queryName: string; startedAt: number },
): void {
  if (classifyDatabaseError(error).kind !== "statement_timeout") return;
  logDatabase(databaseLogger(pool), {
    event_name: "reliability.timeout.occurred",
    level: "ERROR",
    result: "FAILED",
    failure_class: "TEMPORARY_FAILURE",
    is_retry: false,
    attempt_number: 1,
    query_name: observation.queryName,
    sqlstate: "57014",
    duration_ms: Math.floor(performance.now() - observation.startedAt),
  });
}
