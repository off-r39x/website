// PR-A C1 (TC-OBS-SEC-010-001, TC-OBS-SEC-011-001): the logger schema of security.fail_closed.triggered
// (SPEC-160 v2.7.0 section 22.2 OBS-SEC-010 / OBS-SEC-011, section 9.1, section 59 item 73, TST-OBS-001, OBS-COR-002).
// `control_category` is one of the nine registry values and appears on this event only; the three internal operation
// keys (HTTP.UNMATCHED_ROUTE, STARTUP.SECURITY_CONFIGURATION, READINESS.SECURITY_CONFIGURATION) appear on this event
// only, need no operation_execution_id, and every other operation_id of this event is an API-* Operation ID or an
// existing section 9.1 internal key. A rejected record throws "Invalid log record" and reaches no sink.
// PR-A does not make control_category / operation_id required (PR-B does, after every emitter is fixed), so no case
// here asserts that an absent value is rejected; TC-OBS-SEC-010-007 asserts that from PR-B on. Synthetic data only.
//
// Written before the implementation: FAIL_CLOSED_CONTROL_CATEGORIES is not exported yet, so this file does not
// type-check until packages/observability exports it (an intended failure). Vitest does not type-check, so at run
// time the import is undefined and the assertions below fail instead.
import {
  createLogger,
  FAIL_CLOSED_CONTROL_CATEGORIES,
  type LogEvent,
} from "@off-r39x/observability";
import { describe, expect, it } from "vitest";
import { OPERATION_CLASS_ASSIGNMENT } from "../../packages/security/src/index.ts";

const REQUEST_ID = "00000000-0000-4000-8000-0000000003e1";
const EXECUTION_ID = "00000000-0000-4000-8000-0000000003e2";
const FAIL_CLOSED = "security.fail_closed.triggered";

// The SPEC-160 section 22.2 table, typed by hand (not imported), in the table's order.
const SECTION_22_2_CONTROLS = [
  "authentication",
  "email_verification",
  "business_profile",
  "authorization",
  "request_origin",
  "rate_limit",
  "webhook_signature",
  "qr_key",
  "security_configuration",
] as const;
const INTERNAL_KEYS = [
  "HTTP.UNMATCHED_ROUTE",
  "STARTUP.SECURITY_CONFIGURATION",
  "READINESS.SECURITY_CONFIGURATION",
] as const;

const failClosed = (extra: Record<string, unknown> = {}): LogEvent =>
  ({
    event_name: FAIL_CLOSED,
    level: "ERROR",
    result: "FAILED",
    is_retry: false,
    request_id: REQUEST_ID,
    operation_id: "API-PUB-001",
    operation_execution_id: EXECUTION_ID,
    actor_type: "GUEST",
    control_category: "rate_limit",
    error_code: "TEMPORARY_UNAVAILABLE",
    failure_class: "SECURITY_FAILURE",
    ...extra,
  }) as unknown as LogEvent;

// SPEC-160 v2.8.0 (PR-B revision of this case, not an adaptation to the implementation): each internal key is used
// with the control and the error_code its section requires. OBS-SEC-011 3 / OBS-SEC-013 2 and 4: STARTUP.* is
// security_configuration, READINESS.* is security_configuration (or rate_limit) with a READINESS_* error_code, and
// HTTP.UNMATCHED_ROUTE keeps the request-time values of PR-A. PR-A used one placeholder pair for all three keys.
function internalKeyFields(key: (typeof INTERNAL_KEYS)[number]): Record<string, unknown> {
  if (key === "STARTUP.SECURITY_CONFIGURATION")
    return {
      operation_id: key,
      control_category: "security_configuration",
      error_code: undefined,
    };
  if (key === "READINESS.SECURITY_CONFIGURATION")
    return {
      operation_id: key,
      control_category: "security_configuration",
      error_code: "READINESS_RUNTIME_ROLES",
      // SPEC-160 v2.12.0 section 19.2 / OBS-COR-012 (PR-B3): a readiness record is process-level, actor_ref null is required.
      actor_ref: null,
    };
  return { operation_id: key, control_category: "rate_limit", error_code: "TEMPORARY_UNAVAILABLE" };
}

