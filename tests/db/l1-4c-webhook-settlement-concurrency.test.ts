// PR-L1-4c-2 (G10 concurrency, real PostgreSQL 17): an Order is confirmed or released once, whatever arrives together (SPEC-150
// REL-PAY-018, REL-PAY-019, REL-WHK-004, SPEC-070 PAY-WHK-008, PAY-WHK-009, PAY-IDM-003, SPEC-100 section 47, TST-CON-001..003).
// The race window is a row lock that a setup session holds; the calls start together and the test waits until PostgreSQL reports
// them blocked. The verdict is the final database state, never which request wins. Needs TEST_DATABASE_URL and TEST_DATABASE_CA.
import { readFile } from "node:fs/promises";
import type { WebhookSettlementStore } from "@off-r39x/application/payment-webhook";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createOrderReleaseRepository,
  createWebhookSettlementRepository,
} from "../../packages/db/src/index.ts";
import {
  type ConfirmationOrder,
  goodsLine,
  installBindingUpdateHook,
  type ReceiptRefLike,
  roomyOffering,
  runtimePool,
  seedConfirmationOrder,
  seedReceipt,
  supersedeReceipt,
  untilBlocked,
  warmPool,
} from "../harness/db/entry-confirmation-fixtures.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import {
  caseKey,
  customerCancelAwaiting,
  deadlockCount,
  seedEvent,
} from "../harness/db/order-release-fixtures.ts";
import {
  type Answer,
  COMPLETED,
  EXPIRED,
  expiredSessionOf,
  lookupOf,
  observeOne,
  paidSessionOf,
  settlementInput,
  settleWith,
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
  pool = runtimePool(url, await readFile(caPath, "utf8"), 6);
  await warmPool(pool, 6);
  store = createWebhookSettlementRepository(pool);
});
afterAll(async () => {
  await pool?.end();
  await admin?.end();
});

/** Holds the Order row while the calls queue up behind it one by one, runs `beforeRelease`, then lets them go. */
async function queued<T>(
  order: ConfirmationOrder,
  calls: readonly (() => Promise<T>)[],
  beforeRelease?: () => Promise<void>,
): Promise<T[]> {
  const deadlocks = await deadlockCount(admin);
  const setup = new Client({ connectionString: url });
  await setup.connect();
  try {
    await setup.query("BEGIN");
    await setup.query("SELECT 1 FROM app.orders WHERE id = $1::bigint FOR UPDATE", [order.id]);
    const running: Promise<T>[] = [];
    try {
      for (const call of calls) {
        running.push(call());
        await untilBlocked(admin, running.length);
      }
      await beforeRelease?.();
    } finally {
      await setup.query("COMMIT");
    }
    const results = await Promise.all(running);
    expect(await deadlockCount(admin)).toBe(deadlocks);
    return results;
  } finally {
    await setup.end();
  }
}
const send = (order: ConfirmationOrder, type: string, receipt: ReceiptRefLike, answer: Answer) =>
  settleWith(store, lookupOf(answer), settlementInput(order.sessionId, receipt, type));

const receiptStates = async (receipts: readonly ReceiptRefLike[]) => {
  const rows = (
    await admin.query(
      "SELECT stripe_event_id AS id, processing_state AS state FROM app.webhook_receipts WHERE stripe_event_id = ANY($1::text[])",
      [receipts.map((receipt) => receipt.stripeEventId)],
    )
  ).rows as { id: string; state: string }[];
  return receipts.map((receipt) => rows.find((row) => row.id === receipt.stripeEventId)?.state);
};

