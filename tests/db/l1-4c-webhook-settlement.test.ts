// PR-L1-4c-2 (G4, real PostgreSQL 17): what the settlement of a Stripe Checkout Event commits, as app_api_runtime (SPEC-150
// REL-PAY-018, REL-PAY-019, REL-WHK-004, REL-WHK-010, REL-REC-018..022, SPEC-110 section 32 step 16, SPEC-070 PAY-FLR-003 / 004,
// PAY-WHK-013). The settlement of packages/application runs on the real store; Stripe is a scripted lookup. Needs TEST_DATABASE_URL
// and TEST_DATABASE_CA and fails (it does not skip) without them. Synthetic data only.
import { readFile } from "node:fs/promises";
import type { WebhookSettlementStore } from "@off-r39x/application/payment-webhook";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isDatabaseTemporaryFailure } from "../../packages/db/src/errors.ts";
import {
  createOrderReleaseRepository,
  createWebhookReceiptRepository,
  createWebhookSettlementRepository,
} from "../../packages/db/src/index.ts";
import { setOrderState } from "../harness/db/checkout-attempt-fixtures.ts";
import { startCommitAcknowledgementDropProxy } from "../harness/db/commit-proxy.ts";
import {
  type ConfirmationOrder,
  confirmationCaseKey,
  goodsLine,
  type Row,
  resolveCasesOf,
  roomyOffering,
  runtimePool,
  seedConfirmationOrder,
  seedReceipt,
  setOfferingHeld,
  supersedeReceipt,
} from "../harness/db/entry-confirmation-fixtures.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { installCounterGoesNegativeFault } from "../harness/db/order-release-faults.ts";
import {
  caseKey,
  customerCancelAwaiting,
  type OrderStateValue,
  seedEvent,
  seedProfiles,
  setInventoryHeld,
} from "../harness/db/order-release-fixtures.ts";
import {
  type Answer,
  COMPLETED,
  EXPIRED,
  expiredSessionOf,
  karaokeState,
  lookupOf,
  observeOne,
  orderIdentity,
  paidSessionOf,
  type ScriptedLookup,
  seedBoundKaraokeOrder,
  settlementInput,
  settleWith,
  untouchedBy,
} from "../harness/db/webhook-settlement-fixtures.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

let admin: Client;
let pool: Pool;
let store: WebhookSettlementStore;

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  await installSyntheticDirectory(admin);
  pool = runtimePool(url, await readFile(caPath, "utf8"), 4);
  store = createWebhookSettlementRepository(pool);
});
afterAll(async () => {
  await pool?.end();
  await admin?.end();
});

const limits = () => ({ deadlineAt: performance.now() + 6000 });
const first = <T>(list: readonly T[]): T => {
  const value = list[0];
  if (value === undefined) throw new Error("fixture missing");
  return value;
};
const LATE = "PAY_LATE_SUCCESS_RESOURCE_REUSED";
const TERMINAL = ["PAYMENT_FAILED", "CANCELED", "EXPIRED"] as const;

/** One Event of the Order through the settlement: its result, the lookup, and the world before and after. */
async function event(
  order: ConfirmationOrder,
  type: string,
  answer: Answer | null,
  options: { during?: () => Promise<void>; on?: WebhookSettlementStore } = {},
) {
  const receipt = await seedReceipt(admin, order.sessionId);
  const before = await observeOne(admin, order);
  const payments: ScriptedLookup = lookupOf(answer, options.during);
  const { outcome, orderRef } = await settleWith(
    options.on ?? store,
    payments,
    settlementInput(order.sessionId, receipt, type),
  );
  const after = await observeOne(admin, order);
  const own = after.receipts.find((row) => row.event_id === receipt.stripeEventId) as Row;
  expect(orderRef).toBe(order.ref);
  return { outcome, payments, before, after, receipt, own };
}
type Settled = Awaited<ReturnType<typeof event>>;

/** One Case more, the Order as `state`, the Receipt REVIEW_REQUIRED, and nothing else changed. */
function expectReviewed(
  order: ConfirmationOrder,
  { outcome, before, after, own }: Settled,
  expected: { state: OrderStateValue; key: string; reason: string; details: object },
) {
  expect(own).toMatchObject({
    state: "REVIEW_REQUIRED",
    processed_at: null,
    last_error_code: null,
  });
  expect(after.orders[0]?.state).toBe(expected.state);
  expect(orderIdentity(after.orders[0])).toEqual(orderIdentity(before.orders[0]));
  if (before.orders[0]?.state === expected.state) expect(after.orders).toEqual(before.orders);
  expect(untouchedBy(after)).toEqual(untouchedBy(before));
  expect(after.cases).toHaveLength(before.cases.length + 1);
  const recorded = after.cases.at(-1) as Row;
  expect(recorded).toMatchObject({
    dedupe_key: expected.key,
    reason_code: expected.reason,
    order_id: order.id,
    payment_binding_id: order.bindingId,
    checkout_attempt_id: null,
    refund_record_id: null,
    entry_ticket_id: null,
    goods_order_item_id: null,
    auth_subject: null,
    details: expected.details,
    resolved_at: null,
  });
  expect(outcome).toMatchObject({
    receipt: "REVIEW_REQUIRED",
    cause: "CASE_RECORDED",
    orderMoved: before.orders[0]?.state !== expected.state,
    reviews: [{ reasonCode: expected.reason, caseRef: recorded.ref, caseStatus: "opened" }],
  });
}
const inconsistent = (order: ConfirmationOrder, condition: string, epoch = 1) => ({
  key: confirmationCaseKey(order.ref, epoch),
  reason: "PAY_CONFIRMATION_INCONSISTENT",
  details: { condition },
});

