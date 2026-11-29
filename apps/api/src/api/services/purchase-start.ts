// SPEC-110 API-PUR-ENTRY-001 / API-PUR-CART-001 (Compatibility) application service: the purchase start primitive,
// shared by the Entry purchase and (later) the Cart, and the Entry adapter. No hono, ApiFailure, routes or middleware
// here (DEV-DEP-001): the route maps these results to HTTP. Transaction A (the repository) commits first; only then is
// the Checkout port called, outside any DB transaction (REL-PAY-001, REL-PAY-002, DB-TXN-003). A 23505 or any other
// throw of the store or the port is not caught here (the route answers 500, never an existing Order or a 409).
import type { EntryPurchaseStart } from "@off-r39x/api-contract";
import {
  type ActivatedCheckout,
  type CheckoutActivationFailureCode,
  type CheckoutActivator,
  derivePurchaseCauseKey,
} from "@off-r39x/application";
import type { PurchaseReason } from "@off-r39x/domain";
import type { ServiceResult } from "./result.ts";

type ItemFailure = {
  kind: "ENTRY";
  targetRef: string;
  reasons: readonly PurchaseReason[];
};

/** The port, declared structurally (the repository in packages/db satisfies it). */
export type EntryPurchaseStore = {
  acquireEntryAllocationAndCreateOrder(input: {
    principalProfileRef: string;
    purchaseCauseKey: string;
    items: readonly { kind: "ENTRY"; offeringRef: string; quantity: number }[];
    idempotency: {
      operationId: "API-PUR-ENTRY-001" | "API-PUR-CART-001";
      keyDigest: Uint8Array;
      requestDigest: Uint8Array;
    };
  }): Promise<
    | {
        status: "created" | "replay" | "existing";
        order: {
          orderRef: string;
          state: string;
          purpose: string;
          currency: string;
          totalAmount: string;
        };
      }
    | { status: "reused" }
    | { status: "rejected"; itemFailures: readonly ItemFailure[] }
    | { status: "commit_unknown" }
    | { status: "unavailable" }
  >;
};

export type PurchaseStartInput = {
  operationId: "API-PUR-ENTRY-001" | "API-PUR-CART-001";
  principalProfileRef: string;
  keyDigest: Uint8Array;
  requestDigest: Uint8Array;
  items: readonly { kind: "ENTRY"; offeringRef: string; quantity: number }[];
};

export type PurchaseStartOutcome =
  | {
      kind: "started";
      created: boolean;
      orderRef: string;
      orderState: "AWAITING_PAYMENT";
      checkout: ActivatedCheckout;
    }
  | { kind: "rejected"; itemFailures: readonly ItemFailure[] }
  | { kind: "reused" }
  | { kind: "checkout_failed"; code: CheckoutActivationFailureCode }
  | { kind: "database_unavailable" }
  | { kind: "commit_unknown" };

/** The primitive: cause key, transaction A, then (after its commit) the Checkout port. */
export async function startPurchase(
  deps: { store: EntryPurchaseStore; checkout: CheckoutActivator },
  input: PurchaseStartInput,
): Promise<PurchaseStartOutcome> {
  const items = input.items.map((item) => ({
    kind: item.kind,
    offeringRef: item.offeringRef,
    quantity: item.quantity,
  }));
  const result = await deps.store.acquireEntryAllocationAndCreateOrder({
    principalProfileRef: input.principalProfileRef,
    purchaseCauseKey: derivePurchaseCauseKey({
      principalProfileRef: input.principalProfileRef,
      keyDigest: input.keyDigest,
      items: items.map((item) => ({
        kind: item.kind,
        ref: item.offeringRef,
        quantity: item.quantity,
      })),
    }),
    items,
    idempotency: {
      operationId: input.operationId,
      keyDigest: input.keyDigest,
      requestDigest: input.requestDigest,
    },
  });
  switch (result.status) {
    case "rejected":
      return { kind: "rejected", itemFailures: result.itemFailures };
    case "reused":
      return { kind: "reused" };
    case "unavailable":
      return { kind: "database_unavailable" };
    case "commit_unknown":
      return { kind: "commit_unknown" };
    case "created":
    case "replay":
    case "existing": {
      // §29 step 2 / 7: the port decides (a terminal Order is a state conflict); a replay calls it again.
      const outcome = await deps.checkout.activate({
        orderRef: result.order.orderRef,
        principalProfileRef: input.principalProfileRef,
      });
      if (outcome.kind === "failed") return { kind: "checkout_failed", code: outcome.code };
      return {
        kind: "started",
        created: result.status === "created",
        orderRef: result.order.orderRef,
        orderState: outcome.orderState,
        checkout: outcome.checkout,
      };
    }
  }
}

