// SPEC-070 §11-§13 (PAY-CHK-*), SPEC-100 §20-§21 and §46-§49 (DB-PAY-001..004, DB-TXN-003), SPEC-110 §29
// API-CHK-001 steps 1-5 ("transaction A") and 8-11 ("transaction B"), SPEC-150 §21 (REL-PAY-013): the Checkout Attempt
// of a PREPARED Order and the Payment Binding that moves the Order to AWAITING_PAYMENT. Database work only: this
// module never calls Stripe or any provider and imports none (DEV-DB-010); the service (PR-L1-3c) calls the provider
// between prepare and bind, and the reconciliation (PR-L1-3d) resolves an unknown result. Each method is one
// transaction. No log event is added: transaction() logs, and the service logs the result kinds.
//
// Lock order (SPEC-100 §47, plan D-1): Order FOR UPDATE -> the Attempt FOR UPDATE. The replay record of
// API-CHK-001 is claimed first, before any business row is locked (DB-IDM-002: this Operation does not lock the
// Profile), inside a savepoint so that a result that wrote nothing takes the record back (API-IDM-004).
//
// An unknown result is never replaced: an Attempt that is UNKNOWN, or PENDING for more than 60 seconds (exactly 60 is still in progress)
// (REL-PAY-013), is answered `unresolved` and no new Attempt or Stripe idempotency key is made (REL-PAY-004).
// Whether the Order still holds its resources (PAY-CHK-013) and the sales conditions (PAY-CHK-010) are judged only where the call
// would start the Provider: no Attempt, a FAILED one, a PENDING one whose origin is not recorded. An Attempt with a recorded
// origin (PENDING, UNKNOWN) is answered from the Attempt whether or not the Allocation is held (SPEC-110 section 29, UCR-110-023).
// Results carry no Checkout URL and no Internal ID; the Session ID is returned only by the server-internal `active`
// answer. A Karaoke Order fails closed (an error), because its Hold and Slot are not locked here (plan Q7).
//
// Time (plan D-7, D-9..D-12). What is recorded uses transaction_timestamp(). Every judgement that needs "now" reads
// clock_timestamp() once, in a statement of its own that takes no lock and is sent after the locks are held (a wait
// for a lock therefore counts; the lock statements themselves never read the clock), through a MATERIALIZED CTE so
// that the whole statement uses one value. A prepare attempt reads it at most once (the active Binding, the 60 second
// judgement and the sales conditions are exclusive branches). The process's monotonic clock is read (a) once before the
// transaction of prepare, giving the 30 second provider-call deadline of SPEC-150 section 21.1 (never re-read by a retry), and
// (b) directly before the statement that reads clock_timestamp() for an `active`, `bound` or `already_bound` answer, giving
// the deadline of the Checkout URL return (SPEC-110 section 29 steps 3 and 12), re-read as a pair on every retry. This module
// only returns these values; the service (PR-L1-3c) checks them.

import { randomUUID } from "node:crypto";
import type { OrderState } from "@off-r39x/domain";
import {
  CHECKOUT_PROVIDER_CALL_BUDGET_MS,
  CHECKOUT_SESSION_LIFETIME_SECONDS,
  checkoutSessionExpiresAt,
  ORDER_STATES,
} from "@off-r39x/domain";
import type { Pool, PoolClient } from "pg";
import { isDatabaseTemporaryFailure } from "../errors.ts";
import {
  claimTransportIdempotency,
  setTransportIdempotencyResult,
  type TransportIdempotencyHandle,
} from "../idempotency-records.ts";
import { transaction } from "../transaction.ts";
import { timestampWireSql } from "../updated-at.ts";

// ---- public types ----

export type PrepareCheckoutAttemptInput = {
  /** Lowercase canonical UUID of the Order. */
  readonly orderRef: string;
  /** The verified Principal's Business Profile reference, never a client value. */
  readonly principalProfileRef: string;
  /** API-CHK-001's replay record (digests only). Omitted by a caller whose record is written elsewhere. */
  readonly idempotency?: {
    readonly operationId: "API-CHK-001";
    readonly keyDigest: Uint8Array;
    readonly requestDigest: Uint8Array;
  };
};

/** What the service sends to the provider; the service adds the redirect URLs from its configuration. */
export type CheckoutProviderRequestSnapshot = {
  readonly idempotencyKey: string;
  readonly orderRef: string;
  readonly attemptRef: string;
  readonly currency: string;
  readonly lineItems: readonly {
    readonly name: string;
    readonly unitAmount: number;
    readonly quantity: number;
  }[];
  /** Epoch seconds: checkoutSessionExpiresAt(provider_request_started_at). */
  readonly expiresAt: number;
  readonly businessCauseRef: string;
};

type RecordFlag = {
  /** Present only when the input carried `idempotency`: whether this transaction wrote the replay record. */
  readonly recordWritten?: boolean;
};

/**
 * A deadline on the monotonic clock (the same clock as the factory's `monotonicNow`), in ms. The service checks
 * `monotonicNow() < urlReturnDeadlineMs` directly before it returns a Checkout URL (SPEC-110 §29 steps 3 and 12).
 */
type UrlReturnDeadline = { readonly urlReturnDeadlineMs: number };

export type CheckoutAttemptPrepare =
  | ({
      readonly status: "start";
      readonly mode: "created" | "resumed" | "new_attempt";
      readonly attemptRef: string;
      readonly request: CheckoutProviderRequestSnapshot;
      /**
       * A deadline on the monotonic clock, in ms: the value read before the transaction + 30,000 (SPEC-150 §21.1). The
       * service does not call the provider after it (SPEC-110 §29 step 6).
       */
      readonly providerCallDeadlineMs: number;
    } & RecordFlag)
  | ({
      readonly status: "active";
      readonly orderRef: string;
      readonly attemptRef: string;
      readonly sessionId: string;
      /** UTC ISO string; `out-of-range` for a stored instant SPEC-110 §10 cannot express (the response schema refuses it). */
      readonly paymentDeadline: string;
      /** Whether the Payment Deadline is still ahead of the database clock. */
      readonly usable: boolean;
    } & UrlReturnDeadline &
      RecordFlag)
  | ({ readonly status: "in_progress"; readonly attemptRef: string } & RecordFlag)
  | ({
      readonly status: "unresolved";
      readonly attemptRef: string;
      readonly creationResult: "UNKNOWN" | "SUCCEEDED";
      /** True when this call turned an old PENDING Attempt into UNKNOWN (REL-PAY-013). */
      readonly converted: boolean;
    } & RecordFlag)
  | ({
      readonly status: "not_activatable";
      readonly reason: "RESOURCES_NOT_HELD" | "SALES_RULE";
    } & RecordFlag)
  | ({ readonly status: "state_conflict"; readonly state: OrderState } & RecordFlag)
  | ({ readonly status: "not_found" } & RecordFlag)
  | { readonly status: "reused" }
  | { readonly status: "commit_unknown" }
  | { readonly status: "unavailable" };

