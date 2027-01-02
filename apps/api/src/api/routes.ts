// DEV-RLM-005 / API-RLC-001: every mounted route is registered with its Operation ID and rate
// limit class. The class must equal the SPEC-110 §56.1 assignment; a route registered without a
// class, with an unlisted Operation ID, or with a different class is a type error here and is
// rejected again at startup by assertRouteRegistry.
import { assertRouteRegistry, type RouteClassId, type RouteRegistration } from "@off-r39x/security";
import { TrieRouter } from "hono/router/trie-router";
import { AUTH_ROUTES } from "./auth-proxy.ts";

// SEC-ABU-027 / 028, SPEC-110 §56.1: session lookup and sign-out are auth_session, the email-link
// completion GETs are auth_callback, every other allowed `/auth/*` route (including the OTP POST
// `email-otp/verify-email`) is auth_form_proxy (authentication attempts).
const AUTH_SESSION_ROUTES: ReadonlySet<string> = new Set([
  "GET /auth/get-session",
  "GET /auth/token",
  "POST /auth/sign-out",
]);
const AUTH_CALLBACK_ROUTES: ReadonlySet<string> = new Set([
  "GET /auth/verify-email",
  "GET /auth/magic-link/verify",
]);
const authClassOf = (method: string, path: string) =>
  AUTH_SESSION_ROUTES.has(`${method} ${path}`)
    ? ("auth_session" as const)
    : AUTH_CALLBACK_ROUTES.has(`${method} ${path}`)
      ? ("auth_callback" as const)
      : ("auth_form_proxy" as const);
const authTransportRoutes: readonly RouteRegistration[] = Object.entries(AUTH_ROUTES).map(
  ([path, method]) => ({
    method,
    path: `/auth/${path}`,
    operationId: null,
    rateLimitClass: authClassOf(method, `/auth/${path}`),
  }),
);

/**
 * SPEC-110 §23.1 "Canonical `/auth/*` allowlist" (15 routes: method, path, class). The table is the
 * single authority (API-RLC-004); the implementation's allowlist (`AUTH_ROUTES` + class
 * assignment) must equal it exactly. Changing it is a SPEC-110 change made together with the
 * implementation's allowlist. Google OAuth callbacks are not in it (UCR-110-002 is unresolved).
 */
export const CANONICAL_AUTH_ALLOWLIST: readonly (readonly [
  method: string,
  path: string,
  classId: RouteClassId,
])[] = Object.freeze([
  ["GET", "/auth/get-session", "auth_session"],
  ["GET", "/auth/token", "auth_session"],
  ["POST", "/auth/sign-out", "auth_session"],
  ["GET", "/auth/verify-email", "auth_callback"],
  ["GET", "/auth/magic-link/verify", "auth_callback"],
  ["POST", "/auth/sign-up/email", "auth_form_proxy"],
  ["POST", "/auth/sign-in/email", "auth_form_proxy"],
  ["POST", "/auth/sign-in/social", "auth_form_proxy"],
  ["POST", "/auth/sign-in/email-otp", "auth_form_proxy"],
  ["POST", "/auth/sign-in/magic-link", "auth_form_proxy"],
  ["POST", "/auth/send-verification-email", "auth_form_proxy"],
  ["POST", "/auth/request-password-reset", "auth_form_proxy"],
  ["POST", "/auth/reset-password", "auth_form_proxy"],
  ["POST", "/auth/email-otp/send-verification-otp", "auth_form_proxy"],
  ["POST", "/auth/email-otp/verify-email", "auth_form_proxy"],
]);

/**
 * API-RLC-004: the implementation's `/auth/*` entries (method, path, class) must equal the allowlist
 * exactly: an extra route, a missing route or a different class is an error (the service must not
 * become Ready). Operation-ID-less routes outside the table are never admitted as `auth_form_proxy`.
 */