/**
 * API-PUR-ENTRY-001 Conflict (UCR-110-016): the code of the first reason of the single failed Item. Reasons that an
 * Entry purchase cannot produce (Karaoke only, or none) are a defect: they throw, no code is guessed.
 */
export function entryPurchaseFailureCode(
  reasons: readonly PurchaseReason[],
):
  | "RESOURCE_NOT_FOUND"
  | "STATE_CONFLICT"
  | "BUSINESS_OPPORTUNITY_EXPIRED"
  | "SOLD_OUT"
  | "PURCHASE_LIMIT_EXCEEDED" {
  const first = reasons[0];
  switch (first) {
    case "NOT_PUBLIC_OR_NOT_FOUND":
      return "RESOURCE_NOT_FOUND";
    case "SALES_NOT_STARTED":
    case "SALES_STOPPED":
      return "STATE_CONFLICT";
    case "SALES_CLOSED":
      return "BUSINESS_OPPORTUNITY_EXPIRED";
    case "SOLD_OUT":
    case "INSUFFICIENT_QUANTITY":
      return "SOLD_OUT";
    case "PURCHASE_LIMIT_EXCEEDED":
      return "PURCHASE_LIMIT_EXCEEDED";
    default:
      throw new Error("Entry purchase rejected with a reason it cannot produce");
  }
}

/** The Entry adapter: one Item through the primitive, mapped to the Entry response and failures. */
export async function startEntryPurchase(
  deps: { store: EntryPurchaseStore; checkout: CheckoutActivator },
  input: {
    principalProfileRef: string;
    keyDigest: Uint8Array;
    requestDigest: Uint8Array;
    offeringRef: string;
    quantity: number;
  },
): Promise<ServiceResult<EntryPurchaseStart>> {
  const outcome = await startPurchase(deps, {
    operationId: "API-PUR-ENTRY-001",
    principalProfileRef: input.principalProfileRef,
    keyDigest: input.keyDigest,
    requestDigest: input.requestDigest,
    items: [{ kind: "ENTRY", offeringRef: input.offeringRef, quantity: input.quantity }],
  });
  switch (outcome.kind) {
    case "started":
      return {
        kind: "success",
        status: outcome.created ? 201 : 200,
        data: {
          order_ref: outcome.orderRef,
          state: outcome.orderState,
          checkout: {
            url: outcome.checkout.url,
            payment_deadline: outcome.checkout.paymentDeadline,
            reused: outcome.checkout.reused,
          },
        },
      };
    case "rejected": {
      const [failure, ...rest] = outcome.itemFailures;
      if (!failure || rest.length > 0)
        throw new Error("Entry purchase rejected without exactly one failed Item");
      return { kind: "rejected", code: entryPurchaseFailureCode(failure.reasons) };
    }
    case "reused":
      return { kind: "rejected", code: "IDEMPOTENCY_KEY_REUSED" };
    case "checkout_failed":
      switch (outcome.code) {
        case "STRIPE_TEMPORARY_FAILURE":
        case "DATABASE_TEMPORARY_FAILURE":
          return { kind: "temporary", code: outcome.code };
        case "STATE_CONFLICT":
        case "CONSISTENCY_REVIEW_REQUIRED":
          return { kind: "rejected", code: outcome.code };
      }
      return outcome.code satisfies never;
    case "database_unavailable":
      return { kind: "temporary", code: "DATABASE_TEMPORARY_FAILURE" };
    case "commit_unknown":
      return { kind: "commit_unknown" };
  }
}
