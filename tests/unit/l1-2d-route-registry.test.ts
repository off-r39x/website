import { assertRouteRegistry } from "@off-r39x/security";
import { describe, expect, it } from "vitest";
import { isPurchaseMounted } from "../../apps/api/src/api/routes/public.ts";
import {
  assertMountedRoutesClassified,
  classifyRequest,
  createRouteClassifier,
  LOGGED_ROUTE_TEMPLATES,
  ROUTES,
  releaseRouteRegistry,
} from "../../apps/api/src/api/routes.ts";

// PR-L1-2d C1 (TC-API-004-205 unit part, G1): the release route registry. The base ROUTES stays as it is (it has no
// purchase start Operation, TC-API-005-205 / TC-API-010-003 are kept); releaseRouteRegistry({ entryPurchase }) adds
// the one Entry purchase route only when the app is given a purchase start dependency (plan D-7, SPEC-110 §56.1,
// API-RLC-001 / 006, DEV-RLM-005, API-PUR-ELG-001 UCR-110-004, ACC-GEN-029). Written before releaseRouteRegistry exists:
// every case fails on the missing export until PR-L1-2d C4. No clock, network or database.

const ENTRY_PATH = "/api/v1/self/purchases/entry";
const ENTRY_ROUTE = {
  method: "POST",
  path: ENTRY_PATH,
  operationId: "API-PUR-ENTRY-001",
  rateLimitClass: "purchase_checkout",
  resourceReferences: ["offering_ref"],
};
// PR-L1-3c C1 (Q4 = A): API-CHK-001 is registered with the purchase start (the app passes one flag), so an Entry-registered release holds
// it too: the catalog stays eight combinations. This file reads that as "the route is added together with the Entry route".
const CHECKOUT_PATH = "/api/v1/self/orders/:order_ref/checkout";
const CHECKOUT_ROUTE = {
  method: "POST",
  path: CHECKOUT_PATH,
  operationId: "API-CHK-001",
  rateLimitClass: "purchase_checkout",
  resourceReferences: ["order_ref"],
};
const purchaseOperations = (registry: readonly { operationId: string | null }[]) =>
  registry
    .map((route) => route.operationId)
    .filter((id): id is string => typeof id === "string" && id.startsWith("API-PUR-"))
    .sort();

