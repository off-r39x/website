// SPEC-110 §6 / §14 / §28: the signed-in owner's purchase endpoints. API-PUR-ELG-001 (the own purchase eligibility
// read) is always registered. API-PUR-ENTRY-001 (the Entry purchase start) is mounted only when the app has a purchase
// start dependency, as is API-PUR-CART-001; the other purchase start Operations (-GDS-001, -KRK-001) are not. A route added here
// must also be in the release registry of ../routes.ts (DEV-RLM-005), and its Browser RPC type is declared through
// @off-r39x/api-contract (DEV-API-002). API-ORD-003 (the owner Order detail) and API-ORD-001 (the owner Order list) are
// at the end of the file.
import {
  cartPurchaseRequestSchema,
  createSelfCartPurchaseRpc,
  createSelfOrderStatusRpc,
  createSelfOrdersRpc,
  createSelfPurchaseStartRpc,
  entryPurchaseRequestSchema,
  orderListQuerySchema,
  orderListResponseSchema,
  orderRefParamSchema,
  orderStatusResponseSchema,
  type PurchaseEligibilityList,
  purchaseEligibilityRequestSchema,
  purchaseEligibilityResponseSchema,
} from "@off-r39x/api-contract";
import type { CheckoutActivator } from "@off-r39x/application";
import { AuthFailure, type PrincipalStore, type TokenVerifier } from "@off-r39x/auth";
import { BusinessProfileNotFoundError } from "@off-r39x/db";
import type { RouteRegistration } from "@off-r39x/security";
import type { MiddlewareHandler } from "hono";
import { z } from "zod";
import { type ApiEnvironment, ApiFailure } from "../failure.ts";
import { requireCapability } from "../middleware/capability.ts";
import { requireTransportIdempotency } from "../middleware/idempotency.ts";
import { validateJson } from "../middleware/json.ts";
import { requirePrincipal, requireVerifiedEmail } from "../middleware/principal.ts";
import { validateQuery } from "../middleware/query.ts";
import {
  type CursorKey,
  defineListCursor,
  listCursorBinding,
  readListCursor,
  requireListCursorKey,
} from "../pagination.ts";
import { emitPurchaseStarted } from "../purchase-started.ts";
import {
  type AppRateLimit,
  type PrincipalRateLimitHooks,
  requirePurchaseStartRateLimit,
} from "../rate-limit.ts";
import {
  type CartPurchaseItem,
  type CartPurchaseStore,
  type EligibilityResultItem,
  type EntryPurchaseStore,
  evaluateOwnPurchaseEligibility,
  listOwnOrders,
  type OwnerOrderReadStore,
  type PurchaseEligibilityStore,
  passesPurchaseStartPrecheck,
  readOwnOrderStatus,
  startCartPurchase,
  startEntryPurchase,
} from "../services/index.ts";
import { isPurchaseMounted } from "./public.ts";

export interface SelfOrdersRouteDependencies {
  readonly app: {
    readonly auth?: { verifier: TokenVerifier; store: PrincipalStore } | undefined;
    readonly purchaseEligibility?: PurchaseEligibilityStore | undefined;
    readonly rateLimit?: AppRateLimit | undefined;
    /** API-PUR-ENTRY-001 and API-PUR-CART-001. The routes are mounted only when this is given (the registry has it under the same condition). */
    readonly purchaseStart?:
      | {
          readonly entryPurchases: EntryPurchaseStore;
          readonly cartPurchases: CartPurchaseStore;
          readonly eligibility: PurchaseEligibilityStore;
          readonly checkout: CheckoutActivator;
        }
      | undefined;
  };
  readonly principalHooks: PrincipalRateLimitHooks | undefined;
  /** The release route registry of the app (routes.ts releaseRouteRegistry): the sale kinds follow it (UCR-110-004). */
  readonly registry: readonly RouteRegistration[];
}

