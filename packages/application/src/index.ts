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
  checkout(id: string): Promise<
    | {
        readonly kind: "FOUND";
        readonly id: string;
        readonly status: string | null;
        readonly paymentStatus: string;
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
export interface VerifiedWebhook {
  readonly id: string;
  readonly type: string;
  readonly created: number;
  readonly livemode: boolean;
}
export interface PaymentWebhookVerifier {
  verify(rawBody: Uint8Array, signature: string): VerifiedWebhook | null;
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
  createCheckoutSession(request: CheckoutSessionRequest): Promise<CheckoutSessionResult>;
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
