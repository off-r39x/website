import type {
  CheckoutPaymentCloser,
  CheckoutPaymentClosureRequest,
  CheckoutPaymentClosureResult,
  PaymentLookup,
} from "@off-r39x/application";
import type { LogEvent } from "@off-r39x/observability";
import { TIMEOUTS } from "@off-r39x/reliability";
import { client, type Logger } from "./client";
import { logCorrelated } from "./log";
import { invokeStripeWrite, type WrapTransport, type WriteErrorCode } from "./same-key-write";

// SPEC-150 REL-PAY-016: end the Checkout Session of an unpaid Order with Stripe. One lookup, one expire only when the Session is
// open, and one more lookup when the expire response did not confirm the end. No automatic retry (SPEC-150 section 11); the
// outcome of a call that cannot be told is settled by the lookup, never by repeating the expire.
const SESSION_ID = /^cs_[A-Za-z0-9_]+$/;
const LOWER_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// A connection failure that proves nothing left this process (no TCP connection was made).
const NOT_SENT_CODES: ReadonlySet<string> = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);
const BODY_LIMIT = 8192;
const UNRESOLVED: CheckoutPaymentClosureResult = { kind: "UNRESOLVED" };

type Judgement = "PAID" | "CLOSED" | "OPEN" | "UNRESOLVED";
type Failure = {
  readonly failureClass: "TEMPORARY_FAILURE" | "PERMANENT_FAILURE" | "UNKNOWN_RESULT" | null;
  readonly level: "WARN" | "ERROR";
  readonly result: "PENDING" | "FAILED";
  readonly errorCode: WriteErrorCode;
  readonly timeout: boolean;
};
/** What the transport saw of the one expire call, outside the SDK. */
type Seen = { status?: number; code?: string; text: string };
type Expired = { readonly status: string; readonly paymentStatus: string };

const fail = (
  failureClass: Failure["failureClass"],
  errorCode: WriteErrorCode,
  timeout = false,
): Failure => ({
  failureClass,
  level: "WARN",
  result: failureClass === "UNKNOWN_RESULT" ? "PENDING" : "FAILED",
  errorCode,
  timeout,
});

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function codeOf(error: unknown): string | undefined {
  if (!isObject(error)) return undefined;
  const direct = error.code;
  if (typeof direct === "string") return direct;
  const cause = error.cause;
  return isObject(cause) && typeof cause.code === "string" ? cause.code : undefined;
}

/** Records the HTTP status, the code of a rejected fetch and (409 only) the body, then hands everything on unchanged. */
const observe =
  (seen: Seen) =>
  (inner: typeof fetch): typeof fetch =>
  async (input, init) => {
    let response: Response;
    try {
      response = await inner(input, init);
    } catch (error) {
      const code = codeOf(error);
      if (code !== undefined) seen.code = code;
      throw error;
    }
    seen.status = response.status;
    if (response.status !== 409 || !response.body) return response;
    const decoder = new TextDecoder();
    const tap = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        if (seen.text.length < BODY_LIMIT) seen.text += decoder.decode(chunk, { stream: true });
        controller.enqueue(chunk);
      },
    });
    return new Response(response.body.pipeThrough(tap), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };

function parseExpired(value: unknown, sessionId: string): Expired | "INVALID" {
  if (!isObject(value)) return "INVALID";
  const { object, id, status, payment_status } = value;
  if (
    object !== "checkout.session" ||
    id !== sessionId ||
    typeof status !== "string" ||
    !["open", "complete", "expired"].includes(status) ||
    typeof payment_status !== "string" ||
    !["paid", "unpaid", "no_payment_required"].includes(payment_status)
  )
    return "INVALID";
  return { status, paymentStatus: payment_status };
}

/** A 409 is a request in progress on the same key unless its body is a readable Stripe error of another kind. */
function classify409(text: string): Failure {
  let error: unknown;
  try {
    const body: unknown = JSON.parse(text);
    error = isObject(body) ? body.error : undefined;
  } catch {
    error = undefined;
  }
  if (
    !isObject(error) ||
    (error.type === "idempotency_error" && error.code === "idempotency_key_in_use")
  )
    return fail("UNKNOWN_RESULT", "STRIPE_IDEMPOTENCY_IN_USE");
  return fail(
    "PERMANENT_FAILURE",
    error.type === "idempotency_error" ? "STRIPE_IDEMPOTENCY_MISMATCH" : "STRIPE_REQUEST_REJECTED",
  );
}

