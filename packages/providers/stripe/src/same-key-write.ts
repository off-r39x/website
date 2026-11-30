import type { CheckoutProviderErrorCode, ProviderFailure } from "@off-r39x/application";
import type { LogEvent } from "@off-r39x/observability";
import {
  DeadlineError,
  type RetryPolicy,
  retryDelay,
  TIMEOUTS,
  withDeadline,
} from "@off-r39x/reliability";
import Stripe from "stripe";
import type { Logger } from "./client";

// Shared by Stripe write calls that carry a caller-owned idempotency key (Checkout now, Refund later).
export type WriteErrorCode = Exclude<CheckoutProviderErrorCode, "INPUT_INVALID">;
type Failure = { readonly errorCode: WriteErrorCode; readonly retryAfterMs?: number | undefined };
type Invocation<T> =
  | { readonly class: "SUCCESS"; readonly value: T }
  | ({
      readonly class: "POSSIBLY_REACHED" | "NOT_ACCEPTED" | "TERMINAL_UNKNOWN" | "DEFINITIVE";
    } & Failure);
export type WriteResult<T> =
  | { readonly kind: "SUCCEEDED"; readonly value: T; readonly invocations: number }
  | (ProviderFailure & { readonly errorCode: WriteErrorCode; readonly invocations: number });
export interface WriteDeps {
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly random: () => number;
}

// RFC 9110 §5.6.7 IMF-fixdate, the form senders must generate; other date forms are ignored.
const IMF_FIXDATE =
  /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;
function httpDate(value: unknown): number | undefined {
  const trimmed = typeof value === "string" ? value.trim() : "";
  const at = IMF_FIXDATE.test(trimmed) ? Date.parse(trimmed) : Number.NaN;
  return Number.isFinite(at) ? at : undefined;
}
/** Retry-After as delta-seconds or an HTTP-date (REL-RTY-008); a date is measured against the response Date. */
function retryAfterMs(error: Stripe.errors.StripeError): number | undefined {
  const headers = error.headers as Record<string, string> | undefined;
  const raw = headers?.["retry-after"];
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const retryAt = httpDate(trimmed);
  if (retryAt === undefined) return undefined;
  return Math.max(0, retryAt - (httpDate(headers?.date) ?? Date.now()));
}
function classifyError(error: unknown): Invocation<never> {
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
  if (status >= 500) return { class: "POSSIBLY_REACHED", errorCode: "STRIPE_SERVER_ERROR" };
  if (status === 408) return { class: "POSSIBLY_REACHED", errorCode: "STRIPE_REQUEST_TIMEOUT" };
  if (status === 409) return { class: "POSSIBLY_REACHED", errorCode: "STRIPE_IDEMPOTENCY_IN_USE" };
  if (
    error.rawType === "idempotency_error" ||
    error instanceof Stripe.errors.StripeIdempotencyError
  )
    return { class: "TERMINAL_UNKNOWN", errorCode: "STRIPE_IDEMPOTENCY_MISMATCH" };
  if (error instanceof Stripe.errors.StripeRateLimitError || status === 429)
    return {
      class: "NOT_ACCEPTED",
      errorCode: "STRIPE_RATE_LIMITED",
      retryAfterMs: retryAfterMs(error),
    };
  if (status === 401 || status === 403)
    return { class: "DEFINITIVE", errorCode: "STRIPE_AUTHENTICATION_FAILED" };
  if (status >= 400) return { class: "DEFINITIVE", errorCode: "STRIPE_REQUEST_REJECTED" };
  return { class: "TERMINAL_UNKNOWN", errorCode: "STRIPE_INVALID_RESPONSE" };
}

/** One invocation: a deadline-bound send and its classification. Late successes count as possibly reached. */
export async function invokeStripeWrite<T>(
  send: (signal: AbortSignal) => Promise<unknown>,
  parse: (value: unknown) => T | "INVALID" | "MODE_MISMATCH",
  deadlineMs: number,
  now: () => number,
): Promise<Invocation<T>> {
  const started = now();
  try {
    const value = await withDeadline(async (signal) => {
      const sent = await send(signal);
      if (now() - started >= deadlineMs) throw new DeadlineError();
      return sent;
    }, deadlineMs);
    const parsed = parse(value);
    if (parsed === "INVALID")
      return { class: "TERMINAL_UNKNOWN", errorCode: "STRIPE_INVALID_RESPONSE" };
    if (parsed === "MODE_MISMATCH")
      return { class: "TERMINAL_UNKNOWN", errorCode: "STRIPE_MODE_MISMATCH" };
    return { class: "SUCCESS", value: parsed };
  } catch (error) {
    // The SDK's own timeout can settle first; an exhausted invocation budget is still our deadline.
    const hasResponse =
      error instanceof Stripe.errors.StripeError && error.statusCode !== undefined;
    if (error instanceof DeadlineError || (!hasResponse && now() - started >= deadlineMs))
      return { class: "POSSIBLY_REACHED", errorCode: "STRIPE_TIMEOUT" };
    return classifyError(error);
  }
}

