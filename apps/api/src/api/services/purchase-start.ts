// SPEC-110 API-PUR-ENTRY-001 / API-PUR-CART-001 (Compatibility) application service: the purchase start primitive,
// shared by the Entry purchase and the Cart, with the Entry and the Cart adapters. No hono, ApiFailure, routes or middleware
// here (DEV-DEP-001): the route maps these results to HTTP. Transaction A (the repository) commits first; only then is
// the Checkout port called, outside any DB transaction (REL-PAY-001, REL-PAY-002, DB-TXN-003). A 23505 or any other
// throw of the store or the port is not caught here (the route answers 500, never an existing Order or a 409).
// Between the two, an optional recorder is told which Order the request names (SPEC-160 §25.1 OBS-PAY-006); a throw
// of the recorder is swallowed (OBS-PAY-008).
import type {
  CartPurchaseStart as CartPurchaseResponse,
  EntryPurchaseStart,
} from "@off-r39x/api-contract";
import {
  type ActivatedCheckout,
  type CheckoutActivationFailureCode,
  type CheckoutActivator,
  derivePurchaseCauseKey,
  type PurchaseCauseItem,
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
    | { status: "total_over_limit" }
    | { status: "commit_unknown" }
    | { status: "unavailable" }
  >;
};

/** SPEC-160 OBS-PAY-009: the outcome of payment.order.purchase_started, from this request's Transaction A result. */
export type PurchaseStartNotice = {
  orderRef: string;
  /** The cause key the store was given; the Order it names carries this purchase_cause_key (created, or found by it). */
  purchaseCauseKey: string;
  outcome: "CREATED" | "REPLAY" | "CONVERGED";
};

export type PurchaseStartDeps = {
  store: EntryPurchaseStore;
  checkout: CheckoutActivator;
  /** Called once when Transaction A names an Order, before the Checkout port; never inside the transaction. */
  recordPurchaseStart?: (notice: PurchaseStartNotice) => void;
};

const NOTICE_OUTCOME = {
  created: "CREATED",
  replay: "REPLAY",
  existing: "CONVERGED",
} as const satisfies Record<"created" | "replay" | "existing", PurchaseStartNotice["outcome"]>;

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
  /** The Order total is above BR-SAL-011: no Order exists, so no Checkout starts (a 422 DOMAIN_RULE_VIOLATION). */
  | { kind: "total_over_limit" }
  | { kind: "reused" }
  | { kind: "checkout_failed"; code: CheckoutActivationFailureCode }
  | { kind: "database_unavailable" }
  | { kind: "commit_unknown" };

type OrderSummary = {
  orderRef: string;
  state: string;
  purpose: string;
  currency: string;
  totalAmount: string;
};

/** What either store answers; `F` is the kind of its failed Items. */
type StoreResult<F> =
  | { status: "created" | "replay" | "existing"; order: OrderSummary }
  | { status: "reused" }
  | { status: "rejected"; itemFailures: readonly F[] }
  | { status: "total_over_limit" }
  | { status: "commit_unknown" }
  | { status: "unavailable" };

type RunOutcome<F> =
  | {
      kind: "started";
      created: boolean;
      orderRef: string;
      purpose: string;
      orderState: "AWAITING_PAYMENT";
      checkout: ActivatedCheckout;
    }
  | { kind: "rejected"; itemFailures: readonly F[] }
  | { kind: "total_over_limit" }
  | { kind: "reused" }
  | { kind: "checkout_failed"; code: CheckoutActivationFailureCode }
  | { kind: "database_unavailable" }
  | { kind: "commit_unknown" };

/** The shared body: cause key, transaction A (`acquire`), the recorder, then (after the commit) the Checkout port. */
async function runPurchase<F>(
  deps: Pick<PurchaseStartDeps, "checkout" | "recordPurchaseStart">,
  input: {
    principalProfileRef: string;
    keyDigest: Uint8Array;
    causeItems: readonly PurchaseCauseItem[];
  },
  acquire: (purchaseCauseKey: string) => Promise<StoreResult<F>>,
  /** Called after the recorder and before the Checkout port with the Order the store named; a throw ends the request. */
  checkOrder?: (order: OrderSummary) => void,
): Promise<RunOutcome<F>> {
  const purchaseCauseKey = derivePurchaseCauseKey({
    principalProfileRef: input.principalProfileRef,
    keyDigest: input.keyDigest,
    items: input.causeItems,
  });
  const result = await acquire(purchaseCauseKey);
  switch (result.status) {
    case "rejected":
      return { kind: "rejected", itemFailures: result.itemFailures };
    case "total_over_limit":
      return { kind: "total_over_limit" };
    case "reused":
      return { kind: "reused" };
    case "unavailable":
      return { kind: "database_unavailable" };
    case "commit_unknown":
      return { kind: "commit_unknown" };
    case "created":
    case "replay":
    case "existing": {
      // SPEC-160 OBS-PAY-006: after the commit and before every later step (the port included).
      try {
        deps.recordPurchaseStart?.({
          orderRef: result.order.orderRef,
          purchaseCauseKey,
          outcome: NOTICE_OUTCOME[result.status],
        });
      } catch {
        /* OBS-PAY-008: a log failure changes neither the result nor the Checkout start. */
      }
      checkOrder?.(result.order);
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
        purpose: result.order.purpose,
        orderState: outcome.orderState,
        checkout: outcome.checkout,
      };
    }
  }
}

