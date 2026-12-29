import { describe, expect, it } from "vitest";
import {
  createRecordingAuditWriteFailureMetrics,
  METRIC_FAILURE_MARKER,
} from "../harness/api/audit-write-failure-metrics.ts";
import {
  DETAIL_KEYS,
  expectedCreateClaim,
  expectedUpdateClaim,
  type FaqDetailRecord,
  type FaqRig,
  type FaqRigOptions,
  faqRecord,
  faqRig,
  KEY,
  OTHER_KEY,
  PROFILE_REF,
  type RolePrincipalKind,
  ref,
  rolePrincipal,
} from "../harness/api/faq-rig.ts";
import { GOOD } from "../harness/api/owner-order-detail.ts";
import { auditWriteFailures } from "../harness/api/role-assignment-rig.ts";

// PR-L2-5b-2 C1 (TC-API-ADM-CNT-005-003 / 004 and TC-API-ADM-CNT-006-001 .. 003, G4): the HTTP contract of API-ADM-CNT-005
// (POST /api/v1/admin/faqs) and API-ADM-CNT-006 (PATCH .../{faq_ref}), SPEC-110 §13, §21, §24, §24.1, §18.1
// (API-IDM-004 / 007 / 011), §46, §46.1, §41 API-ADM-READ-004, SPEC-160 §36.1 / §42, on createApp with a stub Principal
// source, a recording FAQ store (tests/harness/api/faq-rig.ts: the store contract is declared there, not imported), the
// in-memory rate limit and no database. The real-PostgreSQL proof is tests/db/l2-5b2-admin-faq-mutation-api.test.ts.
// Written before the routes exist, so the cases fail until the implementation. Synthetic data only.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const AT = "2026-12-02T00:00:01.456Z";
const TARGET = ref(0xa01);
const CREATE_BODY = {
  question: "synthetic-new-question",
  answer: "synthetic-new-answer\nline two",
};
const UPDATE_BODY = { question: "synthetic-edited-question", expected_updated_at: AT };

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
const rigOf = (options: FaqRigOptions = {}) => faqRig(options);
const rigAs = (kind: RolePrincipalKind) => rigOf({ principal: () => rolePrincipal(kind) });
const storeCalls = (r: FaqRig) => r.faqs.createCalls.length + r.faqs.updateCalls.length;
const detailRow = (overrides: Partial<FaqDetailRecord> = {}): FaqDetailRecord =>
  faqRecord(1, { faq_ref: TARGET, ...overrides });

/** The two Operations: how each is sent with a valid body, and with a given raw text. */
const OPERATIONS = [
  {
    operationId: "API-ADM-CNT-005",
    send: (r: FaqRig, key?: string | null, headers?: Record<string, string | undefined>) =>
      r.createRequest(CREATE_BODY, key, headers),
    raw: (
      r: FaqRig,
      text: string | Uint8Array<ArrayBuffer>,
      headers?: Record<string, string | undefined>,
      key?: string | null,
    ) => r.createRaw(text, key, headers),
  },
  {
    operationId: "API-ADM-CNT-006",
    send: (r: FaqRig, key?: string | null, headers?: Record<string, string | undefined>) =>
      r.updateRequest(TARGET, UPDATE_BODY, key, headers),
    raw: (
      r: FaqRig,
      text: string | Uint8Array<ArrayBuffer>,
      headers?: Record<string, string | undefined>,
      key?: string | null,
    ) => r.updateRaw(TARGET, text, key, headers),
  },
] as const;

/** `{"question":"a<C3 28>b"}` as bytes: not valid UTF-8 (UCR-110-033). */
const invalidUtf8 = (): Uint8Array<ArrayBuffer> => {
  const head = new TextEncoder().encode('{"question":"a');
  const tail = new TextEncoder().encode('b","answer":"c"}');
  return new Uint8Array([...head, 0xc3, 0x28, ...tail]);
};

