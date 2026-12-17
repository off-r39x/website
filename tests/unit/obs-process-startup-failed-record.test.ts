// PR-B3 T1 (TC-OBS-REC-011-001): the process.startup.failed record, its schema and the entry helper
// (SPEC-160 v2.12.0 section 22.5 OBS-REC-011 1, 2, 4, 5, section 19.2, section 15, section 59 item 76, OBS-LOG-002,
// TST-OBS-001).
//
// emitStartupFailure(service, step, env, sink) is the one function the three process entries call. With a step (a
// StartupFailure of @off-r39x/config, or any object of the same shape) it writes one process.startup.failed line
// through the real logger schema: ERROR / FAILED, no retry, null failure_class, no operation and no request, the
// STARTUP_* error_code of the step, the validated environment, the section 19.2 actor_type of the process and an
// explicit actor_ref null. The logger refuses every other shape (Invalid log record). Logging never throws.
// Synthetic data only.
//
// Written before the implementation: emitStartupFailure, PROCESS_ACTOR_TYPES, the event name process.startup.failed
// and STARTUP_ERROR_CODES are not exported / known yet, so at run time the imports are undefined and the assertions
// below fail (this file does not type-check until they exist: an intended failure).

import { EventEmitter } from "node:events";
import { STARTUP_ERROR_CODES } from "@off-r39x/config";
import {
  createLogger,
  emitStartupFailure,
  guardStreamErrors,
  type LogEvent,
  PROCESS_ACTOR_TYPES,
  STARTUP_FAILURE_CODES,
} from "@off-r39x/observability";
import { describe, expect, it } from "vitest";

const EVENT = "process.startup.failed";
const SECRET_LIKE = "invalid-sensitive-value";
const UUID = "00000000-0000-4000-8000-0000000b3a01";
const EXPECTED_CODES = [
  "STARTUP_DATABASE_CLIENT",
  "STARTUP_TOKEN_VERIFIER",
  "STARTUP_RATE_LIMIT_STORE_ADAPTER",
  "STARTUP_RATE_LIMITER",
  "STARTUP_HTTP_APP",
  "STARTUP_READINESS_PROBE",
  "STARTUP_HTTP_LISTEN",
  "STARTUP_PROVIDER_ADAPTER",
  "STARTUP_WORKER_JOBS",
  "STARTUP_WORKER_HOST",
] as const;
const PROCESSES = [
  ["API", "GUEST"],
  ["EMAIL_WORKER", "SYSTEM_WORKER"],
  ["RECONCILIATION_WORKER", "SCHEDULED_RECONCILIATION"],
] as const;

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
/** A valid process.startup.failed record: a rejection below then comes from the field under test. */
const startupFailed = (extra: Record<string, unknown> = {}) => ({
  event_name: EVENT,
  level: "ERROR",
  result: "FAILED",
  is_retry: false,
  failure_class: null,
  operation_id: null,
  operation_execution_id: null,
  request_id: null,
  error_code: "STARTUP_HTTP_LISTEN",
  actor_ref: null,
  ...extra,
});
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

