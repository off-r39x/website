import type { RouteRegistration } from "@off-r39x/security";
import { describe, expect, it } from "vitest";
import {
  createRouteClassifier,
  createStateChangingPathMatcher,
  releaseRouteRegistry,
} from "../../apps/api/src/api/routes.ts";
import {
  bearer,
  errorOf,
  type OwnerOrderRig,
  ownerOrderRig,
  WEB,
} from "../harness/api/owner-order-detail.ts";
import { syntheticPurchaseStart } from "../harness/api/purchase-start-rig.ts";

// PR #151 review C6 (TC-SEC-API-022-003, G5, critical): the scope of the /api/v1/* Origin / Fetch Metadata check
// (SPEC-140 §29.2: it applies to state-changing requests; SEC-API-004 / 005 / 022 / 029, SEC-ABU-018; SPEC-110 §21: a known
// path with an unsupported method is 405 with Allow and a path no route matches is 404, whatever the Origin). The decision
// is per path of the release's route registry (plan D-13 / D-14): a path on which the release registers no state-changing
// Operation (GET and HEAD only, a read that takes POST (API-PUR-ELG-001), or no registration at all) is answered by the
// not-found handler (405 / 404) even with no Origin; a path with a state-changing registration (any method but GET and
// HEAD, and not API-PUR-ELG-001) still needs the matching Origin, for every method including the ones it does not register;
// an Origin that is present and different is 403 on every path. Written before `createStateChangingPathMatcher` exists, so
// the unit cases fail until PR #151 C8. Synthetic data only.

const EVIL = "https://evil.example.com";
const UUID = "00000000-0000-4000-8000-000000000abc";
const MISSING = "/api/v1/missing";
const JSON_HEADERS = { "Content-Type": "application/json" };
const FAIL_CLOSED = "security.fail_closed.triggered";
const WRITES = ["POST", "PUT", "PATCH", "DELETE"] as const;
const READ_ONLY_POST_OPERATION = "API-PUR-ELG-001";

const CATALOG: { label: string; options: { entryPurchase: boolean; cartPurchase: boolean } }[] = [
  { label: "base", options: { entryPurchase: false, cartPurchase: false } },
  { label: "entry", options: { entryPurchase: true, cartPurchase: false } },
  { label: "cart", options: { entryPurchase: false, cartPurchase: true } },
  { label: "entry+cart", options: { entryPurchase: true, cartPurchase: true } },
];

/** An independent oracle of the plan's rule (it does not use the code under test). */
const concrete = (template: string) =>
  template
    .split("/")
    .map((segment) => (segment.startsWith(":") ? UUID : segment))
    .join("/");
const matchesTemplate = (template: string, path: string) => {
  const a = template.split("/");
  const b = path.split("/");
  return (
    a.length === b.length && a.every((segment, i) => segment.startsWith(":") || segment === b[i])
  );
};
const registrationsOn = (registry: readonly RouteRegistration[], path: string) =>
  registry.filter((route) => matchesTemplate(route.path, path));
const isStateChanging = (route: RouteRegistration) =>
  // HEAD is never a registered method (RouteRegistration["method"] has no HEAD); it is served by GET.
  route.method !== "GET" && route.operationId !== READ_ONLY_POST_OPERATION;
const expectStateChanging = (registry: readonly RouteRegistration[], path: string) =>
  registrationsOn(registry, path).some(isStateChanging);
const allowOf = (registry: readonly RouteRegistration[], path: string) => {
  const methods = new Set<string>(registrationsOn(registry, path).map((route) => route.method));
  if (methods.has("GET") && !path.startsWith("/auth/")) methods.add("HEAD");
  return [...methods].sort().join(", ");
};

const failClosed = (rig: OwnerOrderRig) =>
  rig.records.filter((record) => record.event_name === FAIL_CLOSED);
const originEvents = (rig: OwnerOrderRig) =>
  failClosed(rig).filter((record) => record.control_category === "request_origin");

const rigFor = (withPurchaseStart: boolean) => {
  const purchaseStart = syntheticPurchaseStart();
  const rig = ownerOrderRig(withPurchaseStart ? { dependencies: { purchaseStart } } : {});
  return { rig, purchaseStart };
};
const send = (
  rig: OwnerOrderRig,
  method: string,
  path: string,
  extra: Record<string, string> = {},
) =>
  rig.send(path, {
    method,
    headers: { ...bearer, ...JSON_HEADERS, ...extra },
    ...(method === "DELETE" ? {} : { body: "{}" }),
  });

