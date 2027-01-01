// PR-L1-4c-2 (G5 unit): the decisions of the settlement of a verified Stripe Event that need no database (SPEC-150 REL-PAY-018,
// REL-PAY-019, REL-WHK-004, REL-WHK-010, SPEC-070 PAY-WHK-001, PAY-CFM-015, SPEC-160 OBS-WHK-007). The store is a recording fake;
// what each of its methods really commits is proven against PostgreSQL in tests/db/l1-4c-webhook-settlement*.test.ts.
import type {
  CheckoutPaymentSession,
  CheckoutSettlementContext,
  StripeEventSettlementInput,
  WebhookSettlementOutcome,
  WebhookSettlementStore,
} from "@off-r39x/application/payment-webhook";
import { createStripeEventSettlement } from "@off-r39x/application/payment-webhook";
import { describe, expect, it } from "vitest";

const ORDER_REF = "11111111-1111-4111-8111-111111111111";
const ATTEMPT_REF = "22222222-2222-4222-8222-222222222222";
const SESSION = "cs_test_synthetic0001";
const COMPLETED = "checkout.session.completed";
const EXPIRED = "checkout.session.expired";
const SOFT = 6000;
const HARD = 8000;
const receipt = {
  stripeEventId: "evt_synthetic0001",
  expectedState: "RECEIVED",
  expectedUpdatedAt: "2026-01-02T03:04:05.000001Z",
} as const;

const context = (over: Partial<CheckoutSettlementContext> = {}): CheckoutSettlementContext => ({
  orderRef: ORDER_REF,
  orderState: "AWAITING_PAYMENT",
  orderTotal: "6000",
  orderCurrency: "JPY",
  checkoutAttemptRef: ATTEMPT_REF,
  bindingActive: true,
  ...over,
});
const paid = (over: Partial<CheckoutPaymentSession> = {}) =>
  ({
    kind: "FOUND",
    id: SESSION,
    status: "complete",
    paymentStatus: "paid",
    mode: "payment",
    amountTotal: 6000,
    currency: "JPY",
    clientReferenceId: ORDER_REF,
    orderRef: ORDER_REF,
    checkoutAttemptRef: ATTEMPT_REF,
    payment: {
      paymentIntentId: "pi_synthetic0001",
      chargeId: "ch_synthetic0001",
      chargeCreatedAt: new Date("2026-01-02T03:04:05.000Z"),
      receiptUrl: null,
    },
    ...over,
  }) as const;
const review = (condition: string) =>
  ({
    status: "review_required",
    orderRef: ORDER_REF,
    orderMoved: true,
    reviews: [
      {
        reasonCode: "PAY_CONFIRMATION_INCONSISTENT",
        condition,
        caseRef: "33333333-3333-4333-8333-333333333333",
        caseStatus: "opened",
        epoch: 1,
      },
    ],
  }) as never;

