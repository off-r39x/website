// PR-L2-1d C6 (TC-OBS-REC-005-002, no database): the route of API-AUTH-003 writes one
// consistency_review.lifecycle.changed line when the store reports a committed Consistency Review Case
// (REL-AUTH-009), and none on any other path (SPEC-160 §22.1, OBS-REC-004, OBS-REC-005, OBS-REC-007, OBS-REC-008,
// OBS-REC-009, OBS-COR-010, SPEC-110 §49). The recording store of tests/harness/api/self-profile.ts stands for the
// repository (it returns only after COMMIT, D-1). The response is the same 409 envelope in every case; nothing of the
// Case, the reason or the action reaches it. Synthetic data only.
import type { createLogger } from "@off-r39x/observability";
import { describe, expect, it } from "vitest";
import {
  createRecordingProfileStore,
  OTHER_SUBJECT,
  type ProfileFaultPoint,
  principalFollowing,
  principalRow,
  REVIEW_CASE_REF,
  REVIEW_RECURRENCE_CASE_REF,
  SUBJECT,
  selfProfileRig,
} from "../harness/api/self-profile.ts";
import { testAuthSubjectRef } from "../harness/rate-limit/api.ts";

const EVENT = "consistency_review.lifecycle.changed";
const REASON = "AUTH_PROFILE_RELATION_INCONSISTENT";
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
// SPEC-160 §22.1 / OBS-REC-006 / OBS-REC-008: the keys of a lifecycle line, and nothing else.
const KEYS = [
  "timestamp",
  "schema_version",
  "service",
  "environment",
  "event_name",
  "level",
  "result",
  "failure_class",
  "review_lifecycle_action",
  "error_code",
  "target_type",
  "target_ref",
  "consistency_review_ref",
  "business_cause_ref",
  "request_id",
  "operation_id",
  "operation_execution_id",
  "actor_type",
  "actor_ref",
  "is_retry",
].sort();
const TABLE = {
  OPEN: { level: "ERROR", result: "SUCCESS", failure_class: "CONSISTENCY_FAILURE" },
  RECURRENCE: { level: "ERROR", result: "SUCCESS", failure_class: "CONSISTENCY_FAILURE" },
  DEDUPE: { level: "ERROR", result: "NOOP", failure_class: "CONSISTENCY_FAILURE" },
} as const;

/** A rig whose subject has no Business Profile and whose Principal source follows the store. */
function emptyRig(options: Parameters<typeof selfProfileRig>[0] = {}) {
  const store = createRecordingProfileStore({});
  return selfProfileRig({ store, principal: principalFollowing(store), ...options });
}
const lifecycleOf = (records: Record<string, unknown>[]) =>
  records.filter((record) => record.event_name === EVENT);
const completionOf = (records: Record<string, unknown>[]) =>
  records.filter((record) => record.event_name === "http.request.completed");

type Action = keyof typeof TABLE;
const REVIEW_FAULTS: [ProfileFaultPoint, Action, string][] = [
  ["PROFILE.REVIEW_REQUIRED", "OPEN", REVIEW_CASE_REF],
  ["PROFILE.REVIEW_RECURRENCE", "RECURRENCE", REVIEW_RECURRENCE_CASE_REF],
  ["PROFILE.REVIEW_EXISTING", "DEDUPE", REVIEW_CASE_REF],
  ["PROFILE.REVIEW_EXISTING_RESOLVED", "DEDUPE", REVIEW_CASE_REF],
];

async function expectFixed409(res: Response): Promise<string> {
  expect(res.status).toBe(409);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  const raw = await res.text();
  const body = JSON.parse(raw) as { data?: unknown; error: Record<string, unknown> };
  expect(body.data).toBeUndefined();
  expect(Object.keys(body.error).sort()).toEqual([
    "code",
    "details",
    "message",
    "request_id",
    "retryable",
  ]);
  expect(body.error.code).toBe("CONSISTENCY_REVIEW_REQUIRED");
  expect(body.error.retryable).toBe(false);
  expect(body.error.details).toBeNull();
  expect(body.error.request_id).toBe(res.headers.get("X-Request-Id"));
  // The Case, the reason and the action stay out of the response (SPEC-110 §49).
  for (const value of [
    REVIEW_CASE_REF,
    REVIEW_RECURRENCE_CASE_REF,
    REASON,
    SUBJECT,
    "OPEN",
    "RECURRENCE",
    "DEDUPE",
    "NOOP",
    "lifecycle",
  ])
    expect(raw, value).not.toContain(value);
  return String(body.error.message);
}

