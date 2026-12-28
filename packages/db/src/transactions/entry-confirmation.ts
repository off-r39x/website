// SPEC-110 section 32 steps 15-16 and section 32.1, SPEC-100 section 48 (Entry Business Confirmation) and DB-PAY-008,
// SPEC-070 section 21-22 (PAY-CFM-001..007, PAY-CFM-015, PAY-WHK-017), SPEC-150 REL-PAY-017 / REL-REC-021, SPEC-120
// section 8.1: the one transaction that confirms an Entry purchase from a verified Stripe payment success. It commits,
// together or not at all, the HELD -> COMMITTED Allocations, the Offering counters, the Tickets (ordinal 1..N per
// Item), the Order CONFIRMED, the Payment Binding's success Payment correlation, the Order Confirmation request and, on
// the Webhook path, the Receipt result. Database work only: no Stripe, ZeptoMail or Neon Auth call is made here
// (DB-TXN-003, DEV-DB-010). The caller (PR-L1-4c Webhook, PR-L1-4d reconciliation, API-ADM-REC-004) fetched the
// Session, its PaymentIntent and the latest Charge from Stripe just before and calls only when both succeeded
// (plan 20261226-l1-4b-confirm-entry-purchase v2 section 3.9).
//
// Lock order (SPEC-100 section 47-48): Order -> every Entry Allocation (ID ascending) -> every Offering (ID ascending).
// The Payment Binding is read and written under the Order lock (DB-PAY-008). After every lock and before any change,
// the REL-PAY-017 preconditions are checked; the first that does not hold (table order) makes the Order
// REVIEW_REQUIRED, opens or converges on the REL-REC-021 Case and, on the Webhook path, makes the Receipt
// REVIEW_REQUIRED, and nothing else changes. A unique violation of the Binding UPDATE after that check (23505: another
// Binding took the same PaymentIntent or Charge in between) is a consistency failure (REL-DB-002): the whole
// transaction is rolled back, no Case is opened and `payment_reference_race` is returned. The Receipt result of SPEC-110
// section 32 step 16 updates no row: everything goes back to the savepoint taken first and `receipt_superseded` is
// returned (REL-WHK-004).
//
// The Offering UPDATE moves updated_at by SPEC-100 DB-TIM-004 (entry_ticket_offerings is one of its tables); the other
// tables keep DB-TIM-003. Every input is checked before the database is touched, and a rejection names no value.

import type {
  ConfirmEntryPurchaseInput,
  ConfirmEntryPurchaseResult,
  EntryConfirmationRefusal,
} from "@off-r39x/application/entry-confirmation";
import type { NotificationEnqueueInput } from "@off-r39x/application/notification";
import type {
  OrderId,
  PaymentBindingId,
  PaymentConfirmationCondition,
} from "@off-r39x/application/review-case";
import type { Pool, PoolClient } from "pg";
import { openPaymentConfirmationCase } from "../consistency-review-cases.ts";
import { isDatabaseTemporaryFailure } from "../errors.ts";
import { enqueueNotificationRequest } from "../notification-requests.ts";
import { transaction } from "../transaction.ts";
import { advanceUpdatedAtSql } from "../updated-at.ts";

export type {
  ConfirmEntryPurchaseInput,
  ConfirmEntryPurchaseResult,
  EntryConfirmationRefusal,
} from "@off-r39x/application/entry-confirmation";