type Call = { method: string; input: unknown; deadlineAt: number };
/** Every method answers from `answers`, or as if all went well; a function answer may throw. */
function rig(
  answers: Partial<Record<keyof WebhookSettlementStore, (input: never) => unknown>> = {},
  lookup: () => unknown = () => paid(),
) {
  const calls: Call[] = [];
  const defaults: Record<keyof WebhookSettlementStore, (input: never) => unknown> = {
    readContext: () => ({ status: "found", context: context() }),
    confirm: () => ({ status: "confirmed", orderRef: ORDER_REF, ticketCount: 2 }),
    recordCompletedReview: (input: { condition: string | null }) =>
      review(input.condition ?? "ORDER_PREPARED"),
    settleExpired: () => ({ status: "expired", orderRef: ORDER_REF }),
    finalize: () => ({ status: "finalized" }),
  };
  const method =
    (name: keyof WebhookSettlementStore) =>
    async (input: never, limits: { deadlineAt: number }) => {
      calls.push({ method: name, input, deadlineAt: limits.deadlineAt });
      return (answers[name] ?? defaults[name])(input);
    };
  const clock = { now: 0 };
  const store = Object.fromEntries(
    (Object.keys(defaults) as (keyof WebhookSettlementStore)[]).map((name) => [name, method(name)]),
  ) as unknown as WebhookSettlementStore;
  const settle = createStripeEventSettlement({
    store,
    payments: {
      checkoutPayment: async (id, options) => {
        calls.push({ method: "stripe", input: id, deadlineAt: options?.deadlineAt ?? Number.NaN });
        return lookup() as never;
      },
    },
    monotonicNow: () => clock.now,
  });
  return {
    calls,
    clock,
    methods: () => calls.map((call) => call.method),
    finalized: () => calls.filter((call) => call.method === "finalize").map((call) => call.input),
    run: (eventType: string, over: Partial<StripeEventSettlementInput> = {}) =>
      settle({
        eventType,
        objectId: SESSION,
        receipt,
        softDeadlineAt: SOFT,
        hardDeadlineAt: HARD,
        ...over,
      }),
  };
}
const retryable = (errorCode: string): WebhookSettlementOutcome =>
  ({ receipt: "FAILED_RETRYABLE", errorCode }) as WebhookSettlementOutcome;
const throwing = () => {
  throw new Error("synthetic defect");
};

describe("TC-PAY-WHK-001-001 an Event type outside the subscription is IGNORED without reading anything (PAY-WHK-001)", () => {
  for (const type of ["payment_intent.succeeded", "checkout.session.async_payment_succeeded"])
    it(`TC-PAY-WHK-001-001 ${type}: one Receipt update, no Binding read, no Stripe call`, async () => {
      const t = rig();
      expect(await t.run(type)).toEqual({ orderRef: null, outcome: { receipt: "IGNORED" } });
      expect(t.methods()).toEqual(["finalize"]);
    });

  it("TC-PAY-WHK-001-001 a Refund Event is never given a terminal result while its handling is not implemented (REL-WHK-011 follows in PR-L1-4c-3)", async () => {
    for (const type of ["refund.created", "refund.updated", "refund.failed"]) {
      const t = rig();
      expect((await t.run(type)).outcome).toEqual(retryable("UNEXPECTED_INTERNAL_ERROR"));
      expect(t.methods()).toEqual(["finalize"]);
    }
  });
});

describe("TC-REL-WHK-010-001 a Session without a Payment Binding: Stripe is not asked and no transaction but the Receipt's runs (REL-WHK-010, PAY-CHK-004, PAY-CHK-005)", () => {
  for (const [name, objectId] of [
    ["no row has it", SESSION],
    ["the Event had no readable Session ID", null],
  ] as const)
    it(`TC-REL-WHK-010-001 ${name}: completed is REVIEW_REQUIRED, expired is IGNORED`, async () => {
      const none = () => rig({ readContext: () => ({ status: "not_found" }) });
      const completed = none();
      expect(await completed.run(COMPLETED, { objectId })).toEqual({
        orderRef: null,
        outcome: { receipt: "REVIEW_REQUIRED", cause: "PAYMENT_BINDING_UNRESOLVED" },
      });
      const expired = none();
      expect((await expired.run(EXPIRED, { objectId })).outcome).toEqual({ receipt: "IGNORED" });
      for (const t of [completed, expired])
        expect(t.methods()).toEqual(objectId === null ? ["finalize"] : ["readContext", "finalize"]);
    });
});