// One valid record per other event, written without control_category, to prove that a rejection comes from the
// field under test and not from another defect of the record.
const OTHER_EVENTS: Record<string, Record<string, unknown>> = {
  "ratelimit.decision.completed": {
    event_name: "ratelimit.decision.completed",
    level: "WARN",
    result: "REJECTED",
    is_retry: false,
    request_id: REQUEST_ID,
    operation_id: "API-PUB-001",
    operation_execution_id: EXECUTION_ID,
    class_id: "public_read",
    rule_category: "burst",
    retry_after_seconds: 1,
    error_code: "RATE_LIMIT_EXCEEDED",
    failure_class: "SECURITY_FAILURE",
  },
  "http.request.completed": {
    event_name: "http.request.completed",
    level: "INFO",
    result: "SUCCESS",
    is_retry: false,
    request_id: REQUEST_ID,
    operation_id: "API-PUB-001",
    operation_execution_id: EXECUTION_ID,
    http_method: "GET",
    http_route: "/api/v1/public/event",
    http_status: 200,
  },
  "auth.verification.completed": {
    event_name: "auth.verification.completed",
    level: "WARN",
    result: "REJECTED",
    is_retry: false,
    request_id: REQUEST_ID,
    operation_id: "API-AUTH-001",
    operation_execution_id: EXECUTION_ID,
    error_code: "AUTHENTICATION_REQUIRED",
    failure_class: "SECURITY_FAILURE",
  },
};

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
function accept(record: LogEvent): Record<string, unknown> {
  const { lines, logger } = collecting();
  expect(() => logger.log(record)).not.toThrow();
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0] as string) as Record<string, unknown>;
}
function reject(record: unknown): void {
  const { lines, logger } = collecting();
  expect(() => logger.log(record as LogEvent)).toThrow("Invalid log record");
  expect(lines).toEqual([]);
}

describe("TC-OBS-SEC-010-001 control_category of security.fail_closed.triggered (OBS-SEC-010, SPEC-160 section 22.2, section 59 item 73, TST-OBS-001)", () => {
  it("TC-OBS-SEC-010-001 the exported registry is the section 22.2 table: nine values, in the table's order", () => {
    expect(FAIL_CLOSED_CONTROL_CATEGORIES).toEqual([...SECTION_22_2_CONTROLS]);
  });

  it.each(SECTION_22_2_CONTROLS)(
    "TC-OBS-SEC-010-001 control_category %s is written once with the given fields",
    (control) => {
      const record = accept(failClosed({ control_category: control }));
      expect(record).toMatchObject({
        event_name: FAIL_CLOSED,
        control_category: control,
        operation_id: "API-PUB-001",
        operation_execution_id: EXECUTION_ID,
        error_code: "TEMPORARY_UNAVAILABLE",
        failure_class: "SECURITY_FAILURE",
      });
    },
  );

  it.each([
    ["an unknown value", "unknown"],
    ["an empty string", ""],
    ["a value in another case", "Rate_Limit"],
    ["an upper-case registry value", "AUTHENTICATION"],
    ["a name that is not in the registry (csrf)", "csrf"],
    ["a name that is not in the registry (cors)", "cors"],
    ["a hyphenated registry value", "rate-limit"],
    ["the old value for a failure (authentication_failure)", "authentication_failure"],
    ["a registry value with a prefix", "x_rate_limit"],
    ["a registry value with a suffix", "rate_limit_exceeded"],
    ["a value with a space", "rate limit"],
  ])("TC-OBS-SEC-010-001 %s is rejected as a control_category", (_name, value) => {
    reject(failClosed({ control_category: value }));
  });

  it.each(Object.keys(OTHER_EVENTS))(
    "TC-OBS-SEC-010-001 control_category is rejected on %s (SPEC-160 section 22.2: this event only)",
    (eventName) => {
      const base = OTHER_EVENTS[eventName] as Record<string, unknown>;
      // The record is valid without it ...
      accept(base as unknown as LogEvent);
      // ... and is rejected with any registry value.
      reject({ ...base, control_category: "rate_limit" });
      reject({ ...base, control_category: "authentication" });
    },
  );

  it("TC-OBS-SEC-010-001 the schema stays strict: a field outside the allowlist is rejected on this event", () => {
    reject(failClosed({ control: "rate_limit" }));
    reject(failClosed({ control_categories: ["rate_limit"] }));
    reject(failClosed({ client_ip: "203.0.113.9" }));
    reject(failClosed({ origin: "https://evil.example.invalid" }));
  });
});

