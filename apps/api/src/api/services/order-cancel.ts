// SPEC-110 section 30 API-ORD-002 application service: the owner's cancellation of an Order that has not been paid.
// No hono, ApiFailure, routes or middleware here (DEV-DEP-001): the route maps the result to HTTP. The store is a
// structural port (this layer does not import db); the Provider is the application port `CheckoutPaymentCloser`.
//
// Order of work (section 30): the replay record of the key is read, without a lock, before any state decision (step 1);
// an AWAITING_PAYMENT Order has its record committed in a minimal transaction before the Provider is asked (step 2);
// the Provider is asked outside any transaction (step 3, REL-TMO-002: every store call below has closed its own
// transaction before this function goes on to the next call); the release transaction decides (steps 4 to 6). A
// Provider answer that is not "unpaid and closed" releases nothing (PAY-FLR-002).
import type { CheckoutPaymentCloser } from "@off-r39x/application";
import { orderListItemOf } from "./order-list.ts";
import type { OwnerOrderReadStore, OwnerOrderRecord } from "./order-status.ts";
import type { ServiceResult } from "./result.ts";

type Purpose = OwnerOrderRecord["purpose"];
type AttemptResult = "PENDING" | "SUCCEEDED" | "FAILED" | "UNKNOWN";

/** What the owner-safe lookup read (the route calls it first, SPEC-110 section 30 Auth). */
export type CancelContext = {
  orderRef: string;
  purpose: Purpose;
  state: OwnerOrderRecord["state"];
  attempts: readonly { ref: string; creationResult: AttemptResult }[];
  activeBinding: { checkoutAttemptRef: string; checkoutSessionId: string } | null;
};

/** The digests of the request (never the raw key). */
export type CancelClaim = {
  readonly principalProfileRef: string;
  readonly operationId: string;
  readonly keyDigest: Uint8Array;
  readonly requestDigest: Uint8Array;
};

type ReleaseInput = {
  readonly orderRef: string;
  readonly actor: { readonly kind: "CUSTOMER"; readonly principalProfileRef: string };
  readonly to: "CANCELED";
  readonly from: ("PREPARED" | "AWAITING_PAYMENT")[];
  readonly paymentCheck:
    | { readonly kind: "NO_CHECKOUT_SESSION" }
    | { readonly kind: "PROVIDER_VERIFIED_UNPAID"; readonly checkoutAttemptRef: string };
  readonly idempotency:
    | {
        readonly kind: "CLAIM_IN_RELEASE";
        readonly operationId: "API-ORD-002";
        readonly keyDigest: Uint8Array;
        readonly requestDigest: Uint8Array;
      }
    | { readonly kind: "RECORDED_BEFORE_PROVIDER" };
};

type ReleaseResult =
  | { readonly status: "released" | "already_released" }
  | { readonly status: "reused" | "not_found" | "commit_unknown" | "unavailable" }
  | { readonly status: "state_conflict" | "payment_check_stale" }
  | {
      readonly status: "consistency_review_required";
      readonly reviews: readonly {
        readonly reasonCode: string;
        readonly epoch: number;
        readonly status: "opened" | "existing";
        readonly caseRef: string;
      }[];
    };

/** Port. Structurally satisfied by `createOrderCancellationRepository` of @off-r39x/db. */
export interface OrderCancellationStore {
  readCancellationContext(input: {
    profileRef: string;
    orderRef: string;
  }): Promise<
    { kind: "found"; order: CancelContext } | { kind: "not_found" } | { kind: "unavailable" }
  >;
  readTransportRecord(
    claim: CancelClaim,
  ): Promise<{ status: "none" | "replay" | "reused" | "unavailable" }>;
  recordWithoutBusinessUpdate(
    claim: CancelClaim,
    orderRef: string,
  ): Promise<{ status: "recorded" | "replay" | "reused" | "commit_unknown" | "unavailable" }>;
  releaseOrderResources(input: ReleaseInput): Promise<ReleaseResult>;
}

/**
 * One committed Case of a counter shortage, for the log of the route only (SPEC-160 section 22.1). The epoch and the
 * resolved flag stay below this layer (OBS-REC-008), and none of it reaches the response (SPEC-110 section 49).
 */
export type CancelReview = {
  action: "OPEN" | "RECURRENCE" | "DEDUPE";
  caseRef: string;
  reasonCode: string;
};

export type CancelOrderResult =
  | ServiceResult<Record<string, unknown>>
  /** REL-REC-018: the Cases are committed; the route writes one lifecycle event per Case and answers 409. */
  | { kind: "consistency_review_required"; reviews: CancelReview[] }
  /** A state this Operation does not define or a defect (the route answers 500 INTERNAL_ERROR). */
  | { kind: "internal" };

export interface OrderCancellationDeps {
  readonly store: OrderCancellationStore;
  readonly owner: Pick<OwnerOrderReadStore, "readOwnerOrder">;
  readonly closer: CheckoutPaymentCloser;
}

const DATABASE_TEMPORARY = { kind: "temporary", code: "DATABASE_TEMPORARY_FAILURE" } as const;
const rejected = (code: "STATE_CONFLICT" | "IDEMPOTENCY_KEY_REUSED" | "RESOURCE_NOT_FOUND") =>
  ({ kind: "rejected", code }) as const;

/** The 200 `data`: the Order as it is now, built like an API-ORD-001 item (section 30 Success, API-IDM-007). */
async function currentItem(
  deps: OrderCancellationDeps,
  profileRef: string,
  orderRef: string,
): Promise<CancelOrderResult> {
  const read = await deps.owner.readOwnerOrder({ profileRef, orderRef });
  if (read.kind === "unavailable") return DATABASE_TEMPORARY;
  // The Order was read a moment ago and nothing deletes it: not seeing it now is a defect.
  if (read.kind === "not_found") return { kind: "internal" };
  return { kind: "success", status: 200, data: orderListItemOf(read.order) };
}