describe("TC-REL-PAY-018-008 several things are wrong at once: the upper row of the table is used, and every condition comes before the PaymentIntent and the Charge (REL-PAY-018 items 1-3, PAY-CFM-015)", () => {
  const wrong = {
    mode: "subscription",
    amountTotal: 1,
    currency: "USD",
    clientReferenceId: null,
    payment: null,
  };
  const { mode: _mode, ...afterMode } = wrong;
  const { amountTotal: _amount, ...afterAmount } = afterMode;
  const { currency: _currency, ...afterCurrency } = afterAmount;
  const cases: [string, Partial<CheckoutSettlementContext>, Partial<CheckoutPaymentSession>][] = [
    ["BINDING_NOT_ACTIVE", { bindingActive: false }, wrong],
    ["SESSION_MODE_MISMATCH", {}, wrong],
    ["SESSION_AMOUNT_MISMATCH", {}, afterMode],
    ["SESSION_CURRENCY_MISMATCH", {}, afterAmount],
    ["SESSION_CORRELATION_MISMATCH", {}, afterCurrency],
  ];
  for (const [condition, over, session] of cases)
    it(`TC-REL-PAY-018-008 ${condition}`, async () => {
      const t = rig({ readContext: () => ({ status: "found", context: context(over) }) }, () =>
        paid(session),
      );
      const { outcome } = await t.run(COMPLETED);
      expect(t.methods()).toEqual(["readContext", "stripe", "recordCompletedReview"]);
      expect(t.calls[2]?.input).toEqual({ checkoutSessionId: SESSION, condition, receipt });
      const money = {
        expectedAmount: "6000",
        observedAmount: session.amountTotal ?? 6000,
        expectedCurrency: "JPY",
        observedCurrency: session.currency ?? "JPY",
      };
      expect(outcome).toMatchObject({
        receipt: "REVIEW_REQUIRED",
        cause: "CASE_RECORDED",
        money: /AMOUNT|CURRENCY/.test(condition) ? money : null,
      });
    });

  it("TC-REL-PAY-018-008 a Session that is not complete and paid is a temporary failure even when a condition holds", async () => {
    for (const session of [{ status: "open" }, { paymentStatus: "unpaid" }, { status: null }]) {
      const t = rig({}, () => paid({ ...wrong, ...session }));
      expect((await t.run(COMPLETED)).outcome).toEqual(retryable("PAYMENT_STATE_UNCONFIRMED"));
      expect(t.methods()).toEqual(["readContext", "stripe", "finalize"]);
    }
  });

  it("TC-REL-PAY-018-008 no condition holds and the payment is not proven: a temporary failure, no confirmation", async () => {
    const t = rig({}, () => paid({ payment: null }));
    expect((await t.run(COMPLETED)).outcome).toEqual(retryable("PAYMENT_STATE_UNCONFIRMED"));
    expect(t.methods()).not.toContain("confirm");
  });

  it("TC-REL-PAY-018-008 a condition that became BINDING_NOT_ACTIVE under the lock reports no compared money", async () => {
    const t = rig({ recordCompletedReview: () => review("BINDING_NOT_ACTIVE") }, () =>
      paid({ amountTotal: 1 }),
    );
    expect((await t.run(COMPLETED)).outcome).toMatchObject({ cause: "CASE_RECORDED", money: null });
  });
});

