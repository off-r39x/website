import { randomUUID } from "node:crypto";
import type { Client, Pool } from "pg";
import type {
  BindCheckoutInput,
  createCheckoutAttemptRepository,
} from "../../../packages/db/src/index.ts";
import { createEntryPurchaseRepository } from "../../../packages/db/src/index.ts";
import {
  digestOf,
  entryItem,
  type Seeded,
  seedEvent,
  seedOffering,
  seedProfiles,
} from "./entry-purchase-fixtures.ts";
import { cartInput, goodsItem, seedGoods } from "./goods-purchase-fixtures.ts";

// PR-L1-3b test harness for the Checkout Attempt repository (SPEC-070 §11-§13, SPEC-100 §20-§21, §46-§49, SPEC-110 §29
// steps 1-11, SPEC-150 §21, SPEC-170 TST-PAY-001..002, TST-CON-001..003). It builds PREPARED Orders through the real
// purchase repository (as PR-L1-2d will before the Checkout starts), then puts Checkout Attempts and Orders into the
// states a case needs by direct administrator writes. Synthetic rows only (no real name, Email address, Stripe ID or
// Secret); Checkout Session IDs are `cs_test_synthetic<n>`. Nothing here is reachable from production code
// (production-no-tests, DEV-DB-016). The functions under test run as app_api_runtime; every helper below takes the
// administrator connection (or the runtime pool, only to create the PREPARED Order).

export type CheckoutRepository = ReturnType<typeof createCheckoutAttemptRepository>;

/** The Checkout Session lifetime and the expires_at margin of SPEC-070 §11 (UCR-070-001), restated so a wrong constant in production is caught. */
export const LIFETIME_SECONDS = 1800;
export const MARGIN_SECONDS = 60;
export const STALE_PENDING_SECONDS = 60;

export type PreparedLine = {
  readonly name: string;
  readonly unitAmount: number;
  readonly quantity: number;
};

export type PreparedOrder = {
  readonly orderRef: string;
  readonly orderId: string;
  readonly profile: Seeded;
  readonly eventId: string;
  readonly causeKey: string;
  readonly purpose: string;
  readonly currency: string;
  /** A decimal bigint string. */
  readonly total: string;
  readonly offering?: Seeded;
  readonly goods?: Seeded;
  /** The Order Items by line number, as stored. */
  readonly lines: readonly PreparedLine[];
};

export type PreparedOptions = {
  readonly kind?: "entry" | "goods" | "mixed";
  readonly quantity?: number;
  readonly unitAmount?: number;
  /** The Offering capacity; equal to the quantity makes this Order take the whole capacity. */
  readonly capacity?: number;
  /** The Offering purchase limit (default 10). */
  readonly purchaseLimit?: number;
  /** The Goods unit price of a `goods` or `mixed` Order (default 1500). */
  readonly goodsUnitAmount?: number;
  readonly eventId?: string;
  readonly profile?: Seeded;
};

/** A PREPARED Order with HELD Allocations, created by the real purchase repository as the runtime role. */
export async function seedPreparedOrder(
  admin: Client,
  pool: Pool,
  options: PreparedOptions = {},
): Promise<PreparedOrder> {
  const kind = options.kind ?? "entry";
  const eventId = options.eventId ?? (await seedEvent(admin));
  const [created] =
    options.profile === undefined ? await seedProfiles(admin, 1) : [options.profile];
  const profile = created as Seeded;
  const items = [];
  let offering: Seeded | undefined;
  let goods: Seeded | undefined;
  if (kind !== "goods") {
    offering = await seedOffering(admin, eventId, {
      name: "synthetic-entry-checkout",
      unitAmount: options.unitAmount ?? 3000,
      capacity: options.capacity ?? 10,
      purchaseLimit: options.purchaseLimit ?? 10,
    });
    items.push(entryItem(offering.ref, options.quantity ?? 2));
  }
  if (kind !== "entry") {
    goods = await seedGoods(admin, eventId, {
      name: "synthetic-goods-checkout",
      unitAmount: options.goodsUnitAmount ?? 1500,
      capacity: 10,
      purchaseLimit: 10,
    });
    items.push(goodsItem(goods.ref, 1));
  }
  const input = cartInput(profile.ref, items);
  const result =
    await createEntryPurchaseRepository(pool).acquirePurchaseAllocationsAndCreateOrder(input);
  if (result.status !== "created")
    throw new Error(`a PREPARED Order was expected, got ${result.status}`);
  const order = (
    await admin.query(
      `SELECT id::text AS id, purpose, currency, total_amount::text AS total FROM app.orders WHERE public_ref = $1::uuid`,
      [result.order.orderRef],
    )
  ).rows[0] as { id: string; purpose: string; currency: string; total: string };
  const lines = (
    await admin.query(
      `SELECT item_name_snapshot AS name, unit_amount::bigint::int AS "unitAmount", quantity
         FROM app.order_items WHERE order_id = $1::bigint ORDER BY line_no`,
      [order.id],
    )
  ).rows as PreparedLine[];
  return {
    orderRef: result.order.orderRef,
    orderId: order.id,
    profile,
    eventId,
    causeKey: input.purchaseCauseKey,
    purpose: order.purpose,
    currency: order.currency,
    total: order.total,
    ...(offering === undefined ? {} : { offering }),
    ...(goods === undefined ? {} : { goods }),
    lines,
  };
}

