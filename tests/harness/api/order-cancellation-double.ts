// Test double of the pre-payment cancel Provider port (PR-L1-2e-3, SPEC-110 §30 step 3, SPEC-070 §27, SPEC-170 TST-PRV-001
// to TST-PRV-004). Test only: a scripted CheckoutPaymentCloser that records every call, plus a hook that runs at call time
// (so a test can look at the database from another connection at the moment the port is called: no transaction of the API
// runtime is open, REL-TMO-002 / DB-TXN-003, and the step 2 record is already committed, SPEC-110 §30 step 2). The port types
// are declared here, not imported, because packages/application/src/order-cancellation.ts does not exist before PR-L1-2e-3
// C4; the shapes are the plan's D-2 (1) and the compiler checks them against the production type once it exists.
// Synthetic data only (a Session ID is a `cs_test_` string that does not exist). Nothing here is reachable from production
// code (production-no-tests).

export interface CheckoutPaymentClosureRequest {
  /** The Order's public_ref (lowercase UUID). */
  readonly orderRef: string;
  /** The public_ref of the Checkout Attempt of the active Payment Binding (lowercase UUID). */
  readonly checkoutAttemptRef: string;
  /** The Stripe Checkout Session ID of the active Payment Binding. */
  readonly checkoutSessionId: string;
}
export type CheckoutPaymentClosureResult =
  | { readonly kind: "UNPAID_AND_CLOSED" }
  | { readonly kind: "PAID" }
  | { readonly kind: "UNRESOLVED" };
export interface CheckoutPaymentCloser {
  closeUnpaidCheckout(
    request: CheckoutPaymentClosureRequest,
  ): Promise<CheckoutPaymentClosureResult>;
}

export type ClosureScript =
  | { readonly kind: "UNPAID_AND_CLOSED" | "PAID" | "UNRESOLVED" }
  /** A throw is a contract violation of the port (plan O-25): the service answers 500 and does not release. */
  | { readonly kind: "throw"; readonly error?: Error };

export interface CheckoutClosureDouble extends CheckoutPaymentCloser {
  /** The requests the port received, in call order (copies). */
  readonly calls: CheckoutPaymentClosureRequest[];
  /** Results for the next calls, consumed one per call; afterwards `fallback` applies. */
  queue(...scripts: ClosureScript[]): void;
  /** The result for every call that has no queued script (default: UNPAID_AND_CLOSED). */
  fallback(script: ClosureScript): void;
  /** Runs at the start of every call, before the result is returned (e.g. a read on another connection). */
  onCall(
    hook: ((request: CheckoutPaymentClosureRequest) => void | Promise<void>) | undefined,
  ): void;
}

export function createCheckoutClosureDouble(): CheckoutClosureDouble {
  const calls: CheckoutPaymentClosureRequest[] = [];
  const queued: ClosureScript[] = [];
  let fallbackScript: ClosureScript = { kind: "UNPAID_AND_CLOSED" };
  let hook: ((request: CheckoutPaymentClosureRequest) => void | Promise<void>) | undefined;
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
    async closeUnpaidCheckout(request): Promise<CheckoutPaymentClosureResult> {
      const copy = {
        orderRef: request.orderRef,
        checkoutAttemptRef: request.checkoutAttemptRef,
        checkoutSessionId: request.checkoutSessionId,
      };
      calls.push(copy);
      if (hook) await hook(copy);
      const script = queued.shift() ?? fallbackScript;
      if (script.kind === "throw")
        throw script.error ?? new Error("synthetic checkout closure failure");
      return { kind: script.kind };
    },
  };
}
