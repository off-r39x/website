// SPEC-160 §36.3 / §42 (`r39x_audit_write_failures_total`): a recording double of the metrics port the API is given
// (`auditWriteFailures`). The port is declared here, not imported. Test-only.

export interface RecordingAuditWriteFailureMetrics {
  failure(operation: string, reason: string): void;
  snapshot(): { readonly failures: readonly never[] };
  /** Every `failure(operation, reason)` call, in order. */
  readonly calls: { operation: string; reason: string }[];
}

/** The text of the exception of a broken metric: it must reach no log and no response. */
export const METRIC_FAILURE_MARKER = "synthetic-metric-failure-0004";

export function createRecordingAuditWriteFailureMetrics(
  options: { readonly throws?: boolean } = {},
): RecordingAuditWriteFailureMetrics {
  const calls: { operation: string; reason: string }[] = [];
  return {
    calls,
    failure(operation, reason) {
      calls.push({ operation, reason });
      if (options.throws) throw new Error(METRIC_FAILURE_MARKER);
    },
    snapshot: () => ({ failures: [] }),
  };
}