export type RecordCheckoutAttemptResultInput = {
  readonly orderRef: string;
  readonly attemptRef: string;
  readonly result: "FAILED" | "UNKNOWN";
  /** A code token such as a provider error code or a bind reason: ^[A-Z][A-Z0-9_]{0,63}$. */
  readonly errorCode: string;
  /**
   * With UNKNOWN only: change nothing unless the Attempt is still PENDING (`unchanged` otherwise). For the note after a failed
   * transaction B (SPEC-110 section 29 branch 4), not for the provider's own outcome (branch 7).
   */
  readonly onlyIfPending?: true;
};

export type CheckoutAttemptRecord =
  | {
      readonly status: "recorded";
      /**
       * The result before this record: PENDING, or UNKNOWN for an UNKNOWN record on an Attempt that was already UNKNOWN
       * (SPEC-110 section 29 branch 7). Only a record from PENDING to UNKNOWN opens an unknown result (SPEC-160 section 22).
       */
      readonly previous: "PENDING" | "UNKNOWN";
    }
  | {
      readonly status: "unchanged";
      readonly creationResult: "PENDING" | "SUCCEEDED" | "FAILED" | "UNKNOWN";
    }
  | { readonly status: "commit_unknown" }
  | { readonly status: "unavailable" };

export type BindCheckoutInput = {
  readonly orderRef: string;
  readonly attemptRef: string;
  readonly session: {
    /** ^cs_[A-Za-z0-9_]+$, 255 characters or fewer. */
    readonly sessionId: string;
    /** Epoch seconds. */
    readonly createdAt: number;
    /** Epoch seconds, as Stripe answered (step 9 refuses one that is not at least 30 minutes after createdAt: EXPIRY_MISMATCH). */
    readonly expiresAt: number;
    readonly amountTotal: number;
    /** Upper case ISO 4217 code. */
    readonly currency: string;
  };
};

export type CheckoutBindReason =
  | "AMOUNT_MISMATCH"
  | "CURRENCY_MISMATCH"
  | "EXPIRY_MISMATCH"
  | "DEADLINE_PASSED"
  | "RESOURCES_NOT_HELD"
  | "ORDER_NOT_PREPARED"
  | "SESSION_MISMATCH"
  | "ATTEMPT_NOT_BINDABLE";

export type CheckoutBind =
  | ({
      readonly status: "bound";
      readonly orderRef: string;
      /** UTC ISO string (SPEC-110 §10); `out-of-range` for an instant it cannot express (the response schema refuses it). */
      readonly paymentDeadline: string;
    } & UrlReturnDeadline)
  | ({
      readonly status: "already_bound";
      readonly orderRef: string;
      readonly paymentDeadline: string;
    } & UrlReturnDeadline)
  | {
      readonly status: "not_bound";
      readonly reason: CheckoutBindReason;
      /**
       * Whether this transaction moved the Attempt from PENDING to UNKNOWN (plan Q3). False for an Attempt that was
       * already UNKNOWN, whose reason code is only updated, so the caller reports the start of UNKNOWN once.
       */
      readonly attemptMarkedUnknown: boolean;
      readonly expected?: { readonly amount: string; readonly currency: string };
      readonly observed?: { readonly amount: string; readonly currency: string };
    }
  | { readonly status: "commit_unknown" }
  | { readonly status: "unavailable" };

// ---- constants and input checks ----

const PREPARE_QUERY_NAME = "checkout_attempts.prepare";
const BIND_QUERY_NAME = "checkout_attempts.bind_and_await_payment";
const RECORD_QUERY_NAME = "checkout_attempts.record_result";
const SAVEPOINT = "checkout_attempt_prepare";
const BIND_SAVEPOINT = "checkout_attempt_bind";
const RESULT_TYPE = "ORDER";
const CHECKOUT_OPERATION = "API-CHK-001";
const KEY_PREFIX = "r39x-checkout-";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SESSION_ID = /^cs_[A-Za-z0-9_]+$/;
const CURRENCY = /^[A-Z]{3}$/;
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const MAX_SESSION_ID_LENGTH = 255;
/** SPEC-150 REL-PAY-013: a PENDING Attempt strictly older than this (exactly this long is still in progress) is an unknown result. */
const STALE_PENDING_SECONDS = 60;
export const SERVED_PURPOSES = ["ENTRY_TICKET_PURCHASE", "GOODS_PURCHASE", "ENTRY_GOODS_PURCHASE"];

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function requireExactKeys(value: unknown, keys: readonly string[], field: string): void {
  if (!isRecord(value)) throw new RangeError(`${field} must be an object`);
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index]))
    throw new RangeError(`${field} has an unexpected or missing field`);
}

export const requireUuid = (value: unknown, field: string): string => {
  if (typeof value !== "string" || !UUID.test(value))
    throw new RangeError(`${field} must be a lowercase UUID`);
  return value;
};

const requireDigest = (value: unknown, field: string): void => {
  if (!(value instanceof Uint8Array) || value.length !== 32)
    throw new RangeError(`${field} must be 32 bytes`);
};

export const requireSafeInteger = (value: unknown, field: string, minimum: number): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum)
    throw new RangeError(`${field} must be a safe integer of at least ${minimum}`);
  return value;
};