export function assertAuthAllowlist(
  implemented: readonly { method: string; path: string; classId: string }[],
  canonical: readonly (readonly [string, string, string])[] = CANONICAL_AUTH_ALLOWLIST,
): void {
  const key = (method: string, path: string, classId: string) => `${method} ${path} ${classId}`;
  const expected = new Set(canonical.map(([m, p, c]) => key(m, p, c)));
  const actual = new Map<string, number>();
  for (const route of implemented)
    actual.set(
      key(route.method, route.path, route.classId),
      (actual.get(key(route.method, route.path, route.classId)) ?? 0) + 1,
    );
  const extra = [...actual.keys()].filter((entry) => !expected.has(entry));
  const missing = [...expected].filter((entry) => !actual.has(entry));
  const duplicated = [...actual].filter(([, count]) => count > 1).map(([entry]) => entry);
  if (extra.length || missing.length || duplicated.length)
    throw new Error(
      `/auth/* allowlist does not match SPEC-110 §23.1 (extra: ${extra.join("; ") || "none"}; missing: ${missing.join("; ") || "none"}; duplicated: ${duplicated.join("; ") || "none"})`,
    );
}

export const ROUTES: readonly RouteRegistration[] = Object.freeze([
  {
    method: "GET",
    path: "/api/v1/public/event",
    operationId: "API-PUB-001",
    rateLimitClass: "public_read",
  },
  {
    method: "GET",
    path: "/api/v1/public/faqs",
    operationId: "API-PUB-002",
    rateLimitClass: "public_read",
  },
  {
    method: "GET",
    path: "/api/v1/public/announcements",
    operationId: "API-PUB-003",
    rateLimitClass: "public_read",
  },
  {
    method: "GET",
    path: "/api/v1/public/announcements/:announcement_ref",
    operationId: "API-PUB-004",
    rateLimitClass: "public_read",
  },
  {
    method: "GET",
    path: "/api/v1/public/entry-offerings",
    operationId: "API-PUB-005",
    rateLimitClass: "public_read",
  },
  {
    method: "GET",
    path: "/api/v1/public/sponsor-logos",
    operationId: "API-PUB-012",
    rateLimitClass: "public_read",
  },
  {
    method: "GET",
    path: "/api/v1/public/goods",
    operationId: "API-PUB-010",
    rateLimitClass: "public_read",
  },
  {
    method: "GET",
    path: "/api/v1/public/goods/:goods_ref",
    operationId: "API-PUB-011",
    rateLimitClass: "public_read",
  },
  {
    method: "GET",
    path: "/api/v1/public/karaoke/sales",
    operationId: "API-PUB-006",
    rateLimitClass: "public_read",
  },
  {
    method: "GET",
    path: "/api/v1/public/karaoke/days/:date/buckets",
    operationId: "API-PUB-007",
    rateLimitClass: "public_read",
  },
  {
    method: "GET",
    path: "/api/v1/public/karaoke/days/:date/slots",
    operationId: "API-PUB-008",
    rateLimitClass: "public_read",
  },
  {
    method: "GET",
    path: "/api/v1/public/karaoke/slots/:slot_ref",
    operationId: "API-PUB-009",
    rateLimitClass: "public_read",
  },
  {
    method: "GET",
    path: "/api/v1/self/principal",
    operationId: "API-AUTH-001",
    rateLimitClass: "self_read",
  },
  {
    method: "GET",
    path: "/api/v1/self/profile",
    operationId: "API-AUTH-002",
    rateLimitClass: "self_read",
  },
  {
    method: "PATCH",
    path: "/api/v1/self/profile",
    operationId: "API-AUTH-004",
    rateLimitClass: "profile_mutation",
  },
  {
    method: "POST",
    path: "/api/v1/self/profile/provision",
    operationId: "API-AUTH-003",
    rateLimitClass: "profile_mutation",
  },
  {
    method: "POST",
    path: "/api/v1/self/purchases/eligibility",
    operationId: "API-PUR-ELG-001",
    rateLimitClass: "self_read",
  },
  {
    method: "GET",
    path: "/api/v1/self/orders",
    operationId: "API-ORD-001",
    rateLimitClass: "self_read",
  },
  {
    method: "GET",
    path: "/api/v1/self/orders/:order_ref",
    operationId: "API-ORD-003",
    rateLimitClass: "self_read",
  },
  {
    method: "GET",
    path: "/api/v1/self/entry-tickets",
    operationId: "API-TKT-001",
    rateLimitClass: "self_read",
  },
  {
    method: "GET",
    path: "/api/v1/self/entry-tickets/:ticket_ref",
    operationId: "API-TKT-002",
    rateLimitClass: "self_read",
  },
  {
    method: "GET",
    path: "/api/v1/self/entry-tickets/:ticket_ref/qr",
    operationId: "API-TKT-003",
    rateLimitClass: "qr_display",
    resourceReferences: Object.freeze(["ticket_ref"] as const),
  },
  {
    method: "GET",
    path: "/api/v1/admin/faqs",
    operationId: "API-ADM-CNT-003",
    rateLimitClass: "self_read",
  },
  {
    method: "GET",
    path: "/api/v1/admin/faqs/:faq_ref",
    operationId: "API-ADM-CNT-004",
    rateLimitClass: "self_read",
  },
  // SPEC-110 §46 / §56.1: the FAQ create and update (API-ADM-CNT-005 / 006). A create names no resource.
  {
    method: "POST",
    path: "/api/v1/admin/faqs",
    operationId: "API-ADM-CNT-005",
    rateLimitClass: "admin_mutation",
    // API-RLC-007: a create names no resource, which a resource class declares as an empty list.
    resourceReferences: Object.freeze([] as const),
  },
  {
    method: "PATCH",
    path: "/api/v1/admin/faqs/:faq_ref",
    operationId: "API-ADM-CNT-006",
    rateLimitClass: "admin_mutation",
    resourceReferences: Object.freeze(["faq_ref"] as const),
  },
  // SPEC-110 §46 / §56.1: the FAQ publish, archive and restore-draft (API-ADM-CNT-007 / 008 / 015).
  {
    method: "POST",
    path: "/api/v1/admin/faqs/:faq_ref/publish",
    operationId: "API-ADM-CNT-007",
    rateLimitClass: "admin_mutation",
    resourceReferences: Object.freeze(["faq_ref"] as const),
  },
  {
    method: "POST",
    path: "/api/v1/admin/faqs/:faq_ref/archive",
    operationId: "API-ADM-CNT-008",
    rateLimitClass: "admin_mutation",
    resourceReferences: Object.freeze(["faq_ref"] as const),
  },
  {
    method: "POST",
    path: "/api/v1/admin/faqs/:faq_ref/restore-draft",
    operationId: "API-ADM-CNT-015",
    rateLimitClass: "admin_mutation",
    resourceReferences: Object.freeze(["faq_ref"] as const),
  },
  {
    method: "GET",
    path: "/api/v1/admin/role-assignments",
    operationId: "API-ADM-ROL-001",
    rateLimitClass: "self_read",
  },
  {
    method: "POST",
    path: "/api/v1/admin/role-assignments",
    operationId: "API-ADM-ROL-002",
    rateLimitClass: "role_assignment",
    resourceReferences: Object.freeze(["target_profile_ref"] as const),
  },
  {
    method: "POST",
    path: "/api/v1/admin/role-assignments/:role_assignment_ref/deactivate",
    operationId: "API-ADM-ROL-003",
    rateLimitClass: "role_assignment",
    resourceReferences: Object.freeze(["target_profile_ref"] as const),
  },
  {
    method: "GET",
    path: "/api/v1/admin/entry-offerings",
    operationId: "API-ADM-ENT-SALES-001",
    rateLimitClass: "self_read",
  },
  {
    method: "GET",
    path: "/api/v1/admin/entry-offerings/:offering_ref",
    operationId: "API-ADM-ENT-SALES-002",
    rateLimitClass: "self_read",
  },
  {
    method: "PATCH",
    path: "/api/v1/admin/entry-offerings/:offering_ref",
    operationId: "API-ADM-ENT-SALES-003",
    rateLimitClass: "admin_mutation",
    resourceReferences: Object.freeze(["offering_ref"] as const),
  },
  {
    method: "GET",
    path: "/api/v1/admin/event",
    operationId: "API-ADM-CNT-001",
    rateLimitClass: "self_read",
  },
  {
    method: "PATCH",
    path: "/api/v1/admin/event",
    operationId: "API-ADM-CNT-002",
    rateLimitClass: "admin_mutation",
    resourceReferences: Object.freeze(["event"] as const),
  },
  // SPEC-110 §47.1 / §56.1: the Sponsor Logo reads and writes of the public content administration (API-ADM-CNT-017 to 021).
  {
    method: "GET",
    path: "/api/v1/admin/sponsor-logos",
    operationId: "API-ADM-CNT-017",
    rateLimitClass: "self_read",
  },
  {
    method: "GET",
    path: "/api/v1/admin/sponsor-logos/:logo_ref",
    operationId: "API-ADM-CNT-018",
    rateLimitClass: "self_read",
  },
  {
    method: "POST",
    path: "/api/v1/admin/sponsor-logos",
    operationId: "API-ADM-CNT-019",
    rateLimitClass: "admin_mutation",
    // API-RLC-007: a create has no Stage 3 reference; the empty list declares that.
    resourceReferences: Object.freeze([] as const),
  },
  {
    method: "PATCH",
    path: "/api/v1/admin/sponsor-logos/:logo_ref",
    operationId: "API-ADM-CNT-020",
    rateLimitClass: "admin_mutation",
    resourceReferences: Object.freeze(["logo_ref"] as const),
  },
  {
    method: "POST",
    path: "/api/v1/admin/sponsor-logos/:logo_ref/publication",
    operationId: "API-ADM-CNT-021",
    rateLimitClass: "admin_mutation",
    resourceReferences: Object.freeze(["logo_ref"] as const),
  },
  {
    method: "GET",
    path: "/api/v1/admin/announcements",
    operationId: "API-ADM-CNT-009",
    rateLimitClass: "self_read",
  },
  {
    method: "GET",
    path: "/api/v1/admin/announcements/:announcement_ref",
    operationId: "API-ADM-CNT-010",
    rateLimitClass: "self_read",
  },
  // SPEC-110 §46 / §56.1: the Announcement create and update (API-ADM-CNT-011 / 012). A create names no resource.
  {
    method: "POST",
    path: "/api/v1/admin/announcements",
    operationId: "API-ADM-CNT-011",
    rateLimitClass: "admin_mutation",
    // API-RLC-007: a create names no resource, which a resource class declares as an empty list.
    resourceReferences: Object.freeze([] as const),
  },
  {
    method: "PATCH",
    path: "/api/v1/admin/announcements/:announcement_ref",
    operationId: "API-ADM-CNT-012",
    rateLimitClass: "admin_mutation",
    resourceReferences: Object.freeze(["announcement_ref"] as const),
  },
  {
    method: "POST",
    path: "/api/v1/admin/announcements/:announcement_ref/publish",
    operationId: "API-ADM-CNT-013",
    rateLimitClass: "admin_mutation",
    resourceReferences: Object.freeze(["announcement_ref"] as const),
  },
  {
    method: "POST",
    path: "/api/v1/admin/announcements/:announcement_ref/archive",
    operationId: "API-ADM-CNT-014",
    rateLimitClass: "admin_mutation",
    resourceReferences: Object.freeze(["announcement_ref"] as const),
  },
  {
    method: "POST",
    path: "/api/v1/admin/announcements/:announcement_ref/restore-draft",
    operationId: "API-ADM-CNT-016",
    rateLimitClass: "admin_mutation",
    resourceReferences: Object.freeze(["announcement_ref"] as const),
  },
  ...authTransportRoutes,
]);
assertRouteRegistry(ROUTES);

