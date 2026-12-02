// Test double of the Checkout activation port (PR-L1-2d, SPEC-110 §29, plan D-6). Test only: a scripted
// CheckoutActivator that records every call, plus a hook that runs at call time (so a test can look at the
// database from another connection at the moment the port is called: the Order must already be committed,
// REL-PAY-001). The port types are declared here, not imported, because the production module
// (packages/application/src/checkout-activation.ts) does not exist before PR-L1-2d C4; the shapes are the
// plan's D-6 and are checked against the production type by the compiler once it exists. Synthetic data only.
// Nothing here is reachable from production code (production-no-tests).

export interface CheckoutActivationRequest {
  readonly orderRef: string;
  readonly principalProfileRef: string;
}
export interface ActivatedCheckout {
  readonly url: string;
  readonly paymentDeadline: string;
  readonly reused: boolean;
}
export type CheckoutActivationFailureCode =
  | "STATE_CONFLICT"
  | "CONSISTENCY_REVIEW_REQUIRED"
  | "STRIPE_TEMPORARY_FAILURE"
  | "DATABASE_TEMPORARY_FAILURE";
export type CheckoutActivationOutcome =
  | {
      readonly kind: "active";
      readonly orderState: "AWAITING_PAYMENT";
      readonly checkout: ActivatedCheckout;
    }
  | { readonly kind: "failed"; readonly code: CheckoutActivationFailureCode };
export interface CheckoutActivator {
  activate(request: CheckoutActivationRequest): Promise<CheckoutActivationOutcome>;
}

/** A synthetic Checkout URL: reserved domain, with a query-free path and a fragment (as a real one may carry). */
export const SYNTHETIC_CHECKOUT_URL =
  "https://checkout.example.com/c/pay/synthetic-session#synthetic-fragment";
export const SYNTHETIC_PAYMENT_DEADLINE = "2030-06-15T00:15:00.000Z";

export type CheckoutScript =
  | { readonly kind: "active"; readonly checkout?: Partial<ActivatedCheckout> }
  | { readonly kind: "failed"; readonly code: CheckoutActivationFailureCode }
  | { readonly kind: "throw"; readonly error?: Error };

export interface CheckoutActivationDouble extends CheckoutActivator {
  /** The requests the port received, in call order (copies). */
  readonly calls: CheckoutActivationRequest[];
  /** Results for the next calls, consumed one per call; afterwards `fallback` applies. */
  queue(...scripts: CheckoutScript[]): void;
  /** The result for every call that has no queued script (default: an active Checkout). */
  fallback(script: CheckoutScript): void;
  /** Runs at the start of every call, before the result is returned (e.g. a read on another connection). */
  onCall(hook: ((request: CheckoutActivationRequest) => void | Promise<void>) | undefined): void;
}

export function createCheckoutActivationDouble(): CheckoutActivationDouble {
  const calls: CheckoutActivationRequest[] = [];
  const queued: CheckoutScript[] = [];
  let fallbackScript: CheckoutScript = { kind: "active" };
  let hook: ((request: CheckoutActivationRequest) => void | Promise<void>) | undefined;
  return {
    calls,
    queue: (...scripts) => {
      queued.push(...scripts);
    },
    fallback: (script) => {
      fallbackScript = script;
    },
    onCall: (next) => {
      hook = next;
    },
    async activate(request): Promise<CheckoutActivationOutcome> {
      const copy = { orderRef: request.orderRef, principalProfileRef: request.principalProfileRef };
      calls.push(copy);
      if (hook) await hook(copy);
      const script = queued.shift() ?? fallbackScript;
      if (script.kind === "throw")
        throw script.error ?? new Error("synthetic checkout activation failure");
      if (script.kind === "failed") return { kind: "failed", code: script.code };
      return {
        kind: "active",
        orderState: "AWAITING_PAYMENT",
        checkout: {
          url: SYNTHETIC_CHECKOUT_URL,
          paymentDeadline: SYNTHETIC_PAYMENT_DEADLINE,
          reused: false,
          ...script.checkout,
        },
      };
    },
  };
}