describe("TC-OBS-SEC-011-001 operation_id of security.fail_closed.triggered (OBS-SEC-011, OBS-COR-002, SPEC-160 section 9.1)", () => {
  it("TC-OBS-SEC-011-001 an API Operation ID with its execution id is accepted; without the execution id it is rejected", () => {
    expect(accept(failClosed({ operation_id: "API-PUB-001" }))).toMatchObject({
      operation_id: "API-PUB-001",
      operation_execution_id: EXECUTION_ID,
    });
    expect(accept(failClosed({ operation_id: "API-PUR-ELG-001" })).operation_id).toBe(
      "API-PUR-ELG-001",
    );
    reject(failClosed({ operation_id: "API-PUB-001", operation_execution_id: undefined }));
    reject(failClosed({ operation_id: "API-PUB-001", operation_execution_id: null }));
  });

  it.each(["API-PUB-999", "API-ZZZ-001", "API-AUTH-099", "API-ADM-EML-999"])(
    "TC-OBS-SEC-011-001 the well-formed but unregistered Operation ID %s is rejected (only SPEC-110 / SPEC-120 Operation IDs and section 9.1 internal keys)",
    (value) => {
      reject(failClosed({ operation_id: value }));
    },
  );

  it.each(["API-PUB-001", "API-PUR-ELG-001", "API-WHK-EML-001", "API-ADM-EML-001"])(
    "TC-OBS-SEC-011-001 the registered Operation ID %s is accepted",
    (value) => {
      expect(accept(failClosed({ operation_id: value })).operation_id).toBe(value);
    },
  );

  it("TC-OBS-SEC-011-001 every registered Operation ID (SPEC-110 and SPEC-120, 100 or more) is accepted on this event", () => {
    const ids = [...OPERATION_CLASS_ASSIGNMENT.keys()];
    expect(ids.length).toBeGreaterThan(100);
    for (const id of ids) expect(accept(failClosed({ operation_id: id })).operation_id).toBe(id);
  });

  it.each(INTERNAL_KEYS)(
    "TC-OBS-SEC-011-001 the internal key %s needs no operation_execution_id on this event",
    (key) => {
      const record = accept(
        failClosed({
          ...internalKeyFields(key),
          operation_execution_id: undefined,
        }),
      );
      expect(record.operation_id).toBe(key);
      expect(record).not.toHaveProperty("operation_execution_id");
    },
  );

  // PR #126 review: these keys are not an operation execution (plan Q4), so an execution id beside them would tie the
  // event to an execution that does not exist; a caller that adds one is refused.
  it.each(INTERNAL_KEYS)(
    "TC-OBS-SEC-011-001 the internal key %s with an operation_execution_id is rejected on this event",
    (key) => {
      accept(failClosed({ ...internalKeyFields(key), operation_execution_id: undefined }));
      reject(
        failClosed({
          ...internalKeyFields(key),
          operation_execution_id: EXECUTION_ID,
        }),
      );
    },
  );

  it("TC-OBS-SEC-011-001 an existing section 9.1 internal key with its execution id is accepted on this event", () => {
    expect(accept(failClosed({ operation_id: "WORKER.EMAIL.DELIVERY" })).operation_id).toBe(
      "WORKER.EMAIL.DELIVERY",
    );
  });

  it.each([
    ["unknown", "unknown"],
    ["an empty string", ""],
    ["a bare API", "API"],
    ["an HTTP key that is not in section 9.1", "HTTP.SOMETHING"],
    ["a STARTUP key that is not in section 9.1", "STARTUP.OTHER"],
    ["a lower-case Operation ID", "api-pub-001"],
    ["a trailing separator", "API-"],
    ["a path", "/api/v1/public/event"],
  ])("TC-OBS-SEC-011-001 %s is rejected as an operation_id of this event", (_name, value) => {
    reject(failClosed({ operation_id: value }));
    reject(failClosed({ operation_id: value, operation_execution_id: undefined }));
  });

  it.each(INTERNAL_KEYS)(
    "TC-OBS-SEC-011-001 the internal key %s is rejected on every other event (section 9.1: this event and the metric only)",
    (key) => {
      for (const [eventName, base] of Object.entries(OTHER_EVENTS)) {
        accept(base as unknown as LogEvent);
        // With and without an execution id: the key is refused either way.
        reject({ ...base, operation_id: key });
        reject({ ...base, operation_id: key, operation_execution_id: undefined });
        expect(eventName).not.toBe(FAIL_CLOSED);
      }
    },
  );

  it("TC-OBS-SEC-011-001 other events keep their rule: an operation_id without an execution id is rejected, with one it is accepted", () => {
    const base = OTHER_EVENTS["http.request.completed"] as Record<string, unknown>;
    reject({ ...base, operation_execution_id: undefined });
    accept(base as unknown as LogEvent);
  });
});