// UCR-110-004: derived from the registry, so registering a purchase route is the only step.
const mountedKinds = (registry: readonly RouteRegistration[]) => ({
  ENTRY: isPurchaseMounted(registry, "ENTRY"),
  GOODS: isPurchaseMounted(registry, "GOODS"),
  KARAOKE: isPurchaseMounted(registry, "KARAOKE"),
});

// camelCase result -> snake_case response DTO, built field by field.
const toItem = (item: EligibilityResultItem): PurchaseEligibilityList["items"][number] => ({
  kind: item.kind,
  target_ref: item.targetRef,
  purchasable: item.purchasable,
  reasons: item.reasons,
  max_purchasable_quantity: item.maxPurchasableQuantity,
});

export function createSelfOrdersRoutes(dependencies: SelfOrdersRouteDependencies) {
  const { principalHooks } = dependencies;
  const { auth, purchaseEligibility } = dependencies.app;
  const mounted = mountedKinds(dependencies.registry);
  // Fail closed when a dependency is missing, before the Principal store is touched. SPEC-110 §24 order:
  // token, Email, Business Profile (409 here, never provisioned), purchase.start, then the body.
  const guard: MiddlewareHandler<ApiEnvironment> = async (c, next) => {
    if (!auth || !principalHooks || !purchaseEligibility)
      throw new ApiFailure("TEMPORARY_UNAVAILABLE");
    await requirePrincipal(auth.verifier, auth.store, principalHooks, {
      profileMissing: "STATE_CONFLICT",
    })(c, async () => {
      await requireVerifiedEmail()(c, async () => {
        await requireCapability("purchase.start")(c, next);
      });
    });
  };
  return createSelfOrdersRpc<ApiEnvironment>({
    requestId: (c) => c.get("requestId"),
    eligibility: {
      guard,
      body: validateJson(purchaseEligibilityRequestSchema),
      load: async (c) => {
        if (!purchaseEligibility) throw new ApiFailure("TEMPORARY_UNAVAILABLE");
        const request = purchaseEligibilityRequestSchema.parse(c.get("validatedJson"));
        // The only selector is the verified Auth Subject (DEV-API-005).
        const result = await evaluateOwnPurchaseEligibility(
          purchaseEligibility,
          c.get("principal").subject,
          request.items.map((item) => ({
            kind: item.kind,
            targetRef: item.target_ref,
            requestedQuantity: item.requested_quantity,
          })),
          mounted,
        );
        if (result.kind === "profile_missing")
          // The guard resolved the Profile, so its absence here is an internal inconsistency (PR #126 review):
          // still 409 STATE_CONFLICT, recorded as a Consistency Failure of the business_profile control.
          throw new ApiFailure("STATE_CONFLICT", {
            cause: new AuthFailure("consistency", "business_profile"),
          });
        if (result.kind === "database_unavailable")
          throw new ApiFailure("DATABASE_TEMPORARY_FAILURE");
        if (result.kind !== "ok") throw new ApiFailure("TEMPORARY_UNAVAILABLE");
        // A response the schema refuses is a producer defect (DEV-API-003): fail closed, never send it.
        const parsed = purchaseEligibilityResponseSchema.safeParse({
          items: result.items.map(toItem),
        });
        if (!parsed.success) throw new ApiFailure("INTERNAL_ERROR");
        return parsed.data;
      },
    },
  });
}

/**
 * API-PUR-ENTRY-001 (SPEC-110 §24, §24.1, §28; SEC-ABU-029). Mounted only when the app has a purchase start dependency.
 * Order: token, Email, Business Profile, `purchase.start`, the body, then admission: the Idempotency-Key, the read-only
 * pre-check (the ELG judgement; it only decides whether Stage 3 is evaluated, never the answer), Stage 3, and the
 * Transaction. The service calls Checkout after Transaction A has committed.
 */
