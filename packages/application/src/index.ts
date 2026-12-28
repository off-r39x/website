/** Application contracts contain no provider SDK types or business workflows. */
export type ProviderFailure = { readonly kind: "TEMPORARY_FAILURE" | "BLOCKED" | "UNKNOWN_RESULT" };
export interface EmailPayload {
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html?: string;
  readonly replyTo?: string;
}
export interface EmailRequest {
  readonly key: string;
  readonly payload: EmailPayload;
}
export type EmailSendResult =
  | { readonly kind: "ACCEPTED"; readonly messageId: string }
  | ProviderFailure;
export interface EmailSender {
  send(request: EmailRequest): Promise<EmailSendResult>;
}
export interface EmailLookup {
  lookup(
    messageId: string,
  ): Promise<
    | { readonly kind: "FOUND"; readonly messageId: string; readonly status: string }
    | ProviderFailure
  >;
}
export interface PaymentLookup {
  /**
   * `options.deadlineAt` is an absolute time (ms) on the same clock as `performance.now()` (the reconciliation's `monotonicNow`): the call is limited to the 10 second request deadline
   * or to what is left until it, whichever is shorter, and nothing is sent when none is left (a temporary failure), judged again right before the send. Without it the
   * 10 second deadline applies, as before (SPEC-150 section 9, 21.2; plan PR-L1-3d Q-B).
   * `options.signal` (the reconciliation item's signal, REL-REC-002) ends a call in flight when it aborts (a temporary failure); an
   * aborted signal, or a value that is not an AbortSignal, sends nothing.
   */
  checkout(
    id: string,
    options?: { readonly deadlineAt?: number; readonly signal?: AbortSignal },
  ): Promise<
    | {
        readonly kind: "FOUND";
        readonly id: string;
        readonly status: string | null;
        readonly paymentStatus: string;
        /**
         * The Session's url when it is still open, else null (SPEC-110 section 29 step 3: a re-used Active Checkout
         * returns the URL read back from Stripe). Additive: callers that only need the status ignore it.
         */
        readonly url: string | null;
      }
    | ProviderFailure
  >;
  refund(
    id: string,
  ): Promise<
    | { readonly kind: "FOUND"; readonly id: string; readonly status: string | null }
    | ProviderFailure
  >;
}
/** Which webhook secret verified the request (SPEC-140 section 46.1: an internal distinction, never a stored value). */
export type WebhookSecretSlot = "current" | "previous";
/**
 * The minimal, provider-neutral snapshot of a verified Event that a Receipt may keep (SPEC-100 section 22 Payload
 * retention decision, SEC-PII-007, PAY-SEC-003): Event ID and type, object IDs, status, amount, currency and provider
 * timestamps only. An item whose value has an unexpected type or shape is absent, never coerced.
 */
export interface WebhookEventSnapshot {
  readonly event_id: string;
  readonly event_type: string;
  readonly event_created: number;
  readonly livemode: boolean;
  readonly object_type?: string;
  readonly object_id?: string;
  readonly status?: string;
  readonly payment_status?: string;
  readonly amount_total?: number;
  readonly amount?: number;
  readonly currency?: string;
  readonly object_created?: number;
  readonly expires_at?: number;
  readonly payment_intent_id?: string;
  readonly charge_id?: string;
}
export interface VerifiedWebhook {
  readonly id: string;
  readonly type: string;
  readonly created: number;
  readonly livemode: boolean;
  /** Always null: an Event whose top-level `account` is present is refused (no Stripe Connect; SPEC-070 section 8). */
  readonly account: null;
  /** The Event object's ID (`data.object.id`), only when it is a string of the expected shape. */
  readonly objectId: string | null;
  readonly snapshot: WebhookEventSnapshot;
  readonly secretSlot: WebhookSecretSlot;
}
/**
 * A request whose signature verified (SPEC-110 section 32 step 3) and whose payload is not checked yet. The checks of
 * step 5 run only through `readEvent`, bound to the same raw bytes, so that stage 2 of the rate limit can sit between
 * them (section 32 "Rate limit", SEC-ABU-030).
 */