/** An Order of the KARAOKE_PURCHASE purpose with no Items (Q7: the repository must refuse it before it reads anything else). */
export async function seedKaraokeOrder(
  admin: Client,
  profile: Seeded,
): Promise<{ orderRef: string; orderId: string }> {
  const row = (
    await admin.query(
      `INSERT INTO app.orders(purchase_cause_key, customer_profile_id, purpose, state, currency, total_amount)
       VALUES (gen_random_uuid(), $1::bigint, 'KARAOKE_PURCHASE', 'PREPARED', 'JPY', 1000)
       RETURNING id::text AS id, public_ref::text AS ref`,
      [profile.id],
    )
  ).rows[0] as { id: string; ref: string };
  return { orderRef: row.ref, orderId: row.id };
}

// ---- Attempt and Order states written by the administrator ---------------------------------------------

export type AttemptRow = {
  readonly ref: string;
  readonly id: string;
  readonly attemptNo: number;
  readonly key: string;
  readonly result: string;
  readonly startedAt: string | null;
  /** floor(epoch seconds) of provider_request_started_at, the value UCR-070-001 counts from. */
  readonly startedSec: number | null;
  readonly responseAt: string | null;
  readonly errorCode: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
};

export async function readAttempts(admin: Client, orderId: string): Promise<AttemptRow[]> {
  const rows = (
    await admin.query(
      `SELECT public_ref::text AS ref, id::text AS id, attempt_no AS "attemptNo", stripe_idempotency_key AS key,
              creation_result AS result, provider_request_started_at::text AS "startedAt",
              floor(extract(epoch FROM provider_request_started_at))::text AS "startedSec",
              provider_response_at::text AS "responseAt", last_error_code AS "errorCode",
              created_at::text AS "createdAt", updated_at::text AS "updatedAt"
         FROM app.checkout_attempts WHERE order_id = $1::bigint ORDER BY attempt_no`,
      [orderId],
    )
  ).rows as (Omit<AttemptRow, "startedSec"> & { startedSec: string | null })[];
  return rows.map((row) => ({
    ...row,
    startedSec: row.startedSec === null ? null : Number(row.startedSec),
  }));
}

export type BindingRow = {
  readonly id: string;
  readonly attemptRef: string;
  readonly sessionId: string;
  readonly createdAtSec: number;
  readonly createdAt: string;
  readonly deadline: string;
  readonly deadlineMs: number;
  readonly amount: string;
  readonly currency: string;
  readonly active: boolean;
  readonly boundAt: string;
  readonly deactivatedAt: string | null;
  readonly paymentIntent: string | null;
  readonly charge: string | null;
  readonly completedAt: string | null;
};

export async function readBindings(admin: Client, orderId: string): Promise<BindingRow[]> {
  const rows = (
    await admin.query(
      `SELECT b.id::text AS id, a.public_ref::text AS "attemptRef", b.stripe_checkout_session_id AS "sessionId",
              floor(extract(epoch FROM b.checkout_session_created_at))::text AS "createdAtSec",
              b.checkout_session_created_at::text AS "createdAt", b.payment_deadline_at::text AS deadline,
              (extract(epoch FROM b.payment_deadline_at) * 1000)::bigint::text AS "deadlineMs",
              b.amount_total::text AS amount, b.currency, b.is_active AS active, b.bound_at::text AS "boundAt",
              b.deactivated_at::text AS "deactivatedAt", b.stripe_payment_intent_id AS "paymentIntent",
              b.stripe_charge_id AS charge, b.payment_completed_at::text AS "completedAt"
         FROM app.payment_bindings b JOIN app.checkout_attempts a ON a.id = b.checkout_attempt_id
        WHERE b.order_id = $1::bigint ORDER BY b.id`,
      [orderId],
    )
  ).rows as (Omit<BindingRow, "createdAtSec" | "deadlineMs"> & {
    createdAtSec: string;
    deadlineMs: string;
  })[];
  return rows.map((row) => ({
    ...row,
    createdAtSec: Number(row.createdAtSec),
    deadlineMs: Number(row.deadlineMs),
  }));
}

