// PR-L2-5b-3 (TC-API-ADM-CNT-007-201 and 007-202, G5): what the three FAQ publication commands (API-ADM-CNT-007 publish, 008
// archive, 015 restore-draft, POST /api/v1/admin/faqs/{faq_ref}/{command}) accept and show, SPEC-110 §46, §46.1, §54,
// SPEC-140 SEC-API-012, SEC-AZ-009, SPEC-160 §36.3 / OBS-AUD-006, on createApp with a stub Principal source, a recording FAQ
// store and the in-memory rate limit (no database: this file also runs in the unit security project). The unchanged row on a
// real PostgreSQL is proved in tests/db/l2-5b3-admin-faq-publication-api.test.ts (007-101 and 007-106). Written before the
// routes exist. Synthetic data only.
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  createRecordingFaqItemStore,
  FAQ_PUBLICATION_COMMAND_CASES,
  type FaqDetailRecord,
  type FaqRig,
  type FaqRigOptions,
  faqDetailPath,
  faqPublicationPath,
  faqRecord,
  faqRig,
  KEY,
  mutationHeaders,
  ref,
  rolePrincipal,
} from "../harness/api/faq-rig.ts";

const AT = "2026-12-02T00:00:01.456Z";
const TARGET = ref(0xa01);
const BODY = { expected_updated_at: AT };
const SECRET_QUESTION = "synthetic-secret-question";
const SECRET_ANSWER = "synthetic-secret-answer";

const detailRow = (overrides: Partial<FaqDetailRecord> = {}): FaqDetailRecord =>
  faqRecord(1, {
    faq_ref: TARGET,
    question: SECRET_QUESTION,
    answer: SECRET_ANSWER,
    ...overrides,
  });
const rigOf = (options: FaqRigOptions = {}) =>
  faqRig({ store: createRecordingFaqItemStore([detailRow()]), ...options });

const errorOf = async (res: Response) =>
  ((await res.json()) as { error: { code: string; details: unknown } }).error;
const untouched = (r: FaqRig, label: string) => {
  expect(r.faqs.publicationCalls, label).toEqual([]);
  expect(r.faqs.createCalls, label).toEqual([]);
  expect(r.faqs.updateCalls, label).toEqual([]);
  expect(r.stage3Keys(), label).toEqual([]);
};

describe("TC-API-ADM-CNT-007-201 the commands take expected_updated_at only, and no path deletes or goes from ARCHIVED to PUBLISHED directly (SEC-API-012, DB-FK-004, SPEC-110 §46.1 の1, §54)", () => {
  it("TC-API-ADM-CNT-007-201 state, target_state, published_at, updated_at, event_id, faq_ref, sort_order, question and answer in a command body are 400 VALIDATION_FAILED; nothing is reached", async () => {
    for (const { command } of FAQ_PUBLICATION_COMMAND_CASES)
      for (const [field, value] of [
        ["state", "PUBLISHED"],
        ["target_state", "PUBLISHED"],
        ["published_at", AT],
        ["updated_at", AT],
        ["event_id", "1"],
        ["faq_ref", ref(0xa02)],
        ["sort_order", 1],
        ["question", "synthetic-question"],
        ["answer", "synthetic-answer"],
      ] as const) {
        const r = rigOf();
        const label = `${command} ${field}`;
        const res = await r.publicationRequest(command, TARGET, { ...BODY, [field]: value });
        expect(res.status, label).toBe(400);
        expect(await errorOf(res), label).toMatchObject({
          code: "VALIDATION_FAILED",
          details: null,
        });
        untouched(r, label);
      }
  });

  it("TC-API-ADM-CNT-007-201 DELETE and PUT on the FAQ and command paths, and PATCH on a command path, are 405 METHOD_NOT_ALLOWED and reach nothing", async () => {
    const paths: [string, string[]][] = [
      [faqDetailPath(TARGET), ["DELETE", "PUT"]],
      ...FAQ_PUBLICATION_COMMAND_CASES.map(({ command }): [string, string[]] => [
        faqPublicationPath(command, TARGET),
        ["DELETE", "PUT", "PATCH"],
      ]),
    ];
    for (const [path, methods] of paths)
      for (const method of methods) {
        const r = rigOf();
        const label = `${method} ${path}`;
        const res = await r.send(path, {
          method,
          headers: mutationHeaders(KEY),
          body: JSON.stringify(BODY),
        });
        expect(res.status, label).toBe(405);
        expect((await errorOf(res)).code, label).toBe("METHOD_NOT_ALLOWED");
        untouched(r, label);
      }
  });

  it("TC-API-ADM-CNT-007-201 there is no path that publishes an ARCHIVED FAQ directly, and the repository holds no DELETE statement", async () => {
    for (const name of ["unarchive", "republish", "restore", "restore-published", "delete"]) {
      const r = rigOf();
      const res = await r.send(`${faqDetailPath(TARGET)}/${name}`, {
        method: "POST",
        headers: mutationHeaders(KEY),
        body: JSON.stringify(BODY),
      });
      expect(res.status, name).toBe(404);
      untouched(r, name);
    }
    const source = await readFile(
      new URL("../../packages/db/src/transactions/faq-items.ts", import.meta.url),
      "utf8",
    );
    expect(source).not.toMatch(/\bDELETE\s+FROM\b/i);
    // The statements above are only meaningful once the commands are mounted.
    const mounted = rigOf();
    expect((await mounted.publicationRequest("publish", TARGET, BODY)).status).toBe(200);
  });
});

