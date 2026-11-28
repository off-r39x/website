// SPEC-110 §6 / §14 / §28: the signed-in owner's purchase endpoints. Only API-PUR-ELG-001 (the own purchase
// eligibility read) is registered; the purchase start Operations (API-PUR-ENTRY-001, -CART-001, -GDS-001,
// -KRK-001) are not. A route added here must also be registered in ../routes.ts ROUTES (DEV-RLM-005), and its
// Browser RPC type is declared through @off-r39x/api-contract (DEV-API-002).
import {
  createSelfOrdersRpc,
  type PurchaseEligibilityList,
  purchaseEligibilityRequestSchema,
  purchaseEligibilityResponseSchema,
} from "@off-r39x/api-contract";
import type { PrincipalStore, TokenVerifier } from "@off-r39x/auth";
import { classifyDatabaseError } from "@off-r39x/db";
import type { MiddlewareHandler } from "hono";
import { type ApiEnvironment, ApiFailure } from "../failure.ts";
import { requireCapability } from "../middleware/capability.ts";
import { validateJson } from "../middleware/json.ts";
import { requirePrincipal, requireVerifiedEmail } from "../middleware/principal.ts";
import type { PrincipalRateLimitHooks } from "../rate-limit.ts";
import { ROUTES } from "../routes.ts";
import type { PurchaseEligibilityStore } from "../services/index.ts";
import { type EligibilityResultItem, evaluateOwnPurchaseEligibility } from "../services/index.ts";
import { isPurchaseMounted } from "./public.ts";

export interface SelfOrdersRouteDependencies {
  readonly app: {
    readonly auth?: { verifier: TokenVerifier; store: PrincipalStore } | undefined;
    readonly purchaseEligibility?: PurchaseEligibilityStore | undefined;
  };
  readonly principalHooks: PrincipalRateLimitHooks | undefined;
}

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
  // UCR-110-004: derived once from the registry, so registering a purchase route is the only step.
  const mounted = {
    ENTRY: isPurchaseMounted(ROUTES, "ENTRY"),
    GOODS: isPurchaseMounted(ROUTES, "GOODS"),
    KARAOKE: isPurchaseMounted(ROUTES, "KARAOKE"),
  };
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
        ).catch((error: unknown) => {
          // API-PUR-ELG-001 Safety: a result the database left undeterminable is the existing 503. A statement
          // timeout (57014) is one here, although the shared classification answers it 500 (user decision).
          if (classifyDatabaseError(error).kind === "statement_timeout")
            throw new ApiFailure("DATABASE_TEMPORARY_FAILURE");
          throw error;
        });
        if (result.kind === "profile_missing") throw new ApiFailure("STATE_CONFLICT");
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