/** The Receipt is FAILED_RETRYABLE with the code, and nothing else changed. */
function expectRetryable({ outcome, before, after, own }: Settled, errorCode: string) {
  expect(outcome).toEqual({ receipt: "FAILED_RETRYABLE", errorCode });
  expect(own).toMatchObject({
    state: "FAILED_RETRYABLE",
    last_error_code: errorCode,
    processed_at: null,
  });
  expect({ ...after, receipts: [] }).toEqual({ ...before, receipts: [] });
}
function expectIgnored({ outcome, before, after, own }: Settled) {
  expect(outcome).toEqual({ receipt: "IGNORED" });
  expect(own).toMatchObject({ state: "IGNORED", last_error_code: null });
  expect({ ...after, receipts: [] }).toEqual({ ...before, receipts: [] });
}

const deactivate = (order: ConfirmationOrder) =>
  admin.query(
    "UPDATE app.payment_bindings SET is_active = false, deactivated_at = now() WHERE id = $1::bigint",
    [order.bindingId],
  );

describe("TC-REL-WHK-004-001 the conditional Receipt update of step 16 (REL-WHK-004, DB-PAY-005, PAY-IDM-003)", () => {
  const read = async (id: string) =>
    (
      await admin.query(
        `SELECT processing_state AS state, last_error_code AS code, processed_at,
                to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
           FROM app.webhook_receipts WHERE stripe_event_id = $1`,
        [id],
      )
    ).rows[0];
  const retry = { state: "FAILED_RETRYABLE", errorCode: "STRIPE_TEMPORARY_FAILURE" } as const;

  it("TC-REL-WHK-004-001 the version it read: one row, with the code; the next result clears the code", async () => {
    const receipt = await seedReceipt(admin, "cs_test_finalize1");
    expect(await store.finalize({ receipt, ...retry }, limits())).toEqual({ status: "finalized" });
    const failed = await read(receipt.stripeEventId);
    expect(failed).toMatchObject({ state: retry.state, code: retry.errorCode, processed_at: null });
    const again = {
      ...receipt,
      expectedState: "FAILED_RETRYABLE",
      expectedUpdatedAt: failed.version,
    } as const;
    expect(
      await store.finalize({ receipt: again, state: "IGNORED", errorCode: null }, limits()),
    ).toEqual({ status: "finalized" });
    expect(await read(receipt.stripeEventId)).toMatchObject({ state: "IGNORED", code: null });
  });

  it("TC-REL-WHK-004-001 one microsecond, or another state: no row, and the Receipt is unchanged", async () => {
    const receipt = await seedReceipt(admin, "cs_test_finalize2");
    await admin.query(
      "UPDATE app.webhook_receipts SET updated_at = updated_at + interval '1 microsecond' WHERE stripe_event_id = $1",
      [receipt.stripeEventId],
    );
    const before = await read(receipt.stripeEventId);
    for (const stale of [
      receipt,
      {
        ...receipt,
        expectedUpdatedAt: before.version,
        expectedState: "FAILED_RETRYABLE" as const,
      },
    ])
      expect(await store.finalize({ receipt: stale, ...retry }, limits())).toEqual({
        status: "receipt_superseded",
      });
    expect(await read(receipt.stripeEventId)).toEqual(before);
  });

  it("TC-REL-WHK-004-001 a deadline that has passed starts nothing, in every transaction of the Webhook", async () => {
    const order = await seedConfirmationOrder(admin);
    const receipt = await seedReceipt(admin, order.sessionId);
    const session = await paidSessionOf(admin, order);
    const before = await observeOne(admin, order);
    const passed = { deadlineAt: performance.now() - 1 };
    const input = { checkoutSessionId: order.sessionId, receipt };
    const payment = session.payment as NonNullable<typeof session.payment>;
    const unavailable = { status: "unavailable" };
    expect(await store.readContext(order.sessionId, passed)).toEqual(unavailable);
    expect(await store.confirm({ ...input, payment }, passed)).toEqual(unavailable);
    expect(
      await store.recordCompletedReview({ ...input, condition: "SESSION_MODE_MISMATCH" }, passed),
    ).toEqual(unavailable);
    expect(await store.settleExpired({ ...input, observation: "EXPIRED_UNPAID" }, passed)).toEqual(
      unavailable,
    );
    expect(await store.finalize({ receipt, ...retry }, passed)).toEqual(unavailable);
    expect(await observeOne(admin, order)).toEqual(before);
  });

  it("TC-REL-WHK-004-001 the intake transactions end at the given deadline too: no Receipt is created or taken over", async () => {
    const receipts = createWebhookReceiptRepository(pool);
    const passed = { deadlineAt: performance.now() - 1 };
    const id = "evt_syntheticdeadline1";
    await expect(
      receipts.resolve(
        {
          stripeEventId: id,
          eventType: COMPLETED,
          stripeObjectId: "cs_test_deadline1",
          stripeAccountId: null,
          livemode: false,
          payloadSha256: new Uint8Array(32).fill(1),
          canonicalSnapshot: {
            event_id: id,
            event_type: COMPLETED,
            event_created: 1_893_455_995,
            livemode: false,
            object_type: "checkout.session",
            object_id: "cs_test_deadline1",
          },
        } as never,
        passed,
      ),
    ).rejects.toSatisfy(isDatabaseTemporaryFailure);
    expect(await read(id)).toBeUndefined();
    const old = await seedReceipt(admin, "cs_test_deadline2");
    await admin.query(
      "UPDATE app.webhook_receipts SET updated_at = now() - interval '1 minute' WHERE stripe_event_id = $1",
      [old.stripeEventId],
    );
    const before = await read(old.stripeEventId);
    await expect(receipts.takeOver(old.stripeEventId, passed)).rejects.toSatisfy(
      isDatabaseTemporaryFailure,
    );
    expect(await read(old.stripeEventId)).toEqual(before);
  });
});