describe("TC-API-004-205 releaseRouteRegistry (plan D-7)", () => {
  it("TC-API-004-205 without an Entry purchase the registry is the base ROUTES itself (nothing is added, nothing is copied)", () => {
    expect(releaseRouteRegistry({ entryPurchase: false })).toBe(ROUTES);
  });

  it("TC-API-004-205 with an Entry purchase the registry is ROUTES plus exactly two routes: POST /api/v1/self/purchases/entry (purchase_checkout, offering_ref) and API-CHK-001 POST /api/v1/self/orders/:order_ref/checkout (purchase_checkout, order_ref; PR-L1-3c, plan Q4 = A)", () => {
    const registry = releaseRouteRegistry({ entryPurchase: true });
    expect(registry).toHaveLength(ROUTES.length + 2);
    expect(registry.filter((route) => !ROUTES.includes(route))).toEqual([
      ENTRY_ROUTE,
      CHECKOUT_ROUTE,
    ]);
    for (const route of ROUTES) expect(registry).toContain(route);
    expect(Object.isFrozen(registry)).toBe(true);
  });

  it("TC-API-004-205 the registry with the Entry purchase passes assertRouteRegistry (class, Stage 3 references and uniqueness match SPEC-110 §56.1 and API-RLC-006)", () => {
    expect(() => assertRouteRegistry(releaseRouteRegistry({ entryPurchase: true }))).not.toThrow();
    expect(() => assertRouteRegistry(releaseRouteRegistry({ entryPurchase: false }))).not.toThrow();
  });

  it("TC-API-004-205 no Cart, Goods or Karaoke purchase start and no Order cancel Operation is registered in either registry, and API-CHK-001 only with the Entry purchase (UCR-RELSCOPE-001, PR-L1-3c)", () => {
    expect(purchaseOperations(ROUTES)).toEqual(["API-PUR-ELG-001"]);
    expect(purchaseOperations(releaseRouteRegistry({ entryPurchase: true }))).toEqual([
      "API-PUR-ELG-001",
      "API-PUR-ENTRY-001",
    ]);
    const ids = releaseRouteRegistry({ entryPurchase: true }).map((route) => route.operationId);
    for (const forbidden of [
      "API-PUR-CART-001",
      "API-PUR-GDS-001",
      "API-PUR-KRK-001",
      "API-ORD-002",
    ])
      expect(ids, forbidden).not.toContain(forbidden);
    expect(ids.filter((id) => id === "API-CHK-001")).toHaveLength(1);
    expect(ROUTES.map((route) => route.operationId)).not.toContain("API-CHK-001");
  });

  it("TC-API-004-205 the base ROUTES has no purchase start Operation and its classifier does not know the Entry path (classifyRequest, cache-control and the read-only POST list are unchanged)", () => {
    expect(ROUTES.some((route) => route.path === ENTRY_PATH)).toBe(false);
    expect(classifyRequest("POST", ENTRY_PATH)).toBeUndefined();
  });

  it("TC-API-004-205 the classifier of the release registry gives the Entry path purchase_checkout and API-PUR-ENTRY-001 (only POST)", () => {
    const classify = createRouteClassifier(releaseRouteRegistry({ entryPurchase: true }));
    expect(classify("POST", ENTRY_PATH)).toEqual({
      classId: "purchase_checkout",
      operationId: "API-PUR-ENTRY-001",
    });
    expect(classify("GET", ENTRY_PATH)).toBeUndefined();
    const without = createRouteClassifier(releaseRouteRegistry({ entryPurchase: false }));
    expect(without("POST", ENTRY_PATH)).toBeUndefined();
  });

  it("TC-API-004-205 a mounted Entry route is classified only by the release registry's classifier, so the startup check refuses it under the base one (DEV-RLM-005)", () => {
    const mounted = [{ method: "POST", path: ENTRY_PATH }];
    expect(() =>
      assertMountedRoutesClassified(
        mounted,
        createRouteClassifier(releaseRouteRegistry({ entryPurchase: true })),
      ),
    ).not.toThrow();
    expect(() => assertMountedRoutesClassified(mounted)).toThrow();
    expect(() =>
      assertMountedRoutesClassified(
        mounted,
        createRouteClassifier(releaseRouteRegistry({ entryPurchase: false })),
      ),
    ).toThrow();
  });

  it("TC-API-004-205 the Entry path and the Cart path are bounded log templates (SPEC-160 http_route), added with the routes", () => {
    expect(LOGGED_ROUTE_TEMPLATES.has(ENTRY_PATH)).toBe(true);
    expect(LOGGED_ROUTE_TEMPLATES.has("/api/v1/self/purchases/cart")).toBe(true);
    for (const route of ROUTES) expect(LOGGED_ROUTE_TEMPLATES.has(route.path)).toBe(true);
  });

  it("TC-API-004-205 the sale kinds follow the registry (UCR-110-004): ENTRY is mounted only with the Entry route; GOODS and KARAOKE stay stopped, because no Cart, Goods or Karaoke start exists", () => {
    const without = releaseRouteRegistry({ entryPurchase: false });
    const withEntry = releaseRouteRegistry({ entryPurchase: true });
    expect(isPurchaseMounted(without, "ENTRY")).toBe(false);
    expect(isPurchaseMounted(withEntry, "ENTRY")).toBe(true);
    for (const registry of [without, withEntry]) {
      expect(isPurchaseMounted(registry, "GOODS")).toBe(false);
      expect(isPurchaseMounted(registry, "KARAOKE")).toBe(false);
    }
  });
});

