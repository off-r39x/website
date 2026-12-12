// SPEC-110 §30 API-ORD-002: the signed-in owner's cancellation of an Order that has not been paid. Mounted only when the
// app has an order cancellation dependency (the Provider port and the store); the route registry has the route under
// the same condition (DEV-RLM-005). Its Browser RPC type is declared through @off-r39x/api-contract (DEV-API-002).
//
// Order (SPEC-110 §24, §24.1, API-IDM-011 4., SEC-ABU-029): the dependencies (503, before the Principal store is
// touched), token, Email, Business Profile, `orders.self.read`, the body, the path (400), the owner-safe lookup of the
// Order (404 for a missing or another Profile's Order; Stage 3 is not consumed), the Idempotency-Key (400), Stage 3 on
// `order_ref`, then the service.
import {
  createSelfOrderCancelRpc,
  orderCancelRequestSchema,
  orderCancelResponseSchema,
  orderRefParamSchema,
} from "@off-r39x/api-contract";
import type { CheckoutPaymentCloser } from "@off-r39x/application";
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
import { emitReviewLifecycle } from "../review-lifecycle.ts";
import {
  type CancelContext,
  cancelOwnOrder,
  type OrderCancellationStore,
  type OwnerOrderReadStore,
} from "../services/index.ts";

export interface OrderCancelRouteDependencies {
  readonly app: {
    readonly auth?: { verifier: TokenVerifier; store: PrincipalStore } | undefined;
    readonly rateLimit?: AppRateLimit | undefined;
    /** API-ORD-003 / API-ORD-002: the Order read that builds the answer. */
    readonly ownerOrders?: OwnerOrderReadStore | undefined;
    /** API-ORD-002. The route is mounted only when this is given. */
    readonly orderCancellation?:
      | { readonly store: OrderCancellationStore; readonly closer: CheckoutPaymentCloser }
      | undefined;
  };
  readonly principalHooks: PrincipalRateLimitHooks | undefined;
}

// What the owner-safe lookup found, per request (the Hono context is one object for the whole request).
const lookups = new WeakMap<object, CancelContext>();

export function createOrderCancelRoutes(dependencies: OrderCancelRouteDependencies) {
  const { principalHooks } = dependencies;
  const { auth, ownerOrders, orderCancellation, rateLimit } = dependencies.app;
  // Fail closed when a dependency is missing, before the Principal store is touched.
  const guard: MiddlewareHandler<ApiEnvironment> = async (c, next) => {
    if (!auth || !principalHooks || !ownerOrders || !orderCancellation || !rateLimit)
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
  const idempotency = requireTransportIdempotency("API-ORD-002", (c) => ({
    params: { order_ref: orderRefOf(c) },
    query: {},
    body: {},
  }));
  const lookup: MiddlewareHandler<ApiEnvironment> = async (c, next) => {
    if (!orderCancellation) throw new ApiFailure("TEMPORARY_UNAVAILABLE");
    // Acceptance 51: the path is validated before anything is read.
    const orderRef = orderRefOf(c);
    const found = await orderCancellation.store.readCancellationContext({
      profileRef: c.get("principal").profileRef,
      orderRef,
    });
    if (found.kind === "unavailable") throw new ApiFailure("DATABASE_TEMPORARY_FAILURE");
    // A missing Order and another Profile's Order are the same answer (AR-OWN-007), and Stage 3 is not consumed.
    if (found.kind === "not_found") throw new ApiFailure("RESOURCE_NOT_FOUND");
    lookups.set(c, found.order);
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
  return createSelfOrderCancelRpc<ApiEnvironment>({
    requestId: (c) => c.get("requestId"),
    cancel: {
      guard,
      body: validateJson(orderCancelRequestSchema),
      admission,
      cancel: async (c) => {
        const transport = c.get("transportIdempotency");
        const context = lookups.get(c);
        if (
          !orderCancellation ||
          !ownerOrders ||
          context === undefined ||
          transport?.operationId !== "API-ORD-002"
        )
          throw new ApiFailure("INTERNAL_ERROR");
        const profileRef = c.get("principal").profileRef;
        const result = await cancelOwnOrder(
          { store: orderCancellation.store, owner: ownerOrders, closer: orderCancellation.closer },
          {
            claim: {
              principalProfileRef: transport.principalProfileRef,
              operationId: transport.operationId,
              keyDigest: transport.keyDigest,
              requestDigest: transport.requestDigest,
            },
            profileRef,
            orderRef: orderRefOf(c),
            context,
          },
        );
        if (result.kind === "success") {
          // A response the schema refuses is a producer defect (DEV-API-003): fail closed, never send it.
          const parsed = orderCancelResponseSchema.safeParse(result.data);
          if (!parsed.success) throw new ApiFailure("INTERNAL_ERROR");
          return parsed.data;
        }
        if (result.kind === "consistency_review_required") {
          // The Cases are committed (OBS-REC-007): one event per Case, Entry before Goods, then the fixed 409. The actor is
          // the Business Profile (SPEC-160 §19.1), not the auth-subject fingerprint.
          for (const review of result.reviews)
            emitReviewLifecycle(c, review, { actorRef: profileRef });
          throw new ApiFailure("CONSISTENCY_REVIEW_REQUIRED");
        }
        if (result.kind === "rejected" || result.kind === "temporary")
          throw new ApiFailure(result.code);
        // commit_unknown (not produced here) and a defect are never reported as a success.
        throw new ApiFailure(
          result.kind === "commit_unknown" ? "DATABASE_TEMPORARY_FAILURE" : "INTERNAL_ERROR",
        );
      },
    },
  });
}