export interface SignedWebhook {
  readonly secretSlot: WebhookSecretSlot;
  /** Step 5: the verified Event, or null for a refused payload (the verifier writes the one refusal record). */
  readEvent(): VerifiedWebhook | null;
}
export interface PaymentWebhookVerifier {
  /** Steps 3-5 at once: the signature and then the payload checks. */
  verify(rawBody: Uint8Array, signature: string): VerifiedWebhook | null;
  /** Steps 3-4 only: null for a refused signature (the verifier writes the one refusal record). */
  verifySignature(rawBody: Uint8Array, signature: string): SignedWebhook | null;
}
export interface CheckoutLineItem {
  readonly name: string;
  readonly unitAmount: number;
  readonly quantity: number;
}
export interface CheckoutSessionRequest {
  readonly idempotencyKey: string;
  readonly orderRef: string;
  readonly attemptRef: string;
  readonly currency: string;
  readonly lineItems: readonly CheckoutLineItem[];
  readonly expiresAt: number;
  readonly successUrl: string;
  readonly cancelUrl: string;
  /** The Order's `purchase_cause_key` (UUID), logged as `business_cause_ref` only; never sent to Stripe (SPEC-160 §10, §22). */
  readonly businessCauseRef?: string;
}
export type CheckoutProviderErrorCode =
  | "INPUT_INVALID"
  | "STRIPE_TIMEOUT"
  | "STRIPE_CONNECTION_ERROR"
  | "STRIPE_SERVER_ERROR"
  | "STRIPE_REQUEST_TIMEOUT"
  | "STRIPE_IDEMPOTENCY_IN_USE"
  | "STRIPE_RATE_LIMITED"
  | "STRIPE_IDEMPOTENCY_MISMATCH"
  | "STRIPE_AUTHENTICATION_FAILED"
  | "STRIPE_REQUEST_REJECTED"
  | "STRIPE_INVALID_RESPONSE"
  | "STRIPE_MODE_MISMATCH"
  | "UNEXPECTED_INTERNAL_ERROR";
export type CheckoutSessionResult =
  | {
      // The provider's parseSession accepts only a response whose status is `open`, so SUCCEEDED always means an open Session
      // (the premise of provider_status=open in the reconciliation's T2). `createdAt` and `expiresAt` are as Stripe answered them, in
      // any order: whether created + 30 minutes <= expires_at holds is judged by transaction B (SPEC-110 section 29 step 9) and by the
      // reconciliation's REL-PAY-015 item 1, never by the adapter.
      readonly kind: "SUCCEEDED";
      readonly sessionId: string;
      readonly url: string;
      readonly createdAt: number;
      readonly expiresAt: number;
      readonly amountTotal: number;
      readonly currency: string;
      readonly livemode: boolean;
      readonly invocations: number;
    }
  | (ProviderFailure & {
      readonly errorCode: CheckoutProviderErrorCode;
      readonly invocations: number;
    });
export interface PaymentCheckoutCreator {
  /**
   * `options.deadlineAt` is an absolute time (ms) on the creator's own `now` clock; no invocation starts at or after
   * it, and it never extends the 30 second budget of the creation (SPEC-150 section 21.1, REL-PAY-013, REL-TMO-003).
   * A `deadlineAt` that is NaN or not finite is refused: nothing is sent (fail closed).
   * `options.maxInvocations` (a positive integer) limits the creation to that many invocations of the one same-key retry layer
   * (REL-RTY-006): the scheduled reconciliation passes 1 (SPEC-150 section 21.2). A value that is not a positive integer sends
   * nothing. Without it the retry policy of the creation applies, as before.
   * `options.signal` (the reconciliation item's signal, REL-REC-002) ends an invocation in flight when it aborts (the request may have
   * reached Stripe, so it counts as possibly reached), and no invocation starts once it has aborted. A value that is not an AbortSignal
   * sends nothing.
   */
  createCheckoutSession(
    request: CheckoutSessionRequest,
    options?: {
      readonly deadlineAt?: number;
      readonly maxInvocations?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<CheckoutSessionResult>;
}
export type {
  ActivatedCheckout,
  CheckoutActivationFailureCode,
  CheckoutActivationOutcome,
  CheckoutActivationRequest,
  CheckoutActivator,
} from "./checkout-activation.ts";
export type {
  CheckoutPaymentCloser,
  CheckoutPaymentClosureRequest,
  CheckoutPaymentClosureResult,
} from "./order-cancellation.ts";
export {
  notificationSummaryOf,
  type OrderNotificationSummaryStatus,
  type SummarizablePurpose,
} from "./order-notification-summary.ts";
export {
  derivePurchaseCauseKey,
  PURCHASE_CAUSE_NAMESPACE,
  type PurchaseCauseItem,
} from "./purchase-cause.ts";
