import { describe, expect, it } from "vitest";
import { keyDigest, requestDigest } from "../../apps/api/src/api/middleware/idempotency.ts";
import {
  ADMIN_EVENT_PATH,
  type AdminEventRig,
  type AdminEventRowLike,
  adminEventRig,
  adminEventRow,
  bearer,
  EVENT_NAME_MARKER,
  EVENT_REF,
  type EventRefusalStatus,
  KEY,
  OTHER_KEY,
  PROFILE_REF,
  type RolePrincipalKind,
  WEB,
} from "../harness/api/admin-event-rig.ts";
import {
  createRecordingAuditWriteFailureMetrics,
  METRIC_FAILURE_MARKER,
} from "../harness/api/audit-write-failure-metrics.ts";
import { lineBreakNames, singleLineNames } from "../harness/event-name-cases.ts";

// PR-L2-5a C1 (TC-API-ADM-CNT-001-003 and TC-API-ADM-CNT-002-002, G4): the HTTP contract of API-ADM-CNT-001 / 002 (GET and PATCH
// /api/v1/admin/event, SPEC-110 §46, §41 API-ADM-READ-004, §24 / §24.1, §56.1, UCR-110-030) on createApp with a stub Principal
// source, a recording Event store (tests/harness/api/admin-event-rig.ts: the store contract is declared there, not imported),
// the recording Capability denial store of PR-L2-5-0 and the in-memory rate limit. Written before the routes exist: each case
// fails until PR-L2-5a C4. Synthetic data only.

type Envelope = {
  data?: Record<string, unknown>;
  meta?: { request_id: string };
  error?: { code: string; request_id: string; retryable: boolean; details: unknown };
};
const bodyOf = async (res: Response): Promise<Envelope> => (await res.json()) as Envelope;
/** The response text without the request id (a random UUID may hold any digits). */
const textOf = async (res: Response): Promise<string> =>
  (await res.clone().text()).replace(/"request_id":"[^"]*"/g, "");

async function expectError(
  res: Response,
  status: number,
  code: string,
  retryable: boolean,
  label = code,
): Promise<void> {
  expect(res.status, label).toBe(status);
  const body = await bodyOf(res);
  expect(body, label).not.toHaveProperty("data");
  expect(body.error, label).toMatchObject({ code, retryable, details: null });
}

const storeCalls = (r: AdminEventRig): number =>
  r.events.readCalls.length + r.events.updateCalls.length;

