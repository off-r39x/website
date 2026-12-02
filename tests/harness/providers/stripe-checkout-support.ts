// Shared setup for the PR-L1-3a suites (unit, security, integration, provider contract). Test-only.
import type {
  CheckoutSessionRequest,
  CheckoutSessionResult,
  PaymentCheckoutCreator,
} from "@off-r39x/application";
import { createLogger } from "@off-r39x/observability";
import { createStripeCheckoutCreator } from "../../../packages/providers/stripe/src/index.ts";
import { createStripeDouble, type StripeDouble } from "./stripe-double.ts";

export const SYNTHETIC_SECRET = "sk_test_synthetic";
export const ORDER_REF = "11111111-1111-4111-8111-111111111111";
export const ATTEMPT_REF = "22222222-2222-4222-8222-222222222222";
/** A synthetic Order `purchase_cause_key` (canonical lowercase UUID, SPEC-160 §25.1). */
export const BUSINESS_CAUSE_REF = "33333333-3333-5333-8333-33333333333c";
export const IDEMPOTENCY_KEY = "synthetic-checkout-attempt-key-0001";
export const SUCCESS_URL = "https://web.example.com/checkout/success?ref=synthetic";
export const CANCEL_URL = "https://web.example.com/checkout/cancel?ref=synthetic";
export const EXPIRES_AT = 1_700_003_000;

/** A fresh, deliberately mutable request (the caller may change it between invocations). */
export function validRequest(): {
  idempotencyKey: string;
  orderRef: string;
  attemptRef: string;
  currency: string;
  lineItems: { name: string; unitAmount: number; quantity: number }[];
  expiresAt: number;
  successUrl: string;
  cancelUrl: string;
} {
  return {
    idempotencyKey: IDEMPOTENCY_KEY,
    orderRef: ORDER_REF,
    attemptRef: ATTEMPT_REF,
    currency: "JPY",
    lineItems: [
      { name: "Synthetic Ticket Alpha", unitAmount: 3000, quantity: 2 },
      { name: "Synthetic Goods Beta", unitAmount: 1500, quantity: 1 },
    ],
    expiresAt: EXPIRES_AT,
    successUrl: SUCCESS_URL,
    cancelUrl: CANCEL_URL,
  };
}

export interface Harness {
  readonly double: StripeDouble;
  readonly creator: PaymentCheckoutCreator;
  /** Delays requested through `deps.sleep`, in order. */
  readonly sleeps: number[];
  /** Number of calls that reached the transport (including ones the double never records). */
  readonly transport: {
    readonly calls: number;
    /** Date.now() at each call. */
    readonly startedAtMs: readonly number[];
    /** Date.now() at which each call's signal was aborted (the invocation deadline), by call index. */
    readonly abortedAtMs: ReadonlyMap<number, number>;
    readonly signals: readonly (AbortSignal | null | undefined)[];
    /** `init.redirect` of each call. */
    readonly redirects: readonly (RequestRedirect | undefined)[];
  };
  readonly logLines: string[];
}

export interface HarnessOptions {
  readonly expectedMode?: "live" | "test";
  readonly random?: () => number;
  /** Called by the injected `sleep` before the timer starts (to mutate the caller's request, for example). */
  readonly onSleep?: (ms: number) => void;
  /** Wraps the transport (for example to move a virtual clock). */
  readonly beforeTransport?: (callIndex: number) => void;
  /**
   * After the double has recorded the request, rejects the transport call with this error (a Node-style network
   * error such as ECONNRESET or EPIPE). Used to observe whether the SDK re-sends on its own.
   */
  readonly rejectAfterRecord?: () => Error;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly withLogger?: boolean;
  /** Called with each log line as it is written (for example to move a virtual clock while logging). */
  readonly onLog?: (line: string) => void;
}

/**
 * Builds the production creator on the double. With fake timers (`vi.useFakeTimers`) `Date.now()` is the monotonic
 * clock and `sleep` is a recorded setTimeout; drive it with `run()`.
 */
export function createHarness(options: HarnessOptions = {}): Harness {
  const double = createStripeDouble();
  const base = double.asFetch();
  const startedAtMs: number[] = [];
  const abortedAtMs = new Map<number, number>();
  const signals: (AbortSignal | null | undefined)[] = [];
  const redirects: (RequestRedirect | undefined)[] = [];
  const transport = {
    calls: 0,
    startedAtMs,
    abortedAtMs,
    signals,
    redirects,
  };
  const wrapped: typeof fetch = (input, init) => {
    const index = transport.calls;
    transport.calls += 1;
    startedAtMs.push(Date.now());
    signals.push(init?.signal);
    redirects.push(init?.redirect);
    init?.signal?.addEventListener("abort", () => abortedAtMs.set(index, Date.now()), {
      once: true,
    });
    options.beforeTransport?.(index);
    const pending = base(input, init);
    const reject = options.rejectAfterRecord;
    if (reject === undefined) return pending;
    return pending.then(() => Promise.reject(reject()));
  };
  const sleeps: number[] = [];
  const logLines: string[] = [];
  const logger =
    options.withLogger === true
      ? createLogger(
          { service: "API", environment: "test", actor_type: "SYSTEM_WORKER" },
          (line) => {
            logLines.push(line);
            options.onLog?.(line);
          },
        )
      : undefined;
  const creator = createStripeCheckoutCreator(
    SYNTHETIC_SECRET,
    options.expectedMode ?? "test",
    logger,
    wrapped,
    {
      now: options.now ?? (() => Date.now()),
      sleep:
        options.sleep ??
        ((ms: number) => {
          sleeps.push(ms);
          options.onSleep?.(ms);
          return new Promise<void>((resolve) => setTimeout(resolve, ms));
        }),
      random: options.random ?? (() => 0.5),
    },
  );
  return { double, creator, sleeps, transport, logLines };
}

/**
 * Runs one creation under fake timers: lets every timer fire (hangs, deadlines, sleeps) and returns the result with
 * the (virtual) time at which it settled.
 */
export async function run(
  vi: { runAllTimersAsync(): Promise<unknown> },
  harness: Harness,
  request: CheckoutSessionRequest,
): Promise<{ result: CheckoutSessionResult; settledAtMs: number }> {
  let settledAtMs = -1;
  const pending = harness.creator.createCheckoutSession(request).then((result) => {
    settledAtMs = Date.now();
    return result;
  });
  // A response that parses over several real ticks can register the next timer after one pass has finished, so
  // keep letting timers fire (and the event loop turn) until the creation settles.
  let done = false;
  void pending.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  for (let pass = 0; pass < 200 && !done; pass++) {
    await vi.runAllTimersAsync();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  const result = await pending;
  return { result, settledAtMs };
}

/** The (per-invocation) deadline, as observed by when the transport's signal was aborted. */
export function observedDeadlinesMs(harness: Harness): number[] {
  return harness.transport.startedAtMs.map((start, index) => {
    const aborted = harness.transport.abortedAtMs.get(index);
    return aborted === undefined ? Number.NaN : aborted - start;
  });
}

export function invocationStarts(harness: Harness, t0 = 0): number[] {
  return harness.transport.startedAtMs.map((at) => at - t0);
}

export function logRecords(harness: Harness): Record<string, unknown>[] {
  return harness.logLines.map((line) => JSON.parse(line) as Record<string, unknown>);
}