describe("TC-CON-WHK-001 the completed and the expired Event of one Session together: one effect (REL-PAY-018, REL-PAY-019, PAY-WHK-012, PAY-WHK-013)", () => {
  for (const [name, order_] of [
    ["completed first", [COMPLETED, EXPIRED]],
    ["expired first", [EXPIRED, COMPLETED]],
  ] as const)
    it(`TC-CON-WHK-001 ${name}: confirmed once, or released once with the payment sent to Review`, async () => {
      const order = await seedConfirmationOrder(admin, { quantities: [2] });
      const receipts = {
        [COMPLETED]: await seedReceipt(admin, order.sessionId),
        [EXPIRED]: await seedReceipt(admin, order.sessionId),
      };
      const answers = {
        [COMPLETED]: await paidSessionOf(admin, order),
        [EXPIRED]: await expiredSessionOf(admin, order),
      };
      await queued(
        order,
        order_.map((type) => () => send(order, type, receipts[type], answers[type])),
      );
      const after = await observeOne(admin, order);
      const states = await receiptStates([receipts[COMPLETED], receipts[EXPIRED]]);
      if (after.orders[0]?.state === "CONFIRMED") {
        expect(after.tickets).toHaveLength(2);
        expect(after.offerings[0]).toMatchObject({ held: 0, committed: 2 });
        expect(after.cases).toEqual([]);
        expect(states).toEqual(["PROCESSED", "IGNORED"]);
      } else {
        expect(after.orders[0]?.state).toBe("EXPIRED");
        expect(after.tickets).toEqual([]);
        expect(after.offerings[0]).toMatchObject({ held: 0, committed: 0 });
        expect(after.cases.map((row) => row.dedupe_key)).toEqual([
          caseKey("PAY_LATE_SUCCESS_RESOURCE_REUSED", order.ref, 1),
        ]);
        expect(states).toEqual(["REVIEW_REQUIRED", "PROCESSED"]);
      }
    });
});

describe("TC-CON-WHK-002 the Receipt is taken over while its first request waits: the late request changes nothing (REL-WHK-004, PAY-IDM-003)", () => {
  for (const type of [COMPLETED, EXPIRED])
    it(`TC-CON-WHK-002 ${type}`, async () => {
      const order = await seedConfirmationOrder(admin);
      const receipt = await seedReceipt(admin, order.sessionId);
      const answer =
        type === COMPLETED
          ? await paidSessionOf(admin, order)
          : await expiredSessionOf(admin, order);
      let taken = await observeOne(admin, order);
      const [result] = await queued(order, [() => send(order, type, receipt, answer)], async () => {
        await supersedeReceipt(admin, receipt.stripeEventId);
        taken = await observeOne(admin, order);
      });
      expect(result?.outcome).toEqual({ receipt: null, kind: "superseded" });
      expect(await observeOne(admin, order)).toEqual(taken);
    });
});

describe("TC-CON-WHK-003 two requests process one FAILED_RETRYABLE Receipt: one effect (PAY-WHK-008, PAY-WHK-009, PAY-CFM-005)", () => {
  for (const type of [COMPLETED, EXPIRED])
    it(`TC-CON-WHK-003 ${type}: one PROCESSED, the other superseded`, async () => {
      const order = await seedConfirmationOrder(admin, { quantities: [2] });
      const receipt = await seedReceipt(admin, order.sessionId, "FAILED_RETRYABLE");
      const answer =
        type === COMPLETED
          ? await paidSessionOf(admin, order)
          : await expiredSessionOf(admin, order);
      const results = await queued(
        order,
        [0, 1].map(() => () => send(order, type, receipt, answer)),
      );
      expect(results.map(({ outcome }) => outcome.receipt).sort()).toEqual(
        ["PROCESSED", null].sort(),
      );
      const after = await observeOne(admin, order);
      expect(after.orders[0]?.state).toBe(type === COMPLETED ? "CONFIRMED" : "EXPIRED");
      expect(after.tickets).toHaveLength(type === COMPLETED ? 2 : 0);
      expect(after.offerings[0]).toMatchObject({
        held: 0,
        committed: type === COMPLETED ? 2 : 0,
      });
      expect(after.cases).toEqual([]);
      expect(await receiptStates([receipt])).toEqual(["PROCESSED"]);
    });
});