describe("TC-PAY-WHK-015-001 what the confirmation answers decides the result of a completed Event (SPEC-110 section 32 step 15, REL-PAY-018 item 3)", () => {
  const cases: [string, unknown, WebhookSettlementOutcome | object, string[]][] = [
    [
      "confirmed",
      { status: "confirmed", orderRef: ORDER_REF, ticketCount: 2 },
      { receipt: "PROCESSED", effect: { kind: "confirmed", ticketCount: 2 } },
      [],
    ],
    [
      "already confirmed",
      { status: "already_confirmed", orderRef: ORDER_REF },
      { receipt: "PROCESSED", effect: { kind: "already_confirmed" } },
      [],
    ],
    [
      "a broken precondition",
      review("ORDER_PURPOSE_MISMATCH"),
      { receipt: "REVIEW_REQUIRED", cause: "CASE_RECORDED", money: null },
      [],
    ],
    [
      "the Binding became inactive",
      { status: "not_confirmable", reason: "BINDING_NOT_ACTIVE" },
      retryable("ORDER_STATE_CHANGED"),
      ["finalize"],
    ],
    [
      "a PREPARED Order",
      { status: "not_confirmable", reason: "ORDER_PREPARED" },
      { receipt: "REVIEW_REQUIRED", cause: "CASE_RECORDED" },
      ["recordCompletedReview"],
    ],
    [
      "a terminal Order",
      { status: "not_confirmable", reason: "ORDER_TERMINAL" },
      { receipt: "REVIEW_REQUIRED", cause: "CASE_RECORDED" },
      ["recordCompletedReview"],
    ],
    [
      "a constraint",
      { status: "constraint_violation" },
      retryable("DATABASE_CONSTRAINT_VIOLATION"),
      ["finalize"],
    ],
    [
      "a superseded Receipt",
      { status: "receipt_superseded" },
      { receipt: null, kind: "superseded" },
      [],
    ],
  ];
  for (const [name, answer, outcome, after] of cases)
    it(`TC-PAY-WHK-015-001 ${name}`, async () => {
      const t = rig({ confirm: () => answer });
      const result = await t.run(COMPLETED);
      expect(result.orderRef).toBe(ORDER_REF);
      expect(result.outcome).toMatchObject(outcome);
      expect(t.methods()).toEqual(["readContext", "stripe", "confirm", ...after]);
      if (after[0] === "recordCompletedReview")
        expect(t.calls[3]?.input).toMatchObject({ condition: null });
    });

  it("TC-PAY-WHK-015-001 the state changed again before the Review transaction: a temporary failure", async () => {
    const t = rig({
      confirm: () => ({ status: "not_confirmable", reason: "ORDER_PREPARED" }),
      recordCompletedReview: () => ({ status: "state_changed" }),
    });
    expect((await t.run(COMPLETED)).outcome).toEqual(retryable("ORDER_STATE_CHANGED"));
  });
});