describe("TC-API-ADM-CNT-007-202 the Role is judged on every request, and no refusal or log shows a value of the row or the request (INV-010-08, SEC-AZ-009, SPEC-160 §36.3, SPEC-110 §46.1 の10, OBS-AUD-006)", () => {
  it("TC-API-ADM-CNT-007-202 the same token is 200 while its Principal is an Administrator and 403 on the next request after the Role is gone; the store is called once", async () => {
    for (const { command } of FAQ_PUBLICATION_COMMAND_CASES) {
      let kind: "admin" | "no_role" = "admin";
      const r = rigOf({ principal: () => rolePrincipal(kind) });
      expect((await r.publicationRequest(command, TARGET, BODY, `${KEY}-1`)).status, command).toBe(
        200,
      );
      kind = "no_role";
      const res = await r.publicationRequest(command, TARGET, BODY, `${KEY}-2`);
      expect(res.status, command).toBe(403);
      expect(r.faqs.publicationCalls, command).toHaveLength(1);
    }
  });

  it("TC-API-ADM-CNT-007-202 the answers 403, 404, 409 and 500 hold no question, answer, expected_updated_at, Idempotency-Key or reference, and the Application Log no question, answer, expected_updated_at or key; 404 and 409 record no denial", async () => {
    // The log's faq_ref is not asserted (the decision of the user, 2026-12-30, O-2 of the plan).
    const logged = [SECRET_QUESTION, SECRET_ANSWER, AT, KEY];
    for (const { command } of FAQ_PUBLICATION_COMMAND_CASES) {
      const outcomes = [
        ["403", () => rigOf({ principal: () => rolePrincipal("staff_only") }), 403],
        ["404", () => rigOf(), 404],
        ["409", () => rigOf(), 409],
        ["500", () => rigOf(), 500],
      ] as const;
      for (const [name, rig, status] of outcomes) {
        const r = rig();
        if (name === "404") r.faqs.setPublication({ status: "not_found" });
        if (name === "409") r.faqs.setPublication({ status: "state_conflict" });
        if (name === "500")
          r.faqs.setPublication({
            status: "transitioned",
            faq: detailRow({ updated_at: "out-of-range" }),
          });
        const label = `${command} ${name}`;
        const res = await r.publicationRequest(command, TARGET, BODY);
        expect(res.status, label).toBe(status);
        const text = await res.text();
        for (const value of [...logged, TARGET])
          expect(text, `${label} ${value}`).not.toContain(value);
        for (const value of logged)
          expect(r.lines.join("\n"), `${label} ${value}`).not.toContain(value);
        if (name !== "403") expect(r.denials.calls, label).toEqual([]);
      }
    }
  });
});
