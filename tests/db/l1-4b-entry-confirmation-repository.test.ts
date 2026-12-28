// PR-L1-4b C1 (G3 DB, real PostgreSQL 17): confirmEntryPurchase(), the one transaction that confirms a paid Entry Order:
// Allocations HELD -> COMMITTED, Offering counters held -> committed, one Entry Ticket per ordinal, the Order CONFIRMED,
// the success Payment correlation on the Payment Binding, the ENTRY_PURCHASE_CONFIRMED request and the Webhook Receipt
// result, together or not at all (SPEC-070 PAY-CFM-001..007, PAY-CFM-015, PAY-WHK-017, SPEC-100 DB-PAY-008, DB-TIM-004,
// DB-ENT-001 / 002, SPEC-110 section 32 steps 13-16, SPEC-120 section 8 / 10, SPEC-150 REL-PAY-017, REL-REC-021,
// SPEC-170 section 32). Plan: ref/planning/20261226-l1-4b-confirm-entry-purchase.md sections 1.1, 3.2-3.9 and 4.
//
// The function runs as app_api_runtime over verified TLS; every row is created, and every result is read back, on the
// administrator connection (TST-CON "fresh connection"). Faults are triggers of the test database
// (tests/harness/db/entry-confirmation-fixtures.ts). Parallel cases are in l1-4b-entry-confirmation-concurrency.test.ts.
// Needs TEST_DATABASE_URL and TEST_DATABASE_CA and fails (it does not skip) without them. Synthetic data only: the
// payment values are pi_test_ / ch_test_ strings and reserved example.com URLs. Written before the implementation: the
// input and result types are not imported (C1), so this file type-checks without it.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { createServer } from "node:net";
import { notificationBusinessCauseKey } from "@off-r39x/application/notification";
import type { LogEvent } from "@off-r39x/observability";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as db from "../../packages/db/src/index.ts";
import { observeDatabase } from "../../packages/db/src/observability.ts";
import { startCommitAcknowledgementDropProxy } from "../harness/db/commit-proxy.ts";
import {
  type ConfirmationFault,
  type ConfirmationOrder,
  type ConfirmationWorld,
  type ConfirmInputLike,
  confirmationCaseKey,
  confirmInput,
  dbNow,
  goodsLine,
  installMidTransactionFault,
  type MidTransactionPoint,
  observeConfirmation,
  type PaymentLike,
  type ReceiptRefLike,
  type Row,
  resolveCasesOf,
  roomyOffering,
  runtimePool,
  seedConfirmationOrder,
  seedReceipt,
  setOfferingHeld,
  supersedeReceipt,
  syntheticPayment,
} from "../harness/db/entry-confirmation-fixtures.ts";
import { createFakePool } from "../harness/db/fake-pool.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { installSerializationFailureAfterCounterOnce } from "../harness/db/order-release-faults.ts";
import { seedEvent } from "../harness/db/order-release-fixtures.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

let admin: Client;
let pool: Pool;
const events: LogEvent[] = [];

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  await installSyntheticDirectory(admin);
  const ca = await readFile(caPath as string, "utf8");
  pool = runtimePool(url as string, ca, 4);
  observeDatabase(pool, { log: (event) => events.push(event) });
});
afterAll(async () => {
  await pool?.end();
  await admin?.end();
});

type ResultLike =
  | { status: "confirmed"; orderRef: string; ticketCount: number }
  | { status: "already_confirmed"; orderRef: string }
  | { status: "review_required"; orderRef: string; caseRef: string; condition: string }
  | {
      status: "not_confirmable";
      reason: "BINDING_NOT_ACTIVE" | "ORDER_TERMINAL" | "ORDER_PREPARED";
    }
  | { status: "receipt_superseded" }
  | { status: "payment_reference_race" }
  | { status: "commit_unknown" }
  | { status: "unavailable" };

type RepositoryLike = {
  confirmEntryPurchase(input: ConfirmInputLike): Promise<ResultLike>;
};
const repository = (on: Pool): RepositoryLike =>
  (
    db as unknown as { createEntryConfirmationRepository: (pool: Pool) => RepositoryLike }
  ).createEntryConfirmationRepository(on);
const confirm = (input: ConfirmInputLike, on: Pool = pool): Promise<ResultLike> =>
  repository(on).confirmEntryPurchase(input);

const P = <T>(list: readonly T[], index: number): T => {
  const value = list[index];
  if (value === undefined) throw new Error("fixture missing");
  return value;
};
const rowOf = (rows: readonly Row[], key: string, value: string): Row => {
  const found = rows.find((row) => row[key] === value);
  if (found === undefined) throw new Error(`row ${key}=${value} missing`);
  return found;
};
/** A rejection that is the database's or the function's own refusal, not "the function is missing". */
const thrown = async (promise: Promise<unknown>): Promise<Error & { code?: string }> => {
  const error = await promise.then(
    () => undefined,
    (reason: Error & { code?: string }) => reason,
  );
  expect(error, "the call must throw").toBeInstanceOf(Error);
  expect(error, "not a missing function").not.toBeInstanceOf(TypeError);
  return error as Error & { code?: string };
};

/** The DB time of the Order's transaction, at millisecond precision, as SPEC-110 section 10 writes it. */
async function confirmedWire(orderId: string): Promise<string> {
  return (
    await admin.query(
      `SELECT to_char(date_trunc('milliseconds', confirmed_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS t
         FROM app.orders WHERE id = $1::bigint`,
      [orderId],
    )
  ).rows[0].t as string;
}

/**
 * Everything one confirmation writes, seen from the administrator, and nothing else: the Order CONFIRMED with
 * confirmed_at, the HELD Allocations COMMITTED at the same time, each counter moved by exactly the quantity, one VALID
 * Ticket per ordinal, the four Binding columns equal to the input, one Notification Request, the Receipt PROCESSED.
 */
