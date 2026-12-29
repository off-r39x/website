// PR-L1-3d test harness: the whole stack of one Checkout reconciliation (plan ref/planning/20261216-l1-3d-reconcile-checkout-attempt.md, C1), from
// `reconcileCheckoutAttempt` to the database. Test only; synthetic data only; nothing here is reachable from production code (production-no-tests).
//
//   reconcileCheckoutAttempt(deps, { checkoutAttemptRef }, { operationExecutionId, signal })      packages/application/src/checkout-reconciliation.ts
//   deps = { store, creator, lookup, webOrigin, monotonicNow, logger }    (the shape of CheckoutActivationDeps of 3c, `attempts` renamed `store`)
//   store = createCheckoutReconciliationRepository(pool, { monotonicNow })  packages/db/src/transactions/checkout-reconciliation.ts
//
// The production Stripe creator and lookup run over the Stripe double (tests/harness/providers/stripe-double.ts); one fake monotonic clock is read by
// the store, the creator and the orchestration (the way 3c shares one `monotonicNow`); one recording logger (the real log schema) receives the
// logs of the orchestration and of the Stripe adapter; `trace` records every store call, creator call, lookup and log in order. The hooks let a case
// act at a precise point (move the clock, change the database, wait at a barrier). Until the two modules above exist every case that builds the rig
// fails on the missing module.
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import {
  type CheckoutReconciliationDeps,
  type CheckoutReconciliationResult,
  reconcileCheckoutAttempt,
} from "../../../packages/application/src/checkout-reconciliation.ts";
import type {
  CheckoutSessionRequest,
  PaymentCheckoutCreator,
  PaymentLookup,
} from "../../../packages/application/src/index.ts";
import { createCheckoutReconciliationRepository } from "../../../packages/db/src/transactions/checkout-reconciliation.ts";
import {
  createStripeCheckoutCreator,
  createStripeLookup,
} from "../../../packages/providers/stripe/src/index.ts";
import { createFakeMonotonicClock, type FakeMonotonicClock } from "../clock/monotonic.ts";
import { SYNTHETIC_SECRET } from "../providers/stripe-checkout-support.ts";
import type { StripeDouble } from "../providers/stripe-double.ts";
import {
  createStripeLogRig,
  type StripeLogger,
  type StripeLogRig,
} from "../providers/stripe-log-rig.ts";
import { reconciliationDouble, WEB_ORIGIN } from "./checkout-reconciliation-fixtures.ts";

/**
 * The options the reconciliation adds to `PaymentLookup.checkout`: an absolute time on the caller's monotonic clock (Q-B) and the item's
 * signal (PR #175 review 3).
 */
type CheckoutLookupOptions = { readonly deadlineAt?: number; readonly signal?: AbortSignal };

// ---- the rig ------------------------------------------------------------------------------------------------------------------------

export type StoreMethod = "claim" | "precheck" | "markFailed" | "bind";

export type RigHooks = {
  /** Before a store method (a transaction) starts. */
  beforeStore?: (method: StoreMethod) => void | Promise<void>;
  afterStore?: (method: StoreMethod, result: unknown) => void | Promise<void>;
  /** The creator is called (before it sends); the double has not seen the request yet. */
  onCreate?: () => void | Promise<void>;
  /** The creator answered. */
  afterCreate?: (result: { readonly kind: string }) => void | Promise<void>;
  /** The read-only lookup is called (before it reaches the double). */
  onRetrieve?: (sessionId: string) => void | Promise<void>;
  /** The lookup answered. */
  afterLookup?: (result: { readonly kind: string }) => void | Promise<void>;
};

export type ReconciliationRigOptions = {
  /** The pool of the store: app_reconciliation_runtime (any pool of that role, for example one with a controlled clock or a lossy proxy). */
  readonly storePool: Pool;
  readonly clock?: FakeMonotonicClock;
  readonly double?: StripeDouble;
  /** The `created` of the Sessions the double makes (epoch seconds); a case that needs the Session older or younger sets it. */
  readonly createdAtSec?: number;
  readonly hooks?: RigHooks;
  readonly webOrigin?: string;
  readonly log?: StripeLogRig;
  /**
   * The variant of PR-L1-3d review F-6: the process's real monotonic clock (`performance.now`, the clock a lookup's `deadlineAt` is an absolute
   * value of) for the store, the creator and the orchestration, and the lookup options are FORWARDED to the real `createStripeLookup`. `clock.advance`
   * does nothing then (a case waits for real).
   */
  readonly realMonotonicClock?: boolean;
};