// PR-L1-2e-3 C1 (TC-API-004-205, the order cancel part): releaseRouteRegistry({ entryPurchase, cartPurchase, orderCancel })
// adds API-ORD-002 (POST /api/v1/self/orders/:order_ref/cancel, class purchase_checkout, Stage 3 resource reference order_ref,
// SPEC-110 §30, §56.1, API-RLC-001 / 006, DEV-RLM-005) only when the option is true; the app passes it from the one
// `orderCancellation` dependency (plan D-2 (7), Q8-A). Without the option the registries are exactly what the cases above
// recorded (the same arrays). `orderCancel` is not in the option type before PR-L1-2e-3 C4, so the calls go through a cast
// and every case that passes it fails until then.
type RegistryOptions = Parameters<typeof releaseRouteRegistry>[0];
const withCancel = (
  options: { entryPurchase: boolean; cartPurchase?: boolean },
  orderCancel = true,
) => releaseRouteRegistry({ ...options, orderCancel } as unknown as RegistryOptions);
const CANCEL_PATH = "/api/v1/self/orders/:order_ref/cancel";
const CANCEL_CONCRETE = "/api/v1/self/orders/00000000-0000-4000-8000-000000000abc/cancel";
const CANCEL_ROUTE = {
  method: "POST",
  path: CANCEL_PATH,
  operationId: "API-ORD-002",
  rateLimitClass: "purchase_checkout",
  resourceReferences: ["order_ref"],
};

describe("TC-API-004-205 releaseRouteRegistry with the order cancel (PR-L1-2e-3, plan D-2 (7))", () => {
  it("TC-API-004-205 with the order cancel alone the registry is ROUTES plus exactly one route: POST /api/v1/self/orders/:order_ref/cancel, purchase_checkout, resource reference order_ref (frozen, passes assertRouteRegistry)", () => {
    const registry = withCancel({ entryPurchase: false });
    expect(registry).toHaveLength(ROUTES.length + 1);
    expect(registry.filter((route) => !ROUTES.includes(route))).toEqual([CANCEL_ROUTE]);
    for (const route of ROUTES) expect(registry).toContain(route);
    expect(Object.isFrozen(registry)).toBe(true);
    expect(() => assertRouteRegistry(registry)).not.toThrow();
  });

  it("TC-API-004-205 the option is independent of the purchase options and adds one route to each: every combination has the order cancel route once and passes assertRouteRegistry", () => {
    for (const entryPurchase of [false, true])
      for (const cartPurchase of [false, true]) {
        const label = `${entryPurchase}/${cartPurchase}`;
        const base = releaseRouteRegistry({ entryPurchase, cartPurchase });
        const registry = withCancel({ entryPurchase, cartPurchase });
        expect(registry, label).toHaveLength(base.length + 1);
        for (const route of base) expect(registry, label).toContain(route);
        expect(
          registry.filter((route) => route.operationId === "API-ORD-002"),
          label,
        ).toEqual([CANCEL_ROUTE]);
        expect(() => assertRouteRegistry(registry), label).not.toThrow();
      }
  });

  it("TC-API-004-205 without the option (omitted or false) the registry is the same array as before: ROUTES itself for { entryPurchase: false }, and no API-ORD-002 in any of them", () => {
    expect(withCancel({ entryPurchase: false }, false)).toBe(ROUTES);
    expect(withCancel({ entryPurchase: true }, false)).toBe(
      releaseRouteRegistry({ entryPurchase: true }),
    );
    expect(withCancel({ entryPurchase: true, cartPurchase: true }, false)).toBe(
      releaseRouteRegistry({ entryPurchase: true, cartPurchase: true }),
    );
    for (const registry of [
      ROUTES,
      releaseRouteRegistry({ entryPurchase: true, cartPurchase: true }),
    ])
      expect(registry.map((route) => route.operationId)).not.toContain("API-ORD-002");
  });

  it("TC-API-004-205 the classifier of the registry with the order cancel gives the path purchase_checkout and API-ORD-002 (only POST); the base classifier and the one without the option do not know it", () => {
    const classify = createRouteClassifier(withCancel({ entryPurchase: false }));
    expect(classify("POST", CANCEL_CONCRETE)).toEqual({
      classId: "purchase_checkout",
      operationId: "API-ORD-002",
    });
    expect(classify("GET", CANCEL_CONCRETE)).toBeUndefined();
    expect(classify("PUT", CANCEL_CONCRETE)).toBeUndefined();
    // The detail path keeps its own Operation.
    expect(classify("GET", CANCEL_CONCRETE.replace("/cancel", ""))?.operationId).toBe(
      "API-ORD-003",
    );
    expect(classifyRequest("POST", CANCEL_CONCRETE)).toBeUndefined();
    expect(
      createRouteClassifier(releaseRouteRegistry({ entryPurchase: true }))("POST", CANCEL_CONCRETE),
    ).toBeUndefined();
  });

  it("TC-API-004-205 a mounted cancel route is classified only by a registry that holds it, so the startup check refuses it under the base one (DEV-RLM-005)", () => {
    const mounted = [{ method: "POST", path: CANCEL_PATH }];
    expect(() =>
      assertMountedRoutesClassified(
        mounted,
        createRouteClassifier(withCancel({ entryPurchase: false })),
      ),
    ).not.toThrow();
    expect(() => assertMountedRoutesClassified(mounted)).toThrow();
    expect(() =>
      assertMountedRoutesClassified(
        mounted,
        createRouteClassifier(releaseRouteRegistry({ entryPurchase: true })),
      ),
    ).toThrow();
  });

  it("TC-API-004-205 the cancel path is a bounded log template (SPEC-160 http_route) added with the route, and the purchase paths and every base route stay", () => {
    expect(LOGGED_ROUTE_TEMPLATES.has(CANCEL_PATH)).toBe(true);
    expect(LOGGED_ROUTE_TEMPLATES.has(ENTRY_PATH)).toBe(true);
    for (const route of ROUTES) expect(LOGGED_ROUTE_TEMPLATES.has(route.path)).toBe(true);
    expect(LOGGED_ROUTE_TEMPLATES.has("/api/v1/self/orders/:order_ref/refund")).toBe(false);
  });

  it("TC-API-004-205 the order cancel option does not change which sale kinds are mounted (UCR-110-004): ENTRY and GOODS follow the purchase routes only", () => {
    expect(isPurchaseMounted(withCancel({ entryPurchase: false }), "ENTRY")).toBe(false);
    expect(isPurchaseMounted(withCancel({ entryPurchase: false }), "GOODS")).toBe(false);
    expect(isPurchaseMounted(withCancel({ entryPurchase: true }), "ENTRY")).toBe(true);
    expect(isPurchaseMounted(withCancel({ entryPurchase: true }), "GOODS")).toBe(false);
    expect(isPurchaseMounted(withCancel({ entryPurchase: false }), "KARAOKE")).toBe(false);
  });
});

