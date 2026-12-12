// SPEC-110 section 30 step 3 / SPEC-070 section 27 (2)-(3): the port that ends the payment possibility of the Active
// Checkout of an AWAITING_PAYMENT Order. It is called only outside any DB transaction (REL-TMO-002, DB-TXN-003).
// No provider SDK type appears here. The names are the repository's decision (DEV-AI-003).
//
// Contract of an implementation:
//  - A Provider failure is returned as `UNRESOLVED`, never thrown (a throw is a contract violation: the caller answers
//    500 and releases nothing).
//  - `UNPAID_AND_CLOSED` is returned only when the Provider shows both that no successful Payment exists and that the
//    Session is expired or that a Provider operation ended its payment possibility (SPEC-070 section 27 (2)-(3),
//    REL-PAY-008). No successful Payment alone is not enough.
//  - Repeating the call for the same Session has the same effect (a Session that is already closed and unpaid answers
//    `UNPAID_AND_CLOSED` again).

export interface CheckoutPaymentClosureRequest {
  /** The Order's public_ref (lowercase UUID). */
  readonly orderRef: string;
  /** The public_ref of the Checkout Attempt of the active Payment Binding (lowercase UUID). */
  readonly checkoutAttemptRef: string;
  /** The Stripe Checkout Session ID of the active Payment Binding. Never logged by the caller, never in a response. */
  readonly checkoutSessionId: string;
}

export type CheckoutPaymentClosureResult =
  /** No successful Payment, and the Session can no longer be paid (expired, or the Provider operation ended it). */
  | { readonly kind: "UNPAID_AND_CLOSED" }
  /** A successful Payment exists. */
  | { readonly kind: "PAID" }
  /** Neither could be confirmed (temporary failure, timeout, unknown result, a state that may still be paid). */
  | { readonly kind: "UNRESOLVED" };

export interface CheckoutPaymentCloser {
  closeUnpaidCheckout(
    request: CheckoutPaymentClosureRequest,
  ): Promise<CheckoutPaymentClosureResult>;
}
