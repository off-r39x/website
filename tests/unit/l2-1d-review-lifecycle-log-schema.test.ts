// PR-L2-1d C6 (TC-OBS-REC-006-001): the logger schema of consistency_review.lifecycle.changed (SPEC-160 §22.1,
// OBS-REC-005, OBS-REC-006, OBS-REC-008, §59 item 71, TST-OBS-001). `review_lifecycle_action` is required on this event
// and rejected on every other one (G-d7 (a)); the level / result / failure_class of each action, target_type
// CONSISTENCY_REVIEW and target_ref = consistency_review_ref are checked (G-d7 (b)). A rejected record throws
// "Invalid log record" and reaches no sink. Synthetic data only.
import { createLogger, type LogEvent } from "@off-r39x/observability";
import { describe, expect, it } from "vitest";

const CASE_REF = "00000000-0000-4000-8000-0000000002c1";
const REQUEST_ID = "00000000-0000-4000-8000-0000000002e1";
const EXECUTION_ID = "00000000-0000-4000-8000-0000000002e2";
const ACTOR_REF = "0123456789abcdef0123456789abcdef";

// OBS-REC-006 table, typed by hand (not imported) so the test is independent of the implementation's table.
const TABLE = {
  OPEN: { level: "ERROR", result: "SUCCESS", failure_class: "CONSISTENCY_FAILURE" },
  RECURRENCE: { level: "ERROR", result: "SUCCESS", failure_class: "CONSISTENCY_FAILURE" },
  DEDUPE: { level: "ERROR", result: "NOOP", failure_class: "CONSISTENCY_FAILURE" },
  RESOLVE: { level: "INFO", result: "SUCCESS", failure_class: "SUCCESS" },
} as const;
type Action = keyof typeof TABLE;

const lifecycle = (action: string, extra: Record<string, unknown> = {}): LogEvent =>
  ({
    event_name: "consistency_review.lifecycle.changed",
    ...(TABLE[action as Action] ?? TABLE.OPEN),
    review_lifecycle_action: action,
    error_code: "AUTH_PROFILE_RELATION_INCONSISTENT",
    target_type: "CONSISTENCY_REVIEW",
    target_ref: CASE_REF,
    consistency_review_ref: CASE_REF,
    business_cause_ref: null,
    request_id: REQUEST_ID,
    operation_id: "API-AUTH-003",
    operation_execution_id: EXECUTION_ID,
    actor_type: "AUTHENTICATED_USER",
    actor_ref: ACTOR_REF,
    is_retry: false,
    ...extra,
  }) as unknown as LogEvent;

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
function reject(record: unknown): void {
  const { lines, logger } = collecting();
  expect(() => logger.log(record as LogEvent)).toThrow("Invalid log record");
  expect(lines).toEqual([]);
}

describe("TC-OBS-REC-006-001 consistency_review.lifecycle.changed schema (OBS-REC-005, OBS-REC-006, OBS-REC-008, SPEC-160 §22.1, §59 item 71, TST-OBS-001)", () => {
  it.each(["OPEN", "RECURRENCE", "DEDUPE", "RESOLVE"] as const)(
    "%s with the OBS-REC-006 level / result / failure_class is written once with the given fields",
    (action) => {
      const { lines, logger } = collecting();
      logger.log(lifecycle(action));
      expect(lines).toHaveLength(1);
      const record = JSON.parse(lines[0] as string) as Record<string, unknown>;
      expect(record).toMatchObject({
        event_name: "consistency_review.lifecycle.changed",
        review_lifecycle_action: action,
        ...TABLE[action],
        target_type: "CONSISTENCY_REVIEW",
        target_ref: CASE_REF,
        consistency_review_ref: CASE_REF,
        error_code: "AUTH_PROFILE_RELATION_INCONSISTENT",
        request_id: REQUEST_ID,
        operation_id: "API-AUTH-003",
        operation_execution_id: EXECUTION_ID,
        actor_type: "AUTHENTICATED_USER",
        actor_ref: ACTOR_REF,
        is_retry: false,
      });
      // null is written as null, not dropped (SPEC-160 §14: null and absent differ).
      expect(record.business_cause_ref).toBeNull();
    },
  );

  it("an actor_ref of null (no correlation key, OBS-REC-008) is written as null", () => {
    const { lines, logger } = collecting();
    logger.log(lifecycle("OPEN", { actor_ref: null }));
    expect((JSON.parse(lines[0] as string) as Record<string, unknown>).actor_ref).toBeNull();
  });

  it("review_lifecycle_action is rejected on every other event (SPEC-160 §22.1: no output on other events)", () => {
    reject({
      event_name: "http.request.completed",
      level: "INFO",
      result: "SUCCESS",
      is_retry: false,
      request_id: REQUEST_ID,
      http_method: "POST",
      http_route: "/api/v1/self/profile/provision",
      http_status: 200,
      review_lifecycle_action: "OPEN",
    });
    reject({
      event_name: "ratelimit.decision.completed",
      level: "INFO",
      result: "SUCCESS",
      is_retry: false,
      review_lifecycle_action: "DEDUPE",
    });
  });

  it("a lifecycle record without review_lifecycle_action, with an unknown action or with a lower-case action is rejected", () => {
    const { review_lifecycle_action: _action, ...withoutAction } = lifecycle("OPEN") as Record<
      string,
      unknown
    >;
    reject(withoutAction);
    reject(lifecycle("OPEN", { review_lifecycle_action: undefined }));
    reject(lifecycle("REOPEN"));
    reject(lifecycle("open"));
  });

  it.each([
    ["DEDUPE with INFO", "DEDUPE", { level: "INFO" }],
    ["DEDUPE with SUCCESS", "DEDUPE", { result: "SUCCESS" }],
    ["DEDUPE with failure_class SUCCESS", "DEDUPE", { failure_class: "SUCCESS" }],
    ["OPEN with failure_class SUCCESS", "OPEN", { failure_class: "SUCCESS" }],
    ["OPEN with WARN", "OPEN", { level: "WARN" }],
    ["OPEN with NOOP", "OPEN", { result: "NOOP" }],
    ["RECURRENCE with NOOP", "RECURRENCE", { result: "NOOP" }],
    ["RECURRENCE with failure_class null", "RECURRENCE", { failure_class: null }],
    ["RESOLVE with ERROR", "RESOLVE", { level: "ERROR" }],
    ["RESOLVE with CONSISTENCY_FAILURE", "RESOLVE", { failure_class: "CONSISTENCY_FAILURE" }],
  ])("%s is rejected (OBS-REC-006)", (_name, action, extra) => {
    reject(lifecycle(action, extra));
  });

  it.each([
    ["another target_type", { target_type: "ORDER" }],
    ["a missing target_type", { target_type: undefined }],
    ["target_ref different from consistency_review_ref", { target_ref: REQUEST_ID }],
    ["a missing target_ref", { target_ref: undefined }],
    ["a missing consistency_review_ref", { consistency_review_ref: undefined }],
    ["a null consistency_review_ref", { consistency_review_ref: null }],
  ])("%s is rejected (OBS-REC-006)", (_name, extra) => {
    reject(lifecycle("OPEN", extra));
  });

  it.each([
    ["dedupe_key", "r150:AUTH_PROFILE_RELATION_INCONSISTENT"],
    ["auth_subject", "00000000-0000-4000-8000-0000000002d1"],
    ["details", {}],
    ["epoch", 2],
    ["resolved", false],
  ])(
    "a record with the non-allowlisted field %s is rejected (OBS-REC-008, strict schema)",
    (name, value) => {
      reject(lifecycle("OPEN", { [name]: value }));
    },
  );
});