export function createEntryPurchaseRoutes(dependencies: SelfOrdersRouteDependencies) {
  const { principalHooks } = dependencies;
  const { auth, purchaseStart, rateLimit } = dependencies.app;
  const mounted = mountedKinds(dependencies.registry);
  const parse = (c: { get: (key: "validatedJson") => unknown }) =>
    entryPurchaseRequestSchema.parse(c.get("validatedJson"));
  // Fail closed when a dependency is missing, before the Principal store is touched.
  const guard: MiddlewareHandler<ApiEnvironment> = async (c, next) => {
    if (!auth || !principalHooks || !purchaseStart) throw new ApiFailure("TEMPORARY_UNAVAILABLE");
    await requirePrincipal(
      auth.verifier,
      auth.store,
      principalHooks,
    )(c, async () => {
      await requireVerifiedEmail()(c, async () => {
        await requireCapability("purchase.start")(c, next);
      });
    });
  };
  // API-IDM-005 (D-9): the digest covers exactly the validated body; no query is read.
  const idempotency = requireTransportIdempotency("API-PUR-ENTRY-001", (c) => {
    const request = parse(c);
    return {
      params: {},
      query: {},
      body: { offering_ref: request.offering_ref, quantity: request.quantity },
    };
  });
  const stageThree = (): MiddlewareHandler<ApiEnvironment> => {
    // Stage 1 already answered 503 without a limiter, so this is unreachable in a wired app.
    if (!rateLimit || !purchaseStart) throw new ApiFailure("TEMPORARY_UNAVAILABLE");
    const { eligibility } = purchaseStart;
    return requirePurchaseStartRateLimit(rateLimit.limiter, {
      eligibility: async (c) => {
        const request = parse(c);
        const requested = [
          {
            kind: "ENTRY" as const,
            targetRef: request.offering_ref,
            requestedQuantity: request.quantity,
          },
        ];
        const result = await evaluateOwnPurchaseEligibility(
          eligibility,
          c.get("principal").subject,
          requested,
          mounted,
        );
        // A result that could not be determined is never "not purchasable" (REL-DB-009).
        if (result.kind === "database_unavailable")
          throw new ApiFailure("DATABASE_TEMPORARY_FAILURE");
        if (result.kind === "undeterminable") throw new ApiFailure("TEMPORARY_UNAVAILABLE");
        // The Principal is resolved, so a missing Profile here is a consistency defect (500). SPEC-160 section 22.2:
        // the Business Profile could not be resolved, so it is also one business_profile event (written by onError).
        if (result.kind !== "ok")
          throw new ApiFailure("INTERNAL_ERROR", {
            cause: new AuthFailure("consistency", "business_profile"),
          });
        // SEC-ABU-029: all purchasable and the total within BR-SAL-011; a larger total skips Stage 3.
        return passesPurchaseStartPrecheck(result.items, requested);
      },
      referencesOf: (c) => ({ offering_ref: parse(c).offering_ref }),
    });
  };
  const admission: MiddlewareHandler<ApiEnvironment> = async (c, next) => {
    await idempotency(c, async () => {
      await stageThree()(c, next);
    });
  };
  return createSelfPurchaseStartRpc<ApiEnvironment>({
    requestId: (c) => c.get("requestId"),
    entry: {
      guard,
      body: validateJson(entryPurchaseRequestSchema),
      admission,
      start: async (c) => {
        const transport = c.get("transportIdempotency");
        if (!purchaseStart || transport?.operationId !== "API-PUR-ENTRY-001")
          throw new ApiFailure("INTERNAL_ERROR");
        const request = parse(c);
        const result = await startEntryPurchase(
          {
            store: purchaseStart.entryPurchases,
            checkout: purchaseStart.checkout,
            recordPurchaseStart: (notice) => emitPurchaseStarted(c, notice),
          },
          {
            principalProfileRef: transport.principalProfileRef,
            keyDigest: transport.keyDigest,
            requestDigest: transport.requestDigest,
            offeringRef: request.offering_ref,
            quantity: request.quantity,
          },
        ).catch((error: unknown) => {
          // Transaction A could not lock the Profile the guard resolved: still 500 INTERNAL_ERROR, recorded as a
          // Consistency Failure of the business_profile control (SPEC-160 section 22.2). Other defects are unchanged.
          if (error instanceof BusinessProfileNotFoundError)
            throw new ApiFailure("INTERNAL_ERROR", {
              cause: new AuthFailure("consistency", "business_profile"),
            });
          throw error;
        });
        if (result.kind === "success") return { created: result.status === 201, data: result.data };
        // SPEC-110 §51: an unknown commit result is never reported as a success.
        if (result.kind === "commit_unknown") throw new ApiFailure("DATABASE_TEMPORARY_FAILURE");
        // The Conflict codes carry no details (UCR-110-016).
        throw new ApiFailure(result.code);
      },
    },
  });
}

