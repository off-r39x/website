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
// key and the HTTP mapping belong to PR-L1-2d. Goods Items (PR-L1-2c-2) take the same transaction through
// acquirePurchaseAllocationsAndCreateOrder; the Entry-only method keeps its signature and delegates to the same
// body. The input has no price, currency, Purpose or owner field: all four come from the database and the
// verified Principal (BR-SAL-001, BR-ORD-002, BR-ORD-013).
//
// Lock order inside the transaction (SPEC-100 §47, §48 "Cart" row, DB-IDM-002):
//   Profile FOR UPDATE -> replay record (claim) -> Order read -> every Offering FOR UPDATE (ID ascending)
//   -> every Goods Inventory FOR UPDATE (goods_id ascending; goods itself is not locked)
//   -> Order -> Order Items -> Goods Order Items -> counters -> Allocations.
// The claim comes after the Profile lock and before the Offering locks. A failed purchase rolls back to a
// savepoint taken before the claim, so a rejection writes no record (API-IDM-004).

import type { OrderState, PurchaseReason } from "@off-r39x/domain";
import {
  deriveOrderPurpose,
  evaluatePurchaseEligibility,
  isSaleName,
  isWithinSaleAmountLimit,
  ORDER_STATES,
} from "@off-r39x/domain";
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
import { orders } from "../schema/orders.ts";
import { transaction } from "../transaction.ts";
import { advanceUpdatedAtSql } from "../updated-at.ts";
import { entryConsumption, goodsConsumption } from "./purchase-consumption.ts";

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

export type GoodsPurchaseItemInput = {
  readonly kind: "GOODS";
  /** Lowercase canonical UUID (normalized by the caller's schema). */
  readonly goodsRef: string;
  /** 1 to 2147483647. */
  readonly quantity: number;
};

export type PurchaseItemInput = EntryPurchaseItemInput | GoodsPurchaseItemInput;

/** 1 to 50 items, no kind and reference twice. A GOODS item is allowed under API-PUR-CART-001 only. */
export type AcquirePurchaseAllocationInput = Omit<AcquireEntryAllocationInput, "items"> & {
  readonly items: readonly PurchaseItemInput[];
};

export type PurchaseStartOrderSummary = Omit<PurchaseOrderSummary, "purpose"> & {
  readonly purpose: "ENTRY_TICKET_PURCHASE" | "GOODS_PURCHASE" | "ENTRY_GOODS_PURCHASE";
};

export type PurchaseStartItemFailure = {
  readonly kind: "ENTRY" | "GOODS";
  /** The offeringRef of an ENTRY item, the goodsRef of a GOODS item. */
  readonly targetRef: string;
  readonly reasons: readonly PurchaseReason[];
};

export type PurchaseAllocationOrderCreate =
  | {
      readonly status: "created" | "replay" | "existing";
      readonly order: PurchaseStartOrderSummary;
    }
  | { readonly status: "reused" }
  | { readonly status: "rejected"; readonly itemFailures: readonly PurchaseStartItemFailure[] }
  /** The Order total is above BR-SAL-011 (UCR-030-006). Nothing was written and no replay record is kept. */
  | { readonly status: "total_over_limit" }
  | { readonly status: "commit_unknown" }
  | { readonly status: "unavailable" };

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
  | { readonly status: "total_over_limit" }
  | { readonly status: "commit_unknown" }
  | { readonly status: "unavailable" };

const QUERY_NAME = "entry_allocations.acquire_and_create_order";
const PURCHASE_QUERY_NAME = "purchase_allocations.acquire_and_create_order";
const CART_OPERATION = "API-PUR-CART-001";
const PURPOSES: readonly PurchaseStartOrderSummary["purpose"][] = [
  "ENTRY_TICKET_PURCHASE",
  "GOODS_PURCHASE",
  "ENTRY_GOODS_PURCHASE",
];
const SAVEPOINT = "entry_purchase_start";
const RESULT_TYPE = "ORDER";
const ENTRY_PURPOSE = "ENTRY_TICKET_PURCHASE";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_ITEMS = 50;
const MAX_QUANTITY = 2147483647;
const GOODS_READ_ATTEMPTS = 3;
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