// PR-L2-5d-1 C1 (TC-API-004-205, the Sponsor Logo reads): API-ADM-CNT-017 and API-ADM-CNT-018 (SPEC-110 §47.1, §56.1) are base routes
// (no release option: an admin read is mounted in every app and answers 503 without its store), so the base ROUTES holds them
// once each and every release registry holds them as the same entries. Written before the routes are registered: every case
// fails until PR-L2-5d-1 C4. PR-L2-5d-2 / 5d-3 add the three mutation routes.
describe("TC-API-004-205 the Sponsor Logo reads are in the base ROUTES and in every release registry (PR-L2-5d-1, SPEC-110 §47.1)", () => {
  const READS = [
    { path: "/api/v1/admin/sponsor-logos", operationId: "API-ADM-CNT-017" },
    { path: "/api/v1/admin/sponsor-logos/:logo_ref", operationId: "API-ADM-CNT-018" },
  ];
  it("TC-API-004-205 the base ROUTES has GET /api/v1/admin/sponsor-logos and GET /api/v1/admin/sponsor-logos/:logo_ref once each in class self_read, and the classifier gives them", () => {
    for (const { path, operationId } of READS) {
      expect(
        ROUTES.filter((route) => route.operationId === operationId),
        operationId,
      ).toEqual([{ method: "GET", path, operationId, rateLimitClass: "self_read" }]);
      expect(LOGGED_ROUTE_TEMPLATES.has(path), operationId).toBe(true);
    }
    expect(classifyRequest("GET", READS[0]?.path ?? "")).toEqual({
      classId: "self_read",
      operationId: "API-ADM-CNT-017",
    });
  });

  it("TC-API-004-205 every release registry holds the same two entries (they are not an option), and passes assertRouteRegistry", () => {
    for (const entryPurchase of [false, true])
      for (const cartPurchase of [false, true]) {
        const registry = releaseRouteRegistry({ entryPurchase, cartPurchase });
        for (const { operationId } of READS) {
          const inBase = ROUTES.filter((route) => route.operationId === operationId);
          expect(
            registry.filter((route) => route.operationId === operationId),
            `${operationId} ${entryPurchase}/${cartPurchase}`,
          ).toEqual(inBase);
        }
        expect(() => assertRouteRegistry(registry)).not.toThrow();
      }
  });
});

