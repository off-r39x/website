import type {
  PaymentLookup,
  PaymentWebhookVerifier,
  SignedWebhook,
  VerifiedWebhook,
  WebhookSecretSlot,
} from "@off-r39x/application";
import type {
  CheckoutPaymentLookup,
  CheckoutPaymentSession,
} from "@off-r39x/application/payment-webhook";
import {
  DeadlineError,
  OperationAbortedError,
  TIMEOUTS,
  withDeadline,
} from "@off-r39x/reliability";
import Stripe from "stripe";
import { sessionUrlOk } from "./checkout";
import { checkoutPaymentOf } from "./checkout-payment";
import { client, type Logger } from "./client";
import { logCorrelated } from "./log";
import { isAccountAbsent, snapshotOfWebhookEvent } from "./webhook-snapshot";

type LookupKind = "BLOCKED" | "TEMPORARY_FAILURE";
interface LookupFailure {
  readonly kind: LookupKind;
  readonly failureClass: "PERMANENT_FAILURE" | "TEMPORARY_FAILURE" | null;
  readonly errorCode: string;
  readonly level: "WARN" | "ERROR";
}
const temporary = (errorCode: string): LookupFailure => ({
  kind: "TEMPORARY_FAILURE",
  failureClass: "TEMPORARY_FAILURE",
  errorCode,
  level: "WARN",
});
const blocked = (errorCode: string): LookupFailure => ({
  kind: "BLOCKED",
  failureClass: "PERMANENT_FAILURE",
  errorCode,
  level: "WARN",
});
/** Internal mark of a body that is a JSON scalar; never logged or returned. */
class JsonScalarBody extends Error {
  constructor() {
    super("scalar body");
  }
}
/** Internal mark of a read that was stopped before it was handed to fetch: no Provider call was made; never logged or returned. */
class NotSentError extends Error {
  constructor() {
    super("not sent");
  }
}
const NULL_BODY_STATUS: ReadonlySet<number> = new Set([101, 204, 205, 304]);
/** Same definition as `inspectBody` (same-key-write.ts): JSON that is null or not an object. */
function isJsonScalar(text: string): boolean {
  try {
    const value: unknown = JSON.parse(text);
    return value === null || typeof value !== "object";
  } catch {
    return false;
  }
}
/** SPEC-150 classes for a read-only lookup (section 8, 9); error_code names are the bounded set of the create path. */
function classifyLookupError(error: unknown): LookupFailure {
  // The caller's abort (the reconciliation item's 15 seconds, REL-REC-002) is a deadline that arrived early.
  if (error instanceof DeadlineError || error instanceof OperationAbortedError)
    return temporary("STRIPE_TIMEOUT");
  if (!(error instanceof Stripe.errors.StripeError))
    return {
      kind: "TEMPORARY_FAILURE",
      failureClass: null,
      errorCode: "UNEXPECTED_INTERNAL_ERROR",
      level: "ERROR",
    };
  const status = error.statusCode;
  if (status === undefined) {
    // Without a status only a StripeConnectionError is a transport failure; any other (a received body that is not
    // JSON) is an invalid response.
    if (error.type !== "StripeConnectionError") return temporary("STRIPE_INVALID_RESPONSE");
    const detail = (error as { detail?: unknown }).detail;
    if (detail instanceof JsonScalarBody) return temporary("STRIPE_INVALID_RESPONSE");
    return temporary(
      (detail as { code?: unknown })?.code === "ETIMEDOUT"
        ? "STRIPE_TIMEOUT"
        : "STRIPE_CONNECTION_ERROR",
    );
  }
  if (status === 408) return temporary("STRIPE_REQUEST_TIMEOUT");
  if (status === 409) return temporary("STRIPE_IDEMPOTENCY_IN_USE");
  if (status === 429) return temporary("STRIPE_RATE_LIMITED");
  if (status >= 400 && status < 500)
    return blocked(
      status === 401 || status === 403 ? "STRIPE_AUTHENTICATION_FAILED" : "STRIPE_REQUEST_REJECTED",
    );
  return temporary(status >= 500 ? "STRIPE_SERVER_ERROR" : "STRIPE_INVALID_RESPONSE");
}
const CHECKOUT_SESSION_ID = /^cs_[A-Za-z0-9_]+$/;
/**
 * The caller's limits of one read, or null when nothing may be sent (fail closed, and no call is recorded because none is
 * made): an absolute `deadlineAt` (performance.now()) that has no time left or is not a finite number, and a `signal` that is
 * aborted (REL-REC-002) or is not an AbortSignal. The deadline only shortens the 10 second request deadline.
 */
