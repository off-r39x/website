import type {
  AppType,
  adminFaqDetailSchema,
  adminFaqListResponseSchema,
} from "@off-r39x/api-contract";
import * as contract from "@off-r39x/api-contract";
import { hc, type InferRequestType, type InferResponseType } from "hono/client";
import { describe, expect, expectTypeOf, it } from "vitest";
import type { z } from "zod";
import { createApp } from "../../apps/api/src/api/app.ts";

// PR-L2-5b-1 C1 (TC-API-ADM-CNT-003-002, G1): the Browser RPC types of API-ADM-CNT-003 / 004 (SPEC-110 §15 / §46,
// API-ADM-READ-001, DEV-API-002). The types are checked by `pnpm typecheck` of the tests workspace (vitest treats
// expectTypeOf as a no-op); the run-time case pins the builder export and the two mounted paths. The client is never
// called, so there is no network access.
// Revised for PR-L2-5b-2 (API-ADM-CNT-005 / 006, SPEC-110 §46): the same builder also mounts POST /api/v1/admin/faqs and
// PATCH /api/v1/admin/faqs/:faq_ref (their types: tests/unit/l2-5b2-faq-mutation.test.ts). The expectation changed by the
// specification (new Operations), not by the implementation.
// Revised for PR-L2-5b-3 (API-ADM-CNT-007 / 008 / 015, SPEC-110 §46): the builder also mounts POST
// /api/v1/admin/faqs/:faq_ref/publish, /archive and /restore-draft (their types:
// tests/unit/l2-5b3-faq-publication.test.ts). The expectation changed by the specification (new Operations), not by the
// implementation.

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

// Never invoked.
function typeOnly(): void {
  const client = hc<AppType>("http://api.example.test");
  const faqs = client.api.v1.admin.faqs;

  expectTypeOf(faqs.$get).toBeFunction();
  expectTypeOf(faqs[":faq_ref"].$get).toBeFunction();

  const list: Same<
    InferResponseType<typeof faqs.$get, 200>,
    { data: z.infer<typeof adminFaqListResponseSchema>; meta: { request_id: string } }
  > = true;
  const one: Same<
    InferResponseType<(typeof faqs)[":faq_ref"]["$get"], 200>,
    { data: z.infer<typeof adminFaqDetailSchema>; meta: { request_id: string } }
  > = true;

  // The query is the three allowlisted names; the path value is required.
  expectTypeOf<keyof NonNullable<InferRequestType<typeof faqs.$get>["query"]>>().toEqualTypeOf<
    "state" | "limit" | "cursor"
  >();
  expectTypeOf<InferRequestType<(typeof faqs)[":faq_ref"]["$get"]>>().toEqualTypeOf<{
    param: { faq_ref: string };
  }>();
  void [list, one];
}

describe("TC-API-ADM-CNT-003-002 the FAQ list and detail are Browser RPC routes of AppType (API-ADM-READ-001, DEV-API-002)", () => {
  it("TC-API-ADM-CNT-003-002 the builder is exported and every app mounts GET and POST on the list path, GET and PATCH on the detail path and POST on the three command paths, and no other method under /api/v1/admin/faqs", () => {
    expect(typeof typeOnly).toBe("function");
    expect(typeof (contract as unknown as Record<string, unknown>).createAdminFaqsRpc).toBe(
      "function",
    );
    const app = createApp({ webOrigin: "https://web.example.test", ready: async () => true });
    const mounted = app.routes
      .filter(({ path }) => path.startsWith("/api/v1/admin/faqs"))
      .map(({ method, path }) => `${method} ${path}`);
    expect([...new Set(mounted)].sort()).toEqual([
      "GET /api/v1/admin/faqs",
      "GET /api/v1/admin/faqs/:faq_ref",
      "PATCH /api/v1/admin/faqs/:faq_ref",
      "POST /api/v1/admin/faqs",
      "POST /api/v1/admin/faqs/:faq_ref/archive",
      "POST /api/v1/admin/faqs/:faq_ref/publish",
      "POST /api/v1/admin/faqs/:faq_ref/restore-draft",
    ]);
  });
});
