import type { CheckoutProviderErrorCode, ProviderFailure } from "@off-r39x/application";
import type { LogEvent } from "@off-r39x/observability";
import {
  DeadlineError,
  OperationAbortedError,
  type RetryPolicy,
  retryDelay,
  TIMEOUTS,
  withDeadline,
} from "@off-r39x/reliability";
import Stripe from "stripe";
import type { Logger } from "./client";
import { logCorrelated } from "./log";

// Shared by Stripe write calls that carry a caller-owned idempotency key (Checkout now, Refund later).
export type WriteErrorCode = Exclude<CheckoutProviderErrorCode, "INPUT_INVALID">;
type Failure = {
  readonly errorCode: WriteErrorCode;
  readonly retryAfterMs?: number | undefined;
  /** `retryAfterMs` anchored on the `now` clock when the response headers arrived (RFC 9110 §10.2.3). */
  readonly retryAt?: number | undefined;
  /** The invocation deadline was reached even though the status decided the class (SPEC-160 §22 timeout event). */
  readonly timedOut?: boolean;
};
type Invocation<T> =
  | { readonly class: "SUCCESS"; readonly value: T }
  /** The budget ran out before the request left: nothing was sent, so it is not an invocation. */
  | { readonly class: "NOT_SENT" }
  | ({
      readonly class: "POSSIBLY_REACHED" | "NOT_ACCEPTED" | "TERMINAL_UNKNOWN" | "DEFINITIVE";
    } & Failure);
type FailureInvocation = Exclude<Invocation<never>, { readonly class: "SUCCESS" | "NOT_SENT" }>;
const timed = (failure: FailureInvocation, timedOut: boolean): FailureInvocation =>
  timedOut ? { ...failure, timedOut } : failure;
export type WriteResult<T> =
  | { readonly kind: "SUCCEEDED"; readonly value: T; readonly invocations: number }
  | (ProviderFailure & { readonly errorCode: WriteErrorCode; readonly invocations: number });
export interface WriteDeps {
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly random: () => number;
}

// RFC 9110 §5.6.7: recipients accept IMF-fixdate and the obsolete RFC 850 and asctime forms, all in GMT.
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MON = `(${MONTHS.join("|")})`;
const TIME = "(\\d{2}):(\\d{2}):(\\d{2})";
const IMF_FIXDATE = new RegExp(
  `^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\\d{2}) ${MON} (\\d{4}) ${TIME} GMT$`,
);
const RFC_850 = new RegExp(
  `^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\\d{2})-${MON}-(\\d{2}) ${TIME} GMT$`,
);
const ASCTIME = new RegExp(`^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) ${MON} ([ \\d]\\d) ${TIME} (\\d{4})$`);

type DateFields = readonly [year: number, month: string, ...rest: number[]];
// [year, month name, day, hour, minute, second] from each form; undefined when the form does not match.
function dateFields(text: string, referenceMs: number): DateFields | undefined {
  const imf = IMF_FIXDATE.exec(text);
  if (imf) return [Number(imf[3]), imf[2] ?? "", ...[imf[1], imf[4], imf[5], imf[6]].map(Number)];
  const rfc850 = RFC_850.exec(text);
  if (rfc850) {
    // A two-digit year more than 50 years ahead is the most recent past year with those digits.
    const current = new Date(referenceMs).getUTCFullYear();
    const year = current - (current % 100) + Number(rfc850[3]);
    const rest = [rfc850[1], rfc850[4], rfc850[5], rfc850[6]].map(Number);
    return [year > current + 50 ? year - 100 : year, rfc850[2] ?? "", ...rest];
  }
  const asc = ASCTIME.exec(text);
  if (asc) return [Number(asc[6]), asc[1] ?? "", ...[asc[2], asc[3], asc[4], asc[5]].map(Number)];
  return undefined;
}
/** Epoch ms of an HTTP-date, or undefined; impossible calendar values are rejected, not normalised. */
function httpDate(value: unknown, referenceMs: number): number | undefined {
  const fields = dateFields(typeof value === "string" ? value.trim() : "", referenceMs);
  if (!fields) return undefined;
  const [year, monthName, day = 0, hour = 0, minute = 0, second = 0] = fields;
  const month = MONTHS.indexOf(monthName);
  const at = Date.UTC(year, month, day, hour, minute, second);
  const d = new Date(at);
  const exact =
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month &&
    d.getUTCDate() === day &&
    d.getUTCHours() === hour &&
    d.getUTCMinutes() === minute &&
    d.getUTCSeconds() === second;
  return exact ? at : undefined;
}
/**
 * Retry-After as delta-seconds or an HTTP-date (REL-RTY-008); a date is measured against the response Date, or without
 * one against `wall`, the wall clock when the headers arrived.
 */