function checkPrepareInput(input: unknown): PrepareCheckoutAttemptInput {
  if (!isRecord(input)) throw new RangeError("input must be an object");
  requireExactKeys(
    input,
    "idempotency" in input
      ? ["orderRef", "principalProfileRef", "idempotency"]
      : ["orderRef", "principalProfileRef"],
    "input",
  );
  const value = input as PrepareCheckoutAttemptInput;
  requireUuid(value.orderRef, "orderRef");
  requireUuid(value.principalProfileRef, "principalProfileRef");
  if (value.idempotency !== undefined) {
    requireExactKeys(
      value.idempotency,
      ["operationId", "keyDigest", "requestDigest"],
      "idempotency",
    );
    if (value.idempotency.operationId !== CHECKOUT_OPERATION)
      throw new RangeError("operationId must be API-CHK-001");
    requireDigest(value.idempotency.keyDigest, "keyDigest");
    requireDigest(value.idempotency.requestDigest, "requestDigest");
  }
  return value;
}

function checkRecordInput(input: unknown): RecordCheckoutAttemptResultInput {
  if (!isRecord(input)) throw new RangeError("input must be an object");
  const keys = ["orderRef", "attemptRef", "result", "errorCode"];
  requireExactKeys(input, "onlyIfPending" in input ? [...keys, "onlyIfPending"] : keys, "input");
  const value = input as RecordCheckoutAttemptResultInput;
  requireUuid(value.orderRef, "orderRef");
  requireUuid(value.attemptRef, "attemptRef");
  if (value.result !== "FAILED" && value.result !== "UNKNOWN")
    throw new RangeError("result must be FAILED or UNKNOWN");
  if (typeof value.errorCode !== "string" || !ERROR_CODE.test(value.errorCode))
    throw new RangeError("errorCode must be an upper case code token");
  if ("onlyIfPending" in value && (value.onlyIfPending !== true || value.result !== "UNKNOWN"))
    throw new RangeError("onlyIfPending must be true and is for UNKNOWN only");
  return value;
}

function checkBindInput(input: unknown): BindCheckoutInput {
  requireExactKeys(input, ["orderRef", "attemptRef", "session"], "input");
  const value = input as BindCheckoutInput;
  requireUuid(value.orderRef, "orderRef");
  requireUuid(value.attemptRef, "attemptRef");
  requireExactKeys(
    value.session,
    ["sessionId", "createdAt", "expiresAt", "amountTotal", "currency"],
    "session",
  );
  const { session } = value;
  if (
    typeof session.sessionId !== "string" ||
    session.sessionId.length > MAX_SESSION_ID_LENGTH ||
    !SESSION_ID.test(session.sessionId)
  )
    throw new RangeError("sessionId must be a Checkout Session ID");
  // No order of the two is required here: created + 30 minutes <= expires_at is step 9 of transaction B, which refuses a Session that
  // does not meet it (also one created at or after its expiry) as EXPIRY_MISMATCH (SPEC-110 section 29 step 9, PR #175 review 3).
  requireSafeInteger(session.createdAt, "createdAt", 1);
  requireSafeInteger(session.expiresAt, "expiresAt", 1);
  requireSafeInteger(session.amountTotal, "amountTotal", 0);
  if (typeof session.currency !== "string" || !CURRENCY.test(session.currency))
    throw new RangeError("currency must be an upper case ISO 4217 code");
  return value;
}

// ---- row helpers ----

export type Run = <Row extends object>(text: string, values: unknown[]) => Promise<Row[]>;

export type OrderRow = {
  id: string;
  public_ref: string;
  state: string;
  purpose: string;
  currency: string;
  total_amount: string;
  purchase_cause_key: string;
};

export const ORDER_COLUMNS = `o.id::text AS id, o.public_ref::text AS public_ref, o.state, o.purpose, o.currency,
       o.total_amount::text AS total_amount, o.purchase_cause_key::text AS purchase_cause_key`;

function toOrderState(value: string): OrderState {
  const found = ORDER_STATES.find((state) => state === value);
  if (found === undefined) throw new Error("Unknown Order state");
  return found;
}

/** A Karaoke Order (or an unknown Purpose) is refused: its Hold and Slot are not locked here (plan Q7). */
function requireServedPurpose(order: OrderRow): void {
  if (!SERVED_PURPOSES.includes(order.purpose))
    throw new Error("Checkout is not supported for this Order purpose");
}

/** DB-ORD-003: the Order total is the sum of its Items, and there is at least one Item. A difference is a defect. */
export async function requireConsistentTotal(run: Run, order: OrderRow): Promise<void> {
  const sum = (
    await run<{ total: string | null; items: number }>(
      `SELECT sum(line_total_amount)::text AS total, count(*)::int AS items
         FROM app.order_items WHERE order_id = $1::bigint`,
      [order.id],
    )
  )[0];
  if (sum === undefined || sum.items < 1 || sum.total !== order.total_amount)
    throw new Error("Order total differs from its line totals");
}

/**
 * Every Entry Allocation and Goods Allocation of the Order is HELD and every Goods Order Item is PENDING_PAYMENT,
 * one to one with the Order Items (PAY-CHK-013). Read under the Order lock, which the release path takes too.
 */
export async function resourcesHeld(run: Run, orderId: string): Promise<boolean> {
  const row = (
    await run<{ held: boolean }>(
      `SELECT (entry_items = entry_allocations AND entry_items = entry_held
               AND goods_items = goods_lines AND goods_items = goods_pending
               AND goods_items = goods_allocations AND goods_items = goods_allocations_held) AS held
         FROM (SELECT
           (SELECT count(*) FROM app.order_items WHERE order_id = $1::bigint AND entry_offering_id IS NOT NULL) AS entry_items,
           (SELECT count(*) FROM app.entry_sales_allocations WHERE order_id = $1::bigint) AS entry_allocations,
           (SELECT count(*) FROM app.entry_sales_allocations WHERE order_id = $1::bigint AND state = 'HELD') AS entry_held,
           (SELECT count(*) FROM app.order_items WHERE order_id = $1::bigint AND goods_id IS NOT NULL) AS goods_lines,
           (SELECT count(*) FROM app.goods_order_items WHERE order_id = $1::bigint) AS goods_items,
           (SELECT count(*) FROM app.goods_order_items WHERE order_id = $1::bigint AND state = 'PENDING_PAYMENT') AS goods_pending,
           (SELECT count(*) FROM app.goods_sales_allocations a
              JOIN app.goods_order_items i ON i.order_item_id = a.goods_order_item_id
             WHERE i.order_id = $1::bigint) AS goods_allocations,
           (SELECT count(*) FROM app.goods_sales_allocations a
              JOIN app.goods_order_items i ON i.order_item_id = a.goods_order_item_id
             WHERE i.order_id = $1::bigint AND a.state = 'HELD') AS goods_allocations_held
         ) counts`,
      [orderId],
    )
  )[0];
  if (row === undefined) throw new Error("Resource count returned no row");
  return row.held;
}

