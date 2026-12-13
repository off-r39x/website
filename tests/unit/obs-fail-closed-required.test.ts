// PR-B C1 (TC-OBS-SEC-010-007): control_category and operation_id are required on security.fail_closed.triggered
// (SPEC-160 v2.8.0 section 22.2 OBS-SEC-010 "必ず持つ" and OBS-SEC-011 "省略しない", section 59 item 73, TST-OBS-001).
// PR-A accepted a record without them so that the PR-B emitters could be fixed first; from PR-B on the logger refuses
// it with "Invalid log record" and nothing reaches the sink. Every record shape that a PR-B emitter writes is accepted.
// Synthetic data only.
//
// Written before the implementation: the absent-value cases fail until the logger makes the two fields required, and
// STARTUP_SECURITY_CONFIGURATION_RECORD / readinessFailureRecord are not exported yet (undefined at run time; this
// file does not type-check until they exist: an intended failure).
import {
  createLogger,
  type LogEvent,
  readinessFailureRecord,
  STARTUP_SECURITY_CONFIGURATION_RECORD,
} from "@off-r39x/observability";
import { describe, expect, it } from "vitest";

const FAIL_CLOSED = "security.fail_closed.triggered";
const REQUEST_ID = "00000000-0000-4000-8000-0000000010b1";
const EXECUTION_ID = "00000000-0000-4000-8000-0000000010b2";

const failClosed = (extra: Record<string, unknown> = {}) => ({
  event_name: FAIL_CLOSED,
  level: "WARN",
  result: "REJECTED",
  is_retry: false,
  request_id: REQUEST_ID,
  operation_id: "API-PUB-001",
  operation_execution_id: EXECUTION_ID,
  control_category: "request_origin",
  error_code: "AUTHORIZATION_DENIED",
  failure_class: "SECURITY_FAILURE",
  ...extra,
});

function collecting() {
  const lines: string[] = [];
  const logger = createLogger(
    { service: "API", environment: "test", actor_type: "GUEST" },
    (line) => {
      lines.push(line);
    },
  );
  return { lines, logger };
}
function accept(record: unknown): Record<string, unknown> {
  const { lines, logger } = collecting();
  expect(() => logger.log(record as LogEvent)).not.toThrow();
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0] as string) as Record<string, unknown>;
}
function reject(record: unknown): void {
  const { lines, logger } = collecting();
  expect(() => logger.log(record as LogEvent)).toThrow("Invalid log record");
  expect(lines).toEqual([]);
}

describe("TC-OBS-SEC-010-007 control_category and operation_id are required on security.fail_closed.triggered (OBS-SEC-010, OBS-SEC-011, TST-OBS-001)", () => {
  it("TC-OBS-SEC-010-007 a record with both fields is accepted", () => {
    expect(accept(failClosed())).toMatchObject({
      control_category: "request_origin",
      operation_id: "API-PUB-001",
    });
  });

  it.each([
    ["an absent control_category", { control_category: undefined }],
    ["a null control_category", { control_category: null }],
    ["an absent operation_id", { operation_id: undefined, operation_execution_id: undefined }],
    ["a null operation_id", { operation_id: null, operation_execution_id: undefined }],
    ["an absent operation_id with an execution id", { operation_id: undefined }],
    [
      "neither field",
      {
        control_category: undefined,
        operation_id: undefined,
        operation_execution_id: undefined,
      },
    ],
  ])("TC-OBS-SEC-010-007 %s is rejected and nothing reaches the sink", (_name, extra) => {
    accept(failClosed());
    reject(failClosed(extra));
  });

  it("TC-OBS-SEC-010-007 the old record of the Worker entry and the API stderr line (no control, no operation) is rejected", () => {
    reject({
      event_name: FAIL_CLOSED,
      level: "ERROR",
      result: "FAILED",
      failure_class: "SECURITY_FAILURE",
      is_retry: false,
    });
    reject({
      event_name: FAIL_CLOSED,
      level: "ERROR",
      result: "FAILED",
      is_retry: false,
      error_code: "TEMPORARY_UNAVAILABLE",
      failure_class: "SECURITY_FAILURE",
    });
  });

  it("TC-OBS-SEC-010-007 the startup record of the PR-B emitters is accepted", () => {
    expect(
      STARTUP_SECURITY_CONFIGURATION_RECORD,
      "exported by @off-r39x/observability",
    ).toBeDefined();
    expect(accept(STARTUP_SECURITY_CONFIGURATION_RECORD)).toMatchObject({
      event_name: FAIL_CLOSED,
      level: "ERROR",
      result: "FAILED",
      is_retry: false,
      failure_class: "SECURITY_FAILURE",
      control_category: "security_configuration",
      operation_id: "STARTUP.SECURITY_CONFIGURATION",
    });
  });

  it("TC-OBS-SEC-010-007 the readiness security records of the PR-B emitters are accepted", () => {
    expect(readinessFailureRecord, "exported by @off-r39x/observability").toBeTypeOf("function");
    for (const [control, errorCode] of [
      ["security_configuration", "READINESS_RUNTIME_PRIVILEGES"],
      ["security_configuration", "READINESS_NEON_AUTH_CONFIGURATION"],
      ["rate_limit", "READINESS_RATE_LIMIT_STORE"],
    ] as const)
      expect(
        accept(readinessFailureRecord({ event: "security", control, errorCode })),
      ).toMatchObject({
        control_category: control,
        operation_id: "READINESS.SECURITY_CONFIGURATION",
        error_code: errorCode,
      });
  });

  it("TC-OBS-SEC-010-007 the /auth/* record shape (request_origin, HTTP.UNMATCHED_ROUTE, no execution id) is accepted", () => {
    for (const [errorCode, control] of [
      ["MALFORMED_REQUEST", "request_origin"],
      ["AUTHORIZATION_DENIED", "request_origin"],
      ["RESOURCE_NOT_FOUND", "request_origin"],
      ["TEMPORARY_UNAVAILABLE", "rate_limit"],
    ] as const)
      expect(
        accept(
          failClosed({
            operation_id: "HTTP.UNMATCHED_ROUTE",
            operation_execution_id: undefined,
            control_category: control,
            error_code: errorCode,
          }),
        ),
      ).toMatchObject({ operation_id: "HTTP.UNMATCHED_ROUTE", control_category: control });
  });
});