// OBS-REC-005: existing -> DEDUPE; opened with epoch 1 -> OPEN; opened with epoch 2 or more -> RECURRENCE.
const actionOf = (review: {
  status: "opened" | "existing";
  epoch: number;
}): CancelReview["action"] =>
  review.status === "existing" ? "DEDUPE" : review.epoch >= 2 ? "RECURRENCE" : "OPEN";

async function release(
  deps: OrderCancellationDeps,
  profileRef: string,
  input: ReleaseInput,
): Promise<CancelOrderResult> {
  const result = await deps.store.releaseOrderResources(input);
  switch (result.status) {
    case "released":
    case "already_released":
      return currentItem(deps, profileRef, input.orderRef);
    case "state_conflict":
    case "payment_check_stale":
      return rejected("STATE_CONFLICT");
    case "consistency_review_required":
      return {
        kind: "consistency_review_required",
        reviews: result.reviews.map((review) => ({
          action: actionOf(review),
          caseRef: review.caseRef,
          reasonCode: review.reasonCode,
        })),
      };
    case "reused":
      return rejected("IDEMPOTENCY_KEY_REUSED");
    case "not_found":
      return rejected("RESOURCE_NOT_FOUND");
    case "commit_unknown":
    case "unavailable":
      // The cancellation may or may not have committed; the same key answers it later (SPEC-110 section 51).
      return DATABASE_TEMPORARY;
  }
}

/** The record of step 2 and of a NOOP success: the one minimal transaction, or why the request stops here. */
async function recordResult(
  deps: OrderCancellationDeps,
  claim: CancelClaim,
  orderRef: string,
): Promise<CancelOrderResult | undefined> {
  const recorded = await deps.store.recordWithoutBusinessUpdate(claim, orderRef);
  if (recorded.status === "recorded" || recorded.status === "replay") return undefined;
  return recorded.status === "reused" ? rejected("IDEMPOTENCY_KEY_REUSED") : DATABASE_TEMPORARY;
}

export async function cancelOwnOrder(
  deps: OrderCancellationDeps,
  input: {
    claim: CancelClaim;
    profileRef: string;
    /** The Order the owner-safe lookup found for this reference (the lower-case path parameter). */
    orderRef: string;
    context: CancelContext;
  },
): Promise<CancelOrderResult> {
  const { claim, profileRef, orderRef, context: order } = input;
  const { store, closer } = deps;
  // Section 30 names no Karaoke purchase here, and an AWAITING_PAYMENT Order with no active Binding has no Session to
  // ask the Provider about: nothing is read or written for either (SPEC-070 section 6; plan O-24, Q-C).
  if (order.purpose === "KARAOKE_PURCHASE") return { kind: "internal" };
  const binding = order.activeBinding;
  if (order.state === "AWAITING_PAYMENT" && binding === null) return { kind: "internal" };

  // Step 1: the record of the key, before any state decision and without a lock.
  const existing = await store.readTransportRecord(claim);
  if (existing.status === "unavailable") return DATABASE_TEMPORARY;
  if (existing.status === "reused") return rejected("IDEMPOTENCY_KEY_REUSED");

  switch (order.state) {
    case "CANCELED": {
      const stopped = await recordResult(deps, claim, orderRef);
      return stopped ?? currentItem(deps, profileRef, orderRef);
    }
    case "PREPARED": {
      // REL-PAY-004: an Attempt that is, or may be, creating a Session leaves the Order as it is.
      if (order.attempts.some((attempt) => attempt.creationResult !== "FAILED"))
        return { kind: "temporary", code: "STRIPE_TEMPORARY_FAILURE" };
      return release(deps, profileRef, {
        orderRef,
        actor: { kind: "CUSTOMER", principalProfileRef: profileRef },
        to: "CANCELED",
        from: ["PREPARED"],
        paymentCheck: { kind: "NO_CHECKOUT_SESSION" },
        idempotency: {
          kind: "CLAIM_IN_RELEASE",
          operationId: "API-ORD-002",
          keyDigest: claim.keyDigest,
          requestDigest: claim.requestDigest,
        },
      });
    }
    case "AWAITING_PAYMENT": {
      if (binding === null) return { kind: "internal" };
      // Step 2: the record is committed before the Provider operation, in its own minimal transaction.
      const stopped = await recordResult(deps, claim, orderRef);
      if (stopped) return stopped;
      // Step 3: outside every transaction of this request (each store call above has returned).
      const closure = await closer.closeUnpaidCheckout({
        orderRef,
        checkoutAttemptRef: binding.checkoutAttemptRef,
        checkoutSessionId: binding.checkoutSessionId,
      });
      if (closure.kind === "PAID") return rejected("STATE_CONFLICT");
      // Not known to be unpaid and closed: the Order is not released and not made REVIEW_REQUIRED (PAY-FLR-002).
      if (closure.kind !== "UNPAID_AND_CLOSED")
        return { kind: "temporary", code: "STRIPE_TEMPORARY_FAILURE" };
      return release(deps, profileRef, {
        orderRef,
        actor: { kind: "CUSTOMER", principalProfileRef: profileRef },
        to: "CANCELED",
        from: ["AWAITING_PAYMENT"],
        paymentCheck: {
          kind: "PROVIDER_VERIFIED_UNPAID",
          checkoutAttemptRef: binding.checkoutAttemptRef,
        },
        idempotency: { kind: "RECORDED_BEFORE_PROVIDER" },
      });
    }
    default:
      // CONFIRMED, PAYMENT_FAILED, EXPIRED, REVIEW_REQUIRED.
      return rejected("STATE_CONFLICT");
  }
}