describe("TC-REL-PAY-019-006 when an expired Event asks Stripe, and what it passes on (REL-PAY-019, PAY-FLR-003)", () => {
  it("TC-REL-PAY-019-006 only an AWAITING_PAYMENT Order on an active Binding is looked up; otherwise NO_VERDICT", async () => {
    for (const over of [
      ...["PREPARED", "REVIEW_REQUIRED", "CONFIRMED", "PAYMENT_FAILED", "CANCELED", "EXPIRED"].map(
        (orderState) => ({ orderState }),
      ),
      { bindingActive: false },
    ]) {
      const t = rig({ readContext: () => ({ status: "found", context: context(over) }) });
      await t.run(EXPIRED);
      expect(t.methods()).toEqual(["readContext", "settleExpired"]);
      expect(t.calls[1]?.input).toMatchObject({ observation: "NO_VERDICT" });
    }
  });

  it("TC-REL-PAY-019-006 expired and unpaid, or complete and paid, are the verdict of the transaction; anything else reaches it without one and is a temporary failure only while the Order still waits", async () => {
    const run = async (answer: Parameters<typeof rig>[1], status: string) => {
      const t = rig({ settleExpired: () => ({ status }) }, answer);
      const { outcome } = await t.run(EXPIRED);
      return [t.calls[2]?.input, outcome];
    };
    const verdict = (observation: string, outcome: object) => [
      expect.objectContaining({ observation }),
      outcome,
    ];
    const ignored = { receipt: "IGNORED" };
    expect(
      await run(() => paid({ status: "expired", paymentStatus: "unpaid" }), "ignored"),
    ).toEqual(verdict("EXPIRED_UNPAID", ignored));
    expect(await run(() => paid({}), "ignored")).toEqual(verdict("COMPLETE_PAID", ignored));
    for (const session of [
      { status: "open", paymentStatus: "unpaid" },
      { status: "expired", paymentStatus: "paid" },
      { status: "expired", paymentStatus: "no_payment_required" },
      { status: "complete", paymentStatus: "unpaid" },
      { status: null },
    ] as const)
      for (const [status, outcome] of [
        ["state_changed", retryable("PAYMENT_STATE_UNCONFIRMED")],
        ["ignored", ignored],
        ["unavailable", retryable("DATABASE_TEMPORARY_FAILURE")],
        ["commit_unknown", retryable("DATABASE_TEMPORARY_FAILURE")],
      ] as const)
        expect(await run(() => paid(session), status)).toEqual(verdict("NO_VERDICT", outcome));
    for (const kind of ["TEMPORARY_FAILURE", "BLOCKED", "UNKNOWN_RESULT"])
      for (const [status, outcome] of [
        ["state_changed", retryable("STRIPE_TEMPORARY_FAILURE")],
        ["ignored", ignored],
        ["unavailable", retryable("STRIPE_TEMPORARY_FAILURE")],
        ["commit_unknown", retryable("STRIPE_TEMPORARY_FAILURE")],
      ] as const)
        expect(await run(() => ({ kind }), status)).toEqual(verdict("NO_VERDICT", outcome));
  });

  it("TC-REL-PAY-019-006 an answer or a failure after the soft budget starts no transaction", async () => {
    for (const answer of [
      { kind: "TEMPORARY_FAILURE" },
      paid({ status: "expired", paymentStatus: "unpaid" }),
      paid({}),
    ]) {
      const t = rig({}, () => {
        t.clock.now = SOFT;
        return answer;
      });
      expect((await t.run(EXPIRED)).outcome).toEqual(retryable("PROCESSING_BUDGET_EXCEEDED"));
      expect(t.methods()).toEqual(["readContext", "stripe", "finalize"]);
    }
  });

  it("TC-REL-PAY-019-006 ignored, changed and unsupported results", async () => {
    const run = async (status: string) =>
      (
        await rig({ settleExpired: () => ({ status }) }, () =>
          paid({ status: "expired", paymentStatus: "unpaid" }),
        ).run(EXPIRED)
      ).outcome;
    expect(await run("ignored")).toEqual({ receipt: "IGNORED" });
    expect(await run("state_changed")).toEqual(retryable("ORDER_STATE_CHANGED"));
    expect(await run("release_unsupported")).toEqual(retryable("UNEXPECTED_INTERNAL_ERROR"));
  });
});

describe("TC-REL-WHK-004-002 a failure is saved as FAILED_RETRYABLE within the hard deadline, and the settlement never throws (REL-WHK-004, SPEC-150 section 9, OBS-WHK-007)", () => {
  it("TC-REL-WHK-004-002 the lookup and the business transaction get the soft budget, the save gets the hard deadline", async () => {
    const t = rig({ confirm: () => ({ status: "unavailable" }) });
    expect((await t.run(COMPLETED)).outcome).toEqual(retryable("DATABASE_TEMPORARY_FAILURE"));
    expect(t.calls.map((call) => [call.method, call.deadlineAt])).toEqual([
      ["readContext", SOFT],
      ["stripe", SOFT],
      ["confirm", SOFT],
      ["finalize", HARD],
    ]);
    expect(t.finalized()).toEqual([
      { receipt, state: "FAILED_RETRYABLE", errorCode: "DATABASE_TEMPORARY_FAILURE" },
    ]);
  });

  it("TC-REL-WHK-004-002 a Stripe failure, and the same failure after the soft budget", async () => {
    for (const kind of ["TEMPORARY_FAILURE", "BLOCKED", "UNKNOWN_RESULT"]) {
      const t = rig({}, () => ({ kind }));
      expect((await t.run(COMPLETED)).outcome).toEqual(retryable("STRIPE_TEMPORARY_FAILURE"));
    }
    const late = rig({}, () => {
      late.clock.now = SOFT;
      return { kind: "TEMPORARY_FAILURE" };
    });
    expect((await late.run(COMPLETED)).outcome).toEqual(retryable("PROCESSING_BUDGET_EXCEEDED"));
  });

  it("TC-REL-WHK-004-002 a defect anywhere is saved; when the save fails too, the result says that no Receipt was written", async () => {
    for (const method of ["readContext", "confirm"] as const)
      expect((await rig({ [method]: throwing }).run(COMPLETED)).outcome).toEqual(
        retryable("UNEXPECTED_INTERNAL_ERROR"),
      );
    expect((await rig({}, throwing).run(COMPLETED)).outcome).toEqual(
      retryable("UNEXPECTED_INTERNAL_ERROR"),
    );
    const both = rig({ confirm: throwing, finalize: throwing });
    expect((await both.run(COMPLETED)).outcome).toEqual({
      receipt: null,
      kind: "unavailable",
      unexpected: true,
    });
    const down = rig({
      confirm: () => ({ status: "unavailable" }),
      finalize: () => ({ status: "unavailable" }),
    });
    expect((await down.run(COMPLETED)).outcome).toEqual({
      receipt: null,
      kind: "unavailable",
      unexpected: false,
    });
  });

  it("TC-REL-WHK-004-002 the Receipt of the save belongs to another request now: superseded", async () => {
    const t = rig({
      confirm: () => ({ status: "unavailable" }),
      finalize: () => ({ status: "receipt_superseded" }),
    });
    expect((await t.run(COMPLETED)).outcome).toEqual({ receipt: null, kind: "superseded" });
  });
});

