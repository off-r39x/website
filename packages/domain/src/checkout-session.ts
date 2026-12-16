// SPEC-070 §11 (PAY-CHK-008, UCR-070-001): the `expires_at` that is sent to Stripe for a Checkout Session. It is the
// Checkout Attempt's `provider_request_started_at` cut to whole seconds, plus the 30 minute Session lifetime and a
// 60 second margin (a same-key resend window of 30 s, a last call of 10 s and 20 s of clock difference). A resend, a
// reconciliation and the Payment Binding transaction all derive the same number from the stored start. Pure
// calculation: no clock, no I/O.

/** The Checkout Session lifetime and the Payment Deadline offset (SPEC-070 §11). */
export const CHECKOUT_SESSION_LIFETIME_SECONDS = 1800;
/** The margin added to the lifetime so that Stripe accepts the value and a resend keeps it (UCR-070-001). */
export const CHECKOUT_EXPIRES_AT_MARGIN_SECONDS = 60;
/**
 * The whole time (ms) in which the first Stripe call and every resend of a Checkout Session must be made, counted from
 * the process's monotonic clock read before the transaction that records the start (SPEC-150 §21.1, REL-PAY-013).
 * A constant only: no clock is read here.
 */
export const CHECKOUT_PROVIDER_CALL_BUDGET_MS = 30_000;

/**
 * The Stripe `expires_at` (epoch seconds) for an Attempt whose request started at the given epoch milliseconds.
 * A value that is not a finite non-negative safe integer is a caller defect (RangeError).
 */
export function checkoutSessionExpiresAt(providerRequestStartedAtMs: number): number {
  if (
    typeof providerRequestStartedAtMs !== "number" ||
    !Number.isSafeInteger(providerRequestStartedAtMs) ||
    providerRequestStartedAtMs < 0
  )
    throw new RangeError("providerRequestStartedAtMs must be a non-negative safe integer");
  return (
    Math.floor(providerRequestStartedAtMs / 1000) +
    CHECKOUT_SESSION_LIFETIME_SECONDS +
    CHECKOUT_EXPIRES_AT_MARGIN_SECONDS
  );
}
