// SPEC-110 §29 API-CHK-001: the signed-in owner starts or resumes the Checkout of an Order. Mounted only when the app has a
// purchase start dependency (plan Q4 = A); the route registry has the route under the same condition (DEV-RLM-005). Its Browser
// RPC type is declared through @off-r39x/api-contract (DEV-API-002).
//
// Order (SPEC-110 §24, §24.1, API-IDM-011 4., SEC-ABU-029): the dependencies (503, before the Principal store is touched), token,
// Email, Business Profile, `orders.self.read`, the body, the path (400), the owner-safe lookup of the Order (404 for a missing
// or another Profile's Order; Stage 3 is not consumed), the Idempotency-Key (400), Stage 3 on `order_ref`, then the service.
import {
  checkoutRequestSchema,
  checkoutResponseSchema,
  createSelfCheckoutRpc,
  orderRefParamSchema,
} from "@off-r39x/api-contract";
import type { PrincipalStore, TokenVerifier } from "@off-r39x/auth";
import type { Context, MiddlewareHandler } from "hono";
import { type ApiEnvironment, ApiFailure } from "../failure.ts";
import { requireCapability } from "../middleware/capability.ts";
import { requireTransportIdempotency } from "../middleware/idempotency.ts";
import { validateJson } from "../middleware/json.ts";
import { requirePrincipal, requireVerifiedEmail } from "../middleware/principal.ts";
import {
  type AppRateLimit,
  type PrincipalRateLimitHooks,
  requireResourceRateLimit,
} from "../rate-limit.ts";
import type { CheckoutContinuation, OwnerOrderReadStore } from "../services/index.ts";

export interface CheckoutRouteDependencies {
  readonly app: {
    readonly auth?: { verifier: TokenVerifier; store: PrincipalStore } | undefined;
    readonly rateLimit?: AppRateLimit | undefined;
    /** The owner-safe read of the Order (the same port as API-ORD-003). */
    readonly ownerOrders?: OwnerOrderReadStore | undefined;
    /** The route is mounted with a purchase start dependency, and answers 503 without its `checkoutContinuation`. */
    readonly purchaseStart?:
      | { readonly checkoutContinuation?: CheckoutContinuation | undefined }
      | undefined;
  };
  readonly principalHooks: PrincipalRateLimitHooks | undefined;
}

export function createCheckoutRoutes(dependencies: CheckoutRouteDependencies) {
  const { principalHooks } = dependencies;
  const { auth, ownerOrders, rateLimit } = dependencies.app;
  const continuation = dependencies.app.purchaseStart?.checkoutContinuation;
  // Fail closed when a dependency is missing, before the Principal store is touched.
  const guard: MiddlewareHandler<ApiEnvironment> = async (c, next) => {
    if (!auth || !principalHooks || !ownerOrders || !continuation || !rateLimit)
      throw new ApiFailure("TEMPORARY_UNAVAILABLE");
    await requirePrincipal(
      auth.verifier,
      auth.store,
      principalHooks,
    )(c, async () => {
      await requireVerifiedEmail()(c, async () => {
        await requireCapability("orders.self.read")(c, next);
      });
    });
  };
  const orderRefOf = (c: Context<ApiEnvironment>): string => {
    const parsed = orderRefParamSchema.safeParse(c.req.param("order_ref"));
    if (!parsed.success) throw new ApiFailure("VALIDATION_FAILED");
    return parsed.data;
  };
  // API-IDM-005: the digest covers the lower-case path parameter, no query and the empty body.
  const idempotency = requireTransportIdempotency("API-CHK-001", (c) => ({
    params: { order_ref: orderRefOf(c) },
    query: {},
    body: {},
  }));
  const lookup: MiddlewareHandler<ApiEnvironment> = async (c, next) => {
    if (!ownerOrders) throw new ApiFailure("TEMPORARY_UNAVAILABLE");
    // Acceptance 51: the path is validated before anything is read.
    const orderRef = orderRefOf(c);
    const found = await ownerOrders.readOwnerOrder({
      profileRef: c.get("principal").profileRef,
      orderRef,
    });
    if (found.kind === "unavailable") throw new ApiFailure("DATABASE_TEMPORARY_FAILURE");
    // A missing Order and another Profile's Order are the same answer (AR-OWN-007), and Stage 3 is not consumed.
    if (found.kind === "not_found") throw new ApiFailure("RESOURCE_NOT_FOUND");
    // §29 names no Karaoke Checkout here: nothing is written and the Provider is not called (plan Q9).
    if (found.order.purpose === "KARAOKE_PURCHASE") throw new ApiFailure("INTERNAL_ERROR");
    await next();
  };
  const stageThree = (): MiddlewareHandler<ApiEnvironment> => {
    // The guard already answered 503 without a limiter, so this is unreachable in a wired app.
    if (!rateLimit) throw new ApiFailure("TEMPORARY_UNAVAILABLE");
    return requireResourceRateLimit(rateLimit.limiter, (c) => ({ order_ref: orderRefOf(c) }));
  };
  const admission: MiddlewareHandler<ApiEnvironment> = async (c, next) => {
    await lookup(c, async () => {
      await idempotency(c, async () => {
        await stageThree()(c, next);
      });
    });
  };
  return createSelfCheckoutRpc<ApiEnvironment>({
    requestId: (c) => c.get("requestId"),
    checkout: {
      guard,
      body: validateJson(checkoutRequestSchema),
      admission,
      start: async (c) => {
        const transport = c.get("transportIdempotency");
        if (!continuation || transport?.operationId !== "API-CHK-001")
          throw new ApiFailure("INTERNAL_ERROR");
        const result = await continuation.continueCheckout({
          orderRef: orderRefOf(c),
          principalProfileRef: transport.principalProfileRef,
          claim: {
            operationId: transport.operationId,
            keyDigest: transport.keyDigest,
            requestDigest: transport.requestDigest,
          },
        });
        if (result.kind === "success") {
          // A response the schema refuses is a producer defect (DEV-API-003): fail closed, never send it.
          const parsed = checkoutResponseSchema.safeParse(result.data);
          if (!parsed.success) throw new ApiFailure("INTERNAL_ERROR");
          return parsed.data;
        }
        if (result.kind === "rejected" || result.kind === "temporary")
          throw new ApiFailure(result.code);
        // commit_unknown (not produced here) is retryable; a defect or a Provider refusal is 500 (retryable false).
        throw new ApiFailure(
          result.kind === "commit_unknown" ? "DATABASE_TEMPORARY_FAILURE" : "INTERNAL_ERROR",
        );
      },
    },
  });
}