const QUERY_NAME = "orders.confirm_entry_purchase";
const SAVEPOINT = "entry_confirmation";
const ENTRY_PURPOSE = "ENTRY_TICKET_PURCHASE";
const REASON = "PAY_CONFIRMATION_INCONSISTENT";
const SESSION_ID = /^cs_[A-Za-z0-9_]{1,250}$/;
const PAYMENT_INTENT_ID = /^pi_[A-Za-z0-9_]{1,250}$/;
const CHARGE_ID = /^ch_[A-Za-z0-9_]{1,250}$/;
const EVENT_ID = /^evt_[A-Za-z0-9_]{1,250}$/;
const RECEIPT_VERSION = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const RECEIPT_URL_MAX = 2048;
/** DB-PAY-002: the unique constraints the Binding UPDATE can hit after the REL-PAY-017 read. */
const REFERENCE_CONSTRAINTS: readonly string[] = [
  "uq_payment_bindings_stripe_payment_intent_id",
  "uq_payment_bindings_stripe_charge_id",
];
const TERMINAL: readonly string[] = ["PAYMENT_FAILED", "CANCELED", "EXPIRED"];
const WIRE_MS = (column: string) =>
  `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

/**
 * REL-PAY-017 / DB-PAY-008: true for the 23505 of the Binding correlation UPDATE (another Binding took the same
 * PaymentIntent or Charge after the precondition read). The driver's own error is rethrown out of the transaction, so
 * transaction() rolls everything back and logs it with its SQLSTATE (not as a temporary failure); a caller of
 * `confirmEntryPurchaseOnTransaction` tells it apart with this and rolls its whole transaction back.
 */
export function isPaymentReferenceRace(error: unknown): boolean {
  const failure = error as { code?: unknown; constraint?: unknown } | null;
  return (
    typeof failure === "object" &&
    failure !== null &&
    failure.code === "23505" &&
    typeof failure.constraint === "string" &&
    REFERENCE_CONSTRAINTS.includes(failure.constraint)
  );
}

// ---- input check (before the database is touched; a failure is a caller defect, SPEC-190 DEV-AI-002) ----

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function requireExactKeys(value: unknown, keys: readonly string[], field: string): void {
  if (!isRecord(value)) throw new RangeError(`${field} must be an object`);
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index]))
    throw new RangeError(`${field} has an unexpected or missing field`);
}

function requireMatch(value: unknown, pattern: RegExp, field: string): void {
  if (typeof value !== "string" || !pattern.test(value))
    throw new RangeError(`${field} has an invalid form`);
}

function checkInput(input: unknown): ConfirmEntryPurchaseInput {
  requireExactKeys(input, ["checkoutSessionId", "payment", "receipt"], "input");
  const value = input as ConfirmEntryPurchaseInput;
  requireMatch(value.checkoutSessionId, SESSION_ID, "checkoutSessionId");
  requireExactKeys(
    value.payment,
    ["paymentIntentId", "chargeId", "chargeCreatedAt", "receiptUrl"],
    "payment",
  );
  requireMatch(value.payment.paymentIntentId, PAYMENT_INTENT_ID, "paymentIntentId");
  requireMatch(value.payment.chargeId, CHARGE_ID, "chargeId");
  const created = value.payment.chargeCreatedAt;
  if (!(created instanceof Date) || !Number.isFinite(created.getTime()))
    throw new RangeError("chargeCreatedAt must be a finite Date");
  const url = value.payment.receiptUrl;
  if (url !== null && (typeof url !== "string" || url.length < 1 || url.length > RECEIPT_URL_MAX))
    throw new RangeError("receiptUrl must be a non-empty string or null");
  if (value.receipt !== null) {
    requireExactKeys(
      value.receipt,
      ["stripeEventId", "expectedState", "expectedUpdatedAt"],
      "receipt",
    );
    requireMatch(value.receipt.stripeEventId, EVENT_ID, "stripeEventId");
    if (
      value.receipt.expectedState !== "RECEIVED" &&
      value.receipt.expectedState !== "FAILED_RETRYABLE"
    )
      throw new RangeError("expectedState is not RECEIVED or FAILED_RETRYABLE");
    requireMatch(value.receipt.expectedUpdatedAt, RECEIPT_VERSION, "expectedUpdatedAt");
  }
  return value;
}

// ---- rows (bigint columns are read as text, DEV-DB-006) ----

type BindingRow = {
  id: string;
  order_id: string;
  is_active: boolean;
  amount_total: string;
  currency: string;
  payment_intent: string | null;
  charge: string | null;
};
type OrderRow = {
  id: string;
  ref: string;
  purpose: string;
  state: string;
  customer: string;
  currency: string;
  total: string;
};
type ItemRow = {
  id: string;
  line_no: number;
  quantity: number;
  line_total: string;
  name: string;
  offering: string | null;
};
type AllocationRow = {
  id: string;
  item: string;
  offering: string;
  quantity: number;
  state: string;
};
type OfferingRow = { id: string; held: number; event_name: string };

const BINDING_COLUMNS = `b.id::text AS id, b.order_id::text AS order_id, b.is_active, b.amount_total::text AS amount_total,
  b.currency, b.stripe_payment_intent_id AS payment_intent, b.stripe_charge_id AS charge`;

/** The first REL-PAY-017 precondition (table order) that does not hold, or null. */
async function firstBrokenPrecondition(
  client: PoolClient,
  input: ConfirmEntryPurchaseInput,
  order: OrderRow,
  binding: BindingRow,
  items: readonly ItemRow[],
  allocations: readonly AllocationRow[],
  offerings: readonly OfferingRow[],
): Promise<PaymentConfirmationCondition | null> {
  if (order.purpose !== ENTRY_PURPOSE) return "ORDER_PURPOSE_MISMATCH";
  const itemTotal = items.reduce((sum, item) => sum + BigInt(item.line_total), 0n);
  if (itemTotal !== BigInt(order.total)) return "ORDER_TOTAL_MISMATCH";
  if (BigInt(binding.amount_total) !== BigInt(order.total) || binding.currency !== order.currency)
    return "BINDING_AMOUNT_MISMATCH";
  const entryItems = items.filter((item) => item.offering !== null);
  if (entryItems.length === 0) return "ALLOCATION_NOT_HELD";
  for (const item of entryItems) {
    const own = allocations.filter((allocation) => allocation.item === item.id);
    if (
      own.length !== 1 ||
      own[0]?.state !== "HELD" ||
      own[0]?.quantity !== item.quantity ||
      own[0]?.offering !== item.offering
    )
      return "ALLOCATION_NOT_HELD";
  }
  const heldByOffering = new Map<string, number>();
  for (const allocation of allocations)
    if (allocation.state === "HELD")
      heldByOffering.set(
        allocation.offering,
        (heldByOffering.get(allocation.offering) ?? 0) + allocation.quantity,
      );
  for (const [offering, quantity] of heldByOffering) {
    const row = offerings.find((candidate) => candidate.id === offering);
    if (row === undefined || row.held < quantity) return "OFFERING_COUNTER_INSUFFICIENT";
  }
  // DB-PAY-008 / DB-PAY-002: this Binding holds no other identifiers, and no other Binding holds these.
  const { paymentIntentId, chargeId } = input.payment;
  if (
    (binding.payment_intent !== null && binding.payment_intent !== paymentIntentId) ||
    (binding.charge !== null && binding.charge !== chargeId)
  )
    return "PAYMENT_REFERENCE_CONFLICT";
  const elsewhere = await client.query(
    `SELECT 1 FROM app.payment_bindings b
      WHERE (b.stripe_payment_intent_id = $1 OR b.stripe_charge_id = $2) AND b.id <> $3::bigint LIMIT 1`,
    [paymentIntentId, chargeId, binding.id],
  );
  if (elsewhere.rows.length > 0) return "PAYMENT_REFERENCE_CONFLICT";
  return null;
}

type TransactionResult = Exclude<
  ConfirmEntryPurchaseResult,
  { status: "commit_unknown" | "unavailable" }
>;

/**
 * The confirmation on the caller's transaction, for a caller that has to put its own statement first in the same
 * transaction (API-ADM-REC-004 inserts its Transport Idempotency record before any business row lock, SPEC-100
 * DB-IDM-002); `createEntryConfirmationRepository` is the entry point of every other caller. The input is checked as the
 * repository checks it, and it must have no Receipt (only the Webhook path has one, and it uses the repository), so
 * `receipt_superseded` never happens here. A 23505 of the Binding correlation is rethrown as the driver's error
 * (`isPaymentReferenceRace`): the caller must roll its whole transaction back (REL-PAY-017).
 */
export async function confirmEntryPurchaseOnTransaction(
  client: PoolClient,
  rawInput: ConfirmEntryPurchaseInput,
): Promise<TransactionResult> {
  const input = checkInput(rawInput);
  if (input.receipt !== null)
    throw new RangeError("receipt must be null on the caller's transaction");
  return confirmOnTransaction(client, input);
}

async function confirmOnTransaction(
  client: PoolClient,
  input: ConfirmEntryPurchaseInput,
): Promise<TransactionResult> {
  const run = async <Row extends object>(text: string, values: unknown[]): Promise<Row[]> =>
    (await client.query<Row>(text, values)).rows;
  const superseded = async () => {
    await client.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`);
    return { status: "receipt_superseded" } as const;
  };
  const refuse = (reason: EntryConfirmationRefusal) =>
    ({ status: "not_confirmable", reason }) as const;
  // SPEC-110 section 32 step 16: the conditional Receipt result, with its other columns in the same statement.
  const finishReceipt = async (state: "PROCESSED" | "REVIEW_REQUIRED"): Promise<boolean> => {
    const receipt = input.receipt;
    if (receipt === null) return true;
    const updated = await client.query(
      `UPDATE app.webhook_receipts
          SET processing_state = $4,
              processed_at = CASE WHEN $4 = 'PROCESSED' THEN transaction_timestamp() END,
              last_error_code = NULL, updated_at = transaction_timestamp()
        WHERE stripe_event_id = $1 AND processing_state = $2 AND updated_at = $3::timestamptz`,
      [receipt.stripeEventId, receipt.expectedState, receipt.expectedUpdatedAt, state],
    );
    return updated.rowCount === 1;
  };

  await client.query(`SAVEPOINT ${SAVEPOINT}`);

  // 1. The Order of the Session's Binding (read without a lock), then the Order row lock, then the Binding again
  //    under it (DB-PAY-008: the Binding changes only under the Order lock).
  const found = (
    await run<{ order_id: string }>(
      `SELECT b.order_id::text AS order_id FROM app.payment_bindings b WHERE b.stripe_checkout_session_id = $1`,
      [input.checkoutSessionId],
    )
  )[0];
  if (found === undefined) return refuse("BINDING_NOT_ACTIVE");
  const order = (
    await run<OrderRow>(
      `SELECT o.id::text AS id, o.public_ref::text AS ref, o.purpose, o.state,
              o.customer_profile_id::text AS customer, o.currency, o.total_amount::text AS total
         FROM app.orders o WHERE o.id = $1::bigint FOR UPDATE`,
      [found.order_id],
    )
  )[0];
  if (order === undefined) throw new Error("The Order of a Payment Binding vanished");
  const binding = (
    await run<BindingRow>(
      `SELECT ${BINDING_COLUMNS} FROM app.payment_bindings b WHERE b.stripe_checkout_session_id = $1`,
      [input.checkoutSessionId],
    )
  )[0];
  if (binding === undefined || binding.order_id !== order.id)
    throw new Error("A Payment Binding moved between Orders");

  // 2. States that are never checked (REL-PAY-017). An inactive Binding first, whatever the Order state (plan section
  //    3.3): it is not the Binding the Order is confirmed on, so a CONFIRMED Order must not swallow its success as a
  //    retry of the same Business Cause (PAY-CFM-005 is the same cause only). Then CONFIRMED (PAY-CFM-005, only the
  //    Receipt), terminal and PREPARED (no change, no Case).
  if (!binding.is_active) return refuse("BINDING_NOT_ACTIVE");
  if (order.state === "CONFIRMED") {
    if (!(await finishReceipt("PROCESSED"))) return superseded();
    return { status: "already_confirmed", orderRef: order.ref };
  }
  if (TERMINAL.includes(order.state)) return refuse("ORDER_TERMINAL");
  if (order.state === "PREPARED") return refuse("ORDER_PREPARED");
  if (order.state !== "AWAITING_PAYMENT" && order.state !== "REVIEW_REQUIRED")
    throw new Error("Order state cannot be confirmed here");

  // 3. Every Entry Allocation (ID ascending), the Items, then every Offering they name (ID ascending).
  const allocations = await run<AllocationRow>(
    `SELECT e.id::text AS id, e.order_item_id::text AS item, e.offering_id::text AS offering, e.quantity, e.state
       FROM app.entry_sales_allocations e WHERE e.order_id = $1::bigint ORDER BY e.id FOR UPDATE`,
    [order.id],
  );
  const items = await run<ItemRow>(
    `SELECT i.id::text AS id, i.line_no, i.quantity, i.line_total_amount::text AS line_total,
            i.item_name_snapshot AS name, i.entry_offering_id::text AS offering
       FROM app.order_items i WHERE i.order_id = $1::bigint ORDER BY i.line_no`,
    [order.id],
  );
  const offeringIds = [
    ...new Set([
      ...allocations.map((allocation) => allocation.offering),
      ...items.flatMap((item) => (item.offering === null ? [] : [item.offering])),
    ]),
  ].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0));
  const offerings =
    offeringIds.length === 0
      ? []
      : await run<OfferingRow>(
          `SELECT o.id::text AS id, o.held_quantity AS held, ev.name AS event_name
             FROM app.entry_ticket_offerings o JOIN app.events ev ON ev.id = o.event_id
            WHERE o.id = ANY($1::bigint[]) ORDER BY o.id FOR UPDATE OF o`,
          [offeringIds],
        );
  if (offerings.length !== offeringIds.length) throw new Error("Offering vanished");

  // 4. REL-PAY-017, before any change.
  const condition = await firstBrokenPrecondition(
    client,
    input,
    order,
    binding,
    items,
    allocations,
    offerings,
  );
  if (condition !== null) {
    // REL-REC-021: <n> = resolved Cases of the same reason and Order + 1, counted under the Order lock.
    const resolved = (
      await run<{ resolved: number }>(
        `SELECT count(*)::int AS resolved FROM app.consistency_review_cases
          WHERE order_id = $1::bigint AND reason_code = $2 AND resolved_at IS NOT NULL`,
        [order.id, REASON],
      )
    )[0];
    const epoch = (resolved?.resolved ?? 0) + 1;
    if (order.state === "AWAITING_PAYMENT") {
      const moved = await client.query(
        `UPDATE app.orders SET state = 'REVIEW_REQUIRED', updated_at = transaction_timestamp()
          WHERE id = $1::bigint AND state = 'AWAITING_PAYMENT'`,
        [order.id],
      );
      if (moved.rowCount !== 1) throw new Error("Order REVIEW_REQUIRED UPDATE mismatch");
    }
    const opened = await openPaymentConfirmationCase(client, {
      orderId: BigInt(order.id) as OrderId,
      paymentBindingId: BigInt(binding.id) as PaymentBindingId,
      orderRef: order.ref,
      epoch,
      condition,
    });
    if (!(await finishReceipt("REVIEW_REQUIRED"))) return superseded();
    return {
      status: "review_required",
      orderRef: order.ref,
      caseRef: opened.caseRef,
      caseStatus: opened.status,
      epoch,
      condition,
    };
  }

  // 5. HELD -> COMMITTED, only the rows just locked (DB-ENT-001), then each Offering once (DB-ENT-002, DB-TIM-004).
  const held = allocations.filter((allocation) => allocation.state === "HELD");
  const committed = await client.query(
    `UPDATE app.entry_sales_allocations SET state = 'COMMITTED', committed_at = transaction_timestamp()
      WHERE id = ANY($1::bigint[]) AND state = 'HELD'`,
    [held.map((allocation) => allocation.id)],
  );
  if (committed.rowCount !== held.length) throw new Error("Allocation commit count mismatch");
  const totals = new Map<string, number>();
  for (const allocation of held)
    totals.set(allocation.offering, (totals.get(allocation.offering) ?? 0) + allocation.quantity);
  const counterIds = offeringIds.filter((id) => totals.has(id));
  const counted = await client.query(
    `UPDATE app.entry_ticket_offerings o
        SET held_quantity = o.held_quantity - v.qty, committed_quantity = o.committed_quantity + v.qty,
            updated_at = ${advanceUpdatedAtSql("o.updated_at")}
       FROM unnest($1::bigint[], $2::int[]) AS v(id, qty) WHERE o.id = v.id`,
    [counterIds, counterIds.map((id) => totals.get(id) ?? 0)],
  );
  if (counted.rowCount !== counterIds.length) throw new Error("Counter update count mismatch");

  // 6. One VALID Ticket per ordinal 1..N of each Entry Item, owned by the Order Customer (DB-TQR-001, TQR-TKT-001..004).
  //    valid_from / valid_until stay NULL (plan Q5).
  const entryItems = items.filter((item) => item.offering !== null);
  const ticketCount = entryItems.reduce((sum, item) => sum + item.quantity, 0);
  const issued = await client.query(
    `INSERT INTO app.entry_tickets (order_id, order_item_id, order_purpose, owner_profile_id, issuance_ordinal, state)
     SELECT $1::bigint, v.item, $2, $3::bigint, g.ordinal, 'VALID'
       FROM unnest($4::bigint[], $5::int[]) AS v(item, qty)
       CROSS JOIN LATERAL generate_series(1, v.qty) AS g(ordinal)`,
    [
      order.id,
      order.purpose,
      order.customer,
      entryItems.map((item) => item.id),
      entryItems.map((item) => item.quantity),
    ],
  );
  if (issued.rowCount !== ticketCount) throw new Error("Ticket issuance count mismatch");

  // 7. The Order (PAY-CFM-001..005), then 7a. the Binding's success Payment correlation (PAY-CFM-015, DB-PAY-008).
  const confirmed = (
    await run<{ confirmed_at: string }>(
      `UPDATE app.orders o SET state = 'CONFIRMED', confirmed_at = transaction_timestamp(),
              updated_at = transaction_timestamp()
        WHERE o.id = $1::bigint AND o.state IN ('AWAITING_PAYMENT', 'REVIEW_REQUIRED')
        RETURNING ${WIRE_MS("o.confirmed_at")} AS confirmed_at`,
      [order.id],
    )
  )[0];
  if (confirmed === undefined) throw new Error("Order CONFIRMED UPDATE mismatch");
  // A 23505 here (isPaymentReferenceRace) leaves as the driver's error: the whole transaction is rolled back, and
  // transaction() never retries a constraint SQLSTATE (REL-DB-002).
  const correlated = await client.query(
    `UPDATE app.payment_bindings
        SET stripe_payment_intent_id = $2, stripe_charge_id = $3, payment_completed_at = $4::timestamptz,
            stripe_receipt_url = $5
      WHERE id = $1::bigint`,
    [
      binding.id,
      input.payment.paymentIntentId,
      input.payment.chargeId,
      input.payment.chargeCreatedAt.toISOString(),
      input.payment.receiptUrl,
    ],
  );
  if (correlated.rowCount !== 1) throw new Error("Payment Binding UPDATE mismatch");

  // 8. The Order Confirmation request (SPEC-120 section 8.1, section 10). A conflict (another content under the same
  //    Business Cause) aborts the confirmation (plan Q8).
  const eventNames = [...new Set(offerings.map((offering) => offering.event_name))];
  const eventName = eventNames[0];
  if (eventNames.length !== 1 || eventName === undefined)
    throw new Error("An Entry Order spans other than one Event");
  const notice = await enqueueNotificationRequest(client, {
    notificationType: "ENTRY_PURCHASE_CONFIRMED",
    recipientProfileId: BigInt(order.customer) as NotificationEnqueueInput["recipientProfileId"],
    sourceOrderId: BigInt(order.id) as OrderId,
    sourceReservationId: null,
    renderContext: {
      event_name: eventName,
      order_ref: order.ref,
      confirmed_at: confirmed.confirmed_at,
      total: { amount: order.total, currency: order.currency },
      entry_items: entryItems.map((item) => ({
        offering_name: item.name,
        quantity: item.quantity,
      })),
    },
  });
  if (notice.status === "conflict")
    throw new Error("Order Confirmation request conflicts with an existing Business Cause");

  // 9. SPEC-110 section 32 step 16.
  if (!(await finishReceipt("PROCESSED"))) return superseded();
  return { status: "confirmed", orderRef: order.ref, ticketCount };
}

export function createEntryConfirmationRepository(pool: Pool) {
  return {
    /**
     * Confirms an Entry purchase in one transaction (SPEC-110 section 32.1). `commit_unknown` is a lost COMMIT answer
     * (call again with the same input: `already_confirmed` follows when it did commit); `unavailable` a temporary
     * database failure; `payment_reference_race` a rolled-back 23505 of the Binding correlation. Malformed input
     * throws RangeError before any connection; every defect throws.
     */
    async confirmEntryPurchase(
      rawInput: ConfirmEntryPurchaseInput,
    ): Promise<ConfirmEntryPurchaseResult> {
      const input = checkInput(rawInput);
      try {
        const done = await transaction(pool, (client) => confirmOnTransaction(client, input), {
          queryName: QUERY_NAME,
        });
        return done.status === "committed" ? done.value : { status: "commit_unknown" };
      } catch (error) {
        if (isPaymentReferenceRace(error)) return { status: "payment_reference_race" };
        if (isDatabaseTemporaryFailure(error)) return { status: "unavailable" };
        throw error;
      }
    },
  };
}