async function expectConfirmed(
  order: ConfirmationOrder,
  before: ConfirmationWorld,
  after: ConfirmationWorld,
  input: ConfirmInputLike,
  bracket: { t0: Date; t1: Date },
): Promise<void> {
  const was = rowOf(before.orders, "id", order.id);
  const now = rowOf(after.orders, "id", order.id);
  const confirmedAt = now.confirmed_at as string;
  expect(now.state).toBe("CONFIRMED");
  expect(confirmedAt, "confirmed_at is written (PAY-CFM-001)").toBeTruthy();
  expect(Date.parse(`${confirmedAt.replace(" ", "T").replace("+00", "Z")}`)).toBeGreaterThanOrEqual(
    bracket.t0.getTime() - 1,
  );
  expect(Date.parse(`${confirmedAt.replace(" ", "T").replace("+00", "Z")}`)).toBeLessThanOrEqual(
    bracket.t1.getTime() + 1,
  );
  expect(now.updated_at, "updated_at is the transaction's time (DB-TIM-003)").toBe(confirmedAt);
  expect(now.terminal_at).toBeNull();
  expect({ ...now, state: "-", confirmed_at: "-", updated_at: "-" }).toEqual({
    ...was,
    state: "-",
    confirmed_at: "-",
    updated_at: "-",
  });
  for (const line of order.entry) {
    const allocation = rowOf(after.allocations, "id", line.allocationId);
    expect(allocation).toMatchObject({
      state: "COMMITTED",
      committed_at: confirmedAt,
      released_at: null,
      quantity: line.quantity,
    });
  }
  const moved = new Map<string, number>();
  for (const line of order.entry)
    moved.set(line.offering.id, (moved.get(line.offering.id) ?? 0) + line.quantity);
  for (const [offeringId, quantity] of moved) {
    const old = rowOf(before.offerings, "id", offeringId);
    const next = rowOf(after.offerings, "id", offeringId);
    expect(Number(next.held)).toBe(Number(old.held) - quantity);
    expect(Number(next.committed)).toBe(Number(old.committed) + quantity);
    expect(next.updated_at).not.toBe(old.updated_at);
  }
  const tickets = after.tickets.filter((row) => row.order_id === order.id);
  const expectedTickets = order.entry.flatMap((line) =>
    Array.from({ length: line.quantity }, (_, index) => ({
      order_id: order.id,
      order_item_id: line.itemId,
      order_purpose: "ENTRY_TICKET_PURCHASE",
      owner: order.profile.id,
      issuance_ordinal: index + 1,
      state: "VALID",
      valid_from: null,
      valid_until: null,
    })),
  );
  expectedTickets.sort(
    (a, b) =>
      Number(a.order_item_id) - Number(b.order_item_id) || a.issuance_ordinal - b.issuance_ordinal,
  );
  expect(tickets, "one VALID Ticket per (Item, ordinal 1..N), Owner = Customer").toEqual(
    expectedTickets,
  );
  const binding = rowOf(after.bindings, "id", order.bindingId);
  expect(binding).toEqual({
    ...rowOf(before.bindings, "id", order.bindingId),
    payment_intent_id: input.payment.paymentIntentId,
    charge_id: input.payment.chargeId,
    completed_ms: input.payment.chargeCreatedAt.getTime(),
    receipt_url: input.payment.receiptUrl,
  });
  const requests = after.notifications.filter((row) => row.order_id === order.id);
  expect(requests).toHaveLength(1);
  const itemNames = (
    await admin.query(
      `SELECT item_name_snapshot AS name, quantity, line_total_amount::text AS total FROM app.order_items
        WHERE order_id = $1::bigint ORDER BY line_no`,
      [order.id],
    )
  ).rows as { name: string; quantity: number }[];
  const renderContext = {
    event_name: order.eventName,
    order_ref: order.ref,
    confirmed_at: await confirmedWire(order.id),
    total: { amount: now.total as string, currency: now.currency as string },
    entry_items: itemNames.map((item) => ({ offering_name: item.name, quantity: item.quantity })),
  };
  expect(P(requests, 0)).toMatchObject({
    notification_type: "ENTRY_PURCHASE_CONFIRMED",
    recipient: order.profile.id,
    reservation_id: null,
    state: "PENDING",
    render_context: renderContext,
    cause: notificationBusinessCauseKey({
      notificationType: "ENTRY_PURCHASE_CONFIRMED",
      recipientProfileId: BigInt(order.profile.id),
      sourceOrderId: BigInt(order.id),
      sourceReservationId: null,
      renderContext,
    } as Parameters<typeof notificationBusinessCauseKey>[0]),
  });
  if (input.receipt !== null) {
    const receipt = rowOf(after.receipts, "event_id", input.receipt.stripeEventId);
    expect(receipt.state).toBe("PROCESSED");
    expect(receipt.processed_at, "processed_at in the same statement").toBeTruthy();
    expect(receipt.version).not.toBe(input.receipt.expectedUpdatedAt);
  } else expect(after.receipts).toEqual(before.receipts);
  expect(after.cases, "a confirmation opens no Case").toEqual(before.cases);
}

async function confirmAndCheck(
  order: ConfirmationOrder,
  input: ConfirmInputLike,
  count: number,
): Promise<void> {
  const before = await observeConfirmation(admin, [order]);
  const t0 = await dbNow(admin);
  const result = await confirm(input);
  const t1 = await dbNow(admin);
  expect(result).toEqual({ status: "confirmed", orderRef: order.ref, ticketCount: count });
  await expectConfirmed(order, before, await observeConfirmation(admin, [order]), input, {
    t0,
    t1,
  });
}

// ---- normal paths -----------------------------------------------------------------------------------