/** The Stage 1 store calls (mode and rules) a request makes. */
async function stage1Of(rig: OwnerOrderRig, request: () => Promise<Response>) {
  const seen: string[] = [];
  const evaluate = rig.trs.store.evaluate.bind(rig.trs.store);
  rig.trs.store.evaluate = async (mode, rules, id) => {
    seen.push(JSON.stringify({ mode, rules }));
    return evaluate(mode, rules, id);
  };
  const res = await request();
  return { seen, res };
}

describe("TC-SEC-API-022-003 (a) createStateChangingPathMatcher is true exactly for a path with a state-changing registration (SEC-API-004, SEC-API-029, D-13, D-14)", () => {
  for (const { label, options } of CATALOG)
    it(`TC-SEC-API-022-003 (a) registry ${label}: every registered path is decided by its own registrations, GET / HEAD and API-PUR-ELG-001 do not count`, () => {
      const registry = releaseRouteRegistry(options);
      const matcher = createStateChangingPathMatcher(registry);
      const paths = [...new Set(registry.map((route) => concrete(route.path)))];
      expect(paths.length).toBeGreaterThan(15);
      for (const path of paths)
        expect(matcher(path), `${label} ${path}`).toBe(expectStateChanging(registry, path));
    });

  it("TC-SEC-API-022-003 (a) the examples: GET-only paths, the read POST, unregistered and trailing-slash paths are false; the profile and the provision paths are true; the purchase paths follow the registry", () => {
    for (const { label, options } of CATALOG) {
      const registry = releaseRouteRegistry(options);
      const matcher = createStateChangingPathMatcher(registry);
      for (const path of [
        "/api/v1/self/orders",
        `/api/v1/self/orders/${UUID}`,
        "/api/v1/self/principal",
        "/api/v1/public/event",
        `/api/v1/public/goods/${UUID}`,
        "/api/v1/self/purchases/eligibility",
        "/api/v1/webhooks/stripe",
        MISSING,
        "/api/v1/self/profile/",
        "/api/v1/self/orders/",
      ])
        expect(matcher(path), `${label} ${path}`).toBe(false);
      for (const path of ["/api/v1/self/profile", "/api/v1/self/profile/provision"])
        expect(matcher(path), `${label} ${path}`).toBe(true);
      expect(matcher("/api/v1/self/purchases/entry"), `${label} entry`).toBe(options.entryPurchase);
      expect(matcher("/api/v1/self/purchases/cart"), `${label} cart`).toBe(options.cartPurchase);
    }
  });
});

describe("TC-SEC-API-022-003 (b) (c) a path with no registration: 404 with no Origin, 403 with a different Origin (SPEC-110 §21, SEC-API-022, SEC-ABU-018, SEC-API-005)", () => {
  const unregistered: { label: string; path: string; purchaseStart: boolean }[] = [
    { label: "the webhook path", path: "/api/v1/webhooks/stripe", purchaseStart: false },
    { label: "a missing path", path: MISSING, purchaseStart: false },
    {
      label: "the profile path with a trailing slash",
      path: "/api/v1/self/profile/",
      purchaseStart: false,
    },
    {
      label: "the Entry purchase path of an app with no purchaseStart",
      path: "/api/v1/self/purchases/entry",
      purchaseStart: false,
    },
    {
      label: "the Cart purchase path of an app with no purchaseStart",
      path: "/api/v1/self/purchases/cart",
      purchaseStart: false,
    },
  ];

  it("TC-SEC-API-022-003 (b) with no Origin a POST to each is 404 RESOURCE_NOT_FOUND with no Allow, never reads the Principal, is evaluated by Stage 1 like GET /api/v1/missing and writes no fail-closed event", async () => {
    const reference = rigFor(false).rig;
    const baseline = await stage1Of(reference, () => reference.send(MISSING, { headers: bearer }));
    expect(baseline.seen).toHaveLength(1);
    for (const { label, path, purchaseStart } of unregistered) {
      const { rig } = rigFor(purchaseStart);
      const { seen, res } = await stage1Of(rig, () => send(rig, "POST", path));
      expect(res.status, label).toBe(404);
      expect((await errorOf(res)).code, label).toBe("RESOURCE_NOT_FOUND");
      expect(res.headers.get("Allow"), label).toBeNull();
      expect(rig.principalReads(), label).toBe(0);
      expect(seen, label).toEqual(baseline.seen);
      expect(failClosed(rig), label).toEqual([]);
    }
  });

  it("TC-SEC-API-022-003 (b) the trailing-slash spelling of a state-changing path is no registered path: with no Origin it is 404 RESOURCE_NOT_FOUND with no Allow, reads neither the Principal source nor a purchase double and writes no fail-closed event", async () => {
    const spellings: { method: string; path: string; purchaseStart: boolean }[] = [
      { method: "PATCH", path: "/api/v1/self/profile/", purchaseStart: false },
      { method: "POST", path: "/api/v1/self/profile/provision/", purchaseStart: false },
      { method: "POST", path: "/api/v1/self/purchases/entry/", purchaseStart: true },
      { method: "POST", path: "/api/v1/self/purchases/cart/", purchaseStart: true },
    ];
    for (const { method, path, purchaseStart } of spellings) {
      const label = `${method} ${path}`;
      const { rig, purchaseStart: double } = rigFor(purchaseStart);
      const res = await send(rig, method, path);
      expect(res.status, label).toBe(404);
      expect((await errorOf(res)).code, label).toBe("RESOURCE_NOT_FOUND");
      expect(res.headers.get("Allow"), label).toBeNull();
      expect(rig.principalReads(), label).toBe(0);
      expect(double.entryPurchases.calls, label).toEqual([]);
      expect(double.cartPurchases.calls, label).toEqual([]);
      expect(double.eligibility.calls, label).toEqual([]);
      expect(double.checkout.calls, label).toEqual([]);
      expect(failClosed(rig), label).toEqual([]);
    }
  });

  it("TC-SEC-API-022-003 (c) the same requests with Origin https://evil.example.com are 403 AUTHORIZATION_DENIED, read nothing and write exactly one request_origin event", async () => {
    for (const { label, path, purchaseStart } of unregistered) {
      const { rig } = rigFor(purchaseStart);
      const res = await send(rig, "POST", path, { Origin: EVIL });
      expect(res.status, label).toBe(403);
      expect((await errorOf(res)).code, label).toBe("AUTHORIZATION_DENIED");
      expect(res.headers.get("Allow"), label).toBeNull();
      expect(rig.principalReads(), label).toBe(0);
      expect(originEvents(rig), label).toHaveLength(1);
    }
  });
});