describe("TC-PAY-WHK-015-002 a completed Event whose values agree confirms the Order once (PAY-WHK-015, PAY-CFM-001, PAY-CFM-015, REL-PAY-018 item 3)", () => {
  it("TC-PAY-WHK-015-002 confirmed; another Event of the same Session changes only its own Receipt", async () => {
    const order = await seedConfirmationOrder(admin, { quantities: [2, 1] });
    const session = await paidSessionOf(admin, order);
    const done = await event(order, COMPLETED, session);
    expect(done.outcome).toEqual({
      receipt: "PROCESSED",
      effect: { kind: "confirmed", ticketCount: 3 },
    });
    expect(done.own.state).toBe("PROCESSED");
    expect(done.after.orders[0]?.state).toBe("CONFIRMED");
    expect(done.after.tickets).toHaveLength(3);
    expect(done.after.bindings[0]).toMatchObject({
      payment_intent_id: session.payment?.paymentIntentId,
      charge_id: session.payment?.chargeId,
    });
    const again = await event(order, COMPLETED, session);
    expect(again.outcome).toEqual({
      receipt: "PROCESSED",
      effect: { kind: "already_confirmed" },
    });
    expect({ ...again.after, receipts: [] }).toEqual({ ...done.after, receipts: [] });
  });

  it("TC-PAY-WHK-015-002 a Goods Order is not confirmed by the Entry transaction: Review, and never a PROCESSED Receipt", async () => {
    const order = await seedConfirmationOrder(admin, {
      entry: [],
      goods: [await goodsLine(admin, await seedEvent(admin))],
    });
    const done = await event(order, COMPLETED, await paidSessionOf(admin, order));
    expectReviewed(order, done, {
      state: "REVIEW_REQUIRED",
      ...inconsistent(order, "ORDER_PURPOSE_MISMATCH"),
    });
  });
});

/** The Session value of a condition: one Case, the Order REVIEW_REQUIRED, no payment recorded. */
async function mismatchReviewed(condition: string, override: object) {
  const order = await seedConfirmationOrder(admin);
  const done = await event(order, COMPLETED, await paidSessionOf(admin, order, override));
  expectReviewed(order, done, { state: "REVIEW_REQUIRED", ...inconsistent(order, condition) });
}

describe("TC-REL-PAY-018-001 BINDING_NOT_ACTIVE (REL-PAY-018, REL-REC-021)", () => {
  it("TC-REL-PAY-018-001 the Order goes to Review and the Binding stays as it is", async () => {
    const order = await seedConfirmationOrder(admin);
    await deactivate(order);
    const done = await event(order, COMPLETED, await paidSessionOf(admin, order));
    expectReviewed(order, done, {
      state: "REVIEW_REQUIRED",
      ...inconsistent(order, "BINDING_NOT_ACTIVE"),
    });
  });

  it("TC-REL-PAY-018-001 inactive only under the lock of the Review: the Case says BINDING_NOT_ACTIVE, not the condition that was read before", async () => {
    const order = await seedConfirmationOrder(admin);
    const receipt = await seedReceipt(admin, order.sessionId);
    const { outcome } = await settleWith(
      store,
      lookupOf(
        await paidSessionOf(admin, order, { amountTotal: 1 }),
        async () => void (await deactivate(order)),
      ),
      settlementInput(order.sessionId, receipt, COMPLETED),
    );
    expect(outcome).toMatchObject({
      receipt: "REVIEW_REQUIRED",
      money: null,
      reviews: [{ condition: "BINDING_NOT_ACTIVE" }],
    });
    const after = await observeOne(admin, order);
    expect(after.orders[0]?.state).toBe("REVIEW_REQUIRED");
    expect(after.cases.map((row) => row.details)).toEqual([{ condition: "BINDING_NOT_ACTIVE" }]);
  });

  it("TC-REL-PAY-018-001 inactive only after the read without a lock: the confirmation changes nothing and the Event comes back", async () => {
    const order = await seedConfirmationOrder(admin);
    const session = await paidSessionOf(admin, order);
    const receipt = await seedReceipt(admin, order.sessionId);
    const { outcome } = await settleWith(
      store,
      lookupOf(session, async () => void (await deactivate(order))),
      settlementInput(order.sessionId, receipt, COMPLETED),
    );
    expect(outcome).toEqual({ receipt: "FAILED_RETRYABLE", errorCode: "ORDER_STATE_CHANGED" });
    const after = await observeOne(admin, order);
    expect(after.orders[0]?.state).toBe("AWAITING_PAYMENT");
    expect(after.cases).toEqual([]);
    expect(after.tickets).toEqual([]);
  });
});

describe("TC-REL-PAY-018-002 SESSION_MODE_MISMATCH (REL-PAY-018, REL-REC-021)", () => {
  it("TC-REL-PAY-018-002 another mode", () =>
    mismatchReviewed("SESSION_MODE_MISMATCH", { mode: "setup" }));
});

