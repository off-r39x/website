import { type AppType, createAdminAnnouncementsRpc } from "@off-r39x/api-contract";
import { assertRouteRegistry } from "@off-r39x/security";
import type { Env, MiddlewareHandler } from "hono";
import { hc, type InferRequestType } from "hono/client";
import { describe, expect, expectTypeOf, it } from "vitest";
import { classifyRequest, LOGGED_ROUTE_TEMPLATES, ROUTES } from "../../apps/api/src/api/routes.ts";

// PR-L2-5c-3 C1a (TC-API-ADM-CNT-013-001 and TC-API-ADM-CNT-013-002, G1): the route registry entries and the RPC builder of
// the three Announcement publication commands, API-ADM-CNT-013 (publish), API-ADM-CNT-014 (archive) and API-ADM-CNT-016
// (restore-draft), SPEC-110 §46, §46.1 item 1, §56.1, DEV-API-002, SEC-API-012. Written before they exist, so the cases fail
// until PR-L2-5c-3 C4; the AppType lines of 013-002 also fail `pnpm typecheck` until then. Synthetic values only; no clock,
// network or database.

const LIST = "/api/v1/admin/announcements";
const DETAIL = `${LIST}/:announcement_ref`;
const ANNOUNCEMENT_REF = "00000000-0000-4000-8000-000000000c01";
const COMMANDS = [
  ["publish", "API-ADM-CNT-013"],
  ["archive", "API-ADM-CNT-014"],
  ["restore-draft", "API-ADM-CNT-016"],
] as const;

describe("TC-API-ADM-CNT-013-001 the route registry holds the three Announcement publication commands (API-ADM-CNT-013, API-ADM-CNT-014, API-ADM-CNT-016, API-RLC-007, SPEC-110 §56.1, DEV-RLM-005)", () => {
  it.each(COMMANDS)(
    "TC-API-ADM-CNT-013-001 POST …/:announcement_ref/%s is %s in admin_mutation with announcement_ref, registered once, classified and logged by its template",
    (command, operationId) => {
      expect(ROUTES.filter((route) => route.operationId === operationId)).toEqual([
        {
          method: "POST",
          path: `${DETAIL}/${command}`,
          operationId,
          rateLimitClass: "admin_mutation",
          resourceReferences: ["announcement_ref"],
        },
      ]);
      const path = `${LIST}/${ANNOUNCEMENT_REF}/${command}`;
      expect(classifyRequest("POST", path)).toEqual({ classId: "admin_mutation", operationId });
      expect(classifyRequest("POST", `${path}/`)).toBeUndefined();
      expect(LOGGED_ROUTE_TEMPLATES.has(`${DETAIL}/${command}`)).toBe(true);
    },
  );

  it("TC-API-ADM-CNT-013-001 assertRouteRegistry accepts ROUTES and no Announcement path has a DELETE or a PUT", () => {
    expect(() => assertRouteRegistry(ROUTES)).not.toThrow();
    const announcements = ROUTES.filter((route) => route.path.startsWith(LIST));
    expect(announcements.filter((route) => ["DELETE", "PUT"].includes(route.method))).toEqual([]);
    for (const method of ["DELETE", "PUT"])
      for (const path of [
        LIST,
        `${LIST}/${ANNOUNCEMENT_REF}`,
        ...COMMANDS.map(([command]) => `${LIST}/${ANNOUNCEMENT_REF}/${command}`),
      ])
        expect(classifyRequest(method, path), `${method} ${path}`).toBeUndefined();
  });
});

describe("TC-API-ADM-CNT-013-002 the RPC builder registers the three command POSTs and AppType carries them (DEV-API-002, SEC-API-012, SPEC-110 §46.1 item 1)", () => {
  it("TC-API-ADM-CNT-013-002 createAdminAnnouncementsRpc registers GET twice, POST on the collection, PATCH and the three command POSTs, and no DELETE or PUT", () => {
    const pass: MiddlewareHandler = async (_c, next) => {
      await next();
    };
    const never = async (): Promise<never> => {
      throw new Error("not called");
    };
    const command = { guard: pass, body: pass, param: pass, admission: pass, command: never };
    const app = createAdminAnnouncementsRpc<Env>({
      requestId: () => "synthetic-request-id",
      list: { guard: pass, query: pass, load: never },
      detail: { guard: pass, load: never },
      create: { guard: pass, body: pass, admission: pass, create: never },
      update: { guard: pass, body: pass, param: pass, admission: pass, update: never },
      publish: command,
      archive: command,
      restoreDraft: command,
    } as unknown as Parameters<typeof createAdminAnnouncementsRpc<Env>>[0]);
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

  it("TC-API-ADM-CNT-013-002 AppType has the three command $post clients, each with the body { expected_updated_at: string }", () => {
    // The compile-time assertions are no-ops under vitest; `pnpm typecheck` judges them.
    const client = hc<AppType>("http://api.example.test");
    const one = client.api.v1.admin.announcements[":announcement_ref"];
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