describe("TC-REL-DB-006-002 an unknown COMMIT is asked again by the conditional Receipt update (REL-DB-006, SPEC-110 section 32 step 16, OBS-WHK-007)", () => {
  const unknown = { status: "commit_unknown" };
  const run = async (
    finalize: () => unknown,
    session: Partial<CheckoutPaymentSession> = {},
    condition: string | null = null,
  ): Promise<WebhookSettlementOutcome> =>
    (
      await rig(
        {
          confirm: () => unknown,
          recordCompletedReview: () => ({ ...unknown, condition }),
          finalize,
        },
        () => paid(session),
      ).run(COMPLETED)
    ).outcome;

  it("TC-REL-DB-006-002 one row: it had not committed, so the Receipt is FAILED_RETRYABLE", async () => {
    expect(await run(() => ({ status: "finalized" }))).toEqual(
      retryable("DATABASE_TEMPORARY_FAILURE"),
    );
  });

  it("TC-REL-DB-006-002 no row, no answer, or a failed question: the result stays unknown", async () => {
    const result = (superseded: boolean) => ({
      receipt: null,
      kind: "unknown_result",
      superseded,
      correlation: null,
    });
    expect(await run(() => ({ status: "receipt_superseded" }))).toEqual(result(true));
    expect(await run(() => ({ status: "unavailable" }))).toEqual(result(false));
    expect(await run(() => unknown)).toEqual(result(false));
    expect(await run(throwing)).toEqual(result(false));
  });

  it("TC-REL-DB-006-002 the correlation failure that may have been committed is reported: the condition chosen under the lock, not the one of the lookup", async () => {
    for (const [condition, correlation] of [
      ["SESSION_CORRELATION_MISMATCH", "SESSION_CORRELATION_MISMATCH"],
      ["BINDING_NOT_ACTIVE", null],
      [null, null],
    ] as const)
      expect(
        await run(() => ({ status: "receipt_superseded" }), { clientReferenceId: null }, condition),
      ).toMatchObject({ kind: "unknown_result", correlation });
    const answers = [unknown, { status: "receipt_superseded" }];
    const t = rig({
      readContext: () => ({ status: "not_found" }),
      finalize: () => answers.shift(),
    });
    expect((await t.run(COMPLETED)).outcome).toMatchObject({
      kind: "unknown_result",
      correlation: "PAYMENT_BINDING_UNRESOLVED",
    });
  });
});
