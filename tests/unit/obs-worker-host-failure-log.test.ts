// PR-B C1 (TC-OBS-REC-010-002): the Worker host failure records and their schema (SPEC-160 v2.11.0 section 22.4
// OBS-REC-010, section 19.2, section 9.1 / 9.2, section 22.3, OBS-COR-002, OBS-COR-012, OBS-LOG-002, TST-OBS-001).
//
// workerHostFailureRecord (packages/observability) builds the record of each host failure; the logger accepts
// exactly the section 22.4 shapes: worker.host.failed with one of four error_code values (ERROR / FAILED), only
// JOB_FAILED carrying the job's section 9.1 internal key and the execution id the host generated, the shutdown
// deadline as reliability.timeout.occurred, and a readiness exception as health.readiness.failed. No Worker host
// failure is security.fail_closed.triggered (OBS-REC-010 6). Each of the six records is a process-level record of a
// Worker: it carries an explicit actor_ref null (section 19.2, OBS-COR-012) and the Worker logger's context supplies
// the actor_type (EMAIL_WORKER / SYSTEM_WORKER or RECONCILIATION_WORKER / SCHEDULED_RECONCILIATION). Synthetic data only.
//
// Written before the implementation: WORKER_HOST_ERROR_CODES and workerHostFailureRecord are not exported yet and the
// event name worker.host.failed is not in the schema, so at run time the imports are undefined and the assertions
// below fail (this file does not type-check until they exist: an intended failure).
import {
  createLogger,
  type LogEvent,
  WORKER_HOST_ERROR_CODES,
  workerHostFailureRecord,
} from "@off-r39x/observability";
import { describe, expect, it } from "vitest";

const WORKER_HOST_FAILED = "worker.host.failed";
const EXECUTION_ID = "00000000-0000-4000-8000-0000000010a2";
const JOB_KEY = "RECON.REFUND";

type HostFailure = Parameters<typeof workerHostFailureRecord>[0];
const FAILURES: readonly HostFailure[] = [
  { kind: "JOB_FAILED", operationId: JOB_KEY, operationExecutionId: EXECUTION_ID },
  { kind: "TICK_FAILED" },
  { kind: "HEALTH_SERVER_FAILED" },
  { kind: "SHUTDOWN_FAILED" },
  { kind: "SHUTDOWN_TIMEOUT", durationMs: 15_000 },
  { kind: "READINESS_EXCEPTION" },
];

/** The two Worker contexts of section 19.2: service and process actor_type go together (OBS-COR-012). */
const WORKER_CONTEXTS = [
  ["Email Worker", { service: "EMAIL_WORKER", environment: "test", actor_type: "SYSTEM_WORKER" }],
  [
    "Reconciliation Worker",
    {
      service: "RECONCILIATION_WORKER",
      environment: "test",
      actor_type: "SCHEDULED_RECONCILIATION",
    },
  ],
] as const;
type WorkerContext = (typeof WORKER_CONTEXTS)[number][1];
const RECONCILIATION_CONTEXT: WorkerContext = WORKER_CONTEXTS[1][1];

function collecting(context: WorkerContext = RECONCILIATION_CONTEXT) {
  const lines: string[] = [];
  const logger = createLogger(context, (line) => {
    lines.push(line);
  });
  return { lines, logger };
}
function accept(
  record: unknown,
  context: WorkerContext = RECONCILIATION_CONTEXT,
): Record<string, unknown> {
  const { lines, logger } = collecting(context);
  expect(() => logger.log(record as LogEvent)).not.toThrow();
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0] as string) as Record<string, unknown>;
}
function reject(record: unknown): void {
  const { lines, logger } = collecting();
  expect(() => logger.log(record as LogEvent)).toThrow("Invalid log record");
  expect(lines).toEqual([]);
}
function without<T extends Record<string, unknown>>(
  record: T,
  key: string,
): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...record };
  delete copy[key];
  return copy;
}
const build = (failure: HostFailure): unknown => {
  expect(workerHostFailureRecord, "exported by @off-r39x/observability").toBeTypeOf("function");
  return workerHostFailureRecord(failure);
};

/**
 * A valid worker.host.failed record of the given kind; a rejection below then comes from the field under test. It
 * carries the section 19.2 explicit actor_ref null (OBS-COR-012).
 */
const hostFailed = (extra: Record<string, unknown> = {}) => ({
  event_name: WORKER_HOST_FAILED,
  level: "ERROR",
  result: "FAILED",
  is_retry: false,
  failure_class: null,
  error_code: "TICK_FAILED",
  actor_ref: null,
  ...extra,
});
const jobFailed = (extra: Record<string, unknown> = {}) =>
  hostFailed({
    error_code: "JOB_FAILED",
    operation_id: JOB_KEY,
    operation_execution_id: EXECUTION_ID,
    ...extra,
  });