/**
 * API-PUR-CART-001 (SPEC-110 §24, §24.1, §28; SEC-ABU-013, SEC-ABU-029). Mounted with the Entry purchase. The same order
 * as the Entry purchase; the pre-check judges every Item and Stage 3 evaluates all distinct references (offering_ref and
 * goods_ref) as one atomic evaluation, only when every Item is purchasable. A rejection carries `item_failures`.
 */
export function createCartPurchaseRoutes(dependencies: SelfOrdersRouteDependencies) {
  const { principalHooks } = dependencies;
  const { auth, purchaseStart, rateLimit } = dependencies.app;
  const mounted = mountedKinds(dependencies.registry);
  const parse = (c: { get: (key: "validatedJson") => unknown }) =>
    cartPurchaseRequestSchema.parse(c.get("validatedJson"));
  const guard: MiddlewareHandler<ApiEnvironment> = async (c, next) => {
    if (!auth || !principalHooks || !purchaseStart) throw new ApiFailure("TEMPORARY_UNAVAILABLE");
    await requirePrincipal(
      auth.verifier,
      auth.store,
      principalHooks,
    )(c, async () => {
      await requireVerifiedEmail()(c, async () => {
        await requireCapability("purchase.start")(c, next);
      });
    });
  };
  // API-IDM-005 (plan D-1): the digest covers exactly the validated body, the Items in the order given; no query is read.
  const idempotency = requireTransportIdempotency("API-PUR-CART-001", (c) => ({
    params: {},
    query: {},
    body: {
      items: parse(c).items.map((item) =>
        item.kind === "ENTRY"
          ? { kind: item.kind, offering_ref: item.offering_ref, quantity: item.quantity }
          : { kind: item.kind, goods_ref: item.goods_ref, quantity: item.quantity },
      ),
    },
  }));
  const stageThree = (): MiddlewareHandler<ApiEnvironment> => {
    if (!rateLimit || !purchaseStart) throw new ApiFailure("TEMPORARY_UNAVAILABLE");
    const { eligibility } = purchaseStart;
    return requirePurchaseStartRateLimit(rateLimit.limiter, {
      eligibility: async (c) => {
        const requested = parse(c).items.map((item) => ({
          kind: item.kind,
          targetRef: item.kind === "ENTRY" ? item.offering_ref : item.goods_ref,
          requestedQuantity: item.quantity,
        }));
        const result = await evaluateOwnPurchaseEligibility(
          eligibility,
          c.get("principal").subject,
          requested,
          mounted,
        );
        // A result that could not be determined is never "not purchasable" (REL-DB-009).
        if (result.kind === "database_unavailable")
          throw new ApiFailure("DATABASE_TEMPORARY_FAILURE");
        if (result.kind === "undeterminable") throw new ApiFailure("TEMPORARY_UNAVAILABLE");
        if (result.kind !== "ok")
          throw new ApiFailure("INTERNAL_ERROR", {
            cause: new AuthFailure("consistency", "business_profile"),
          });
        // SEC-ABU-029: all purchasable and the total within BR-SAL-011; a larger total skips Stage 3.
        return passesPurchaseStartPrecheck(result.items, requested);
      },
      // The references are already distinct and lower-cased by the request schema; a kind with none is left out.
      referencesOf: (c) => {
        const items = parse(c).items;
        const offerings = items.flatMap((item) =>
          item.kind === "ENTRY" ? [item.offering_ref] : [],
        );
        const goods = items.flatMap((item) => (item.kind === "GOODS" ? [item.goods_ref] : []));
        return {
          ...(offerings.length > 0 ? { offering_ref: offerings } : {}),
          ...(goods.length > 0 ? { goods_ref: goods } : {}),
        };
      },
    });
  };
  const admission: MiddlewareHandler<ApiEnvironment> = async (c, next) => {
    await idempotency(c, async () => {
      await stageThree()(c, next);
    });
  };
  return createSelfCartPurchaseRpc<ApiEnvironment>({
    requestId: (c) => c.get("requestId"),
    cart: {
      guard,
      body: validateJson(cartPurchaseRequestSchema),
      admission,
      start: async (c) => {
        const transport = c.get("transportIdempotency");
        if (!purchaseStart || transport?.operationId !== "API-PUR-CART-001")
          throw new ApiFailure("INTERNAL_ERROR");
        const items: CartPurchaseItem[] = parse(c).items.map((item) =>
          item.kind === "ENTRY"
            ? { kind: item.kind, offeringRef: item.offering_ref, quantity: item.quantity }
            : { kind: item.kind, goodsRef: item.goods_ref, quantity: item.quantity },
        );
        const result = await startCartPurchase(
          {
            store: purchaseStart.cartPurchases,
            checkout: purchaseStart.checkout,
            recordPurchaseStart: (notice) => emitPurchaseStarted(c, notice),
          },
          {
            principalProfileRef: transport.principalProfileRef,
            keyDigest: transport.keyDigest,
            requestDigest: transport.requestDigest,
            items,
          },
        ).catch((error: unknown) => {
          if (error instanceof BusinessProfileNotFoundError)
            throw new ApiFailure("INTERNAL_ERROR", {
              cause: new AuthFailure("consistency", "business_profile"),
            });
          throw error;
        });
        if (result.kind === "success") return { created: result.status === 201, data: result.data };
        // SPEC-110 §51: an unknown commit result is never reported as a success.
        if (result.kind === "commit_unknown") throw new ApiFailure("DATABASE_TEMPORARY_FAILURE");
        if (result.kind === "rejected" && result.code === "STATE_CONFLICT" && result.details)
          throw new ApiFailure("STATE_CONFLICT", { details: result.details });
        throw new ApiFailure(result.code);
      },
    },
  });
}

