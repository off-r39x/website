import { assertRouteRegistry } from "@off-r39x/security";
import { describe, expect, it } from "vitest";
import { classifyRequest, LOGGED_ROUTE_TEMPLATES, ROUTES } from "../../apps/api/src/api/routes.ts";
import {
  createRecordingFaqItemStore,
  FAQ_DETAIL_TEMPLATE,
  FAQ_PATH,
  faqRecord,
  faqRig,
  ref,
  rolePrincipal,
} from "../harness/api/faq-rig.ts";

// PR-L2-5b-1 C1 (TC-API-ADM-CNT-003-006, G5): API-ADM-CNT-003 / 004 are registered as self_read (SPEC-110 §56.1,
// API-RLC-001 / 005), do not consume the admin_mutation counter, keep faq_ref out of the rate limit key (API-RLC-005 /
// 007) and out of metric labels (SPEC-160 OBS-COR-011), log the route template as http_route, never the raw path (SPEC-160
// §15), and log no question or answer value (SPEC-110 §46.1 item 10). Synthetic data only.

const QUESTION = "synthetic-faq-question-marker";
const ANSWER = "synthetic-faq-answer-marker";
const FAQ_REF = ref(0xabc1);
const UNKNOWN_REF = ref(0xabc2);

describe("TC-API-ADM-CNT-003-006 the FAQ reads are self_read, spend no admin_mutation counter, keep faq_ref out of rate limit keys and metric labels, log only the route template and no question or answer (API-RLC-001, API-RLC-005, OBS-COR-011, SPEC-110-46.1-10)", () => {
  it("TC-API-ADM-CNT-003-006 (a) each route is registered once, in class self_read with no resource reference, and is a logged template", () => {
    for (const [path, operationId] of [
      [FAQ_PATH, "API-ADM-CNT-003"],
      [FAQ_DETAIL_TEMPLATE, "API-ADM-CNT-004"],
    ] as const) {
      expect(ROUTES.filter((route) => route.operationId === operationId)).toEqual([
        { method: "GET", path, operationId, rateLimitClass: "self_read" },
      ]);
      expect(LOGGED_ROUTE_TEMPLATES).toContain(path);
    }
    expect(classifyRequest("GET", FAQ_PATH)).toEqual({
      classId: "self_read",
      operationId: "API-ADM-CNT-003",
    });
    expect(classifyRequest("GET", `${FAQ_PATH}/${FAQ_REF}`)).toEqual({
      classId: "self_read",
      operationId: "API-ADM-CNT-004",
    });
    // Revised for PR-L2-5b-2 (API-ADM-CNT-006, SPEC-110 §46.1): PATCH on the detail path is now the FAQ update, an
    // admin_mutation (TC-API-ADM-CNT-006-001 owns it); the other methods stay unregistered. This expectation changed by the
    // specification (a new Operation), not by the implementation.
    expect(classifyRequest("PATCH", `${FAQ_PATH}/${FAQ_REF}`)).toEqual({
      classId: "admin_mutation",
      operationId: "API-ADM-CNT-006",
    });
    for (const method of ["POST", "PUT", "DELETE"])
      expect(classifyRequest(method, `${FAQ_PATH}/${FAQ_REF}`), method).toBeUndefined();
    expect(() => assertRouteRegistry(ROUTES)).not.toThrow();
  });

  it("TC-API-ADM-CNT-003-006 (b) reads count in self_read only; no rate limit key or metric label holds faq_ref, http_route is the template and no log line holds question or answer, for 200, 403, 404 and 500", async () => {
    const stored = faqRecord(1, { faq_ref: FAQ_REF, question: QUESTION, answer: ANSWER });
    const ok = faqRig({ store: createRecordingFaqItemStore([stored]) });
    expect((await ok.listFaqs()).status).toBe(200);
    expect((await ok.readFaq(FAQ_REF)).status).toBe(200);
    expect((await ok.readFaq(UNKNOWN_REF)).status).toBe(404);
    const keys = ok.trs.store.keys();
    expect(keys.some((key) => key.includes("self_read"))).toBe(true);
    expect(keys.filter((key) => key.includes("admin_mutation"))).toEqual([]);

    const broken = faqRig({ store: createRecordingFaqItemStore([stored]) });
    broken.faqs.setRead({ kind: "found", faq: { ...stored, sort_order: -1 } });
    expect((await broken.readFaq(FAQ_REF)).status).toBe(500);

    const refused = faqRig({
      store: createRecordingFaqItemStore([stored]),
      principal: () => rolePrincipal("staff_only"),
      denialMode: "temporary",
    });
    expect((await refused.readFaq(FAQ_REF)).status).toBe(403);
    expect(refused.auditWriteFailures.calls).toEqual([
      { operation: "API-ADM-CNT-004", reason: "temporary_failure" },
    ]);

    for (const [rig, completed] of [
      [
        ok,
        [
          [FAQ_PATH, 200],
          [FAQ_DETAIL_TEMPLATE, 200],
          [FAQ_DETAIL_TEMPLATE, 404],
        ],
      ],
      [broken, [[FAQ_DETAIL_TEMPLATE, 500]]],
      [refused, [[FAQ_DETAIL_TEMPLATE, 403]]],
    ] as const) {
      const completions = rig.records.filter(
        (record) => record.event_name === "http.request.completed",
      );
      expect(completions.map((record) => [record.http_route, record.http_status])).toEqual(
        completed,
      );
      for (const rawPath of [`${FAQ_PATH}/${FAQ_REF}`, `${FAQ_PATH}/${UNKNOWN_REF}`])
        expect(JSON.stringify(completions)).not.toContain(rawPath);
      const logged = rig.lines.join("\n");
      for (const value of [QUESTION, ANSWER]) expect(logged).not.toContain(value);
      for (const value of [FAQ_REF, UNKNOWN_REF]) {
        expect(rig.trs.store.keys().join("\n")).not.toContain(value);
        expect(JSON.stringify(rig.auditWriteFailures.calls)).not.toContain(value);
      }
    }
  });
});