function readLimits(
  options: { readonly deadlineAt?: number; readonly signal?: AbortSignal } | undefined,
): { readonly deadlineAt: number | undefined; readonly signal: AbortSignal | undefined } | null {
  const deadlineAt = options?.deadlineAt;
  if (deadlineAt !== undefined) {
    const left = Math.floor(deadlineAt - performance.now());
    if (!Number.isFinite(left) || left < 1) return null;
  }
  const signal = options?.signal;
  if (signal !== undefined && (!(signal instanceof AbortSignal) || signal.aborted)) return null;
  return { deadlineAt, signal };
}
/** The one read-only call path of the lookups below: deadline, classification and the provider_call record. */
function createStripeReader(secret: string, logger?: Logger, transport?: typeof fetch) {
  /**
   * One read bound by an absolute instant: 10 seconds from here, or the caller's `deadlineAt` when that is earlier. The instant and the
   * abort are judged again right before fetch, as the creation does (`invokeStripeWrite`): SDK preparation takes time and a stalled
   * process cannot fire the timer, so nothing leaves after either (PR #175 review 5). Stopped before fetch it is a `NotSentError`.
   */
  const request = async <T>(
    operation: (sdk: Stripe) => Promise<T>,
    deadlineAt: number,
    abort: AbortSignal | undefined,
  ): Promise<T> => {
    const started = performance.now();
    const endsAt = Math.min(started + TIMEOUTS.stripeMs, deadlineAt);
    const timerMs = Math.min(TIMEOUTS.stripeMs, Math.floor(deadlineAt - started));
    if (timerMs < 1) throw new NotSentError();
    let refused = false;
    let handed = false;
    const run = withDeadline(
      async (signal) => {
        const value = await operation(
          client(secret, async (url, init) => {
            if (Math.floor(endsAt - performance.now()) < 1 || signal.aborted) {
              refused = true;
              throw new NotSentError();
            }
            handed = true;
            const response = await (transport ?? fetch)(url, {
              ...init,
              signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
            });
            // The SDK never settles on a scalar body; read it first and keep the scalar away from the SDK.
            const text = await response.text();
            if (isJsonScalar(text)) throw new JsonScalarBody();
            return new Response(NULL_BODY_STATUS.has(response.status) ? null : text, {
              status: response.status,
              statusText: response.statusText,
              headers: response.headers,
            });
          }),
        );
        // A delayed event loop/JSON parse must never turn a late response into success.
        if (performance.now() >= endsAt) throw new DeadlineError();
        return value;
      },
      timerMs,
      abort,
    );
    try {
      return await run;
    } catch (error) {
      // The SDK wraps what the transport throws, hence the flag.
      if (
        refused ||
        (!handed && (error instanceof DeadlineError || error instanceof OperationAbortedError))
      )
        throw new NotSentError();
      throw error;
    }
  };
  /** One provider_call record per Stripe call, success included, and none for a read that was not sent; a lookup is never a Security Control (OBS-PAY-010). */
  const lookup = async <T, R extends { readonly kind: string }>(
    eventName: "payment.checkout.provider_call" | "refund.provider_call",
    operation: (sdk: Stripe) => Promise<T>,
    accept: (value: T) => boolean,
    found: (value: T) => R,
    /** The caller's absolute deadline (PaymentLookup.checkout `deadlineAt`); it only shortens the 10 second request deadline. */
    deadlineAt: number = Number.POSITIVE_INFINITY,
    /** The caller's signal (PaymentLookup.checkout `signal`): ends the call in flight when it aborts. */
    abort?: AbortSignal,
  ): Promise<R | { readonly kind: LookupKind }> => {
    const started = performance.now();
    const duration = () => {
      const elapsed = Math.round(performance.now() - started);
      return Number.isFinite(elapsed) ? Math.max(0, elapsed) : 0;
    };
    const common = { provider: "STRIPE", is_retry: false } as const;
    let failure: LookupFailure;
    let late: boolean;
    try {
      const value = await request(operation, deadlineAt, abort);
      if (accept(value)) {
        logCorrelated(logger, {
          ...common,
          event_name: eventName,
          level: "INFO",
          result: "SUCCESS",
          failure_class: "SUCCESS",
          duration_ms: duration(),
        });
        return found(value);
      }
      failure = temporary("STRIPE_INVALID_RESPONSE");
      late = false;
    } catch (error) {
      if (error instanceof NotSentError) return { kind: "TEMPORARY_FAILURE" };
      failure = classifyLookupError(error);
      // Only the 10 second system deadline is a deadline: our timer, or the monotonic clock when a failure settles
      // before that timer (it keeps its class). An earlier ETIMEDOUT stays a temporary failure.
      late =
        error instanceof DeadlineError ||
        error instanceof OperationAbortedError ||
        performance.now() - started >= TIMEOUTS.stripeMs ||
        performance.now() >= deadlineAt;
    }
    const duration_ms = duration();
    logCorrelated(logger, {
      ...common,
      event_name: eventName,
      level: failure.level,
      result: "FAILED",
      failure_class: failure.failureClass,
      error_code: failure.errorCode,
      duration_ms,
    });
    // A system-side deadline overrun is also a reliability.timeout.occurred record (SPEC-160 section 22), judged by the
    // deadline alone, never by the error_code.
    if (late)
      logCorrelated(logger, {
        ...common,
        event_name: "reliability.timeout.occurred",
        level: "WARN",
        result: "FAILED",
        failure_class: "TEMPORARY_FAILURE",
        duration_ms,
      });
    return { kind: failure.kind };
  };
  return lookup;
}
export function createStripeLookup(
  secret: string,
  logger?: Logger,
  transport?: typeof fetch,
): PaymentLookup {
  const lookup = createStripeReader(secret, logger, transport);
  return {
    async checkout(id, options) {
      if (!CHECKOUT_SESSION_ID.test(id)) return { kind: "BLOCKED" };
      const limits = readLimits(options);
      if (!limits) return { kind: "TEMPORARY_FAILURE" };
      return lookup(
        "payment.checkout.provider_call",
        (sdk) => sdk.checkout.sessions.retrieve(id),
        (value) =>
          value.id === id &&
          [null, "open", "complete", "expired"].includes(value.status) &&
          ["paid", "unpaid", "no_payment_required"].includes(value.payment_status) &&
          // A missing url reads as null. An open Session's url is what step 3 returns, so it must meet the same Checkout URL
          // rule as a created one (the response contract's checkoutUrlSchema); otherwise it is an invalid response, before
          // the caller writes any record.
          (value.url == null ||
            (typeof value.url === "string" &&
              (value.status !== "open" || sessionUrlOk(value.url)))),
        (value) => ({
          kind: "FOUND",
          id: value.id,
          status: value.status,
          paymentStatus: value.payment_status,
          // SPEC-110 section 29 step 3 (read-only retrieve): the URL only of a Session that is still open.
          url: typeof value.url === "string" && value.status === "open" ? value.url : null,
        }),
        limits.deadlineAt,
        limits.signal,
      );
    },
    async refund(id) {
      if (!/^re_[A-Za-z0-9_]+$/.test(id)) return { kind: "BLOCKED" };
      return lookup(
        "refund.provider_call",
        (sdk) => sdk.refunds.retrieve(id),
        (value) =>
          value.id === id &&
          [null, "pending", "requires_action", "succeeded", "failed", "canceled"].includes(
            value.status ?? null,
          ),
        (value) => ({ kind: "FOUND", id: value.id, status: value.status ?? null }),
      );
    },
  };
}
/** The Webhook's confirmation lookup (PAY-CFM-015): one retrieve with the PaymentIntent and its latest Charge expanded. */
export function createStripeCheckoutPaymentLookup(
  secret: string,
  logger?: Logger,
  transport?: typeof fetch,
): CheckoutPaymentLookup {
  const lookup = createStripeReader(secret, logger, transport);
  return {
    async checkoutPayment(id, options) {
      if (!CHECKOUT_SESSION_ID.test(id)) return { kind: "BLOCKED" };
      const limits = readLimits(options);
      if (!limits) return { kind: "TEMPORARY_FAILURE" };
      return lookup(
        "payment.checkout.provider_call",
        async (sdk) =>
          checkoutPaymentOf(
            id,
            await sdk.checkout.sessions.retrieve(id, { expand: ["payment_intent.latest_charge"] }),
          ),
        (session) => session !== null,
        // Accepted above, so never null here.
        (session) => ({ kind: "FOUND", ...(session as CheckoutPaymentSession) }),
        limits.deadlineAt,
        limits.signal,
      );
    },
  };
}
/**
 * Raw bytes only; verification never mutates provider or business state. `webhookSecrets.previous` is the retiring
 * secret of a rotation overlap (SEC-KEY-007, SPEC-140 section 46.1): a request signed with it is accepted with the same
 * tolerance and the same checks, and reported as `secretSlot: "previous"`.
 * `verifySignature` is SPEC-110 section 32 steps 3-4 and its `readEvent` is step 5, so that the caller can evaluate stage
 * 2 of the rate limit between them (section 32 "Rate limit", SEC-ABU-030); `verify` does both at once.
 */