// API-ORD-001 (D-2): the one sort key is `created_at` to the microsecond (UTC), not the millisecond of the wire value, so
// Orders in the same millisecond are neither skipped nor repeated.
const MICROSECOND_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const orderListCursor = defineListCursor({
  operationId: "API-ORD-001",
  keys: z.tuple([z.string().regex(MICROSECOND_UTC)]),
});

// The key schema above guarantees a string; the check narrows the type the cursor codec widens to a scalar.
function sortKeyOf(keys: readonly unknown[]): string {
  const [key] = keys;
  if (typeof key !== "string") throw new ApiFailure("VALIDATION_FAILED");
  return key;
}

export interface OwnerOrderRouteDependencies {
  readonly app: {
    readonly auth?: { verifier: TokenVerifier; store: PrincipalStore } | undefined;
    /** API-ORD-003. Absent => the route fails closed (503). */
    readonly ownerOrders?: OwnerOrderReadStore | undefined;
    /** API-ORD-001. Absent => the list fails closed (503), the first page included. */
    readonly listCursorKey?: CursorKey | undefined;
    /** SEC-PAY-017 / INF-PRV-004. Absent => the empty set: no Receipt is shown, the rest is answered (plan R-5). */
    readonly stripeReceiptAllowedHosts?: readonly string[] | undefined;
  };
  readonly principalHooks: PrincipalRateLimitHooks | undefined;
}

/**
 * API-ORD-003 (SPEC-110 §31, §24, UCR-110-019): the owner's Order detail / Purchase Status. Order: token, Email,
 * Business Profile (403 when there is none; nothing is read), `orders.self.read`, then the Path. No query is read
 * (an unknown one is ignored), nothing is written, and the owner is the verified Principal's Profile only (DEV-API-005).
 *
 * API-ORD-001 (SPEC-110 §12, §31): the owner's Order list. Order: the list cursor key (503 when absent, before the Principal
 * store), token, Email, Business Profile, `orders.self.read`, then the query, the cursor (400, never the first page) and
 * the read. The cursor is bound to the Operation and to the Principal's Profile (API-QRY-005).
 */
