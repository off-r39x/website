import { performance } from "node:perf_hooks";
import { currentLogCorrelation, type LogEvent } from "@off-r39x/observability";
import type { Pool } from "pg";
import { classifyDatabaseError, isSqlstate, sqlState } from "./errors.ts";

export type DatabaseLogger = { log(event: LogEvent): void };
/**
 * Observability failures must never alter database outcomes or cleanup. The event takes the request_id,
 * operation_id and operation_execution_id of the processing it runs in (withLogCorrelation; SPEC-160 §8, §9, §15,
 * OBS-GEN-002), so an HTTP 503 can be matched with the database failure behind it. A value the event sets itself
 * wins, and the operation and its execution are one pair: an event that names either keeps its own and takes only
 * request_id from the context. Outside every context (a worker without one, the seed, startup) nothing is added.
 */
export function logDatabase(logger: DatabaseLogger | undefined, event: LogEvent): void {
  if (!logger) return;
  const { request_id, operation_id, operation_execution_id } = currentLogCorrelation();
  const ownOperation = event.operation_id != null || event.operation_execution_id != null;
  logDatabaseUncorrelated(logger, {
    ...(request_id ? { request_id } : {}),
    ...(!ownOperation && operation_id && operation_execution_id
      ? { operation_id, operation_execution_id }
      : {}),
    ...event,
  });
}
/**
 * For an event that does not belong to the processing it happens to run in: the idle pool error fires in the async
 * context of whatever opened the socket, which may be an earlier, unrelated request.
 */
export function logDatabaseUncorrelated(logger: DatabaseLogger | undefined, event: LogEvent): void {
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

/**
 * Internal (not exported from the package index). A single read sent straight to the pool, outside transaction(), whose
 * failure nothing else records: one the repository absorbs into a partial answer instead of throwing (SPEC-110 sections
 * 31 and 50: the Order detail's notification summary is null, and the 200 is no failure at the HTTP boundary), or one
 * answered 503 / 500, where the HTTP boundary keeps only the status (the Order detail's Order statement). Each one
 * is recorded exactly once, as `transaction()` records a failed attempt (SPEC-160 sections 15, 17 and 23,
 * OBS-DB-001 / 002): a statement timeout as `logDirectQueryTimeout` does; an unreachable database (a typed
 * `DatabaseUnavailableError`, see `typeDirectQueryFailure`, or an unavailable-class SQLSTATE) as
 * `db.availability.failed`; a retryable SQLSTATE or the deadline as a `db.statement.completed` with
 * `TEMPORARY_FAILURE`; any other error as a `db.statement.completed` that is not classified (`failure_class` null,
 * `error_code` `UNEXPECTED_INTERNAL_ERROR`). Every one is at ERROR: the read is not retried, so a temporary failure is
 * final, and `transaction()` logs a failed attempt (40001 included) at ERROR too (SPEC-160 section 17 does not cover a
 * single read that is not retried; decided 2026-12-07). `error` is the typed driver error, or the
 * repository's own Error for an answer of an unexpected shape. Only the source-controlled `queryName`, a SQLSTATE and the
 * duration are logged; never the error message, its detail or the SQL text.
 */
export function logDirectQueryFailure(
  pool: Pool,
  error: unknown,
  observation: { queryName: string; startedAt: number },
): void {
  const { kind } = classifyDatabaseError(error);
  if (kind === "statement_timeout") {
    logDirectQueryTimeout(pool, error, observation);
    return;
  }
  const code = sqlState(error);
  const common = {
    result: "FAILED",
    is_retry: false,
    attempt_number: 1,
    query_name: observation.queryName,
    ...(isSqlstate(code) ? { sqlstate: code } : {}),
    duration_ms: Math.floor(performance.now() - observation.startedAt),
  } as const;
  const logger = databaseLogger(pool);
  if (kind === "unavailable") {
    logDatabase(logger, {
      event_name: "db.availability.failed",
      level: "ERROR",
      failure_class: "TEMPORARY_FAILURE",
      ...common,
    });
    return;
  }
  if (kind === "retryable" || kind === "deadline") {
    logDatabase(logger, {
      event_name: "db.statement.completed",
      level: "ERROR",
      failure_class: "TEMPORARY_FAILURE",
      ...common,
    });
    return;
  }
  logDatabase(logger, {
    event_name: "db.statement.completed",
    level: "ERROR",
    failure_class: null,
    error_code: "UNEXPECTED_INTERNAL_ERROR",
    ...common,
  });
}
