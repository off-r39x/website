import { type AppType, createAdminFaqsRpc } from "@off-r39x/api-contract";
import { assertRouteRegistry } from "@off-r39x/security";
import type { Env, MiddlewareHandler } from "hono";
import { hc, type InferRequestType } from "hono/client";
import { describe, expect, expectTypeOf, it } from "vitest";
import { classifyRequest, LOGGED_ROUTE_TEMPLATES, ROUTES } from "../../apps/api/src/api/routes.ts";

// PR-L2-5b-3 (TC-API-ADM-CNT-007-001 and TC-API-ADM-CNT-007-002, G1): the route registry entries and the RPC builder of the
// three FAQ publication commands, API-ADM-CNT-007 (publish), API-ADM-CNT-008 (archive) and API-ADM-CNT-015 (restore-draft),
// SPEC-110 §46, §46.1 item 1, §56.1, DEV-API-002, SEC-API-012. Written before they exist, so the cases fail until the
// implementation; the AppType lines of 007-002 also fail `pnpm typecheck` until then. Synthetic values only; no clock,
// network or database.

const LIST = "/api/v1/admin/faqs";
const DETAIL = `${LIST}/:faq_ref`;
const FAQ_REF = "00000000-0000-4000-8000-000000000a01";
const COMMANDS = [
  ["publish", "API-ADM-CNT-007"],
  ["archive", "API-ADM-CNT-008"],
  ["restore-draft", "API-ADM-CNT-015"],
] as const;

describe("TC-API-ADM-CNT-007-001 the route registry holds the three FAQ publication commands (API-ADM-CNT-007, API-ADM-CNT-008, API-ADM-CNT-015, API-RLC-007, SPEC-110 §56.1, DEV-RLM-005)", () => {
  it.each(COMMANDS)(
    "TC-API-ADM-CNT-007-001 POST …/:faq_ref/%s is %s in admin_mutation with faq_ref, registered once, classified and logged by its template",
    (command, operationId) => {
      expect(ROUTES.filter((route) => route.operationId === operationId)).toEqual([
        {
          method: "POST",
          path: `${DETAIL}/${command}`,
          operationId,
          rateLimitClass: "admin_mutation",
          resourceReferences: ["faq_ref"],
        },
      ]);
      const path = `${LIST}/${FAQ_REF}/${command}`;
      expect(classifyRequest("POST", path)).toEqual({ classId: "admin_mutation", operationId });
      expect(classifyRequest("POST", `${path}/`)).toBeUndefined();
      expect(LOGGED_ROUTE_TEMPLATES.has(`${DETAIL}/${command}`)).toBe(true);
    },
  );

  it("TC-API-ADM-CNT-007-001 assertRouteRegistry accepts ROUTES and no FAQ path has a DELETE or a PUT", () => {
    expect(() => assertRouteRegistry(ROUTES)).not.toThrow();
    const faqs = ROUTES.filter((route) => route.path.startsWith(LIST));
    expect(faqs.filter((route) => ["DELETE", "PUT"].includes(route.method))).toEqual([]);
    for (const method of ["DELETE", "PUT"])
      for (const path of [
        LIST,
        `${LIST}/${FAQ_REF}`,
        ...COMMANDS.map(([command]) => `${LIST}/${FAQ_REF}/${command}`),
      ])
        expect(classifyRequest(method, path), `${method} ${path}`).toBeUndefined();
  });
});

describe("TC-API-ADM-CNT-007-002 the RPC builder registers the three command POSTs and AppType carries them (DEV-API-002, SEC-API-012, SPEC-110 §46.1 item 1)", () => {
  it("TC-API-ADM-CNT-007-002 createAdminFaqsRpc registers GET twice, POST on the collection, PATCH and the three command POSTs, and no DELETE or PUT", () => {
    const pass: MiddlewareHandler = async (_c, next) => {
      await next();
    };
    const never = async (): Promise<never> => {
      throw new Error("not called");
    };
    const command = { guard: pass, body: pass, param: pass, admission: pass, command: never };
    const app = createAdminFaqsRpc<Env>({
      requestId: () => "synthetic-request-id",
      list: { guard: pass, query: pass, load: never },
      detail: { guard: pass, load: never },
      create: { guard: pass, body: pass, admission: pass, create: never },
      update: { guard: pass, body: pass, param: pass, admission: pass, update: never },
      publish: command,
      archive: command,
      restoreDraft: command,
    } as unknown as Parameters<typeof createAdminFaqsRpc<Env>>[0]);
    const registered = [...new Set(app.routes.map((route) => `${route.method} ${route.path}`))];
    expect(registered.sort()).toEqual(
      [
        `GET ${LIST}`,
        `GET ${DETAIL}`,
        `POST ${LIST}`,
        `PATCH ${DETAIL}`,
        ...COMMANDS.map(([name]) => `POST ${DETAIL}/${name}`),
      ].sort(),
    );
  });

  it("TC-API-ADM-CNT-007-002 AppType has the three command $post clients, each with the body { expected_updated_at: string }", () => {
    // The compile-time assertions are no-ops under vitest; `pnpm typecheck` judges them.
    const client = hc<AppType>("http://api.example.test");
    const one = client.api.v1.admin.faqs[":faq_ref"];
    expectTypeOf(one.publish.$post).toBeFunction();
    expectTypeOf(one.archive.$post).toBeFunction();
    expectTypeOf(one["restore-draft"].$post).toBeFunction();
    type Body = { expected_updated_at: string };
    expectTypeOf<InferRequestType<typeof one.publish.$post>["json"]>().toEqualTypeOf<Body>();
    expectTypeOf<InferRequestType<typeof one.archive.$post>["json"]>().toEqualTypeOf<Body>();
    expectTypeOf<
      InferRequestType<(typeof one)["restore-draft"]["$post"]>["json"]
    >().toEqualTypeOf<Body>();
  });
});
