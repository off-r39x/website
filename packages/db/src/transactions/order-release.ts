// SPEC-100 §16-§19, §46-§49 (DB-ENT-001/002, DB-GDS-003/004, DB-TXN-001..005), SPEC-110 API-ORD-002, SPEC-070
// PAY-FLR-002..004 / PAY-CHK-013: the one transaction that returns the HELD Entry and Goods Allocations of an unpaid
// Order to RELEASED, lowers each Offering / Inventory counter once, and moves the Order to a terminal state, together
// or not at all. Database work only: no provider call is made here (DEV-DB-010). The caller verified, outside any
// transaction, that no payment can succeed (`paymentCheck`); this function checks that claim against the rows after
// the locks. A repository primitive with no route: the HTTP mapping and the provider call belong to PR-L1-2e-3.
//
// Lock order (SPEC-100 §47, DB-IDM-002): replay record claim (its INSERT takes KEY SHARE on the Profile; only for
// CLAIM_IN_RELEASE, a RECORDED_BEFORE_PROVIDER input never touches the record) -> Order -> every Entry Allocation
// (ID ascending) -> every Goods Allocation (ID ascending) -> Offerings (ID ascending) -> Inventories (goods_id
// ascending) -> Goods Order Items (order_item_id ascending). A rejection rolls back to a savepoint taken before the claim, so it leaves no record (API-IDM-004). A
// server job (actor SYSTEM) has no record and never touches a Profile.
//
// Goods Order Items (UCR-030-003, SPEC-030 section 16.3, BR-GDS-006): the PENDING_PAYMENT Items of a Goods Order move
// to CANCELED in the same transaction, locked last (order_item_id ascending, after the Inventories; SPEC-100 section 47).
// No Goods Handoff is created and none is voided. A counter below the HELD quantity is not repaired but opened as a
// Consistency Review Case before anything changes (REL-REC-018).

import type { OrderId } from "@off-r39x/application/review-case";
import type { OrderState } from "@off-r39x/domain";
import { ORDER_STATES } from "@off-r39x/domain";
import type { Pool, PoolClient } from "pg";
import {
  type ConsistencyReviewCaseOpenResult,
  openOrderReleaseCounterCase,
} from "../consistency-review-cases.ts";
import { isDatabaseTemporaryFailure } from "../errors.ts";
import {
  claimTransportIdempotency,
  setTransportIdempotencyResult,
  type TransportIdempotencyHandle,
} from "../idempotency-records.ts";
import { transaction } from "../transaction.ts";
import { advanceUpdatedAtSql, timestampWireSql } from "../updated-at.ts";

export type OrderReleaseTerminalState = "CANCELED" | "EXPIRED" | "PAYMENT_FAILED";
export type OrderReleaseSourceState = "PREPARED" | "AWAITING_PAYMENT";

/** What the caller verified outside the transaction. It is checked again against the rows after the locks. */
export type OrderReleasePaymentCheck =
  /** No Checkout Attempt, or every one FAILED (no Session was created). PREPARED only. */
  | { readonly kind: "NO_CHECKOUT_SESSION" }
  /** The Provider was asked and no successful Payment is possible; names the latest Attempt it asked about. */
  | { readonly kind: "PROVIDER_VERIFIED_UNPAID"; readonly checkoutAttemptRef: string };

/**
 * Where the Transport Idempotency record of API-ORD-002 is written (SPEC-110 section 30 step 2, SPEC-100 DB-IDM-002).
 * The caller says which; it is checked against `from` and `paymentCheck` before the database is touched.
 */
