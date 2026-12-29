// SPEC-110 section 29 API-CHK-001 orchestration (PR-L1-3c): start or resume the Checkout of an Order that the Customer owns, and the
// `CheckoutActivator` that a purchase start (section 28) calls after its own transaction has committed. No hono, ApiFailure,
// routes or middleware here (DEV-DEP-001): the route maps the result to HTTP. The Attempt repository (PR-L1-3b), the NOOP record
// and the Stripe ports are structural ports (this layer does not import db or a provider adapter).
//
// Order of work (section 29 steps 3 to 12), every store call closing its own transaction before the next one starts:
//   prepare (transaction A, steps 4-5) -> the Provider creates the Session OUTSIDE any transaction (steps 6-7, REL-PAY-001,
//   REL-TMO-002) -> bind (transaction B, steps 8-11) -> the last check before the URL leaves (step 12).
// An Active Checkout that is usable is re-used (step 3): its URL is read back from Stripe once, the NOOP record is written, and
// only then is the answer checked against the Payment Deadline and returned.
//
// Time. One monotonic clock `monotonicNow` is shared by the Attempt repository, the Stripe creator and this service. The service
// compares it with two absolute deadlines the repository returned: `providerCallDeadlineMs` (the 30 second budget, SPEC-150
// section 21.1; the Provider is not called after it) and `urlReturnDeadlineMs` (the Payment Deadline as of the database clock, section 29
// steps 3 and 12). The URL check is the last thing done before a URL is returned: nothing that awaits follows it.
//
// What is never returned or written to a log: the Checkout URL, the Session ID, the Attempt reference (in a response), the Provider
// key. The Stripe Session is never returned unless the Payment Binding was saved (PAY-CHK-003).
import type {
  CheckoutActivationOutcome,
  CheckoutActivationRequest,
  CheckoutActivator,
  CheckoutSessionResult,
  PaymentCheckoutCreator,
  PaymentLookup,
} from "@off-r39x/application";
import { checkoutReturnUrl } from "@off-r39x/application/checkout-reconciliation";
import { currentLogCorrelation, type LogEvent } from "@off-r39x/observability";
import type { ServiceResult } from "./result.ts";

// ---- the ports (structurally the PR-L1-3b repository and the NOOP record; no import of @off-r39x/db) ----------------------------

/** The digests of the request (never the raw key). */
export type CheckoutClaim = {
  readonly operationId: "API-CHK-001";
  readonly keyDigest: Uint8Array;
  readonly requestDigest: Uint8Array;
};

type PrepareInput = {
  readonly orderRef: string;
  readonly principalProfileRef: string;
  readonly idempotency?: CheckoutClaim;
};
type ProviderRequestSnapshot = {
  readonly idempotencyKey: string;
  readonly orderRef: string;
  readonly attemptRef: string;
  readonly currency: string;
  readonly lineItems: readonly {
    readonly name: string;
    readonly unitAmount: number;
    readonly quantity: number;
  }[];
  readonly expiresAt: number;
  readonly businessCauseRef: string;
};
type PrepareResult =
  | {
      readonly status: "start";
      readonly mode: "created" | "resumed" | "new_attempt";
      readonly attemptRef: string;
      readonly request: ProviderRequestSnapshot;
      readonly providerCallDeadlineMs: number;
    }
  | {
      readonly status: "active";
      readonly orderRef: string;
      readonly attemptRef: string;
      readonly sessionId: string;
      readonly paymentDeadline: string;
      readonly usable: boolean;
      readonly urlReturnDeadlineMs: number;
    }
  | { readonly status: "in_progress"; readonly attemptRef: string }
  | {
      readonly status: "unresolved";
      readonly attemptRef: string;
      readonly creationResult: "UNKNOWN" | "SUCCEEDED";
      readonly converted: boolean;
    }
  | { readonly status: "not_activatable"; readonly reason: "RESOURCES_NOT_HELD" | "SALES_RULE" }
  | { readonly status: "state_conflict" }
  | { readonly status: "not_found" }
  | { readonly status: "reused" }
  | { readonly status: "commit_unknown" }
  | { readonly status: "unavailable" };
type RecordInput = {
  readonly orderRef: string;
  readonly attemptRef: string;
  readonly result: "FAILED" | "UNKNOWN";
  readonly errorCode: string;
  /** With UNKNOWN: only an Attempt that is still PENDING is changed (branch 4). */
  readonly onlyIfPending?: true;
};
type RecordResult =
  | { readonly status: "recorded"; readonly previous: "PENDING" | "UNKNOWN" }
  | { readonly status: "unchanged" }
  | { readonly status: "commit_unknown" }
  | { readonly status: "unavailable" };