describe("TC-CON-WHK-004 the expired Event and the Customer's cancellation together: one release (REL-PAY-019, REL-GDS-002, API-ORD-002)", () => {
  for (const webhookFirst of [true, false])
    it(`TC-CON-WHK-004 ${webhookFirst ? "Webhook" : "cancellation"} first`, async () => {
      const eventId = await seedEvent(admin);
      const order = await seedConfirmationOrder(admin, {
        eventId,
        entry: [{ offering: await roomyOffering(admin, eventId), quantity: 2 }],
        goods: [await goodsLine(admin, eventId)],
      });
      const receipt = await seedReceipt(admin, order.sessionId);
      const answer = await expiredSessionOf(admin, order);
      const webhook = async (): Promise<string | null> =>
        (await send(order, EXPIRED, receipt, answer)).outcome.receipt;
      const cancel = async (): Promise<string | null> =>
        (
          await createOrderReleaseRepository(pool).releaseOrderResources(
            customerCancelAwaiting(order, order.attemptRefs[0] as string) as never,
          )
        ).status;
      const results = await queued(order, webhookFirst ? [webhook, cancel] : [cancel, webhook]);
      const after = await observeOne(admin, order);
      expect([...results].sort()).toEqual(
        after.orders[0]?.state === "EXPIRED"
          ? ["PROCESSED", "state_conflict"]
          : ["IGNORED", "released"],
      );
      expect(["EXPIRED", "CANCELED"]).toContain(after.orders[0]?.state);
      for (const row of [...after.offerings, ...after.inventories])
        expect(row).toMatchObject({ held: 0, committed: 0 });
      for (const row of [...after.allocations, ...after.goodsAllocations])
        expect(row.state).toBe("RELEASED");
      expect(after.cases).toEqual([]);
    });
});

describe("TC-CON-WHK-005 an Event that arrives while the Payment Binding of its Session is still being committed (REL-WHK-010, REL-PAY-014)", () => {
  it("TC-CON-WHK-005 it sees no Binding and never waits: expired is IGNORED, completed is REVIEW_REQUIRED, and the Order that is bound afterwards is untouched", async () => {
    // The transaction of the Checkout reconciliation is stood in for by a setup session that writes what it writes: under the
    // Order lock, the Binding and AWAITING_PAYMENT.
    const order = await seedConfirmationOrder(admin, { state: "PREPARED" });
    const binding = (
      await admin.query("DELETE FROM app.payment_bindings WHERE id = $1::bigint RETURNING *", [
        order.bindingId,
      ])
    ).rows[0];
    const completed = await seedReceipt(admin, order.sessionId);
    const expired = await seedReceipt(admin, order.sessionId);
    const setup = new Client({ connectionString: url });
    await setup.connect();
    const payments = lookupOf(null);
    try {
      await setup.query("BEGIN");
      await setup.query(
        "UPDATE app.orders SET state = 'AWAITING_PAYMENT', updated_at = now() WHERE id = $1::bigint",
        [order.id],
      );
      await setup.query(
        `INSERT INTO app.payment_bindings(order_id, checkout_attempt_id, stripe_checkout_session_id,
                                          checkout_session_created_at, amount_total, currency)
         VALUES ($1, $2, $3, now(), $4, $5)`,
        [
          binding.order_id,
          binding.checkout_attempt_id,
          order.sessionId,
          binding.amount_total,
          binding.currency,
        ],
      );
      for (const [type, receipt, state] of [
        [EXPIRED, expired, "IGNORED"],
        [COMPLETED, completed, "REVIEW_REQUIRED"],
      ] as const) {
        const { outcome } = await settleWith(
          store,
          payments,
          settlementInput(order.sessionId, receipt, type),
        );
        expect(outcome.receipt).toBe(state);
      }
    } finally {
      await setup.query("COMMIT");
      await setup.end();
    }
    expect(payments.calls).toEqual([]);
    const after = await observeOne(admin, order);
    expect(after.orders[0]?.state).toBe("AWAITING_PAYMENT");
    expect(after.allocations[0]?.state).toBe("HELD");
    expect(after.cases).toEqual([]);
  });
});