export type OrderReleaseIdempotency =
  /**
   * A PREPARED cancellation (no provider call): this transaction claims the record before any business row lock. A
   * record of the same content that already exists is not written again and the state check follows; other content
   * is `reused`. The result is written only when the claim is the first, for `released` / `already_released`.
   */
  | {
      readonly kind: "CLAIM_IN_RELEASE";
      readonly operationId: "API-ORD-002";
      readonly keyDigest: Uint8Array;
      readonly requestDigest: Uint8Array;
    }
  /**
   * An AWAITING_PAYMENT cancellation: the caller fixed the record before the provider operation in its own minimal
   * transaction. This transaction neither reads, locks nor writes it (the caller's word is trusted, as for
   * `paymentCheck`).
   */
  | { readonly kind: "RECORDED_BEFORE_PROVIDER" };

/**
 * Allowed combinations (checked before the database is touched, RangeError otherwise): `to` CANCELED / EXPIRED with
 * `from` any non-empty subset of the two sources; PAYMENT_FAILED only with `from` exactly [AWAITING_PAYMENT] and
 * PROVIDER_VERIFIED_UNPAID; a CUSTOMER only with `to` CANCELED, and then exactly (i) from [PREPARED] with
 * NO_CHECKOUT_SESSION and CLAIM_IN_RELEASE or (ii) from [AWAITING_PAYMENT] with PROVIDER_VERIFIED_UNPAID and
 * RECORDED_BEFORE_PROVIDER; AWAITING_PAYMENT never with NO_CHECKOUT_SESSION.
 */
export type ReleaseOrderResourcesInput = {
  /** The Order's public_ref (lowercase UUID). */
  readonly orderRef: string;
  /** CUSTOMER adds the owner condition to the query (DB-SEC-001); SYSTEM is a server job. */
  readonly actor:
    | { readonly kind: "CUSTOMER"; readonly principalProfileRef: string }
    | { readonly kind: "SYSTEM" };
  readonly to: OrderReleaseTerminalState;
  /** After the locks the Order must be in one of these (1 to 2, no repeat). */
  readonly from: readonly OrderReleaseSourceState[];
  readonly paymentCheck: OrderReleasePaymentCheck;
  /** Required for CUSTOMER, null for SYSTEM. Digests only (DB-IDM-001). */
  readonly idempotency: OrderReleaseIdempotency | null;
};

export type ReleasedOrderSummary = {
  readonly orderRef: string;
  readonly purpose: "ENTRY_TICKET_PURCHASE" | "GOODS_PURCHASE" | "ENTRY_GOODS_PURCHASE";
  readonly state: OrderState;
  readonly currency: string;
  /** A decimal bigint string (DEV-DB-006). */
  readonly totalAmount: string;
  /** SPEC-110 §10 UTC with milliseconds; null while the Order is not terminal; `out-of-range` for a stored instant §10 cannot express. */
  readonly terminalAt: string | null;
};

/**
 * REL-REC-018 / REL-REC-019: one Case opened, or converged on, for a counter shortage. Not an HTTP field (SPEC-110
 * section 49); the caller emits the lifecycle event after commit. `epoch` is the `<n>` of the dedupe key.
 */
export type OrderReleaseReview = {
  readonly reasonCode: "ENT_OFFERING_COUNTER_INCONSISTENT" | "GDS_INVENTORY_COUNTER_INCONSISTENT";
  readonly epoch: number;
} & ConsistencyReviewCaseOpenResult;

export type ReleaseOrderResourcesResult =
  | {
      readonly status: "released";
      readonly order: ReleasedOrderSummary;
      readonly released: {
        readonly entryAllocations: number;
        readonly goodsAllocations: number;
        /** The PENDING_PAYMENT Goods Order Items moved to CANCELED. */
        readonly goodsOrderItems: number;
      };
    }
  /** The Order is already in `to`; nothing changed (the record is written for a first CLAIM_IN_RELEASE). */
  | { readonly status: "already_released"; readonly order: ReleasedOrderSummary }
  /** The same key with other content (CLAIM_IN_RELEASE only). Nothing written. */
  | { readonly status: "reused" }
  /**
   * REL-REC-018: a counter is below the HELD quantity of this Order. Nothing was changed (Order, Allocations, counters)
   * and no record was written; the Cases (one or two, Entry before Goods) were committed in this transaction. `order`
   * is the unchanged Order read under its lock.
   */
  | {
      readonly status: "consistency_review_required";
      readonly order: ReleasedOrderSummary;
      readonly reviews: readonly OrderReleaseReview[];
    }
  /** The Order is in neither `from` nor `to`. Nothing written. */
  | { readonly status: "state_conflict"; readonly order: ReleasedOrderSummary }
  /** The Checkout Attempts no longer match `paymentCheck`. Nothing written. */
  | { readonly status: "payment_check_stale"; readonly order: ReleasedOrderSummary }
  /** No such Order, or not the CUSTOMER's. Nothing written. */
  | { readonly status: "not_found" }
  | { readonly status: "commit_unknown" }
  | { readonly status: "unavailable" };

