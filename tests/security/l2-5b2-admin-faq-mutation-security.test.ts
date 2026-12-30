// PR-L2-5b-2 C1 (TC-API-ADM-CNT-006-201 and 006-202, G5): what the two FAQ mutations (API-ADM-CNT-005, POST
// /api/v1/admin/faqs, and API-ADM-CNT-006, PATCH .../{faq_ref}) accept and show, SPEC-110 §46, §46.1, §54, SPEC-140
// SEC-API-012, SEC-WEB-017 / 018, SPEC-160 OBS-AUD-006, on createApp with a stub Principal source, a recording FAQ store and
// the in-memory rate limit (no database: this file also runs in the unit security project). The same cases against a real
// PostgreSQL (the stored row and the Audit Event) are in tests/db/l2-5b2-admin-faq-mutation-api.test.ts under the same Test
// Case IDs. Synthetic data only.

import { describe, expect, it } from "vitest";
import {
  createRecordingFaqItemStore,
  DETAIL_KEYS,
  faqRig,
  KEY,
  ref,
} from "../harness/api/faq-rig.ts";

const AT = "2026-12-02T00:00:01.456Z";
const TARGET = ref(0xa01);
const MARKUP = [
  '<script>alert("synthetic")</script>',
  "<img src=x onerror=alert(1)>",
  "[synthetic link](https://example.com/a)",
  "**bold** &amp; {{template}} <%= interpolation %>",
];
const QUESTION = "<b>synthetic-markup-question</b> & more";
const ANSWER = MARKUP.join("\n");

describe("TC-API-ADM-CNT-006-201 markup and Markdown are stored and returned as the same JSON strings, and no question or answer reaches a log (SEC-WEB-017, SEC-WEB-018, OBS-AUD-006)", () => {
  it("TC-API-ADM-CNT-006-201 a create and an update hand the store the text unchanged, answer it as a JSON string and log no part of it", async () => {
    const store = createRecordingFaqItemStore();
    const r = faqRig({ store });
    const created = await r.createRequest({ question: QUESTION, answer: ANSWER });
    expect(created.status).toBe(201);
    expect(created.headers.get("Content-Type")).toContain("application/json");
    const data = ((await created.json()) as { data: Record<string, unknown> }).data;
    expect(data).toMatchObject({ question: QUESTION, answer: ANSWER });
    expect(store.createCalls[0]).toMatchObject({ question: QUESTION, answer: ANSWER });

    const updated = await r.updateRequest(
      TARGET,
      { question: QUESTION, answer: ANSWER, expected_updated_at: AT },
      `${KEY}-update`,
    );
    expect(updated.status).toBe(200);
    expect(((await updated.json()) as { data: unknown }).data).toMatchObject({
      question: QUESTION,
      answer: ANSWER,
    });
    expect(store.updateCalls[0]?.changes).toEqual({ question: QUESTION, answer: ANSWER });

    const logged = JSON.stringify(r.records);
    for (const value of [QUESTION, ...MARKUP, "synthetic-markup-question"])
      expect(logged, value).not.toContain(value);
  });

  it("TC-API-ADM-CNT-006-201 a failed create or update answers without the question and the answer it was sent", async () => {
    for (const status of ["stored_value_invalid", "unavailable"] as const) {
      const r = faqRig();
      r.faqs.setCreate({ status });
      r.faqs.setUpdate({ status });
      for (const res of [
        await r.createRequest({ question: QUESTION, answer: ANSWER }),
        await r.updateRequest(TARGET, {
          question: QUESTION,
          answer: ANSWER,
          expected_updated_at: AT,
        }),
      ]) {
        expect(res.status, status).toBeGreaterThanOrEqual(500);
        const text = await res.text();
        for (const value of [QUESTION, ...MARKUP]) expect(text, status).not.toContain(value);
      }
      const logged = JSON.stringify(r.records);
      for (const value of [QUESTION, ...MARKUP]) expect(logged, status).not.toContain(value);
    }
  });
});

describe("TC-API-ADM-CNT-006-202 a field the administrator may not set is refused and nothing reaches the store (SEC-API-012, SPEC-110 §46.1 item 7)", () => {
  const FORBIDDEN: [string, unknown][] = [
    ["state", "PUBLISHED"],
    ["published_at", AT],
    ["event_id", "1"],
    ["faq_ref", ref(0xa02)],
    ["updated_at", AT],
    ["created_at", AT],
    ["id", 1],
  ];

  it("TC-API-ADM-CNT-006-202 state, published_at, event_id and the other server fields are 400 VALIDATION_FAILED in a create and in an update (sort_order in a create too); the store is not called and no Stage 3 counter is written", async () => {
    for (const [field, value] of FORBIDDEN) {
      const r = faqRig();
      for (const res of [
        await r.createRequest({
          question: "synthetic-question",
          answer: "synthetic-answer",
          [field]: value,
        }),
        await r.updateRequest(TARGET, {
          question: "synthetic-question",
          expected_updated_at: AT,
          [field]: value,
        }),
      ]) {
        expect(res.status, field).toBe(400);
        const body = (await res.json()) as { error: Record<string, unknown>; data?: unknown };
        expect(body.error, field).toMatchObject({ code: "VALIDATION_FAILED", details: null });
        expect(body, field).not.toHaveProperty("data");
      }
      expect(r.faqs.createCalls, field).toEqual([]);
      expect(r.faqs.updateCalls, field).toEqual([]);
      expect(r.stage3Keys(), field).toEqual([]);
    }
    const r = faqRig();
    const res = await r.createRequest({
      question: "synthetic-question",
      answer: "synthetic-answer",
      sort_order: 1,
    });
    expect(res.status).toBe(400);
    expect(r.faqs.createCalls).toEqual([]);
  });

  it("TC-API-ADM-CNT-006-202 the answer of a success has the seven keys only, never a server identifier", async () => {
    const r = faqRig();
    const res = await r.updateRequest(TARGET, {
      question: "synthetic-question",
      expected_updated_at: AT,
    });
    expect(res.status).toBe(200);
    const data = ((await res.json()) as { data: Record<string, unknown> }).data;
    expect(Object.keys(data).sort()).toEqual(DETAIL_KEYS);
  });
});