describe("TC-REL-PAY-018-003 SESSION_AMOUNT_MISMATCH (REL-PAY-018, REL-REC-021, PAY-ORD-009)", () => {
  for (const amountTotal of [1, null])
    it(`TC-REL-PAY-018-003 amount_total ${amountTotal}`, () =>
      mismatchReviewed("SESSION_AMOUNT_MISMATCH", { amountTotal }));
});

describe("TC-REL-PAY-018-004 SESSION_CURRENCY_MISMATCH (REL-PAY-018, REL-REC-021, PAY-ORD-009)", () => {
  for (const currency of ["USD", null])
    it(`TC-REL-PAY-018-004 currency ${currency}`, () =>
      mismatchReviewed("SESSION_CURRENCY_MISMATCH", { currency }));
});

describe("TC-REL-PAY-018-005 SESSION_CORRELATION_MISMATCH (REL-PAY-018, REL-REC-021)", () => {
  const other = "11111111-1111-4111-8111-111111111111";
  for (const override of [
    { clientReferenceId: other },
    { orderRef: null },
    { checkoutAttemptRef: other },
  ])
    it(`TC-REL-PAY-018-005 ${Object.keys(override)[0]}`, () =>
      mismatchReviewed("SESSION_CORRELATION_MISMATCH", override));
});

describe("TC-REL-PAY-018-006 EXPIRED_EVENT_SESSION_PAID: an expired Event whose Session is paid (REL-PAY-018, REL-PAY-019)", () => {
  it("TC-REL-PAY-018-006 Review with the resources still HELD; the completed Event then confirms the REVIEW_REQUIRED Order", async () => {
    const order = await seedConfirmationOrder(admin);
    const session = await paidSessionOf(admin, order);
    const done = await event(order, EXPIRED, session);
    expectReviewed(order, done, {
      state: "REVIEW_REQUIRED",
      ...inconsistent(order, "EXPIRED_EVENT_SESSION_PAID"),
    });
    expect((await event(order, COMPLETED, session)).outcome).toMatchObject({
      receipt: "PROCESSED",
      effect: { kind: "confirmed" },
    });
  });
});

describe("TC-REL-PAY-018-007 ORDER_PREPARED on either Event (REL-PAY-018, REL-PAY-019)", () => {
  it("TC-REL-PAY-018-007 completed", async () => {
    const order = await seedConfirmationOrder(admin, { state: "PREPARED" });
    const done = await event(order, COMPLETED, await paidSessionOf(admin, order));
    expectReviewed(order, done, {
      state: "REVIEW_REQUIRED",
      ...inconsistent(order, "ORDER_PREPARED"),
    });
  });
  it("TC-REL-PAY-018-007 expired, without asking Stripe", async () => {
    const order = await seedConfirmationOrder(admin, { state: "PREPARED" });
    const done = await event(order, EXPIRED, null);
    expect(done.payments.calls).toEqual([]);
    expectReviewed(order, done, {
      state: "REVIEW_REQUIRED",
      ...inconsistent(order, "ORDER_PREPARED"),
    });
  });
});

describe("TC-REL-PAY-018-009 a condition on an Order that is not waiting for its payment: only the Case and the Receipt (REL-PAY-018, PAY-REC-002, PAY-WHK-012)", () => {
  for (const state of ["REVIEW_REQUIRED", "CONFIRMED", ...TERMINAL] as const)
    it(`TC-REL-PAY-018-009 ${state} stays, and the Case is the one of the condition`, async () => {
      const order = await seedConfirmationOrder(admin, { state });
      const done = await event(
        order,
        COMPLETED,
        await paidSessionOf(admin, order, { amountTotal: 1 }),
      );
      expectReviewed(order, done, { state, ...inconsistent(order, "SESSION_AMOUNT_MISMATCH") });
    });

  it("TC-REL-PAY-018-009 the next Event of the incident converges on the same Case, whose details stay; after its resolution epoch 2 opens", async () => {
    const order = await seedConfirmationOrder(admin);
    const one = await event(
      order,
      COMPLETED,
      await paidSessionOf(admin, order, { amountTotal: 1 }),
    );
    const two = await event(order, COMPLETED, await paidSessionOf(admin, order, { mode: "setup" }));
    expect(two.after.cases).toEqual(one.after.cases);
    expect(two.outcome).toMatchObject({
      orderMoved: false,
      reviews: [
        {
          caseRef: first(one.after.cases).ref,
          caseStatus: "existing",
          epoch: 1,
          condition: "SESSION_MODE_MISMATCH",
        },
      ],
    });
    expect(two.own.state).toBe("REVIEW_REQUIRED");
    await resolveCasesOf(admin, order.id);
    const three = await event(
      order,
      COMPLETED,
      await paidSessionOf(admin, order, { mode: "setup" }),
    );
    expectReviewed(order, three, {
      state: "REVIEW_REQUIRED",
      ...inconsistent(order, "SESSION_MODE_MISMATCH", 2),
    });
  });

  it("TC-REL-PAY-018-009 the Receipt was taken over: neither the Case nor the Order state remains", async () => {
    const order = await seedConfirmationOrder(admin);
    const receipt = await seedReceipt(admin, order.sessionId);
    await supersedeReceipt(admin, receipt.stripeEventId);
    const before = await observeOne(admin, order);
    const { outcome } = await settleWith(
      store,
      lookupOf(await paidSessionOf(admin, order, { amountTotal: 1 })),
      settlementInput(order.sessionId, receipt, COMPLETED),
    );
    expect(outcome).toEqual({ receipt: null, kind: "superseded" });
    expect(await observeOne(admin, order)).toEqual(before);
  });
});

