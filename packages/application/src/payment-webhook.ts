// The port of the Stripe Webhook's confirmation lookup (SPEC-070 PAY-CFM-015, SPEC-150 REL-PAY-018 / REL-PAY-019,
// SPEC-110 section 32.1). No Provider SDK type and no personal data crosses it.
import type { ProviderFailure } from "./index.ts";

/**
 * What confirmation needs from one Checkout Session. A value that differs from the Order (mode, amount, currency,
 * correlation), null included, is returned as it is: the caller judges it (REL-PAY-018), before it looks at `payment`.
 */
export interface CheckoutPaymentSession {
  readonly id: string;
  readonly status: string | null;
  readonly paymentStatus: string;
  readonly mode: string;
  readonly amountTotal: number | null;
  /** Upper case, as the Order stores it. */
  readonly currency: string | null;
  readonly clientReferenceId: string | null;
  readonly orderRef: string | null;
  readonly checkoutAttemptRef: string | null;
  /** Null unless a succeeded PaymentIntent with a succeeded Charge was returned: the payment is not proven (PAY-CFM-015). */
  readonly payment: {
    readonly paymentIntentId: string;
    readonly chargeId: string;
    readonly chargeCreatedAt: Date;
    /** Not checked against the allowed hosts here. Never logged. */
    readonly receiptUrl: string | null;
  } | null;
}
export interface CheckoutPaymentLookup {
  /**
   * One read-only call, never retried here (REL-RTY-006). `options` as `PaymentLookup.checkout`: an absolute deadline on the clock of
   * `performance.now()`, and a signal that ends a call in flight. A response whose shape cannot be trusted is a temporary failure.
   */
  checkoutPayment(
    id: string,
    options?: { readonly deadlineAt?: number; readonly signal?: AbortSignal },
  ): Promise<({ readonly kind: "FOUND" } & CheckoutPaymentSession) | ProviderFailure>;
}