describe("TC-SEC-API-022-003 (d) a path with a state-changing Operation keeps the Origin check for every method (SEC-API-004, SEC-API-005, DEV-API-005)", () => {
  const attempts: { method: string; path: string; purchaseStart: boolean }[] = [
    { method: "PATCH", path: "/api/v1/self/profile", purchaseStart: false },
    { method: "POST", path: "/api/v1/self/profile/provision", purchaseStart: false },
    { method: "PUT", path: "/api/v1/self/profile", purchaseStart: false },
    { method: "DELETE", path: "/api/v1/self/profile", purchaseStart: false },
    { method: "PATCH", path: "/api/v1/self/profile", purchaseStart: true },
    { method: "POST", path: "/api/v1/self/profile/provision", purchaseStart: true },
    { method: "POST", path: "/api/v1/self/purchases/entry", purchaseStart: true },
    { method: "POST", path: "/api/v1/self/purchases/cart", purchaseStart: true },
  ];

  const nothingCalled = (rig: OwnerOrderRig, double: ReturnType<typeof syntheticPurchaseStart>) => {
    expect(rig.principalReads()).toBe(0);
    expect(rig.store.calls).toEqual([]);
    expect(rig.store.listCalls).toEqual([]);
    expect(double.entryPurchases.calls).toEqual([]);
    expect(double.cartPurchases.calls).toEqual([]);
    expect(double.eligibility.calls).toEqual([]);
    expect(double.checkout.calls).toEqual([]);
  };

  it("TC-SEC-API-022-003 (d) with no Origin each is 403 AUTHORIZATION_DENIED with one request_origin event, and neither the Principal source, the store nor a purchase double is called", async () => {
    for (const { method, path, purchaseStart } of attempts) {
      const label = `${method} ${path} purchaseStart=${purchaseStart}`;
      const { rig, purchaseStart: double } = rigFor(purchaseStart);
      const res = await send(rig, method, path);
      expect(res.status, label).toBe(403);
      expect((await errorOf(res)).code, label).toBe("AUTHORIZATION_DENIED");
      expect(res.headers.get("Allow"), label).toBeNull();
      expect(originEvents(rig), label).toHaveLength(1);
      nothingCalled(rig, double);
    }
  });

  it("TC-SEC-API-022-003 (d) with the Web Origin and Sec-Fetch-Site: cross-site each is still 403 with one request_origin event and nothing called", async () => {
    for (const { method, path, purchaseStart } of attempts) {
      const label = `${method} ${path} purchaseStart=${purchaseStart}`;
      const { rig, purchaseStart: double } = rigFor(purchaseStart);
      const res = await send(rig, method, path, { Origin: WEB, "Sec-Fetch-Site": "cross-site" });
      expect(res.status, label).toBe(403);
      expect((await errorOf(res)).code, label).toBe("AUTHORIZATION_DENIED");
      expect(originEvents(rig), label).toHaveLength(1);
      nothingCalled(rig, double);
    }
  });
});

