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
// API-RLC-001 / 005), do not consume the admin_mutation counter, and put neither faq_ref nor the question or answer into a
// log or a metric label (SPEC-160 OBS-COR-011). Written before the routes exist. Synthetic data only.

const QUESTION = "synthetic-faq-question-marker";
const ANSWER = "synthetic-faq-answer-marker";
const FAQ_REF = ref(0xabc1);

describe("TC-API-ADM-CNT-003-006 the FAQ reads are self_read, spend no admin_mutation counter and leak no FAQ value into logs or metric labels (API-RLC-001, API-RLC-005, OBS-COR-011)", () => {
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
    for (const method of ["POST", "PUT", "PATCH", "DELETE"])
      expect(classifyRequest(method, `${FAQ_PATH}/${FAQ_REF}`), method).toBeUndefined();
    expect(() => assertRouteRegistry(ROUTES)).not.toThrow();
  });

  it("TC-API-ADM-CNT-003-006 (b) reads count in self_read only, and no log line or metric label holds faq_ref, question or answer, for 200, 403, 404 and 500", async () => {
    const stored = faqRecord(1, { faq_ref: FAQ_REF, question: QUESTION, answer: ANSWER });
    const ok = faqRig({ store: createRecordingFaqItemStore([stored]) });
    expect((await ok.listFaqs()).status).toBe(200);
    expect((await ok.readFaq(FAQ_REF)).status).toBe(200);
    expect((await ok.readFaq(ref(0xabc2))).status).toBe(404);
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

    for (const rig of [ok, broken, refused]) {
      const logged = rig.lines.join("\n");
      expect(logged).toContain("API-ADM-CNT-004");
      for (const value of [FAQ_REF, QUESTION, ANSWER]) expect(logged).not.toContain(value);
    }
  });
});