describe("TC-PAY-CFM-001-001 a verified payment confirms an Entry Order once, with every effect in one commit (PAY-CFM-001..007, PAY-CFM-015, DB-PAY-008, DB-ENT-001, DB-ENT-002, DB-TQR-001, TQR-TKT-001..004, EML-GEN-001, SPEC-110 section 32 step 16)", () => {
  it("TC-PAY-CFM-001-001 two Items on two Offerings, Webhook path: confirmed with 5 Tickets; Order, Allocations, counters, Tickets, Binding, Notification Request and Receipt change together", async () => {
    const order = await seedConfirmationOrder(admin, { quantities: [2, 3] });
    const receipt = await seedReceipt(admin, order.sessionId);
    await confirmAndCheck(order, confirmInput(order, { receipt }), 5);
  });

  it("TC-PAY-CFM-001-001 two Items of the same Offering: the counter moves by the sum", async () => {
    const eventId = await seedEvent(admin);
    const offering = await roomyOffering(admin, eventId);
    const order = await seedConfirmationOrder(admin, {
      eventId,
      entry: [
        { offering, quantity: 2 },
        { offering, quantity: 1 },
      ],
    });
    await confirmAndCheck(order, confirmInput(order), 3);
  });

  it("TC-PAY-CFM-001-001 without a Receipt and with receiptUrl null (reconciliation / recovery callers): confirmed, stripe_receipt_url stays NULL", async () => {
    const order = await seedConfirmationOrder(admin, { quantities: [1] });
    await confirmAndCheck(
      order,
      confirmInput(order, { payment: syntheticPayment({ receiptUrl: null }) }),
      1,
    );
  });

  it("TC-PAY-CFM-001-001 a FAILED_RETRYABLE Receipt is finalised to PROCESSED", async () => {
    const order = await seedConfirmationOrder(admin);
    const receipt = await seedReceipt(admin, order.sessionId, "FAILED_RETRYABLE");
    await confirmAndCheck(order, confirmInput(order, { receipt }), 2);
  });

  it("TC-PAY-CFM-001-001 a Binding that already holds exactly these PaymentIntent and Charge IDs is confirmed (REL-PAY-017 last condition is not met)", async () => {
    const order = await seedConfirmationOrder(admin);
    const payment = syntheticPayment();
    await admin.query(
      "UPDATE app.payment_bindings SET stripe_payment_intent_id = $2, stripe_charge_id = $3 WHERE id = $1::bigint",
      [order.bindingId, payment.paymentIntentId, payment.chargeId],
    );
    await confirmAndCheck(order, confirmInput(order, { payment }), 2);
  });
});

describe("TC-PAY-CFM-003-001 REVIEW_REQUIRED becomes CONFIRMED when the preconditions hold (PAY-CFM-003, SPEC-030 section 11.5)", () => {
  it("TC-PAY-CFM-003-001 a REVIEW_REQUIRED Order with HELD Allocations is confirmed with all effects", async () => {
    const order = await seedConfirmationOrder(admin, { state: "REVIEW_REQUIRED" });
    const receipt = await seedReceipt(admin, order.sessionId);
    await confirmAndCheck(order, confirmInput(order, { receipt }), 2);
  });
});

// ---- already confirmed -------------------------------------------------------------------------------

describe("TC-INV-010-03-001 DUPLICATE_CONFIRMATION_NO_EXTRA_TICKET a second call after the confirmation adds nothing and rewrites nothing (PAY-CFM-005, PAY-WHK-008, PAY-WHK-009, DB-PAY-008, DB-TQR-001)", () => {
  it("TC-INV-010-03-001 a different payment is passed: already_confirmed, the four Binding columns, Tickets, counters and the request are unchanged, no Case (CONFIRMED is outside REL-PAY-017)", async () => {
    const order = await seedConfirmationOrder(admin);
    const first = confirmInput(order);
    expect(await confirm(first)).toMatchObject({ status: "confirmed" });
    const before = await observeConfirmation(admin, [order]);
    const receipt = await seedReceipt(admin, order.sessionId);
    const again = await confirm(confirmInput(order, { receipt }));
    expect(again).toEqual({ status: "already_confirmed", orderRef: order.ref });
    const after = await observeConfirmation(admin, [order]);
    expect({ ...after, receipts: [] }).toEqual({ ...before, receipts: [] });
    expect(rowOf(after.receipts, "event_id", receipt.stripeEventId)).toMatchObject({
      state: "PROCESSED",
    });
    // Again without a Receipt: nothing at all moves.
    expect(await confirm(confirmInput(order))).toEqual({
      status: "already_confirmed",
      orderRef: order.ref,
    });
    expect(await observeConfirmation(admin, [order])).toEqual(after);
  });

  it("TC-INV-010-03-001 a CONFIRMED Order with a short counter and another payment on the call is still already_confirmed (no Review, no Case)", async () => {
    const order = await seedConfirmationOrder(admin, { state: "CONFIRMED" });
    const before = await observeConfirmation(admin, [order]);
    expect(await confirm(confirmInput(order))).toEqual({
      status: "already_confirmed",
      orderRef: order.ref,
    });
    expect(await observeConfirmation(admin, [order])).toEqual(before);
  });
});

// ---- not confirmable (plan section 3.3) ---------------------------------------------------------------

async function expectUntouched(
  order: ConfirmationOrder,
  reason: "BINDING_NOT_ACTIVE" | "ORDER_TERMINAL" | "ORDER_PREPARED",
  input: ConfirmInputLike,
): Promise<void> {
  const before = await observeConfirmation(admin, [order]);
  expect(await confirm(input)).toEqual({ status: "not_confirmable", reason });
  expect(
    await observeConfirmation(admin, [order]),
    "nothing changes: no Case, no Receipt write",
  ).toEqual(before);
}

describe("TC-PAY-CFM-001-002 an Order that cannot be confirmed from here is left as it is, without a Case (SPEC-070 section 19, PAY-WHK-013, SPEC-030 section 11.8, REL-PAY-017)", () => {
  for (const state of ["PAYMENT_FAILED", "CANCELED", "EXPIRED"] as const)
    it(`TC-PAY-CFM-001-002 ${state} is ORDER_TERMINAL`, async () => {
      const order = await seedConfirmationOrder(admin, { state });
      const receipt = await seedReceipt(admin, order.sessionId);
      await expectUntouched(order, "ORDER_TERMINAL", confirmInput(order, { receipt }));
    });

  it("TC-PAY-CFM-001-002 PREPARED is ORDER_PREPARED, even when a precondition of REL-PAY-017 also fails (no Case)", async () => {
    const order = await seedConfirmationOrder(admin, { state: "PREPARED" });
    await setOfferingHeld(admin, P(order.entry, 0).offering.id, 0);
    const receipt = await seedReceipt(admin, order.sessionId);
    await expectUntouched(order, "ORDER_PREPARED", confirmInput(order, { receipt }));
  });

  it("TC-PAY-CFM-001-002 an inactive Binding is BINDING_NOT_ACTIVE", async () => {
    const order = await seedConfirmationOrder(admin);
    await admin.query(
      "UPDATE app.payment_bindings SET is_active = false, deactivated_at = now() WHERE id = $1::bigint",
      [order.bindingId],
    );
    const receipt = await seedReceipt(admin, order.sessionId);
    await expectUntouched(order, "BINDING_NOT_ACTIVE", confirmInput(order, { receipt }));
  });

  it("TC-PAY-CFM-001-002 an inactive Binding of a CONFIRMED Order is BINDING_NOT_ACTIVE, not already_confirmed: the Receipt stays as it is", async () => {
    const order = await seedConfirmationOrder(admin, { state: "CONFIRMED" });
    await admin.query(
      "UPDATE app.payment_bindings SET is_active = false, deactivated_at = now() WHERE id = $1::bigint",
      [order.bindingId],
    );
    const receipt = await seedReceipt(admin, order.sessionId);
    await expectUntouched(order, "BINDING_NOT_ACTIVE", confirmInput(order, { receipt }));
  });

  it("TC-PAY-CFM-001-002 a Session ID with no Binding is BINDING_NOT_ACTIVE and writes nothing", async () => {
    const order = await seedConfirmationOrder(admin);
    const unknown = `cs_test_${randomUUID().replaceAll("-", "")}`;
    await expectUntouched(
      order,
      "BINDING_NOT_ACTIVE",
      confirmInput(order, { checkoutSessionId: unknown }),
    );
  });
});