describe("TC-REL-REC-022-001 a payment that succeeded for an Order that ended unpaid (REL-REC-022, PAY-WHK-013, DB-PAY-008)", () => {
  for (const state of TERMINAL)
    it(`TC-REL-REC-022-001 ${state}: one Case with empty details, the Order unchanged, no PaymentIntent or Charge recorded`, async () => {
      const order = await seedConfirmationOrder(admin, { state });
      const session = await paidSessionOf(admin, order);
      const done = await event(order, COMPLETED, session);
      const late = { state, key: caseKey(LATE, order.ref, 1), reason: LATE, details: {} };
      expectReviewed(order, done, late);
      expect(done.after.bindings[0]).toMatchObject({ payment_intent_id: null, charge_id: null });
      const again = await event(order, COMPLETED, session);
      expect(again.after.cases).toEqual(done.after.cases);
      expect(again.outcome).toMatchObject({ reviews: [{ caseStatus: "existing", epoch: 1 }] });
      await resolveCasesOf(admin, order.id);
      expectReviewed(order, await event(order, COMPLETED, session), {
        ...late,
        key: caseKey(LATE, order.ref, 2),
      });
    });

  it("TC-REL-REC-022-001 the Order is not terminal under the lock and no condition was found: nothing is recorded and the Receipt is untouched", async () => {
    for (const state of ["AWAITING_PAYMENT", "CONFIRMED", "REVIEW_REQUIRED"] as const) {
      const order = await seedConfirmationOrder(admin, { state });
      const receipt = await seedReceipt(admin, order.sessionId);
      const before = await observeOne(admin, order);
      expect(
        await store.recordCompletedReview(
          { checkoutSessionId: order.sessionId, condition: null, receipt },
          limits(),
        ),
      ).toEqual({ status: "state_changed" });
      expect(await observeOne(admin, order)).toEqual(before);
    }
  });

  it("TC-REL-REC-022-001 an expired Event whose lookup proved the payment while the Order ended: the same Case", async () => {
    const order = await seedConfirmationOrder(admin);
    const receipt = await seedReceipt(admin, order.sessionId);
    const { outcome } = await settleWith(
      store,
      lookupOf(await paidSessionOf(admin, order), () =>
        setOrderState(admin, order.ref, "CANCELED"),
      ),
      settlementInput(order.sessionId, receipt, EXPIRED),
    );
    expect(outcome).toMatchObject({ receipt: "REVIEW_REQUIRED", orderMoved: false });
    const after = await observeOne(admin, order);
    expect(after.orders[0]?.state).toBe("CANCELED");
    expect(after.cases.map((row) => row.dedupe_key)).toEqual([caseKey(LATE, order.ref, 1)]);
  });
});

/** Entry, Goods, or both, on one Event. */
async function seedKind(kind: "entry" | "goods" | "both"): Promise<ConfirmationOrder> {
  const eventId = await seedEvent(admin);
  return seedConfirmationOrder(admin, {
    eventId,
    entry: kind === "goods" ? [] : [{ offering: await roomyOffering(admin, eventId), quantity: 2 }],
    goods: kind === "entry" ? [] : [await goodsLine(admin, eventId)],
  });
}

describe("TC-REL-PAY-019-001 the Session expired unpaid: the Order becomes EXPIRED and gives everything back once (REL-PAY-019, PAY-FLR-003, PAY-FLR-004, PAY-WHK-016)", () => {
  for (const kind of ["entry", "goods", "both"] as const)
    it(`TC-REL-PAY-019-001 ${kind}`, async () => {
      const order = await seedKind(kind);
      const done = await event(order, EXPIRED, await expiredSessionOf(admin, order));
      expect(done.outcome).toEqual({ receipt: "PROCESSED", effect: { kind: "expired" } });
      expect(done.own).toMatchObject({ state: "PROCESSED", processed_at: expect.any(String) });
      const { after } = done;
      expect(after.orders[0]).toMatchObject({
        state: "EXPIRED",
        terminal_at: expect.any(String),
        confirmed_at: null,
      });
      for (const row of [...after.allocations, ...after.goodsAllocations])
        expect(row.state).toBe("RELEASED");
      for (const row of [...after.offerings, ...after.inventories])
        expect(row).toMatchObject({ held: 0, committed: 0 });
      for (const row of after.goodsItems) expect(row.state).toBe("CANCELED");
      expect(after.allocations).toHaveLength(kind === "goods" ? 0 : 1);
      expect(after.goodsAllocations).toHaveLength(kind === "entry" ? 0 : 1);
      expect([after.tickets, after.cases, after.notifications]).toEqual([[], [], []]);
      expect(after.bindings).toEqual(done.before.bindings);
      // Another Event of the same Session finds the Order EXPIRED: IGNORED, not PROCESSED, and no lookup.
      const again = await event(order, EXPIRED, null);
      expectIgnored(again);
      expect(again.payments.calls).toEqual([]);
    });
});

