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
const purchaseOperations = (registry: readonly { operationId: string | null }[]) =>
  registry
    .map((route) => route.operationId)
    .filter((id): id is string => typeof id === "string" && id.startsWith("API-PUR-"))
    .sort();

describe("TC-API-004-205 releaseRouteRegistry (plan D-7)", () => {
  it("TC-API-004-205 without an Entry purchase the registry is the base ROUTES itself (nothing is added, nothing is copied)", () => {
    expect(releaseRouteRegistry({ entryPurchase: false })).toBe(ROUTES);
  });

  it("TC-API-004-205 with an Entry purchase the registry is ROUTES plus exactly one route: POST /api/v1/self/purchases/entry, purchase_checkout, resource reference offering_ref", () => {
    const registry = releaseRouteRegistry({ entryPurchase: true });
    expect(registry).toHaveLength(ROUTES.length + 1);
    expect(registry.filter((route) => !ROUTES.includes(route))).toEqual([ENTRY_ROUTE]);
    for (const route of ROUTES) expect(registry).toContain(route);
    expect(Object.isFrozen(registry)).toBe(true);
  });

  it("TC-API-004-205 the registry with the Entry purchase passes assertRouteRegistry (class, Stage 3 references and uniqueness match SPEC-110 §56.1 and API-RLC-006)", () => {
    expect(() => assertRouteRegistry(releaseRouteRegistry({ entryPurchase: true }))).not.toThrow();
    expect(() => assertRouteRegistry(releaseRouteRegistry({ entryPurchase: false }))).not.toThrow();
  });

  it("TC-API-004-205 no Cart, Goods or Karaoke purchase start and no Checkout or Order Operation is registered in either registry (UCR-RELSCOPE-001)", () => {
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
      "API-CHK-001",
      "API-ORD-001",
      "API-ORD-002",
      "API-ORD-003",
    ])
      expect(ids, forbidden).not.toContain(forbidden);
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