// ---- REL-PAY-017 -------------------------------------------------------------------------------------

type Condition =
  | "ORDER_PURPOSE_MISMATCH"
  | "ORDER_TOTAL_MISMATCH"
  | "BINDING_AMOUNT_MISMATCH"
  | "ALLOCATION_NOT_HELD"
  | "OFFERING_COUNTER_INSUFFICIENT"
  | "PAYMENT_REFERENCE_CONFLICT";

const sql = (text: string, values: unknown[]) => admin.query(text, values);
const bumpBinding = (order: ConfirmationOrder) =>
  sql("UPDATE app.payment_bindings SET amount_total = amount_total + 1 WHERE id = $1::bigint", [
    order.bindingId,
  ]);
const bumpOrderTotal = async (order: ConfirmationOrder) => {
  await sql("UPDATE app.orders SET total_amount = total_amount + 1 WHERE id = $1::bigint", [
    order.id,
  ]);
  await bumpBinding(order);
};
const releaseAllocation = async (order: ConfirmationOrder) => {
  const line = P(order.entry, 0);
  await sql(
    "UPDATE app.entry_sales_allocations SET state = 'RELEASED', released_at = now() WHERE id = $1::bigint",
    [line.allocationId],
  );
  await sql(
    "UPDATE app.entry_ticket_offerings SET held_quantity = held_quantity - $2 WHERE id = $1::bigint",
    [line.offering.id, line.quantity],
  );
};
const emptyCounter = (order: ConfirmationOrder) =>
  setOfferingHeld(admin, P(order.entry, 0).offering.id, 1);
const setBindingReference = (
  bindingId: string,
  column: "stripe_payment_intent_id" | "stripe_charge_id",
  value: string,
) =>
  sql(`UPDATE app.payment_bindings SET ${column} = $2 WHERE id = $1::bigint`, [bindingId, value]);

/** A second paid Order whose Binding holds `value` in `column` (another Binding with the same identifier). */
async function otherBindingHolds(
  column: "stripe_payment_intent_id" | "stripe_charge_id",
  value: string,
): Promise<void> {
  const other = await seedConfirmationOrder(admin);
  await setBindingReference(other.bindingId, column, value);
}

type ReviewScenario = {
  readonly name: string;
  readonly condition: Condition;
  readonly order?: () => Promise<ConfirmationOrder>;
  readonly arrange: (order: ConfirmationOrder, payment: PaymentLike) => Promise<unknown>;
};

/** Each scenario breaks exactly the preconditions named by its arrange step. */
async function runReview(
  scenario: ReviewScenario,
  options: { state?: "AWAITING_PAYMENT" | "REVIEW_REQUIRED"; withReceipt?: boolean } = {},
): Promise<{ order: ConfirmationOrder; result: ResultLike }> {
  const order = scenario.order
    ? await scenario.order()
    : await seedConfirmationOrder(admin, { state: options.state ?? "AWAITING_PAYMENT" });
  const payment = syntheticPayment();
  await scenario.arrange(order, payment);
  const receipt = options.withReceipt === false ? null : await seedReceipt(admin, order.sessionId);
  const before = await observeConfirmation(admin, [order]);
  const result = await confirm(confirmInput(order, { payment, receipt }));
  const after = await observeConfirmation(admin, [order]);
  expect(result).toMatchObject({
    status: "review_required",
    orderRef: order.ref,
    condition: scenario.condition,
  });
  const review = result as Extract<ResultLike, { status: "review_required" }>;
  const caseRow = P(after.cases, 0);
  expect(after.cases).toHaveLength(1);
  expect(review.caseRef).toBe(caseRow.ref);
  expect(caseRow).toMatchObject({
    dedupe_key: confirmationCaseKey(order.ref, 1),
    reason_code: "PAY_CONFIRMATION_INCONSISTENT",
    order_id: order.id,
    payment_binding_id: order.bindingId,
    checkout_attempt_id: null,
    refund_record_id: null,
    entry_ticket_id: null,
    goods_order_item_id: null,
    auth_subject: null,
    resolved_at: null,
    details: { condition: scenario.condition },
  });
  const now = rowOf(after.orders, "id", order.id);
  const was = rowOf(before.orders, "id", order.id);
  if (was.state === "REVIEW_REQUIRED")
    expect(now, "a REVIEW_REQUIRED Order is not touched").toEqual(was);
  else {
    expect(now.state).toBe("REVIEW_REQUIRED");
    expect({ ...now, state: "-", updated_at: "-" }).toEqual({
      ...was,
      state: "-",
      updated_at: "-",
    });
  }
  // Allocations, counters, Tickets, Notification Requests and the Binding's four columns are untouched.
  expect({ ...after, orders: [], cases: [], receipts: [] }).toEqual({
    ...before,
    orders: [],
    cases: [],
    receipts: [],
  });
  if (receipt !== null)
    expect(rowOf(after.receipts, "event_id", receipt.stripeEventId)).toMatchObject({
      state: "REVIEW_REQUIRED",
    });
  else expect(after.receipts).toEqual(before.receipts);
  return { order, result };
}

