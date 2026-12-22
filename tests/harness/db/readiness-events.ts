import type { LogEvent } from "@off-r39x/observability";

// SPEC-160 v2.8.0 section 22.3 OBS-SEC-013: a readiness evaluation records each failing item as one of two events,
// security.fail_closed.triggered (a security item or the rate limit store) or health.readiness.failed (every other
// item); the item is the `error_code` (READINESS_*), no longer a `query_name`. DB unavailability stays
// db.availability.failed and is not a readiness item of these two events. Test only.
const READINESS_FAILURE_EVENTS: ReadonlySet<string> = new Set([
  "security.fail_closed.triggered",
  "health.readiness.failed",
]);

/** The readiness failure events (both classes) among the events a pool recorded. */
export const readinessFailures = (events: readonly LogEvent[]): LogEvent[] =>
  events.filter((event) => READINESS_FAILURE_EVENTS.has(event.event_name));

/** The `error_code` (READINESS_*) of every readiness failure event, in order. */
export const readinessErrorCodes = (events: readonly LogEvent[]): (string | null | undefined)[] =>
  readinessFailures(events).map((event) => event.error_code);