describe("TC-OBS-REC-011-001 process.startup.failed record (OBS-REC-011, section 19.2, OBS-LOG-002, TST-OBS-001)", () => {
  it("TC-OBS-REC-011-001 (a) the section 19.2 table maps each process to its actor_type", () => {
    expect(PROCESS_ACTOR_TYPES, "exported by @off-r39x/observability").toEqual({
      API: "GUEST",
      EMAIL_WORKER: "SYSTEM_WORKER",
      RECONCILIATION_WORKER: "SCHEDULED_RECONCILIATION",
    });
  });

  it.each(PROCESSES)(
    "TC-OBS-REC-011-001 (a) %s: one line with every value of OBS-REC-011 1 and the section 19.2 actor",
    (service, actorType) => {
      expect(emitStartupFailure, "exported by @off-r39x/observability").toBeTypeOf("function");
      const lines: string[] = [];
      emitStartupFailure(
        service,
        { environment: "development", errorCode: "STARTUP_HTTP_APP" },
        {},
        (line) => {
          lines.push(line);
        },
      );
      expect(lines).toHaveLength(1);
      const record = JSON.parse(lines[0] as string) as Record<string, unknown>;
      expect(record).toMatchObject({
        schema_version: 1,
        event_name: EVENT,
        level: "ERROR",
        result: "FAILED",
        is_retry: false,
        failure_class: null,
        operation_id: null,
        operation_execution_id: null,
        request_id: null,
        error_code: "STARTUP_HTTP_APP",
        service,
        environment: "development",
        actor_type: actorType,
        actor_ref: null,
      });
      expect(record.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(record).not.toHaveProperty("control_category");
      expect(record.event_name).not.toBe("security.fail_closed.triggered");
      for (const key of ["message", "stack", "cause", "error"])
        expect(record, key).not.toHaveProperty(key);
    },
  );

  it("TC-OBS-REC-011-001 (b) STARTUP_ERROR_CODES is the ten values in order and each is accepted, UNEXPECTED_INTERNAL_ERROR included", () => {
    expect(STARTUP_ERROR_CODES, "exported by @off-r39x/config").toEqual(EXPECTED_CODES);
    // OBS-REC-011 2: the log schema holds the same source-controlled list (observability cannot import config).
    expect(STARTUP_FAILURE_CODES, "exported by @off-r39x/observability").toEqual(EXPECTED_CODES);
    for (const code of [...EXPECTED_CODES, "UNEXPECTED_INTERNAL_ERROR"] as const) {
      if (code !== "UNEXPECTED_INTERNAL_ERROR") expect(code).toMatch(/^STARTUP_[A-Z0-9_]+$/);
      const lines: string[] = [];
      emitStartupFailure("API", { environment: "test", errorCode: code }, {}, (line) => {
        lines.push(line);
      });
      expect(lines, code).toHaveLength(1);
      expect(JSON.parse(lines[0] as string).error_code).toBe(code);
      expect(accept(startupFailed({ error_code: code })).error_code).toBe(code);
    }
  });

  it.each([
    ["a lower-case error_code", { error_code: "startup_http_listen" }],
    ["the bare prefix", { error_code: "STARTUP_" }],
    ["an unregistered STARTUP_ code", { error_code: "STARTUP_OTHER" }],
    ["a readiness error_code", { error_code: "READINESS_TIMEZONE" }],
    ["a response error_code", { error_code: "TEMPORARY_UNAVAILABLE" }],
    ["no error_code", { error_code: undefined }],
    ["a WARN level", { level: "WARN" }],
    ["an INFO level", { level: "INFO" }],
    ["a REJECTED result", { result: "REJECTED" }],
    ["a SUCCESS result", { result: "SUCCESS" }],
    ["a TEMPORARY_FAILURE failure_class", { failure_class: "TEMPORARY_FAILURE" }],
    ["an omitted failure_class", { failure_class: undefined }],
    ["a retry", { is_retry: true, attempt_number: 1 }],
    ["the startup internal key", { operation_id: "STARTUP.SECURITY_CONFIGURATION" }],
    ["an API Operation ID", { operation_id: "API-PUB-001" }],
    ["an operation_execution_id", { operation_execution_id: UUID }],
    ["a request_id", { request_id: UUID }],
    ["an omitted operation_id", { operation_id: undefined }],
    ["an omitted operation_execution_id", { operation_execution_id: undefined }],
    ["an omitted request_id", { request_id: undefined }],
    ["a control_category", { control_category: "security_configuration" }],
    ["no actor_ref", { actor_ref: undefined }],
    ["a string actor_ref", { actor_ref: "api" }],
  ])("TC-OBS-REC-011-001 (c) process.startup.failed with %s is rejected", (_name, extra) => {
    accept(startupFailed());
    reject(startupFailed(extra));
  });

  it("TC-OBS-REC-011-001 (d) a failing sink and an invalid step environment never throw and write nothing", () => {
    expect(() =>
      emitStartupFailure("API", { environment: "test", errorCode: "STARTUP_HTTP_APP" }, {}, () => {
        throw new Error(`Synthetic ${SECRET_LIKE}`);
      }),
    ).not.toThrow();
    expect(() =>
      emitStartupFailure(
        "API",
        { environment: "test", errorCode: "STARTUP_HTTP_APP" },
        {},
        async () => {
          throw new Error(`Synthetic ${SECRET_LIKE}`);
        },
      ),
    ).not.toThrow();
    const lines: string[] = [];
    expect(() =>
      emitStartupFailure(
        "API",
        { environment: "invalid" as never, errorCode: "STARTUP_HTTP_APP" },
        {},
        (line) => {
          lines.push(line);
        },
      ),
    ).not.toThrow();
    expect(lines).toEqual([]);
  });

  it("TC-OBS-REC-011-001 (d) the line never holds the environment variables it was given", () => {
    const lines: string[] = [];
    emitStartupFailure(
      "EMAIL_WORKER",
      { environment: "test", errorCode: "STARTUP_WORKER_HOST" },
      {
        APP_ENV: SECRET_LIKE,
        SYNTHETIC_SETTING: `synthetic-${SECRET_LIKE}-setting`,
      },
      (line) => {
        lines.push(line);
      },
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(SECRET_LIKE);
    expect(lines[0]).not.toContain("-setting");
  });
});

// Review of #162: a write to a closed pipe fails through the stream's error event, outside any try/catch. The guard
// keeps it from Node's default handler (OBS-REC-011 5, 6); one listener per stream, however often it is called.
describe("TC-OBS-REC-011-001 (e) guardStreamErrors", () => {
  it("TC-OBS-REC-011-001 (e) adds one error listener per stream and an error event no longer throws", () => {
    const stream = new EventEmitter();
    expect(() => stream.emit("error", new Error(`Synthetic EPIPE ${SECRET_LIKE}`))).toThrow();
    guardStreamErrors(stream as unknown as NodeJS.WritableStream);
    guardStreamErrors(stream as unknown as NodeJS.WritableStream);
    expect(stream.listenerCount("error")).toBe(1);
    expect(() => stream.emit("error", new Error(`Synthetic EPIPE ${SECRET_LIKE}`))).not.toThrow();
  });

  it("TC-OBS-REC-011-001 (e) the default stream is process.stdout, guarded once", () => {
    const before = process.stdout.listenerCount("error");
    guardStreamErrors();
    const count = process.stdout.listenerCount("error");
    // One listener is added unless this module already guarded stdout (a default sink used earlier in the same
    // module instance): the increase is 0 or 1, never more, and stdout holds at least the guard.
    expect(count - before).toBeGreaterThanOrEqual(0);
    expect(count - before).toBeLessThanOrEqual(1);
    expect(count).toBeGreaterThan(0);
    guardStreamErrors();
    guardStreamErrors(process.stdout);
    expect(process.stdout.listenerCount("error")).toBe(count);
  });
});