/** The REL-PAY-016 classes of one expire call (plan table B), decided by what was seen, not by the Stripe error code. */
function classifyFailure(
  outcome: { readonly errorCode: WriteErrorCode; readonly timedOut?: boolean | undefined },
  seen: Seen,
): Failure {
  // Not a Stripe error and not the deadline (OBS-PAY-010): an internal error, whatever was seen.
  if (outcome.errorCode === "UNEXPECTED_INTERNAL_ERROR")
    return {
      failureClass: null,
      level: "ERROR",
      result: "FAILED",
      errorCode: "UNEXPECTED_INTERNAL_ERROR",
      timeout: false,
    };
  const { status } = seen;
  const timedOut = outcome.timedOut === true || outcome.errorCode === "STRIPE_TIMEOUT";
  if (status === undefined) {
    if (outcome.errorCode === "STRIPE_TIMEOUT")
      return fail("UNKNOWN_RESULT", "STRIPE_TIMEOUT", true);
    if (outcome.errorCode === "STRIPE_CONNECTION_ERROR")
      return seen.code !== undefined && NOT_SENT_CODES.has(seen.code)
        ? fail("TEMPORARY_FAILURE", "STRIPE_CONNECTION_ERROR")
        : fail("UNKNOWN_RESULT", "STRIPE_CONNECTION_ERROR");
    return fail("UNKNOWN_RESULT", outcome.errorCode);
  }
  if (status < 400 || status >= 500)
    return fail(
      "UNKNOWN_RESULT",
      status >= 500 ? "STRIPE_SERVER_ERROR" : outcome.errorCode,
      timedOut,
    );
  // A 4xx whose body did not finish before the deadline was never received whole: the call timed out, and REL-PAY-016 classifies
  // a timeout as UNKNOWN_RESULT whatever the status said.
  if (outcome.timedOut === true) return fail("UNKNOWN_RESULT", "STRIPE_TIMEOUT", true);
  if (status === 409) return classify409(seen.text);
  if (status === 429) return fail("TEMPORARY_FAILURE", "STRIPE_RATE_LIMITED");
  if (status === 408) return fail("PERMANENT_FAILURE", "STRIPE_REQUEST_TIMEOUT");
  if (status === 401 || status === 403)
    return fail("PERMANENT_FAILURE", "STRIPE_AUTHENTICATION_FAILED");
  return fail(
    "PERMANENT_FAILURE",
    status === 400 && outcome.errorCode === "STRIPE_IDEMPOTENCY_MISMATCH"
      ? "STRIPE_IDEMPOTENCY_MISMATCH"
      : "STRIPE_REQUEST_REJECTED",
  );
}

function judge(found: Awaited<ReturnType<PaymentLookup["checkout"]>>): Judgement {
  if (found.kind !== "FOUND") return "UNRESOLVED";
  if (found.status === "complete" && found.paymentStatus === "paid") return "PAID";
  if (found.status === "expired" && found.paymentStatus === "unpaid") return "CLOSED";
  if (found.status === "open") return "OPEN";
  return "UNRESOLVED";
}

const outcomeOf = (judgement: Judgement): CheckoutPaymentClosureResult =>
  judgement === "PAID"
    ? { kind: "PAID" }
    : judgement === "CLOSED"
      ? { kind: "UNPAID_AND_CLOSED" }
      : UNRESOLVED;