describe("TC-REL-PAY-019-002 a counter below the HELD quantity: nothing is released, the Case and the Receipt are committed together (REL-PAY-019, REL-REC-018, REL-REC-019)", () => {
  const REASONS = {
    entry: ["ENT_OFFERING_COUNTER_INCONSISTENT"],
    goods: ["GDS_INVENTORY_COUNTER_INCONSISTENT"],
    both: ["ENT_OFFERING_COUNTER_INCONSISTENT", "GDS_INVENTORY_COUNTER_INCONSISTENT"],
  } as const;
  for (const kind of ["entry", "goods", "both"] as const)
    it(`TC-REL-PAY-019-002 ${kind}: ${REASONS[kind].length} Case(s); a cancellation that recorded them first is converged on`, async () => {
      const order = await seedKind(kind);
      for (const line of order.entry) await setOfferingHeld(admin, line.offering.id, 0);
      for (const line of order.goods) await setInventoryHeld(admin, line.goods.id, 0);
      const expired = await expiredSessionOf(admin, order);
      const one = await event(order, EXPIRED, expired);
      const keys = REASONS[kind].map((reason) => caseKey(reason, order.ref, 1));
      expect(one.after.cases.map((row) => row.dedupe_key)).toEqual(keys);
      expect(one.outcome).toMatchObject({
        receipt: "REVIEW_REQUIRED",
        orderMoved: false,
        money: null,
        reviews: REASONS[kind].map((reasonCode) => ({
          reasonCode,
          condition: null,
          caseStatus: "opened",
          epoch: 1,
        })),
      });
      expect(one.own.state).toBe("REVIEW_REQUIRED");
      expect(one.after.orders).toEqual(one.before.orders);
      expect(untouchedBy(one.after)).toEqual(untouchedBy(one.before));
      // API-ORD-002 finds the same incident, and so does the next Event.
      const canceled = await createOrderReleaseRepository(pool).releaseOrderResources(
        customerCancelAwaiting(order, first(order.attemptRefs)) as never,
      );
      expect(canceled).toMatchObject({ status: "consistency_review_required" });
      const two = await event(order, EXPIRED, expired);
      expect(two.after.cases).toEqual(one.after.cases);
      expect(two.outcome).toMatchObject({
        receipt: "REVIEW_REQUIRED",
        reviews: keys.map(() => ({ caseStatus: "existing" })),
      });
      expect(two.own.state).toBe("REVIEW_REQUIRED");
    });

  it("TC-REL-PAY-019-002 a CHECK violation after the check is a consistency failure: rolled back, no Case, FAILED_RETRYABLE (REL-DB-002)", async () => {
    const order = await seedConfirmationOrder(admin);
    const expired = await expiredSessionOf(admin, order);
    const fault = await installCounterGoesNegativeFault(admin, "entry");
    try {
      expectRetryable(await event(order, EXPIRED, expired), "DATABASE_CONSTRAINT_VIOLATION");
    } finally {
      await fault.remove();
    }
    expect((await event(order, EXPIRED, expired)).outcome).toMatchObject({ receipt: "PROCESSED" });
  });
});