describe("TC-API-ADM-CNT-005-003 an ill-formed request is refused before the store: the Capability first, then the body and the Idempotency-Key (API-ADM-CNT-005, API-ADM-CNT-006, API-IDM-011, SPEC-110 §13, §21, §24, SEC-ABU-029, INV-010-08)", () => {
  it("TC-API-ADM-CNT-005-003 a missing or ill-formed Idempotency-Key is 400 VALIDATION_FAILED", async () => {
    for (const operation of OPERATIONS)
      for (const key of [null, "short-key", "k".repeat(129), "synthetic-key-\t000000000"]) {
        const r = rigOf();
        const label = `${operation.operationId} ${JSON.stringify(key)}`;
        await expectError(await operation.send(r, key), 400, "VALIDATION_FAILED", label);
        expect(storeCalls(r), label).toBe(0);
      }
  });

  it("TC-API-ADM-CNT-005-003 a Content-Type that is missing or not JSON is 415, a body that is not JSON, is empty, has a duplicate key or is not valid UTF-8 is 400 MALFORMED_REQUEST, and a body over 64 KiB is 413", async () => {
    for (const operation of OPERATIONS) {
      const id = operation.operationId;
      for (const contentType of [undefined, "text/plain"]) {
        const r = rigOf();
        await expectError(
          await operation.raw(r, JSON.stringify(CREATE_BODY), { "Content-Type": contentType }),
          415,
          "UNSUPPORTED_MEDIA_TYPE",
          `${id} ${contentType}`,
        );
        expect(storeCalls(r), id).toBe(0);
        expect(r.stage3Keys(), id).toEqual([]);
      }
      for (const text of ["{question", "", '{"question":"a","question":"b"}', invalidUtf8()]) {
        const r = rigOf();
        await expectError(
          await operation.raw(r, text),
          400,
          "MALFORMED_REQUEST",
          `${id} ${String(text)}`,
        );
        expect(storeCalls(r), id).toBe(0);
        expect(r.stage3Keys(), id).toEqual([]);
      }
      const r = rigOf();
      const large = JSON.stringify({ question: "a", answer: "x".repeat(70000) });
      await expectError(await operation.raw(r, large), 413, "PAYLOAD_TOO_LARGE", id);
      expect(storeCalls(r), id).toBe(0);
      expect(r.stage3Keys(), id).toEqual([]);
    }
  });

  it("TC-API-ADM-CNT-005-003 a body the schema refuses is 400 VALIDATION_FAILED with details null, consumes no Stage 3 counter and reaches no store", async () => {
    for (const [name, operation, text] of [
      ["create state", OPERATIONS[0], JSON.stringify({ ...CREATE_BODY, state: "PUBLISHED" })],
      ["create sort_order", OPERATIONS[0], JSON.stringify({ ...CREATE_BODY, sort_order: 1 })],
      ["create empty question", OPERATIONS[0], JSON.stringify({ question: " ", answer: "a" })],
      ["create array", OPERATIONS[0], "[]"],
      ["create null", OPERATIONS[0], "null"],
      ["update no field", OPERATIONS[1], JSON.stringify({ expected_updated_at: AT })],
      ["update no precondition", OPERATIONS[1], JSON.stringify({ question: "a" })],
      [
        "update negative sort_order",
        OPERATIONS[1],
        JSON.stringify({ sort_order: -1, expected_updated_at: AT }),
      ],
      [
        "update null field",
        OPERATIONS[1],
        JSON.stringify({ answer: null, expected_updated_at: AT }),
      ],
      [
        "update bad instant",
        OPERATIONS[1],
        JSON.stringify({ question: "a", expected_updated_at: "x" }),
      ],
    ] as const) {
      const r = rigOf();
      await expectError(await operation.raw(r, text), 400, "VALIDATION_FAILED", name);
      expect(storeCalls(r), name).toBe(0);
      expect(r.stage3Keys(), name).toEqual([]);
    }
  });

  it("TC-API-ADM-CNT-005-003 an ill-formed faq_ref is 400 VALIDATION_FAILED before the store and Stage 3", async () => {
    for (const bad of [
      "not-a-uuid",
      "00000000-0000-0000-0000-000000000000",
      "ffffffff-ffff-ffff-ffff-ffffffffffff",
    ]) {
      const r = rigOf();
      await expectError(await r.updateRequest(bad, UPDATE_BODY), 400, "VALIDATION_FAILED", bad);
      expect(storeCalls(r), bad).toBe(0);
      expect(r.stage3Keys(), bad).toEqual([]);
    }
  });

  it("TC-API-ADM-CNT-005-003 a caller without public_content.manage is 403 AUTHORIZATION_DENIED whatever the body or the key, recorded once with target_ref null, and no token is 401: nothing reaches the store", async () => {
    // SPEC-160 §36.3, §37, SPEC-110 §46.1 item 10; the user's decision of 2026-12-30: PATCH records target_ref null, as the FAQ reads do.
    const refused = [
      ["API-ADM-CNT-005", "005", (r: FaqRig, text: string) => r.createRaw(text, null)],
      ["API-ADM-CNT-006", "006", (r: FaqRig, text: string) => r.updateRaw(TARGET, text, null)],
      [
        "API-ADM-CNT-006",
        "006 upper-case reference",
        (r: FaqRig, text: string) => r.updateRaw(TARGET.toUpperCase(), text, null),
      ],
    ] as const;
    for (const [operationId, name, send] of refused)
      for (const [kind, actorType] of [
        ["staff_only", "STAFF"],
        ["no_role", "AUTHENTICATED_USER"],
      ] as const)
        for (const text of ["{question", JSON.stringify({ state: "PUBLISHED" })]) {
          const r = rigAs(kind);
          const label = `${name} ${kind} ${text}`;
          const res = await send(r, text);
          await expectError(res, 403, "AUTHORIZATION_DENIED", label);
          expect(storeCalls(r), label).toBe(0);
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
    for (const operation of OPERATIONS) {
      const r = rigOf();
      await expectError(
        await operation.send(r, KEY, { Authorization: undefined }),
        401,
        "AUTHENTICATION_REQUIRED",
        operation.operationId,
      );
      expect(storeCalls(r), operation.operationId).toBe(0);
    }
  });

  it("TC-API-ADM-CNT-005-003 a request without the Web Origin is 403 and reaches no store (SPEC-140 §29.2); a missing store or denial store is 503 TEMPORARY_UNAVAILABLE", async () => {
    for (const operation of OPERATIONS) {
      const r = rigOf();
      const res = await operation.send(r, KEY, { Origin: undefined });
      expect(res.status, operation.operationId).toBe(403);
      expect(storeCalls(r), operation.operationId).toBe(0);
      for (const options of [{ omitStore: true }, { omitDenials: true }]) {
        const without = rigOf(options);
        await expectError(
          await operation.send(without),
          503,
          "TEMPORARY_UNAVAILABLE",
          operation.operationId,
        );
        expect(storeCalls(without), operation.operationId).toBe(0);
      }
    }
  });
});

describe("TC-API-ADM-CNT-005-004 a new FAQ is 201 with the seven-key detail of a DRAFT, and a replay is 200 with the current detail (API-ADM-CNT-005, API-IDM-005, API-IDM-007, SPEC-110 §46.1 item 8, SEC-API-012)", () => {
  it("TC-API-ADM-CNT-005-004 201 with { data: detail, meta: { request_id } }, state DRAFT, sort_order 0, published_at null, no-store; the store gets the trimmed values, the Actor, the claim of the validated body and the audit context", async () => {
    const r = rigOf();
    const res = await r.createRequest({
      question: `  ${CREATE_BODY.question}  `,
      answer: `\n${CREATE_BODY.answer}\n`,
    });
    expect(res.status).toBe(201);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = await bodyOf(res);
    expect(Object.keys(body.data ?? {}).sort()).toEqual(DETAIL_KEYS);
    expect(body.data).toMatchObject({
      question: CREATE_BODY.question,
      answer: CREATE_BODY.answer,
      state: "DRAFT",
      sort_order: 0,
      published_at: null,
    });
    expect(body.meta?.request_id).toMatch(UUID);
    expect(r.faqs.createCalls).toHaveLength(1);
    const { acceptsDetail, ...call } = r.faqs.createCalls[0] as NonNullable<
      (typeof r.faqs.createCalls)[number]
    >;
    expect(typeof acceptsDetail).toBe("function");
    expect(call).toEqual({
      claim: expectedCreateClaim(CREATE_BODY),
      actorProfileRef: PROFILE_REF,
      question: CREATE_BODY.question,
      answer: CREATE_BODY.answer,
      audit: {
        requestId: body.meta?.request_id,
        operationExecutionId: expect.stringMatching(UUID),
      },
    });
    expect(r.faqs.updateCalls).toEqual([]);
  });

  it("TC-API-ADM-CNT-005-004 a replay is 200 with the detail the store returns, whatever state it has now", async () => {
    const r = rigOf();
    const current = detailRow({
      state: "ARCHIVED",
      published_at: "2026-11-02T00:00:00.000Z",
      sort_order: 4,
    });
    r.faqs.setCreate({ status: "replay", faq: current });
    const res = await r.createRequest(CREATE_BODY);
    expect(res.status).toBe(200);
    expect((await bodyOf(res)).data).toEqual(current);
  });
});

describe("TC-API-ADM-CNT-006-001 the update answers what the store reports, and Stage 3 comes after the authorization and before the Idempotency-Key and the store (API-ADM-CNT-006, SPEC-110 §24.1, §46.1 item 4, API-RLC-007, SEC-ABU-029)", () => {
  it("TC-API-ADM-CNT-006-001 updated, unchanged (NOOP) and replay are 200 with the detail; the store gets the lower-cased reference, the given fields only, the precondition, the claim and the audit context", async () => {
    for (const status of ["updated", "unchanged", "replay"] as const) {
      const r = rigOf();
      const current = detailRow({ question: UPDATE_BODY.question, sort_order: 7 });
      r.faqs.setUpdate({ status, faq: current });
      const res = await r.updateRequest(TARGET.toUpperCase(), {
        question: ` ${UPDATE_BODY.question} `,
        sort_order: 7,
        expected_updated_at: AT,
      });
      expect(res.status, status).toBe(200);
      const body = await bodyOf(res);
      expect(body.data, status).toEqual(current);
      expect(Object.keys(body.data ?? {}).sort()).toEqual(DETAIL_KEYS);
      const { acceptsDetail, ...call } = r.faqs.updateCalls[0] as NonNullable<
        (typeof r.faqs.updateCalls)[number]
      >;
      expect(typeof acceptsDetail).toBe("function");
      expect(call, status).toEqual({
        claim: expectedUpdateClaim(TARGET, { ...UPDATE_BODY, sort_order: 7 }),
        actorProfileRef: PROFILE_REF,
        faqRef: TARGET,
        changes: { question: UPDATE_BODY.question, sort_order: 7 },
        expectedUpdatedAt: AT,
        audit: {
          requestId: body.meta?.request_id,
          operationExecutionId: expect.stringMatching(UUID),
        },
      });
      expect(r.faqs.createCalls).toEqual([]);
    }
  });

  it("TC-API-ADM-CNT-006-001 not_found is 404, state_conflict 409 STATE_CONFLICT and reused 409 IDEMPOTENCY_KEY_REUSED (details null, not retryable, no data); create's state_conflict and reused are 409 too", async () => {
    for (const [result, status, code] of [
      ["not_found", 404, "RESOURCE_NOT_FOUND"],
      ["state_conflict", 409, "STATE_CONFLICT"],
      ["reused", 409, "IDEMPOTENCY_KEY_REUSED"],
    ] as const) {
      const r = rigOf();
      r.faqs.setUpdate({ status: result });
      const body = await expectError(
        await r.updateRequest(TARGET, UPDATE_BODY),
        status,
        code,
        result,
      );
      expect(body.error?.retryable, result).toBe(false);
    }
    for (const [result, code] of [
      ["state_conflict", "STATE_CONFLICT"],
      ["reused", "IDEMPOTENCY_KEY_REUSED"],
    ] as const) {
      const r = rigOf();
      r.faqs.setCreate({ status: result });
      await expectError(await r.createRequest(CREATE_BODY), 409, code, `create ${result}`);
    }
  });

  it("TC-API-ADM-CNT-006-001 Stage 3 is consumed by faq_ref after the authorization and before the key: a refused caller consumes nothing; a request without a key consumes one and is 400; after 15 requests the 16th is 429 and reaches no store; a create consumes no resource counter", async () => {
    let kind: RolePrincipalKind = "staff_only";
    const r = rigOf({ principal: () => rolePrincipal(kind) });
    // Past the Stage 2 burst window (10 per 10 s), so that only the resource rule limits.
    const later = () => r.trs.store.advance(1_100);
    for (let i = 0; i < 3; i += 1) {
      later();
      expect((await r.updateRequest(TARGET, UPDATE_BODY, `${KEY}-s${i}`)).status).toBe(403);
    }
    expect(r.stage3Keys()).toEqual([]);
    kind = "admin";
    r.faqs.setUpdate({ status: "not_found" });
    later();
    expect((await r.updateRequest(TARGET, UPDATE_BODY, null)).status).toBe(400);
    expect(r.stage3Keys()).toHaveLength(1);
    for (let i = 0; i < 14; i += 1) {
      later();
      expect((await r.updateRequest(TARGET, UPDATE_BODY, `${KEY}-n${i}`)).status, `${i}`).toBe(404);
    }
    later();
    const limited = await r.updateRequest(TARGET, UPDATE_BODY, `${KEY}-n15`);
    expect(limited.status).toBe(429);
    expect((await bodyOf(limited)).error?.code).toBe("RATE_LIMIT_EXCEEDED");
    expect(limited.headers.get("Retry-After")).not.toBeNull();
    expect(r.faqs.updateCalls).toHaveLength(14);

    const creator = rigOf();
    expect((await creator.createRequest(CREATE_BODY)).status).toBe(201);
    expect(creator.stage3Keys()).toEqual([]);
  });
});

describe("TC-API-ADM-CNT-006-002 unknown, unavailable and unreadable outcomes are 503 or 500, and the store checks the detail it returns against the response schema (API-ADM-CNT-006, API-ADM-CNT-005, API-IDM-004, API-ADM-READ-004, INV-010-10)", () => {
  it("TC-API-ADM-CNT-006-002 unavailable and commit_unknown are 503 DATABASE_TEMPORARY_FAILURE, retryable, with no data, for both Operations", async () => {
    for (const status of ["unavailable", "commit_unknown"] as const) {
      const create = rigOf();
      create.faqs.setCreate({ status });
      const update = rigOf();
      update.faqs.setUpdate({ status });
      for (const res of [
        await create.createRequest(CREATE_BODY),
        await update.updateRequest(TARGET, UPDATE_BODY),
      ]) {
        const body = await expectError(res, 503, "DATABASE_TEMPORARY_FAILURE", status);
        expect(body.error?.retryable, status).toBe(true);
      }
    }
  });

  it("TC-API-ADM-CNT-006-002 internal (two or more Events) of a create and stored_value_invalid of both are 500 INTERNAL_ERROR, retryable false, details null, and no denial is recorded", async () => {
    for (const status of ["internal", "stored_value_invalid"] as const) {
      const r = rigOf();
      r.faqs.setCreate({ status });
      const body = await expectError(
        await r.createRequest(CREATE_BODY),
        500,
        "INTERNAL_ERROR",
        status,
      );
      expect(body.error?.retryable, status).toBe(false);
      expect(r.denials.calls, status).toEqual([]);
    }
    const r = rigOf();
    r.faqs.setUpdate({ status: "stored_value_invalid" });
    const body = await expectError(
      await r.updateRequest(TARGET, UPDATE_BODY),
      500,
      "INTERNAL_ERROR",
      "update",
    );
    expect(body.error?.retryable).toBe(false);
  });

  it("TC-API-ADM-CNT-006-002 a row the response schema refuses that the store returns as success is 500 with no question or answer in the answer", async () => {
    for (const row of [
      detailRow({ published_at: "10000-01-01T00:00:00.000Z" }),
      detailRow({ state: "PUBLISHED" }),
      detailRow({ updated_at: "out-of-range" }),
      detailRow({ sort_order: -1 }),
    ]) {
      const r = rigOf();
      r.faqs.setUpdate({ status: "updated", faq: row });
      const res = await r.updateRequest(TARGET, UPDATE_BODY);
      expect(res.status).toBe(500);
      const text = await res.text();
      expect(text).not.toContain(row.question);
      expect(text).not.toContain(row.answer);
    }
  });

  it("TC-API-ADM-CNT-006-002 the store receives an acceptsDetail that judges the response schema only: true for a valid detail and for values that break only the write rules, false for a broken instant, sort_order or PUBLISHED with no published_at and for any key but the seven", async () => {
    const r = rigOf();
    await r.createRequest(CREATE_BODY);
    await r.updateRequest(TARGET, UPDATE_BODY, OTHER_KEY);
    for (const call of [r.faqs.createCalls[0], r.faqs.updateCalls[0]]) {
      const accepts = call?.acceptsDetail;
      expect(typeof accepts).toBe("function");
      if (!accepts) continue;
      expect(accepts(detailRow())).toBe(true);
      expect(accepts(detailRow({ question: "a".repeat(201) }))).toBe(true);
      expect(accepts(detailRow({ question: "" }))).toBe(true);
      expect(accepts(detailRow({ question: "  padded  ", answer: "line\r\n\tx\u0001" }))).toBe(
        true,
      );
      expect(
        accepts(detailRow({ state: "ARCHIVED", published_at: "10000-01-01T00:00:00.000Z" })),
      ).toBe(false);
      expect(accepts(detailRow({ state: "PUBLISHED", published_at: null }))).toBe(false);
      expect(accepts(detailRow({ updated_at: "0000-01-01T00:00:00.000Z" }))).toBe(false);
      expect(accepts(detailRow({ sort_order: -1 }))).toBe(false);
      for (const extra of [{ row_id: "1" }, { matched: true }])
        expect(accepts({ ...detailRow(), ...extra } as unknown as FaqDetailRecord)).toBe(false);
    }
  });
});

describe("TC-API-ADM-CNT-006-003 an Audit Event that cannot be written is logged once and counted once, and the answer is what the failure already gave (SPEC-160 §36.1, §42, OBS-ALT-035, OBS-MET-001, OBS-AUD-006)", () => {
  const FAILURES = [
    ["temporary", 503, "DATABASE_TEMPORARY_FAILURE", true, "temporary_failure"],
    ["unexpected", 500, "INTERNAL_ERROR", false, "unexpected_error"],
  ] as const;
  const MARKERS = [
    CREATE_BODY.question,
    CREATE_BODY.answer,
    UPDATE_BODY.question,
    TARGET,
    KEY,
    AT,
    GOOD,
    METRIC_FAILURE_MARKER,
  ];
  const run = (
    r: FaqRig,
    operationId: "API-ADM-CNT-005" | "API-ADM-CNT-006",
    failure: "temporary" | "unexpected",
  ) => {
    if (operationId === "API-ADM-CNT-005") {
      r.faqs.setCreate({ status: "audit_write_failed", failure });
      return r.createRequest(CREATE_BODY);
    }
    r.faqs.setUpdate({ status: "audit_write_failed", failure });
    return r.updateRequest(TARGET, UPDATE_BODY);
  };

  for (const operationId of ["API-ADM-CNT-005", "API-ADM-CNT-006"] as const)
    for (const [failure, status, code, retryable, reason] of FAILURES)
      it(`TC-API-ADM-CNT-006-003 ${operationId} ${failure}: ${status} ${code}, one observability.audit.write_failed at ERROR, one metric, the same answer without the metric or with a broken one`, async () => {
        for (const mode of ["metric", "none", "broken"] as const) {
          const metrics = createRecordingAuditWriteFailureMetrics({ throws: mode === "broken" });
          const r = rigOf({ auditWriteFailures: mode === "none" ? null : metrics });
          const res = await run(r, operationId, failure);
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

  it("TC-API-ADM-CNT-006-003 success, NOOP, replay, 404, 409, unavailable and commit_unknown write no Audit failure log and count nothing", async () => {
    const metrics = createRecordingAuditWriteFailureMetrics();
    const r = rigOf({ auditWriteFailures: metrics });
    let n = 0;
    const next = () => {
      r.trs.store.advance(1_100);
      n += 1;
      return `${KEY}-${n}`;
    };
    expect((await r.createRequest(CREATE_BODY, next())).status).toBe(201);
    expect((await r.updateRequest(TARGET, UPDATE_BODY, next())).status).toBe(200);
    for (const status of [
      "reused",
      "state_conflict",
      "unavailable",
      "commit_unknown",
      "stored_value_invalid",
    ] as const) {
      r.faqs.setCreate({ status });
      await r.createRequest(CREATE_BODY, next());
    }
    for (const status of ["unchanged", "replay"] as const) {
      r.faqs.setUpdate({ status, faq: detailRow() });
      await r.updateRequest(TARGET, UPDATE_BODY, next());
    }
    for (const status of [
      "not_found",
      "state_conflict",
      "reused",
      "unavailable",
      "commit_unknown",
    ] as const) {
      r.faqs.setUpdate({ status });
      await r.updateRequest(TARGET, UPDATE_BODY, next());
    }
    expect(auditWriteFailures(r.records)).toEqual([]);
    expect(metrics.calls).toEqual([]);
  });
});