const QUERY_NAME = "orders.release_resources";
const SAVEPOINT = "order_release";
const RESULT_TYPE = "ORDER";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TERMINAL: readonly string[] = ["CANCELED", "EXPIRED", "PAYMENT_FAILED"];
const SOURCES: readonly string[] = ["PREPARED", "AWAITING_PAYMENT"];
const PURPOSES: readonly string[] = [
  "ENTRY_TICKET_PURCHASE",
  "GOODS_PURCHASE",
  "ENTRY_GOODS_PURCHASE",
];
const WIRE_TIME = timestampWireSql("o.terminal_at");
const ORDER_COLUMNS = `o.id::text AS id, o.public_ref::text AS ref, o.purpose, o.state, o.currency,
  o.total_amount::text AS total, ${WIRE_TIME} AS terminal_at`;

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

const requireUuid = (value: unknown, field: string): void => {
  if (typeof value !== "string" || !UUID.test(value))
    throw new RangeError(`${field} must be a lowercase UUID`);
};

const requireDigest = (value: unknown, field: string): void => {
  if (!(value instanceof Uint8Array) || value.length !== 32)
    throw new RangeError(`${field} must be 32 bytes`);
};

function checkInput(input: unknown): ReleaseOrderResourcesInput {
  requireExactKeys(
    input,
    ["orderRef", "actor", "to", "from", "paymentCheck", "idempotency"],
    "input",
  );
  const value = input as ReleaseOrderResourcesInput;
  requireUuid(value.orderRef, "orderRef");
  if (isRecord(value.actor) && value.actor.kind === "CUSTOMER") {
    requireExactKeys(value.actor, ["kind", "principalProfileRef"], "actor");
    requireUuid(value.actor.principalProfileRef, "principalProfileRef");
  } else if (isRecord(value.actor) && value.actor.kind === "SYSTEM") {
    requireExactKeys(value.actor, ["kind"], "actor");
  } else throw new RangeError("actor kind is not CUSTOMER or SYSTEM");
  if (!TERMINAL.includes(value.to)) throw new RangeError("to is not a releasable terminal state");
  if (!Array.isArray(value.from) || value.from.length < 1 || value.from.length > 2)
    throw new RangeError("from must hold 1 to 2 states");
  if (new Set(value.from).size !== value.from.length) throw new RangeError("from repeats a state");
  // By index: some / every skip the holes of a sparse array, which would let [PREPARED, <hole>] through.
  for (let index = 0; index < value.from.length; index += 1)
    if (!SOURCES.includes(value.from[index] as OrderReleaseSourceState))
      throw new RangeError("from holds a state that cannot be released");
  if (isRecord(value.paymentCheck) && value.paymentCheck.kind === "NO_CHECKOUT_SESSION") {
    requireExactKeys(value.paymentCheck, ["kind"], "paymentCheck");
    if (value.from.includes("AWAITING_PAYMENT"))
      throw new RangeError("AWAITING_PAYMENT needs a provider verdict");
  } else if (
    isRecord(value.paymentCheck) &&
    value.paymentCheck.kind === "PROVIDER_VERIFIED_UNPAID"
  ) {
    requireExactKeys(value.paymentCheck, ["kind", "checkoutAttemptRef"], "paymentCheck");
    requireUuid(value.paymentCheck.checkoutAttemptRef, "checkoutAttemptRef");
  } else throw new RangeError("paymentCheck kind is unknown");
  // Allowed combinations (SPEC-030 section 11.5, 11.8; SPEC-110 API-ORD-002): PAYMENT_FAILED only from exactly
  // AWAITING_PAYMENT with a provider verdict, and a CUSTOMER can only cancel.
  if (
    value.to === "PAYMENT_FAILED" &&
    !(
      value.from.length === 1 &&
      value.from[0] === "AWAITING_PAYMENT" &&
      value.paymentCheck.kind === "PROVIDER_VERIFIED_UNPAID"
    )
  )
    throw new RangeError("PAYMENT_FAILED needs from [AWAITING_PAYMENT] and a provider verdict");
  if (value.actor.kind === "CUSTOMER" && value.to !== "CANCELED")
    throw new RangeError("a CUSTOMER can only cancel");
  if (value.actor.kind === "SYSTEM") {
    if (value.idempotency !== null) throw new RangeError("a server job has no idempotency record");
  } else {
    // A CUSTOMER has exactly two shapes (SPEC-110 section 30 step 2): the record position follows the source state.
    const record: unknown = value.idempotency;
    const kind = isRecord(record) ? record.kind : undefined;
    if (kind === "CLAIM_IN_RELEASE") {
      requireExactKeys(
        record,
        ["kind", "operationId", "keyDigest", "requestDigest"],
        "idempotency",
      );
      const claim = value.idempotency as Extract<
        OrderReleaseIdempotency,
        { kind: "CLAIM_IN_RELEASE" }
      >;
      if (claim.operationId !== "API-ORD-002")
        throw new RangeError("operationId is not API-ORD-002");
      requireDigest(claim.keyDigest, "keyDigest");
      requireDigest(claim.requestDigest, "requestDigest");
      if (
        !(
          value.from.length === 1 &&
          value.from[0] === "PREPARED" &&
          value.paymentCheck.kind === "NO_CHECKOUT_SESSION"
        )
      )
        throw new RangeError("CLAIM_IN_RELEASE is for a PREPARED cancellation without a Session");
    } else if (kind === "RECORDED_BEFORE_PROVIDER") {
      requireExactKeys(record, ["kind"], "idempotency");
      if (
        !(
          value.from.length === 1 &&
          value.from[0] === "AWAITING_PAYMENT" &&
          value.paymentCheck.kind === "PROVIDER_VERIFIED_UNPAID"
        )
      )
        throw new RangeError("RECORDED_BEFORE_PROVIDER is for an AWAITING_PAYMENT cancellation");
    } else throw new RangeError("idempotency kind is unknown");
  }
  return value;
}

