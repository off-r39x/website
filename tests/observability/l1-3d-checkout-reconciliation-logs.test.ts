import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  type CheckoutReconciliationDeps,
  type CheckoutReconciliationResult,
  reconcileCheckoutAttempt,
} from "../../packages/application/src/checkout-reconciliation.ts";
import {
  createStripeCheckoutCreator,
  createStripeLookup,
} from "../../packages/providers/stripe/src/index.ts";
import { createFakeMonotonicClock } from "../harness/clock/monotonic.ts";
import {
  ATTEMPT_REF,
  IDEMPOTENCY_KEY,
  ORDER_REF,
  SYNTHETIC_SECRET,
  validRequest,
} from "../harness/providers/stripe-checkout-support.ts";
import { createStripeDouble } from "../harness/providers/stripe-double.ts";
import { createStripeLogRig } from "../harness/providers/stripe-log-rig.ts";

// PR-L1-3d C1 (TC-OBS-PAY-010-401, G7 observability): what the Checkout reconciliation writes to the log (SPEC-160 OBS-PAY-010, OBS-COR-008,
// OBS-REC-002 and OBS-REC-004 to OBS-REC-007, OBS-PAY-001, section 25 `payment.order.review_required`, section 22.1
// `consistency_review.lifecycle.changed`, SPEC-150 section 21.2). The orchestration is the production `reconcileCheckoutAttempt`; the creator and the
// lookup are the production Stripe adapter over the Stripe double; the store is a scripted double that returns the results of the real repository
// (no database here: the real-database cases are in tests/db and tests/integration). The logger is the real log schema (createLogger), so a record that
// the schema refuses is a failure of the case. Plan: ref/planning/20261216-l1-3d-reconcile-checkout-attempt.md ("log の分担"). Written before the
// implementation: the module is missing, and `payment.order.review_required` is not in the event catalog until C4-e. Synthetic data only.
//
// There is no metric registry in the repository yet, so "the Session ID is not a metric label" (plan TC-OBS-PAY-010-401) is checked on the log only and the
// metric half is Not executed until a metrics module exists (SPEC-160 section 42).

const OPERATION_ID = "RECON.CHECKOUT.UNKNOWN";
const PROVIDER_CALL = "payment.checkout.provider_call";
const WEB = "https://web.example.com";
const PROCEED = {
  status: "proceed",
  converted: false,
  orderRef: ORDER_REF,
  request: {
    idempotencyKey: IDEMPOTENCY_KEY,
    orderRef: ORDER_REF,
    attemptRef: ATTEMPT_REF,
    currency: validRequest().currency,
    lineItems: validRequest().lineItems,
    expiresAt: validRequest().expiresAt,
    businessCauseRef: "33333333-3333-5333-8333-33333333333c",
  },
  providerCallDeadlineMs: 1_000_000 + 30 * 60_000,
} as const;
const FORBIDDEN = [
  "cs_test_",
  "checkout.stripe.com",
  "sk_test_",
  "Bearer",
  IDEMPOTENCY_KEY,
  "r150:",
  "epoch-",
  "dedupe",
];

type StoreCall = { method: string; input: Record<string, unknown> };

function scripted(results: {
  claim: unknown;
  precheck?: unknown;
  markFailed?: unknown;
  bind?: unknown;
}) {
  const calls: StoreCall[] = [];
  let onCall: ((method: string) => void) | undefined;
  const answer =
    (method: "claim" | "precheck" | "markFailed" | "bind") => async (input: unknown) => {
      calls.push({ method, input: input as Record<string, unknown> });
      onCall?.(method);
      const value = results[method];
      if (value === undefined)
        throw new Error(`the store was not expected to be called: ${method}`);
      return value;
    };
  return {
    calls,
    /** Runs inside each store call, before it answers. */
    onStore: (hook: (method: string) => void): void => {
      onCall = hook;
    },
    store: {
      claim: answer("claim"),
      precheck: answer("precheck"),
      markFailed: answer("markFailed"),
      bind: answer("bind"),
    } as unknown as CheckoutReconciliationDeps["store"],
  };
}

