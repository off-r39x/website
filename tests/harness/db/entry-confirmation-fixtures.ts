import { randomBytes } from "node:crypto";
import type { Client } from "pg";
import { digestOf } from "./entry-purchase-fixtures.ts";
import {
  type EntryLine,
  type GoodsLine,
  type OrderStateValue,
  type Row,
  type Seeded,
  type SeededOrder,
  seedEvent,
  seedGoods,
  seedOffering,
  seedOrder,
  seedProfiles,
} from "./order-release-fixtures.ts";

// PR-L1-4b test harness for confirmEntryPurchase() (SPEC-070 PAY-CFM-*, SPEC-100 DB-PAY-008 / section 48, SPEC-110
// section 32 steps 13-16, SPEC-150 REL-PAY-017 / REL-REC-021). Orders, Bindings and Receipts are written by the setup
// identity (the administrator connection) with the existing fixtures; the function under test runs as app_api_runtime.
// Every payment value is synthetic (pi_test_..., ch_test_..., a reserved example.com URL): no real Stripe object, Secret
// or personal data. Nothing here is reachable from production code (production-no-tests). The faults are triggers of the
// test database only; their sequences are not rolled back, so a test can tell how often a fault was reached.

export {
  hex,
  runtimePool,
  type Settled,
  settle,
  untilBlocked,
  warmPool,
} from "./entry-purchase-fixtures.ts";
export {
  dbNow,
  type Row,
  resolveCasesOf,
  type Seeded,
  type SeededOrder,
  seedOffering,
  setOfferingHeld,
} from "./order-release-fixtures.ts";

// ---- inputs ---------------------------------------------------------------------------------------

export type PaymentLike = {
  paymentIntentId: string;
  chargeId: string;
  chargeCreatedAt: Date;
  receiptUrl: string | null;
};
export type ReceiptRefLike = {
  stripeEventId: string;
  expectedState: "RECEIVED" | "FAILED_RETRYABLE";
  expectedUpdatedAt: string;
};
/** The input of plan section 3.2. The types of the function under test are not imported (C1). */
export type ConfirmInputLike = {
  checkoutSessionId: string;
  payment: PaymentLike;
  receipt: ReceiptRefLike | null;
};

const token = (): string => randomBytes(12).toString("hex");

export function syntheticPayment(overrides: Partial<PaymentLike> = {}): PaymentLike {
  return {
    paymentIntentId: `pi_test_${token()}`,
    chargeId: `ch_test_${token()}`,
    chargeCreatedAt: new Date("2026-01-02T03:04:05.000Z"),
    receiptUrl: `https://receipt.example.com/r/${token()}`,
    ...overrides,
  };
}

export function confirmInput(
  order: Pick<ConfirmationOrder, "sessionId">,
  overrides: Partial<ConfirmInputLike> = {},
): ConfirmInputLike {
  return {
    checkoutSessionId: order.sessionId,
    payment: syntheticPayment(),
    receipt: null,
    ...overrides,
  };
}

// ---- Orders ----------------------------------------------------------------------------------------

export type ConfirmationOrder = SeededOrder & {
  readonly eventId: string;
  readonly eventName: string;
  readonly sessionId: string;
  readonly bindingId: string;
};

export type ConfirmationOrderSpec = {
  /** Default AWAITING_PAYMENT. */
  readonly state?: OrderStateValue;
  /** Entry quantities, one Offering each. Default [2]. Ignored when `entry` is given. */
  readonly quantities?: readonly number[];
  readonly entry?: readonly EntryLine[];
  readonly goods?: readonly GoodsLine[];
  readonly eventId?: string;
  readonly profile?: Seeded;
};

export async function eventNameOf(admin: Client, eventId: string): Promise<string> {
  return (await admin.query("SELECT name FROM app.events WHERE id = $1::bigint", [eventId])).rows[0]
    .name as string;
}

/** An Offering with room for the tests' quantities and a name of its own (the render context shows it). */
export const roomyOffering = (admin: Client, eventId: string, unitAmount = 3000, label = "a") =>
  seedOffering(admin, eventId, {
    capacity: 100,
    purchaseLimit: 50,
    unitAmount,
    name: `synthetic-entry-ticket-${label}`,
  });

