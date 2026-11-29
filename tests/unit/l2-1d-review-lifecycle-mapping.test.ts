// PR-L2-1d C6 (TC-OBS-REC-005-001): (1) the application service provisionCurrentProfile decides the
// review_lifecycle_action from what the store reports (OBS-REC-005: opened + epoch 1 is OPEN, opened + epoch >= 2 is
// RECURRENCE, existing is DEDUPE) and hands the route only { action, caseRef, reasonCode } (no epoch, no resolved);
// (2) the pure record builder of apps/api/src/api/review-lifecycle.ts produces exactly the OBS-REC-006 / OBS-REC-008
// fields. The service gets a stub store (no DB). The builder's name and input are the C6 contract this test fixes:
// `reviewLifecycleRecord({ action, caseRef, reasonCode, requestId, operationId, operationExecutionId, actorRef })`.
// Synthetic data only.
import { createLogger } from "@off-r39x/observability";
import { describe, expect, it } from "vitest";
import { reviewLifecycleRecord } from "../../apps/api/src/api/review-lifecycle.ts";
import {
  type CurrentProfileStore,
  provisionCurrentProfile,
} from "../../apps/api/src/api/services/index.ts";

const SUBJECT = "00000000-0000-4000-8000-0000000002d1";
const CASE_REF = "00000000-0000-4000-8000-0000000002c1";
const REQUEST_ID = "00000000-0000-4000-8000-0000000002e1";
const EXECUTION_ID = "00000000-0000-4000-8000-0000000002e2";
const ACTOR_REF = "0123456789abcdef0123456789abcdef";
const REASON = "AUTH_PROFILE_RELATION_INCONSISTENT";

type Review = { status: "opened" | "existing"; resolved: boolean; epoch: number };
const storeReturning = (review: Review): CurrentProfileStore => {
  const unused = async () => {
    throw new Error("not used");
  };
  return {
    readCurrentBusinessProfile: unused,
    updateCurrentBusinessProfile: unused,
    provisionCurrentBusinessProfile: async () => ({
      status: "review_required",
      review: { ...review, caseRef: CASE_REF },
    }),
  } as unknown as CurrentProfileStore;
};

describe("TC-OBS-REC-005-001 the action of consistency_review.lifecycle.changed (OBS-REC-005, OBS-REC-006, OBS-REC-008, OBS-COR-010, DEV-DEP-001)", () => {
  it.each([
    [{ status: "opened", resolved: false, epoch: 1 }, "OPEN"],
    [{ status: "opened", resolved: false, epoch: 2 }, "RECURRENCE"],
    [{ status: "opened", resolved: false, epoch: 3 }, "RECURRENCE"],
    [{ status: "existing", resolved: false, epoch: 1 }, "DEDUPE"],
    [{ status: "existing", resolved: true, epoch: 1 }, "DEDUPE"],
    [{ status: "existing", resolved: false, epoch: 2 }, "DEDUPE"],
    [{ status: "existing", resolved: true, epoch: 2 }, "DEDUPE"],
  ] as [Review, string][])(
    "the store reports %j: the service result carries action %s, the Case reference and the reason, and nothing else",
    async (review, action) => {
      const result = await provisionCurrentProfile(storeReturning(review), SUBJECT);
      expect(result).toEqual({
        kind: "consistency_review_required",
        review: { action, caseRef: CASE_REF, reasonCode: REASON },
      });
      if (result.kind !== "consistency_review_required") return;
      // epoch and resolved stay below the route (OBS-REC-005, OBS-REC-008); the Auth Subject is not carried either.
      expect(Object.keys(result.review).sort()).toEqual(["action", "caseRef", "reasonCode"]);
      expect(JSON.stringify(result)).not.toContain(SUBJECT);
    },
  );
});

describe("TC-OBS-REC-005-001 the pure record of consistency_review.lifecycle.changed (OBS-REC-004..008, OBS-COR-010, TST-OBS-001)", () => {
  const expectedKeys = [
    "actor_ref",
    "actor_type",
    "business_cause_ref",
    "consistency_review_ref",
    "error_code",
    "event_name",
    "failure_class",
    "is_retry",
    "level",
    "operation_execution_id",
    "operation_id",
    "request_id",
    "result",
    "review_lifecycle_action",
    "target_ref",
    "target_type",
  ];
  const input = (action: "OPEN" | "RECURRENCE" | "DEDUPE", actorRef?: string | null) => ({
    action,
    caseRef: CASE_REF,
    reasonCode: REASON,
    requestId: REQUEST_ID,
    operationId: "API-AUTH-003",
    operationExecutionId: EXECUTION_ID,
    actorRef,
  });
  const expected = {
    OPEN: { level: "ERROR", result: "SUCCESS", failure_class: "CONSISTENCY_FAILURE" },
    RECURRENCE: { level: "ERROR", result: "SUCCESS", failure_class: "CONSISTENCY_FAILURE" },
    DEDUPE: { level: "ERROR", result: "NOOP", failure_class: "CONSISTENCY_FAILURE" },
  } as const;

  it.each(["OPEN", "RECURRENCE", "DEDUPE"] as const)(
    "%s: exactly the specified fields, the values of OBS-REC-006 / OBS-REC-008, and the logger accepts it",
    (action) => {
      const record = reviewLifecycleRecord(input(action, ACTOR_REF));
      expect(Object.keys(record).sort()).toEqual(expectedKeys);
      expect(record).toEqual({
        event_name: "consistency_review.lifecycle.changed",
        ...expected[action],
        review_lifecycle_action: action,
        error_code: REASON,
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
      });
      const lines: string[] = [];
      const logger = createLogger(
        { service: "API", environment: "test", actor_type: "GUEST" },
        (line) => {
          lines.push(line);
        },
      );
      logger.log(record);
      expect(lines).toHaveLength(1);
      const written = JSON.parse(lines[0] as string) as Record<string, unknown>;
      // No attempt_number (G-d4); nothing of the incident key or the Auth Subject.
      expect(written).not.toHaveProperty("attempt_number");
      expect(lines[0]).not.toContain("r150:");
      expect(lines[0]).not.toContain(SUBJECT);
    },
  );

  it.each([
    ["undefined", undefined],
    ["null", null],
  ])(
    "an actorRef that is %s (no correlation key) is AUTHENTICATED_USER with an explicit actor_ref null, not GUEST and not absent",
    (_name, actorRef) => {
      const record = reviewLifecycleRecord(input("OPEN", actorRef));
      expect(Object.keys(record).sort()).toEqual(expectedKeys);
      expect(record.actor_type).toBe("AUTHENTICATED_USER");
      expect(record.actor_ref).toBeNull();
    },
  );
});