/**
 * API-PUR-ENTRY-001 (SPEC-110 §56.1, API-RLC-006): registered only in a release that has a purchase start dependency
 * (see {@link releaseRouteRegistry}); it is not part of the base ROUTES.
 */
export const ENTRY_PURCHASE_ROUTE: RouteRegistration = Object.freeze({
  method: "POST",
  path: "/api/v1/self/purchases/entry",
  operationId: "API-PUR-ENTRY-001",
  rateLimitClass: "purchase_checkout",
  resourceReferences: Object.freeze(["offering_ref"] as const),
});
/** API-PUR-CART-001 (SPEC-110 §56.1, API-RLC-006): registered with the Entry route under the same condition. */
export const CART_PURCHASE_ROUTE: RouteRegistration = Object.freeze({
  method: "POST",
  path: "/api/v1/self/purchases/cart",
  operationId: "API-PUR-CART-001",
  rateLimitClass: "purchase_checkout",
  resourceReferences: Object.freeze(["offering_ref", "goods_ref"] as const),
});
/**
 * API-CHK-001 (SPEC-110 §29, §56.1, API-RLC-006): registered with the Entry route, i.e. in a release that has a purchase start
 * dependency (PR-L1-3c, plan Q4 = A). A purchase start that answers 424 leaves its Order PREPARED, and this is the route that
 * continues that same Order, so the two exist together.
 */