function retryAfterMs(
  headers: Readonly<Record<string, string>> | undefined,
  wall = Date.now(),
): number | undefined {
  const raw = headers?.["retry-after"];
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const reference = httpDate(headers?.date, wall) ?? wall;
  const retryAt = httpDate(trimmed, reference);
  return retryAt === undefined ? undefined : Math.max(0, retryAt - reference);
}
// Statuses that mean the request may have reached Stripe, whatever the body says.
function possiblyReached(status: number): FailureInvocation | undefined {
  if (status >= 500) return { class: "POSSIBLY_REACHED", errorCode: "STRIPE_SERVER_ERROR" };
  if (status === 408) return { class: "POSSIBLY_REACHED", errorCode: "STRIPE_REQUEST_TIMEOUT" };
  if (status === 409) return { class: "POSSIBLY_REACHED", errorCode: "STRIPE_IDEMPOTENCY_IN_USE" };
  return undefined;
}
type Received = {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  /** When the headers arrived, on the invocation's `now` clock. */
  readonly at: number;
  /** The wall clock at that moment (for an HTTP-date Retry-After without a Date header). */
  readonly wallAt: number;
};
/**
 * An error status whose body the SDK could not parse (it then reports no status or headers): classify by the received
 * status. Without a body a 4xx cannot be told apart from an idempotency_error, so it is never BLOCKED.
 */
function classifyUnparsed(received: Received): FailureInvocation {
  const reached = possiblyReached(received.status);
  if (reached) return reached;
  if (received.status === 429)
    return {
      class: "NOT_ACCEPTED",
      errorCode: "STRIPE_RATE_LIMITED",
      retryAfterMs: retryAfterMs(received.headers),
    };
  return { class: "TERMINAL_UNKNOWN", errorCode: "STRIPE_INVALID_RESPONSE" };
}
function classifyError(error: unknown): FailureInvocation {
  if (!(error instanceof Stripe.errors.StripeError))
    return { class: "TERMINAL_UNKNOWN", errorCode: "UNEXPECTED_INTERNAL_ERROR" };
  const status = error.statusCode;
  if (status === undefined) {
    const detail = (error as { detail?: unknown }).detail;
    if (
      error.type === "StripeConnectionError" &&
      (detail as { code?: unknown })?.code === "ETIMEDOUT"
    )
      return { class: "POSSIBLY_REACHED", errorCode: "STRIPE_TIMEOUT" };
    return { class: "POSSIBLY_REACHED", errorCode: "STRIPE_CONNECTION_ERROR" };
  }
  // An explicit idempotency_error decides before the status: only a request still in progress on the same key
  // (code idempotency_key_in_use) can be resolved by retrying; anything else is a key / params mismatch.
  if (
    error.rawType === "idempotency_error" ||
    error instanceof Stripe.errors.StripeIdempotencyError
  )
    return error.code === "idempotency_key_in_use"
      ? { class: "POSSIBLY_REACHED", errorCode: "STRIPE_IDEMPOTENCY_IN_USE" }
      : { class: "TERMINAL_UNKNOWN", errorCode: "STRIPE_IDEMPOTENCY_MISMATCH" };
  const reached = possiblyReached(status);
  if (reached) return reached;
  if (error instanceof Stripe.errors.StripeRateLimitError || status === 429)
    return {
      class: "NOT_ACCEPTED",
      errorCode: "STRIPE_RATE_LIMITED",
      retryAfterMs: retryAfterMs(error.headers as Record<string, string> | undefined),
    };
  // A 4xx is definitive only with a documented Stripe type; an error object without one cannot be told apart from an
  // idempotency_error, so it must not become BLOCKED.
  if (error.rawType !== "invalid_request_error" && error.rawType !== "card_error")
    return { class: "TERMINAL_UNKNOWN", errorCode: "STRIPE_INVALID_RESPONSE" };
  if (status === 401 || status === 403)
    return { class: "DEFINITIVE", errorCode: "STRIPE_AUTHENTICATION_FAILED" };
  if (status >= 400) return { class: "DEFINITIVE", errorCode: "STRIPE_REQUEST_REJECTED" };
  return { class: "TERMINAL_UNKNOWN", errorCode: "STRIPE_INVALID_RESPONSE" };
}