/** One Order with its HELD Allocations, its counters, and an active Payment Binding (attempts ["SUCCEEDED"]). */
export async function seedConfirmationOrder(
  admin: Client,
  spec: ConfirmationOrderSpec = {},
): Promise<ConfirmationOrder> {
  const eventId = spec.eventId ?? (await seedEvent(admin));
  const profile = spec.profile ?? ((await seedProfiles(admin, 1))[0] as Seeded);
  let entry = spec.entry;
  if (entry === undefined) {
    const lines: EntryLine[] = [];
    for (const [index, quantity] of (spec.quantities ?? [2]).entries())
      lines.push({
        offering: await roomyOffering(admin, eventId, 3000 - index * 500, String(index + 1)),
        quantity,
      });
    entry = lines;
  }
  const order = await seedOrder(admin, {
    profile,
    state: spec.state ?? "AWAITING_PAYMENT",
    entry,
    ...(spec.goods ? { goods: spec.goods } : {}),
    attempts: ["SUCCEEDED"],
  });
  const binding = (
    await admin.query(
      `SELECT id::text AS id, stripe_checkout_session_id AS session FROM app.payment_bindings
        WHERE order_id = $1::bigint AND is_active`,
      [order.id],
    )
  ).rows[0] as { id: string; session: string };
  return {
    ...order,
    eventId,
    eventName: await eventNameOf(admin, eventId),
    sessionId: binding.session,
    bindingId: binding.id,
  };
}

/** A Goods line for the Purpose mismatch cases (R-6 orders: GOODS_PURCHASE or ENTRY_GOODS_PURCHASE). */
export async function goodsLine(admin: Client, eventId: string): Promise<GoodsLine> {
  return { goods: await seedGoods(admin, eventId, { capacity: 100 }), quantity: 1 };
}

// ---- Webhook Receipts ------------------------------------------------------------------------------

