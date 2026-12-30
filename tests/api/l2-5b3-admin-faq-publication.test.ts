import { describe, expect, it } from "vitest";
import {
  createRecordingAuditWriteFailureMetrics,
  METRIC_FAILURE_MARKER,
} from "../harness/api/audit-write-failure-metrics.ts";
import {
  createRecordingFaqItemStore,
  DETAIL_KEYS,
  expectedPublicationClaim,
  FAQ_PUBLICATION_COMMAND_CASES,
  type FaqDetailRecord,
  type FaqRig,
  type FaqRigOptions,
  faqRecord,
  faqRig,
  KEY,
  PROFILE_REF,
  type RolePrincipalKind,
  ref,
  rolePrincipal,
} from "../harness/api/faq-rig.ts";
import { GOOD } from "../harness/api/owner-order-detail.ts";
import { auditWriteFailures } from "../harness/api/role-assignment-rig.ts";

// PR-L2-5b-3 (TC-API-ADM-CNT-007-003 .. 005, G4): the HTTP contract of API-ADM-CNT-007 (publish), API-ADM-CNT-008 (archive)
// and API-ADM-CNT-015 (restore-draft), POST /api/v1/admin/faqs/{faq_ref}/{command}, SPEC-110 §13, §21, §24, §24.1, §18.1
// (API-IDM-004 / 005 / 007 / 011), §46, §46.1, §41 API-ADM-READ-004, SPEC-160 §36.1 / §36.3 / §42, on createApp with a stub
// Principal source, a recording FAQ store (tests/harness/api/faq-rig.ts: the store contract is declared there, not
// imported), the in-memory rate limit and no database. The real-PostgreSQL proof is
// tests/db/l2-5b3-admin-faq-publication-api.test.ts. Written before the routes exist, so the cases fail until the
// implementation. Synthetic data only.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const AT = "2026-12-02T00:00:01.456Z";
const TARGET = ref(0xa01);
const BODY = { expected_updated_at: AT };
const TEXT = JSON.stringify(BODY);
const QUESTION = "synthetic-faq-question-marker";
const ANSWER = "synthetic-faq-answer-marker";

type Envelope = {
  data?: Record<string, unknown>;
  meta?: { request_id: string };
  error?: { code: string; request_id: string; retryable: boolean; details: unknown };
};
const bodyOf = async (res: Response): Promise<Envelope> => (await res.json()) as Envelope;
const expectError = async (res: Response, status: number, code: string, label: string) => {
  expect(res.status, label).toBe(status);
  const body = await bodyOf(res);
  expect(body.error, label).toMatchObject({ code, details: null });
  expect(body, label).not.toHaveProperty("data");
  return body;
};
const detailRow = (overrides: Partial<FaqDetailRecord> = {}): FaqDetailRecord =>
  faqRecord(1, { faq_ref: TARGET, question: QUESTION, answer: ANSWER, ...overrides });
const rigOf = (options: FaqRigOptions = {}) =>
  faqRig({ store: createRecordingFaqItemStore([detailRow()]), ...options });
const rigAs = (kind: RolePrincipalKind) => rigOf({ principal: () => rolePrincipal(kind) });
const calls = (r: FaqRig) => r.faqs.publicationCalls;