describe("TC-API-ADM-CNT-001-003 GET /api/v1/admin/event is guarded, returns the eleven items and fails closed (API-ADM-CNT-001, API-ADM-READ-004, SPEC-110 §24, AR-AZ-003..005, SEC-AZ-009, SEC-API-021, REL-DB-009)", () => {
  it("TC-API-ADM-CNT-001-003 (a) no token is 401, an unverified Email, a Principal without a Profile, a Staff and a Principal with no Role are 403: the store is not called and only the two Capability refusals write a denial", async () => {
    const anonymous = adminEventRig();
    await expectError(await anonymous.getEvent("", {}), 401, "AUTHENTICATION_REQUIRED", false);
    expect(storeCalls(anonymous)).toBe(0);
    expect(anonymous.denials.calls).toEqual([]);
    for (const [kind, code] of [
      ["admin_unverified", "EMAIL_VERIFICATION_REQUIRED"],
      ["admin_no_profile", "AUTHORIZATION_DENIED"],
    ] as const) {
      const r = adminEventRig({ principal: kind });
      await expectError(await r.getEvent(), 403, code, false, kind);
      expect(storeCalls(r), kind).toBe(0);
      expect(r.denials.calls, kind).toEqual([]);
    }
    for (const kind of ["staff_only", "no_role"] satisfies RolePrincipalKind[]) {
      const r = adminEventRig({ principal: kind });
      const res = await r.getEvent();
      const requestId = res.headers.get("X-Request-Id");
      await expectError(res, 403, "AUTHORIZATION_DENIED", false, kind);
      expect(storeCalls(r), kind).toBe(0);
      expect(r.denials.calls, kind).toHaveLength(1);
      expect(r.denials.calls[0], kind).toMatchObject({
        operationId: "API-ADM-CNT-001",
        capability: "public_content.manage",
        actorProfileRef: PROFILE_REF,
        requestId,
        targetType: "PUBLIC_CONTENT",
        targetRef: null,
      });
    }
  });

  it("TC-API-ADM-CNT-001-003 (b) an app without the Event store answers 503 TEMPORARY_UNAVAILABLE", async () => {
    const r = adminEventRig({ omitStore: true });
    await expectError(await r.getEvent(), 503, "TEMPORARY_UNAVAILABLE", true);
  });

  it("TC-API-ADM-CNT-001-003 (c) an Administrator gets 200 with exactly the eleven items, the request id of the response and Cache-Control no-store; the store's update is never called", async () => {
    const r = adminEventRig();
    const res = await r.getEvent();
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = await bodyOf(res);
    expect(body.data).toEqual(adminEventRow());
    expect(Object.keys(body.data ?? {})).toHaveLength(11);
    expect(body.meta?.request_id).toBe(res.headers.get("X-Request-Id"));
    expect(r.events.readCalls).toHaveLength(1);
    expect(r.events.updateCalls).toEqual([]);
  });

  it("TC-API-ADM-CNT-001-003 (d) an unknown or repeated query parameter is 400 before the store", async () => {
    for (const query of ["?event_ref=x", "?limit=1", "?a=1&a=2", "?=1"]) {
      const r = adminEventRig();
      await expectError(await r.getEvent(query), 400, "VALIDATION_FAILED", false, query);
      expect(storeCalls(r), query).toBe(0);
    }
  });

  it("TC-API-ADM-CNT-001-003 (e) the store's unavailable is 503 (never an empty 200), none is 404 and multiple is 500 with retryable false and no denial audit", async () => {
    for (const [kind, status, code, retryable] of [
      ["unavailable", 503, "DATABASE_TEMPORARY_FAILURE", true],
      ["none", 404, "RESOURCE_NOT_FOUND", false],
      ["multiple", 500, "INTERNAL_ERROR", false],
    ] as const) {
      const r = adminEventRig();
      r.events.setRead({ kind });
      await expectError(await r.getEvent(), status, code, retryable, kind);
      expect(r.denials.calls, kind).toEqual([]);
      expect(r.events.updateCalls, kind).toEqual([]);
    }
  });

  it("TC-API-ADM-CNT-001-003 (f) a row the response schema refuses (ends_at in year 10000, updated_at missing) is 500 INTERNAL_ERROR with retryable false, details null and no value of the row in the body", async () => {
    const withoutUpdatedAt: Partial<AdminEventRowLike> = adminEventRow();
    delete withoutUpdatedAt.updated_at;
    for (const row of [
      adminEventRow({ ends_at: "10000-01-01T00:00:00.000Z" }),
      withoutUpdatedAt as AdminEventRowLike,
    ]) {
      const r = adminEventRig();
      r.events.setRead({ kind: "found", event: row });
      const res = await r.getEvent();
      const text = await textOf(res);
      for (const leak of [EVENT_REF, EVENT_NAME_MARKER, "10000"]) expect(text).not.toContain(leak);
      await expectError(res, 500, "INTERNAL_ERROR", false);
      expect(r.denials.calls).toEqual([]);
    }
  });

  it("TC-API-ADM-CNT-001-003 (f2) a stored time in year 0000 is 500 INTERNAL_ERROR, and years 0001 and 9999 are returned unchanged with 200 (SPEC-110 §41 API-ADM-READ-004 item 1)", async () => {
    for (const key of ["starts_at", "ends_at", "updated_at"] as const) {
      const r = adminEventRig();
      r.events.setRead({
        kind: "found",
        event: adminEventRow({ [key]: "0000-06-15T03:00:00.000Z" }),
      });
      const res = await r.getEvent();
      expect(await textOf(res), key).not.toContain(EVENT_REF);
      await expectError(res, 500, "INTERNAL_ERROR", false);
      expect(r.denials.calls).toEqual([]);
    }
    for (const event of [
      adminEventRow({
        starts_at: "0001-01-01T00:00:00.000Z",
        updated_at: "0001-01-01T00:00:00.000Z",
      }),
      adminEventRow({
        ends_at: "9999-12-31T23:59:59.999Z",
        updated_at: "9999-12-31T23:59:59.999Z",
      }),
    ]) {
      const r = adminEventRig();
      r.events.setRead({ kind: "found", event });
      const res = await r.getEvent();
      expect(res.status).toBe(200);
      expect((await bodyOf(res)).data).toEqual(event);
    }
  });

  it("TC-API-ADM-CNT-001-003 (g) a row that breaks only the writing rules is returned unchanged with 200", async () => {
    const event = adminEventRow({
      summary: "a".repeat(100_000),
      name: "  padded  ",
      venue_details: "a\u0007b",
    });
    const r = adminEventRig();
    r.events.setRead({ kind: "found", event });
    const res = await r.getEvent();
    expect(res.status).toBe(200);
    expect((await bodyOf(res)).data).toEqual(event);
  });
});