/** The one same-key retry layer (REL-RTY-006): initial call plus retries under the §11 schedule. */
export async function runSameKeyWrite<T>(options: {
  readonly invoke: (deadlineMs: number) => Promise<Invocation<T>>;
  readonly deps: WriteDeps;
  readonly policy: RetryPolicy;
  readonly logger?: Logger;
  readonly callEvent: "payment.checkout.provider_call" | "refund.provider_call";
  readonly targetType: string;
  readonly targetRef: string;
}): Promise<WriteResult<T>> {
  const { deps, callEvent, policy } = options;
  const emit = (event: Omit<LogEvent, "provider" | "target_type" | "target_ref">) => {
    try {
      options.logger?.log({
        ...event,
        provider: "STRIPE",
        target_type: options.targetType,
        target_ref: options.targetRef,
      });
    } catch {
      /* Logging is not business authority. */
    }
  };
  const t0 = deps.now();
  const limit = t0 + policy.maxElapsedMs;
  let reached = false;
  let previous: { readonly errorCode: WriteErrorCode } | undefined;
  // Only an unchanged key and params may be retried; an unknown outcome is never downgraded.
  const exhausted = (attempt: number, errorCode: WriteErrorCode): WriteResult<T> => {
    const kind = reached ? "UNKNOWN_RESULT" : "TEMPORARY_FAILURE";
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
    const started = deps.now();
    const deadlineMs = Math.min(TIMEOUTS.stripeMs, Math.floor(limit - started));
    // No budget left for a further invocation: finish without counting one that was never sent.
    if (attempt > 1 && deadlineMs < 1 && previous)
      return exhausted(attempt - 1, previous.errorCode);
    if (attempt > 1)
      emit({
        event_name: "reliability.retry.attempted",
        level: "INFO",
        result: "PENDING",
        is_retry: true,
        attempt_number: attempt,
      });
    const outcome = await options.invoke(deadlineMs);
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
    emit({
      ...base,
      event_name: callEvent,
      level: "WARN",
      result: unresolved ? "PENDING" : "FAILED",
      failure_class: unresolved
        ? "UNKNOWN_RESULT"
        : outcome.class === "NOT_ACCEPTED"
          ? "TEMPORARY_FAILURE"
          : "PERMANENT_FAILURE",
      error_code: outcome.errorCode,
    });
    if (outcome.errorCode === "STRIPE_TIMEOUT")
      emit({
        event_name: "reliability.timeout.occurred",
        level: "WARN",
        result: "FAILED",
        is_retry: attempt > 1,
        attempt_number: attempt,
        duration_ms: durationMs,
        failure_class: "UNKNOWN_RESULT",
      });
    const finish = (kind: ProviderFailure["kind"]): WriteResult<T> => ({
      kind,
      errorCode: outcome.errorCode,
      invocations: attempt,
    });
    if (outcome.class === "TERMINAL_UNKNOWN") return finish("UNKNOWN_RESULT");
    if (outcome.class === "DEFINITIVE") return finish(reached ? "UNKNOWN_RESULT" : "BLOCKED");
    previous = outcome;
    if (attempt >= policy.maxAttempts) return exhausted(attempt, outcome.errorCode);
    const wait = Math.max(retryDelay(policy, attempt, deps.random), outcome.retryAfterMs ?? 0);
    if (deps.now() + wait >= limit) return exhausted(attempt, outcome.errorCode);
    emit({
      event_name: "reliability.retry.scheduled",
      level: "INFO",
      result: "PENDING",
      is_retry: true,
      attempt_number: attempt + 1,
      error_code: outcome.errorCode,
    });
    await deps.sleep(wait);
    if (Math.floor(limit - deps.now()) < 1) return exhausted(attempt, outcome.errorCode);
  }
}