describe("TC-REL-PAY-017-001 (a) ORDER_PURPOSE_MISMATCH: a Goods or a composite Order given to the Entry confirmation is not confirmed (REL-PAY-017, PAY-ORD-004, R-6)", () => {
  it("TC-REL-PAY-017-001 a GOODS_PURCHASE Order", async () => {
    await runReview({
      name: "goods",
      condition: "ORDER_PURPOSE_MISMATCH",
      order: async () => {
        const eventId = await seedEvent(admin);
        return seedConfirmationOrder(admin, {
          eventId,
          entry: [],
          goods: [await goodsLine(admin, eventId)],
        });
      },
      arrange: async () => undefined,
    });
  });

  it("TC-REL-PAY-017-001 an ENTRY_GOODS_PURCHASE Order", async () => {
    await runReview({
      name: "composite",
      condition: "ORDER_PURPOSE_MISMATCH",
      order: async () => {
        const eventId = await seedEvent(admin);
        return seedConfirmationOrder(admin, {
          eventId,
          entry: [{ offering: await roomyOffering(admin, eventId), quantity: 1 }],
          goods: [await goodsLine(admin, eventId)],
        });
      },
      arrange: async () => undefined,
    });
  });
});

describe("TC-REL-PAY-017-002 (b) ORDER_TOTAL_MISMATCH: the Item subtotals do not add up to the Order total (REL-PAY-017, DB-ORD-003)", () => {
  it("TC-REL-PAY-017-002 AWAITING_PAYMENT becomes REVIEW_REQUIRED with one Case and the Receipt REVIEW_REQUIRED", async () => {
    await runReview({ name: "total", condition: "ORDER_TOTAL_MISMATCH", arrange: bumpOrderTotal });
  });
});

describe("TC-REL-PAY-017-003 (c) BINDING_AMOUNT_MISMATCH: the Binding's amount or currency is not the Order's (REL-PAY-017, DB-PAY-004, PAY-ORD-009)", () => {
  it("TC-REL-PAY-017-003 amount", async () => {
    await runReview({ name: "amount", condition: "BINDING_AMOUNT_MISMATCH", arrange: bumpBinding });
  });

  it("TC-REL-PAY-017-003 currency", async () => {
    await runReview({
      name: "currency",
      condition: "BINDING_AMOUNT_MISMATCH",
      arrange: (order) =>
        sql("UPDATE app.payment_bindings SET currency = 'USD' WHERE id = $1::bigint", [
          order.bindingId,
        ]),
    });
  });
});

describe("TC-REL-PAY-017-004 (d) ALLOCATION_NOT_HELD: an Item without a HELD Allocation of its own quantity (REL-PAY-017, PAY-CFM-006)", () => {
  const cases: readonly ReviewScenario[] = [
    { name: "a RELEASED Allocation", condition: "ALLOCATION_NOT_HELD", arrange: releaseAllocation },
    {
      name: "an Allocation of another quantity",
      condition: "ALLOCATION_NOT_HELD",
      arrange: (order) =>
        sql(
          "UPDATE app.entry_sales_allocations SET quantity = quantity - 1 WHERE id = $1::bigint",
          [P(order.entry, 0).allocationId],
        ),
    },
    {
      name: "no Allocation",
      condition: "ALLOCATION_NOT_HELD",
      arrange: (order) =>
        sql("DELETE FROM app.entry_sales_allocations WHERE id = $1::bigint", [
          P(order.entry, 0).allocationId,
        ]),
    },
  ];
  for (const scenario of cases)
    it(`TC-REL-PAY-017-004 ${scenario.name}`, async () => {
      await runReview(scenario);
    });

  it("TC-REL-PAY-017-004 one Item of two is not HELD: nothing is committed for either", async () => {
    await runReview({
      name: "partial",
      condition: "ALLOCATION_NOT_HELD",
      order: () => seedConfirmationOrder(admin, { quantities: [2, 1] }),
      arrange: releaseAllocation,
    });
  });
});

describe("TC-REL-PAY-017-005 (e) OFFERING_COUNTER_INSUFFICIENT: held_quantity is below this Order's HELD quantity of that Offering (REL-PAY-017, DB-ENT-002, PAY-CFM-006)", () => {
  it("TC-REL-PAY-017-005 one Item", async () => {
    await runReview({
      name: "counter",
      condition: "OFFERING_COUNTER_INSUFFICIENT",
      arrange: emptyCounter,
    });
  });

  it("TC-REL-PAY-017-005 two Items of one Offering are summed (2 + 1 against held_quantity 2)", async () => {
    await runReview({
      name: "sum",
      condition: "OFFERING_COUNTER_INSUFFICIENT",
      order: async () => {
        const eventId = await seedEvent(admin);
        const offering = await roomyOffering(admin, eventId);
        return seedConfirmationOrder(admin, {
          eventId,
          entry: [
            { offering, quantity: 2 },
            { offering, quantity: 1 },
          ],
        });
      },
      arrange: (order) => setOfferingHeld(admin, P(order.entry, 0).offering.id, 2),
    });
  });
});

describe("TC-REL-PAY-017-006 (f) PAYMENT_REFERENCE_CONFLICT: this Binding holds other identifiers, or another Binding holds these (REL-PAY-017, PAY-CFM-015, DB-PAY-002)", () => {
  const cases: readonly ReviewScenario[] = [
    {
      name: "this Binding has another PaymentIntent",
      condition: "PAYMENT_REFERENCE_CONFLICT",
      arrange: (order) =>
        setBindingReference(
          order.bindingId,
          "stripe_payment_intent_id",
          syntheticPayment().paymentIntentId,
        ),
    },
    {
      name: "this Binding has another Charge",
      condition: "PAYMENT_REFERENCE_CONFLICT",
      arrange: (order) =>
        setBindingReference(order.bindingId, "stripe_charge_id", syntheticPayment().chargeId),
    },
    {
      name: "another Binding has the same PaymentIntent",
      condition: "PAYMENT_REFERENCE_CONFLICT",
      arrange: (_order, payment) =>
        otherBindingHolds("stripe_payment_intent_id", payment.paymentIntentId),
    },
    {
      name: "another Binding has the same Charge",
      condition: "PAYMENT_REFERENCE_CONFLICT",
      arrange: (_order, payment) => otherBindingHolds("stripe_charge_id", payment.chargeId),
    },
  ];
  for (const scenario of cases)
    it(`TC-REL-PAY-017-006 ${scenario.name}`, async () => {
      await runReview(scenario);
    });
});