function rig(results: Parameters<typeof scripted>[0]) {
  const log = createStripeLogRig({
    service: "RECONCILIATION_WORKER",
    actor_type: "SCHEDULED_RECONCILIATION",
  });
  const double = createStripeDouble();
  const clock = createFakeMonotonicClock();
  const { store, calls, onStore } = scripted(results);
  const creator = createStripeCheckoutCreator(
    SYNTHETIC_SECRET,
    "test",
    log.logger,
    double.asFetch(),
    {
      now: clock.now,
      sleep: async (ms: number) => clock.advance(ms),
      random: () => 0.5,
    },
  );
  const lookup = createStripeLookup(SYNTHETIC_SECRET, log.logger, double.asFetch());
  const deps: CheckoutReconciliationDeps = {
    store,
    creator,
    lookup,
    webOrigin: WEB,
    monotonicNow: clock.now,
    logger: log.logger,
  };
  const operationExecutionId = randomUUID();
  const run = (): Promise<CheckoutReconciliationResult> =>
    reconcileCheckoutAttempt(
      deps,
      { checkoutAttemptRef: ATTEMPT_REF },
      { operationExecutionId, signal: new AbortController().signal },
    );
  return { log, double, clock, deps, calls, onStore, run, operationExecutionId };
}

const noForbidden = (lines: readonly string[]): void => {
  for (const line of lines)
    for (const forbidden of FORBIDDEN) expect(line).not.toContain(forbidden);
};

// PR #175 review 6 adds TC-OBS-REC-002-401 and TC-SPEC-160-22-401, review 7 TC-REL-REC-002-405 (at the end of the file).