/**
 * The sales conditions a new Attempt needs (PAY-CHK-010, UCR-070-002): for every Order Item the sales period
 * (half-open) and the Sale Control only. Capacity, stock and Purchase Limit are not judged again (BR-SAL-007). No
 * lock is taken; every Item is judged at one clock_timestamp() (a MATERIALIZED CTE is evaluated once, where a
 * subquery that holds a volatile function could be evaluated again per Item), read after the locks (plan D-12).
 */
async function salesConditionsHold(run: Run, orderId: string): Promise<boolean> {
  const row = (
    await run<{ failing: number }>(
      `WITH t AS MATERIALIZED (SELECT clock_timestamp() AS at)
       SELECT count(*) FILTER (WHERE NOT coalesce(
                coalesce(e.sale_control_state, g.sale_control_state) = 'ENABLED'
                AND t.at >= coalesce(e.sales_starts_at, g.sales_starts_at)
                AND t.at < coalesce(e.sales_ends_at, g.sales_ends_at), false))::int AS failing
         FROM app.order_items oi
         CROSS JOIN t
         LEFT JOIN app.entry_ticket_offerings e ON e.id = oi.entry_offering_id
         LEFT JOIN app.goods g ON g.id = oi.goods_id
        WHERE oi.order_id = $1::bigint`,
      [orderId],
    )
  )[0];
  if (row === undefined) throw new Error("Sales condition read returned no row");
  return row.failing === 0;
}

export type AttemptRow = {
  id: string;
  public_ref: string;
  attempt_no: number;
  creation_result: "PENDING" | "SUCCEEDED" | "FAILED" | "UNKNOWN";
  stripe_idempotency_key: string;
  started_ms: string | null;
};

export const ATTEMPT_COLUMNS = `id::text AS id, public_ref::text AS public_ref, attempt_no, creation_result,
       stripe_idempotency_key,
       floor(extract(epoch FROM provider_request_started_at) * 1000)::text AS started_ms`;

/**
 * REL-PAY-013: is the PENDING Attempt older than 60 seconds (exactly 60 is not)? A statement of its own, sent after the
 * Order and Attempt locks are held: the lock statements do not read the clock, because the target list of a
 * SELECT ... FOR UPDATE is evaluated before the wait for the row lock. It takes no lock (the row is already ours).
 */
async function pendingIsStale(run: Run, attemptId: string): Promise<boolean> {
  const row = (
    await run<{ stale: boolean }>(
      `WITH n AS MATERIALIZED (SELECT clock_timestamp() AS now)
       SELECT (a.provider_request_started_at < n.now - make_interval(secs => ${STALE_PENDING_SECONDS})) AS stale
         FROM app.checkout_attempts a CROSS JOIN n
        WHERE a.id = $1::bigint`,
      [attemptId],
    )
  )[0];
  if (row === undefined) throw new Error("Stale judgement returned no row");
  return row.stale;
}

/** The time left (ms, cut down; negative when past) from the database's clock_timestamp() to a deadline, one value. */
export const REMAINING_MS = `floor(extract(epoch FROM (%d - n.now)) * 1000)::bigint::text`;
export const remainingMs = (deadline: string): string => REMAINING_MS.replace("%d", deadline);

export const toMs = (text: string | null, field: string): number => {
  const value = Number(text);
  if (text === null || !Number.isSafeInteger(value))
    throw new Error(`${field} is not a safe integer`);
  return value;
};

/** The provider input of an Attempt that was started (plan step 9): the Order Items as stored, in line order. */
export async function requestSnapshot(
  run: Run,
  order: OrderRow,
  attempt: { publicRef: string; key: string; startedMs: number },
): Promise<CheckoutProviderRequestSnapshot> {
  const lines = await run<{ name: string; unit_amount: string; quantity: number }>(
    `SELECT item_name_snapshot AS name, unit_amount::text AS unit_amount, quantity
       FROM app.order_items WHERE order_id = $1::bigint ORDER BY line_no`,
    [order.id],
  );
  return {
    idempotencyKey: attempt.key,
    orderRef: order.public_ref,
    attemptRef: attempt.publicRef,
    currency: order.currency,
    lineItems: lines.map((line) => {
      const unitAmount = Number(line.unit_amount);
      if (!Number.isSafeInteger(unitAmount)) throw new Error("unit_amount is not a safe integer");
      return { name: line.name, unitAmount, quantity: line.quantity };
    }),
    expiresAt: checkoutSessionExpiresAt(attempt.startedMs),
    businessCauseRef: order.purchase_cause_key,
  };
}

type Outcome = { result: CheckoutAttemptPrepare; wrote: boolean };

export type Monotonic = () => number;

/** A clock that does not return a finite number is a defect (plan D-10). */
export function readMonotonic(monotonic: Monotonic): number {
  const value = monotonic();
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new Error("monotonicNow returned a value that is not a finite number");
  return value;
}