describe("TC-API-ADM-CNT-007-003 an ill-formed command is refused before the store: the Capability first, then the body, the path reference and the Idempotency-Key (API-IDM-011, SPEC-110 §13, §21, §24, §46.1 の1, SEC-ABU-029, INV-010-08)", () => {
  describe.each(FAQ_PUBLICATION_COMMAND_CASES)(
    "$operationId $command",
    ({ command, operationId }) => {
      it(`TC-API-ADM-CNT-007-003 ${command}: a missing or ill-formed Idempotency-Key is 400 VALIDATION_FAILED`, async () => {
        for (const key of [null, "short-key", "k".repeat(129), "synthetic-key-\t000000000"]) {
          const r = rigOf();
          const label = JSON.stringify(key);
          await expectError(
            await r.publicationRequest(command, TARGET, BODY, key),
            400,
            "VALIDATION_FAILED",
            label,
          );
          expect(calls(r), label).toEqual([]);
        }
      });

      it(`TC-API-ADM-CNT-007-003 ${command}: 415, 400 MALFORMED_REQUEST and 413 reach no store and consume no Stage 3 counter`, async () => {
        for (const contentType of [undefined, "text/plain"]) {
          const r = rigOf();
          await expectError(
            await r.publicationRaw(command, TARGET, TEXT, KEY, { "Content-Type": contentType }),
            415,
            "UNSUPPORTED_MEDIA_TYPE",
            `${contentType}`,
          );
          expect(calls(r), `${contentType}`).toEqual([]);
          expect(r.stage3Keys()).toEqual([]);
        }
        for (const text of [
          "{expected",
          "",
          `{"expected_updated_at":"${AT}","expected_updated_at":"${AT}"}`,
        ]) {
          const r = rigOf();
          await expectError(
            await r.publicationRaw(command, TARGET, text),
            400,
            "MALFORMED_REQUEST",
            text,
          );
          expect(calls(r), text).toEqual([]);
          expect(r.stage3Keys(), text).toEqual([]);
        }
        const r = rigOf();
        const large = JSON.stringify({ expected_updated_at: AT, x: "x".repeat(70000) });
        await expectError(
          await r.publicationRaw(command, TARGET, large),
          413,
          "PAYLOAD_TOO_LARGE",
          "large",
        );
        expect(calls(r)).toEqual([]);
        expect(r.stage3Keys()).toEqual([]);
      });

      it(`TC-API-ADM-CNT-007-003 ${command}: a body the schema refuses is 400 VALIDATION_FAILED with details null`, async () => {
        for (const text of [
          "{}",
          "[]",
          "null",
          JSON.stringify({ ...BODY, unknown_key: 1 }),
          JSON.stringify({ ...BODY, state: "PUBLISHED" }),
          JSON.stringify({ ...BODY, published_at: AT }),
          JSON.stringify({ expected_updated_at: "2026-12-02T00:00:01Z" }),
          JSON.stringify({ expected_updated_at: "2026-12-02T00:00:01.456+00:00" }),
          JSON.stringify({ expected_updated_at: null }),
          JSON.stringify({ expected_updated_at: 1 }),
        ]) {
          const r = rigOf();
          await expectError(
            await r.publicationRaw(command, TARGET, text),
            400,
            "VALIDATION_FAILED",
            text,
          );
          expect(calls(r), text).toEqual([]);
          expect(r.stage3Keys(), text).toEqual([]);
        }
      });

      it(`TC-API-ADM-CNT-007-003 ${command}: an ill-formed faq_ref is 400 after the body, before Stage 3 and the store`, async () => {
        for (const bad of [
          "not-a-uuid",
          "00000000-0000-0000-0000-000000000000",
          "ffffffff-ffff-ffff-ffff-ffffffffffff",
        ]) {
          const r = rigOf();
          await expectError(
            await r.publicationRequest(command, bad, BODY),
            400,
            "VALIDATION_FAILED",
            bad,
          );
          expect(calls(r), bad).toEqual([]);
          expect(r.stage3Keys(), bad).toEqual([]);
          // The body is judged first (§46.1 の1).
          await expectError(
            await r.publicationRaw(command, bad, "{expected"),
            400,
            "MALFORMED_REQUEST",
            bad,
          );
        }
      });

      // The denial target_ref of a command is NULL (the decision of the user, 2026-12-30, O-1 of the plan).
      it(`TC-API-ADM-CNT-007-003 ${command}: a caller without public_content.manage is 403 whatever the body or the key, recorded once for ${operationId} with no target reference`, async () => {
        expect(TARGET.toUpperCase()).not.toBe(TARGET);
        for (const [kind, actorType] of [
          ["staff_only", "STAFF"],
          ["no_role", "AUTHENTICATED_USER"],
        ] as const)
          for (const [sent, text] of [
            [TARGET, "{expected"],
            [TARGET, JSON.stringify({ state: "PUBLISHED" })],
            [TARGET.toUpperCase(), TEXT],
          ] as const) {
            const r = rigAs(kind);
            const label = `${kind} ${sent} ${text}`;
            const res = await r.publicationRaw(command, sent, text, null);
            await expectError(res, 403, "AUTHORIZATION_DENIED", label);
            expect(calls(r), label).toEqual([]);
            expect(r.stage3Keys(), label).toEqual([]);
            expect(r.denials.calls, label).toEqual([
              {
                operationId,
                capability: "public_content.manage",
                requestId: res.headers.get("X-Request-Id"),
                operationExecutionId: expect.stringMatching(UUID),
                actorType,
                actorProfileRef: PROFILE_REF,
                targetType: "PUBLIC_CONTENT",
                targetRef: null,
              },
            ]);
          }
      });

      it(`TC-API-ADM-CNT-007-003 ${command}: no token is 401, an unverified Email is 403 EMAIL_VERIFICATION_REQUIRED, no Origin is 403: nothing reaches the store`, async () => {
        const r = rigOf();
        await expectError(
          await r.publicationRequest(command, TARGET, BODY, KEY, { Authorization: undefined }),
          401,
          "AUTHENTICATION_REQUIRED",
          "no token",
        );
        expect(
          (await r.publicationRequest(command, TARGET, BODY, KEY, { Origin: undefined })).status,
        ).toBe(403);
        expect(calls(r)).toEqual([]);
        const unverified = rigAs("admin_unverified");
        await expectError(
          await unverified.publicationRequest(command, TARGET, BODY),
          403,
          "EMAIL_VERIFICATION_REQUIRED",
          "unverified",
        );
        expect(calls(unverified)).toEqual([]);
      });

      it(`TC-API-ADM-CNT-007-003 ${command}: without the store or the rate limit the command is 503 TEMPORARY_UNAVAILABLE`, async () => {
        for (const options of [{ omitStore: true }, { omitRateLimit: true }]) {
          const r = rigOf(options);
          await expectError(
            await r.publicationRequest(command, TARGET, BODY),
            503,
            "TEMPORARY_UNAVAILABLE",
            JSON.stringify(options),
          );
          expect(calls(r), JSON.stringify(options)).toEqual([]);
        }
      });

      it(`TC-API-ADM-CNT-007-003 ${command}: Stage 3 comes after the authorization and before the store: a refused caller consumes nothing and the 16th request is 429`, async () => {
        let kind: RolePrincipalKind = "staff_only";
        const r = rigOf({ principal: () => rolePrincipal(kind) });
        // Past the Stage 2 burst window (10 per 10 s), so that only the resource rule limits.
        const later = () => r.trs.store.advance(1_100);
        for (let i = 0; i < 3; i += 1) {
          later();
          expect((await r.publicationRequest(command, TARGET, BODY, `${KEY}-s${i}`)).status).toBe(
            403,
          );
        }
        expect(r.stage3Keys()).toEqual([]);
        kind = "admin";
        r.faqs.setPublication({ status: "not_found" });
        for (let i = 0; i < 15; i += 1) {
          later();
          expect(
            (await r.publicationRequest(command, TARGET, BODY, `${KEY}-n${i}`)).status,
            `${i}`,
          ).toBe(404);
        }
        later();
        const limited = await r.publicationRequest(command, TARGET, BODY, `${KEY}-n15`);
        expect(limited.status).toBe(429);
        expect((await bodyOf(limited)).error?.code).toBe("RATE_LIMIT_EXCEEDED");
        expect(limited.headers.get("Retry-After")).not.toBeNull();
        expect(calls(r)).toHaveLength(15);
      });
    },
  );
});

