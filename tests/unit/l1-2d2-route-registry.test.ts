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

// PR-L1-2d-2 C1 (TC-API-004-304, G1): the release route registry with the Cart purchase route.
// releaseRouteRegistry({ entryPurchase, cartPurchase }) adds API-PUR-CART-001 only when the option is true (default
// false: the existing { entryPurchase } calls keep their meaning, TC-API-004-205); the app passes both options from the
// one `purchaseStart` dependency (plan D-6). SPEC-110 §56.1, API-RLC-001 / 006, DEV-RLM-005, API-PUR-ELG-001 (UCR-110-004:
// a Goods purchase is "mounted" when the Cart is), ACC-GEN-029. Written before the option exists: every case that
// passes `cartPurchase` fails until PR-L1-2d-2 C4. No clock, network or database.

const ENTRY_PATH = "/api/v1/self/purchases/entry";
const CART_PATH = "/api/v1/self/purchases/cart";
const CART_ROUTE = {
  method: "POST",
  path: CART_PATH,
  operationId: "API-PUR-CART-001",
  rateLimitClass: "purchase_checkout",
  resourceReferences: ["offering_ref", "goods_ref"],
};
const purchaseOperations = (registry: readonly { operationId: string | null }[]) =>
  registry
    .map((route) => route.operationId)
    .filter((id): id is string => typeof id === "string" && id.startsWith("API-PUR-"))
    .sort();
const both = () => releaseRouteRegistry({ entryPurchase: true, cartPurchase: true });