describe("TC-OBS-PAY-010-401 every Provider call of the reconciliation is one payment.checkout.provider_call of the reconciliation operation, and nothing the Provider returned reaches a log or a result (OBS-PAY-010, OBS-COR-008, OBS-PAY-001, SPEC-150 section 21.2)", () => {
  it("TC-OBS-PAY-010-401 a bound item: one provider_call for the creation and one for the lookup, each with operation_id RECON.CHECKOUT.UNKNOWN and the item's operation_execution_id; no Session ID, URL, key, Secret or Authorization value in any line or in the result", async () => {
    const r = rig({
      claim: PROCEED,
      precheck: { status: "continue" },
      bind: { status: "bound", orderRef: ORDER_REF },
    });
    const result = await r.run();
    expect(result).toEqual({ status: "bound", orderRef: ORDER_REF });
    expect(Object.keys(result).sort()).toEqual(["orderRef", "status"]);
    const calls = r.log.of(PROVIDER_CALL);
    expect(calls).toHaveLength(2);
    for (const record of calls)
      expect(record).toMatchObject({
        provider: "STRIPE",
        operation_id: OPERATION_ID,
        operation_execution_id: r.operationExecutionId,
        level: "INFO",
        result: "SUCCESS",
      });
    expect(r.double.requests).toHaveLength(1);
    expect(r.double.retrieves).toHaveLength(1);
    noForbidden(r.log.lines);
    expect(JSON.stringify(result)).not.toMatch(/cs_|https?:/);
    // The item is reported once, for the Attempt (reconciliation.item.completed), with the reconciliation's own correlation.
    const items = r.log.of("reconciliation.item.completed");
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      operation_id: OPERATION_ID,
      operation_execution_id: r.operationExecutionId,
      target_type: "CHECKOUT_ATTEMPT",
      target_ref: ATTEMPT_REF,
    });
  });

  it("TC-OBS-PAY-010-401 what the orchestration hands the store: the item's operation_execution_id, one recovery_execution_id for the whole item, the Session facts without a URL, and the monotonic value read before the lookup", async () => {
    const r = rig({
      claim: PROCEED,
      precheck: { status: "continue" },
      bind: { status: "bound", orderRef: ORDER_REF },
    });
    await r.run();
    expect(r.calls.map((call) => call.method)).toEqual(["claim", "precheck", "bind"]);
    const executions = r.calls.map((call) => call.input.execution as Record<string, string>);
    for (const execution of executions)
      expect(execution).toEqual({
        operationExecutionId: r.operationExecutionId,
        recoveryExecutionId: executions[0]?.recoveryExecutionId,
      });
    expect(executions[0]?.recoveryExecutionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(executions[0]?.recoveryExecutionId).not.toBe(r.operationExecutionId);
    for (const call of r.calls) expect(call.input.checkoutAttemptRef).toBe(ATTEMPT_REF);
    const [, precheck, bind] = r.calls;
    const session = precheck?.input.session as Record<string, unknown>;
    expect(Object.keys(session).sort()).toEqual([
      "amountTotal",
      "createdAt",
      "currency",
      "expiresAt",
      "sessionId",
    ]);
    expect(session.amountTotal).toBe(7500);
    expect(bind?.input.session).toEqual(session);
    expect(bind?.input.lookup).toEqual({ status: "open" });
    expect(typeof bind?.input.lookupStartedAtMs).toBe("number");
  });

  it("TC-OBS-PAY-010-401 a lookup that fails is one FAILED provider_call (WARN) and a still_unknown result; no URL or Session ID is logged", async () => {
    const r = rig({ claim: PROCEED, precheck: { status: "continue" } });
    r.double.injectRetrieveFault(503);
    expect(await r.run()).toEqual({
      status: "still_unknown",
      converted: false,
      reason: "LOOKUP_FAILED",
    });
    const calls = r.log.of(PROVIDER_CALL);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({
      operation_id: OPERATION_ID,
      operation_execution_id: r.operationExecutionId,
      result: "FAILED",
      level: "WARN",
    });
    expect(r.log.of("reconciliation.item.completed")).toHaveLength(1);
    noForbidden(r.log.lines);
  });

  it("TC-OBS-PAY-010-401 a Review that moved the Order writes payment.order.review_required and one lifecycle(OPEN) event, after the store answered; none of them carries a dedupe key, details, a Session ID, an amount or an Internal ID", async () => {
    const r = rig({
      claim: {
        status: "review_required",
        orderRef: ORDER_REF,
        caseRef: "44444444-4444-4444-8444-444444444444",
        reason: "PAY_CHECKOUT_RESULT_UNRESOLVED",
        condition: "UNRESOLVED_AFTER_30_MINUTES",
        caseLifecycle: "OPEN",
        orderMovedToReview: true,
      },
    });
    const result = await r.run();
    expect(result).toMatchObject({ status: "review_required", caseLifecycle: "OPEN" });
    expect(r.double.requests).toHaveLength(0);
    expect(r.double.retrieves).toHaveLength(0);
    expect(r.log.of(PROVIDER_CALL)).toHaveLength(0);
    expect(r.log.of("payment.order.review_required")).toHaveLength(1);
    expect(r.log.of("payment.order.review_required")[0]).toMatchObject({
      level: "WARN",
      result: "SUCCESS",
    });
    expect(r.log.of("payment.order.review_required")[0]?.failure_class ?? null).toBeNull();
    const lifecycle = r.log.of("consistency_review.lifecycle.changed");
    expect(lifecycle).toHaveLength(1);
    expect(lifecycle[0]).toMatchObject({ review_lifecycle_action: "OPEN" });
    for (const record of [...r.log.of("payment.order.review_required"), ...lifecycle])
      expect(record).toMatchObject({
        operation_id: OPERATION_ID,
        operation_execution_id: r.operationExecutionId,
      });
    noForbidden(r.log.lines);
    expect(r.log.of("reconciliation.item.completed")).toHaveLength(1);
  });

  it("TC-OBS-PAY-010-401 the other Review outcomes: a convergence (DEDUPE) writes a lifecycle(DEDUPE) event and no review_required event when the Order did not move; review_already_open writes neither (REL-PAY-015: it does not touch the Case)", async () => {
    const converged = rig({
      claim: PROCEED,
      precheck: {
        status: "review_required",
        orderRef: ORDER_REF,
        caseRef: "44444444-4444-4444-8444-444444444444",
        reason: "PAY_BINDING_INCONSISTENT",
        condition: "AMOUNT_MISMATCH",
        caseLifecycle: "DEDUPE",
        orderMovedToReview: false,
      },
    });
    expect((await converged.run()).status).toBe("review_required");
    expect(
      converged.log
        .of("consistency_review.lifecycle.changed")
        .map((e) => e.review_lifecycle_action),
    ).toEqual(["DEDUPE"]);
    expect(converged.log.of("payment.order.review_required")).toHaveLength(0);

    const open = rig({
      claim: {
        status: "review_already_open",
        orderRef: ORDER_REF,
        caseRef: "44444444-4444-4444-8444-444444444444",
      },
    });
    expect(await open.run()).toEqual({
      status: "review_already_open",
      orderRef: ORDER_REF,
      caseRef: "44444444-4444-4444-8444-444444444444",
    });
    expect(open.log.of("consistency_review.lifecycle.changed")).toHaveLength(0);
    expect(open.log.of("payment.order.review_required")).toHaveLength(0);
    expect(open.log.of("reconciliation.item.completed")).toHaveLength(1);
    noForbidden([...converged.log.lines, ...open.log.lines]);
  });

  it("TC-OBS-PAY-010-401 review_already_open with a money mismatch found by this call (OBS-PAY-003, PR #175 review 4): one CONSISTENCY_FAILURE record at ERROR, still no lifecycle or review_required event, and the mismatch is not in the public result", async () => {
    for (const moneyMismatch of ["AMOUNT_MISMATCH", "CURRENCY_MISMATCH"]) {
      const caseRef = "44444444-4444-4444-8444-444444444444";
      const found = { status: "review_already_open", orderRef: ORDER_REF, caseRef, moneyMismatch };
      for (const results of [
        { claim: PROCEED, precheck: found },
        { claim: PROCEED, precheck: { status: "continue" }, bind: found },
      ]) {
        const r = rig(results);
        expect(await r.run()).toEqual({
          status: "review_already_open",
          orderRef: ORDER_REF,
          caseRef,
        });
        const records = r.log.of("payment.checkout.binding_completed");
        expect(records).toHaveLength(1);
        expect(records[0]).toMatchObject({
          level: "ERROR",
          result: "FAILED",
          failure_class: "CONSISTENCY_FAILURE",
          error_code: moneyMismatch,
          operation_id: OPERATION_ID,
          operation_execution_id: r.operationExecutionId,
        });
        expect(r.log.of("consistency_review.lifecycle.changed")).toHaveLength(0);
        expect(r.log.of("payment.order.review_required")).toHaveLength(0);
        expect(r.log.of("reconciliation.item.completed")).toHaveLength(1);
        noForbidden(r.log.lines);
      }
    }
  });

  it("TC-OBS-PAY-010-401 a store that cannot tell whether the commit happened (commit_unknown) is reported as such and writes no Case, review or resolved event (OBS-REC-007: an unknown COMMIT is never logged as a Case)", async () => {
    const r = rig({ claim: { status: "commit_unknown" } });
    expect(await r.run()).toEqual({ status: "commit_unknown" });
    expect(r.log.of("consistency_review.lifecycle.changed")).toHaveLength(0);
    expect(r.log.of("payment.order.review_required")).toHaveLength(0);
    expect(r.log.of("reliability.unknown_result.resolved")).toHaveLength(0);
    expect(r.log.of("reconciliation.item.completed")).toHaveLength(1);
  });

  it("TC-OBS-PAY-010-401 a logger that fails never changes the result (OBS-GEN-003): the item is still bound", async () => {
    const throwing = createStripeLogRig({
      service: "RECONCILIATION_WORKER",
      actor_type: "SCHEDULED_RECONCILIATION",
      throwAlways: true,
    });
    const double = createStripeDouble();
    const clock = createFakeMonotonicClock();
    const { store } = scripted({
      claim: PROCEED,
      precheck: { status: "continue" },
      bind: { status: "bound", orderRef: ORDER_REF },
    });
    const result = await reconcileCheckoutAttempt(
      {
        store,
        creator: createStripeCheckoutCreator(
          SYNTHETIC_SECRET,
          "test",
          undefined,
          double.asFetch(),
          {
            now: clock.now,
            sleep: async () => undefined,
            random: () => 0.5,
          },
        ),
        lookup: createStripeLookup(SYNTHETIC_SECRET, undefined, double.asFetch()),
        webOrigin: WEB,
        monotonicNow: clock.now,
        logger: throwing.logger,
      },
      { checkoutAttemptRef: ATTEMPT_REF },
      { operationExecutionId: randomUUID(), signal: new AbortController().signal },
    );
    expect(result).toEqual({ status: "bound", orderRef: ORDER_REF });
    expect(throwing.calls).toBeGreaterThan(0);
  });
});