describe("TC-API-ADM-CNT-007-004 the command answers what the store reports, and hands it the command, the claim and a check of the detail (API-ADM-CNT-007, API-ADM-CNT-008, API-ADM-CNT-015, API-IDM-004, API-IDM-005, API-IDM-007, API-ADM-READ-004, SPEC-110 §46.1 の4)", () => {
  describe.each(FAQ_PUBLICATION_COMMAND_CASES)("$operationId $command", ({ command, target }) => {
    it(`TC-API-ADM-CNT-007-004 ${command}: transitioned, unchanged and replay are 200 with the seven-key detail and no-store; the store gets the lower-cased reference, the precondition as received, the Actor, the claim and the audit context`, async () => {
      for (const status of ["transitioned", "unchanged", "replay"] as const) {
        const r = rigOf();
        const current = detailRow({
          state: target,
          published_at: target === "PUBLISHED" ? AT : null,
        });
        r.faqs.setPublication({ status, faq: current });
        const res = await r.publicationRequest(command, TARGET.toUpperCase(), BODY);
        expect(res.status, status).toBe(200);
        expect(res.headers.get("Cache-Control"), status).toBe("no-store");
        const body = await bodyOf(res);
        expect(body.data, status).toEqual(current);
        expect(Object.keys(body.data ?? {}).sort()).toEqual(DETAIL_KEYS);
        expect(body.meta?.request_id).toMatch(UUID);
        expect(calls(r), status).toHaveLength(1);
        const { acceptsDetail, ...call } = calls(r)[0] as NonNullable<
          FaqRig["faqs"]["publicationCalls"][number]
        >;
        expect(typeof acceptsDetail).toBe("function");
        expect(call, status).toEqual({
          claim: expectedPublicationClaim(command, TARGET, BODY),
          actorProfileRef: PROFILE_REF,
          faqRef: TARGET,
          command,
          expectedUpdatedAt: AT,
          audit: {
            requestId: body.meta?.request_id,
            operationExecutionId: expect.stringMatching(UUID),
          },
        });
        expect(r.faqs.createCalls).toEqual([]);
        expect(r.faqs.updateCalls).toEqual([]);
      }
    });

    it(`TC-API-ADM-CNT-007-004 ${command}: each refusal of the store has its status and code, with no data and no question or answer`, async () => {
      for (const [result, status, code, retryable] of [
        ["not_found", 404, "RESOURCE_NOT_FOUND", false],
        ["state_conflict", 409, "STATE_CONFLICT", false],
        ["reused", 409, "IDEMPOTENCY_KEY_REUSED", false],
        ["stored_value_invalid", 500, "INTERNAL_ERROR", false],
        ["unavailable", 503, "DATABASE_TEMPORARY_FAILURE", true],
        ["commit_unknown", 503, "DATABASE_TEMPORARY_FAILURE", true],
      ] as const) {
        const r = rigOf();
        r.faqs.setPublication({ status: result });
        const res = await r.publicationRequest(command, TARGET, BODY);
        const text = await res.clone().text();
        const body = await expectError(res, status, code, result);
        expect(body.error?.retryable, result).toBe(retryable);
        expect(text, result).not.toContain(QUESTION);
        expect(text, result).not.toContain(ANSWER);
        expect(r.denials.calls, result).toEqual([]);
      }
    });

    it(`TC-API-ADM-CNT-007-004 ${command}: a row the response schema refuses that the store returns as success is 500 with no question or answer`, async () => {
      for (const row of [
        detailRow({ published_at: "10000-01-01T00:00:00.000Z" }),
        detailRow({ state: "PUBLISHED", published_at: null }),
        detailRow({ updated_at: "out-of-range" }),
        detailRow({ sort_order: -1 }),
      ]) {
        const r = rigOf();
        r.faqs.setPublication({ status: "transitioned", faq: row });
        const res = await r.publicationRequest(command, TARGET, BODY);
        expect(res.status).toBe(500);
        const text = await res.text();
        expect(text).not.toContain(QUESTION);
        expect(text).not.toContain(ANSWER);
      }
    });

    it(`TC-API-ADM-CNT-007-004 ${command}: the store receives an acceptsDetail that judges the response schema only`, async () => {
      const r = rigOf();
      await r.publicationRequest(command, TARGET, BODY);
      const accepts = calls(r)[0]?.acceptsDetail;
      expect(typeof accepts).toBe("function");
      if (!accepts) return;
      expect(accepts(detailRow())).toBe(true);
      expect(accepts(detailRow({ state: "PUBLISHED", published_at: AT }))).toBe(true);
      expect(accepts(detailRow({ question: "", answer: "line\r\n\tx\u0001" }))).toBe(true);
      expect(accepts(detailRow({ question: "a".repeat(201) }))).toBe(true);
      expect(
        accepts(detailRow({ state: "ARCHIVED", published_at: "10000-01-01T00:00:00.000Z" })),
      ).toBe(false);
      expect(accepts(detailRow({ state: "PUBLISHED", published_at: null }))).toBe(false);
      expect(accepts(detailRow({ updated_at: "0000-01-01T00:00:00.000Z" }))).toBe(false);
      expect(accepts(detailRow({ sort_order: -1 }))).toBe(false);
      expect(accepts({ ...detailRow(), row_id: "1" } as unknown as FaqDetailRecord)).toBe(false);
    });
  });
});