describe("TC-REL-PAY-019-003 the other rows of the expired table (REL-PAY-019, PAY-WHK-012, PAY-ORD-002)", () => {
  for (const state of ["REVIEW_REQUIRED", "CONFIRMED", ...TERMINAL] as const)
    it(`TC-REL-PAY-019-003 ${state}: IGNORED without asking Stripe`, async () => {
      const done = await event(await seedConfirmationOrder(admin, { state }), EXPIRED, null);
      expectIgnored(done);
      expect(done.payments.calls).toEqual([]);
    });

  it("TC-REL-PAY-019-003 an inactive Binding: IGNORED, before or under the lock", async () => {
    const before = await seedConfirmationOrder(admin);
    await deactivate(before);
    expectIgnored(await event(before, EXPIRED, null));
    const during = await seedConfirmationOrder(admin);
    const receipt = await seedReceipt(admin, during.sessionId);
    const { outcome } = await settleWith(
      store,
      lookupOf(await expiredSessionOf(admin, during), async () => void (await deactivate(during))),
      settlementInput(during.sessionId, receipt, EXPIRED),
    );
    expect(outcome).toEqual({ receipt: "IGNORED" });
    const after = await observeOne(admin, during);
    expect(after.orders[0]?.state).toBe("AWAITING_PAYMENT");
    expect(after.allocations[0]?.state).toBe("HELD");
  });

  it("TC-REL-PAY-019-003 a verdict that proves nothing, and a failed lookup: FAILED_RETRYABLE and nothing released", async () => {
    const order = await seedConfirmationOrder(admin);
    for (const override of [
      { status: "open", paymentStatus: "unpaid" },
      { status: "complete", paymentStatus: "unpaid" },
      { status: "expired", paymentStatus: "paid" },
    ])
      expectRetryable(
        await event(order, EXPIRED, await paidSessionOf(admin, order, override)),
        "PAYMENT_STATE_UNCONFIRMED",
      );
    expectRetryable(
      await event(order, EXPIRED, { kind: "TEMPORARY_FAILURE" }),
      "STRIPE_TEMPORARY_FAILURE",
    );
  });

  it("TC-REL-PAY-019-003 the Order left AWAITING_PAYMENT while Stripe was asked, and Stripe failed or proved nothing: the State under the lock decides", async () => {
    for (const answer of ["failed", "open"] as const)
      for (const state of ["CANCELED", "EXPIRED", "PAYMENT_FAILED", "PREPARED"] as const) {
        const order = await seedConfirmationOrder(admin);
        const receipt = await seedReceipt(admin, order.sessionId);
        const { outcome } = await settleWith(
          store,
          lookupOf(
            answer === "failed"
              ? { kind: "TEMPORARY_FAILURE" }
              : await paidSessionOf(admin, order, { status: "open", paymentStatus: "unpaid" }),
            async () => void (await setOrderState(admin, order.ref, state)),
          ),
          settlementInput(order.sessionId, receipt, EXPIRED),
        );
        const after = await observeOne(admin, order);
        const ignored = state !== "PREPARED";
        expect(outcome.receipt).toBe(ignored ? "IGNORED" : "REVIEW_REQUIRED");
        expect(after.receipts[0]).toMatchObject({ state: outcome.receipt, last_error_code: null });
        expect(after.orders[0]?.state).toBe(ignored ? state : "REVIEW_REQUIRED");
        expect(after.cases).toHaveLength(ignored ? 0 : 1);
      }
  });

  it("TC-REL-PAY-019-003 paid, and the Order is CONFIRMED or REVIEW_REQUIRED under the lock: IGNORED without a Case", async () => {
    for (const state of ["CONFIRMED", "REVIEW_REQUIRED"] as const) {
      const order = await seedConfirmationOrder(admin, { state });
      const receipt = await seedReceipt(admin, order.sessionId);
      const before = await observeOne(admin, order);
      expect(
        await store.settleExpired(
          { checkoutSessionId: order.sessionId, receipt, observation: "COMPLETE_PAID" },
          limits(),
        ),
      ).toEqual({ status: "ignored" });
      const after = await observeOne(admin, order);
      expect(after.receipts.map((row) => row.state)).toEqual(["IGNORED"]);
      expect({ ...after, receipts: [] }).toEqual({ ...before, receipts: [] });
    }
  });

  it("TC-REL-PAY-019-003 the Order was confirmed while Stripe was asked: IGNORED, the confirmation stays", async () => {
    const order = await seedConfirmationOrder(admin);
    const paid = await paidSessionOf(admin, order);
    const receipt = await seedReceipt(admin, order.sessionId);
    const { outcome } = await settleWith(
      store,
      lookupOf(
        await expiredSessionOf(admin, order),
        async () => void (await event(order, COMPLETED, paid)),
      ),
      settlementInput(order.sessionId, receipt, EXPIRED),
    );
    expect(outcome).toEqual({ receipt: "IGNORED" });
    const after = await observeOne(admin, order);
    expect(after.orders[0]?.state).toBe("CONFIRMED");
    expect(after.tickets).toHaveLength(2);
    expect(after.allocations[0]?.state).toBe("COMMITTED");
  });

  it("TC-REL-PAY-019-003 AWAITING_PAYMENT under the lock without a lookup, or a later Attempt than this Session's: nothing changes and the Receipt is untouched", async () => {
    const order = await seedConfirmationOrder(admin);
    const receipt = await seedReceipt(admin, order.sessionId);
    const input = { checkoutSessionId: order.sessionId, receipt };
    const before = await observeOne(admin, order);
    expect(await store.settleExpired({ ...input, observation: "NO_VERDICT" }, limits())).toEqual({
      status: "state_changed",
    });
    await admin.query(
      `INSERT INTO app.checkout_attempts(order_id, attempt_no, stripe_idempotency_key, creation_result)
       VALUES ($1::bigint, 2, $2, 'UNKNOWN')`,
      [order.id, `synthetic-idempotency-later-${order.id}`],
    );
    expect(
      await store.settleExpired({ ...input, observation: "EXPIRED_UNPAID" }, limits()),
    ).toEqual({ status: "state_changed" });
    expect(await observeOne(admin, order)).toEqual(before);
  });
});

describe("TC-REL-PAY-019-004 a Karaoke Order: its release is not implemented, so the Event is kept for later (REL-PAY-019, REL-WHK-004)", () => {
  it("TC-REL-PAY-019-004 FAILED_RETRYABLE, no throw; the Order, the Hold and the Slot are unchanged", async () => {
    const order = await seedBoundKaraokeOrder(admin, first(await seedProfiles(admin, 1)));
    const held = await karaokeState(admin, order.id);
    expect(held).toMatchObject([{ hold: "ACTIVE", slot: "HELD" }]);
    const done = await event(order, EXPIRED, await expiredSessionOf(admin, order));
    expectRetryable(done, "UNEXPECTED_INTERNAL_ERROR");
    expect(await karaokeState(admin, order.id)).toEqual(held);
  });
});

describe("TC-REL-WHK-010-002 a Session without a Payment Binding, on the database (REL-WHK-010)", () => {
  it("TC-REL-WHK-010-002 completed is REVIEW_REQUIRED, expired is IGNORED; no Case is written and Stripe is not asked", async () => {
    const cases = async () =>
      (await admin.query("SELECT count(*)::int AS n FROM app.consistency_review_cases")).rows[0].n;
    const before = await cases();
    for (const [index, [type, state]] of (
      [
        [COMPLETED, "REVIEW_REQUIRED"],
        [EXPIRED, "IGNORED"],
      ] as const
    ).entries()) {
      const session = `cs_test_unbound${index}`;
      const receipt = await seedReceipt(admin, session);
      const payments = lookupOf(null);
      const { orderRef, outcome } = await settleWith(
        store,
        payments,
        settlementInput(session, receipt, type),
      );
      expect(orderRef).toBeNull();
      expect(outcome.receipt).toBe(state);
      expect(payments.calls).toEqual([]);
      const row = await admin.query(
        "SELECT processing_state AS state FROM app.webhook_receipts WHERE stripe_event_id = $1",
        [receipt.stripeEventId],
      );
      expect(row.rows).toEqual([{ state }]);
    }
    expect(await cases()).toBe(before);
  });
});