/** Transaction A steps 2-9, after the record claim: the decision on the locked Order. */
async function decide(
  run: Run,
  input: PrepareCheckoutAttemptInput,
  clock: { readonly anchorMs: number; readonly monotonic: Monotonic },
): Promise<Outcome> {
  // 2. The Order, locked, with the owner condition: another Customer's Order is as absent as a missing one.
  const order = (
    await run<OrderRow>(
      `SELECT ${ORDER_COLUMNS}
         FROM app.orders o JOIN app.business_profiles p ON p.id = o.customer_profile_id
        WHERE o.public_ref = $1::uuid AND p.public_ref = $2::uuid
          FOR UPDATE OF o`,
      [input.orderRef, input.principalProfileRef],
    )
  )[0];
  if (order === undefined) return { result: { status: "not_found" }, wrote: false };
  // 3. Karaoke fails closed (an error, not a result).
  requireServedPurpose(order);

  // 4. The Order state.
  const state = toOrderState(order.state);
  if (state === "AWAITING_PAYMENT") {
    // The monotonic clock is read directly before the statement that reads clock_timestamp(), after the Order lock
    // (SPEC-110 §29 step 3). The deadline is at or before the database clock: not usable.
    const mono = readMonotonic(clock.monotonic);
    const binding = (
      await run<{
        session_id: string;
        deadline: string;
        usable: boolean;
        remaining_ms: string;
        attempt_ref: string;
      }>(
        `WITH n AS MATERIALIZED (SELECT clock_timestamp() AS now)
         SELECT b.stripe_checkout_session_id AS session_id,
                ${timestampWireSql("b.payment_deadline_at")} AS deadline,
                (b.payment_deadline_at > n.now) AS usable,
                ${remainingMs("b.payment_deadline_at")} AS remaining_ms,
                a.public_ref::text AS attempt_ref
           FROM n CROSS JOIN app.payment_bindings b
           JOIN app.checkout_attempts a ON a.id = b.checkout_attempt_id
          WHERE b.order_id = $1::bigint AND b.is_active`,
        [order.id],
      )
    )[0];
    if (binding === undefined)
      throw new Error("AWAITING_PAYMENT Order has no active Payment Binding");
    return {
      result: {
        status: "active",
        orderRef: order.public_ref,
        attemptRef: binding.attempt_ref,
        sessionId: binding.session_id,
        paymentDeadline: binding.deadline,
        usable: binding.usable,
        urlReturnDeadlineMs: mono + toMs(binding.remaining_ms, "remaining_ms"),
      },
      wrote: false,
    };
  }
  if (state !== "PREPARED") return { result: { status: "state_conflict", state }, wrote: false };

  // 5. A PREPARED Order never has an active Binding.
  const stray = await run(
    "SELECT 1 FROM app.payment_bindings WHERE order_id = $1::bigint AND is_active",
    [order.id],
  );
  if (stray.length > 0) throw new Error("PREPARED Order has an active Payment Binding");

  // 6. The newest Attempt, locked after the Order.
  const latest = (
    await run<AttemptRow>(
      `SELECT ${ATTEMPT_COLUMNS} FROM app.checkout_attempts
        WHERE order_id = $1::bigint ORDER BY attempt_no DESC LIMIT 1 FOR UPDATE`,
      [order.id],
    )
  )[0];

  const started = async (
    mode: "created" | "resumed" | "new_attempt",
    attempt: { publicRef: string; key: string; startedMs: string | null },
  ): Promise<Outcome> => ({
    result: {
      status: "start",
      mode,
      attemptRef: attempt.publicRef,
      request: await requestSnapshot(run, order, {
        publicRef: attempt.publicRef,
        key: attempt.key,
        startedMs: toMs(attempt.startedMs, "provider_request_started_at"),
      }),
      providerCallDeadlineMs: clock.anchorMs + CHECKOUT_PROVIDER_CALL_BUDGET_MS,
    },
    wrote: true,
  });

  const insertAttempt = async (attemptNo: number, mode: "created" | "new_attempt") => {
    const key = `${KEY_PREFIX}${randomUUID()}`;
    const row = (
      await run<{ public_ref: string; started_ms: string }>(
        `INSERT INTO app.checkout_attempts (order_id, attempt_no, stripe_idempotency_key, creation_result,
                                            provider_request_started_at)
         VALUES ($1::bigint, $2::int, $3, 'PENDING', transaction_timestamp())
         RETURNING public_ref::text AS public_ref,
                   floor(extract(epoch FROM provider_request_started_at) * 1000)::text AS started_ms`,
        [order.id, attemptNo, key],
      )
    )[0];
    if (row === undefined) throw new Error("Checkout Attempt INSERT returned no row");
    return started(mode, { publicRef: row.public_ref, key, startedMs: row.started_ms });
  };

  // 7-8. The resources are still this Order's, and the money adds up. Judged only where this call would start the
  // Provider (no Attempt, a FAILED one, a PENDING one whose origin is not recorded): an Attempt whose origin is recorded
  // (PENDING, UNKNOWN) or that has a result is answered from the Attempt, whether or not the Allocation is held
  // (SPEC-110 section 29, UCR-110-023 branch 1; REL-PAY-013).
  const startable = async (): Promise<CheckoutAttemptPrepare | undefined> => {
    if (!(await resourcesHeld(run, order.id)))
      return { status: "not_activatable", reason: "RESOURCES_NOT_HELD" };
    await requireConsistentTotal(run, order);
    return undefined;
  };

  if (latest === undefined) {
    const refused = await startable();
    if (refused !== undefined) return { result: refused, wrote: false };
    return insertAttempt(1, "created");
  }

  switch (latest.creation_result) {
    case "PENDING": {
      if (latest.started_ms === null) {
        const refused = await startable();
        if (refused !== undefined) return { result: refused, wrote: false };
        // The request has not started (the start time is the persisted mark before the call): start it now.
        const row = (
          await run<{ started_ms: string }>(
            `UPDATE app.checkout_attempts
                SET provider_request_started_at = transaction_timestamp(), updated_at = transaction_timestamp()
              WHERE id = $1::bigint AND creation_result = 'PENDING' AND provider_request_started_at IS NULL
          RETURNING floor(extract(epoch FROM provider_request_started_at) * 1000)::text AS started_ms`,
            [latest.id],
          )
        )[0];
        if (row === undefined) throw new Error("Checkout Attempt start update matched no row");
        return started("resumed", {
          publicRef: latest.public_ref,
          key: latest.stripe_idempotency_key,
          startedMs: row.started_ms,
        });
      }
      if (!(await pendingIsStale(run, latest.id)))
        return { result: { status: "in_progress", attemptRef: latest.public_ref }, wrote: false };
      // REL-PAY-013: an unknown result. Turned into UNKNOWN here, and no new Attempt or key (REL-PAY-004).
      const converted = await run(
        `UPDATE app.checkout_attempts
            SET creation_result = 'UNKNOWN', updated_at = transaction_timestamp()
          WHERE id = $1::bigint AND creation_result = 'PENDING' RETURNING id`,
        [latest.id],
      );
      if (converted.length !== 1) throw new Error("Checkout Attempt conversion matched no row");
      return {
        result: {
          status: "unresolved",
          attemptRef: latest.public_ref,
          creationResult: "UNKNOWN",
          converted: true,
        },
        wrote: true,
      };
    }
    case "UNKNOWN":
    case "SUCCEEDED":
      return {
        result: {
          status: "unresolved",
          attemptRef: latest.public_ref,
          creationResult: latest.creation_result,
          converted: false,
        },
        wrote: false,
      };
    case "FAILED": {
      const refused = await startable();
      if (refused !== undefined) return { result: refused, wrote: false };
      if (!(await salesConditionsHold(run, order.id)))
        return { result: { status: "not_activatable", reason: "SALES_RULE" }, wrote: false };
      return insertAttempt(latest.attempt_no + 1, "new_attempt");
    }
    default:
      throw new Error("Unknown Checkout Attempt result");
  }
}