describe("TC-API-ADM-CNT-002-002 PATCH /api/v1/admin/event decides in order and maps what the store reports (API-ADM-CNT-002, API-ADM-READ-004, SPEC-110 §24.1, SEC-ABU-013 / 029, API-IDM-004 / 005 / 011, SEC-API-022, SPEC-110 §13, SEC-AZ-009)", () => {
  it("TC-API-ADM-CNT-002-002 (a) 401 and 403 come before the body, Stage 3 and the key; only the Capability refusal writes a denial, of API-ADM-CNT-002", async () => {
    const anonymous = adminEventRig();
    await expectError(
      await anonymous.patchRaw("{x", null, { Authorization: undefined }),
      401,
      "AUTHENTICATION_REQUIRED",
      false,
    );
    expect(anonymous.stage3Keys()).toEqual([]);
    expect(storeCalls(anonymous)).toBe(0);
    for (const kind of [
      "admin_unverified",
      "staff_only",
      "no_role",
    ] satisfies RolePrincipalKind[]) {
      const r = adminEventRig({ principal: kind });
      const res = await r.patchRaw("{}", null);
      await expectError(
        res,
        403,
        kind === "admin_unverified" ? "EMAIL_VERIFICATION_REQUIRED" : "AUTHORIZATION_DENIED",
        false,
        kind,
      );
      expect(r.stage3Keys(), kind).toEqual([]);
      expect(storeCalls(r), kind).toBe(0);
      expect(
        r.denials.calls.map((call) => call.operationId),
        kind,
      ).toEqual(kind === "admin_unverified" ? [] : ["API-ADM-CNT-002"]);
    }
  });

  it("TC-API-ADM-CNT-002-002 (b) an invalid body or query is 400 before Stage 3 and the store", async () => {
    for (const body of [
      {},
      { expected_updated_at: "2026-12-01T00:00:00.000Z" },
      { name: null },
      { name: "a\u0000" },
      { summary: "\uD800" },
      { starts_at: "2030-06-15T03:00:00Z" },
      { starts_at: "2030-06-15T03:00:00.000+09:00" },
      { starts_at: "2030-06-15T03:00:00.000Z", ends_at: "2030-06-15T03:00:00.000Z" },
      { name: "synthetic", business_timezone: "Asia/Tokyo" },
    ]) {
      const r = adminEventRig();
      const label = JSON.stringify(body);
      await expectError(await r.patchEvent(body), 400, "VALIDATION_FAILED", false, label);
      expect(r.stage3Keys(), label).toEqual([]);
      expect(storeCalls(r), label).toBe(0);
      expect(r.denials.calls, label).toEqual([]);
    }
    const r = adminEventRig();
    const res = await r.send(`${ADMIN_EVENT_PATH}?x=1`, {
      method: "PATCH",
      headers: { ...bearer, Origin: WEB, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "synthetic" }),
    });
    await expectError(res, 400, "VALIDATION_FAILED", false);
    expect(storeCalls(r)).toBe(0);
  });

  it("TC-API-ADM-CNT-002-002 (c) Stage 3 records the fixed reference `event` once after the authorization; a 429 never calls the store", async () => {
    const r = adminEventRig();
    expect((await r.patchEvent({ name: "synthetic" })).status).toBe(200);
    expect(r.eventStage3Count()).toBe(1);
    expect(r.stage3Keys()).toHaveLength(1);

    const limited = adminEventRig({
      overrides: {
        admin_mutation: {
          burst_limit: 10,
          sustained_limit: 30,
          additional: { "admin_mutation.resource": { limit: 1, window_seconds: 60 } },
        },
      },
    });
    expect((await limited.patchEvent({ name: "synthetic" })).status).toBe(200);
    const refused = await limited.patchEvent({ name: "synthetic" }, OTHER_KEY);
    expect(refused.status).toBe(429);
    expect((await bodyOf(refused)).error?.code).toBe("RATE_LIMIT_EXCEEDED");
    expect(limited.events.updateCalls).toHaveLength(1);
  });

  it("TC-API-ADM-CNT-002-002 (d) a missing, 15, 129 or non-ASCII Idempotency-Key is 400 and the store is not called", async () => {
    for (const key of [null, "a".repeat(15), "a".repeat(129), "synthetic-key-\u00e9-000001"]) {
      const r = adminEventRig();
      await expectError(
        await r.patchEvent({ name: "synthetic" }, key),
        400,
        "VALIDATION_FAILED",
        false,
        String(key),
      );
      expect(storeCalls(r), String(key)).toBe(0);
    }
  });

  it("TC-API-ADM-CNT-002-002 (e) updated, unchanged and replay are 200 with the eleven items", async () => {
    for (const status of ["updated", "unchanged", "replay"] as const) {
      const r = adminEventRig();
      const event = adminEventRow({ name: "synthetic answer" });
      r.events.setUpdate({ status, event });
      const res = await r.patchEvent({ name: "synthetic answer" });
      expect(res.status, status).toBe(200);
      expect(res.headers.get("Cache-Control"), status).toBe("no-store");
      expect((await bodyOf(res)).data, status).toEqual(event);
    }
  });

  it("TC-API-ADM-CNT-002-002 (f) every refusal of the store maps to its status and code (retryable false for both 500s) and writes no denial audit", async () => {
    const table: [EventRefusalStatus, number, string, boolean][] = [
      ["reused", 409, "IDEMPOTENCY_KEY_REUSED", false],
      ["conflict", 409, "STATE_CONFLICT", false],
      ["period_violation", 422, "DOMAIN_RULE_VIOLATION", false],
      ["none", 404, "RESOURCE_NOT_FOUND", false],
      ["multiple", 500, "INTERNAL_ERROR", false],
      ["stored_value_invalid", 500, "INTERNAL_ERROR", false],
      ["unavailable", 503, "DATABASE_TEMPORARY_FAILURE", true],
      ["commit_unknown", 503, "DATABASE_TEMPORARY_FAILURE", true],
    ];
    for (const [status, http, code, retryable] of table) {
      const r = adminEventRig();
      r.events.setUpdate({ status });
      await expectError(await r.patchEvent({ name: "synthetic" }), http, code, retryable, status);
      expect(r.denials.calls, status).toEqual([]);
    }
  });

  it("TC-API-ADM-CNT-002-002 (f2) an Audit Event that could not be written (audit_write_failed) is 503 DATABASE_TEMPORARY_FAILURE when temporary and 500 INTERNAL_ERROR otherwise, logs observability.audit.write_failed (ERROR) once and counts r39x_audit_write_failures_total once; a broken metric does not change the answer (SPEC-160 §36.1, §42, OBS-ALT-035)", async () => {
    const table = [
      ["temporary", 503, "DATABASE_TEMPORARY_FAILURE", true, "temporary_failure"],
      ["unexpected", 500, "INTERNAL_ERROR", false, "unexpected_error"],
    ] as const;
    for (const [failure, http, code, retryable, reason] of table) {
      for (const throws of [false, true]) {
        const metrics = createRecordingAuditWriteFailureMetrics({ throws });
        const r = adminEventRig({ auditWriteFailures: metrics });
        r.events.setUpdate({ status: "audit_write_failed", failure });
        const res = await r.patchEvent({ name: "synthetic" });
        const text = await textOf(res.clone());
        expect(text, failure).not.toContain(METRIC_FAILURE_MARKER);
        await expectError(res, http, code, retryable, failure);
        expect(metrics.calls, failure).toEqual([{ operation: "API-ADM-CNT-002", reason }]);
        const logged = r.records.filter(
          (record) => record.event_name === "observability.audit.write_failed",
        );
        expect(logged, failure).toHaveLength(1);
        expect(logged[0], failure).toMatchObject({
          level: "ERROR",
          result: "FAILED",
          operation_id: "API-ADM-CNT-002",
          ...(failure === "temporary"
            ? { failure_class: "TEMPORARY_FAILURE" }
            : { failure_class: null, error_code: "UNEXPECTED_INTERNAL_ERROR" }),
        });
        expect(JSON.stringify(r.records), failure).not.toContain(METRIC_FAILURE_MARKER);
        expect(r.denials.calls, failure).toEqual([]);
      }
    }
  });

  it("TC-API-ADM-CNT-002-002 (g) the store receives acceptsDetail, which answers true for a valid detail and for writing-rule-only violations and false for year 10000 and out-of-range", async () => {
    const r = adminEventRig();
    await r.patchEvent({ name: "synthetic" });
    const accepts = r.events.updateCalls[0]?.acceptsDetail;
    expect(typeof accepts).toBe("function");
    expect(accepts?.(adminEventRow())).toBe(true);
    expect(accepts?.(adminEventRow({ summary: "a".repeat(100_000) }))).toBe(true);
    expect(accepts?.(adminEventRow({ venue_details: "a\u0007b" }))).toBe(true);
    expect(accepts?.(adminEventRow({ ends_at: "10000-01-01T00:00:00.000Z" }))).toBe(false);
    expect(accepts?.(adminEventRow({ ends_at: "out-of-range" }))).toBe(false);
    // SPEC-110 §41 API-ADM-READ-004 item 1: a stored time is in the years 0001-9999.
    for (const key of ["starts_at", "ends_at", "updated_at"] as const) {
      expect(accepts?.(adminEventRow({ [key]: "0000-06-15T03:00:00.000Z" })), key).toBe(false);
      expect(accepts?.(adminEventRow({ [key]: "0001-01-01T00:00:00.000Z" })), key).toBe(true);
      expect(accepts?.(adminEventRow({ [key]: "9999-12-31T23:59:59.999Z" })), key).toBe(true);
    }
  });

  it("TC-API-ADM-CNT-002-002 (h) PUT, POST and DELETE are 405 with Allow GET, HEAD, PATCH; a PATCH without an Origin is 403", async () => {
    for (const method of ["PUT", "POST", "DELETE"]) {
      const r = adminEventRig();
      const res = await r.send(ADMIN_EVENT_PATH, { method, headers: { ...bearer, Origin: WEB } });
      expect(res.status, method).toBe(405);
      expect(res.headers.get("Allow"), method).toBe("GET, HEAD, PATCH");
      expect(storeCalls(r), method).toBe(0);
    }
    const r = adminEventRig();
    await expectError(
      await r.patchEvent({ name: "synthetic" }, KEY, { Origin: undefined }),
      403,
      "AUTHORIZATION_DENIED",
      false,
    );
    expect(storeCalls(r)).toBe(0);
  });

  it("TC-API-ADM-CNT-002-002 (i) a body over 64 KiB is 413, a text/plain body is 415 and broken JSON is 400 MALFORMED_REQUEST", async () => {
    for (const [label, raw, headers, status, code] of [
      ["413", JSON.stringify({ summary: "a".repeat(65536) }), {}, 413, "PAYLOAD_TOO_LARGE"],
      [
        "415",
        '{"name":"synthetic"}',
        { "Content-Type": "text/plain" },
        415,
        "UNSUPPORTED_MEDIA_TYPE",
      ],
      ["400", "{name", {}, 400, "MALFORMED_REQUEST"],
    ] as const) {
      const r = adminEventRig();
      await expectError(await r.patchRaw(raw, KEY, headers), status, code, false, label);
      expect(storeCalls(r), label).toBe(0);
    }
  });

  it("TC-API-ADM-CNT-002-002 (j) the claim is of the Principal, the Operation, the key and the body: key order gives the same digest and neither X-Request-Id nor the key is part of it", async () => {
    const r = adminEventRig();
    await r.patchRaw('{"name":"synthetic","summary":null}', KEY);
    await r.patchRaw('{"summary":null,"name":"synthetic"}', OTHER_KEY, {
      "X-Request-Id": "00000000-0000-4000-8000-0000000000aa",
    });
    const [first, second] = r.events.updateCalls;
    const expected = requestDigest({
      params: {},
      query: {},
      body: { name: "synthetic", summary: null },
    });
    expect(first?.claim).toEqual({
      principalProfileRef: PROFILE_REF,
      operationId: "API-ADM-CNT-002",
      keyDigest: keyDigest(KEY),
      requestDigest: expected,
    });
    expect(second?.claim.requestDigest).toEqual(expected);
    expect(second?.claim.keyDigest).toEqual(keyDigest(OTHER_KEY));
    expect(first?.actorProfileRef).toBe(PROFILE_REF);
  });

  it("TC-API-ADM-CNT-002-002 (k) the store receives only the edit fields the body holds (null, the empty string and absence stay distinct) and expectedUpdatedAt only when the body holds it", async () => {
    const r = adminEventRig();
    const res = await r.patchEvent({ summary: null, venue_name: "" });
    expect(res.status).toBe(200);
    expect(r.events.updateCalls[0]?.changes).toStrictEqual({ summary: null, venue_name: "" });
    expect(r.events.updateCalls[0]?.expectedUpdatedAt).toBeUndefined();
    await r.patchEvent(
      { name: "synthetic", expected_updated_at: "0000-01-01T00:00:00.000Z" },
      OTHER_KEY,
    );
    expect(r.events.updateCalls[1]?.changes).toStrictEqual({ name: "synthetic" });
    expect(r.events.updateCalls[1]?.expectedUpdatedAt).toBe("0000-01-01T00:00:00.000Z");
  });
});