/** Wraps the SDK's transport for one invocation (see `invokeStripeWrite`). */
export type WrapTransport = (inner: typeof fetch) => typeof fetch;

/** A one-chunk stream (no timers, no I/O), so fetch has no body source to re-send. */
function streamOf(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}
const NULL_BODY_STATUS: ReadonlySet<number> = new Set([101, 204, 205, 304]);
/**
 * `scalar`: JSON that is not an object or array (true, 1, "text", null). `error`: an object whose `error` is an object,
 * the only shape of a Stripe API error (a string `error` is the SDK's OAuth path). `other`: anything else.
 */
function inspectBody(text: string): "scalar" | "error" | "other" {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return "other";
  }
  if (value === null || typeof value !== "object") return "scalar";
  const error = (value as { error?: unknown }).error;
  return typeof error === "object" && error !== null && !Array.isArray(error) ? "error" : "other";
}

/**
 * One invocation: a send bound by the absolute `deadlineAt` (on the `now` clock) and its classification; the remaining
 * time is read from that instant when the timer is set and again right before fetch, so a delay before either cannot
 * move the deadline. Late successes count as possibly reached.
 * `send` builds its SDK client on `wrap(transport)`, which adds the invocation's abort signal, re-checks the deadline
 * right before fetch (SDK preparation takes time; nothing leaves after it), calls `onSent` once the request has been
 * handed to fetch, and records the HTTP status and headers so they still decide when the body cannot be used.
 * `abort` (the caller's signal, REL-REC-002) ends the invocation like the deadline does: before the request is handed to fetch
 * nothing is sent (NOT_SENT); after it the request may have reached Stripe (possibly reached).
 */