export type OrderRow = {
  readonly state: string;
  readonly updatedAt: string;
  readonly createdAt: string;
  readonly confirmedAt: string | null;
  readonly terminalAt: string | null;
  readonly total: string;
  readonly currency: string;
  readonly purpose: string;
};

export async function readOrder(admin: Client, orderRef: string): Promise<OrderRow> {
  return (
    await admin.query(
      `SELECT state, updated_at::text AS "updatedAt", created_at::text AS "createdAt", confirmed_at::text AS "confirmedAt",
              terminal_at::text AS "terminalAt", total_amount::text AS total, currency, purpose
         FROM app.orders WHERE public_ref = $1::uuid`,
      [orderRef],
    )
  ).rows[0] as OrderRow;
}

/** Everything one Order owns on the Checkout side, to compare "nothing was written" with toEqual. */
export async function checkoutState(
  admin: Client,
  order: Pick<PreparedOrder, "orderRef" | "orderId">,
) {
  return {
    order: await readOrder(admin, order.orderRef),
    attempts: await readAttempts(admin, order.orderId),
    bindings: await readBindings(admin, order.orderId),
  };
}

export type AttemptChange = {
  readonly result?: "PENDING" | "SUCCEEDED" | "FAILED" | "UNKNOWN";
  /** null clears provider_request_started_at; a number puts it that many seconds before the database's now(). */
  readonly startedSecondsAgo?: number | null;
  readonly errorCode?: string | null;
  readonly responded?: boolean;
};

/** Puts an existing Attempt into a state (administrator write; the repository never does this). */
export async function forceAttempt(
  admin: Client,
  attemptRef: string,
  change: AttemptChange,
): Promise<void> {
  const sets: string[] = [];
  const values: unknown[] = [attemptRef];
  if (change.result !== undefined) {
    values.push(change.result);
    sets.push(`creation_result = $${values.length}`);
  }
  if (change.startedSecondsAgo !== undefined) {
    if (change.startedSecondsAgo === null) sets.push("provider_request_started_at = NULL");
    else {
      values.push(change.startedSecondsAgo);
      sets.push(
        `provider_request_started_at = clock_timestamp() - make_interval(secs => $${values.length}::float8)`,
      );
    }
  }
  if (change.errorCode !== undefined) {
    values.push(change.errorCode);
    sets.push(`last_error_code = $${values.length}`);
  }
  if (change.responded === true) sets.push("provider_response_at = clock_timestamp()");
  if (sets.length === 0) throw new Error("forceAttempt needs a change");
  const done = await admin.query(
    `UPDATE app.checkout_attempts SET ${sets.join(", ")} WHERE public_ref = $1::uuid`,
    values,
  );
  if (done.rowCount !== 1) throw new Error("the Attempt to change was not found");
}

/** An Attempt row written directly, for a defect or a state the repository cannot reach by itself. */
export async function insertAttempt(
  admin: Client,
  orderId: string,
  attempt: {
    attemptNo: number;
    result: "PENDING" | "SUCCEEDED" | "FAILED" | "UNKNOWN";
    startedSecondsAgo: number | null;
  },
): Promise<string> {
  return (
    await admin.query(
      `INSERT INTO app.checkout_attempts(order_id, attempt_no, stripe_idempotency_key, creation_result,
                                         provider_request_started_at)
       VALUES ($1::bigint, $2, $3, $4,
               CASE WHEN $5::float8 IS NULL THEN NULL ELSE clock_timestamp() - make_interval(secs => $5::float8) END)
       RETURNING public_ref::text AS ref`,
      [
        orderId,
        attempt.attemptNo,
        `r39x-checkout-${randomUUID()}`,
        attempt.result,
        attempt.startedSecondsAgo,
      ],
    )
  ).rows[0].ref as string;
}