// PR-L2-5d-2 C1 (TC-API-004-205, the Sponsor Logo writes): API-ADM-CNT-019 and 020 are in the base ROUTES (SPEC-110 §47.1,
// §56.1, API-RLC-001 / 002, DEV-RLM-005). Fails until PR-L2-5d-2 C4.
describe("TC-API-004-205 the Sponsor Logo writes in the base registry (PR-L2-5d-2)", () => {
  const WRITES = [
    ["POST", "/api/v1/admin/sponsor-logos", "API-ADM-CNT-019", "/api/v1/admin/sponsor-logos"],
    [
      "PATCH",
      "/api/v1/admin/sponsor-logos/:logo_ref",
      "API-ADM-CNT-020",
      "/api/v1/admin/sponsor-logos/00000000-0000-4000-8000-000000000a01",
    ],
  ] as const;

  it("TC-API-004-205 019 and 020 are registered once each in class admin_mutation, in every release registry, and the classifier returns them", () => {
    for (const [method, path, operationId, concrete] of WRITES) {
      const found = ROUTES.filter((route) => route.operationId === operationId);
      expect(found, operationId).toHaveLength(1);
      expect(found[0], operationId).toMatchObject({
        method,
        path,
        rateLimitClass: "admin_mutation",
      });
      expect(classifyRequest(method, concrete), operationId).toEqual({
        classId: "admin_mutation",
        operationId,
      });
      expect(
        releaseRouteRegistry({ entryPurchase: true }).filter(
          (route) => route.operationId === operationId,
        ),
        operationId,
      ).toEqual(found);
    }
  });
});

// PR-L2-5d-3 C1 (TC-API-004-205, the Sponsor Logo publication command): API-ADM-CNT-021 is in the base ROUTES (SPEC-110 §47.1,
// §56.1, API-RLC-001 / 002, DEV-RLM-005). Fails until PR-L2-5d-3 C4.
describe("TC-API-004-205 the Sponsor Logo publication command in the base registry (PR-L2-5d-3)", () => {
  const PATH = "/api/v1/admin/sponsor-logos/:logo_ref/publication";
  const CONCRETE = "/api/v1/admin/sponsor-logos/00000000-0000-4000-8000-000000000a01/publication";

  it("TC-API-004-205 021 is registered once as POST in class admin_mutation with the resource reference logo_ref, in every release registry, the classifier returns it and the path template is a logged one", () => {
    const found = ROUTES.filter((route) => route.operationId === "API-ADM-CNT-021");
    expect(found).toEqual([
      {
        method: "POST",
        path: PATH,
        operationId: "API-ADM-CNT-021",
        rateLimitClass: "admin_mutation",
        resourceReferences: ["logo_ref"],
      },
    ]);
    expect(classifyRequest("POST", CONCRETE)).toEqual({
      classId: "admin_mutation",
      operationId: "API-ADM-CNT-021",
    });
    for (const method of ["GET", "PATCH", "DELETE", "PUT"])
      expect(classifyRequest(method, CONCRETE), method).toBeUndefined();
    expect(LOGGED_ROUTE_TEMPLATES.has(PATH)).toBe(true);
    for (const entryPurchase of [false, true])
      for (const cartPurchase of [false, true]) {
        const registry = releaseRouteRegistry({ entryPurchase, cartPurchase });
        expect(registry.filter((route) => route.operationId === "API-ADM-CNT-021")).toEqual(found);
        expect(() => assertRouteRegistry(registry)).not.toThrow();
      }
  });
});
