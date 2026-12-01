// SPEC-100 §19 / §46-§49 (DB-ENT-001, DB-ENT-002, DB-TXN-001..005), SPEC-110 API-PUR-ENTRY-001 /
// API-PUR-CART-001 "DB transaction A": the one transaction that starts an Entry purchase. It locks the
// Principal's Business Profile and then every requested Entry Offering (ID ascending), re-evaluates the sale
// conditions on the values read after those locks (BR-SAL-005), and writes the Order (PREPARED), its Order
// Items (the price and the name are copied from the Offering, BR-SAL-001/002), the Entry Allocations (HELD),
// the Offering counters and the Transport Idempotency result together or not at all. Database work only: no
// provider or network call is made here (DEV-DB-010), and no new log event is added (SPEC-160 §23: transaction()
// logs).
//
// This is a repository primitive. The route, the Zod schema, the digests, the derivation of the purchase cause
// key and the HTTP mapping belong to PR-L1-2d; Goods Items are a later PR (the input is an item array so that a
// GOODS item can be added to the union). The input has no price, currency, Purpose or owner field: all four
// come from the database and the verified Principal (BR-SAL-001, BR-ORD-002, BR-ORD-013).
//
// Lock order inside the transaction (SPEC-100 §47, §48 "Cart" row, DB-IDM-002):
//   Profile FOR UPDATE -> replay record (claim) -> Order read -> every Offering FOR UPDATE (ID ascending)
//   -> Order -> Order Items -> counters -> Allocations.
// The claim comes after the Profile lock and before the Offering locks. A failed purchase rolls back to a
// savepoint taken before the claim, so a rejection writes no record (API-IDM-004).