/**
 * Marks a PENDING Attempt UNKNOWN with the reason code. An Attempt that is already UNKNOWN is left as it is (its reason
 * code and updated_at too: SPEC-110 section 29 branches 3 and 5, "既に UNKNOWN ならそのまま"). The answer is true only when
 * this transaction moved the Attempt from PENDING to UNKNOWN, the start of the unknown result (SPEC-160
 * `reliability.unknown_result.opened`). `attempt.creation_result` is the result read under the Attempt's FOR UPDATE lock in
 * this transaction, so it cannot change before the UPDATE.
 */
async function markUnknown(
  run: Run,
  attempt: { readonly id: string; readonly creation_result: AttemptRow["creation_result"] },
  reason: CheckoutBindReason,
): Promise<boolean> {
  if (attempt.creation_result !== "PENDING") return false;
  const done = await run(
    `UPDATE app.checkout_attempts
        SET creation_result = 'UNKNOWN', last_error_code = $2, updated_at = transaction_timestamp()
      WHERE id = $1::bigint AND creation_result = 'PENDING' RETURNING id`,
    [attempt.id, reason],
  );
  return done.length === 1;
}

export type CheckoutAttemptRepositoryDeps = {
  /**
   * The process's monotonic clock in ms; the default is `performance.now`. The service must check the returned
   * deadlines with the same function.
   */
  readonly monotonicNow?: () => number;
};

function checkDeps(deps: unknown): Monotonic {
  if (deps === undefined) return () => performance.now();
  if (!isRecord(deps)) throw new RangeError("deps must be an object");
  const extra = Object.keys(deps).filter((key) => key !== "monotonicNow");
  if (extra.length > 0) throw new RangeError("deps has an unexpected field");
  const { monotonicNow } = deps;
  if (monotonicNow === undefined) return () => performance.now();
  if (typeof monotonicNow !== "function") throw new RangeError("monotonicNow must be a function");
  return monotonicNow as Monotonic;
}