describe("TC-OBS-REC-010-002 Worker host failure records (OBS-REC-010, SPEC-160 section 22.4, OBS-COR-002, OBS-LOG-002, TST-OBS-001)", () => {
  it("TC-OBS-REC-010-002 (a) the exported error_code registry is the four values of the section 22.4 table", () => {
    expect(WORKER_HOST_ERROR_CODES).toEqual([
      "JOB_FAILED",
      "TICK_FAILED",
      "HEALTH_SERVER_FAILED",
      "SHUTDOWN_FAILED",
    ]);
  });

  it("TC-OBS-REC-010-002 (a) JOB_FAILED carries the job's internal key and the host-generated execution id", () => {
    const record = accept(build(FAILURES[0] as HostFailure));
    expect(record).toMatchObject({
      event_name: WORKER_HOST_FAILED,
      level: "ERROR",
      result: "FAILED",
      is_retry: false,
      error_code: "JOB_FAILED",
      operation_id: JOB_KEY,
      operation_execution_id: EXECUTION_ID,
    });
    expect(record.failure_class ?? null).toBeNull();
  });

  it.each(["TICK_FAILED", "HEALTH_SERVER_FAILED", "SHUTDOWN_FAILED"] as const)(
    "TC-OBS-REC-010-002 (a) %s is worker.host.failed without operation_id or an execution id",
    (kind) => {
      const record = accept(build({ kind }));
      expect(record).toMatchObject({
        event_name: WORKER_HOST_FAILED,
        level: "ERROR",
        result: "FAILED",
        is_retry: false,
        error_code: kind,
      });
      expect(record.failure_class ?? null).toBeNull();
      expect(record).not.toHaveProperty("operation_id");
      expect(record).not.toHaveProperty("operation_execution_id");
    },
  );

  it("TC-OBS-REC-010-002 (a) a shutdown deadline overrun is reliability.timeout.occurred with the elapsed time and no operation", () => {
    const record = accept(build({ kind: "SHUTDOWN_TIMEOUT", durationMs: 15_000 }));
    expect(record).toMatchObject({
      event_name: "reliability.timeout.occurred",
      level: "ERROR",
      result: "FAILED",
      is_retry: false,
      duration_ms: 15_000,
    });
    expect(record.failure_class ?? null).toBeNull();
    expect(record).not.toHaveProperty("operation_id");
    expect(record).not.toHaveProperty("operation_execution_id");
    expect(record).not.toHaveProperty("error_code");
  });

  it("TC-OBS-REC-010-002 (a) a readiness exception of the host is health.readiness.failed UNEXPECTED_INTERNAL_ERROR (OBS-REC-010 4)", () => {
    const record = accept(build({ kind: "READINESS_EXCEPTION" }));
    expect(record).toMatchObject({
      event_name: "health.readiness.failed",
      level: "ERROR",
      result: "FAILED",
      error_code: "UNEXPECTED_INTERNAL_ERROR",
    });
    expect(record).not.toHaveProperty("operation_id");
    expect(record).not.toHaveProperty("operation_execution_id");
  });

  it("TC-OBS-REC-010-002 (a) none of the six host failures is security.fail_closed.triggered and none has a control_category", () => {
    for (const failure of FAILURES) {
      const record = accept(build(failure));
      expect(record.event_name, failure.kind).not.toBe("security.fail_closed.triggered");
      expect(record, failure.kind).not.toHaveProperty("control_category");
    }
  });

  it("TC-OBS-REC-010-002 (b) the accepted baselines are accepted, a registered Worker key included", () => {
    expect(accept(hostFailed())).toMatchObject({ error_code: "TICK_FAILED" });
    for (const key of ["WORKER.EMAIL.DELIVERY", "RECON.ORDER.PREPARED", "RECOVERY.AUTOMATIC"])
      expect(accept(jobFailed({ operation_id: key }))).toMatchObject({ operation_id: key });
  });

  it.each([
    [
      "the unexpected-exception code (it is the readiness code, section 22.4 replaces it)",
      { error_code: "UNEXPECTED_INTERNAL_ERROR" },
    ],
    ["a code that is not in the table (JOB_FAILURE)", { error_code: "JOB_FAILURE" }],
    ["a readiness code", { error_code: "READINESS_TIMEZONE" }],
    ["a response code", { error_code: "TEMPORARY_UNAVAILABLE" }],
    ["a lower-case code", { error_code: "tick_failed" }],
    ["no error_code", { error_code: undefined }],
    ["a WARN level", { level: "WARN" }],
    ["an INFO level", { level: "INFO" }],
    ["a REJECTED result", { result: "REJECTED" }],
    ["a SUCCESS result", { result: "SUCCESS" }],
  ])("TC-OBS-REC-010-002 (b) worker.host.failed with %s is rejected", (_name, extra) => {
    accept(hostFailed());
    reject(hostFailed(extra));
    reject(jobFailed(extra));
  });

  it.each(["TICK_FAILED", "HEALTH_SERVER_FAILED", "SHUTDOWN_FAILED"] as const)(
    "TC-OBS-REC-010-002 (b) %s with an operation_id (and an execution id) is rejected: only JOB_FAILED has an operation",
    (code) => {
      accept(hostFailed({ error_code: code }));
      reject(
        hostFailed({
          error_code: code,
          operation_id: JOB_KEY,
          operation_execution_id: EXECUTION_ID,
        }),
      );
      reject(hostFailed({ error_code: code, operation_execution_id: EXECUTION_ID }));
    },
  );

  it.each([
    ["an HTTP Operation ID (API-PUB-001)", { operation_id: "API-PUB-001" }],
    ["the unmatched-route internal key", { operation_id: "HTTP.UNMATCHED_ROUTE" }],
    ["the startup internal key", { operation_id: "STARTUP.SECURITY_CONFIGURATION" }],
    ["the readiness internal key", { operation_id: "READINESS.SECURITY_CONFIGURATION" }],
    ["a key that is not in section 9.1 (RECON.UNKNOWN)", { operation_id: "RECON.UNKNOWN" }],
    ["no operation_id", { operation_id: undefined }],
    ["no operation_execution_id", { operation_execution_id: undefined }],
    ["a null operation_execution_id", { operation_execution_id: null }],
  ])("TC-OBS-REC-010-002 (b) JOB_FAILED with %s is rejected", (_name, extra) => {
    accept(jobFailed());
    reject(jobFailed(extra));
  });

  it("TC-OBS-REC-010-002 (b) a field outside the allowlist is rejected on the new event", () => {
    accept(hostFailed());
    reject(hostFailed({ message: "Synthetic failure" }));
    reject(hostFailed({ stack: "Synthetic stack" }));
    reject(hostFailed({ control_category: "security_configuration" }));
  });

  it("TC-OBS-REC-010-002 (c) the records carry no message, stack or job input", () => {
    for (const failure of FAILURES) {
      const record = accept(build(failure));
      for (const key of ["message", "stack", "error", "cause", "input", "job", "query_name"])
        expect(record, `${failure.kind} ${key}`).not.toHaveProperty(key);
      expect(JSON.stringify(record), failure.kind).not.toContain("Synthetic");
    }
  });

  it.each(WORKER_CONTEXTS)(
    "TC-OBS-REC-010-002 (d) %s: each of the six records carries an explicit actor_ref null and no actor_type; the logger writes the section 19.2 pair",
    (_name, context) => {
      for (const failure of FAILURES) {
        const built = build(failure) as Record<string, unknown>;
        expect("actor_ref" in built, `${failure.kind} actor_ref key`).toBe(true);
        expect(built.actor_ref, `${failure.kind} actor_ref value`).toBeNull();
        expect("actor_type" in built, `${failure.kind} actor_type key`).toBe(false);
        const written = accept(built, context);
        expect("actor_ref" in written, `${failure.kind} written actor_ref key`).toBe(true);
        expect(written.actor_ref, `${failure.kind} written actor_ref`).toBeNull();
        expect(typeof written.actor_ref).not.toBe("string");
        expect(written.actor_type, failure.kind).toBe(context.actor_type);
        expect(written.service, failure.kind).toBe(context.service);
      }
    },
  );

  it("TC-OBS-REC-010-002 (b) the actor_ref null baselines of worker.host.failed are accepted", () => {
    expect(accept(hostFailed())).toMatchObject({ error_code: "TICK_FAILED", actor_ref: null });
    expect(accept(jobFailed())).toMatchObject({ error_code: "JOB_FAILED", actor_ref: null });
  });

  it.each(["JOB_FAILED", "TICK_FAILED", "HEALTH_SERVER_FAILED", "SHUTDOWN_FAILED"] as const)(
    "TC-OBS-REC-010-002 (b) worker.host.failed %s without actor_ref, or with a worker role as actor_ref, is rejected (OBS-COR-012)",
    (code) => {
      const valid = code === "JOB_FAILED" ? jobFailed() : hostFailed({ error_code: code });
      accept(valid);
      reject(without(valid, "actor_ref"));
      reject({ ...valid, actor_ref: "email-worker" });
      reject({ ...valid, actor_ref: "reconciliation-worker" });
    },
  );

  // SPEC-160 v2.12.0 section 19.2 / OBS-COR-012 (PR-B3, plan Q-B3-1 A): every emitter of health.readiness.failed now
  // writes the process-level actor_ref null, so the schema requires it. B2 left this open (D-19) because the readiness
  // records of PR-B1 had no actor_ref yet. reliability.timeout.occurred is shared with other emitters and stays open.
  it("TC-OBS-REC-010-002 (b) reliability.timeout.occurred without actor_ref is still accepted; health.readiness.failed without actor_ref is rejected and with actor_ref null accepted", () => {
    const timeout = without(
      build({ kind: "SHUTDOWN_TIMEOUT", durationMs: 15_000 }) as never,
      "actor_ref",
    );
    expect(timeout).toMatchObject({
      event_name: "reliability.timeout.occurred",
      duration_ms: 15_000,
    });
    expect(accept(timeout)).toMatchObject({ event_name: "reliability.timeout.occurred" });
    const withActor = build({ kind: "READINESS_EXCEPTION" }) as Record<string, unknown>;
    expect(withActor).toMatchObject({
      event_name: "health.readiness.failed",
      error_code: "UNEXPECTED_INTERNAL_ERROR",
      actor_ref: null,
    });
    expect(accept(withActor)).toMatchObject({ event_name: "health.readiness.failed" });
    reject(without(withActor, "actor_ref"));
  });
});