export function createStripeCheckoutCloser(
  secret: string,
  lookup: PaymentLookup,
  logger?: Logger,
  transport?: typeof fetch,
  deps?: { readonly now?: () => number },
): CheckoutPaymentCloser {
  const now = deps?.now ?? (() => performance.now());

  /** One expire call: at most one Provider request, always one record. Returns whether the response shows the end. */
  async function expireOnce(sessionId: string, attemptRef: string, key: string): Promise<boolean> {
    const seen: Seen = { text: "" };
    const send = (wrap: WrapTransport) =>
      client(secret, wrap(observe(seen)(transport ?? fetch))).checkout.sessions.expire(
        sessionId,
        undefined,
        { idempotencyKey: key },
      );
    let started = 0;
    let closed = false;
    let failure: Failure | null = null;
    let unexpected = false;
    let duration = 0;
    try {
      started = now();
      const outcome = await invokeStripeWrite(
        send,
        (value) => parseExpired(value, sessionId),
        started + TIMEOUTS.stripeMs,
        now,
      );
      if (outcome.class === "SUCCESS") {
        closed = outcome.value.status === "expired" && outcome.value.paymentStatus === "unpaid";
      } else if (outcome.class === "NOT_SENT") {
        failure = fail("TEMPORARY_FAILURE", "STRIPE_TIMEOUT", true);
      } else {
        failure = classifyFailure(outcome, seen);
      }
    } catch {
      // Neither a Stripe error nor the deadline (the clock itself may be what failed): the record must not depend on it.
      unexpected = true;
    }
    try {
      duration = Math.max(0, Math.round(now() - started));
      if (!Number.isFinite(duration)) duration = 0;
    } catch {
      duration = 0;
    }
    const common = {
      provider: "STRIPE",
      is_retry: false,
      duration_ms: duration,
      target_type: "CHECKOUT_ATTEMPT",
      target_ref: attemptRef,
    } as const;
    if (unexpected) {
      logCorrelated(logger, {
        ...common,
        event_name: "payment.checkout.provider_call",
        level: "ERROR",
        result: "FAILED",
        failure_class: null,
        error_code: "UNEXPECTED_INTERNAL_ERROR",
      } as Omit<LogEvent, "request_id" | "operation_id" | "operation_execution_id">);
      return false;
    }
    if (failure === null) {
      logCorrelated(logger, {
        ...common,
        event_name: "payment.checkout.provider_call",
        level: "INFO",
        result: "SUCCESS",
        failure_class: "SUCCESS",
      } as Omit<LogEvent, "request_id" | "operation_id" | "operation_execution_id">);
      return closed;
    }
    logCorrelated(logger, {
      ...common,
      event_name: "payment.checkout.provider_call",
      level: failure.level,
      result: failure.result,
      failure_class: failure.failureClass,
      error_code: failure.errorCode,
    } as Omit<LogEvent, "request_id" | "operation_id" | "operation_execution_id">);
    if (failure.timeout)
      logCorrelated(logger, {
        ...common,
        event_name: "reliability.timeout.occurred",
        level: "WARN",
        result: "FAILED",
        failure_class: failure.failureClass,
      } as Omit<LogEvent, "request_id" | "operation_id" | "operation_execution_id">);
    return false;
  }

  async function lookupOnce(sessionId: string): Promise<Judgement> {
    try {
      return judge(await lookup.checkout(sessionId));
    } catch {
      return "UNRESOLVED";
    }
  }

  return {
    async closeUnpaidCheckout(
      request: CheckoutPaymentClosureRequest,
    ): Promise<CheckoutPaymentClosureResult> {
      try {
        const { checkoutSessionId: sessionId, checkoutAttemptRef: attemptRef } = request;
        if (
          typeof sessionId !== "string" ||
          !SESSION_ID.test(sessionId) ||
          typeof attemptRef !== "string" ||
          !LOWER_UUID.test(attemptRef)
        )
          return UNRESOLVED;
        const first = await lookupOnce(sessionId);
        if (first !== "OPEN") return outcomeOf(first);
        // The key is derived, never stored or logged (REL-PAY-016 2, SPEC-070 section 30).
        if (await expireOnce(sessionId, attemptRef, `checkout-expire:${attemptRef}`))
          return { kind: "UNPAID_AND_CLOSED" };
        // The response did not confirm the end: one more lookup decides. A Session that is still open is not settled.
        const last = await lookupOnce(sessionId);
        return outcomeOf(last === "OPEN" ? "UNRESOLVED" : last);
      } catch {
        return UNRESOLVED;
      }
    },
  };
}