export function createOwnerOrderRoutes(dependencies: OwnerOrderRouteDependencies) {
  const { principalHooks } = dependencies;
  const { auth, ownerOrders, listCursorKey } = dependencies.app;
  const receiptAllowedHosts = dependencies.app.stripeReceiptAllowedHosts ?? [];
  // Fail closed when a dependency is missing, before the Principal store is touched.
  const guard: MiddlewareHandler<ApiEnvironment> = async (c, next) => {
    if (!auth || !principalHooks || !ownerOrders) throw new ApiFailure("TEMPORARY_UNAVAILABLE");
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
  const listGuard: MiddlewareHandler<ApiEnvironment> = async (c, next) => {
    if (!auth || !principalHooks || !ownerOrders) throw new ApiFailure("TEMPORARY_UNAVAILABLE");
    requireListCursorKey(listCursorKey);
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
  const listQuery = validateQuery(orderListQuerySchema);
  return createSelfOrderStatusRpc<ApiEnvironment>({
    requestId: (c) => c.get("requestId"),
    list: {
      guard: listGuard,
      query: listQuery,
      load: async (c) => {
        if (!ownerOrders) throw new ApiFailure("TEMPORARY_UNAVAILABLE");
        const query = listQuery.read(c);
        const key = requireListCursorKey(listCursorKey);
        // The owner is the verified Principal's Profile only, and it binds the cursor (DEV-API-005, API-QRY-005).
        const scope = { profile_ref: c.get("principal").profileRef };
        // A rejected cursor is a 400 here, before the database: never the first page.
        const position = readListCursor(orderListCursor, key, query, scope);
        const result = await listOwnOrders(ownerOrders, {
          profileRef: scope.profile_ref,
          after: position && { createdAt: sortKeyOf(position.keys), orderRef: position.publicRef },
          limit: query.limit,
        });
        if (result.kind === "temporary") throw new ApiFailure(result.code);
        if (result.kind !== "success") throw new ApiFailure("INTERNAL_ERROR");
        const { items, next } = result.data;
        // An unencodable position (a sort key of the wrong form) throws: a producer defect, 500.
        const nextCursor = next
          ? orderListCursor.encode(
              key,
              { keys: [next.createdAt], publicRef: next.orderRef },
              listCursorBinding(query, scope),
            )
          : null;
        // A response the schema refuses is a producer defect (DEV-API-003): fail closed, never send it.
        const parsed = orderListResponseSchema.safeParse({
          items,
          page: { next_cursor: nextCursor, has_more: nextCursor !== null },
        });
        if (!parsed.success) throw new ApiFailure("INTERNAL_ERROR");
        return parsed.data;
      },
    },
    detail: {
      guard,
      load: async (c) => {
        if (!ownerOrders) throw new ApiFailure("TEMPORARY_UNAVAILABLE");
        const orderRef = orderRefParamSchema.safeParse(c.req.param("order_ref"));
        if (!orderRef.success) throw new ApiFailure("VALIDATION_FAILED");
        const result = await readOwnOrderStatus(
          ownerOrders,
          { profileRef: c.get("principal").profileRef, orderRef: orderRef.data },
          receiptAllowedHosts,
        );
        if (result.kind === "rejected") throw new ApiFailure(result.code);
        if (result.kind === "temporary") throw new ApiFailure(result.code);
        if (result.kind !== "success") throw new ApiFailure("INTERNAL_ERROR");
        // A response the schema refuses is a producer defect (DEV-API-003): fail closed, never send it.
        const parsed = orderStatusResponseSchema.safeParse(result.data);
        if (!parsed.success) throw new ApiFailure("INTERNAL_ERROR");
        return parsed.data;
      },
    },
  });
}