export async function setOrderState(
  admin: Client,
  orderRef: string,
  state:
    | "PREPARED"
    | "AWAITING_PAYMENT"
    | "CONFIRMED"
    | "PAYMENT_FAILED"
    | "CANCELED"
    | "EXPIRED"
    | "REVIEW_REQUIRED",
): Promise<void> {
  await admin.query(
    `UPDATE app.orders
        SET state = $2,
            confirmed_at = CASE WHEN $2 = 'CONFIRMED' THEN now() END,
            terminal_at = CASE WHEN $2 IN ('PAYMENT_FAILED','CANCELED','EXPIRED') THEN now() END
      WHERE public_ref = $1::uuid`,
    [orderRef, state],
  );
}

/** Releases every Allocation of the Order (Entry and Goods) and gives the counters back, as the release path would. */
export async function releaseAllocations(admin: Client, order: PreparedOrder): Promise<void> {
  await admin.query(
    `WITH released AS (
       UPDATE app.entry_sales_allocations SET state = 'RELEASED', released_at = now()
        WHERE order_id = $1::bigint AND state = 'HELD' RETURNING offering_id, quantity)
     UPDATE app.entry_ticket_offerings o SET held_quantity = o.held_quantity - r.quantity
       FROM released r WHERE o.id = r.offering_id`,
    [order.orderId],
  );
  await admin.query(
    `WITH released AS (
       UPDATE app.goods_sales_allocations a SET state = 'RELEASED', released_at = now()
         FROM app.goods_order_items i
        WHERE i.order_item_id = a.goods_order_item_id AND i.order_id = $1::bigint AND a.state = 'HELD'
        RETURNING a.goods_id, a.quantity)
     UPDATE app.goods_inventory g SET held_quantity = g.held_quantity - r.quantity
       FROM released r WHERE g.goods_id = r.goods_id`,
    [order.orderId],
  );
}

/** Moves the total of the Order so it no longer equals the sum of its Items (a DB-ORD-003 defect). */
export async function skewTotal(admin: Client, orderRef: string): Promise<void> {
  await admin.query(
    "UPDATE app.orders SET total_amount = total_amount + 1 WHERE public_ref = $1::uuid",
    [orderRef],
  );
}

export type SaleTarget = { readonly kind: "entry" | "goods"; readonly id: string };
const saleTable = (target: SaleTarget) =>
  target.kind === "entry" ? "app.entry_ticket_offerings" : "app.goods";

export async function suspendSale(admin: Client, target: SaleTarget): Promise<void> {
  await admin.query(
    `UPDATE ${saleTable(target)} SET sale_control_state = 'SUSPENDED' WHERE id = $1::bigint`,
    [target.id],
  );
}

/** Moves the sales period to [now + startsIn, now + endsIn), interval literals such as '1 hour'. */
export async function movePeriod(
  admin: Client,
  target: SaleTarget,
  period: { startsIn: string; endsIn: string },
): Promise<void> {
  await admin.query(
    `UPDATE ${saleTable(target)} SET sales_starts_at = now() + $2::interval, sales_ends_at = now() + $3::interval
      WHERE id = $1::bigint`,
    [target.id, period.startsIn, period.endsIn],
  );
}

/** Puts the sales period to exact instants (timestamptz literals), for a boundary at a controlled clock. */
export async function setPeriod(
  admin: Client,
  target: SaleTarget,
  period: { startsAt: string; endsAt: string },
): Promise<void> {
  await admin.query(
    `UPDATE ${saleTable(target)} SET sales_starts_at = $2::timestamptz, sales_ends_at = $3::timestamptz
      WHERE id = $1::bigint`,
    [target.id, period.startsAt, period.endsAt],
  );
}

/** `base` moved by an interval literal such as '1 microsecond' or '-2.5 seconds', as a UTC timestamptz literal with microseconds. */
export async function shifted(admin: Client, base: string, interval: string): Promise<string> {
  return (
    await admin.query(
      `SELECT to_char(($1::timestamptz + $2::interval) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"+00"') AS at`,
      [base, interval],
    )
  ).rows[0].at as string;
}

/** Puts an Attempt's request start at an exact instant (a timestamptz literal), at a distance from a controlled clock. */
export async function pinAttemptStart(
  admin: Client,
  attemptRef: string,
  instant: string,
): Promise<void> {
  const done = await admin.query(
    "UPDATE app.checkout_attempts SET provider_request_started_at = $2::timestamptz WHERE public_ref = $1::uuid",
    [attemptRef, instant],
  );
  if (done.rowCount !== 1) throw new Error("the Attempt to pin was not found");
}