describe("TC-API-ADM-CNT-007-005 an Audit Event a command cannot write is logged once and counted once, and nothing else is (SPEC-160 §36.1, §42, OBS-ALT-035, OBS-MET-001, OBS-AUD-006, SPEC-110 §46.1 の10)", () => {
  const FAILURES = [
    ["temporary", 503, "DATABASE_TEMPORARY_FAILURE", true, "temporary_failure"],
    ["unexpected", 500, "INTERNAL_ERROR", false, "unexpected_error"],
  ] as const;
  // The faq_ref is not a marker: SPEC-160 assumes a log target_ref of a Public Reference (the decision of the user,
  // 2026-12-30, O-2 of the plan).
  const MARKERS = [QUESTION, ANSWER, KEY, AT, GOOD, METRIC_FAILURE_MARKER];

  for (const { command, operationId } of FAQ_PUBLICATION_COMMAND_CASES)
    for (const [failure, status, code, retryable, reason] of FAILURES)
      it(`TC-API-ADM-CNT-007-005 ${operationId} ${failure}: ${status} ${code}, one observability.audit.write_failed at ERROR, one metric, the same answer without the metric or with a broken one`, async () => {
        for (const mode of ["metric", "none", "broken"] as const) {
          const metrics = createRecordingAuditWriteFailureMetrics({ throws: mode === "broken" });
          const r = rigOf({ auditWriteFailures: mode === "none" ? null : metrics });
          r.faqs.setPublication({ status: "audit_write_failed", failure });
          const res = await r.publicationRequest(command, TARGET, BODY);
          const body = await expectError(res, status, code, mode);
          expect(body.error?.retryable, mode).toBe(retryable);
          const logs = auditWriteFailures(r.records);
          expect(logs, mode).toHaveLength(1);
          expect(logs[0], mode).toMatchObject({
            level: "ERROR",
            result: "FAILED",
            is_retry: false,
            request_id: body.error?.request_id,
            operation_id: operationId,
            actor_type: "ADMINISTRATOR",
            actor_ref: PROFILE_REF,
          });
          if (failure === "temporary") {
            expect(logs[0]?.failure_class, mode).toBe("TEMPORARY_FAILURE");
            expect(logs[0]?.error_code, mode).toBeUndefined();
          } else {
            expect(logs[0], mode).toHaveProperty("failure_class", null);
            expect(logs[0]?.error_code, mode).toBe("UNEXPECTED_INTERNAL_ERROR");
          }
          expect(metrics.calls, mode).toEqual(
            mode === "none" ? [] : [{ operation: operationId, reason }],
          );
          const text = JSON.stringify(r.records);
          for (const marker of MARKERS) expect(text, `${mode} ${marker}`).not.toContain(marker);
        }
      });

  it("TC-API-ADM-CNT-007-005 success, NOOP, replay, 404, 409, 500 stored_value_invalid and 503 write no Audit failure log, count nothing and record no denial", async () => {
    for (const { command, target } of FAQ_PUBLICATION_COMMAND_CASES) {
      // A rig per command: nine requests stay under the resource limit of one FAQ.
      const metrics = createRecordingAuditWriteFailureMetrics();
      const r = rigOf({ auditWriteFailures: metrics });
      let n = 0;
      const next = () => {
        r.trs.store.advance(1_100);
        n += 1;
        return `${KEY}-${n}`;
      };
      for (const status of ["transitioned", "unchanged", "replay"] as const) {
        r.faqs.setPublication({
          status,
          faq: detailRow({ state: target, published_at: target === "PUBLISHED" ? AT : null }),
        });
        expect((await r.publicationRequest(command, TARGET, BODY, next())).status, status).toBe(
          200,
        );
      }
      for (const [status, http] of [
        ["not_found", 404],
        ["state_conflict", 409],
        ["reused", 409],
        ["stored_value_invalid", 500],
        ["unavailable", 503],
        ["commit_unknown", 503],
      ] as const) {
        r.faqs.setPublication({ status });
        expect((await r.publicationRequest(command, TARGET, BODY, next())).status, status).toBe(
          http,
        );
      }
      expect(auditWriteFailures(r.records), command).toEqual([]);
      expect(metrics.calls, command).toEqual([]);
      expect(r.denials.calls, command).toEqual([]);
    }
  });
});
