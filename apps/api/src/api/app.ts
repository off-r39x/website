import type { CheckoutActivator, CheckoutPaymentCloser } from "@off-r39x/application";
import { AuthFailure, type PrincipalStore, type TokenVerifier } from "@off-r39x/auth";
import type { AuditWriteFailureMetrics, createLogger } from "@off-r39x/observability";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { TrieRouter } from "hono/router/trie-router";
import { secureHeaders } from "hono/secure-headers";
import { AUTH_ROUTES, type AuthProxy } from "./auth-proxy.ts";
import { logFailClosed } from "./fail-closed.ts";
import { type ApiEnvironment, ApiFailure } from "./failure.ts";
import { nonErrorThrowMiddleware } from "./middleware/non-error-throw.ts";
import { requestContextMiddleware } from "./middleware/request-context.ts";
import type { CursorKey } from "./pagination.ts";
import {
  type AppRateLimit,
  createPrincipalRateLimitHooks,
  createRateLimitStageOne,
  createVerificationGate,
} from "./rate-limit.ts";
import { errorFromException, errorResponse } from "./respond.ts";
import {
  assertMountedAuthRoutes,
  assertMountedRoutesClassified,
  createRouteClassifier,
  createStateChangingPathMatcher,
  releaseRouteRegistry,
} from "./routes.ts";
import { mountRpcRoutes } from "./rpc.ts";
import type { ErrorCode } from "./schemas/common.ts";
import type {
  AnnouncementAdminStore,
  CapabilityDenialStore,
  CartPurchaseStore,
  CheckoutContinuation,
  CurrentProfileStore,
  EntryOfferingAdminStore,
  EntryPurchaseStore,
  EventAdminStore,
  FaqItemStore,
  OrderCancellationStore,
  OwnerEntryTicketReadStore,
  OwnerOrderReadStore,
  OwnerTicketQrDeps,
  PublicContentStore,
  PurchaseEligibilityStore,
  RoleAssignmentStore,
  SponsorLogoAdminStore,
} from "./services/index.ts";

export { type ApiEnvironment, ApiFailure } from "./failure.ts";
export { requireCapability } from "./middleware/capability.ts";
export { requirePrincipal, requireVerifiedEmail } from "./middleware/principal.ts";
export type { AppRateLimit } from "./rate-limit.ts";

