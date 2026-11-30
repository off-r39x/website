// SPEC-110 §29 (API-CHK-001 orchestration) port used by a purchase start after transaction A has committed
// (REL-PAY-001). The orchestration (Attempt, provider call outside any transaction, transaction B) is implemented in
// PR-L1-3; this file only declares the contract. The Stripe Session ID is never part of the result (§29).

export interface CheckoutActivationRequest {
  /** public_ref of the Order transaction A created or found. */
  readonly orderRef: string;
  /** The verified Principal's Profile (re-checked as the Order owner). */
  readonly principalProfileRef: string;
}
export interface ActivatedCheckout {
  /** https absolute URL. Never logged (§56). */
  readonly url: string;
  /** SPEC-110 §10 UTC timestamp. */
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