/** `work` with a store whose connection loses its first COMMIT. */
async function losing<T>(
  mode: "drop_ack" | "drop_request",
  work: (lossyStore: ReturnType<typeof createWebhookSettlementRepository>) => Promise<T>,
): Promise<T> {
  const target = new URL(url as string);
  target.username = "app_api_runtime";
  target.password = "";
  const proxy = await startCommitAcknowledgementDropProxy(target, { mode });
  const lossy = new Pool({ connectionString: proxy.url, ssl: false, max: 1 });
  lossy.on("error", () => undefined);
  try {
    const done = await work(createWebhookSettlementRepository(lossy));
    expect(proxy.didDrop()).toBe(true);
    return done;
  } finally {
    await lossy.end();
    await proxy.close();
  }
}

describe("TC-REL-DB-006-001 the answer to COMMIT is lost (FP.DB.AFTER_COMMIT_SENT_BEFORE_ACK, REL-DB-006, SPEC-110 section 32 step 16)", () => {
  for (const mode of ["drop_ack", "drop_request"] as const)
    for (const type of [COMPLETED, EXPIRED])
      it(`TC-REL-DB-006-001 ${type}, ${mode === "drop_ack" ? "it had committed: the result stays unknown and nothing is written over it" : "it had not: FAILED_RETRYABLE, and the next try settles the Order once"}`, async () => {
        const order = await seedConfirmationOrder(admin);
        const answer =
          type === COMPLETED
            ? await paidSessionOf(admin, order)
            : await expiredSessionOf(admin, order);
        // Only the business transaction goes through the proxy.
        const done = await losing(mode, ({ confirm, settleExpired }) =>
          event(order, type, answer, { on: { ...store, confirm, settleExpired } }),
        );
        const final = type === COMPLETED ? "CONFIRMED" : "EXPIRED";
        if (mode === "drop_ack") {
          expect(done.outcome).toEqual({
            receipt: null,
            kind: "unknown_result",
            superseded: true,
            correlation: null,
          });
          expect(done.own.state).toBe("PROCESSED");
          expect(done.after.orders[0]?.state).toBe(final);
          return;
        }
        expectRetryable(done, "DATABASE_TEMPORARY_FAILURE");
        const { outcome } = await settleWith(
          store,
          lookupOf(answer),
          settlementInput(
            order.sessionId,
            {
              stripeEventId: done.receipt.stripeEventId,
              expectedState: "FAILED_RETRYABLE",
              expectedUpdatedAt: done.own.version as string,
            },
            type,
          ),
        );
        expect(outcome.receipt).toBe("PROCESSED");
        expect((await observeOne(admin, order)).orders[0]?.state).toBe(final);
      });

  for (const inactive of [false, true])
    it(`TC-REL-DB-006-001 a Review of a correlation mismatch had committed${inactive ? ", but as BINDING_NOT_ACTIVE: no" : ": the"} correlation failure is reported`, async () => {
      const order = await seedConfirmationOrder(admin);
      const receipt = await seedReceipt(admin, order.sessionId);
      const session = await paidSessionOf(admin, order, { clientReferenceId: null });
      const { outcome } = await losing("drop_ack", ({ recordCompletedReview }) =>
        settleWith(
          { ...store, recordCompletedReview },
          lookupOf(session, async () => {
            if (inactive) await deactivate(order);
          }),
          settlementInput(order.sessionId, receipt, COMPLETED),
        ),
      );
      const recorded = inactive ? "BINDING_NOT_ACTIVE" : "SESSION_CORRELATION_MISMATCH";
      expect(outcome).toEqual({
        receipt: null,
        kind: "unknown_result",
        superseded: true,
        correlation: inactive ? null : recorded,
      });
      const after = await observeOne(admin, order);
      expect(after.receipts.map((row) => row.state)).toEqual(["REVIEW_REQUIRED"]);
      expect(after.cases.map((row) => row.details)).toEqual([{ condition: recorded }]);
    });

  it("TC-REL-DB-006-001 the Receipt belongs to another request: superseded, whatever became of the COMMIT, and nothing is written", async () => {
    const order = await seedConfirmationOrder(admin);
    const receipt = {
      ...(await seedReceipt(admin, order.sessionId)),
      expectedState: "FAILED_RETRYABLE" as const,
    };
    const before = await observeOne(admin, order);
    const review = {
      checkoutSessionId: order.sessionId,
      condition: "SESSION_CORRELATION_MISMATCH" as const,
      receipt,
    };
    const finish = { receipt, state: "REVIEW_REQUIRED" as const, errorCode: null };
    const { payment } = await paidSessionOf(admin, order);
    if (payment === null) throw new Error("The Session has a payment");
    const confirm = { checkoutSessionId: order.sessionId, payment, receipt };
    expect(await losing("drop_ack", (on) => on.confirm(confirm, limits()))).toEqual({
      status: "receipt_superseded",
    });
    expect(await losing("drop_ack", (on) => on.recordCompletedReview(review, limits()))).toEqual({
      status: "receipt_superseded",
    });
    expect(await losing("drop_ack", (on) => on.finalize(finish, limits()))).toEqual({
      status: "receipt_superseded",
    });
    expect(await observeOne(admin, order)).toEqual(before);
  });
});