describe("TC-OBS-REC-002-401 the UNKNOWN_RESULT opened by a claim that ends in a Review carries the purchase's Business Cause and the Attempt (OBS-REC-002, PR #175 review 6)", () => {
  const CAUSE = PROCEED.request.businessCauseRef;
  const CASE_REF = "44444444-4444-4444-8444-444444444444";
  const reviews = [
    {
      status: "review_required",
      orderRef: ORDER_REF,
      caseRef: CASE_REF,
      reason: "PAY_CHECKOUT_RESULT_UNRESOLVED",
      condition: "UNRESOLVED_AFTER_30_MINUTES",
      caseLifecycle: "OPEN",
      orderMovedToReview: true,
    },
    { status: "review_already_open", orderRef: ORDER_REF, caseRef: CASE_REF },
  ];
  for (const review of reviews)
    it(`TC-OBS-REC-002-401 ${review.status}: opened once with the cause, the item's record too, and the cause is not in the public result`, async () => {
      const r = rig({ claim: { ...review, converted: true, businessCauseRef: CAUSE } });
      expect(await r.run()).toEqual(review);
      const about = {
        business_cause_ref: CAUSE,
        target_type: "CHECKOUT_ATTEMPT",
        target_ref: ATTEMPT_REF,
      };
      const opened = r.log.of("reliability.unknown_result.opened");
      expect(opened).toHaveLength(1);
      expect(opened[0]).toMatchObject({ ...about, failure_class: "UNKNOWN_RESULT" });
      expect(r.log.of("reconciliation.item.completed")).toHaveLength(1);
      expect(r.log.of("reconciliation.item.completed")[0]).toMatchObject(about);
      noForbidden(r.log.lines);
    });
});