describe("TC-OBS-REC-005-002 API-AUTH-003 writes consistency_review.lifecycle.changed for a committed Case (OBS-REC-004, OBS-REC-005, OBS-REC-007, OBS-REC-008, OBS-COR-010, SPEC-110 §49)", () => {
  it.each(REVIEW_FAULTS)(
    "%s: 409 and exactly one lifecycle line (%s, ref %s) with the OBS-REC-006 / OBS-REC-008 fields, written before http.request.completed",
    async (fault, action, caseRef) => {
      const r = emptyRig();
      r.store.inject(fault);
      const res = await r.provision();
      await expectFixed409(res);
      expect(r.store.provisions).toEqual([SUBJECT]);
      expect(r.store.row(SUBJECT)).toBeUndefined();

      const lines = lifecycleOf(r.records);
      expect(lines).toHaveLength(1);
      const line = lines[0] as Record<string, unknown>;
      expect(Object.keys(line).sort()).toEqual(KEYS);
      const completed = completionOf(r.records);
      expect(completed).toHaveLength(1);
      expect(line).toMatchObject({
        service: "API",
        environment: "test",
        event_name: EVENT,
        ...TABLE[action],
        review_lifecycle_action: action,
        error_code: REASON,
        target_type: "CONSISTENCY_REVIEW",
        target_ref: caseRef,
        consistency_review_ref: caseRef,
        business_cause_ref: null,
        request_id: res.headers.get("X-Request-Id"),
        operation_id: "API-AUTH-003",
        actor_type: "AUTHENTICATED_USER",
        actor_ref: testAuthSubjectRef(SUBJECT),
        is_retry: false,
      });
      expect(String(line.operation_execution_id)).toMatch(UUID_V4);
      expect(line.operation_execution_id).toBe(completed[0]?.operation_execution_id);
      expect(line.schema_version).toBe(1);
      // No attempt_number (G-d4), no resolve state, no epoch, no incident key or Auth Subject (OBS-REC-008).
      const text = JSON.stringify(line);
      for (const value of [SUBJECT, "r150:", ":epoch-", "dedupe", "details"])
        expect(text, value).not.toContain(value);
      // The line precedes the request's completion record (L-1: logged just before the 409 is raised).
      const at = r.order.indexOf(`log:${EVENT}`);
      expect(at).toBeGreaterThanOrEqual(0);
      expect(at).toBeLessThan(r.order.indexOf("log:http.request.completed"));
    },
  );

  it("the 409 envelope and message are the same for every action (the event does not change the response)", async () => {
    const messages: string[] = [];
    for (const [fault] of REVIEW_FAULTS) {
      const r = emptyRig();
      r.store.inject(fault);
      messages.push(await expectFixed409(await r.provision()));
    }
    expect(new Set(messages).size).toBe(1);
  });

  it("201 (created) and 200 (existing) write no lifecycle line: a request that succeeds has no dedicated event (OBS-REC-009)", async () => {
    const created = emptyRig();
    expect((await created.provision()).status).toBe(201);
    expect(lifecycleOf(created.records)).toEqual([]);
    expect(completionOf(created.records)).toHaveLength(1);

    const existing = selfProfileRig();
    expect((await existing.provision()).status).toBe(200);
    expect(lifecycleOf(existing.records)).toEqual([]);
    expect(completionOf(existing.records)).toHaveLength(1);
  });

  it.each([
    ["FP.DB.AFTER_COMMIT_SENT_BEFORE_ACK", 503, "DATABASE_TEMPORARY_FAILURE"],
    ["FP.DB.INSIDE_STATEMENT", 503, "DATABASE_TEMPORARY_FAILURE"],
    ["PROFILE.STORE_THROWS", 500, "INTERNAL_ERROR"],
  ] as [ProfileFaultPoint, number, string][])(
    "%s (%i %s) writes no lifecycle line: an unknown commit, an unavailable database and a failed opening are not a recorded Case (OBS-REC-007)",
    async (fault, status, code) => {
      const r = emptyRig();
      r.store.inject(fault);
      const res = await r.provision();
      expect(res.status).toBe(status);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(code);
      expect(lifecycleOf(r.records)).toEqual([]);
      expect(completionOf(r.records)).toHaveLength(1);
    },
  );

  it("a Principal that has a Profile when the guard runs but whose row is gone when the store looks (G-d5): the actor is AUTHENTICATED_USER with the subject fingerprint, never the Profile reference or a Role", async () => {
    const store = createRecordingProfileStore({});
    const r = selfProfileRig({ store, principal: () => principalRow("admin") });
    store.inject("PROFILE.REVIEW_REQUIRED");
    const res = await r.provision();
    await expectFixed409(res);
    const lines = lifecycleOf(r.records);
    expect(lines).toHaveLength(1);
    const line = lines[0] as Record<string, unknown>;
    expect(line.actor_type).toBe("AUTHENTICATED_USER");
    expect(line.actor_ref).toBe(testAuthSubjectRef(SUBJECT));
    const profileRef = principalRow("admin").profile?.publicRef ?? "";
    expect(profileRef).not.toBe("");
    expect(JSON.stringify(line)).not.toContain(profileRef);
    expect(JSON.stringify(line)).not.toContain("ADMINISTRATOR");
    expect(Object.keys(line).sort()).toEqual(KEYS);
    // PR #126 review (SPEC-160 sections 19.1 and 22.2): the refusal is also one security.fail_closed.triggered of the
    // business_profile control, with the same actor: the verified Auth Subject's fingerprint, never the vanished
    // Profile reference or the guard's Role.
    const refusals = r.records.filter((x) => x.event_name === "security.fail_closed.triggered");
    expect(refusals).toHaveLength(1);
    const refusal = refusals[0] as Record<string, unknown>;
    expect(refusal).toMatchObject({
      control_category: "business_profile",
      operation_id: "API-AUTH-003",
      failure_class: "CONSISTENCY_FAILURE",
      error_code: "CONSISTENCY_REVIEW_REQUIRED",
      actor_type: "AUTHENTICATED_USER",
      actor_ref: testAuthSubjectRef(SUBJECT),
    });
    expect(JSON.stringify(refusal)).not.toContain(profileRef);
    expect(JSON.stringify(refusal)).not.toContain("ADMINISTRATOR");
  });

  it("a logger that throws on the lifecycle event (G-d6, L-8): the answer stays 409 with the fixed envelope, the store is called once, and the event was attempted once", async () => {
    let attempts = 0;
    const r = emptyRig({
      wrapLogger: (inner) =>
        ({
          log(event: Parameters<ReturnType<typeof createLogger>["log"]>[0]) {
            if (event.event_name === EVENT) {
              attempts += 1;
              throw new Error("synthetic log failure");
            }
            inner.log(event);
          },
        }) as ReturnType<typeof createLogger>,
    });
    r.store.inject("PROFILE.REVIEW_REQUIRED");
    const res = await r.provision();
    await expectFixed409(res);
    expect(attempts).toBe(1);
    expect(r.store.provisions).toEqual([SUBJECT]);
    expect(lifecycleOf(r.records)).toEqual([]);
    expect(completionOf(r.records)).toHaveLength(1);
    expect(completionOf(r.records)[0]).toMatchObject({
      http_status: 409,
      operation_id: "API-AUTH-003",
    });
  });

  it("the actor_ref is the verified subject's fingerprint and not another subject's", async () => {
    const r = emptyRig();
    r.store.inject("PROFILE.REVIEW_EXISTING");
    await expectFixed409(await r.provision());
    const line = lifecycleOf(r.records)[0] as Record<string, unknown>;
    expect(line.actor_ref).toBe(testAuthSubjectRef(SUBJECT));
    expect(line.actor_ref).not.toBe(testAuthSubjectRef(OTHER_SUBJECT));
  });
});