type BindInput = {
  readonly orderRef: string;
  readonly attemptRef: string;
  readonly session: {
    readonly sessionId: string;
    readonly createdAt: number;
    readonly expiresAt: number;
    readonly amountTotal: number;
    readonly currency: string;
  };
};
type BindResult =
  | {
      readonly status: "bound" | "already_bound";
      readonly orderRef: string;
      readonly paymentDeadline: string;
      readonly urlReturnDeadlineMs: number;
    }
  | {
      readonly status: "not_bound";
      readonly reason:
        | "AMOUNT_MISMATCH"
        | "CURRENCY_MISMATCH"
        | "EXPIRY_MISMATCH"
        | "DEADLINE_PASSED"
        | "RESOURCES_NOT_HELD"
        | "ORDER_NOT_PREPARED"
        | "SESSION_MISMATCH"
        | "ATTEMPT_NOT_BINDABLE";
      readonly attemptMarkedUnknown: boolean;
    }
  | { readonly status: "commit_unknown" }
  | { readonly status: "unavailable" };

/** Port. Structurally satisfied by `createCheckoutAttemptRepository` of @off-r39x/db. */
export interface CheckoutAttemptStore {
  prepareCheckoutAttempt(input: PrepareInput): Promise<PrepareResult>;
  recordCheckoutAttemptResult(input: RecordInput): Promise<RecordResult>;
  bindCheckoutAndAwaitPayment(input: BindInput): Promise<BindResult>;
}
/** Port. Structurally satisfied by `createCheckoutContinuationRepository` of @off-r39x/db. */
export interface CheckoutNoopRecord {
  recordWithoutBusinessUpdate(
    claim: CheckoutClaim & { readonly principalProfileRef: string },
    orderRef: string,
  ): Promise<{ status: "recorded" | "replay" | "reused" | "commit_unknown" | "unavailable" }>;
}

export interface CheckoutActivationDeps {
  readonly attempts: CheckoutAttemptStore;
  readonly noop: CheckoutNoopRecord;
  readonly creator: PaymentCheckoutCreator;
  /** The read-only Session retrieve; called once for a re-used Checkout (section 29 step 3). */
  readonly lookup: Pick<PaymentLookup, "checkout">;
  /** PUBLIC_WEB_ORIGIN (an exact origin): the success and the cancel URL are `{webOrigin}/purchase/orders/{order_ref}`. */
  readonly webOrigin: string;
  /** The process's monotonic clock in ms; the same function the repository and the creator read. */
  readonly monotonicNow: () => number;
  readonly logger: { log(event: LogEvent): void };
}

/** The 200 `data` of API-CHK-001 (the route checks it against the response schema). */
export type CheckoutContinuationData = {
  order_ref: string;
  state: "AWAITING_PAYMENT";
  checkout: { url: string; payment_deadline: string; reused: boolean };
};
export type ContinueCheckoutResult =
  | ServiceResult<CheckoutContinuationData>
  /** A defect or an outcome that is a 500 INTERNAL_ERROR (retryable false): a Provider refusal, a Consistency Failure. */
  | { kind: "internal" };

/** Port of the route (the second input of `createApp` `purchaseStart`). */
export interface CheckoutContinuation {
  continueCheckout(request: {
    readonly orderRef: string;
    readonly principalProfileRef: string;
    readonly claim: CheckoutClaim;
  }): Promise<ContinueCheckoutResult>;
}

// ---- what the work reports internally ----------------------------------------------------------------------------

type Done =
  | { kind: "ok"; url: string; paymentDeadline: string; reused: boolean }
  | { kind: "conflict" }
  | { kind: "temporary"; code: "STRIPE_TEMPORARY_FAILURE" | "DATABASE_TEMPORARY_FAILURE" }
  | { kind: "key_reused" }
  | { kind: "not_found" }
  | { kind: "internal" };

const STRIPE_TEMPORARY: Done = { kind: "temporary", code: "STRIPE_TEMPORARY_FAILURE" };
const DATABASE_TEMPORARY: Done = { kind: "temporary", code: "DATABASE_TEMPORARY_FAILURE" };
const CONFLICT: Done = { kind: "conflict" };
const INTERNAL: Done = { kind: "internal" };