describe("TC-REL-PAY-017-007 several preconditions fail together: the condition of the upper row of the table is used (REL-PAY-017)", () => {
  const cases: readonly ReviewScenario[] = [
    {
      name: "(a) over (c)",
      condition: "ORDER_PURPOSE_MISMATCH",
      order: async () => {
        const eventId = await seedEvent(admin);
        return seedConfirmationOrder(admin, {
          eventId,
          entry: [],
          goods: [await goodsLine(admin, eventId)],
        });
      },
      arrange: bumpBinding,
    },
    {
      name: "(b) over (c), (d)",
      condition: "ORDER_TOTAL_MISMATCH",
      arrange: async (order) => {
        await sql("UPDATE app.orders SET total_amount = total_amount + 1 WHERE id = $1::bigint", [
          order.id,
        ]);
        await releaseAllocation(order);
      },
    },
    {
      name: "(c) over (d)",
      condition: "BINDING_AMOUNT_MISMATCH",
      arrange: async (order) => {
        await bumpBinding(order);
        await releaseAllocation(order);
      },
    },
    {
      name: "(d) over (e)",
      condition: "ALLOCATION_NOT_HELD",
      arrange: async (order) => {
        await releaseAllocation(order);
        await setOfferingHeld(admin, P(order.entry, 0).offering.id, 0);
      },
    },
    {
      name: "(e) over (f)",
      condition: "OFFERING_COUNTER_INSUFFICIENT",
      arrange: async (order) => {
        await emptyCounter(order);
        await setBindingReference(order.bindingId, "stripe_charge_id", syntheticPayment().chargeId);
      },
    },
  ];
  for (const scenario of cases)
    it(`TC-REL-PAY-017-007 ${scenario.name}`, async () => {
      await runReview(scenario);
    });
});

describe("TC-REL-REC-021-001 the same incident converges on one Case, whose details stay as at creation; a REVIEW_REQUIRED Order is not moved; a resolved Case opens epoch 2 (REL-REC-021, REL-REC-013, DB-XFN-002)", () => {
  it("TC-REL-REC-021-001 REVIEW_REQUIRED Order, no Receipt: one Case, the Order row unchanged", async () => {
    await runReview(
      { name: "review-order", condition: "OFFERING_COUNTER_INSUFFICIENT", arrange: emptyCounter },
      { state: "REVIEW_REQUIRED", withReceipt: false },
    );
  });

  it("TC-REL-REC-021-001 another Event of the same Session and no Receipt: the same caseRef, one Case, details unchanged even when the condition has changed", async () => {
    const { order, result } = await runReview({
      name: "repeat",
      condition: "OFFERING_COUNTER_INSUFFICIENT",
      arrange: emptyCounter,
    });
    const first = result as Extract<ResultLike, { status: "review_required" }>;
    const before = await observeConfirmation(admin, [order]);
    // Another Event of the same Session (the same Event handed back is the next case).
    const retried = await seedReceipt(admin, order.sessionId, "FAILED_RETRYABLE");
    await bumpBinding(order); // the upper condition now differs; the existing Case is not rewritten
    for (const receipt of [retried, null]) {
      expect(await confirm(confirmInput(order, { receipt }))).toMatchObject({
        status: "review_required",
        caseRef: first.caseRef,
      });
    }
    const after = await observeConfirmation(admin, [order]);
    expect(after.cases).toEqual(before.cases);
    expect(after.orders).toEqual(before.orders);
    expect(rowOf(after.receipts, "event_id", retried.stripeEventId)).toMatchObject({
      state: "REVIEW_REQUIRED",
    });
  });

  it("TC-REL-REC-021-001 the same Event ID handed back as FAILED_RETRYABLE converges on the same Case, whose details stay as at creation", async () => {
    const order = await seedConfirmationOrder(admin);
    await emptyCounter(order);
    const receipt = await seedReceipt(admin, order.sessionId);
    const first = await confirm(confirmInput(order, { receipt }));
    expect(first).toMatchObject({
      status: "review_required",
      condition: "OFFERING_COUNTER_INSUFFICIENT",
    });
    const before = await observeConfirmation(admin, [order]);
    // The same Event's Receipt back to FAILED_RETRYABLE with a new version, as a later retry finds it (REL-WHK-004).
    const version = (
      await admin.query(
        `UPDATE app.webhook_receipts
            SET processing_state = 'FAILED_RETRYABLE', processed_at = NULL, last_error_code = 'SYNTHETIC_RETRY',
                updated_at = updated_at + interval '1 second'
          WHERE stripe_event_id = $1
          RETURNING to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version`,
        [receipt.stripeEventId],
      )
    ).rows[0].version as string;
    await bumpBinding(order); // an upper condition now differs; the existing Case is not rewritten
    const again = await confirm(
      confirmInput(order, {
        receipt: {
          stripeEventId: receipt.stripeEventId,
          expectedState: "FAILED_RETRYABLE",
          expectedUpdatedAt: version,
        },
      }),
    );
    expect(again).toMatchObject({
      status: "review_required",
      caseRef: (first as { caseRef: string }).caseRef,
    });
    const after = await observeConfirmation(admin, [order]);
    expect(after.cases).toEqual(before.cases);
    expect(after.orders).toEqual(before.orders);
    expect(rowOf(after.receipts, "event_id", receipt.stripeEventId)).toMatchObject({
      state: "REVIEW_REQUIRED",
    });
  });

  it("TC-REL-REC-021-001 after the Case is resolved, the next occurrence is a new Case with epoch-2", async () => {
    const { order, result } = await runReview({
      name: "epoch",
      condition: "OFFERING_COUNTER_INSUFFICIENT",
      arrange: emptyCounter,
    });
    expect(await resolveCasesOf(admin, order.id)).toBe(1);
    const second = await confirm(confirmInput(order));
    expect(second).toMatchObject({ status: "review_required" });
    const after = await observeConfirmation(admin, [order]);
    expect(after.cases.map((row) => row.dedupe_key)).toEqual([
      confirmationCaseKey(order.ref, 1),
      confirmationCaseKey(order.ref, 2),
    ]);
    expect((second as { caseRef: string }).caseRef).not.toBe(
      (result as { caseRef: string }).caseRef,
    );
  });
});