export const CHECKOUT_ROUTE: RouteRegistration = Object.freeze({
  method: "POST",
  path: "/api/v1/self/orders/:order_ref/checkout",
  operationId: "API-CHK-001",
  rateLimitClass: "purchase_checkout",
  resourceReferences: Object.freeze(["order_ref"] as const),
});
/** API-ORD-002 (SPEC-110 §30, §56.1, API-RLC-006): registered only in a release that has an order cancellation dependency. */
export const ORDER_CANCEL_ROUTE: RouteRegistration = Object.freeze({
  method: "POST",
  path: "/api/v1/self/orders/:order_ref/cancel",
  operationId: "API-ORD-002",
  rateLimitClass: "purchase_checkout",
  resourceReferences: Object.freeze(["order_ref"] as const),
});
// Every registration a release can contain, one frozen array per combination of the three options. The catalog is
// checked once at load (DEV-RLM-005); a combination without an option is the array that existed before it.
const registryKey = (entry: boolean, cart: boolean, cancel: boolean) =>
  `${entry ? 1 : 0}${cart ? 1 : 0}${cancel ? 1 : 0}`;
const RELEASE_REGISTRIES: ReadonlyMap<string, readonly RouteRegistration[]> = new Map(
  [false, true].flatMap((entry) =>
    [false, true].flatMap((cart) =>
      [false, true].map((cancel): [string, readonly RouteRegistration[]] => {
        const added = [
          ...(entry ? [ENTRY_PURCHASE_ROUTE] : []),
          ...(cart ? [CART_PURCHASE_ROUTE] : []),
          ...(entry ? [CHECKOUT_ROUTE] : []),
          ...(cancel ? [ORDER_CANCEL_ROUTE] : []),
        ];
        const routes = added.length === 0 ? ROUTES : Object.freeze([...ROUTES, ...added]);
        assertRouteRegistry(routes);
        return [registryKey(entry, cart, cancel), routes];
      }),
    ),
  ),
);
const ROUTES_WITH_ALL_RELEASE_ROUTES = Object.freeze([
  ...ROUTES,
  ENTRY_PURCHASE_ROUTE,
  CART_PURCHASE_ROUTE,
  CHECKOUT_ROUTE,
  ORDER_CANCEL_ROUTE,
]);