describe("TC-CON-WHK-006 another Binding takes the PaymentIntent or the Charge between the check and the UPDATE of the confirmation (REL-PAY-017, REL-DB-002, DB-PAY-008)", () => {
  for (const [column, field, lockKey] of [
    ["stripe_payment_intent_id", "paymentIntentId", 41_401],
    ["stripe_charge_id", "chargeId", 41_402],
  ] as const)
    it(`TC-CON-WHK-006 ${column}: rolled back as a consistency failure, and the Receipt is FAILED_RETRYABLE`, async () => {
      const [order, other] = [
        await seedConfirmationOrder(admin),
        await seedConfirmationOrder(admin),
      ];
      const receipt = await seedReceipt(admin, order.sessionId);
      const answer = await paidSessionOf(admin, order);
      const before = await observeOne(admin, order);
      const hook = await installBindingUpdateHook(admin, order.bindingId, column, lockKey);
      const holder = new Client({ connectionString: url });
      await holder.connect();
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT pg_advisory_xact_lock($1::bigint)", [lockKey]);
        const running = send(order, COMPLETED, receipt, answer);
        try {
          await untilBlocked(admin, 1);
          await admin.query(
            `UPDATE app.payment_bindings SET ${column} = $2 WHERE id = $1::bigint`,
            [other.bindingId, answer.payment?.[field]],
          );
        } finally {
          await holder.query("COMMIT");
        }
        expect((await running).outcome).toEqual({
          receipt: "FAILED_RETRYABLE",
          errorCode: "DATABASE_CONSTRAINT_VIOLATION",
        });
        expect(await hook.fired()).toBe(1);
      } finally {
        await hook.remove();
        await holder.end();
      }
      const after = await observeOne(admin, order);
      expect({ ...after, receipts: [] }).toEqual({ ...before, receipts: [] });
      expect(await receiptStates([receipt])).toEqual(["FAILED_RETRYABLE"]);
    });
});

describe("TC-REL-WHK-004-003 the soft budget ends a business transaction that waits, and the Receipt is saved before the hard deadline (REL-WHK-004, SPEC-150 section 9)", () => {
  it("TC-REL-WHK-004-003 the Order lock is held past the budget: rolled back, FAILED_RETRYABLE, nothing changed", async () => {
    const order = await seedConfirmationOrder(admin);
    const receipt = await seedReceipt(admin, order.sessionId);
    const answer = await paidSessionOf(admin, order);
    const before = await observeOne(admin, order);
    const setup = new Client({ connectionString: url });
    await setup.connect();
    try {
      await setup.query("BEGIN");
      await setup.query("SELECT 1 FROM app.orders WHERE id = $1::bigint FOR UPDATE", [order.id]);
      const start = performance.now();
      const { outcome } = await settleWith(
        store,
        lookupOf(answer),
        settlementInput(order.sessionId, receipt, COMPLETED, {
          softDeadlineAt: start + 500,
          hardDeadlineAt: start + 2500,
        }),
      );
      expect(outcome).toEqual({
        receipt: "FAILED_RETRYABLE",
        errorCode: "PROCESSING_BUDGET_EXCEEDED",
      });
      expect(performance.now() - start).toBeLessThan(2500);
    } finally {
      await setup.query("ROLLBACK");
      await setup.end();
    }
    const after = await observeOne(admin, order);
    expect({ ...after, receipts: [] }).toEqual({ ...before, receipts: [] });
    expect(await receiptStates([receipt])).toEqual(["FAILED_RETRYABLE"]);
  });
});