describe("TC-API-004-304 releaseRouteRegistry with the Cart (plan D-6)", () => {
  it("TC-API-004-304 with the Entry and the Cart purchase the registry is ROUTES plus the Entry route and exactly one Cart route: POST /api/v1/self/purchases/cart, purchase_checkout, resource references offering_ref and goods_ref", () => {
    const registry = both();
    expect(registry).toHaveLength(ROUTES.length + 2);
    const added = registry.filter((route) => !ROUTES.includes(route));
    expect(added.map((route) => route.path).sort()).toEqual([CART_PATH, ENTRY_PATH]);
    expect(added.find((route) => route.path === CART_PATH)).toEqual(CART_ROUTE);
    for (const route of ROUTES) expect(registry).toContain(route);
    expect(Object.isFrozen(registry)).toBe(true);
  });

  it("TC-API-004-304 the Cart is added by its own option: { entryPurchase: true } alone is as before (no Cart), { entryPurchase: false } is the base ROUTES itself, and an omitted cartPurchase means false", () => {
    const entryOnly = releaseRouteRegistry({ entryPurchase: true });
    expect(entryOnly).toHaveLength(ROUTES.length + 1);
    expect(entryOnly.some((route) => route.path === CART_PATH)).toBe(false);
    expect(releaseRouteRegistry({ entryPurchase: true, cartPurchase: false })).toEqual(entryOnly);
    expect(releaseRouteRegistry({ entryPurchase: false })).toBe(ROUTES);
    expect(releaseRouteRegistry({ entryPurchase: false, cartPurchase: false })).toBe(ROUTES);
  });

  it("TC-API-004-304 every combination passes assertRouteRegistry (class, Stage 3 references and uniqueness match SPEC-110 §56.1 and API-RLC-006)", () => {
    for (const entryPurchase of [false, true])
      for (const cartPurchase of [false, true])
        expect(
          () => assertRouteRegistry(releaseRouteRegistry({ entryPurchase, cartPurchase })),
          `${entryPurchase}/${cartPurchase}`,
        ).not.toThrow();
  });

  it("TC-API-004-304 the Cart route can be registered without the Entry route (the options are independent)", () => {
    const registry = releaseRouteRegistry({ entryPurchase: false, cartPurchase: true });
    expect(registry.filter((route) => !ROUTES.includes(route))).toEqual([CART_ROUTE]);
    expect(() => assertRouteRegistry(registry)).not.toThrow();
  });

  it("TC-API-004-304 the purchase Operations are ELG, ENTRY and CART only; no Goods, Karaoke or Checkout Operation and no Order list or cancel Operation is registered (UCR-RELSCOPE-001)", () => {
    expect(purchaseOperations(both())).toEqual([
      "API-PUR-CART-001",
      "API-PUR-ELG-001",
      "API-PUR-ENTRY-001",
    ]);
    const ids = both().map((route) => route.operationId);
    for (const forbidden of [
      "API-PUR-GDS-001",
      "API-PUR-KRK-001",
      "API-CHK-001",
      "API-ORD-001",
      "API-ORD-002",
    ])
      expect(ids, forbidden).not.toContain(forbidden);
    expect(
      both().some(
        (route) =>
          route.path.startsWith("/api/v1/self/purchases/") &&
          (route.path.endsWith("/goods") || route.path.endsWith("/karaoke")),
      ),
    ).toBe(false);
  });

  it("TC-API-004-304 the base ROUTES has no Cart route and its classifier does not know the Cart path (classifyRequest, cache-control and the read-only POST list are unchanged)", () => {
    expect(ROUTES.some((route) => route.path === CART_PATH)).toBe(false);
    expect(classifyRequest("POST", CART_PATH)).toBeUndefined();
  });

  it("TC-API-004-304 the classifier of the release registry gives the Cart path purchase_checkout and API-PUR-CART-001 (only POST); without the Cart option it does not know it", () => {
    const classify = createRouteClassifier(both());
    expect(classify("POST", CART_PATH)).toEqual({
      classId: "purchase_checkout",
      operationId: "API-PUR-CART-001",
    });
    expect(classify("POST", ENTRY_PATH)).toEqual({
      classId: "purchase_checkout",
      operationId: "API-PUR-ENTRY-001",
    });
    expect(classify("GET", CART_PATH)).toBeUndefined();
    const entryOnly = createRouteClassifier(releaseRouteRegistry({ entryPurchase: true }));
    expect(entryOnly("POST", CART_PATH)).toBeUndefined();
  });

  it("TC-API-004-304 a mounted Cart route is classified only by the release registry that holds it, so the startup check refuses it under the base or the Entry-only registry (DEV-RLM-005)", () => {
    const mounted = [{ method: "POST", path: CART_PATH }];
    expect(() =>
      assertMountedRoutesClassified(mounted, createRouteClassifier(both())),
    ).not.toThrow();
    expect(() => assertMountedRoutesClassified(mounted)).toThrow();
    expect(() =>
      assertMountedRoutesClassified(
        mounted,
        createRouteClassifier(releaseRouteRegistry({ entryPurchase: true })),
      ),
    ).toThrow();
  });

  it("TC-API-004-304 the Cart path is a bounded log template (SPEC-160 http_route) next to the Entry path and every base route", () => {
    expect(LOGGED_ROUTE_TEMPLATES.has(CART_PATH)).toBe(true);
    expect(LOGGED_ROUTE_TEMPLATES.has(ENTRY_PATH)).toBe(true);
    for (const route of ROUTES) expect(LOGGED_ROUTE_TEMPLATES.has(route.path)).toBe(true);
    expect(LOGGED_ROUTE_TEMPLATES.has("/api/v1/self/purchases/goods")).toBe(false);
    expect(LOGGED_ROUTE_TEMPLATES.has("/api/v1/self/purchases/karaoke")).toBe(false);
  });

  it("TC-API-004-304 the sale kinds follow the registry (UCR-110-004): GOODS is mounted exactly when the Cart route is registered, ENTRY when the Entry or the Cart route is; KARAOKE is never mounted", () => {
    const without = releaseRouteRegistry({ entryPurchase: false });
    const entryOnly = releaseRouteRegistry({ entryPurchase: true });
    const cartOnly = releaseRouteRegistry({ entryPurchase: false, cartPurchase: true });
    expect(isPurchaseMounted(without, "ENTRY")).toBe(false);
    expect(isPurchaseMounted(without, "GOODS")).toBe(false);
    expect(isPurchaseMounted(entryOnly, "ENTRY")).toBe(true);
    expect(isPurchaseMounted(entryOnly, "GOODS")).toBe(false);
    // API-PUR-ENTRY-001 and API-PUR-CART-001 both start an Entry purchase (UCR-110-004, API-PUR-ELG-001, API-PUB-005).
    expect(isPurchaseMounted(cartOnly, "ENTRY")).toBe(true);
    expect(isPurchaseMounted(cartOnly, "GOODS")).toBe(true);
    expect(isPurchaseMounted(both(), "ENTRY")).toBe(true);
    expect(isPurchaseMounted(both(), "GOODS")).toBe(true);
    for (const registry of [without, entryOnly, cartOnly, both()])
      expect(isPurchaseMounted(registry, "KARAOKE")).toBe(false);
  });
});