export async function invokeStripeWrite<T>(
  send: (wrap: WrapTransport) => Promise<unknown>,
  parse: (value: unknown) => T | "INVALID" | "MODE_MISMATCH",
  deadlineAt: number,
  now: () => number,
  onSent: () => void = () => {},
  abort?: AbortSignal,
): Promise<Invocation<T>> {
  const timerMs = Math.floor(deadlineAt - now());
  if (timerMs < 1 || abort?.aborted) return { class: "NOT_SENT" };
  let received: Received | undefined;
  let refused = false;
  let handed = false;
  let bodyRead = false;
  let errorObject = false;
  // Retry-After counts from the headers, not from the end of the body (a slow body must not be counted twice).
  // Both clocks are read when the headers arrive, so neither form counts the body time twice.
  const done = (failure: FailureInvocation, late: boolean): FailureInvocation => {
    if (failure.retryAfterMs === undefined || !received) return timed(failure, late);
    const ms = retryAfterMs(received.headers, received.wallAt);
    return timed(ms === undefined ? failure : { ...failure, retryAt: received.at + ms }, late);
  };
  const wrapWith =
    (signal: AbortSignal): WrapTransport =>
    (inner) =>
    async (input, init) => {
      if (Math.floor(deadlineAt - now()) < 1 || abort?.aborted) {
        refused = true;
        throw new DeadlineError();
      }
      // redirect: "manual": a followed 307/308 would re-send the POST (key and order refs included) outside the
      // deadline check and the invocation count, possibly to another origin.
      // A body with a source (a string) lets fetch re-send the POST on a new connection after a 421, outside the
      // deadline check and the invocation count; a stream body has none, so the first response is the one classified.
      const body = typeof init?.body === "string" ? streamOf(init.body) : init?.body;
      const pending = inner(input, {
        ...init,
        body,
        duplex: "half",
        redirect: "manual",
        signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
      } as RequestInit);
      handed = true;
      onSent();
      const response = await pending;
      const headers: Record<string, string> = {};
      response.headers.forEach((value, name) => {
        headers[name.toLowerCase()] = value;
      });
      received = { status: response.status, headers, at: now(), wallAt: Date.now() };
      // The body is buffered here, under the same signal: a JSON scalar would make the SDK reject an internal
      // promise unhandled (defining lastResponse on a primitive) and never settle, so it never reaches the SDK.
      const text = await response.text();
      bodyRead = true;
      const shape = inspectBody(text);
      errorObject = shape === "error";
      if (shape === "scalar") {
        throw new TypeError("Stripe response body is a JSON scalar");
      }
      return new Response(NULL_BODY_STATUS.has(response.status) ? null : text, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    };
  try {
    const value = await withDeadline((signal) => send(wrapWith(signal)), timerMs, abort);
    const late = now() >= deadlineAt;
    // The SDK returns any JSON body without an `error` field, whatever the status.
    if (received && received.status >= 400) return done(classifyUnparsed(received), late);
    // Only a 2xx can carry a created Session: a redirect or other status is never a success.
    if (received && (received.status < 200 || received.status >= 300))
      return timed({ class: "TERMINAL_UNKNOWN", errorCode: "STRIPE_INVALID_RESPONSE" }, late);
    // A received response is judged before lateness: an invalid one is terminal even at the deadline.
    const parsed = parse(value);
    if (parsed === "INVALID")
      return timed({ class: "TERMINAL_UNKNOWN", errorCode: "STRIPE_INVALID_RESPONSE" }, late);
    if (parsed === "MODE_MISMATCH")
      return timed({ class: "TERMINAL_UNKNOWN", errorCode: "STRIPE_MODE_MISMATCH" }, late);
    // A valid Session after the deadline counts as possibly reached; the same key replays it.
    if (late) return { class: "POSSIBLY_REACHED", errorCode: "STRIPE_TIMEOUT" };
    return { class: "SUCCESS", value: parsed };
  } catch (error) {
    if (refused) return { class: "NOT_SENT" };
    // The caller's abort before the request was handed to fetch: nothing left.
    if (error instanceof OperationAbortedError && !handed) return { class: "NOT_SENT" };
    // The SDK's own timeout can settle first; an exhausted invocation budget is still our deadline. The caller's abort is its
    // deadline arriving early.
    const late =
      error instanceof DeadlineError ||
      error instanceof OperationAbortedError ||
      now() >= deadlineAt;
    // A received redirect or other non-2xx, non-error status is never a Session, decided before any error the SDK
    // built from its body (an idempotency_error included) and also when its body stalls or is cut off: it is not
    // re-sent as in use, a timeout or a connection error.
    if (received && received.status < 400 && (received.status < 200 || received.status >= 300))
      return timed({ class: "TERMINAL_UNKNOWN", errorCode: "STRIPE_INVALID_RESPONSE" }, late);
    // A 2xx whose body was read in full is no connection failure: whatever the SDK then fails on (an error body, a JSON
    // scalar, non-JSON, a plain TypeError) makes it an invalid response, also at the deadline. Only our own deadline
    // firing before the SDK settled leaves it a timeout. A body cut off mid-read was never read in full.
    if (received && bodyRead && received.status < 300 && !(error instanceof DeadlineError))
      return timed({ class: "TERMINAL_UNKNOWN", errorCode: "STRIPE_INVALID_RESPONSE" }, late);
    const parsedError =
      error instanceof Stripe.errors.StripeError && error.statusCode !== undefined;
    // A parsed Stripe error body carries its own status, type and code, but only an `error` object is a Stripe API
    // error; a string `error` (the SDK's OAuth path) leaves the received status to decide below.
    if (parsedError && (errorObject || !received)) return done(classifyError(error), late);
    // Otherwise an error status already received still decides: the body was unparseable or a JSON scalar, or
    // stalled past the deadline after the headers (a 429's Retry-After must not be lost).
    if (received && received.status >= 400) return done(classifyUnparsed(received), late);
    if (late) return { class: "POSSIBLY_REACHED", errorCode: "STRIPE_TIMEOUT" };
    return done(classifyError(error), false);
  }
}

/** The one same-key retry layer (REL-RTY-006): initial call plus retries under the §11 schedule. */
export async function runSameKeyWrite<T>(options: {
  /** `deadlineAt` is absolute on `deps.now`: the invocation must not send at or after it. */
  readonly invoke: (deadlineAt: number, onSent: () => void) => Promise<Invocation<T>>;
  readonly deps: WriteDeps;
  readonly policy: RetryPolicy;
  readonly logger?: Logger;
  readonly callEvent: "payment.checkout.provider_call" | "refund.provider_call";
  readonly targetType: string;
  readonly targetRef: string;
  /** SPEC-160 §10, §22: the safe Business Cause reference, on every event (null when the caller has none). */
  readonly businessCauseRef: string | null;
  /**
   * An absolute time on `deps.now` that no invocation may reach, on top of `policy.maxElapsedMs` (REL-PAY-013,
   * SPEC-150 section 21.1). A value that is not a finite number sends nothing (fail closed).
   */
  readonly deadlineAt?: number | undefined;
  /**
   * At most this many invocations (a positive safe integer; the caller checks it), on top of `policy.maxAttempts`. The scheduled
   * reconciliation (SPEC-150 section 21.2, REL-RTY-006) passes 1: the 1 minute cadence is the only retry layer there. Without it the
   * policy decides, as before.
   */
  readonly maxInvocations?: number | undefined;
  /** The caller's signal (REL-REC-002): once it has aborted no further invocation starts (the invocation itself honours it too). */
  readonly signal?: AbortSignal | undefined;
}): Promise<WriteResult<T>> {
  const { deps, callEvent, policy } = options;
  const maxAttempts =
    options.maxInvocations === undefined
      ? policy.maxAttempts
      : Math.min(policy.maxAttempts, options.maxInvocations);
  const emit = (
    event: Omit<LogEvent, "provider" | "target_type" | "target_ref" | "business_cause_ref">,
  ) => {
    try {
      // The calling operation's request_id / operation_id / operation_execution_id (OBS-PAY-010, OBS-GEN-002).
      logCorrelated(options.logger, {
        ...event,
        provider: "STRIPE",
        target_type: options.targetType,
        target_ref: options.targetRef,
        business_cause_ref: options.businessCauseRef,
      });
    } catch {
      /* Logging is not business authority. */
    }
  };
  const t0 = deps.now();
  // The caller's deadlineAt only shortens the budget, never extends it; a non-finite one leaves no budget at all, so the
  // first invocation is NOT_SENT (REL-PAY-013, SPEC-150 section 21.1, REL-TMO-003).
  const own = t0 + policy.maxElapsedMs;
  const limit =
    "deadlineAt" in options && options.deadlineAt !== undefined
      ? Number.isFinite(options.deadlineAt)
        ? Math.min(own, options.deadlineAt)
        : t0
      : own;
  let reached = false;
  let previous: { readonly errorCode: WriteErrorCode } | undefined;
  // Only an unchanged key and params may be retried; an unknown outcome is never downgraded.
  const exhausted = (attempt: number, errorCode: WriteErrorCode): WriteResult<T> => {
    const kind = reached ? "UNKNOWN_RESULT" : "TEMPORARY_FAILURE";
    // With `maxInvocations` the retry budget is the scheduled reconciliation's whole cadence (REL-RTY-006): its exhaustion is
    // recorded by the 30 minute Review, not here (plan v2.3).
    if (options.maxInvocations === undefined)
      emit({
        event_name: "reliability.retry.exhausted",
        level: "ERROR",
        result: "FAILED",
        is_retry: attempt > 1,
        attempt_number: attempt,
        failure_class: kind,
      });
    return { kind, errorCode, invocations: attempt };
  };
  for (let attempt = 1; ; attempt++) {
    // No budget left for a further invocation: finish without counting one that was never sent.
    if (attempt > 1 && previous && (Math.floor(limit - deps.now()) < 1 || options.signal?.aborted))
      return exhausted(attempt - 1, previous.errorCode);
    const started = deps.now();
    const deadlineMs = Math.min(TIMEOUTS.stripeMs, Math.floor(limit - started));
    if (attempt > 1 && deadlineMs < 1 && previous)
      return exhausted(attempt - 1, previous.errorCode);
    // retry.attempted is written once the retry has been handed to fetch (SPEC-160 §22), so a slow log neither
    // delays the send nor records a retry that never left.
    const onSent = () => {
      if (attempt > 1)
        emit({
          event_name: "reliability.retry.attempted",
          level: "INFO",
          result: "PENDING",
          is_retry: true,
          attempt_number: attempt,
        });
    };
    const outcome = await options.invoke(started + deadlineMs, onSent);
    if (outcome.class === "NOT_SENT")
      return previous
        ? exhausted(attempt - 1, previous.errorCode)
        : { kind: "TEMPORARY_FAILURE", errorCode: "STRIPE_TIMEOUT", invocations: 0 };
    const durationMs = Math.max(0, Math.round(deps.now() - started));
    const base = { is_retry: attempt > 1, attempt_number: attempt, duration_ms: durationMs };
    if (outcome.class === "SUCCESS") {
      emit({
        ...base,
        event_name: callEvent,
        level: "INFO",
        result: "SUCCESS",
        failure_class: "SUCCESS",
      });
      return { kind: "SUCCEEDED", value: outcome.value, invocations: attempt };
    }
    const unresolved = outcome.class !== "NOT_ACCEPTED" && outcome.class !== "DEFINITIVE";
    reached ||= unresolved;
    const failureClass = unresolved
      ? "UNKNOWN_RESULT"
      : outcome.class === "NOT_ACCEPTED"
        ? "TEMPORARY_FAILURE"
        : "PERMANENT_FAILURE";
    emit({
      ...base,
      event_name: callEvent,
      level: "WARN",
      result: unresolved ? "PENDING" : "FAILED",
      failure_class: failureClass,
      error_code: outcome.errorCode,
    });
    // The deadline is recorded whenever it was reached, also when the received status decided the class.
    if (outcome.errorCode === "STRIPE_TIMEOUT" || outcome.timedOut)
      emit({
        event_name: "reliability.timeout.occurred",
        level: "WARN",
        result: "FAILED",
        is_retry: attempt > 1,
        attempt_number: attempt,
        duration_ms: durationMs,
        failure_class: failureClass,
      });
    const finish = (kind: ProviderFailure["kind"]): WriteResult<T> => ({
      kind,
      errorCode: outcome.errorCode,
      invocations: attempt,
    });
    if (outcome.class === "TERMINAL_UNKNOWN") return finish("UNKNOWN_RESULT");
    if (outcome.class === "DEFINITIVE") return finish(reached ? "UNKNOWN_RESULT" : "BLOCKED");
    previous = outcome;
    if (attempt >= maxAttempts) return exhausted(attempt, outcome.errorCode);
    // Retry-After is what is left of it now, counted from when the headers arrived.
    const retryAfter =
      outcome.retryAt === undefined
        ? (outcome.retryAfterMs ?? 0)
        : Math.max(0, outcome.retryAt - deps.now());
    const wait = Math.max(retryDelay(policy, attempt, deps.random), retryAfter);
    if (deps.now() + wait >= limit) return exhausted(attempt, outcome.errorCode);
    emit({
      event_name: "reliability.retry.scheduled",
      level: "INFO",
      result: "PENDING",
      is_retry: true,
      attempt_number: attempt + 1,
      error_code: outcome.errorCode,
    });
    // Re-check after logging: a slow log must not push the wait past the budget (SPEC-150 §21.1).
    if (deps.now() + wait >= limit) return exhausted(attempt, outcome.errorCode);
    await deps.sleep(wait);
    if (Math.floor(limit - deps.now()) < 1) return exhausted(attempt, outcome.errorCode);
  }
}