import type { OrderState, PurchaseReason } from "@off-r39x/domain";
import { deriveOrderPurpose, evaluatePurchaseEligibility, ORDER_STATES } from "@off-r39x/domain";
import { DrizzleQueryError, eq, Param, sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { PgDialect } from "drizzle-orm/pg-core";
import type { Pool, PoolClient } from "pg";
import { isDatabaseTemporaryFailure } from "../errors.ts";
import {
  claimTransportIdempotency,
  setTransportIdempotencyResult,
  type TransportIdempotencyHandle,
} from "../idempotency-records.ts";
import { orderItems, orders } from "../schema/orders.ts";
import { entryTicketOfferings } from "../schema/sales.ts";
import { transaction } from "../transaction.ts";
import { entryConsumption } from "./purchase-consumption.ts";

/**
 * The Profile row lock (step 1) found no Business Profile for a verified Principal: a consistency defect, thrown
 * (not a result). Typed so the API can record it as the business_profile control (SPEC-160 section 22.2) while it
 * still answers 500 INTERNAL_ERROR.
 */
export class BusinessProfileNotFoundError extends Error {
  constructor() {
    super("Business Profile not found");
    this.name = "BusinessProfileNotFoundError";
  }
}

export type EntryPurchaseItemInput = {
  readonly kind: "ENTRY";
  /** Lowercase canonical UUID (normalized by the caller's schema). */
  readonly offeringRef: string;
  /** 1 to 2147483647. */
  readonly quantity: number;
};

export type AcquireEntryAllocationInput = {
  /** The verified Principal's Business Profile reference, never a client value. */
  readonly principalProfileRef: string;
  /** A UUID derived by the caller (PR-L1-2d); the same cause converges on one Order (INV-010-10). */
  readonly purchaseCauseKey: string;
  /** 1 to 50 items, no offering twice. */
  readonly items: readonly EntryPurchaseItemInput[];
  readonly idempotency: {
    readonly operationId: "API-PUR-ENTRY-001" | "API-PUR-CART-001";
    /** SHA-256 of the Idempotency-Key (32 bytes); the raw key is never accepted (DB-IDM-001). */
    readonly keyDigest: Uint8Array;
    /** SHA-256 of the normalized request (32 bytes). */
    readonly requestDigest: Uint8Array;
  };
};

export type PurchaseOrderSummary = {
  readonly orderRef: string;
  readonly purpose: "ENTRY_TICKET_PURCHASE";
  /** The current state for `replay` and `existing`; PREPARED for `created`. */
  readonly state: OrderState;
  readonly currency: string;
  /** A decimal bigint string (DEV-DB-006). */
  readonly totalAmount: string;
};

export type PurchaseItemFailure = {
  readonly kind: "ENTRY";
  readonly targetRef: string;
  readonly reasons: readonly PurchaseReason[];
};

export type EntryAllocationOrderCreate =
  | { readonly status: "created"; readonly order: PurchaseOrderSummary }
  | { readonly status: "replay"; readonly order: PurchaseOrderSummary }
  | { readonly status: "existing"; readonly order: PurchaseOrderSummary }
  | { readonly status: "reused" }
  | { readonly status: "rejected"; readonly itemFailures: readonly PurchaseItemFailure[] }
  | { readonly status: "commit_unknown" }
  | { readonly status: "unavailable" };

const QUERY_NAME = "entry_allocations.acquire_and_create_order";
const SAVEPOINT = "entry_purchase_start";
const RESULT_TYPE = "ORDER";
const ENTRY_PURPOSE = "ENTRY_TICKET_PURCHASE";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_ITEMS = 50;
const MAX_QUANTITY = 2147483647;
const MAX_BIGINT = 9223372036854775807n;
const OPERATION_IDS: readonly string[] = ["API-PUR-ENTRY-001", "API-PUR-CART-001"];
const dialect = new PgDialect();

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

const requireUuid = (value: unknown, field: string): string => {
  if (typeof value !== "string" || !UUID.test(value))
    throw new RangeError(`${field} must be a lowercase UUID`);
  return value;
};

const requireDigest = (value: unknown, field: string): void => {
  if (!(value instanceof Uint8Array) || value.length !== 32)
    throw new RangeError(`${field} must be 32 bytes`);
};

function checkInput(input: unknown): AcquireEntryAllocationInput {
  requireExactKeys(
    input,
    ["principalProfileRef", "purchaseCauseKey", "items", "idempotency"],
    "input",
  );
  const value = input as AcquireEntryAllocationInput;
  requireUuid(value.principalProfileRef, "principalProfileRef");
  requireUuid(value.purchaseCauseKey, "purchaseCauseKey");
  if (!Array.isArray(value.items) || value.items.length < 1 || value.items.length > MAX_ITEMS)
    throw new RangeError(`items must hold 1 to ${MAX_ITEMS} entries`);
  const seen = new Set<string>();
  for (let index = 0; index < value.items.length; index++) {
    const item: unknown = value.items[index];
    requireExactKeys(item, ["kind", "offeringRef", "quantity"], "item");
    const entry = item as EntryPurchaseItemInput;
    if (entry.kind !== "ENTRY") throw new RangeError("only ENTRY items are supported");
    const ref = requireUuid(entry.offeringRef, "offeringRef");
    if (seen.has(ref)) throw new RangeError("an offering appears twice");
    seen.add(ref);
    if (
      typeof entry.quantity !== "number" ||
      !Number.isSafeInteger(entry.quantity) ||
      entry.quantity < 1 ||
      entry.quantity > MAX_QUANTITY
    )
      throw new RangeError("quantity must be an integer from 1 to 2147483647");
  }
  requireExactKeys(value.idempotency, ["operationId", "keyDigest", "requestDigest"], "idempotency");
  if (!OPERATION_IDS.includes(value.idempotency.operationId))
    throw new RangeError("operationId is not a purchase start Operation");
  requireDigest(value.idempotency.keyDigest, "keyDigest");
  requireDigest(value.idempotency.requestDigest, "requestDigest");
  return value;
}

// ---- row helpers ----

type OrderRow = {
  id: string;
  publicRef: string;
  customerProfileId: string;
  purpose: string;
  state: string;
  currency: string;
  totalAmount: string;
};

// bigint columns are read as text so that no value passes through a JS number (DEV-DB-006).
const orderColumns = {
  id: sql<string>`${orders.id}::text`,
  publicRef: sql<string>`${orders.publicRef}::text`,
  customerProfileId: sql<string>`${orders.customerProfileId}::text`,
  purpose: orders.purpose,
  state: orders.state,
  currency: orders.currency,
  totalAmount: sql<string>`${orders.totalAmount}::text`,
};

type Db = NodePgDatabase<Record<string, never>>;

// drizzle wraps a driver error in DrizzleQueryError (SQL text and values in its message, SQLSTATE on `cause`).
// transaction() classifies by SQLSTATE (retry, unavailable, constraint), so rethrow the driver's own error.
async function readRows<T>(query: PromiseLike<T>): Promise<T> {
  try {
    return await query;
  } catch (error) {
    throw error instanceof DrizzleQueryError && error.cause !== undefined ? error.cause : error;
  }
}

function toOrderState(value: string): OrderState {
  const found = ORDER_STATES.find((state) => state === value);
  if (found === undefined) throw new Error("Unknown Order state");
  return found;
}

function toSummary(row: OrderRow): PurchaseOrderSummary {
  if (row.purpose !== ENTRY_PURPOSE) throw new Error("Order purpose mismatch");
  return {
    orderRef: row.publicRef,
    purpose: ENTRY_PURPOSE,
    state: toOrderState(row.state),
    currency: row.currency,
    totalAmount: row.totalAmount,
  };
}

type Run = <Row extends object>(text: string, values: unknown[]) => Promise<Row[]>;

/**
 * Whether the Order's Items are exactly the input's (offering, quantity) pairs, in any order, one to one. The
 * input has no repeated Offering (checkInput), but the table does not forbid one, so a stored Offering that
 * appears twice never matches.
 */
async function itemsMatch(
  db: Db,
  orderId: string,
  items: readonly EntryPurchaseItemInput[],
): Promise<boolean> {
  const rows = await readRows(
    db
      .select({
        ref: sql<string>`${entryTicketOfferings.publicRef}::text`,
        quantity: orderItems.quantity,
      })
      .from(orderItems)
      .innerJoin(entryTicketOfferings, eq(entryTicketOfferings.id, orderItems.entryOfferingId))
      .where(eq(orderItems.orderId, BigInt(orderId))),
  );
  if (rows.length !== items.length) return false;
  const wanted = new Map(items.map((item) => [item.offeringRef, item.quantity]));
  for (const row of rows) {
    if (wanted.get(row.ref) !== row.quantity) return false;
    wanted.delete(row.ref);
  }
  return wanted.size === 0;
}

/**
 * The Order that `purchase_cause_key` already names, when it is this Profile's and has these Items. Another
 * Profile's Order, another Purpose or another set of Items means the cause key was derived wrongly: that is a
 * defect (INV-010-10), so it throws and nothing is written.
 */
async function existingOrder(
  db: Db,
  profileId: string,
  input: AcquireEntryAllocationInput,
): Promise<{ row: OrderRow } | null> {
  const rows: OrderRow[] = await readRows(
    db.select(orderColumns).from(orders).where(eq(orders.purchaseCauseKey, input.purchaseCauseKey)),
  );
  const row = rows[0];
  if (row === undefined) return null;
  if (row.customerProfileId !== profileId) throw new Error("Purchase cause key of another Profile");
  if (!(await itemsMatch(db, row.id, input.items)))
    throw new Error("Purchase cause key of another set of Items");
  return { row };
}

const asInt = (text: string, field: string): number => {
  const value = Number(text);
  if (!Number.isSafeInteger(value)) throw new Error(`${field} is not a safe integer`);
  return value;
};

type OfferingRow = {
  id: string;
  public_ref: string;
  name: string;
  unit_amount: string;
  currency: string;
  sale_control_state: "ENABLED" | "SUSPENDED";
  sales_capacity: number;
  held_quantity: number;
  committed_quantity: number;
  purchase_limit: number;
  sales_not_started: boolean;
  sales_closed: boolean;
  own_held: string;
  own_committed: string;
};

export function createEntryPurchaseRepository(pool: Pool) {
  /**
   * One run of the transaction body. `client` is the transaction's connection; errors from it are the
   * driver's own, so transaction() can classify them by SQLSTATE (retry, unavailable, constraint).
   */
  async function work(
    client: PoolClient,
    input: AcquireEntryAllocationInput,
  ): Promise<EntryAllocationOrderCreate> {
    const db = drizzle(client);
    const run: Run = async (text, values) => (await client.query(text, values)).rows;

    // 1. Profile row lock first (SPEC-100 §47, §19 step 1). The Principal is verified, so a missing
    // Profile is a wiring defect.
    const profile = (
      await run<{ id: string }>(
        "SELECT id::text AS id FROM app.business_profiles WHERE public_ref = $1::uuid FOR UPDATE",
        [input.principalProfileRef],
      )
    )[0];
    if (profile === undefined) throw new BusinessProfileNotFoundError();

    // 2-3. The claim goes after the Profile lock (DB-IDM-002). The savepoint lets a rejection take it back.
    await client.query(`SAVEPOINT ${SAVEPOINT}`);
    const claim = await claimTransportIdempotency(client, {
      principalProfileRef: input.principalProfileRef,
      operationId: input.idempotency.operationId,
      keyDigest: input.idempotency.keyDigest,
      requestDigest: input.idempotency.requestDigest,
    });
    if (claim.status === "reused") return { status: "reused" };
    if (claim.status === "replay") {
      // 3r. The same key and content: the recorded Order in its current state (API-IDM-006, -007).
      const ref = claim.result?.type === RESULT_TYPE ? claim.result.refs[0] : undefined;
      if (ref === undefined || claim.result?.refs.length !== 1)
        throw new Error("Replay record has no Order reference");
      const row = (
        await readRows(db.select(orderColumns).from(orders).where(eq(orders.publicRef, ref)))
      )[0];
      if (row === undefined || row.customerProfileId !== profile.id)
        throw new Error("Replay record points at no Order of this Profile");
      return { status: "replay", order: toSummary(row) };
    }
    const handle: TransportIdempotencyHandle = claim.handle;

    // 4. The record is only an aid: the cause key names the one Order of this purchase (API-IDM-001, -010).
    // This statement reads orders only, so the lock order seen from outside stays as documented.
    const found = await existingOrder(db, profile.id, input);
    if (found !== null) {
      // 4e. No business row changes, but the record is still written (API-IDM-004).
      await setTransportIdempotencyResult(client, handle, {
        type: RESULT_TYPE,
        refs: [found.row.publicRef],
      });
      return { status: "existing", order: toSummary(found.row) };
    }

    // 5. Every Offering row lock, ID ascending (SPEC-100 §47). A ref that is found is public (plan Q12).
    const refs = input.items.map((item) => item.offeringRef);
    // ORDER BY the bigint column: a bare `id` would name the text output column and lock "10" before "9".
    const locked = await run<{ id: string; public_ref: string }>(
      `SELECT o.id::text AS id, o.public_ref::text AS public_ref FROM app.entry_ticket_offerings o
        WHERE o.public_ref = ANY($1::uuid[]) ORDER BY o.id FOR UPDATE`,
      [refs],
    );
    const lockedIds = locked.map((row) => row.id);

    // 6. The judgement input, read in a separate statement after the locks so that statement_timestamp()
    // is the time after the wait and the values are the committed latest (BR-SAL-003, BR-SAL-005).
    const byRef = new Map<string, OfferingRow>();
    if (lockedIds.length > 0) {
      const ids = sql`${new Param(lockedIds)}::bigint[]`;
      const statement = dialect.sqlToQuery(sql`
        WITH own AS (${entryConsumption(sql`${profile.id}::bigint`, ids)})
        SELECT o.id::text AS id, o.public_ref::text AS public_ref, o.name,
               o.unit_amount::text AS unit_amount, o.currency, o.sale_control_state,
               o.sales_capacity, o.held_quantity, o.committed_quantity, o.purchase_limit,
               statement_timestamp() < o.sales_starts_at AS sales_not_started,
               statement_timestamp() >= o.sales_ends_at AS sales_closed,
               coalesce(own.own_held, 0)::text AS own_held,
               coalesce(own.own_committed, 0)::text AS own_committed
          FROM app.entry_ticket_offerings o
          LEFT JOIN own ON own.target_id = o.id
         WHERE o.id = ANY(${ids})`);
      for (const row of await run<OfferingRow>(statement.sql, statement.params))
        byRef.set(row.public_ref, row);
    }

    // 7. The same judgement as the eligibility Operation, on the locked values (BR-ORD-014: one failing
    // Item rejects the whole purchase). The purchase route of ENTRY is mounted when this runs (plan Q7).
    const failures: PurchaseItemFailure[] = [];
    for (const item of input.items) {
      const row = byRef.get(item.offeringRef);
      const judged = evaluatePurchaseEligibility({
        kind: "ENTRY",
        requestedQuantity: item.quantity,
        target:
          row === undefined
            ? null
            : {
                capacity: row.sales_capacity,
                heldQuantity: row.held_quantity,
                committedQuantity: row.committed_quantity,
                purchaseLimit: row.purchase_limit,
                ownHeldQuantity: asInt(row.own_held, "own_held"),
                ownCommittedQuantity: asInt(row.own_committed, "own_committed"),
                salesNotStarted: row.sales_not_started,
                salesClosed: row.sales_closed,
                saleControlState: row.sale_control_state,
                purchaseRouteMounted: true,
              },
      });
      if (!judged.purchasable)
        failures.push({ kind: "ENTRY", targetRef: item.offeringRef, reasons: judged.reasons });
    }
    if (failures.length > 0) {
      // Back to before the claim: nothing was written, so the callback returns normally and the
      // transaction commits an empty change (a business rejection is not a database failure).
      await client.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`);
      return { status: "rejected", itemFailures: failures };
    }

    // 8. A state that cannot be written is a defect and throws before any write: one currency per Order
    // (PAY-ORD-006, plan Q6) and a total within bigint (PAY-ORD-007, plan Q9).
    const lines = input.items.map((item) => {
      const row = byRef.get(item.offeringRef);
      if (row === undefined) throw new Error("Offering vanished under its lock");
      return { item, row, amount: BigInt(row.unit_amount) * BigInt(item.quantity) };
    });
    const currency = lines[0]?.row.currency;
    if (currency === undefined || lines.some((line) => line.row.currency !== currency))
      throw new Error("An Order has one currency");
    const total = lines.reduce((sum, line) => sum + line.amount, 0n);
    if (total > MAX_BIGINT) throw new Error("Order total exceeds bigint");
    const purpose = deriveOrderPurpose(lines.map(() => "ENTRY" as const));
    if (purpose !== ENTRY_PURPOSE) throw new Error("Unexpected Order purpose");

    // 9. The Order (DB-ORD-001..004). Defaults give the public reference and the times.
    const order = (
      await run<{ id: string; public_ref: string }>(
        `INSERT INTO app.orders (purchase_cause_key, customer_profile_id, purpose, state, currency, total_amount)
         VALUES ($1::uuid, $2::bigint, $3, 'PREPARED', $4, $5::bigint)
         RETURNING id::text AS id, public_ref::text AS public_ref`,
        [input.purchaseCauseKey, profile.id, purpose, currency, total.toString()],
      )
    )[0];
    if (order === undefined) throw new Error("Order INSERT returned no row");

    // 10. Order Items in input order; the price, currency and name are the Offering's (BR-SAL-001, -002).
    const items = await run<{ id: string; entry_offering_id: string }>(
      `INSERT INTO app.order_items (order_id, purpose, line_no, quantity, unit_amount, currency,
                                    item_name_snapshot, entry_offering_id)
       SELECT $1::bigint, $2, v.line_no, v.quantity, v.unit_amount, $3, v.name, v.offering_id
         FROM unnest($4::int[], $5::int[], $6::bigint[], $7::text[], $8::bigint[])
              AS v(line_no, quantity, unit_amount, name, offering_id)
        ORDER BY v.line_no
       RETURNING id::text AS id, entry_offering_id::text AS entry_offering_id`,
      [
        order.id,
        purpose,
        currency,
        lines.map((_, index) => index + 1),
        lines.map((line) => line.item.quantity),
        lines.map((line) => line.row.unit_amount),
        lines.map((line) => line.row.name),
        lines.map((line) => line.row.id),
      ],
    );
    if (items.length !== lines.length) throw new Error("Order Item count mismatch");

    // 10v. The Order total is the sum of the generated line totals (DB-MNY-001, DB-ORD-003).
    const sum = (
      await run<{ total: string }>(
        "SELECT sum(line_total_amount)::text AS total FROM app.order_items WHERE order_id = $1::bigint",
        [order.id],
      )
    )[0];
    if (sum?.total !== total.toString())
      throw new Error("Order total differs from its line totals");

    // 11. Each counter moves once, in the same UPDATE as updated_at (DB-ENT-002, DB-TIM-003).
    const counted = await client.query(
      `UPDATE app.entry_ticket_offerings o
          SET held_quantity = o.held_quantity + v.qty, updated_at = transaction_timestamp()
         FROM unnest($1::bigint[], $2::int[]) AS v(id, qty)
        WHERE o.id = v.id`,
      [lines.map((line) => line.row.id), lines.map((line) => line.item.quantity)],
    );
    if (counted.rowCount !== lines.length)
      throw new Error("Offering counter update count mismatch");

    // 12. One HELD Allocation per Item, with the Item's quantity (DB-ENT-001, BR-TKT-002).
    const itemIdByOffering = new Map(items.map((row) => [row.entry_offering_id, row.id]));
    const allocationItems = lines.map((line) => {
      const itemId = itemIdByOffering.get(line.row.id);
      if (itemId === undefined) throw new Error("Order Item missing for an Offering");
      return itemId;
    });
    const allocated = await client.query(
      `INSERT INTO app.entry_sales_allocations (order_item_id, order_id, purpose, offering_id, quantity, state)
       SELECT v.item_id, $1::bigint, $2, v.offering_id, v.quantity, 'HELD'
         FROM unnest($3::bigint[], $4::bigint[], $5::int[]) AS v(item_id, offering_id, quantity)
        ORDER BY v.item_id`,
      [
        order.id,
        purpose,
        allocationItems,
        lines.map((line) => line.row.id),
        lines.map((line) => line.item.quantity),
      ],
    );
    if (allocated.rowCount !== lines.length) throw new Error("Allocation count mismatch");

    // 13. The replay record: a type token and the Order reference only (DB-IDM-001, API-IDM-007).
    await setTransportIdempotencyResult(client, handle, {
      type: RESULT_TYPE,
      refs: [order.public_ref],
    });
    return {
      status: "created",
      order: {
        orderRef: order.public_ref,
        purpose,
        state: "PREPARED",
        currency,
        totalAmount: total.toString(),
      },
    };
  }

  return {
    /**
     * Starts an Entry purchase in one transaction (plan §4.2). `created` is a new Order; `replay` the same
     * key and content again; `existing` the Order the cause key already names (the record was lost);
     * `reused` the same key with other content (nothing written); `rejected` one or more Items cannot be
     * bought (nothing written, every failing Item listed in input order); `commit_unknown` a lost COMMIT
     * answer (the caller reconciles by retrying the same key); `unavailable` a temporary database failure.
     * Defects (malformed input, a missing Profile, mixed currencies, an overflowing total, 23514, a cause key
     * of another Profile, a missing privilege) throw.
     */
    async acquireEntryAllocationAndCreateOrder(
      rawInput: AcquireEntryAllocationInput,
    ): Promise<EntryAllocationOrderCreate> {
      const input = checkInput(rawInput);
      try {
        const done = await transaction(pool, (client) => work(client, input), {
          queryName: QUERY_NAME,
        });
        return done.status === "committed" ? done.value : { status: "commit_unknown" };
      } catch (error) {
        if (isDatabaseTemporaryFailure(error)) return { status: "unavailable" };
        // A 23505 (uq_orders_purchase_cause_key included) is thrown as it is, like every other constraint
        // violation (REL-DB-002). A Profile's own requests are serialized by the Profile lock and step 4
        // reads an existing Order after it, so the same Profile never reaches this INSERT conflict; only
        // another Profile can, and that is a defect (review F-6, decision 2026-11-28).
        throw error;
      }
    },
  };
}