describe("TC-SPEC-160-22-401 a repair that was attempted and did not finish is still one recovery.automatic.completed (SPEC-160 section 22, REL-REC-007, REL-TMO-003, PR #175 review 6)", () => {
  const outcomes = [
    {
      name: "commit_unknown",
      answer: { status: "commit_unknown" },
      late: false,
      result: { status: "commit_unknown" },
      record: {
        result: "PENDING",
        failure_class: "UNKNOWN_RESULT",
        error_code: "COMMIT_UNKNOWN",
      },
    },
    {
      name: "commit_unknown after the item's deadline",
      answer: { status: "commit_unknown" },
      late: true,
      result: { status: "commit_unknown" },
      record: {
        result: "PENDING",
        failure_class: "UNKNOWN_RESULT",
        error_code: "COMMIT_UNKNOWN",
      },
    },
    {
      name: "unavailable",
      answer: { status: "unavailable" },
      late: false,
      result: { status: "unavailable" },
      record: {
        result: "FAILED",
        failure_class: "TEMPORARY_FAILURE",
        error_code: "DATABASE_TEMPORARY_FAILURE",
      },
    },
    {
      name: "a transaction stopped by the item's deadline",
      answer: { status: "unavailable" },
      late: true,
      result: { status: "still_unknown", converted: false, reason: "ITEM_DEADLINE" },
      record: {
        result: "FAILED",
        failure_class: "TEMPORARY_FAILURE",
        error_code: "ITEM_DEADLINE",
      },
    },
  ];
  /** An item that reaches the repair; `late` moves the item past its 15 seconds while the repair's transaction runs. */
  function repairing(method: "markFailed" | "bind", answer: unknown, late = false) {
    const r = rig({ claim: PROCEED, precheck: { status: "continue" }, [method]: answer });
    r.onStore((called) => {
      // The Session expired between the answer of the creation and the lookup: only then the repair is T3.
      if (called === "precheck" && method === "markFailed")
        r.double.setSessionStatus(r.double.sessionIdForKey(IDEMPOTENCY_KEY) as string, "expired");
      if (called === method && late) r.clock.advance(15_001);
    });
    return r;
  }
  for (const method of ["markFailed", "bind"] as const) {
    for (const { name, answer, late, result, record } of outcomes)
      it(`TC-SPEC-160-22-401 ${method}: ${name} -> one record at WARN with the item's recovery_execution_id, never SUCCESS, and no resolved event`, async () => {
        const r = repairing(method, answer, late);
        expect(await r.run()).toEqual(result);
        const execution = r.calls.find((entry) => entry.method === method)?.input.execution as
          | Record<string, string>
          | undefined;
        expect(execution?.recoveryExecutionId).toMatch(/^[0-9a-f-]{36}$/);
        const records = r.log.of("recovery.automatic.completed");
        expect(records).toHaveLength(1);
        expect(records[0]).toMatchObject({
          ...record,
          level: "WARN",
          recovery_execution_id: execution?.recoveryExecutionId,
          target_type: "CHECKOUT_ATTEMPT",
          target_ref: ATTEMPT_REF,
          business_cause_ref: PROCEED.request.businessCauseRef,
          operation_id: OPERATION_ID,
          operation_execution_id: r.operationExecutionId,
        });
        expect(r.log.of("reliability.unknown_result.resolved")).toHaveLength(0);
        expect(r.log.of("reconciliation.item.completed")).toHaveLength(1);
        noForbidden(r.log.lines);
      });
    it(`TC-SPEC-160-22-401 ${method}: an Attempt another path had settled (already_resolved) is no repair of this item: no record`, async () => {
      const r = repairing(method, { status: "already_resolved", creationResult: "SUCCEEDED" });
      expect((await r.run()).status).toBe("already_resolved");
      expect(r.log.of("recovery.automatic.completed")).toHaveLength(0);
    });
  }
});