// A reason for which the Payment Binding is not saved and the Attempt becomes (or stays) UNKNOWN: answered 424 (section 29 branch 3).
const RECOVERABLE_REASONS: ReadonlySet<string> = new Set([
  "AMOUNT_MISMATCH",
  "CURRENCY_MISMATCH",
  "EXPIRY_MISMATCH",
  "DEADLINE_PASSED",
  "RESOURCES_NOT_HELD",
  "ORDER_NOT_PREPARED",
]);
// The money of the Session is not the Order's: a CONSISTENCY_FAILURE record as well (OBS-PAY-003, PAY-ORD-009).
const MONEY_REASONS: ReadonlySet<string> = new Set(["AMOUNT_MISMATCH", "CURRENCY_MISMATCH"]);

type CorrelatedKey = "request_id" | "operation_id" | "operation_execution_id";

export function createCheckoutActivationService(
  deps: CheckoutActivationDeps,
): CheckoutActivator & CheckoutContinuation {
  const { attempts, noop, creator, lookup, monotonicNow, logger } = deps;
  // One string for the first request and the scheduled reconciliation's re-send (PR-L1-3d, plan Q8).
  const returnUrl = (orderRef: string): string => checkoutReturnUrl(deps.webOrigin, orderRef);

  /** A record carrying the request's correlation and Operation; a logger failure never changes the outcome (OBS-GEN-003). */
  const emit = (event: Omit<LogEvent, CorrelatedKey>): void => {
    try {
      const { request_id, operation_id, operation_execution_id } = currentLogCorrelation();
      const operation = operation_id && operation_execution_id;
      logger.log({
        ...event,
        ...(request_id ? { request_id } : {}),
        ...(operation ? { operation_id, operation_execution_id } : {}),
      } as LogEvent);
    } catch {
      /* observability never changes the outcome of the call it describes */
    }
  };
  const target = (attemptRef: string, businessCauseRef: string | undefined) => ({
    target_type: "CHECKOUT_ATTEMPT",
    target_ref: attemptRef,
    ...(businessCauseRef === undefined ? {} : { business_cause_ref: businessCauseRef }),
  });
  const attemptCreated = (attemptRef: string, cause: string): void =>
    emit({
      event_name: "payment.checkout.attempt_created",
      level: "INFO",
      result: "SUCCESS",
      failure_class: "SUCCESS",
      is_retry: false,
      ...target(attemptRef, cause),
    });
  const bindingCompleted = (attemptRef: string, cause: string | undefined): void =>
    emit({
      event_name: "payment.checkout.binding_completed",
      level: "INFO",
      result: "SUCCESS",
      failure_class: "SUCCESS",
      is_retry: false,
      ...target(attemptRef, cause),
    });
  const consistencyFailure = (
    attemptRef: string,
    cause: string | undefined,
    errorCode: string,
  ): void =>
    emit({
      event_name: "payment.checkout.binding_completed",
      level: "ERROR",
      result: "FAILED",
      failure_class: "CONSISTENCY_FAILURE",
      error_code: errorCode,
      is_retry: false,
      ...target(attemptRef, cause),
    });
  const unknownOpened = (attemptRef: string, cause: string | undefined, errorCode?: string): void =>
    emit({
      event_name: "reliability.unknown_result.opened",
      level: "WARN",
      result: "PENDING",
      failure_class: "UNKNOWN_RESULT",
      provider: "STRIPE",
      is_retry: false,
      ...(errorCode === undefined ? {} : { error_code: errorCode }),
      ...target(attemptRef, cause),
    });

  /** The last check before a URL is returned (steps 3 and 12): still before the Payment Deadline on the monotonic clock. */
  const beforeDeadline = (deadlineMs: number): boolean => monotonicNow() < deadlineMs;

  /** Step 3: an Active Checkout that is usable is re-used; its URL is read back from Stripe (once, read-only). */
  async function reuse(
    request: CheckoutActivationRequest,
    claim: CheckoutClaim | undefined,
    active: Extract<PrepareResult, { status: "active" }>,
  ): Promise<Done> {
    if (!active.usable) return CONFLICT;
    const read = await lookup.checkout(active.sessionId);
    if (read.kind === "BLOCKED") return INTERNAL; // a definitive failure (authentication, not found, rejected)
    if (read.kind !== "FOUND") return STRIPE_TEMPORARY;
    if (read.status !== "open" || typeof read.url !== "string" || read.url === "") return CONFLICT;
    const { url } = read;
    if (claim !== undefined) {
      const recorded = await noop.recordWithoutBusinessUpdate(
        { principalProfileRef: request.principalProfileRef, ...claim },
        request.orderRef,
      );
      if (recorded.status === "reused") return { kind: "key_reused" };
      if (recorded.status !== "recorded" && recorded.status !== "replay") return DATABASE_TEMPORARY;
    }
    if (!beforeDeadline(active.urlReturnDeadlineMs)) return CONFLICT;
    return { kind: "ok", url, paymentDeadline: active.paymentDeadline, reused: true };
  }

  /** Steps 6-7 and 8-12 for an Attempt that this request starts. */
  async function start(started: Extract<PrepareResult, { status: "start" }>): Promise<Done> {
    const snapshot = started.request;
    const cause = snapshot.businessCauseRef;
    if (started.mode !== "resumed") attemptCreated(started.attemptRef, cause);

    // Step 6: the 30 second budget counts from before transaction A, also for the first call (REL-PAY-013, REL-TMO-003).
    if (!beforeDeadline(started.providerCallDeadlineMs)) return STRIPE_TEMPORARY;
    const created: CheckoutSessionResult = await creator.createCheckoutSession(
      {
        ...snapshot,
        successUrl: returnUrl(snapshot.orderRef),
        cancelUrl: returnUrl(snapshot.orderRef),
      },
      { deadlineAt: started.providerCallDeadlineMs },
    );

    if (created.kind !== "SUCCEEDED") {
      // Nothing was sent: the Attempt stays PENDING and REL-PAY-013 takes it over after 60 seconds.
      if (created.kind === "TEMPORARY_FAILURE" && created.invocations === 0)
        return STRIPE_TEMPORARY;
      // Not accepted (every call 429) and a definitive refusal are FAILED (PAY-CHK-010); anything else is UNKNOWN.
      const result = created.kind === "UNKNOWN_RESULT" ? "UNKNOWN" : "FAILED";
      const recorded = await attempts.recordCheckoutAttemptResult({
        orderRef: snapshot.orderRef,
        attemptRef: started.attemptRef,
        result,
        errorCode: created.errorCode,
      });
      if (recorded.status === "commit_unknown" || recorded.status === "unavailable")
        return DATABASE_TEMPORARY;
      // Branch 7 lets an UNKNOWN Attempt take UNKNOWN again (its error code only): the unknown result opened before, so
      // only a record from PENDING opens one (SPEC-160 section 22).
      if (recorded.status === "recorded" && result === "UNKNOWN" && recorded.previous === "PENDING")
        unknownOpened(started.attemptRef, cause, created.errorCode);
      if (recorded.status === "recorded" && created.kind === "BLOCKED") return INTERNAL;
      return STRIPE_TEMPORARY;
    }

    // Steps 8-11: transaction B. The Session is returned only if the Binding was saved (PAY-CHK-003).
    let bound: BindResult;
    try {
      bound = await attempts.bindCheckoutAndAwaitPayment({
        orderRef: snapshot.orderRef,
        attemptRef: started.attemptRef,
        session: {
          sessionId: created.sessionId,
          createdAt: created.createdAt,
          expiresAt: created.expiresAt,
          amountTotal: created.amountTotal,
          currency: created.currency,
        },
      });
    } catch (error) {
      // A defect or an unclassified failure of the repository (the Session ID collision is an answer, not a throw): it is
      // logged as what it is, not as a consistency failure (SPEC-160 section 15), and answered 500 by the caller.
      emit({
        event_name: "payment.checkout.binding_completed",
        level: "ERROR",
        result: "FAILED",
        error_code: "UNEXPECTED_INTERNAL_ERROR",
        is_retry: false,
        ...target(started.attemptRef, cause),
      });
      throw error;
    }

    switch (bound.status) {
      case "bound":
      case "already_bound": {
        if (bound.status === "bound") bindingCompleted(started.attemptRef, cause);
        // Step 12 (and branch 6): the last read of the clock, with nothing awaited after it.
        if (!beforeDeadline(bound.urlReturnDeadlineMs)) return CONFLICT;
        return {
          kind: "ok",
          url: created.url,
          paymentDeadline: bound.paymentDeadline,
          reused: bound.status === "already_bound",
        };
      }
      case "not_bound": {
        if (MONEY_REASONS.has(bound.reason) || !RECOVERABLE_REASONS.has(bound.reason))
          consistencyFailure(started.attemptRef, cause, bound.reason);
        if (bound.attemptMarkedUnknown) unknownOpened(started.attemptRef, cause, bound.reason);
        // The Attempt is UNKNOWN and left to the reconciliation (424), except where the Attempt's own state or another
        // Order's Session makes it a defect (500, branches 5 and 6).
        return RECOVERABLE_REASONS.has(bound.reason) ? STRIPE_TEMPORARY : INTERNAL;
      }
      default: {
        // commit_unknown / unavailable: the Binding may or may not exist. Best effort: note the unknown result on the Attempt
        // only if it is still PENDING (one that is already UNKNOWN or resolved is left as it is), and never return the URL
        // (DB-TXN-003, branch 4).
        try {
          const noted = await attempts.recordCheckoutAttemptResult({
            orderRef: snapshot.orderRef,
            attemptRef: started.attemptRef,
            result: "UNKNOWN",
            errorCode: "BINDING_NOT_SAVED",
            onlyIfPending: true,
          });
          if (noted.status === "recorded")
            unknownOpened(started.attemptRef, cause, "BINDING_NOT_SAVED");
        } catch {
          /* the Attempt stays PENDING and REL-PAY-013 handles it after 60 seconds */
        }
        return DATABASE_TEMPORARY;
      }
    }
  }

  /** Steps 1-12. `claim` is the replay record of API-CHK-001; a purchase start passes none (its own record exists). */
  async function run(
    request: CheckoutActivationRequest,
    claim: CheckoutClaim | undefined,
  ): Promise<Done> {
    const prepared = await attempts.prepareCheckoutAttempt({
      orderRef: request.orderRef,
      principalProfileRef: request.principalProfileRef,
      ...(claim === undefined ? {} : { idempotency: claim }),
    });
    switch (prepared.status) {
      case "start":
        return start(prepared);
      case "active":
        return reuse(request, claim, prepared);
      case "in_progress":
        return STRIPE_TEMPORARY;
      case "unresolved":
        // Steps 4: an unknown result is never replaced and the Provider is not called (REL-PAY-013, REL-PAY-004).
        // A SUCCEEDED Attempt on a PREPARED Order without a Binding is a defect, not an unknown result (SPEC-110 section 29
        // branch 8): 500, nothing sent and nothing changed.
        if (prepared.creationResult === "SUCCEEDED") {
          consistencyFailure(prepared.attemptRef, undefined, "ATTEMPT_SUCCEEDED_WITHOUT_BINDING");
          return INTERNAL;
        }
        if (prepared.converted) unknownOpened(prepared.attemptRef, undefined);
        return STRIPE_TEMPORARY;
      case "not_activatable":
      case "state_conflict":
        return CONFLICT;
      case "not_found":
        return { kind: "not_found" };
      case "reused":
        return { kind: "key_reused" };
      default:
        return DATABASE_TEMPORARY;
    }
  }

  const failureOf = (done: Done): CheckoutActivationOutcome => {
    if (done.kind === "ok")
      return {
        kind: "active",
        orderState: "AWAITING_PAYMENT",
        checkout: { url: done.url, paymentDeadline: done.paymentDeadline, reused: done.reused },
      };
    if (done.kind === "conflict") return { kind: "failed", code: "STATE_CONFLICT" };
    if (done.kind === "temporary") return { kind: "failed", code: done.code };
    // not_found, key_reused (activate sends no key) and a defect: never a failure code of the port.
    throw new Error("Checkout activation failed");
  };

  return {
    /** A purchase start's activator (no Idempotency-Key of its own). A defect throws, and the purchase answers 500. */
    async activate(request) {
      return failureOf(await run(request, undefined));
    },

    async continueCheckout(request) {
      const done = await run(request, request.claim);
      switch (done.kind) {
        case "ok":
          return {
            kind: "success",
            status: 200,
            data: {
              order_ref: request.orderRef,
              state: "AWAITING_PAYMENT",
              checkout: {
                url: done.url,
                payment_deadline: done.paymentDeadline,
                reused: done.reused,
              },
            },
          };
        case "conflict":
          return { kind: "rejected", code: "STATE_CONFLICT" };
        case "key_reused":
          return { kind: "rejected", code: "IDEMPOTENCY_KEY_REUSED" };
        case "not_found":
          return { kind: "rejected", code: "RESOURCE_NOT_FOUND" };
        case "temporary":
          return { kind: "temporary", code: done.code };
        default:
          return { kind: "internal" };
      }
    },
  };
}