// ---- row helpers (bigint columns are read as text, DEV-DB-006) ----

type OrderRow = {
  id: string;
  ref: string;
  purpose: string;
  state: string;
  currency: string;
  total: string;
  terminal_at: string | null;
};
type AllocationRow = { id: string; target: string; quantity: number; state: string };

function toSummary(row: OrderRow): ReleasedOrderSummary {
  const purpose = PURPOSES.find((candidate) => candidate === row.purpose);
  const state = ORDER_STATES.find((candidate) => candidate === row.state);
  if (purpose === undefined || state === undefined)
    throw new Error("Order cannot be released here");
  return {
    orderRef: row.ref,
    purpose: purpose as ReleasedOrderSummary["purpose"],
    state,
    currency: row.currency,
    totalAmount: row.total,
    terminalAt: row.terminal_at,
  };
}

/** One entry per target, quantities summed, ordered by the numeric id. */
function totalsOf(rows: readonly AllocationRow[]): { ids: string[]; quantities: number[] } {
  const sums = new Map<string, number>();
  for (const row of rows) sums.set(row.target, (sums.get(row.target) ?? 0) + row.quantity);
  const ids = [...sums.keys()].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
  return { ids, quantities: ids.map((id) => sums.get(id) ?? 0) };
}

export type CounterShortage = {
  readonly reasonCode: OrderReleaseReview["reasonCode"];
  readonly targetRefs: readonly string[];
  readonly epoch: number;
};

