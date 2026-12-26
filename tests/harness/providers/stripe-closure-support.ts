// Shared setup of the PR-L1-2e-4 suites (unit, integration, security, API, DB, concurrency): the production Checkout Session
// closure (createStripeCheckoutCloser, SPEC-150 REL-PAY-016) and the production lookup (createStripeLookup) on one transport,
// the Stripe closure double (stripe-closure-double.ts), with the recording logger that goes through the real createLogger
// (stripe-log-rig.ts). Test only; synthetic data only; nothing here is reachable from production code (production-no-tests).
import type {
  CheckoutPaymentCloser,
  CheckoutPaymentClosureRequest,
  CheckoutPaymentClosureResult,
  PaymentLookup,
} from "@off-r39x/application";
import {
  createStripeCheckoutCloser,
  createStripeLookup,
} from "../../../packages/providers/stripe/src/index.ts";
import {
  createStripeClosureDouble,
  type SessionState,
  type StripeClosureDouble,
} from "./stripe-closure-double.ts";
import { createStripeLogRig, type StripeLogger, type StripeLogRig } from "./stripe-log-rig.ts";

export { SYNTHETIC_API_KEY as SECRET } from "./stripe-log-rig.ts";

import { SYNTHETIC_API_KEY } from "./stripe-log-rig.ts";

export const ORDER_REF = "11111111-1111-4111-8111-111111111111";
/** The public_ref of a Checkout Attempt (canonical lowercase UUID); the expire key derives from it. */
export const ATTEMPT_REF = "22222222-2222-4222-8222-222222222222";
export const OTHER_ATTEMPT_REF = "33333333-3333-4333-8333-333333333333";
export const SESSION_ID = "cs_test_synthetic0000000000000001";
export const expireKeyOf = (attemptRef: string): string => `checkout-expire:${attemptRef}`;
export const EXPIRE_KEY_PREFIX = "checkout-expire:";

export function closeRequest(
  overrides: Partial<CheckoutPaymentClosureRequest> = {},
): CheckoutPaymentClosureRequest {
  return {
    orderRef: ORDER_REF,
    checkoutAttemptRef: ATTEMPT_REF,
    checkoutSessionId: SESSION_ID,
    ...overrides,
  };
}

export interface TransportLog {
  /** Calls that reached the transport (the lookup's and the expire's), in order. */
  readonly methods: string[];
  readonly urls: string[];
  /** Date.now() at each call (a fake clock when fake timers are on). */
  readonly startedAtMs: number[];
  /** Date.now() at which each call's signal aborted, by call index. */
  readonly abortedAtMs: Map<number, number>;
  readonly signals: (AbortSignal | null | undefined)[];
  readonly redirects: (RequestRedirect | undefined)[];
  readonly calls: number;
}

/** The transport of the closure and the lookup: counts every call and notes its signal, then goes to `inner`. */
export function loggedTransport(inner: typeof fetch): {
  transport: typeof fetch;
  log: TransportLog;
} {
  const state = {
    methods: [] as string[],
    urls: [] as string[],
    startedAtMs: [] as number[],
    abortedAtMs: new Map<number, number>(),
    signals: [] as (AbortSignal | null | undefined)[],
    redirects: [] as (RequestRedirect | undefined)[],
  };
  const log: TransportLog = {
    ...state,
    get calls() {
      return state.methods.length;
    },
  };
  const transport: typeof fetch = (input, init) => {
    const index = state.methods.length;
    state.methods.push(init?.method ?? "GET");
    state.urls.push(new URL(input instanceof Request ? input.url : String(input)).pathname);
    state.startedAtMs.push(Date.now());
    state.signals.push(init?.signal);
    state.redirects.push(init?.redirect);
    init?.signal?.addEventListener("abort", () => state.abortedAtMs.set(index, Date.now()), {
      once: true,
    });
    return inner(input, init);
  };
  return { transport, log };
}

export interface ClosureHarnessOptions {
  /** The Session the double starts with (default: SESSION_ID open and unpaid). `null`: none. */
  readonly seed?: SessionState | null;
  readonly sessionId?: string;
  /** The logger of the closure and its lookup (default: the recording rig's; `undefined` explicitly: none). */
  readonly logger?: StripeLogger | undefined;
  /** The closure's monotonic clock (default Date.now, which fake timers control). */
  readonly now?: () => number;
  readonly secret?: string;
}
export interface ClosureHarness {
  readonly double: StripeClosureDouble;
  readonly rig: StripeLogRig;
  readonly lookup: PaymentLookup;
  readonly closer: CheckoutPaymentCloser;
  readonly transport: TransportLog;
}

/** The production closure and lookup on the closure double. */
export function closerOn(
  double: StripeClosureDouble,
  logger: StripeLogger | undefined,
  options: Pick<ClosureHarnessOptions, "now" | "secret"> = {},
): { closer: CheckoutPaymentCloser; lookup: PaymentLookup; transport: TransportLog } {
  const { transport, log } = loggedTransport(double.asFetch());
  const secret = options.secret ?? SYNTHETIC_API_KEY;
  const lookup = createStripeLookup(secret, logger, transport);
  const closer = createStripeCheckoutCloser(secret, lookup, logger, transport, {
    now: options.now ?? (() => Date.now()),
  });
  return { closer, lookup, transport: log };
}

export function createClosureHarness(options: ClosureHarnessOptions = {}): ClosureHarness {
  const double = createStripeClosureDouble();
  const sessionId = options.sessionId ?? SESSION_ID;
  if (options.seed !== null) double.addSession(sessionId, options.seed);
  const rig = createStripeLogRig();
  const logger = "logger" in options ? options.logger : rig.logger;
  const built = closerOn(double, logger, options);
  return { double, rig, ...built };
}

/**
 * Runs one closure under fake timers: lets every timer fire (hangs, deadlines, latency) and the event loop turn until the
 * closure settles. Needs `vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })`
 * (setImmediate stays real).
 */
export async function drive<T>(vi: { runAllTimersAsync(): Promise<unknown> }, pending: Promise<T>) {
  let done = false;
  void pending.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  for (let pass = 0; pass < 400 && !done; pass++) {
    await vi.runAllTimersAsync();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return pending;
}

export const FAKE_TIMERS: {
  now: number;
  toFake: ("setTimeout" | "clearTimeout" | "setInterval" | "clearInterval" | "Date")[];
} = {
  now: 0,
  toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
};

/** A closure that settles to a result (the closure contract: it never throws). */
export type Closed = CheckoutPaymentClosureResult["kind"];

/** A clock that answers `values` in order and then repeats the last one. */
export function scriptedClock(values: readonly number[]): () => number {
  let reads = 0;
  return () => {
    const value = values[Math.min(reads, values.length - 1)] ?? 0;
    reads += 1;
    return value;
  };
}
/**
 * A clock that reads Date.now() until `armed()` is true and answers `jumpTo` on every read after that. It models a response that
 * was received in time to be read but whose processing ends at or after the invocation's deadline (the event loop was late), so the
 * adapter sees a late answer without the 10 second timer having aborted the call (PR-L1-2e-4 B2-late). The count of reads of the
 * clock does not matter: the jump is tied to an event of the Provider double, not to a read count.
 */
export function clockJumpingWhen(armed: () => boolean, jumpTo: number): () => number {
  return () => (armed() ? jumpTo : Date.now());
}
/** A clock that reads Date.now() until `armed()` is true and throws on every read after that. */
export function clockThrowingWhen(armed: () => boolean): () => number {
  return () => {
    if (armed()) throw new Error("synthetic clock failure");
    return Date.now();
  };
}