describe("TC-REL-REC-002-405 an unknown result of the creation is ITEM_DEADLINE only when the item's own limit ended the request (REL-REC-002, REL-PAY-005, REL-GEN-008, PR #175 review 7)", () => {
  const START = 1_000_000;
  const cases = [
    {
      name: "a timeout once the item's 15 seconds are over",
      errorCode: "STRIPE_TIMEOUT",
      elapsedMs: 15_000,
      reason: "ITEM_DEADLINE",
    },
    {
      name: "a timeout once the item's signal aborted",
      errorCode: "STRIPE_TIMEOUT",
      elapsedMs: 0,
      abort: true,
      reason: "ITEM_DEADLINE",
    },
    {
      name: "a timeout at the request start + 30 minutes, within the item's 15 seconds",
      errorCode: "STRIPE_TIMEOUT",
      elapsedMs: 5_000,
      providerCallDeadlineMs: START + 5_000,
      reason: "ITEM_DEADLINE",
    },
    {
      name: "a timeout of the call itself while the item has time left",
      errorCode: "STRIPE_TIMEOUT",
      elapsedMs: 10_000,
      reason: "PROVIDER_UNKNOWN",
    },
    {
      name: "a 5xx answer, although the item's 15 seconds are over by then",
      errorCode: "STRIPE_SERVER_ERROR",
      elapsedMs: 15_000,
      reason: "PROVIDER_UNKNOWN",
    },
    {
      name: "a lost connection, although the item's signal aborted by then",
      errorCode: "STRIPE_CONNECTION_ERROR",
      elapsedMs: 0,
      abort: true,
      reason: "PROVIDER_UNKNOWN",
    },
  ] as const;
  for (const entry of cases)
    it(`TC-REL-REC-002-405 ${entry.name} -> ${entry.reason}; no pre-check, no lookup, and the item's record names it`, async () => {
      const providerCallDeadlineMs =
        "providerCallDeadlineMs" in entry
          ? entry.providerCallDeadlineMs
          : PROCEED.providerCallDeadlineMs;
      const r = rig({ claim: { ...PROCEED, providerCallDeadlineMs } });
      expect(r.clock.now()).toBe(START);
      const controller = new AbortController();
      const creator: CheckoutReconciliationDeps["creator"] = {
        createCheckoutSession: async () => {
          r.clock.advance(entry.elapsedMs);
          if ("abort" in entry) controller.abort();
          return { kind: "UNKNOWN_RESULT", errorCode: entry.errorCode, invocations: 1 };
        },
      };
      const result = await reconcileCheckoutAttempt(
        { ...r.deps, creator },
        { checkoutAttemptRef: ATTEMPT_REF },
        { operationExecutionId: r.operationExecutionId, signal: controller.signal },
      );
      expect(result).toEqual({ status: "still_unknown", converted: false, reason: entry.reason });
      expect(r.calls.map((call) => call.method)).toEqual(["claim"]);
      expect(r.double.retrieves).toHaveLength(0);
      const items = r.log.of("reconciliation.item.completed");
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ result: "PENDING", error_code: entry.reason });
    });
});