const authErrorCodes = {
  unauthenticated: "AUTHENTICATION_REQUIRED",
  unavailable: "AUTH_SERVICE_TEMPORARY_FAILURE",
  database: "DATABASE_TEMPORARY_FAILURE",
  denied: "AUTHORIZATION_DENIED",
  consistency: "CONSISTENCY_REVIEW_REQUIRED",
  email: "EMAIL_VERIFICATION_REQUIRED",
} as const satisfies Record<AuthFailure["kind"], ErrorCode>;
export interface AppDependencies {
  webOrigin: string;
  allowedHosts?: readonly string[];
  /**
   * INF-HLT-005: reads the readiness snapshot only. It must not run a check per request (the
   * background probe does that), so health requests cost no database or store call.
   */
  ready: () => boolean | Promise<boolean>;
  logger?: ReturnType<typeof createLogger>;
  draining?: () => boolean;
  auth?: { verifier: TokenVerifier; store: PrincipalStore };
  /** Shared rate limit (UCR-140-003). Absent => every registered route fails closed (503). */
  rateLimit?: AppRateLimit;
  authProxy?: AuthProxy;
  /** API-AUTH-002 / 004. Absent => both routes fail closed (503). */
  profiles?: CurrentProfileStore;
  /** API-PUR-ELG-001. Absent => the route fails closed (503). */
  purchaseEligibility?: PurchaseEligibilityStore;
  /** API-ORD-003. Absent => the route fails closed (503). */
  ownerOrders?: OwnerOrderReadStore;
  /** API-TKT-001 / 002. Absent => the routes fail closed (503). */
  ownerTickets?: OwnerEntryTicketReadStore;
  /** API-TKT-003: the store and the QR keyring. Absent => the route fails closed (503). */
  ownerTicketQr?: OwnerTicketQrDeps;
  /** API-ADM-ROL-001 / 002 / 003. Absent => the routes fail closed (503). */
  roleAssignments?: RoleAssignmentStore;
  /** API-ADM-ENT-SALES-001 / 002 / 003. Absent => the routes fail closed (503). */
  entryOfferingsAdmin?: EntryOfferingAdminStore;
  /** API-ADM-CNT-003 to 008 and 015. Absent => the routes fail closed (503). */
  faqItems?: FaqItemStore;
  /** API-ADM-CNT-009 to 012. Absent => the routes fail closed (503). */
  announcementAdmin?: AnnouncementAdminStore;
  /** SPEC-160 §36.3: the Audit of a Capability denial of `API-ADM-CNT-*`. Absent => those routes fail closed (503). */
  capabilityDenials?: CapabilityDenialStore;
  /** API-ADM-CNT-017 to 021. Absent => the routes fail closed (503). */
  sponsorLogos?: SponsorLogoAdminStore;
  /**
   * SPEC-160 §36.3 / §42 (`r39x_audit_write_failures_total`): counts a denial Audit that could not be written. Absent => not
   * counted.
   */
  auditWriteFailures?: AuditWriteFailureMetrics;
  /** API-ADM-CNT-001 / 002. Absent => the routes fail closed (503). */
  events?: EventAdminStore;
  /**
   * SEC-PAY-017 / INF-PRV-004 (SPEC-180 §30.1): the parsed `STRIPE_RECEIPT_ALLOWED_HOSTS`. Absent => the empty set, so
   * API-ORD-003 shows no Receipt (plan C-1a-R, R-5).
   */
  stripeReceiptAllowedHosts?: readonly string[];
  /**
   * API-PUR-ENTRY-001, API-PUR-CART-001 and API-CHK-001. The routes are registered and mounted only when the four purchase
   * dependencies are given (a partial dependency cannot be built), and the sale kinds of API-PUB-005 / API-PUR-ELG-001 follow
   * (UCR-110-004). Absent => no route (404). `checkout` is the activator a purchase start calls; `checkoutContinuation` is
   * API-CHK-001's service (the same object in production), required: API-CHK-001 is registered and mounted with the purchase
   * start (plan Q4 = A). It reads the Order through `ownerOrders`.
   */
  purchaseStart?: {
    entryPurchases: EntryPurchaseStore;
    cartPurchases: CartPurchaseStore;
    eligibility: PurchaseEligibilityStore;
    checkout: CheckoutActivator;
    checkoutContinuation: CheckoutContinuation;
  };
  /**
   * API-ORD-002 (SPEC-110 §30): the store and the Provider port that ends the payment possibility of an unpaid Checkout.
   * The route is registered and mounted only when both are given (a partial dependency cannot be built). Absent => no route (404).
   */
  orderCancellation?: { store: OrderCancellationStore; closer: CheckoutPaymentCloser };
  /** API-PUB-001..005, 012. Absent => all six fail closed (503). */
  publicContent?: PublicContentStore;
  /**
   * SEC-WEB-026 / SPEC-180 §13.2. Absent or undefined (an invalid setting) => API-PUB-012, API-ADM-CNT-019, an
   * API-ADM-CNT-020 that carries `image_url` and a PUBLISH of API-ADM-CNT-021 fail closed (503); a replay is answered without
   * it (SPEC-110 §47.1).
   */
  sponsorImageOrigins?: readonly string[] | undefined;
  /** API-QRY-005 / INF-SEC-007 (SPEC-180 §28.3). Absent => list routes fail closed (503) through requireListCursorKey. */
  listCursorKey?: CursorKey;
}
const EXPOSED_HEADERS = "X-Request-Id, Retry-After";
// SPEC-160 §17 / §22.2: an ordinary Origin / CSRF / Host refusal. No Origin or Host value is recorded.
const ORIGIN_REFUSAL = {
  level: "WARN",
  result: "REJECTED",
  failureClass: "SECURITY_FAILURE",
} as const;
function originRefused(c: Context<ApiEnvironment>): ApiFailure {
  logFailClosed(c, "request_origin", { ...ORIGIN_REFUSAL, errorCode: "AUTHORIZATION_DENIED" });
  return new ApiFailure("AUTHORIZATION_DENIED");
}
export function createApp(dependencies: AppDependencies) {
  const origin = new URL(dependencies.webOrigin).origin;
  if (origin !== dependencies.webOrigin) throw new Error("Expected exact Web origin");
  const app = new Hono<ApiEnvironment>();
  // The route registry of this release: the early classification, Stage 1 and the startup checks classify against it,
  // and the sale kinds follow it.
  const registry = releaseRouteRegistry({
    entryPurchase: dependencies.purchaseStart !== undefined,
    cartPurchase: dependencies.purchaseStart !== undefined,
    orderCancel: dependencies.orderCancellation !== undefined,
  });
  const classify = createRouteClassifier(registry);
  // The same release registry as `classify`, so it agrees with the mounted routes and notFound.
  const hasStateChangingOperation = createStateChangingPathMatcher(registry);
  // OBS-SEC-011: every refusal below knows the request's Operation, also one that precedes Stage 1 (the Host check).
  app.use("*", requestContextMiddleware({ logger: dependencies.logger, classify }));
  app.use("*", secureHeaders({ strictTransportSecurity: "max-age=63072000; includeSubDomains" }));
  // Issue #63: a thrown non-Error value becomes a fixed Error here, so it reaches app.onError.
  app.use("*", nonErrorThrowMiddleware());
  app.use("/api/v1/*", async (c, next) => {
    if (dependencies.allowedHosts && !dependencies.allowedHosts.includes(new URL(c.req.url).host)) {
      logFailClosed(c, "request_origin", { ...ORIGIN_REFUSAL, errorCode: "MALFORMED_REQUEST" });
      return errorResponse(c, "MALFORMED_REQUEST");
    }
    await next();
    return;
  });
  app.use("*", async (c, next) => {
    if (dependencies.draining?.()) return errorResponse(c, "TEMPORARY_UNAVAILABLE");
    await next();
    return;
  });
  // A 429 / 503 produced by Stage 1 precedes the CORS middleware below, but the Web origin must
  // still be able to read it (including Retry-After). Only the exact Web origin is ever echoed.
  // SEC-ABU-025. `/api/v1/*` never gets Access-Control-Allow-Credentials (SEC-API-007); the auth
  // proxy already answers its own credentialed CORS on `/auth/*`, so a Stage 1 answer there matches it.
  app.use("/api/v1/*", async (c, next) => {
    if (c.req.header("Origin") === origin) {
      c.header("Vary", "Origin");
      c.header("Access-Control-Allow-Origin", origin);
      c.header("Access-Control-Expose-Headers", EXPOSED_HEADERS);
    }
    await next();
  });
  app.use("/auth/*", async (c, next) => {
    if (c.req.header("Origin") === origin) {
      c.header("Vary", "Origin");
      c.header("Access-Control-Allow-Origin", origin);
      c.header("Access-Control-Allow-Credentials", "true");
      c.header("Access-Control-Expose-Headers", EXPOSED_HEADERS);
    }
    await next();
  });
  // Stage 1 (SEC-ABU-017): after the drain check, before any origin/CORS/body/auth/DB work.
  // SEC-ABU-033: one process-local gate serves Stage 1 (slot before the guard read) and the Stage 2 hooks.
  const verificationGate = dependencies.rateLimit?.gate ?? createVerificationGate();
  app.use(
    "*",
    createRateLimitStageOne({
      rateLimit: dependencies.rateLimit,
      gate: verificationGate,
      classify,
    }),
  );
  app.onError((error, c) => {
    // An AuthFailure, or an answer given in its place for a Profile that could not be resolved (API-PUR-ELG-001
    // STATE_CONFLICT, API-AUTH-003 CONSISTENCY_REVIEW_REQUIRED, the 500 INTERNAL_ERROR of a guarded Profile that a
    // later read cannot find): SPEC-160 section 22, the control still refused.
    const refusal =
      error instanceof AuthFailure
        ? error
        : error instanceof ApiFailure && error.cause instanceof AuthFailure
          ? error.cause
          : undefined;
    if (refusal) {
      const failureClass =
        refusal.kind === "database" || refusal.kind === "unavailable"
          ? "TEMPORARY_FAILURE"
          : refusal.kind === "consistency"
            ? "CONSISTENCY_FAILURE"
            : "SECURITY_FAILURE";
      // SPEC-160 section 17: an ordinary security rejection is WARN / REJECTED, a retryable failure WARN / FAILED and a
      // Consistency Failure ERROR / FAILED.
      logFailClosed(c, refusal.control, {
        level: failureClass === "CONSISTENCY_FAILURE" ? "ERROR" : "WARN",
        result: failureClass === "SECURITY_FAILURE" ? "REJECTED" : "FAILED",
        errorCode: error instanceof ApiFailure ? error.code : authErrorCodes[refusal.kind],
        failureClass,
      });
    }
    return errorFromException(c, error, authErrorCodes);
  });
  app.use("/api/v1/*", async (c, next) => {
    const requestOrigin = c.req.header("Origin");
    c.header("Vary", "Origin");
    if (requestOrigin && requestOrigin !== origin) throw originRefused(c);
    if (requestOrigin === origin) {
      c.header("Access-Control-Allow-Origin", origin);
      c.header("Access-Control-Expose-Headers", EXPOSED_HEADERS);
    }
    if (c.req.method === "OPTIONS") {
      const method = c.req.header("Access-Control-Request-Method") ?? "";
      const headers = (c.req.header("Access-Control-Request-Headers") ?? "")
        .toLowerCase()
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean);
      if (
        requestOrigin !== origin ||
        !["GET", "HEAD", "POST", "PATCH", "DELETE"].includes(method) ||
        headers.some(
          (h) => !["authorization", "content-type", "idempotency-key", "x-request-id"].includes(h),
        )
      )
        throw originRefused(c);
      c.header("Access-Control-Allow-Methods", "GET, HEAD, POST, PATCH, DELETE");
      c.header(
        "Access-Control-Allow-Headers",
        "Authorization, Content-Type, Idempotency-Key, X-Request-Id",
      );
      return c.body(null, 204);
    }
    // SPEC-140 section 29.2 applies to state-changing requests. A path on which this release registers no
    // state-changing Operation (GET / HEAD only, a read that takes POST (SEC-API-029), or no route at all) answers
    // 405 / 404 below (SPEC-110 section 21), so a missing Origin is not refused there; a present Origin that does
    // not match is still refused above.
    if (!["GET", "HEAD"].includes(c.req.method) && hasStateChangingOperation(c.req.path)) {
      if (
        requestOrigin !== origin ||
        (c.req.header("Sec-Fetch-Site") &&
          !["same-origin", "same-site"].includes(c.req.header("Sec-Fetch-Site") as string))
      )
        throw originRefused(c);
    }
    await next();
    return;
  });
  app.use(
    "/api/v1/*",
    bodyLimit({ maxSize: 65536, onError: (c) => errorResponse(c, "PAYLOAD_TOO_LARGE") }),
  );
  const principalHooks = dependencies.rateLimit
    ? createPrincipalRateLimitHooks(dependencies.rateLimit.limiter, {
        gate: verificationGate,
        authSubjectRef: dependencies.rateLimit.authSubjectRef,
      })
    : undefined;
  mountRpcRoutes(app, { app: dependencies, principalHooks, registry });
  if (dependencies.authProxy) {
    for (const [path, method] of Object.entries(AUTH_ROUTES)) {
      app.on([method, "OPTIONS"], `/auth/${path}`, async (c) => {
        if (
          dependencies.allowedHosts &&
          !dependencies.allowedHosts.includes(new URL(c.req.url).host)
        ) {
          logFailClosed(c, "request_origin", { ...ORIGIN_REFUSAL, errorCode: "MALFORMED_REQUEST" });
          return errorResponse(c, "MALFORMED_REQUEST");
        }
        const proxy = dependencies.authProxy;
        if (!proxy) throw new ApiFailure("TEMPORARY_UNAVAILABLE");
        // Stage 1 already ran (and failed closed without a limiter) before this handler.
        return proxy.handle(c.req.raw, {
          refused: (reason) =>
            logFailClosed(c, "request_origin", {
              ...ORIGIN_REFUSAL,
              errorCode: reason === "origin" ? "AUTHORIZATION_DENIED" : "RESOURCE_NOT_FOUND",
            }),
        });
      });
    }
  }
  app.get("/internal/health/live", (c) => c.json({ status: "ok" }));
  app.get("/internal/health/ready", async (c) => {
    try {
      if (await dependencies.ready()) return c.json({ status: "ok" });
    } catch {
      /* generic dependency failure */
    }
    return c.json({ status: "unavailable" }, 503);
  });
  app.notFound((c) => {
    // Middleware wildcards do not establish an endpoint. Reuse Hono's path
    // matching so parameterized routes have the same 405 semantics as literals.
    const paths = new TrieRouter<string>();
    for (const route of app.routes)
      if (route.method !== "ALL") paths.add("ALL", route.path, route.method);
    const methods = new Set(paths.match("ALL", c.req.path)[0].map(([method]) => method));
    if (methods.has("GET") && !c.req.path.startsWith("/auth/")) methods.add("HEAD");
    if (methods.size) {
      c.header("Allow", [...methods].sort().join(", "));
      return errorResponse(c, "METHOD_NOT_ALLOWED");
    }
    return errorResponse(c, "RESOURCE_NOT_FOUND");
  });
  // DEV-RLM-005: every mounted route must be in the rate limit registry (startup failure otherwise).
  assertMountedRoutesClassified(app.routes, classify);
  // API-RLC-004: the mounted `/auth/*` routes equal the SPEC-110 §23.1 allowlist (method, path, class).
  assertMountedAuthRoutes(app.routes, Boolean(dependencies.authProxy), classify);
  return app;
}