/** The primitive: cause key, transaction A, then (after its commit) the Checkout port. */
export async function startPurchase(
  deps: PurchaseStartDeps,
  input: PurchaseStartInput,
): Promise<PurchaseStartOutcome> {
  const items = input.items.map((item) => ({
    kind: item.kind,
    offeringRef: item.offeringRef,
    quantity: item.quantity,
  }));
  const outcome = await runPurchase(
    deps,
    {
      principalProfileRef: input.principalProfileRef,
      keyDigest: input.keyDigest,
      causeItems: items.map((item) => ({
        kind: item.kind,
        ref: item.offeringRef,
        quantity: item.quantity,
      })),
    },
    (purchaseCauseKey) =>
      deps.store.acquireEntryAllocationAndCreateOrder({
        principalProfileRef: input.principalProfileRef,
        purchaseCauseKey,
        items,
        idempotency: {
          operationId: input.operationId,
          keyDigest: input.keyDigest,
          requestDigest: input.requestDigest,
        },
      }),
  );
  if (outcome.kind !== "started") return outcome;
  const { purpose: _purpose, ...started } = outcome;
  return started;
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
  deps: PurchaseStartDeps,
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
    case "total_over_limit":
      return { kind: "rejected", code: "DOMAIN_RULE_VIOLATION" };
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

export type CartPurchaseItem =
  | { kind: "ENTRY"; offeringRef: string; quantity: number }
  | { kind: "GOODS"; goodsRef: string; quantity: number };

/** The port for API-PUR-CART-001, declared structurally (createEntryPurchaseRepository(pool) satisfies it). */
export type CartPurchaseStore = {
  acquirePurchaseAllocationsAndCreateOrder(input: {
    principalProfileRef: string;
    purchaseCauseKey: string;
    items: readonly CartPurchaseItem[];
    idempotency: {
      operationId: "API-PUR-ENTRY-001" | "API-PUR-CART-001";
      keyDigest: Uint8Array;
      requestDigest: Uint8Array;
    };
  }): Promise<
    StoreResult<{
      kind: "ENTRY" | "GOODS";
      targetRef: string;
      reasons: readonly PurchaseReason[];
    }>
  >;
};

export type CartPurchaseStart = CartPurchaseResponse;

const CART_PURPOSES: ReadonlySet<string> = new Set([
  "ENTRY_TICKET_PURCHASE",
  "GOODS_PURCHASE",
  "ENTRY_GOODS_PURCHASE",
]);
const isCartPurpose = (value: string): value is CartPurchaseStart["purpose"] =>
  CART_PURPOSES.has(value);

/** API-PUR-CART-001: the Items through the shared body, mapped to the Cart response and failures. */
export async function startCartPurchase(
  deps: {
    store: CartPurchaseStore;
    checkout: CheckoutActivator;
    recordPurchaseStart?: (notice: PurchaseStartNotice) => void;
  },
  input: {
    principalProfileRef: string;
    keyDigest: Uint8Array;
    requestDigest: Uint8Array;
    items: readonly CartPurchaseItem[];
  },
): Promise<ServiceResult<CartPurchaseStart>> {
  const items = input.items.map((item) => ({ ...item }));
  const outcome = await runPurchase(
    deps,
    {
      principalProfileRef: input.principalProfileRef,
      keyDigest: input.keyDigest,
      causeItems: items.map((item) =>
        item.kind === "GOODS"
          ? { kind: item.kind, ref: item.goodsRef, quantity: item.quantity }
          : { kind: item.kind, ref: item.offeringRef, quantity: item.quantity },
      ),
    },
    (purchaseCauseKey) =>
      deps.store.acquirePurchaseAllocationsAndCreateOrder({
        principalProfileRef: input.principalProfileRef,
        purchaseCauseKey,
        items,
        idempotency: {
          operationId: "API-PUR-CART-001",
          keyDigest: input.keyDigest,
          requestDigest: input.requestDigest,
        },
      }),
    // A Purpose a Cart cannot produce is a defect: fail closed (500) before the Checkout port, no value is guessed.
    (order) => {
      if (!isCartPurpose(order.purpose))
        throw new Error("Cart purchase answered with a Purpose it cannot produce");
    },
  );
  switch (outcome.kind) {
    case "started":
      // The Purpose was checked before the port; this narrows the type only.
      if (!isCartPurpose(outcome.purpose))
        throw new Error("Cart purchase answered with a Purpose it cannot produce");
      return {
        kind: "success",
        status: outcome.created ? 201 : 200,
        data: {
          order_ref: outcome.orderRef,
          purpose: outcome.purpose,
          state: outcome.orderState,
          checkout: {
            url: outcome.checkout.url,
            payment_deadline: outcome.checkout.paymentDeadline,
            reused: outcome.checkout.reused,
          },
        },
      };
    case "rejected": {
      if (outcome.itemFailures.length === 0)
        throw new Error("Cart purchase rejected without a failed Item");
      return {
        kind: "rejected",
        code: "STATE_CONFLICT",
        details: {
          item_failures: outcome.itemFailures.map((failure) => ({
            kind: failure.kind,
            target_ref: failure.targetRef,
            reasons: [...failure.reasons],
          })),
        },
      };
    }
    case "total_over_limit":
      return { kind: "rejected", code: "DOMAIN_RULE_VIOLATION" };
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