describe("TC-REL-PAY-017-008 a Receipt that is no longer the handed-over version rolls the whole transaction back (SPEC-110 section 32 step 16, DB-PAY-005, REL-WHK-004, REL-PAY-017)", () => {
  async function expectSuperseded(order: ConfirmationOrder, receipt: ReceiptRefLike) {
    const before = await observeConfirmation(admin, [order]);
    expect(await confirm(confirmInput(order, { receipt }))).toEqual({
      status: "receipt_superseded",
    });
    expect(await observeConfirmation(admin, [order])).toEqual(before);
  }

  it("TC-REL-PAY-017-008 confirmation path: updated_at moved by a takeover leaves no effect", async () => {
    const order = await seedConfirmationOrder(admin);
    const receipt = await seedReceipt(admin, order.sessionId);
    await supersedeReceipt(admin, receipt.stripeEventId);
    await expectSuperseded(order, receipt);
  });

  it("TC-REL-PAY-017-008 confirmation path: another processing_state than the expected one leaves no effect", async () => {
    const order = await seedConfirmationOrder(admin);
    const receipt = await seedReceipt(admin, order.sessionId);
    await expectSuperseded(order, { ...receipt, expectedState: "FAILED_RETRYABLE" });
  });

  it("TC-REL-PAY-017-008 Review path: neither the Order state nor a Case remains", async () => {
    const order = await seedConfirmationOrder(admin);
    await emptyCounter(order);
    const receipt = await seedReceipt(admin, order.sessionId);
    await supersedeReceipt(admin, receipt.stripeEventId);
    await expectSuperseded(order, receipt);
  });
});

// ---- DB-TIM-004 --------------------------------------------------------------------------------------

describe("TC-DB-TIM-004-003 the Offering counter update of a confirmation moves updated_at past its old value even at millisecond precision (DB-TIM-004)", () => {
  it("TC-DB-TIM-004-003 an Offering already updated later than the transaction time advances to its old millisecond + 1 ms", async () => {
    const order = await seedConfirmationOrder(admin);
    const offeringId = P(order.entry, 0).offering.id;
    await sql(
      `UPDATE app.entry_ticket_offerings
          SET updated_at = date_trunc('milliseconds', now() + interval '1 hour') + interval '500 microseconds'
        WHERE id = $1::bigint`,
      [offeringId],
    );
    const before = (
      await sql(
        `SELECT (date_trunc('milliseconds', updated_at) + interval '1 millisecond')::text AS next
           FROM app.entry_ticket_offerings WHERE id = $1::bigint`,
        [offeringId],
      )
    ).rows[0].next as string;
    expect(await confirm(confirmInput(order))).toMatchObject({ status: "confirmed" });
    const after = (
      await sql(
        "SELECT updated_at::text AS t FROM app.entry_ticket_offerings WHERE id = $1::bigint",
        [offeringId],
      )
    ).rows[0].t as string;
    expect(after).toBe(before);
  });
});

// ---- rollback in the middle ---------------------------------------------------------------------------

describe("TC-INV-010-07-001 CONFIRMATION_MID_TXN_ROLLBACK a failure at any write of the confirmation leaves nothing (FP.BUSINESS_CONFIRMATION.MID_TRANSACTION, DI-030-013, PAY-CFM-004, REL-PAY-009, DB-TXN-002)", () => {
  const points: readonly MidTransactionPoint[] = [
    "SECOND_TICKET_INSERT",
    "NOTIFICATION_INSERT",
    "RECEIPT_UPDATE",
    "BINDING_UPDATE",
    "ORDER_CONFIRM_UPDATE",
  ];
  for (const point of points)
    it(`TC-INV-010-07-001 fault at ${point}: the call throws and Order, Allocations, counters, Tickets, Binding, Notification Request and Receipt are as before`, async () => {
      const order = await seedConfirmationOrder(admin, { quantities: [2, 1] });
      const receipt = await seedReceipt(admin, order.sessionId);
      const input = confirmInput(order, { receipt });
      const before = await observeConfirmation(admin, [order]);
      let fault: ConfirmationFault | undefined;
      try {
        fault = await installMidTransactionFault(admin, point);
        const error = await thrown(confirm(input));
        expect(error.code).toBe("P0001");
        expect(await fault.fired(), "the fault was reached").toBe(1);
      } finally {
        await fault?.remove();
      }
      expect(await observeConfirmation(admin, [order])).toEqual(before);
      // The same input then confirms: nothing was half-written.
      expect(await confirm(input)).toMatchObject({ status: "confirmed", ticketCount: 3 });
    });
});

describe("TC-REL-PAY-009-001 a Notification Request of the same Business Cause with other content stops the confirmation (SPEC-120 section 8.3, plan Q8)", () => {
  it("TC-REL-PAY-009-001 the call throws and Order, Allocations, counters, Tickets, Binding and Receipt are as before; the existing request is unchanged", async () => {
    const order = await seedConfirmationOrder(admin);
    const renderContext = {
      event_name: "synthetic-other-event",
      order_ref: order.ref,
      confirmed_at: "2026-01-01T00:00:00.000Z",
      total: { amount: "1", currency: "JPY" },
      entry_items: [{ offering_name: "synthetic-other", quantity: 1 }],
    };
    await sql(
      `INSERT INTO app.notification_requests(business_cause_key, notification_type, recipient_profile_id,
                                             source_order_id, state, render_context)
       VALUES ($1::uuid, 'ENTRY_PURCHASE_CONFIRMED', $2::bigint, $3::bigint, 'PENDING', $4::jsonb)`,
      [
        notificationBusinessCauseKey({
          notificationType: "ENTRY_PURCHASE_CONFIRMED",
          recipientProfileId: BigInt(order.profile.id),
          sourceOrderId: BigInt(order.id),
          sourceReservationId: null,
          renderContext,
        } as Parameters<typeof notificationBusinessCauseKey>[0]),
        order.profile.id,
        order.id,
        JSON.stringify(renderContext),
      ],
    );
    const receipt = await seedReceipt(admin, order.sessionId);
    const before = await observeConfirmation(admin, [order]);
    await thrown(confirm(confirmInput(order, { receipt })));
    expect(await observeConfirmation(admin, [order])).toEqual(before);
  });
});

describe("TC-REL-PAY-010-001 a transient failure after the counter moved retries the whole callback and moves it once (REL-PAY-010, REL-DB-001, DB-TXN-001)", () => {
  it("TC-REL-PAY-010-001 40001 once: confirmed, one set of Tickets, one request, the counter lowered once", async () => {
    const order = await seedConfirmationOrder(admin);
    const input = confirmInput(order, { receipt: await seedReceipt(admin, order.sessionId) });
    const before = await observeConfirmation(admin, [order]);
    const fault = await installSerializationFailureAfterCounterOnce(admin);
    try {
      const t0 = await dbNow(admin);
      expect(await confirm(input)).toMatchObject({ status: "confirmed", ticketCount: 2 });
      expect(await fault.raised()).toBe(1);
      await expectConfirmed(order, before, await observeConfirmation(admin, [order]), input, {
        t0,
        t1: await dbNow(admin),
      });
    } finally {
      await fault.remove();
    }
  });
});