export function createStripeWebhookVerifier(
  secret: string,
  webhookSecrets: { readonly current: string; readonly previous?: string },
  expectedMode: "live" | "test",
  logger?: Logger,
): PaymentWebhookVerifier {
  if (expectedMode !== "live" && expectedMode !== "test") throw new Error("Invalid webhook mode");
  // SEC-KEY-006: a malformed or duplicated secret fails at construction; the message never names a value.
  const { current, previous } = webhookSecrets;
  if (typeof current !== "string" || current.length === 0)
    throw new Error("Invalid webhook secret configuration");
  if (
    previous !== undefined &&
    (typeof previous !== "string" || previous.length === 0 || previous === current)
  )
    throw new Error("Invalid webhook secret configuration");
  const sdk = client(secret);
  /** SPEC-160 section 22.2 (webhook_signature): the Operation comes from the calling correlation (OBS-SEC-011). */
  const reject = (
    level: "WARN" | "ERROR",
    failureClass: "SECURITY_FAILURE" | null,
    errorCode: string,
    /** Only for a refusal after the signature verified (OBS-WHK-005). */
    secretSlot?: WebhookSecretSlot,
  ): null => {
    logCorrelated(
      logger,
      {
        event_name: "security.fail_closed.triggered",
        control_category: "webhook_signature",
        level,
        result: "REJECTED",
        is_retry: false,
        provider: "STRIPE",
        failure_class: failureClass,
        error_code: errorCode,
        ...(secretSlot === undefined
          ? {}
          : { signature_secret_slot: secretSlot === "current" ? "CURRENT" : "PREVIOUS" }),
      },
      { requireOperation: true },
    );
    return null;
  };
  const invalidSignature = () => reject("WARN", "SECURITY_FAILURE", "WEBHOOK_SIGNATURE_INVALID");
  /** A correctly signed payload that is not JSON or not a provider event (OBS-SEC-012 items 2 and 3). */
  const invalidEvent = (secretSlot: WebhookSecretSlot) =>
    reject("ERROR", "SECURITY_FAILURE", "WEBHOOK_EVENT_INVALID", secretSlot);
  const verifySignature = (rawBody: Uint8Array, signature: string): SignedWebhook | null => {
    try {
      // A signature input that is not raw bytes is an unexpected internal error, recorded on every occurrence
      // with failure_class null (OBS-SEC-012 item 1, section 15).
      if (!(rawBody instanceof Uint8Array))
        return reject("ERROR", null, "UNEXPECTED_INTERNAL_ERROR");
      if (typeof signature !== "string") return invalidSignature();
      // A private copy: the bytes that step 5 reads are the bytes whose signature verified, whatever the caller does
      // with its own array afterwards. Not slice(): on a Node.js Buffer (the intake passes Buffer.concat) it is a
      // view on the same memory. Uint8Array.from always allocates a new buffer.
      const signed = Uint8Array.from(rawBody);
      const verifier = sdk.webhooks.signature;
      // Defensive: section 22.2 gives no record value for an SDK without a signature helper, so none is written.
      if (!verifier) return null;
      // Everything the signature check throws is a signature refusal: a malformed v1 value makes the SDK's
      // comparison throw a plain Error rather than StripeSignatureVerificationError. The current secret is tried
      // first, then the previous one, with the same tolerance; the refusal is recorded once, when both fail.
      const verifies = (webhookSecret: string): boolean => {
        try {
          verifier.verifyHeader(
            Buffer.from(signed),
            signature,
            webhookSecret,
            sdk.webhooks.DEFAULT_TOLERANCE,
          );
          return true;
        } catch {
          return false;
        }
      };
      let secretSlot: WebhookSecretSlot;
      if (verifies(current)) secretSlot = "current";
      else if (previous !== undefined && verifies(previous)) secretSlot = "previous";
      else return invalidSignature();
      return { secretSlot, readEvent: () => readEvent(signed, secretSlot) };
    } catch {
      // An internal exception that reaches here has no value in section 22.2, so none is recorded.
      return null;
    }
  };
  /** Step 5, only ever reached through a verified signature over the same bytes. */
  const readEvent = (
    rawBody: Uint8Array,
    secretSlot: WebhookSecretSlot,
  ): VerifiedWebhook | null => {
    try {
      // Parsed once, after the signature, as constructEvent does; a body that is not JSON, or JSON that is not a provider event,
      // is recorded every time as WEBHOOK_EVENT_INVALID (OBS-SEC-012 items 2 and 3).
      let event: Stripe.Event;
      try {
        event = JSON.parse(new TextDecoder("utf-8").decode(rawBody)) as Stripe.Event;
      } catch {
        return invalidEvent(secretSlot);
      }
      if (!event || typeof event !== "object") return invalidEvent(secretSlot);
      if (
        typeof event.id !== "string" ||
        !/^evt_[A-Za-z0-9_]+$/.test(event.id) ||
        event.object !== "event" ||
        typeof event.type !== "string" ||
        !/^[a-z][a-z0-9_.]{1,127}$/.test(event.type) ||
        !Number.isSafeInteger(event.created) ||
        event.created < 0 ||
        typeof event.livemode !== "boolean" ||
        !event.data ||
        !event.data.object ||
        typeof event.data.object !== "object" ||
        Array.isArray(event.data.object) ||
        !isAccountAbsent((event as { account?: unknown }).account)
      )
        return invalidEvent(secretSlot);
      // A configuration mismatch after a valid signature is never aggregated (OBS-SEC-012, OBS-WHK-004).
      if (event.livemode !== (expectedMode === "live"))
        return reject("ERROR", "SECURITY_FAILURE", "STRIPE_MODE_MISMATCH", secretSlot);
      return {
        id: event.id,
        type: event.type,
        created: event.created,
        livemode: event.livemode,
        ...snapshotOfWebhookEvent(event),
        secretSlot,
      };
    } catch {
      // An internal exception that reaches here has no value in section 22.2, so none is recorded.
      return null;
    }
  };
  return {
    verifySignature,
    verify(rawBody, signature) {
      return verifySignature(rawBody, signature)?.readEvent() ?? null;
    },
  };
}
export { createStripeCheckoutCreator } from "./checkout";
export { createStripeCheckoutCloser } from "./checkout-closure";