const VERSION_SQL = `to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** One Receipt of a synthetic Event that names the Session, with the version the intake would hand over. */
export async function seedReceipt(
  admin: Client,
  sessionId: string,
  state: "RECEIVED" | "FAILED_RETRYABLE" = "RECEIVED",
): Promise<ReceiptRefLike> {
  const eventId = `evt_test_${token()}`;
  const version = (
    await admin.query(
      `INSERT INTO app.webhook_receipts(stripe_event_id, event_type, stripe_object_id, livemode, processing_state,
                                        payload_sha256, canonical_snapshot, last_error_code)
       VALUES ($1, 'checkout.session.completed', $2, false, $3, $4, $5::jsonb, $6)
       RETURNING ${VERSION_SQL} AS version`,
      [
        eventId,
        sessionId,
        state,
        Buffer.from(digestOf(eventId)),
        JSON.stringify({ event_id: eventId }),
        state === "FAILED_RETRYABLE" ? "SYNTHETIC_RETRY" : null,
      ],
    )
  ).rows[0].version as string;
  return { stripeEventId: eventId, expectedState: state, expectedUpdatedAt: version };
}

/** Moves the Receipt's updated_at, as a takeover by another request does (SPEC-110 section 32 step 9). */
export async function supersedeReceipt(admin: Client, stripeEventId: string): Promise<void> {
  await admin.query(
    "UPDATE app.webhook_receipts SET updated_at = updated_at + interval '1 second' WHERE stripe_event_id = $1",
    [stripeEventId],
  );
}

// ---- observations (administrator connection) -------------------------------------------------------

export type ConfirmationWorld = {
  readonly orders: readonly Row[];
  readonly allocations: readonly Row[];
  readonly offerings: readonly Row[];
  readonly tickets: readonly Row[];
  readonly notifications: readonly Row[];
  readonly bindings: readonly Row[];
  readonly cases: readonly Row[];
  readonly receipts: readonly Row[];
  readonly goodsItems: readonly Row[];
  readonly goodsAllocations: readonly Row[];
  readonly inventories: readonly Row[];
};

/** Everything a confirmation could touch for these Orders, as text, so that two observations compare with toEqual. */
export async function observeConfirmation(
  admin: Client,
  orders: readonly ConfirmationOrder[],
): Promise<ConfirmationWorld> {
  const ids = orders.map((order) => order.id);
  const rows = async (text: string, values: unknown[]): Promise<Row[]> =>
    (await admin.query(text, values)).rows as Row[];
  const offeringIds = orders.flatMap((order) => order.entry.map((line) => line.offering.id));
  const goodsIds = orders.flatMap((order) => order.goods.map((line) => line.goods.id));
  const sessions = orders.map((order) => order.sessionId);
  return {
    orders: await rows(
      `SELECT id::text AS id, public_ref::text AS ref, purpose, state, currency, total_amount::text AS total,
              customer_profile_id::text AS customer, confirmed_at::text AS confirmed_at,
              terminal_at::text AS terminal_at, updated_at::text AS updated_at
         FROM app.orders WHERE id = ANY($1::bigint[]) ORDER BY app.orders.id`,
      [ids],
    ),
    allocations: await rows(
      `SELECT id::text AS id, order_id::text AS order_id, offering_id::text AS offering_id, quantity, state,
              committed_at::text AS committed_at, released_at::text AS released_at
         FROM app.entry_sales_allocations WHERE order_id = ANY($1::bigint[]) ORDER BY app.entry_sales_allocations.id`,
      [ids],
    ),
    offerings: await rows(
      `SELECT id::text AS id, held_quantity AS held, committed_quantity AS committed, updated_at::text AS updated_at
         FROM app.entry_ticket_offerings WHERE id = ANY($1::bigint[]) ORDER BY app.entry_ticket_offerings.id`,
      [offeringIds],
    ),
    tickets: await rows(
      `SELECT order_id::text AS order_id, order_item_id::text AS order_item_id, order_purpose,
              owner_profile_id::text AS owner, issuance_ordinal, state, valid_from::text AS valid_from,
              valid_until::text AS valid_until
         FROM app.entry_tickets WHERE order_id = ANY($1::bigint[])
        ORDER BY app.entry_tickets.order_item_id, app.entry_tickets.issuance_ordinal`,
      [ids],
    ),
    notifications: await rows(
      `SELECT business_cause_key::text AS cause, notification_type, recipient_profile_id::text AS recipient,
              source_order_id::text AS order_id, source_reservation_id::text AS reservation_id, state, render_context
         FROM app.notification_requests WHERE source_order_id = ANY($1::bigint[]) ORDER BY source_order_id`,
      [ids],
    ),
    bindings: await rows(
      `SELECT id::text AS id, order_id::text AS order_id, stripe_checkout_session_id AS session,
              stripe_payment_intent_id AS payment_intent_id, stripe_charge_id AS charge_id,
              (extract(epoch FROM payment_completed_at) * 1000)::float8 AS completed_ms,
              stripe_receipt_url AS receipt_url, amount_total::text AS amount_total, currency, is_active
         FROM app.payment_bindings WHERE order_id = ANY($1::bigint[]) ORDER BY app.payment_bindings.id`,
      [ids],
    ),
    cases: await rows(
      `SELECT id::text AS id, public_ref::text AS ref, dedupe_key, reason_code, order_id::text AS order_id,
              payment_binding_id::text AS payment_binding_id,
              checkout_attempt_id::text AS checkout_attempt_id, refund_record_id::text AS refund_record_id,
              entry_ticket_id::text AS entry_ticket_id, goods_order_item_id::text AS goods_order_item_id,
              auth_subject::text AS auth_subject, details, resolved_at::text AS resolved_at
         FROM app.consistency_review_cases WHERE order_id = ANY($1::bigint[]) ORDER BY app.consistency_review_cases.id`,
      [ids],
    ),
    receipts: await rows(
      `SELECT stripe_event_id AS event_id, processing_state AS state, processed_at::text AS processed_at,
              last_error_code, ${VERSION_SQL} AS version
         FROM app.webhook_receipts WHERE stripe_object_id = ANY($1::text[]) ORDER BY app.webhook_receipts.id`,
      [sessions],
    ),
    goodsItems: await rows(
      `SELECT order_item_id::text AS id, state, updated_at::text AS updated_at FROM app.goods_order_items
        WHERE order_id = ANY($1::bigint[]) ORDER BY app.goods_order_items.order_item_id`,
      [ids],
    ),
    goodsAllocations: await rows(
      `SELECT a.id::text AS id, a.state, a.quantity, a.committed_at::text AS committed_at
         FROM app.goods_sales_allocations a JOIN app.goods_order_items gi ON gi.order_item_id = a.goods_order_item_id
        WHERE gi.order_id = ANY($1::bigint[]) ORDER BY a.id`,
      [ids],
    ),
    inventories: await rows(
      `SELECT goods_id::text AS id, held_quantity AS held, committed_quantity AS committed
         FROM app.goods_inventory WHERE goods_id = ANY($1::bigint[]) ORDER BY app.goods_inventory.goods_id`,
      [goodsIds],
    ),
  };
}

/** The dedupe key of REL-REC-021. */
export const confirmationCaseKey = (orderRef: string, epoch: number): string =>
  `r150:PAY_CONFIRMATION_INCONSISTENT:order:${orderRef}:epoch-${epoch}`;

// ---- faults (test database only) --------------------------------------------------------------------

export type ConfirmationFault = {
  /** How many times the trigger reached its action (kept across ROLLBACK). */
  fired(): Promise<number>;
  remove(): Promise<void>;
};

async function install(
  admin: Client,
  table: string,
  timing: string,
  body: string,
): Promise<ConfirmationFault> {
  const schema = `r39x_fault_${randomBytes(6).toString("hex")}`;
  await admin.query(`CREATE SCHEMA ${schema};
    CREATE SEQUENCE ${schema}.calls_seq;
    CREATE SEQUENCE ${schema}.fired_seq;
    CREATE FUNCTION ${schema}.fault() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
      SET search_path = pg_catalog, pg_temp AS $fn$
    BEGIN
      ${body.replaceAll("SCHEMA.", `${schema}.`)}
    END
    $fn$;
    CREATE TRIGGER fault ${timing} ON ${table} FOR EACH ROW EXECUTE FUNCTION ${schema}.fault()`);
  return {
    fired: async () =>
      Number(
        (
          await admin.query(
            `SELECT CASE WHEN is_called THEN last_value ELSE 0 END AS n FROM ${schema}.fired_seq`,
          )
        ).rows[0].n,
      ),
    remove: async () => {
      await admin.query(`DROP TRIGGER IF EXISTS fault ON ${table}; DROP SCHEMA ${schema} CASCADE`);
    },
  };
}

export type MidTransactionPoint =
  | "SECOND_TICKET_INSERT"
  | "NOTIFICATION_INSERT"
  | "RECEIPT_UPDATE"
  | "BINDING_UPDATE"
  | "ORDER_CONFIRM_UPDATE";

const POINTS: Readonly<
  Record<MidTransactionPoint, { table: string; timing: string; at: number; when: string }>
> = {
  SECOND_TICKET_INSERT: {
    table: "app.entry_tickets",
    timing: "BEFORE INSERT",
    at: 2,
    when: "true",
  },
  NOTIFICATION_INSERT: {
    table: "app.notification_requests",
    timing: "BEFORE INSERT",
    at: 1,
    when: "true",
  },
  RECEIPT_UPDATE: {
    table: "app.webhook_receipts",
    timing: "BEFORE UPDATE OF processing_state",
    at: 1,
    when: "true",
  },
  BINDING_UPDATE: {
    table: "app.payment_bindings",
    timing: "BEFORE UPDATE OF stripe_payment_intent_id",
    at: 1,
    when: "true",
  },
  ORDER_CONFIRM_UPDATE: {
    table: "app.orders",
    timing: "BEFORE UPDATE OF state",
    at: 1,
    when: "NEW.state = 'CONFIRMED'",
  },
};

/** FP.BUSINESS_CONFIRMATION.MID_TRANSACTION: a non-transient P0001 at one write of the confirmation. */
export function installMidTransactionFault(
  admin: Client,
  point: MidTransactionPoint,
): Promise<ConfirmationFault> {
  const { table, timing, at, when } = POINTS[point];
  return install(
    admin,
    table,
    timing,
    `IF ${when} THEN
       IF nextval('SCHEMA.calls_seq') = ${at} THEN
         PERFORM nextval('SCHEMA.fired_seq');
         RAISE EXCEPTION 'synthetic confirmation fault' USING ERRCODE = 'P0001';
       END IF;
     END IF;
     RETURN NEW;`,
  );
}

/**
 * The lock hook of plan section 3.9 (1): the UPDATE of this Binding's Stripe identifier column waits on an advisory lock
 * that the test holds (after the read of section 3.4 row 6, before the unique index is checked). The test then commits
 * the same identifier on another Binding from a second session and releases the lock, so the UPDATE raises 23505.
 * `fired()` counts the executions of the UPDATE (1 means it was not retried).
 */
export function installBindingUpdateHook(
  admin: Client,
  bindingId: string,
  column: "stripe_payment_intent_id" | "stripe_charge_id",
  lockKey: number,
): Promise<ConfirmationFault> {
  return install(
    admin,
    "app.payment_bindings",
    `BEFORE UPDATE OF ${column}`,
    `IF NEW.id = ${Number(bindingId)} THEN
       PERFORM nextval('SCHEMA.fired_seq');
       PERFORM pg_advisory_xact_lock(${Number(lockKey)});
     END IF;
     RETURN NEW;`,
  );
}