/**
 * The release itself, on the caller's transaction, for a caller that already holds the Order row lock and decided that the
 * Order may move from `from` to `to` (releaseOrderResources, and the Webhook's expiry, REL-PAY-019). `short`: a counter is
 * below the HELD quantity (REL-REC-018); nothing was changed, and the caller opens the Cases with `openCounterCases` and
 * commits them. Not exported from the package root.
 */
export async function releaseHeldResources(
  client: PoolClient,
  order: { readonly id: string; readonly purpose: string },
  to: OrderReleaseTerminalState,
  from: readonly OrderReleaseSourceState[],
): Promise<
  | {
      readonly status: "released";
      readonly row: OrderRow;
      readonly released: Extract<ReleaseOrderResourcesResult, { status: "released" }>["released"];
    }
  | { readonly status: "short"; readonly shortages: readonly CounterShortage[] }
> {
  const run = async <Row extends object>(text: string, values: unknown[]): Promise<Row[]> =>
    (await client.query<Row>(text, values)).rows;

  // 6-8. Every Allocation, ID ascending. A COMMITTED one in an unpaid Order is an inconsistency (PAY-REC-004).
  const entry = await run<AllocationRow>(
    `SELECT e.id::text AS id, e.offering_id::text AS target, e.quantity, e.state
       FROM app.entry_sales_allocations e WHERE e.order_id = $1::bigint ORDER BY e.id FOR UPDATE`,
    [order.id],
  );
  const goods = await run<AllocationRow>(
    `SELECT a.id::text AS id, a.goods_id::text AS target, a.quantity, a.state
       FROM app.goods_sales_allocations a
       JOIN app.goods_order_items gi ON gi.order_item_id = a.goods_order_item_id
      WHERE gi.order_id = $1::bigint ORDER BY a.id FOR UPDATE OF a`,
    [order.id],
  );
  if ([...entry, ...goods].some((row) => row.state === "COMMITTED"))
    throw new Error("A COMMITTED Allocation inside an unpaid Order");
  const heldEntry = entry.filter((row) => row.state === "HELD");
  const heldGoods = goods.filter((row) => row.state === "HELD");

  // 9-10. Offerings, then Inventories, numeric ID ascending (the id arrays are cast, never compared as text).
  const offerings = totalsOf(heldEntry);
  const inventories = totalsOf(heldGoods);
  type CounterRow = { id: string; ref: string; held: number };
  let lockedOfferings: CounterRow[] = [];
  let lockedInventories: CounterRow[] = [];
  if (offerings.ids.length > 0) {
    lockedOfferings = await run<CounterRow>(
      `SELECT o.id::text AS id, o.public_ref::text AS ref, o.held_quantity AS held
         FROM app.entry_ticket_offerings o WHERE o.id = ANY($1::bigint[]) ORDER BY o.id FOR UPDATE`,
      [offerings.ids],
    );
    if (lockedOfferings.length !== offerings.ids.length) throw new Error("Offering vanished");
  }
  if (inventories.ids.length > 0) {
    lockedInventories = await run<CounterRow>(
      `SELECT i.goods_id::text AS id, g.public_ref::text AS ref, i.held_quantity AS held
         FROM app.goods_inventory i JOIN app.goods g ON g.id = i.goods_id
        WHERE i.goods_id = ANY($1::bigint[]) ORDER BY i.goods_id FOR UPDATE OF i`,
      [inventories.ids],
    );
    if (lockedInventories.length !== inventories.ids.length) throw new Error("Inventory vanished");
  }

  // 10a. The shortage check (REL-REC-018), after the locks and before any change: a counter below the HELD quantity
  // of this Order is an inconsistency, not something to repair here (REL-GDS-004, REL-REC-005). Order, Allocations,
  // counters and Items stay as they are and the Case is committed. A 23514 after this check is a defect and throws.
  const shortRefs = (
    locked: readonly CounterRow[],
    totals: { ids: string[]; quantities: number[] },
  ) =>
    locked
      .filter((row) => row.held < (totals.quantities[totals.ids.indexOf(row.id)] ?? 0))
      .map((row) => row.ref)
      .sort();
  const shortages = [
    {
      reasonCode: "ENT_OFFERING_COUNTER_INCONSISTENT",
      refs: shortRefs(lockedOfferings, offerings),
    },
    {
      reasonCode: "GDS_INVENTORY_COUNTER_INCONSISTENT",
      refs: shortRefs(lockedInventories, inventories),
    },
  ] as const;
  const short = shortages.filter((shortage) => shortage.refs.length > 0);
  if (short.length > 0) {
    // REL-REC-019: <n> = resolved Cases of the same reason and Order + 1, counted under the Order lock.
    const resolved = await run<{ reason_code: string; resolved: number }>(
      `SELECT reason_code, count(*)::int AS resolved FROM app.consistency_review_cases
        WHERE order_id = $1::bigint AND reason_code = ANY($2::text[]) AND resolved_at IS NOT NULL
        GROUP BY reason_code`,
      [order.id, short.map((shortage) => shortage.reasonCode)],
    );
    return {
      status: "short",
      shortages: short.map((shortage) => ({
        reasonCode: shortage.reasonCode,
        targetRefs: shortage.refs,
        epoch: (resolved.find((row) => row.reason_code === shortage.reasonCode)?.resolved ?? 0) + 1,
      })),
    };
  }

  // 11-13. Only the Allocations that are HELD (just locked) move, and only they move a counter (REL-GDS-002).
  // Entry before Goods; the Goods Order Items follow (step 14).
  // Both sides: the HELD rows (locked above) become RELEASED, then the counters of their targets are lowered.
  // Both counter tables are DB-TIM-004 tables: updated_at moves past its old millisecond in the same UPDATE (DB-TIM-003).
  const lower = async (
    allocationTable: string,
    counterTable: string,
    counterKey: string,
    held: readonly AllocationRow[],
    totals: { ids: string[]; quantities: number[] },
  ): Promise<number> => {
    if (held.length === 0) return 0;
    const changed = await client.query(
      `UPDATE app.${allocationTable} SET state = 'RELEASED', released_at = transaction_timestamp()
        WHERE id = ANY($1::bigint[]) AND state = 'HELD'`,
      [held.map((row) => row.id)],
    );
    if (changed.rowCount !== held.length) throw new Error("Allocation count mismatch");
    const counted = await client.query(
      `UPDATE app.${counterTable} c
          SET held_quantity = c.held_quantity - v.qty, updated_at = ${advanceUpdatedAtSql("c.updated_at")}
         FROM unnest($1::bigint[], $2::int[]) AS v(id, qty) WHERE c.${counterKey} = v.id`,
      [totals.ids, totals.quantities],
    );
    if (counted.rowCount !== totals.ids.length) throw new Error("Counter update count mismatch");
    return held.length;
  };
  const released = {
    entryAllocations: await lower(
      "entry_sales_allocations",
      "entry_ticket_offerings",
      "id",
      heldEntry,
      offerings,
    ),
    goodsAllocations: await lower(
      "goods_sales_allocations",
      "goods_inventory",
      "goods_id",
      heldGoods,
      inventories,
    ),
  };

  // 14. The Goods Order Items (UCR-030-003): lock the PENDING_PAYMENT ones in order_item_id order, last of the lock
  // order, then cancel exactly those. FULFILLABLE and CANCELED Items are left alone.
  let canceledItems = 0;
  if (order.purpose === "GOODS_PURCHASE" || order.purpose === "ENTRY_GOODS_PURCHASE") {
    const pending = await run<{ item: string }>(
      `SELECT i.order_item_id::text AS item FROM app.goods_order_items i
        WHERE i.order_id = $1::bigint AND i.state = 'PENDING_PAYMENT'
        ORDER BY i.order_item_id FOR UPDATE`,
      [order.id],
    );
    if (pending.length > 0) {
      const changed = await client.query(
        `UPDATE app.goods_order_items SET state = 'CANCELED', updated_at = transaction_timestamp()
          WHERE order_item_id = ANY($1::bigint[]) AND state = 'PENDING_PAYMENT'`,
        [pending.map((row) => row.item)],
      );
      if (changed.rowCount !== pending.length) throw new Error("Goods Order Item count mismatch");
      canceledItems = pending.length;
    }
  }

  // 15. The Order last: state and its times only (DB-ORD-001), so "released but PREPARED" cannot commit.
  const moved = await run<OrderRow>(
    `UPDATE app.orders o SET state = $2, terminal_at = transaction_timestamp(),
            updated_at = transaction_timestamp()
      WHERE o.id = $1::bigint AND o.state = ANY($3::text[]) RETURNING ${ORDER_COLUMNS}`,
    [order.id, to, [...from]],
  );
  const done = moved[0];
  if (moved.length !== 1 || done === undefined) throw new Error("Order state UPDATE mismatch");
  return {
    status: "released",
    row: done,
    released: { ...released, goodsOrderItems: canceledItems },
  };
}