/**
 * The route registry of a release (D-7 of PR-L1-2d): the base ROUTES, plus the Entry purchase when the app is given
 * a purchase start dependency (and API-CHK-001 with it), the Cart purchase when `cartPurchase` is true (the app passes both
 * from the one dependency, but each is its own option) and the order cancellation (API-ORD-002) when `orderCancel` is true. A route
 * that is not registered is not mounted, and the sale kinds of API-PUB-005 and API-PUR-ELG-001 follow the registry
 * (UCR-110-004), so nothing here is switched by an environment variable.
 */
export function releaseRouteRegistry(options: {
  readonly entryPurchase: boolean;
  readonly cartPurchase?: boolean;
  readonly orderCancel?: boolean;
}): readonly RouteRegistration[] {
  const registry = RELEASE_REGISTRIES.get(
    registryKey(options.entryPurchase, options.cartPurchase === true, options.orderCancel === true),
  );
  // Every combination is in the catalog.
  if (registry === undefined) throw new Error("Unknown release route registry");
  return registry;
}
assertAuthAllowlist(
  ROUTES.filter((route) => route.path.startsWith("/auth/")).map((route) => ({
    method: route.method,
    path: route.path,
    classId: route.rateLimitClass,
  })),
);

/** SPEC-160 §15 `http_route`: the bounded route templates a completion log may carry (anything else is "/"). Derived from the registry, so registering a route (DEV-RLM-005) is the only step. */
export const LOGGED_ROUTE_TEMPLATES: ReadonlySet<string> = new Set([
  "/internal/health/live",
  "/internal/health/ready",
  ...ROUTES_WITH_ALL_RELEASE_ROUTES.map((route) => route.path),
]);

export interface RouteClassification {
  readonly classId: RouteClassId;
  readonly operationId: string | null;
}
export type RouteClassifier = (method: string, path: string) => RouteClassification | undefined;