export function buildReconciliationRig(options: ReconciliationRigOptions) {
  const clock: FakeMonotonicClock =
    options.clock ??
    (options.realMonotonicClock
      ? {
          now: () => performance.now(),
          reads: () => 0,
          advance: () => undefined,
          set: () => undefined,
          stepPerRead: () => undefined,
          onRead: () => undefined,
        }
      : createFakeMonotonicClock());
  const state = { createdAtSec: options.createdAtSec ?? Math.floor(Date.now() / 1000) };
  const double = options.double ?? reconciliationDouble(() => state.createdAtSec);
  const hooks: RigHooks = options.hooks ?? {};
  const log =
    options.log ??
    createStripeLogRig({
      service: "RECONCILIATION_WORKER",
      actor_type: "SCHEDULED_RECONCILIATION",
    });
  const trace: string[] = [];
  const calls = { claim: 0, precheck: 0, markFailed: 0, bind: 0, create: 0, lookup: 0 };
  /** Every store answer in order (a case reads providerCallDeadlineMs of the claim here). */
  const results: { method: StoreMethod; result: unknown }[] = [];
  /** The limits (the item's deadline and signal, REL-REC-002) every store call was handed, in order. */
  const storeLimits: { method: StoreMethod; limits: unknown }[] = [];
  const createOptions: unknown[] = [];
  const lookupOptions: unknown[] = [];
  const createRequests: CheckoutSessionRequest[] = [];

  const logger: StripeLogger = {
    log: (event) => {
      trace.push(`log:${event.event_name}`);
      log.logger.log(event);
    },
  };
  const realStore = createCheckoutReconciliationRepository(options.storePool, {
    monotonicNow: clock.now,
  });
  const wrap =
    <M extends StoreMethod>(method: M) =>
    async (input: Parameters<(typeof realStore)[M]>[0], limits?: unknown) => {
      calls[method] += 1;
      trace.push(`store:${method}`);
      storeLimits.push({ method, limits });
      await hooks.beforeStore?.(method);
      const result = await (
        realStore[method] as (value: unknown, limits?: unknown) => Promise<unknown>
      )(input, limits);
      results.push({ method, result });
      trace.push(`store:${method}:returned`);
      await hooks.afterStore?.(method, result);
      return result;
    };
  const store = {
    claim: wrap("claim"),
    precheck: wrap("precheck"),
    markFailed: wrap("markFailed"),
    bind: wrap("bind"),
  } as unknown as CheckoutReconciliationDeps["store"];

  const realCreator = createStripeCheckoutCreator(
    SYNTHETIC_SECRET,
    "test",
    logger,
    double.asFetch(),
    {
      now: clock.now,
      sleep: async (ms: number) => {
        clock.advance(ms);
      },
      random: () => 0.5,
    },
  );
  const creator: PaymentCheckoutCreator = {
    createCheckoutSession: async (request, creatorOptions) => {
      calls.create += 1;
      trace.push("create");
      createRequests.push(request);
      createOptions.push(creatorOptions);
      await hooks.onCreate?.();
      const result = await realCreator.createCheckoutSession(request, creatorOptions);
      await hooks.afterCreate?.(result);
      return result;
    },
  };
  const realLookup = createStripeLookup(SYNTHETIC_SECRET, logger, double.asFetch());
  const lookup: Pick<PaymentLookup, "checkout"> = {
    checkout: async (id: string, lookupOpts?: CheckoutLookupOptions) => {
      calls.lookup += 1;
      trace.push("lookup");
      lookupOptions.push(lookupOpts);
      await hooks.onRetrieve?.(id);
      // On the fake clock the deadline is recorded, not forwarded (the real lookup counts on performance.now()); the signal is forwarded either way.
      // With the real clock every option is forwarded.
      const result = options.realMonotonicClock
        ? await realLookup.checkout(id, lookupOpts as never)
        : lookupOpts?.signal === undefined
          ? await realLookup.checkout(id)
          : await realLookup.checkout(id, { signal: lookupOpts.signal } as never);
      await hooks.afterLookup?.(result);
      return result;
    },
  };
  const deps: CheckoutReconciliationDeps = {
    store,
    creator,
    lookup,
    webOrigin: options.webOrigin ?? WEB_ORIGIN,
    monotonicNow: clock.now,
    logger,
  };

  return {
    deps,
    double,
    clock,
    log,
    hooks,
    trace,
    calls,
    results,
    storeLimits,
    /** The claim's providerCallDeadlineMs (the monotonic value of start + 30 minutes), when the claim proceeded. */
    providerCallDeadlineMs(): number {
      const claim = results.find((entry) => entry.method === "claim")?.result as
        | { providerCallDeadlineMs?: number }
        | undefined;
      if (typeof claim?.providerCallDeadlineMs !== "number")
        throw new Error("the claim did not proceed");
      return claim.providerCallDeadlineMs;
    },
    createOptions,
    lookupOptions,
    createRequests,
    get createdAtSec() {
      return state.createdAtSec;
    },
    setCreatedAt(seconds: number): void {
      state.createdAtSec = seconds;
    },
    /** One call of the function under test: an execution ID of its own, a signal that stays open unless the case passes one. */
    run(
      attemptRef: string,
      context: { operationExecutionId?: string; signal?: AbortSignal } = {},
    ): Promise<CheckoutReconciliationResult> {
      return reconcileCheckoutAttempt(
        deps,
        { checkoutAttemptRef: attemptRef },
        {
          operationExecutionId: context.operationExecutionId ?? randomUUID(),
          signal: context.signal ?? new AbortController().signal,
        },
      );
    },
    eventsOf(name: string): Record<string, unknown>[] {
      return log.of(name);
    },
    /** The Provider traffic of this rig's double: creations (POST) and read-only retrieves (GET). */
    providerCalls(): { posts: number; gets: number } {
      return { posts: double.requests.length, gets: double.retrieves.length };
    },
  };
}
export type ReconciliationRig = ReturnType<typeof buildReconciliationRig>;