/** REL-REC-018 / REL-REC-019: one Case per short side (Entry before Goods), opened or converged on. */
export async function openCounterCases(
  client: PoolClient,
  order: { readonly id: string; readonly ref: string },
  shortages: readonly CounterShortage[],
): Promise<OrderReleaseReview[]> {
  const reviews: OrderReleaseReview[] = [];
  for (const { reasonCode, targetRefs, epoch } of shortages) {
    const opened = await openOrderReleaseCounterCase(client, {
      reasonCode,
      orderId: BigInt(order.id) as OrderId,
      orderRef: order.ref,
      epoch,
      targetRefs: [...targetRefs],
    });
    reviews.push({ reasonCode, epoch, ...opened });
  }
  return reviews;
}

export function createOrderReleaseRepository(pool: Pool) {
  async function work(
    client: PoolClient,
    input: ReleaseOrderResourcesInput,
  ): Promise<ReleaseOrderResourcesResult> {
    const run = async <Row extends object>(text: string, values: unknown[]): Promise<Row[]> =>
      (await client.query<Row>(text, values)).rows;
    const customer = input.actor.kind === "CUSTOMER" ? input.actor.principalProfileRef : null;
    // Only a CUSTOMER's statement names business_profiles: a server job's role may hold nothing on it (0001 revokes it
    // from app_reconciliation_runtime), and a generic plan checks the privileges of every sub-query it keeps.
    const orderLock =
      customer === null
        ? {
            text: `SELECT ${ORDER_COLUMNS} FROM app.orders o WHERE o.public_ref = $1::uuid FOR UPDATE`,
            values: [input.orderRef],
          }
        : {
            text: `SELECT ${ORDER_COLUMNS} FROM app.orders o WHERE o.public_ref = $1::uuid
                AND o.customer_profile_id = (SELECT p.id FROM app.business_profiles p WHERE p.public_ref = $2::uuid)
                FOR UPDATE`,
            values: [input.orderRef, customer],
          };
    const back = async () => {
      await client.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`);
    };

    // 1-2. The savepoint, then the claim: before any business row lock (DB-IDM-002).
    await client.query(`SAVEPOINT ${SAVEPOINT}`);
    let handle: TransportIdempotencyHandle | null = null;
    // Only CLAIM_IN_RELEASE claims here. A record of the same content that already exists is a replay: it is not
    // written again and the state check below runs on the Order as it is now (API-IDM-006, API-IDM-007), so no handle.
    // RECORDED_BEFORE_PROVIDER and a server job never touch the record (DB-IDM-002, SPEC-100 section 48).
    if (customer !== null && input.idempotency?.kind === "CLAIM_IN_RELEASE") {
      const claim = await claimTransportIdempotency(client, {
        principalProfileRef: customer,
        operationId: input.idempotency.operationId,
        keyDigest: input.idempotency.keyDigest,
        requestDigest: input.idempotency.requestDigest,
      });
      if (claim.status === "reused") return { status: "reused" };
      if (claim.status === "first") handle = claim.handle;
    }

    // 3. The Order row lock; the owner condition is in the same query (DB-SEC-001).
    const order = (await run<OrderRow>(orderLock.text, orderLock.values))[0];
    if (order === undefined) {
      await back();
      return { status: "not_found" };
    }
    // A Karaoke Order has no creation path yet and its Hold / Slot release is outside this function.
    const summary = toSummary(order);

    // 4. Already in `to`: success with no change. Neither `from` nor `to`: nothing may move (PAY-ORD-001).
    if (order.state === input.to) {
      if (handle !== null)
        await setTransportIdempotencyResult(client, handle, {
          type: RESULT_TYPE,
          refs: [order.ref],
        });
      return { status: "already_released", order: summary };
    }
    if (!input.from.some((state) => state === order.state)) {
      await back();
      return { status: "state_conflict", order: summary };
    }

    // 5. The payment check against the rows now (PAY-FLR-002). Attempts are created under the Order lock.
    const attempts = await run<{ ref: string; creation_result: string }>(
      `SELECT public_ref::text AS ref, creation_result FROM app.checkout_attempts
        WHERE order_id = $1::bigint ORDER BY attempt_no`,
      [order.id],
    );
    const check = input.paymentCheck;
    const stale =
      check.kind === "NO_CHECKOUT_SESSION"
        ? attempts.some((attempt) => attempt.creation_result !== "FAILED")
        : attempts[attempts.length - 1]?.ref !== check.checkoutAttemptRef;
    if (stale) {
      await back();
      return { status: "payment_check_stale", order: summary };
    }

    // 6-15. The release under the Order lock (releaseHeldResources).
    const outcome = await releaseHeldResources(client, order, input.to, input.from);
    if (outcome.status === "short") {
      // The claim of step 2 goes (nothing is recorded, SPEC-110 section 30); nothing else was changed. <n> was counted
      // before this rollback releases the Order lock.
      await back();
      return {
        status: "consistency_review_required",
        order: summary,
        reviews: await openCounterCases(client, order, outcome.shortages),
      };
    }

    // 16. The replay record: a type token and the Order reference only (API-IDM-007).
    if (handle !== null)
      await setTransportIdempotencyResult(client, handle, { type: RESULT_TYPE, refs: [order.ref] });
    return {
      status: "released",
      order: toSummary(outcome.row),
      released: outcome.released,
    };
  }

  return {
    /**
     * Releases an unpaid Order's resources in one transaction. `commit_unknown` is a lost COMMIT answer (call
     * again with the same input: `already_released` follows when it did commit); `unavailable` a
     * temporary database failure. Malformed input throws RangeError before any connection; a COMMITTED
     * Allocation, a Karaoke Order, a counter that would go below zero (23514) after the shortage check and every other defect throw.
     */
    async releaseOrderResources(
      rawInput: ReleaseOrderResourcesInput,
    ): Promise<ReleaseOrderResourcesResult> {
      const input = checkInput(rawInput);
      try {
        const done = await transaction(pool, (client) => work(client, input), {
          queryName: QUERY_NAME,
        });
        return done.status === "committed" ? done.value : { status: "commit_unknown" };
      } catch (error) {
        if (isDatabaseTemporaryFailure(error)) return { status: "unavailable" };
        throw error;
      }
    },
  };
}