export function createCheckoutAttemptRepository(pool: Pool, deps?: CheckoutAttemptRepositoryDeps) {
  const monotonic = checkDeps(deps);
  const runOn =
    (client: PoolClient): Run =>
    async (text, values) =>
      (await client.query(text, values)).rows;

  async function prepareWork(
    client: PoolClient,
    input: PrepareCheckoutAttemptInput,
    anchorMs: number,
  ): Promise<CheckoutAttemptPrepare> {
    const run = runOn(client);
    const { idempotency } = input;
    let handle: TransportIdempotencyHandle | undefined;
    if (idempotency !== undefined) {
      // 1. The claim comes before any business row lock (DB-IDM-002); the savepoint takes it back when nothing
      // was written (API-IDM-004).
      await client.query(`SAVEPOINT ${SAVEPOINT}`);
      const claim = await claimTransportIdempotency(client, {
        principalProfileRef: input.principalProfileRef,
        operationId: idempotency.operationId,
        keyDigest: idempotency.keyDigest,
        requestDigest: idempotency.requestDigest,
      });
      if (claim.status === "reused") return { status: "reused" };
      // `replay` continues with the current state (API-IDM-006); its record already exists.
      if (claim.status === "first") handle = claim.handle;
    }

    const outcome = await decide(run, input, { anchorMs, monotonic });
    if (idempotency === undefined) return outcome.result;

    if (outcome.wrote && handle !== undefined) {
      await setTransportIdempotencyResult(client, handle, {
        type: RESULT_TYPE,
        refs: [input.orderRef],
      });
      return { ...outcome.result, recordWritten: true } as CheckoutAttemptPrepare;
    }
    if (!outcome.wrote && handle !== undefined)
      await client.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`);
    return { ...outcome.result, recordWritten: false } as CheckoutAttemptPrepare;
  }

  async function bindWork(client: PoolClient, input: BindCheckoutInput): Promise<CheckoutBind> {
    const run = runOn(client);
    const { session } = input;

    // 1. The Order first (SPEC-100 §47). It is the caller's own Order, so a missing one is a defect.
    const order = (
      await run<OrderRow>(
        `SELECT ${ORDER_COLUMNS} FROM app.orders o WHERE o.public_ref = $1::uuid FOR UPDATE`,
        [input.orderRef],
      )
    )[0];
    if (order === undefined) throw new Error("Order not found");
    requireServedPurpose(order);

    // 2. Then the Attempt, of this Order.
    const attempt = (
      await run<AttemptRow>(
        `SELECT ${ATTEMPT_COLUMNS} FROM app.checkout_attempts
          WHERE public_ref = $1::uuid AND order_id = $2::bigint FOR UPDATE`,
        [input.attemptRef, order.id],
      )
    )[0];
    if (attempt === undefined) throw new Error("Checkout Attempt not found for the Order");
    if (attempt.started_ms === null) throw new Error("Checkout Attempt request never started");

    const notBound = (
      reason: CheckoutBindReason,
      attemptMarkedUnknown: boolean,
      amounts?: {
        expected: { amount: string; currency: string };
        observed: { amount: string; currency: string };
      },
    ): CheckoutBind => ({ status: "not_bound", reason, attemptMarkedUnknown, ...amounts });
    const refuse = async (
      reason: CheckoutBindReason,
      amounts?: Parameters<typeof notBound>[2],
    ): Promise<CheckoutBind> => notBound(reason, await markUnknown(run, attempt, reason), amounts);

    // 3. This Attempt already has its Binding: the same Session is the answer again (plan D-6), nothing is written.
    const own = (
      await run<{ session_id: string; is_active: boolean; deadline: string }>(
        `SELECT stripe_checkout_session_id AS session_id, is_active,
                ${timestampWireSql("payment_deadline_at")} AS deadline
           FROM app.payment_bindings WHERE checkout_attempt_id = $1::bigint`,
        [attempt.id],
      )
    )[0];
    if (own !== undefined) {
      if (own.session_id !== session.sessionId) return notBound("SESSION_MISMATCH", false);
      if (own.is_active && order.state === "AWAITING_PAYMENT") {
        // Both locks are held. The deadline is not judged again (a committed Binding stays; the service refuses a
        // late URL with the value below, which is not ahead of the clock once the deadline has passed): plan D-10.
        const mono = readMonotonic(monotonic);
        const left = (
          await run<{ remaining_ms: string }>(
            `WITH n AS MATERIALIZED (SELECT clock_timestamp() AS now)
             SELECT ${remainingMs("b.payment_deadline_at")} AS remaining_ms
               FROM n CROSS JOIN app.payment_bindings b WHERE b.checkout_attempt_id = $1::bigint`,
            [attempt.id],
          )
        )[0];
        if (left === undefined) throw new Error("Remaining time read returned no row");
        return {
          status: "already_bound",
          orderRef: order.public_ref,
          paymentDeadline: own.deadline,
          urlReturnDeadlineMs: mono + toMs(left.remaining_ms, "remaining_ms"),
        };
      }
      return notBound("ATTEMPT_NOT_BINDABLE", false);
    }

    // 4. A Session ID is one Order's only (DB-PAY-002).
    const taken = await run(
      "SELECT 1 FROM app.payment_bindings WHERE stripe_checkout_session_id = $1",
      [session.sessionId],
    );
    if (taken.length > 0) return refuse("SESSION_MISMATCH");

    // 5. Only an Attempt whose result is not decided can take a Binding.
    if (attempt.creation_result !== "PENDING" && attempt.creation_result !== "UNKNOWN")
      return notBound("ATTEMPT_NOT_BINDABLE", false);

    // 6-7. The Order is still PREPARED and still holds its resources.
    if (order.state !== "PREPARED") return refuse("ORDER_NOT_PREPARED");
    if (!(await resourcesHeld(run, order.id))) return refuse("RESOURCES_NOT_HELD");

    // 8. The money (DB-PAY-004, PAY-ORD-009): the Order's own total is the authority, never the client's.
    await requireConsistentTotal(run, order);
    const observedAmount = String(session.amountTotal);
    if (observedAmount !== order.total_amount || session.currency !== order.currency) {
      const amounts = {
        expected: { amount: order.total_amount, currency: order.currency },
        observed: { amount: observedAmount, currency: session.currency },
      };
      return refuse(
        observedAmount !== order.total_amount ? "AMOUNT_MISMATCH" : "CURRENCY_MISMATCH",
        amounts,
      );
    }

    // 9. The expiry (UCR-070-001): the value that was sent, the 30 minutes inside it, and the deadline ahead of the
    // database clock.
    if (
      session.expiresAt !==
        checkoutSessionExpiresAt(toMs(attempt.started_ms, "provider_request_started_at")) ||
      session.createdAt + CHECKOUT_SESSION_LIFETIME_SECONDS > session.expiresAt
    )
      return refuse("EXPIRY_MISMATCH");
    // bind_now (SPEC-110 §29 step 9, SPEC-100 §32): clock_timestamp() read once, after every lock and directly before
    // the writes, in one statement that also gives the time left. The monotonic clock is read just before it, as a pair.
    const mono = readMonotonic(monotonic);
    const deadlineCheck = (
      await run<{ ahead: boolean; remaining_ms: string }>(
        `WITH n AS MATERIALIZED (SELECT clock_timestamp() AS now),
              d AS (SELECT to_timestamp($1::double precision) + make_interval(secs => $2::double precision) AS deadline)
         SELECT (d.deadline > n.now) AS ahead, ${remainingMs("d.deadline")} AS remaining_ms
           FROM n CROSS JOIN d`,
        [session.createdAt, CHECKOUT_SESSION_LIFETIME_SECONDS],
      )
    )[0];
    if (deadlineCheck === undefined) throw new Error("Deadline check returned no row");
    if (!deadlineCheck.ahead) return refuse("DEADLINE_PASSED");

    // 10-12. The Binding, the Attempt and the Order change together. A conflict on the same Order cannot happen: the Order
    // lock and the reads above rule it out. A Session ID already bound to another Order is the last defence of
    // uq_payment_bindings_stripe_checkout_session_id: a Session ID that another Order took after the read above (a race) is
    // answered as `SESSION_MISMATCH` with nothing written and the Attempt unchanged (`attemptMarkedUnknown: false`; SPEC-110
    // section 29 branch 5), never retried (REL-DB-002). Any other error is thrown.
    await client.query(`SAVEPOINT ${BIND_SAVEPOINT}`);
    let binding: { deadline: string } | undefined;
    try {
      binding = (
        await run<{ deadline: string }>(
          `INSERT INTO app.payment_bindings (order_id, checkout_attempt_id, stripe_checkout_session_id,
                                             checkout_session_created_at, amount_total, currency)
           VALUES ($1::bigint, $2::bigint, $3, to_timestamp($4::double precision), $5::bigint, $6)
           RETURNING ${timestampWireSql("payment_deadline_at")} AS deadline`,
          [
            order.id,
            attempt.id,
            session.sessionId,
            session.createdAt,
            order.total_amount,
            order.currency,
          ],
        )
      )[0];
    } catch (error) {
      const failure = error as { code?: unknown; constraint?: unknown };
      if (
        failure.code === "23505" &&
        failure.constraint === "uq_payment_bindings_stripe_checkout_session_id"
      ) {
        await client.query(`ROLLBACK TO SAVEPOINT ${BIND_SAVEPOINT}`);
        return notBound("SESSION_MISMATCH", false);
      }
      throw error;
    }
    if (binding === undefined) throw new Error("Payment Binding INSERT returned no row");
    const completed = await run(
      `UPDATE app.checkout_attempts
          SET creation_result = 'SUCCEEDED', provider_response_at = transaction_timestamp(),
              updated_at = transaction_timestamp()
        WHERE id = $1::bigint AND creation_result IN ('PENDING', 'UNKNOWN') RETURNING id`,
      [attempt.id],
    );
    if (completed.length !== 1) throw new Error("Checkout Attempt completion matched no row");
    const moved = await run(
      `UPDATE app.orders SET state = 'AWAITING_PAYMENT', updated_at = transaction_timestamp()
        WHERE id = $1::bigint AND state = 'PREPARED' RETURNING id`,
      [order.id],
    );
    if (moved.length !== 1) throw new Error("Order state change matched no row");
    return {
      status: "bound",
      orderRef: order.public_ref,
      paymentDeadline: binding.deadline,
      urlReturnDeadlineMs: mono + toMs(deadlineCheck.remaining_ms, "remaining_ms"),
    };
  }

  async function recordWork(
    client: PoolClient,
    input: RecordCheckoutAttemptResultInput,
  ): Promise<CheckoutAttemptRecord> {
    const run = runOn(client);
    const order = (
      await run<{ id: string }>(
        "SELECT o.id::text AS id FROM app.orders o WHERE o.public_ref = $1::uuid FOR UPDATE",
        [input.orderRef],
      )
    )[0];
    if (order === undefined) throw new Error("Order not found");
    const attempt = (
      await run<{ id: string; creation_result: AttemptRow["creation_result"] }>(
        `SELECT id::text AS id, creation_result FROM app.checkout_attempts
          WHERE public_ref = $1::uuid AND order_id = $2::bigint FOR UPDATE`,
        [input.attemptRef, order.id],
      )
    )[0];
    if (attempt === undefined) throw new Error("Checkout Attempt not found for the Order");

    // FAILED only from PENDING (UNKNOWN to FAILED is the reconciliation's decision); UNKNOWN from PENDING or UNKNOWN, or from
    // PENDING only when the caller asks for it.
    const allowed =
      input.result === "FAILED" || input.onlyIfPending ? ["PENDING"] : ["PENDING", "UNKNOWN"];
    if (!allowed.includes(attempt.creation_result))
      return { status: "unchanged", creationResult: attempt.creation_result };
    const done = await run(
      input.result === "FAILED"
        ? `UPDATE app.checkout_attempts
              SET creation_result = 'FAILED', provider_response_at = transaction_timestamp(),
                  last_error_code = $2, updated_at = transaction_timestamp()
            WHERE id = $1::bigint RETURNING id`
        : `UPDATE app.checkout_attempts
              SET creation_result = 'UNKNOWN', last_error_code = $2, updated_at = transaction_timestamp()
            WHERE id = $1::bigint RETURNING id`,
      [attempt.id, input.errorCode],
    );
    if (done.length !== 1) throw new Error("Checkout Attempt result update matched no row");
    return {
      status: "recorded",
      previous: attempt.creation_result === "UNKNOWN" ? "UNKNOWN" : "PENDING",
    };
  }

  async function single<T extends { status: string }>(
    queryName: string,
    work: (client: PoolClient) => Promise<T>,
  ): Promise<T | { status: "commit_unknown" } | { status: "unavailable" }> {
    try {
      const done = await transaction(pool, work, { queryName });
      return done.status === "committed" ? done.value : { status: "commit_unknown" };
    } catch (error) {
      if (isDatabaseTemporaryFailure(error)) return { status: "unavailable" };
      throw error;
    }
  }

  return {
    /**
     * Transaction A of API-CHK-001 (SPEC-110 §29 steps 1-5): creates or recovers the one Checkout Attempt of a
     * PREPARED Order, or answers the Order's state. `start` hands back the provider input (the Attempt's own key,
     * the Order Items, the expires_at derived from the stored start). An unknown result (`unresolved`) never makes
     * a new Attempt or key. Defects (a Karaoke Order, an Order whose total is not its Items, an active Binding on
     * a PREPARED Order, a missing privilege) throw.
     */
    async prepareCheckoutAttempt(
      rawInput: PrepareCheckoutAttemptInput,
    ): Promise<CheckoutAttemptPrepare> {
      const input = checkPrepareInput(rawInput);
      // Read once, before the transaction and after the input check; a retry does not read it again, so the
      // deadline stays earlier than the recorded start (SPEC-150 §21.1, plan D-9).
      const anchorMs = readMonotonic(monotonic);
      return single(PREPARE_QUERY_NAME, (client) => prepareWork(client, input, anchorMs));
    },

    /**
     * Writes the provider's outcome the service received: FAILED (from PENDING only) or UNKNOWN (from PENDING or
     * UNKNOWN; from PENDING only with `onlyIfPending`). A decided result is never overwritten (`unchanged`).
     */
    async recordCheckoutAttemptResult(
      rawInput: RecordCheckoutAttemptResultInput,
    ): Promise<CheckoutAttemptRecord> {
      const input = checkRecordInput(rawInput);
      return single(RECORD_QUERY_NAME, (client) => recordWork(client, input));
    },

    /**
     * Transaction B (SPEC-110 §29 steps 8-11): re-verifies the amount, the currency, the Session's expiry and the
     * resources, saves the Payment Binding, completes the Attempt and moves the Order PREPARED -> AWAITING_PAYMENT in
     * one commit. A refusal commits the Attempt as UNKNOWN with the reason code and changes nothing else. The same
     * input again is `already_bound`.
     */
    async bindCheckoutAndAwaitPayment(rawInput: BindCheckoutInput): Promise<CheckoutBind> {
      const input = checkBindInput(rawInput);
      return single(BIND_QUERY_NAME, (client) => bindWork(client, input));
    },
  };
}