// UCR-030-008 C1 (TC-API-ADM-CNT-002-013, G4; SPEC-110 API-ADM-CNT-002 Name, Acceptance 75, SPEC-030 BR-EVT-006): a body
// `name` with CR (U+000D) or LF (U+000A) is 400 VALIDATION_FAILED before Stage 3, the Idempotency claim and the store,
// so no field changes, and the name is never repaired (no removal or replacement is sent to the store). Any other name is
// passed to the store as it is. Written before the implementation: until the request schema checks the rule, such a
// body reaches the store and is 200.
describe("TC-API-ADM-CNT-002-013 PATCH /api/v1/admin/event refuses a name with CR or LF with 400 VALIDATION_FAILED and changes no field (API-ADM-CNT-002 Name, Acceptance 75, BR-EVT-006, UCR-030-008)", () => {
  const BASE = "synthetic event name";

  for (const [label, name] of lineBreakNames(BASE)) {
    it(`TC-API-ADM-CNT-002-013 ${label} is 400 VALIDATION_FAILED before Stage 3 and the store; the name is not echoed`, async () => {
      const r = adminEventRig();
      const res = await r.patchEvent({ name });
      await expectError(res.clone(), 400, "VALIDATION_FAILED", false, label);
      // Neither the base, nor the name as sent, nor the name as a JSON string (where CR and LF become \r and \n, so a
      // name split by a break still shows up whole) reaches the response.
      const text = await textOf(res);
      for (const echoed of [BASE, name, JSON.stringify(name).slice(1, -1)])
        expect(text, label).not.toContain(echoed);
      expect(r.stage3Keys(), label).toEqual([]);
      expect(storeCalls(r), label).toBe(0);
      expect(r.denials.calls, label).toEqual([]);
    });
  }

  it("TC-API-ADM-CNT-002-013 a body that also holds valid fields (summary, venue_name, expected_updated_at) is refused whole: no field reaches the store", async () => {
    for (const lineBreak of ["\n", "\r", "\r\n"]) {
      const r = adminEventRig();
      const res = await r.patchEvent({
        name: `${BASE}${lineBreak}two`,
        summary: "synthetic summary",
        venue_name: null,
        expected_updated_at: "2026-12-01T00:00:00.000Z",
      });
      await expectError(res, 400, "VALIDATION_FAILED", false, JSON.stringify(lineBreak));
      expect(r.stage3Keys()).toEqual([]);
      expect(storeCalls(r)).toBe(0);
    }
  });

  for (const [label, name] of singleLineNames(BASE)) {
    it(`TC-API-ADM-CNT-002-013 ${label} is passed to the store exactly as given (not trimmed, not repaired) and answered 200`, async () => {
      const r = adminEventRig();
      const res = await r.patchEvent({ name });
      expect(res.status, label).toBe(200);
      expect(r.events.updateCalls[0]?.changes, label).toStrictEqual({ name });
    });
  }

  it("TC-API-ADM-CNT-002-013 a line break in another field (summary, venue_details) is still accepted: the rule is about the name only", async () => {
    const r = adminEventRig();
    const res = await r.patchEvent({ summary: "synthetic\nsummary", venue_details: "a\r\nb" });
    expect(res.status).toBe(200);
    expect(r.events.updateCalls[0]?.changes).toStrictEqual({
      summary: "synthetic\nsummary",
      venue_details: "a\r\nb",
    });
  });
});