describe("TC-REL-PAY-010-002 a database that cannot be reached is a finite result, not a throw (REL-DB-009, plan section 3.6)", () => {
  it("TC-REL-PAY-010-002 unavailable", async () => {
    const port = await new Promise<number>((resolve) => {
      const server = createServer();
      server.listen(0, "127.0.0.1", () => {
        const { port } = server.address() as AddressInfo;
        server.close(() => resolve(port));
      });
    });
    const closed = new Pool({
      connectionString: `postgres://app_api_runtime@127.0.0.1:${port}/none`,
      ssl: false,
      max: 1,
      connectionTimeoutMillis: 1000,
    });
    closed.on("error", () => undefined);
    try {
      const order = await seedConfirmationOrder(admin);
      expect(await confirm(confirmInput(order), closed)).toEqual({ status: "unavailable" });
    } finally {
      await closed.end();
    }
  });
});

// ---- commit acknowledgement loss -----------------------------------------------------------------------

describe("TC-INV-010-07-002 COMMIT_ACK_LOSS_RECONCILES a lost COMMIT answer is commit_unknown and the same call converges (FP.DB.AFTER_COMMIT_SENT_BEFORE_ACK, PAY-CFM-005, REL-DB-006)", () => {
  async function throughProxy(mode: "drop_ack" | "drop_request") {
    const target = new URL(url as string);
    target.username = "app_api_runtime";
    target.password = "";
    const proxy = await startCommitAcknowledgementDropProxy(target, { mode });
    const lossy = new Pool({ connectionString: proxy.url, ssl: false, max: 1 });
    lossy.on("error", () => undefined);
    return { proxy, lossy };
  }

  for (const mode of ["drop_ack", "drop_request"] as const)
    it(`TC-INV-010-07-002 ${mode}: ${mode === "drop_ack" ? "committed, the retry is already_confirmed" : "not committed, the retry confirms"}`, async () => {
      const order = await seedConfirmationOrder(admin);
      const input = confirmInput(order);
      const before = await observeConfirmation(admin, [order]);
      const t0 = await dbNow(admin);
      const { proxy, lossy } = await throughProxy(mode);
      try {
        expect(await confirm(input, lossy)).toEqual({ status: "commit_unknown" });
        expect(proxy.didDrop()).toBe(true);
      } finally {
        await lossy.end();
        await proxy.close();
      }
      if (mode === "drop_ack") {
        const committed = await observeConfirmation(admin, [order]);
        await expectConfirmed(order, before, committed, input, { t0, t1: await dbNow(admin) });
        expect(await confirm(input)).toEqual({ status: "already_confirmed", orderRef: order.ref });
        expect(await observeConfirmation(admin, [order])).toEqual(committed);
      } else {
        expect(await observeConfirmation(admin, [order])).toEqual(before);
        expect(await confirm(input)).toMatchObject({ status: "confirmed" });
      }
    });
});

// ---- input check ---------------------------------------------------------------------------------------

describe("TC-PAY-CFM-015-001 malformed input is refused before the database is touched, with a RangeError that names no value (PAY-CFM-015, SPEC-190 DEV-AI-002, SEC-PII-007)", () => {
  const marker = "synthetic-marker-value";
  const base: ConfirmInputLike = {
    checkoutSessionId: "cs_test_synthetic4b0001",
    payment: {
      paymentIntentId: "pi_test_synthetic4b0001",
      chargeId: "ch_test_synthetic4b0001",
      chargeCreatedAt: new Date("2026-01-02T03:04:05.000Z"),
      receiptUrl: "https://receipt.example.com/r/1",
    },
    receipt: {
      stripeEventId: "evt_test_synthetic4b0001",
      expectedState: "RECEIVED",
      expectedUpdatedAt: "2026-01-02T03:04:05.000000Z",
    },
  };
  const payment = (change: Record<string, unknown>) =>
    ({ ...base, payment: { ...base.payment, ...change } }) as unknown;
  const receipt = (change: Record<string, unknown>) =>
    ({ ...base, receipt: { ...base.receipt, ...change } }) as unknown;
  const defects: readonly [string, unknown][] = [
    ["a Session ID without cs_", { ...base, checkoutSessionId: `pi_${marker}` }],
    ["an over-long Session ID", { ...base, checkoutSessionId: `cs_${"a".repeat(300)}` }],
    ["a PaymentIntent ID without pi_", payment({ paymentIntentId: `in_${marker}` })],
    ["an over-long PaymentIntent ID", payment({ paymentIntentId: `pi_${"a".repeat(300)}` })],
    ["a Charge ID without ch_", payment({ chargeId: `cus_${marker}` })],
    ["an invalid chargeCreatedAt", payment({ chargeCreatedAt: new Date(Number.NaN) })],
    ["a chargeCreatedAt that is a string", payment({ chargeCreatedAt: "2026-01-02T03:04:05Z" })],
    ["a receiptUrl that is a number", payment({ receiptUrl: 123456789 })],
    ["no payment", { checkoutSessionId: base.checkoutSessionId, receipt: null }],
    ["no receipt field", { checkoutSessionId: base.checkoutSessionId, payment: base.payment }],
    ["a Receipt state PROCESSED", receipt({ expectedState: "PROCESSED" })],
    ["a malformed Event ID", receipt({ stripeEventId: `x_${marker}` })],
    ["a malformed Receipt version", receipt({ expectedUpdatedAt: marker })],
  ];
  for (const [name, input] of defects)
    it(`TC-PAY-CFM-015-001 ${name}`, async () => {
      const fake = createFakePool();
      const error = await confirm(input as ConfirmInputLike, fake.pool).then(
        () => undefined,
        (reason: unknown) => reason as Error,
      );
      expect(error).toBeInstanceOf(RangeError);
      expect(String(error?.message)).not.toContain(marker);
      expect(String(error?.message)).not.toContain("123456789");
      expect(fake.connectAttempts(), "no connection is taken").toBe(0);
    });
});