describe("TC-SEC-API-022-003 (e) the Origin check and the not-found handler agree on every registered path of both release registries (SPEC-110 §21, §24)", () => {
  for (const withPurchaseStart of [false, true])
    it(`TC-SEC-API-022-003 (e) ${withPurchaseStart ? "with" : "without"} purchaseStart: a method the path does not register is 405 with Allow = the registered methods (HEAD added for GET) on a path with no state-changing registration, and 403 on one with it, with no Origin`, async () => {
      const registry = releaseRouteRegistry({
        entryPurchase: withPurchaseStart,
        cartPurchase: withPurchaseStart,
      });
      const paths = [
        ...new Set(
          registry
            .filter((route) => route.path.startsWith("/api/v1/"))
            .map((route) => concrete(route.path)),
        ),
      ];
      let methodsOnReadPaths = 0;
      let methodsOnWritePaths = 0;
      for (const path of paths) {
        const registered = new Set(registrationsOn(registry, path).map((route) => route.method));
        const stateChanging = expectStateChanging(registry, path);
        for (const method of WRITES) {
          if (registered.has(method)) continue;
          const label = `${method} ${path}`;
          const { rig } = rigFor(withPurchaseStart);
          const res = await send(rig, method, path);
          if (stateChanging) {
            methodsOnWritePaths += 1;
            expect(res.status, label).toBe(403);
            expect((await errorOf(res)).code, label).toBe("AUTHORIZATION_DENIED");
            expect(originEvents(rig), label).toHaveLength(1);
          } else {
            methodsOnReadPaths += 1;
            expect(res.status, label).toBe(405);
            expect((await errorOf(res)).code, label).toBe("METHOD_NOT_ALLOWED");
            expect(res.headers.get("Allow"), label).toBe(allowOf(registry, path));
            expect(failClosed(rig), label).toEqual([]);
          }
          expect(rig.principalReads(), label).toBe(0);
        }
      }
      // Both branches were exercised (the loop is not vacuous).
      expect(methodsOnReadPaths).toBeGreaterThan(30);
      expect(methodsOnWritePaths).toBeGreaterThan(0);
    });
});

// F-2 of the PR #151 review: pins "every mounted state-changing handler is behind the Origin check" without going through
// the registry (the route table of the mounted app itself), so a handler mounted without a registration cannot slip by.
describe("TC-SEC-API-022-003 (f) every mounted state-changing route of the app is refused with no Origin (SEC-API-004, SEC-API-005, DEV-RLM-005)", () => {
  for (const withPurchaseStart of [false, true])
    it(`TC-SEC-API-022-003 (f) ${withPurchaseStart ? "with" : "without"} purchaseStart: each /api/v1 route of app.routes that is not GET, ALL, OPTIONS or API-PUR-ELG-001 is 403 with no Origin and never reads the Principal source`, async () => {
      const classify = createRouteClassifier(
        releaseRouteRegistry({ entryPurchase: withPurchaseStart, cartPurchase: withPurchaseStart }),
      );
      const routes = rigFor(withPurchaseStart).rig.app.routes.filter(
        (route) =>
          route.path.startsWith("/api/v1/") &&
          !["GET", "ALL", "OPTIONS"].includes(route.method) &&
          classify(route.method, concrete(route.path))?.operationId !== READ_ONLY_POST_OPERATION,
      );
      // Never vacuous: the profile PATCH and the provision POST are always mounted, the purchase routes with purchaseStart.
      expect(routes.length).toBeGreaterThanOrEqual(withPurchaseStart ? 4 : 2);
      for (const route of routes) {
        const path = concrete(route.path);
        const label = `${route.method} ${path}`;
        const { rig, purchaseStart: double } = rigFor(withPurchaseStart);
        const res = await send(rig, route.method, path);
        expect(res.status, label).toBe(403);
        expect((await errorOf(res)).code, label).toBe("AUTHORIZATION_DENIED");
        expect(rig.principalReads(), label).toBe(0);
        expect(double.entryPurchases.calls, label).toEqual([]);
        expect(double.cartPurchases.calls, label).toEqual([]);
        expect(double.checkout.calls, label).toEqual([]);
      }
    });
});
