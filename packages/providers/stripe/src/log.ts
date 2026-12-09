import { currentLogCorrelation, type LogEvent } from "@off-r39x/observability";
import type { Logger } from "./client";

type CorrelatedKey = "request_id" | "operation_id" | "operation_execution_id";

/**
 * Writes a record carrying the calling processing's request_id and its Operation with the execution
 * (SPEC-160 section 9.1, 9.2, 15; OBS-GEN-002). Outside a correlation the IDs are left out. With
 * `requireOperation` nothing is written unless the Operation and its execution are both known, because a
 * security.fail_closed.triggered record may not carry an invented Operation (OBS-SEC-011). A logger failure,
 * including a rejected record, never reaches the caller (section 59 item 62, OBS-GEN-003).
 */
export function logCorrelated(
  logger: Logger | undefined,
  event: Omit<LogEvent, CorrelatedKey>,
  options?: { readonly requireOperation?: boolean },
): void {
  if (!logger) return;
  try {
    const { request_id, operation_id, operation_execution_id } = currentLogCorrelation();
    const operation = operation_id && operation_execution_id;
    if (options?.requireOperation && !operation) return;
    logger.log({
      ...event,
      ...(request_id ? { request_id } : {}),
      ...(operation ? { operation_id, operation_execution_id } : {}),
    } as LogEvent);
  } catch {
    // Observability never changes the outcome of the call it describes.
  }
}