function checkInput(input: unknown, allowGoods: boolean): AcquirePurchaseAllocationInput {
  requireExactKeys(
    input,
    ["principalProfileRef", "purchaseCauseKey", "items", "idempotency"],
    "input",
  );
  const value = input as AcquirePurchaseAllocationInput;
  requireUuid(value.principalProfileRef, "principalProfileRef");
  requireUuid(value.purchaseCauseKey, "purchaseCauseKey");
  if (!Array.isArray(value.items) || value.items.length < 1 || value.items.length > MAX_ITEMS)
    throw new RangeError(`items must hold 1 to ${MAX_ITEMS} entries`);
  const seen = new Set<string>();
  let hasGoods = false;
  for (let index = 0; index < value.items.length; index++) {
    const item: unknown = value.items[index];
    const kind = isRecord(item) ? item.kind : undefined;
    if (kind !== "ENTRY" && !(allowGoods && kind === "GOODS"))
      throw new RangeError(
        allowGoods ? "only ENTRY and GOODS items are supported" : "only ENTRY items are supported",
      );
    if (kind === "GOODS") hasGoods = true;
    const refField = kind === "GOODS" ? "goodsRef" : "offeringRef";
    requireExactKeys(item, ["kind", refField, "quantity"], "item");
    const entry = item as PurchaseItemInput;
    const ref = requireUuid(entry.kind === "GOODS" ? entry.goodsRef : entry.offeringRef, refField);
    // The same UUID under another kind is another item (API-PUR-CART-001: no kind + reference twice).
    const key = `${kind}:${ref}`;
    if (seen.has(key)) throw new RangeError("an item appears twice");
    seen.add(key);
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
  if (hasGoods && value.idempotency.operationId !== CART_OPERATION)
    throw new RangeError("a GOODS item is allowed under API-PUR-CART-001 only");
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

function toSummary(row: OrderRow, entryOnly: boolean): PurchaseStartOrderSummary {
  const purpose = PURPOSES.find((value) => value === row.purpose);
  if (purpose === undefined || (entryOnly && purpose !== ENTRY_PURPOSE))
    throw new Error("Order purpose mismatch");
  return {
    orderRef: row.publicRef,
    purpose,
    state: toOrderState(row.state),
    currency: row.currency,
    totalAmount: row.totalAmount,
  };
}

type Run = <Row extends object>(text: string, values: unknown[]) => Promise<Row[]>;

/**
 * Whether the Order's Items are exactly the input's (kind, reference, quantity) triples, in any order, one to
 * one. The same UUID under ENTRY and under GOODS is two items. The input has no repeated item (checkInput),
 * but the table does not forbid one, so a stored item that appears twice never matches.
 */
async function itemsMatch(
  run: Run,
  orderId: string,
  items: readonly PurchaseItemInput[],
): Promise<boolean> {
  const rows = await run<{ entry_ref: string | null; goods_ref: string | null; quantity: number }>(
    `SELECT e.public_ref::text AS entry_ref, g.public_ref::text AS goods_ref, oi.quantity
       FROM app.order_items oi
       LEFT JOIN app.entry_ticket_offerings e ON e.id = oi.entry_offering_id
       LEFT JOIN app.goods g ON g.id = oi.goods_id
      WHERE oi.order_id = $1::bigint`,
    [orderId],
  );
  if (rows.length !== items.length) return false;
  const wanted = new Map(
    items.map((item) => [
      item.kind === "GOODS" ? `GOODS:${item.goodsRef}` : `ENTRY:${item.offeringRef}`,
      item.quantity,
    ]),
  );
  for (const row of rows) {
    const key = row.goods_ref !== null ? `GOODS:${row.goods_ref}` : `ENTRY:${row.entry_ref}`;
    if (wanted.get(key) !== row.quantity) return false;
    wanted.delete(key);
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
  run: Run,
  profileId: string,
  input: AcquirePurchaseAllocationInput,
): Promise<{ row: OrderRow } | null> {
  const rows: OrderRow[] = await readRows(
    db.select(orderColumns).from(orders).where(eq(orders.purchaseCauseKey, input.purchaseCauseKey)),
  );
  const row = rows[0];
  if (row === undefined) return null;
  if (row.customerProfileId !== profileId) throw new Error("Purchase cause key of another Profile");
  if (!(await itemsMatch(run, row.id, input.items)))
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

type GoodsRow = {
  id: string;
  public_ref: string;
  name: string;
  unit_amount: string;
  currency: string;
  sale_control_state: "ENABLED" | "SUSPENDED";
  purchase_limit: number;
  sales_not_started: boolean;
  sales_closed: boolean;
  inventory_goods_id: string | null;
  saleable_capacity: number | null;
  held_quantity: number | null;
  committed_quantity: number | null;
  own_held: string;
  own_committed: string;
};

/** A row of the Goods read: the judgement time, and a Goods (a null id when no Goods row was found). */
type GoodsReadRow = Omit<GoodsRow, "id"> & {
  id: string | null;
  judged_at: string;
  version: string | null;
};

// One line of the Order: the price, currency and name are the Offering's or the Goods' (BR-SAL-001, -002).
type Line = {
  item: PurchaseItemInput;
  id: string;
  name: string;
  unitAmount: string;
  currency: string;
  amount: bigint;
};

// The eligibility input of one locked row; an Offering's capacity is its sales_capacity, a Goods' is its Inventory's.
function judgementTarget(row: OfferingRow | GoodsRow) {
  const goods = "saleable_capacity" in row;
  return {
    capacity: goods
      ? asInt(String(row.saleable_capacity), "saleable_capacity")
      : row.sales_capacity,
    heldQuantity: goods ? asInt(String(row.held_quantity), "held_quantity") : row.held_quantity,
    committedQuantity: goods
      ? asInt(String(row.committed_quantity), "committed_quantity")
      : row.committed_quantity,
    purchaseLimit: row.purchase_limit,
    ownHeldQuantity: asInt(row.own_held, "own_held"),
    ownCommittedQuantity: asInt(row.own_committed, "own_committed"),
    salesNotStarted: row.sales_not_started,
    salesClosed: row.sales_closed,
    saleControlState: row.sale_control_state,
    purchaseRouteMounted: true,
  };
}

type WorkOptions = { readonly entryOnly: boolean };

function narrowToEntry(result: PurchaseAllocationOrderCreate): EntryAllocationOrderCreate {
  if (result.status === "rejected") {
    return {
      status: "rejected",
      itemFailures: result.itemFailures.map((failure) => {
        if (failure.kind !== "ENTRY") throw new Error("Unexpected item failure kind");
        return { ...failure, kind: failure.kind };
      }),
    };
  }
  if ("order" in result) {
    if (result.order.purpose !== ENTRY_PURPOSE) throw new Error("Order purpose mismatch");
    return { status: result.status, order: { ...result.order, purpose: result.order.purpose } };
  }
  return result;
}

export function createEntryPurchaseRepository(pool: Pool) {
  /**
   * One run of the transaction body. `client` is the transaction's connection; errors from it are the
   * driver's own, so transaction() can classify them by SQLSTATE (retry, unavailable, constraint).
   */
  async function work(
    client: PoolClient,
    input: AcquirePurchaseAllocationInput,
    options: WorkOptions,
  ): Promise<PurchaseAllocationOrderCreate> {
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
      return { status: "replay", order: toSummary(row, options.entryOnly) };
    }
    const handle: TransportIdempotencyHandle = claim.handle;

    // 4. The record is only an aid: the cause key names the one Order of this purchase (API-IDM-001, -010).
    // This statement reads orders only, so the lock order seen from outside stays as documented.
    const found = await existingOrder(db, run, profile.id, input);
    if (found !== null) {
      // 4e. No business row changes, but the record is still written (API-IDM-004).
      await setTransportIdempotencyResult(client, handle, {
        type: RESULT_TYPE,
        refs: [found.row.publicRef],
      });
      return { status: "existing", order: toSummary(found.row, options.entryOnly) };
    }

    const entryRefs: string[] = [];
    const goodsRefs: string[] = [];
    for (const item of input.items) {
      if (item.kind === "GOODS") goodsRefs.push(item.goodsRef);
      else entryRefs.push(item.offeringRef);
    }

    // 5. Every Offering row lock, ID ascending (SPEC-100 §47). A ref that is found is public (plan Q12).
    // ORDER BY the bigint column: a bare `id` would name the text output column and lock "10" before "9".
    const lockedIds = (
      entryRefs.length === 0
        ? []
        : await run<{ id: string }>(
            `SELECT o.id::text AS id FROM app.entry_ticket_offerings o
              WHERE o.public_ref = ANY($1::uuid[]) ORDER BY o.id FOR UPDATE`,
            [entryRefs],
          )
    ).map((row) => row.id);

    // 5g. Every Goods Inventory row lock, goods_id ascending, after all Offerings (SPEC-100 §47, §40). OF i
    // locks the Inventory only: runtime has no UPDATE on goods, and the spec asks for no goods lock.
    const lockedGoodsIds = (
      goodsRefs.length === 0
        ? []
        : await run<{ goods_id: string }>(
            `SELECT i.goods_id::text AS goods_id FROM app.goods_inventory i JOIN app.goods g ON g.id = i.goods_id
              WHERE g.public_ref = ANY($1::uuid[]) ORDER BY i.goods_id FOR UPDATE OF i`,
            [goodsRefs],
          )
    ).map((row) => row.goods_id);

    // 6. The judgement input, read in separate statements after the locks so that the values are the committed
    // latest (BR-SAL-005). Every Item is judged at one time (FR-CRT-007, DI-030-013): the statement_timestamp() of
    // the Goods read, the time after the wait (BR-SAL-003). The Goods rows are the only ones read here that are not
    // locked, so their sale settings and the time come from the same statement. The Offerings, the Inventories and
    // the Profile's own consumption are locked from step 5 on and cannot change, so judging the Entry at that time
    // sees them as they were then. With no Goods Item, the Entry read uses its own statement_timestamp().
    // 6g. Goods: LEFT JOIN Inventory so that a missing Inventory row (a DB-GDS-001 violation) shows up. Only a
    // locked Inventory is judged: a Goods and Inventory committed after the lock statement is visible here but
    // unlocked, so it is left out and judged as not found, as an Offering created after step 5 is. The time comes
    // from a one-row source, so it is there even when no Goods row is found (the row then has a null id).
    // 6v. The read's snapshot is taken at its Bind but its time at its Execute, so a Goods change committed in between
    // is missed though it is before the time. A later statement has a later snapshot: an unchanged row version (xmin)
    // of every Goods read means the settings read were still the committed latest at the time. Otherwise read again.
    const goodsByRef = new Map<string, GoodsRow>();
    let judgedAt: string | undefined;
    for (let attempt = 1; goodsRefs.length > 0; attempt++) {
      goodsByRef.clear();
      const versions = new Map<string, string | null>();
      const refs = sql`${new Param(goodsRefs)}::uuid[]`;
      const ids = sql`${new Param(lockedGoodsIds)}::bigint[]`;
      const statement = dialect.sqlToQuery(sql`
        WITH own AS (${goodsConsumption(sql`${profile.id}::bigint`, ids)})
        SELECT t.at::text AS judged_at, g.id::text AS id, g.public_ref::text AS public_ref, g.name,
               g.unit_amount::text AS unit_amount, g.currency, g.sale_control_state, g.purchase_limit,
               t.at < g.sales_starts_at AS sales_not_started,
               t.at >= g.sales_ends_at AS sales_closed,
               i.goods_id::text AS inventory_goods_id, i.saleable_capacity,
               i.held_quantity, i.committed_quantity,
               coalesce(own.own_held, 0)::text AS own_held,
               coalesce(own.own_committed, 0)::text AS own_committed, g.xmin::text AS version
          FROM (SELECT statement_timestamp() AS at) t
          LEFT JOIN (app.goods g
                     LEFT JOIN app.goods_inventory i ON i.goods_id = g.id
                     LEFT JOIN own ON own.target_id = g.id)
            ON g.public_ref = ANY(${refs}) AND (i.goods_id IS NULL OR i.goods_id = ANY(${ids}))`);
      for (const row of await run<GoodsReadRow>(statement.sql, statement.params)) {
        judgedAt = row.judged_at;
        const { id } = row;
        if (id === null) continue;
        if (row.inventory_goods_id === null) throw new Error("Goods Inventory row missing");
        goodsByRef.set(row.public_ref, { ...row, id });
        versions.set(id, row.version);
      }
      if (versions.size === 0) break;
      const now = await run<{ id: string; version: string }>(
        "SELECT id::text AS id, xmin::text AS version FROM app.goods WHERE id = ANY($1::bigint[])",
        [[...versions.keys()]],
      );
      if (now.length === versions.size && now.every((row) => versions.get(row.id) === row.version))
        break;
      if (attempt === GOODS_READ_ATTEMPTS)
        throw new Error("Goods sale settings kept changing during the judgement read");
    }

    // 6e. The Entry read, judged at the Goods read's time (the text keeps the microseconds).
    const at = judgedAt === undefined ? sql`statement_timestamp()` : sql`${judgedAt}::timestamptz`;
    const byRef = new Map<string, OfferingRow>();
    if (lockedIds.length > 0) {
      const ids = sql`${new Param(lockedIds)}::bigint[]`;
      const statement = dialect.sqlToQuery(sql`
        WITH own AS (${entryConsumption(sql`${profile.id}::bigint`, ids)})
        SELECT o.id::text AS id, o.public_ref::text AS public_ref, o.name,
               o.unit_amount::text AS unit_amount, o.currency, o.sale_control_state,
               o.sales_capacity, o.held_quantity, o.committed_quantity, o.purchase_limit,
               ${at} < o.sales_starts_at AS sales_not_started,
               ${at} >= o.sales_ends_at AS sales_closed,
               coalesce(own.own_held, 0)::text AS own_held,
               coalesce(own.own_committed, 0)::text AS own_committed
          FROM app.entry_ticket_offerings o
          LEFT JOIN own ON own.target_id = o.id
         WHERE o.id = ANY(${ids})`);
      for (const row of await run<OfferingRow>(statement.sql, statement.params))
        byRef.set(row.public_ref, row);
    }

    // 6c. One currency per Order (PAY-ORD-006, BR-SAL-009, UCR-030-002), checked before the sale judgement so that
    // a mixed Cart is a defect (500) whatever the judgement would say. Only the rows read after the locks are
    // compared: a reference with no row is not a currency, and a replay, a reuse or an existing Order returned above.
    const readCurrencies = new Set<string>();
    for (const row of goodsByRef.values()) readCurrencies.add(row.currency);
    for (const row of byRef.values()) readCurrencies.add(row.currency);
    if (readCurrencies.size > 1) throw new Error("An Order has one currency");

    // 7. The same judgement as the eligibility Operation, on the locked values (BR-ORD-014: one failing
    // Item rejects the whole purchase). The purchase routes are mounted when this runs (plan Q5).
    const failures: PurchaseStartItemFailure[] = [];
    for (const item of input.items) {
      const [targetRef, row] =
        item.kind === "GOODS"
          ? [item.goodsRef, goodsByRef.get(item.goodsRef)]
          : [item.offeringRef, byRef.get(item.offeringRef)];
      const judged = evaluatePurchaseEligibility({
        kind: item.kind,
        requestedQuantity: item.quantity,
        target: row === undefined ? null : judgementTarget(row),
      });
      if (!judged.purchasable)
        failures.push({ kind: item.kind, targetRef, reasons: judged.reasons });
    }
    if (failures.length > 0) {
      // Back to before the claim: nothing was written, so the callback returns normally and the
      // transaction commits an empty change (a business rejection is not a database failure).
      await client.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`);
      return { status: "rejected", itemFailures: failures };
    }

    // 8. A state that cannot be written is a defect and throws before any write (SPEC-110 section 28): a Snapshot
    // name (BR-SAL-010) and a unit price (BR-SAL-011) are checked here rather than left to a CHECK's 23514, and the
    // messages carry no value. The order is currency (6c), judgement (7), name, unit price, then the total. Every
    // line's row was checked for one currency in step 6c.
    const lines: Line[] = input.items.map((item) => {
      const row =
        item.kind === "GOODS" ? goodsByRef.get(item.goodsRef) : byRef.get(item.offeringRef);
      if (row === undefined) throw new Error("Item target vanished under its lock");
      if (!isSaleName(row.name)) throw new Error("A sale name breaks BR-SAL-010");
      const unitAmount = BigInt(row.unit_amount);
      if (!isWithinSaleAmountLimit(unitAmount)) throw new Error("A unit amount breaks BR-SAL-011");
      return {
        item,
        id: row.id,
        name: row.name,
        unitAmount: row.unit_amount,
        currency: row.currency,
        amount: unitAmount * BigInt(item.quantity),
      };
    });
    const currency = lines[0]?.currency;
    if (currency === undefined) throw new Error("An Order has no Item");
    const total = lines.reduce((sum, line) => sum + line.amount, 0n);
    if (!isWithinSaleAmountLimit(total)) {
      // UCR-030-006: back to before the claim like a rejection, so no replay record stays and a resend with the
      // same key is judged again as a first request. The Order is never split.
      await client.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`);
      return { status: "total_over_limit" };
    }
    const derived = deriveOrderPurpose(lines.map((line) => line.item.kind));
    const purpose = PURPOSES.find((value) => value === derived);
    if (purpose === undefined || (options.entryOnly && purpose !== ENTRY_PURPOSE))
      throw new Error("Unexpected Order purpose");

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

    // 10. Order Items in input order; the price, currency and name are the target's (BR-SAL-001, -002).
    const isGoods = (line: Line): boolean => line.item.kind === "GOODS";
    const items = await run<{ id: string; line_no: number }>(
      `INSERT INTO app.order_items (order_id, purpose, line_no, quantity, unit_amount, currency,
                                    item_name_snapshot, entry_offering_id, goods_id)
       SELECT $1::bigint, $2, v.line_no, v.quantity, v.unit_amount, $3, v.name, v.offering_id, v.goods_id
         FROM unnest($4::int[], $5::int[], $6::bigint[], $7::text[], $8::bigint[], $9::bigint[])
              AS v(line_no, quantity, unit_amount, name, offering_id, goods_id)
        ORDER BY v.line_no
       RETURNING id::text AS id, line_no`,
      [
        order.id,
        purpose,
        currency,
        lines.map((_, index) => index + 1),
        lines.map((line) => line.item.quantity),
        lines.map((line) => line.unitAmount),
        lines.map((line) => line.name),
        lines.map((line) => (isGoods(line) ? null : line.id)),
        lines.map((line) => (isGoods(line) ? line.id : null)),
      ],
    );
    if (items.length !== lines.length) throw new Error("Order Item count mismatch");
    const itemIdByLine = new Map(items.map((row) => [row.line_no, row.id]));
    const withItemIds = lines.map((line, index) => {
      const itemId = itemIdByLine.get(index + 1);
      if (itemId === undefined) throw new Error("Order Item missing for a line");
      return { line, itemId };
    });
    const entryLines = withItemIds.filter((entry) => !isGoods(entry.line));
    const goodsLines = withItemIds.filter((entry) => isGoods(entry.line));

    // 10v. The Order total is the sum of the generated line totals (DB-MNY-001, DB-ORD-003).
    const sum = (
      await run<{ total: string }>(
        "SELECT sum(line_total_amount)::text AS total FROM app.order_items WHERE order_id = $1::bigint",
        [order.id],
      )
    )[0];
    if (sum?.total !== total.toString())
      throw new Error("Order total differs from its line totals");

    // 10g. One Goods Order Item per Goods line, PENDING_PAYMENT, for the Order's Customer (DB-GDS-002).
    if (goodsLines.length > 0) {
      const made = await client.query(
        `INSERT INTO app.goods_order_items (order_item_id, order_id, order_purpose, customer_profile_id,
                                            goods_id, state)
         SELECT v.item_id, $1::bigint, $2, $3::bigint, v.goods_id, 'PENDING_PAYMENT'
           FROM unnest($4::bigint[], $5::bigint[]) AS v(item_id, goods_id)
          ORDER BY v.item_id`,
        [
          order.id,
          purpose,
          profile.id,
          goodsLines.map((entry) => entry.itemId),
          goodsLines.map((entry) => entry.line.id),
        ],
      );
      if (made.rowCount !== goodsLines.length) throw new Error("Goods Order Item count mismatch");
    }

    // 11. Each counter moves once, in the same UPDATE as updated_at (DB-ENT-002, DB-TIM-003, DB-TIM-004).
    //     updated_at moves past its old millisecond, so an expected_updated_at read before it no longer matches.
    if (entryLines.length > 0) {
      const counted = await client.query(
        `UPDATE app.entry_ticket_offerings o
            SET held_quantity = o.held_quantity + v.qty, updated_at = ${advanceUpdatedAtSql("o.updated_at")}
           FROM unnest($1::bigint[], $2::int[]) AS v(id, qty)
          WHERE o.id = v.id`,
        [
          entryLines.map((entry) => entry.line.id),
          entryLines.map((entry) => entry.line.item.quantity),
        ],
      );
      if (counted.rowCount !== entryLines.length)
        throw new Error("Offering counter update count mismatch");
    }

    // 11g. The Goods Inventory counters (DB-GDS-003, DB-TIM-003, DB-TIM-004), once per Goods.
    if (goodsLines.length > 0) {
      const counted = await client.query(
        `UPDATE app.goods_inventory i
            SET held_quantity = i.held_quantity + v.qty, updated_at = ${advanceUpdatedAtSql("i.updated_at")}
           FROM unnest($1::bigint[], $2::int[]) AS v(id, qty)
          WHERE i.goods_id = v.id`,
        [
          goodsLines.map((entry) => entry.line.id),
          goodsLines.map((entry) => entry.line.item.quantity),
        ],
      );
      if (counted.rowCount !== goodsLines.length)
        throw new Error("Inventory counter update count mismatch");
    }

    // 12. One HELD Allocation per Item, with the Item's quantity (DB-ENT-001, BR-TKT-002).
    if (entryLines.length > 0) {
      const allocated = await client.query(
        `INSERT INTO app.entry_sales_allocations (order_item_id, order_id, purpose, offering_id, quantity, state)
         SELECT v.item_id, $1::bigint, $2, v.offering_id, v.quantity, 'HELD'
           FROM unnest($3::bigint[], $4::bigint[], $5::int[]) AS v(item_id, offering_id, quantity)
          ORDER BY v.item_id`,
        [
          order.id,
          purpose,
          entryLines.map((entry) => entry.itemId),
          entryLines.map((entry) => entry.line.id),
          entryLines.map((entry) => entry.line.item.quantity),
        ],
      );
      if (allocated.rowCount !== entryLines.length) throw new Error("Allocation count mismatch");
    }

    // 12g. One HELD Goods Allocation per Goods Order Item, with the line's quantity (DB-GDS-003).
    if (goodsLines.length > 0) {
      const allocated = await client.query(
        `INSERT INTO app.goods_sales_allocations (goods_order_item_id, goods_id, quantity, state)
         SELECT v.item_id, v.goods_id, v.quantity, 'HELD'
           FROM unnest($1::bigint[], $2::bigint[], $3::int[]) AS v(item_id, goods_id, quantity)
          ORDER BY v.item_id`,
        [
          goodsLines.map((entry) => entry.itemId),
          goodsLines.map((entry) => entry.line.id),
          goodsLines.map((entry) => entry.line.item.quantity),
        ],
      );
      if (allocated.rowCount !== goodsLines.length)
        throw new Error("Goods Allocation count mismatch");
    }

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

  async function start(
    input: AcquirePurchaseAllocationInput,
    queryName: string,
    options: WorkOptions,
  ): Promise<PurchaseAllocationOrderCreate> {
    try {
      const done = await transaction(pool, (client) => work(client, input, options), { queryName });
      return done.status === "committed" ? done.value : { status: "commit_unknown" };
    } catch (error) {
      if (isDatabaseTemporaryFailure(error)) return { status: "unavailable" };
      // A 23505 (uq_orders_purchase_cause_key included) is thrown as it is, like every other constraint
      // violation (REL-DB-002). A Profile's own requests are serialized by the Profile lock and step 4
      // reads an existing Order after it, so the same Profile never reaches this INSERT conflict; only
      // another Profile can, and that is a defect (review F-6, decision 2026-11-28).
      throw error;
    }
  }

  return {
    /**
     * Starts an Entry purchase in one transaction (plan §4.2). `created` is a new Order; `replay` the same
     * key and content again; `existing` the Order the cause key already names (the record was lost);
     * `reused` the same key with other content (nothing written); `rejected` one or more Items cannot be
     * bought (nothing written, every failing Item listed in input order); `total_over_limit` the Order total
     * would exceed the amount limit (BR-SAL-011; nothing written, no replay record, answered as 422);
     * `commit_unknown` a lost COMMIT answer (the caller reconciles by retrying the same key); `unavailable` a
     * temporary database failure. Defects (malformed input, a missing Profile, mixed currencies, a Snapshot
     * name or unit amount that breaks BR-SAL-010 / BR-SAL-011, 23514, a cause key of another Profile, a
     * missing privilege) throw.
     */
    async acquireEntryAllocationAndCreateOrder(
      rawInput: AcquireEntryAllocationInput,
    ): Promise<EntryAllocationOrderCreate> {
      const input = checkInput(rawInput, false);
      return narrowToEntry(await start(input, QUERY_NAME, { entryOnly: true }));
    },

    /**
     * The same transaction for Entry and Goods items (PR-L1-2c-2): Entry only, Goods only or mixed, all or
     * nothing. Results and defects are as for acquireEntryAllocationAndCreateOrder; a missing Goods Inventory
     * row also throws (DB-GDS-001). A GOODS item needs `API-PUR-CART-001`.
     */
    async acquirePurchaseAllocationsAndCreateOrder(
      rawInput: AcquirePurchaseAllocationInput,
    ): Promise<PurchaseAllocationOrderCreate> {
      const input = checkInput(rawInput, true);
      return start(input, PURCHASE_QUERY_NAME, { entryOnly: false });
    },
  };
}