/** Every column of the API-CHK-001 records of a Profile, to show that a record did not change at all. */
export async function recordRowsOf(admin: Client, profileId: string): Promise<unknown[]> {
  return (
    await admin.query(
      `SELECT to_jsonb(r) AS row FROM app.idempotency_records r
        WHERE principal_profile_id = $1::bigint AND operation_id = 'API-CHK-001' ORDER BY id`,
      [profileId],
    )
  ).rows.map((row) => row.row as unknown);
}

// ---- driving the repository -----------------------------------------------------------------------------

type Prepared = Awaited<ReturnType<CheckoutRepository["prepareCheckoutAttempt"]>>;
export type StartResult = Extract<Prepared, { status: "start" }>;

/** Narrows a discriminated result and fails with the status that came back (never prints a value). */
export function expectStatus<T extends { status: string }, S extends T["status"]>(
  result: T,
  status: S,
): Extract<T, { status: S }> {
  if (result.status !== status) throw new Error(`status ${status} expected, got ${result.status}`);
  return result as Extract<T, { status: S }>;
}

/** Transaction A for the Order; the result must be a start. */
export async function startAttempt(
  repo: CheckoutRepository,
  order: PreparedOrder,
): Promise<StartResult> {
  return expectStatus(
    await repo.prepareCheckoutAttempt({
      orderRef: order.orderRef,
      principalProfileRef: order.profile.ref,
    }),
    "start",
  );
}

let sessionSequence = 0;
/** A synthetic Checkout Session ID that satisfies ^cs_[A-Za-z0-9_]+$ and is unique in the database. */
export function nextSessionId(): string {
  sessionSequence += 1;
  return `cs_test_synthetic${sessionSequence}`;
}

/**
 * The session the provider would answer for a start: created one second after the request started, the expires_at the
 * start result carries, the Order's total and currency. `overrides` replaces any field.
 */
export async function sessionFor(
  admin: Client,
  order: PreparedOrder,
  start: StartResult,
  overrides: Partial<BindCheckoutInput["session"]> = {},
): Promise<BindCheckoutInput["session"]> {
  const attempt = (await readAttempts(admin, order.orderId)).find(
    (row) => row.ref === start.attemptRef,
  );
  if (attempt === undefined || attempt.startedSec === null)
    throw new Error("the started Attempt was not found");
  return {
    sessionId: nextSessionId(),
    createdAt: attempt.startedSec + 1,
    expiresAt: start.request.expiresAt,
    amountTotal: Number(order.total),
    currency: order.currency,
    ...overrides,
  };
}

export const bindInput = (
  order: PreparedOrder,
  start: Pick<StartResult, "attemptRef">,
  session: BindCheckoutInput["session"],
): BindCheckoutInput => ({ orderRef: order.orderRef, attemptRef: start.attemptRef, session });

/** A deterministic API-CHK-001 idempotency input (digests only, never a raw key or a request body). */
export function checkoutIdempotency(label: string, request = label) {
  return {
    operationId: "API-CHK-001" as const,
    keyDigest: digestOf(`checkout-key-${label}`),
    requestDigest: digestOf(`checkout-request-${request}`),
  };
}

/** The API-CHK-001 records of a Profile (the purchase's own API-PUR-* record, written when the Order was seeded, is not counted). */
export async function recordsOf(admin: Client, profileId: string) {
  return (
    await admin.query(
      `SELECT operation_id AS "operationId", result_ref_type AS "type", result_refs::text[] AS refs
         FROM app.idempotency_records WHERE principal_profile_id = $1::bigint AND operation_id = 'API-CHK-001'
        ORDER BY id`,
      [profileId],
    )
  ).rows as { operationId: string; type: string; refs: string[] }[];
}

export const auditEventCount = async (admin: Client): Promise<number> =>
  Number((await admin.query("SELECT count(*) AS n FROM app.audit_events")).rows[0].n);

/** Every key a value carries at any depth (to assert that a result has no Internal ID and no URL). */
export function keysOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(keysOf);
  if (value !== null && typeof value === "object")
    return Object.entries(value).flatMap(([key, inner]) => [key, ...keysOf(inner)]);
  return [];
}

/** Every string a value carries at any depth. */
export function stringsOf(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(stringsOf);
  if (value !== null && typeof value === "object") return Object.values(value).flatMap(stringsOf);
  return [];
}