/** Builds a classifier over registered routes (Hono path matching, so `:param` routes work). */
export function createRouteClassifier(routes: readonly RouteRegistration[]): RouteClassifier {
  const router = new TrieRouter<RouteClassification>();
  for (const route of routes)
    router.add(route.method, route.path, {
      classId: route.rateLimitClass,
      operationId: route.operationId,
    });
  return (method, path) => {
    // HEAD is served by the GET handler, except for the auth transport (no HEAD there).
    const lookup = method === "HEAD" && !path.startsWith("/auth/") ? "GET" : method;
    return router.match(lookup, path)[0][0]?.[0];
  };
}
export const classifyRequest: RouteClassifier = createRouteClassifier(ROUTES);

/**
 * SEC-API-029: Operations that take POST but only read. The state-changing path matcher does not count them as a
 * state-changing registration.
 */
const READ_ONLY_POST_OPERATIONS: ReadonlySet<string> = new Set(["API-PUR-ELG-001"]);

/**
 * SPEC-140 §29.2 applies to state-changing requests, decided per path: a path on which the registry has any
 * state-changing Operation (not GET / HEAD, not a read that takes POST) is checked, including for a method that is
 * not registered there. A path without one answers 405 / 404 even without an Origin (SPEC-110 §21). `createApp`
 * passes its own release registry, so the answer agrees with the mounted routes and notFound.
 */
export function createStateChangingPathMatcher(
  routes: readonly RouteRegistration[],
): (path: string) => boolean {
  const router = new TrieRouter<true>();
  for (const route of routes) {
    if (route.method === "GET") continue;
    if (route.operationId !== null && READ_ONLY_POST_OPERATIONS.has(route.operationId)) continue;
    router.add("ALL", route.path, true);
  }
  return (path) => router.match("ALL", path)[0].length > 0;
}

export interface MountedRoute {
  readonly method: string;
  readonly path: string;
}

/**
 * DEV-RLM-005: the mounted routes (`app.routes`) that have no entry in the registry. Middleware
 * (`use` with a wildcard), OPTIONS and the health endpoints are the only explicit exceptions; any
 * other mounted route that the classifier does not recognise would fall through to the unmatched
 * public_read rule and lose its own class (global / resource rules, guard).
 */
export function findUnclassifiedRoutes(
  mounted: readonly MountedRoute[],
  classify: RouteClassifier = classifyRequest,
): string[] {
  const missing: string[] = [];
  for (const route of mounted) {
    if (route.method === "ALL" && route.path.includes("*")) continue; // use(): middleware
    if (route.method === "OPTIONS") continue;
    if (isRateLimitExempt(route.method, route.path)) continue;
    if (!classify(route.method, route.path)) missing.push(`${route.method} ${route.path}`);
  }
  return missing;
}

/** Startup check: refuses an app whose mounted routes are not all in the registry. */
export function assertMountedRoutesClassified(
  mounted: readonly MountedRoute[],
  classify: RouteClassifier = classifyRequest,
): void {
  const missing = findUnclassifiedRoutes(mounted, classify);
  if (missing.length)
    throw new Error(`Routes without a rate limit class registration: ${missing.join(", ")}`);
}

/**
 * API-RLC-004 at app construction: the `/auth/*` routes actually mounted (OPTIONS and middleware
 * aside) are exactly the §23.1 allowlist when the auth proxy is configured, and none otherwise.
 */
export function assertMountedAuthRoutes(
  mounted: readonly MountedRoute[],
  authProxyConfigured: boolean,
  classify: RouteClassifier = classifyRequest,
): void {
  const entries = mounted
    .filter(
      (route) =>
        route.path.startsWith("/auth/") && route.method !== "OPTIONS" && route.method !== "ALL",
    )
    .map((route) => ({
      method: route.method,
      path: route.path,
      classId: classify(route.method, route.path)?.classId ?? "unregistered",
    }));
  assertAuthAllowlist(entries, authProxyConfigured ? CANONICAL_AUTH_ALLOWLIST : []);
}

/** SEC-ABU-018: the only requests that never query the store. */
export function isRateLimitExempt(method: string, path: string): boolean {
  if (method === "OPTIONS") return true;
  return (
    (method === "GET" || method === "HEAD") &&
    (path === "/internal/health/live" || path === "/internal/health/ready")
  );
}