// PR-L1-4c-1: SPEC-160 §30 / OBS-WHK-005 adds signature_secret_slot (CURRENT|PREVIOUS) to the allowlist. It belongs to
// this event and to webhook.stripe.*; the latter gets its fields with the route (PR-L1-4c-3), so only events outside
// the Webhook are asserted as refusing it.
describe("TC-OBS-WHK-005-002 signature_secret_slot in the log schema (OBS-WHK-005, TST-OBS-001)", () => {
  const refusal = (extra: Record<string, unknown>) =>
    failClosed({
      operation_id: "API-WHK-001",
      control_category: "webhook_signature",
      error_code: "STRIPE_MODE_MISMATCH",
      result: "REJECTED",
      ...extra,
    });

  it.each(["CURRENT", "PREVIOUS"])(
    "TC-OBS-WHK-005-002 %s is written on security.fail_closed.triggered",
    (slot) => {
      expect(accept(refusal({ signature_secret_slot: slot }))).toMatchObject({
        signature_secret_slot: slot,
      });
    },
  );

  it.each(["current", "previous", "BOTH", "", "CURRENT "])(
    "TC-OBS-WHK-005-002 the value %j is refused",
    (value) => {
      accept(refusal({ signature_secret_slot: "CURRENT" }));
      reject(refusal({ signature_secret_slot: value }));
    },
  );

  it.each(Object.keys(OTHER_EVENTS))(
    "TC-OBS-WHK-005-002 signature_secret_slot is refused on %s",
    (eventName) => {
      const base = OTHER_EVENTS[eventName] as Record<string, unknown>;
      accept(refusal({ signature_secret_slot: "CURRENT" }));
      accept(base as unknown as LogEvent);
      reject({ ...base, signature_secret_slot: "CURRENT" });
      reject({ ...base, signature_secret_slot: "PREVIOUS" });
    },
  );

  it("TC-OBS-WHK-005-002 signature_secret_slot is written on webhook.stripe.received", () => {
    const received = {
      event_name: "webhook.stripe.received",
      level: "INFO",
      result: "SUCCESS",
      is_retry: false,
      signature_secret_slot: "PREVIOUS",
    } as const;
    expect(accept(received)).toMatchObject({ signature_secret_slot: "PREVIOUS" });
  });

  it("TC-OBS-WHK-005-002 only the refusals after the signature verified carry it: an invalid signature, a body that is not raw bytes and a missing code are refused", () => {
    accept(refusal({ error_code: "WEBHOOK_EVENT_INVALID", signature_secret_slot: "CURRENT" }));
    for (const error_code of [
      "WEBHOOK_SIGNATURE_INVALID",
      "UNEXPECTED_INTERNAL_ERROR",
      undefined,
    ]) {
      const unverified = refusal({ error_code });
      accept(unverified);
      reject({ ...unverified, signature_secret_slot: "CURRENT" });
      reject({ ...unverified, signature_secret_slot: "PREVIOUS" });
    }
  });

  it("TC-OBS-WHK-005-002 signature_secret_slot is refused on a fail-closed record of another control", () => {
    const other = refusal({ control_category: "rate_limit" });
    accept(other);
    reject({ ...other, signature_secret_slot: "CURRENT" });
  });
});
