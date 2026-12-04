import { createHash, randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Client, Pool } from "pg";
import { recordTransportIdempotencyWithoutBusinessUpdate } from "../../../packages/db/src/transactions/idempotency.ts";
import {
  BARRIER_MS,
  digestOf,
  type Seeded,
  seedEvent,
  seedOffering,
  seedProfiles,
} from "./entry-purchase-fixtures.ts";

// PR-L1-2e-2 test harness for releaseOrderResources() (SPEC-100 §16-§18, §21, §38-§40, §47-§49, SPEC-110 API-ORD-002,
// SPEC-070 PAY-FLR-*, SPEC-170 TST-CON-001..003). Synthetic rows only (no real name, Email address, Secret or Stripe
// object), written by the setup identity (the administrator connection); the function under test runs as
// app_api_runtime. Nothing here is reachable from production code (production-no-tests). The pool, the digests and the
// barrier of the Entry purchase harness are reused as they are (entry-purchase-fixtures.ts is not changed).

export {
  hex,
  runtimePool,
  type Settled,
  settle,
  untilBlocked,
  warmPool,
} from "./entry-purchase-fixtures.ts";
export { BARRIER_MS, digestOf, type Seeded, seedEvent, seedOffering, seedProfiles };

export type OrderStateValue =
  | "PREPARED"
  | "AWAITING_PAYMENT"
  | "CONFIRMED"
  | "PAYMENT_FAILED"
  | "CANCELED"
  | "EXPIRED"
  | "REVIEW_REQUIRED";
export type AllocationStateValue = "HELD" | "COMMITTED" | "RELEASED";
export type AttemptResult = "PENDING" | "SUCCEEDED" | "FAILED" | "UNKNOWN";

// ---- Goods --------------------------------------------------------------------------------------

export type GoodsOptions = {
  /** An explicit internal id (OVERRIDING SYSTEM VALUE), for cases that need ids of different digit counts. */
  readonly id?: string;
  readonly unitAmount?: string | number;
  readonly currency?: string;
  readonly capacity?: number;
  readonly purchaseLimit?: number;
};

/** One Goods row and its Inventory row (counters 0). */
export async function seedGoods(
  admin: Client,
  eventId: string,
  options: GoodsOptions = {},
): Promise<Seeded> {
  const id = options.id === undefined ? "" : "id, ";
  const idValue = options.id === undefined ? "" : `${Number(options.id)}, `;
  const row = (
    await admin.query(
      `INSERT INTO app.goods(${id}event_id, name, unit_amount, currency, sales_starts_at, sales_ends_at,
                             sale_control_state, purchase_limit)
       ${options.id === undefined ? "" : "OVERRIDING SYSTEM VALUE"}
       VALUES (${idValue}$1::bigint, 'synthetic-goods', $2::bigint, $3, now() - interval '1 day',
               now() + interval '1 day', 'ENABLED', $4)
       RETURNING id::text AS id, public_ref::text AS ref`,
      [
        eventId,
        String(options.unitAmount ?? 1500),
        options.currency ?? "JPY",
        options.purchaseLimit ?? 5,
      ],
    )
  ).rows[0] as Seeded;
  await admin.query(
    "INSERT INTO app.goods_inventory(goods_id, saleable_capacity) VALUES ($1::bigint, $2)",
    [row.id, options.capacity ?? 20],
  );
  return { id: row.id, ref: row.ref };
}

// ---- Orders written by the administrator -------------------------------------------------------------

export type EntryLine = {
  readonly offering: Seeded;
  readonly quantity: number;
  /** Default follows the Order state: HELD while open, COMMITTED when CONFIRMED, RELEASED when terminal. */
  readonly allocation?: AllocationStateValue;
};
export type GoodsLine = {
  readonly goods: Seeded;
  readonly quantity: number;
  readonly allocation?: AllocationStateValue;
  /** Default PENDING_PAYMENT (FULFILLABLE when the Order is CONFIRMED). */
  readonly itemState?: "PENDING_PAYMENT" | "FULFILLABLE" | "CANCELED";
};
export type OrderSpec = {
  readonly profile: Seeded;
  readonly state?: OrderStateValue;
  /** A Karaoke Order has no Item here (no creation path exists yet); only the Order row is written. */
  readonly karaoke?: boolean;
  readonly entry?: readonly EntryLine[];
  readonly goods?: readonly GoodsLine[];
  /** Checkout Attempts in attempt_no order (1, 2, ...). A SUCCEEDED Attempt also gets an active Payment Binding. */
  readonly attempts?: readonly AttemptResult[];
};

export type SeededOrder = {
  readonly id: string;
  readonly ref: string;
  readonly profile: Seeded;
  readonly entry: readonly {
    readonly itemId: string;
    readonly allocationId: string;
    readonly offering: Seeded;
    readonly quantity: number;
  }[];
  readonly goods: readonly {
    readonly itemId: string;
    readonly allocationId: string;
    readonly goods: Seeded;
    readonly quantity: number;
  }[];
  /** Checkout Attempt public references in attempt_no order. */
  readonly attemptRefs: readonly string[];
};

const TERMINAL: readonly OrderStateValue[] = ["PAYMENT_FAILED", "CANCELED", "EXPIRED"];

/**
 * One Order with its Items, Allocations (counters follow the Allocation states: HELD -> held_quantity, COMMITTED ->
 * committed_quantity, RELEASED -> neither), Goods Order Items and Checkout Attempts, written directly by the
 * administrator. Goods are written this way (not through the purchase function) because PR-L1-2c-2 is a separate PR.
 */
export async function seedOrder(admin: Client, spec: OrderSpec): Promise<SeededOrder> {
  const state = spec.state ?? "PREPARED";
  const entry = spec.entry ?? [];
  const goods = spec.goods ?? [];
  const purpose = spec.karaoke
    ? "KARAOKE_PURCHASE"
    : entry.length > 0 && goods.length > 0
      ? "ENTRY_GOODS_PURCHASE"
      : goods.length > 0
        ? "GOODS_PURCHASE"
        : "ENTRY_TICKET_PURCHASE";
  const defaultAllocation: AllocationStateValue =
    state === "CONFIRMED" ? "COMMITTED" : TERMINAL.includes(state) ? "RELEASED" : "HELD";

  const prices = new Map<string, { name: string; unit: string; currency: string }>();
  for (const line of entry) {
    const row = (
      await admin.query(
        "SELECT name, unit_amount::text AS unit, currency FROM app.entry_ticket_offerings WHERE id = $1::bigint",
        [line.offering.id],
      )
    ).rows[0] as { name: string; unit: string; currency: string };
    prices.set(`E${line.offering.id}`, row);
  }
  for (const line of goods) {
    const row = (
      await admin.query(
        "SELECT name, unit_amount::text AS unit, currency FROM app.goods WHERE id = $1::bigint",
        [line.goods.id],
      )
    ).rows[0] as { name: string; unit: string; currency: string };
    prices.set(`G${line.goods.id}`, row);
  }
  const total = [
    ...entry.map(
      (line) => BigInt(prices.get(`E${line.offering.id}`)?.unit ?? "0") * BigInt(line.quantity),
    ),
    ...goods.map(
      (line) => BigInt(prices.get(`G${line.goods.id}`)?.unit ?? "0") * BigInt(line.quantity),
    ),
  ].reduce((sum, value) => sum + value, 0n);
  const currency = [...prices.values()][0]?.currency ?? "JPY";

  const order = (
    await admin.query(
      `INSERT INTO app.orders(purchase_cause_key, customer_profile_id, purpose, state, currency, total_amount,
                              confirmed_at, terminal_at)
       VALUES (gen_random_uuid(), $1::bigint, $2, $3, $4, $5::bigint,
               CASE WHEN $3 = 'CONFIRMED' THEN now() END,
               CASE WHEN $3 IN ('PAYMENT_FAILED','CANCELED','EXPIRED') THEN now() END)
       RETURNING id::text AS id, public_ref::text AS ref`,
      [spec.profile.id, purpose, state, currency, total.toString()],
    )
  ).rows[0] as { id: string; ref: string };

  let lineNo = 0;
  const seededEntry: SeededOrder["entry"][number][] = [];
  for (const line of entry) {
    lineNo += 1;
    const price = prices.get(`E${line.offering.id}`);
    const allocation = line.allocation ?? defaultAllocation;
    const itemId = (
      await admin.query(
        `INSERT INTO app.order_items(order_id, purpose, line_no, quantity, unit_amount, currency,
                                     item_name_snapshot, entry_offering_id)
         VALUES ($1::bigint, $2, $3, $4, $5::bigint, $6, $7, $8::bigint) RETURNING id::text AS id`,
        [
          order.id,
          purpose,
          lineNo,
          line.quantity,
          price?.unit,
          currency,
          price?.name,
          line.offering.id,
        ],
      )
    ).rows[0].id as string;
    const allocationId = (
      await admin.query(
        `INSERT INTO app.entry_sales_allocations(order_item_id, order_id, purpose, offering_id, quantity, state,
                                                 committed_at, released_at)
         VALUES ($1::bigint, $2::bigint, $3, $4::bigint, $5, $6,
                 CASE WHEN $6 = 'COMMITTED' THEN now() END, CASE WHEN $6 = 'RELEASED' THEN now() END)
         RETURNING id::text AS id`,
        [itemId, order.id, purpose, line.offering.id, line.quantity, allocation],
      )
    ).rows[0].id as string;
    if (allocation !== "RELEASED")
      await admin.query(
        `UPDATE app.entry_ticket_offerings
            SET held_quantity = held_quantity + CASE WHEN $2 = 'HELD' THEN $3::int ELSE 0 END,
                committed_quantity = committed_quantity + CASE WHEN $2 = 'COMMITTED' THEN $3::int ELSE 0 END
          WHERE id = $1::bigint`,
        [line.offering.id, allocation, line.quantity],
      );
    seededEntry.push({ itemId, allocationId, offering: line.offering, quantity: line.quantity });
  }
  const seededGoods: SeededOrder["goods"][number][] = [];
  for (const line of goods) {
    lineNo += 1;
    const price = prices.get(`G${line.goods.id}`);
    const allocation = line.allocation ?? defaultAllocation;
    const itemState = line.itemState ?? (state === "CONFIRMED" ? "FULFILLABLE" : "PENDING_PAYMENT");
    const itemId = (
      await admin.query(
        `INSERT INTO app.order_items(order_id, purpose, line_no, quantity, unit_amount, currency,
                                     item_name_snapshot, goods_id)
         VALUES ($1::bigint, $2, $3, $4, $5::bigint, $6, $7, $8::bigint) RETURNING id::text AS id`,
        [
          order.id,
          purpose,
          lineNo,
          line.quantity,
          price?.unit,
          currency,
          price?.name,
          line.goods.id,
        ],
      )
    ).rows[0].id as string;
    await admin.query(
      `INSERT INTO app.goods_order_items(order_item_id, order_id, order_purpose, customer_profile_id, goods_id, state)
       VALUES ($1::bigint, $2::bigint, $3, $4::bigint, $5::bigint, $6)`,
      [itemId, order.id, purpose, spec.profile.id, line.goods.id, itemState],
    );
    const allocationId = (
      await admin.query(
        `INSERT INTO app.goods_sales_allocations(goods_order_item_id, goods_id, quantity, state, committed_at,
                                                 released_at)
         VALUES ($1::bigint, $2::bigint, $3, $4,
                 CASE WHEN $4 = 'COMMITTED' THEN now() END, CASE WHEN $4 = 'RELEASED' THEN now() END)
         RETURNING id::text AS id`,
        [itemId, line.goods.id, line.quantity, allocation],
      )
    ).rows[0].id as string;
    if (allocation !== "RELEASED")
      await admin.query(
        `UPDATE app.goods_inventory
            SET held_quantity = held_quantity + CASE WHEN $2 = 'HELD' THEN $3::int ELSE 0 END,
                committed_quantity = committed_quantity + CASE WHEN $2 = 'COMMITTED' THEN $3::int ELSE 0 END
          WHERE goods_id = $1::bigint`,
        [line.goods.id, allocation, line.quantity],
      );
    seededGoods.push({ itemId, allocationId, goods: line.goods, quantity: line.quantity });
  }

  const attemptRefs: string[] = [];
  for (const [index, result] of (spec.attempts ?? []).entries()) {
    const attempt = (
      await admin.query(
        `INSERT INTO app.checkout_attempts(order_id, attempt_no, stripe_idempotency_key, creation_result)
         VALUES ($1::bigint, $2, $3, $4) RETURNING id::text AS id, public_ref::text AS ref`,
        [order.id, index + 1, `synthetic-idempotency-${randomUUID()}`, result],
      )
    ).rows[0] as { id: string; ref: string };
    attemptRefs.push(attempt.ref);
    if (result === "SUCCEEDED")
      await admin.query(
        `INSERT INTO app.payment_bindings(order_id, checkout_attempt_id, stripe_checkout_session_id,
                                          checkout_session_created_at, amount_total, currency)
         VALUES ($1::bigint, $2::bigint, $3, now(), $4::bigint, $5)`,
        [
          order.id,
          attempt.id,
          `cs_test_${randomBytes(12).toString("hex")}`,
          total.toString(),
          currency,
        ],
      );
  }
  return {
    id: order.id,
    ref: order.ref,
    profile: spec.profile,
    entry: seededEntry,
    goods: seededGoods,
    attemptRefs,
  };
}

// ---- inputs ---------------------------------------------------------------------------------------

/**
 * How a CUSTOMER's request is recorded (SPEC-110 §30 step 2, SPEC-100 §43.1 DB-IDM-002 and §48; plan B-1 "v5"). The input
 * types of the function under test are not imported: until the implementation exists they do not have this shape, and the
 * tests must type-check before it (C1).
 */
export type ReleaseIdempotencyLike =
  | {
      kind: "CLAIM_IN_RELEASE";
      operationId: "API-ORD-002";
      keyDigest: Uint8Array;
      requestDigest: Uint8Array;
    }
  | { kind: "RECORDED_BEFORE_PROVIDER" };

export type ReleaseInputLike = {
  orderRef: string;
  actor:
    | { kind: "CUSTOMER"; principalProfileRef: string }
    | {
        kind: "SYSTEM";
      };
  to: "CANCELED" | "EXPIRED" | "PAYMENT_FAILED";
  from: ("PREPARED" | "AWAITING_PAYMENT")[];
  paymentCheck:
    | { kind: "NO_CHECKOUT_SESSION" }
    | { kind: "PROVIDER_VERIFIED_UNPAID"; checkoutAttemptRef: string };
  idempotency: ReleaseIdempotencyLike | null;
};

export type ReleaseOptions = {
  readonly key?: string | undefined;
  readonly request?: string | undefined;
};

/** The digests of one API-ORD-002 request: fresh ones unless given (never a real Idempotency-Key or body). */
export function ordIdempotency(
  options: ReleaseOptions = {},
): Extract<ReleaseIdempotencyLike, { kind: "CLAIM_IN_RELEASE" }> {
  const unique = randomUUID();
  return {
    kind: "CLAIM_IN_RELEASE",
    operationId: "API-ORD-002",
    keyDigest: digestOf(options.key ?? `key-${unique}`),
    requestDigest: digestOf(options.request ?? `request-${unique}`),
  };
}

/**
 * API-ORD-002 for a PREPARED Order: the owner cancels it (no Checkout Session). The release transaction claims the record
 * itself (`CLAIM_IN_RELEASE`, SPEC-110 §30 step 2).
 */
export function customerCancel(
  order: Pick<SeededOrder, "ref" | "profile">,
  overrides: Partial<ReleaseInputLike> & ReleaseOptions = {},
): ReleaseInputLike {
  const { key, request, ...rest } = overrides;
  return {
    orderRef: order.ref,
    actor: { kind: "CUSTOMER", principalProfileRef: order.profile.ref },
    to: "CANCELED",
    from: ["PREPARED"],
    paymentCheck: { kind: "NO_CHECKOUT_SESSION" },
    idempotency: ordIdempotency({ key, request }),
    ...rest,
  };
}

/**
 * API-ORD-002 for an AWAITING_PAYMENT Order: the Provider was asked and the Checkout Attempt `checkoutAttemptRef` is the
 * latest one without a successful Payment. The record was committed by the caller before the Provider operation
 * (`recordBeforeProvider`), so the release transaction neither reads, locks nor writes it (`RECORDED_BEFORE_PROVIDER`).
 */
export function customerCancelAwaiting(
  order: Pick<SeededOrder, "ref" | "profile">,
  checkoutAttemptRef: string,
  overrides: Partial<ReleaseInputLike> = {},
): ReleaseInputLike {
  return {
    orderRef: order.ref,
    actor: { kind: "CUSTOMER", principalProfileRef: order.profile.ref },
    to: "CANCELED",
    from: ["AWAITING_PAYMENT"],
    paymentCheck: { kind: "PROVIDER_VERIFIED_UNPAID", checkoutAttemptRef },
    idempotency: { kind: "RECORDED_BEFORE_PROVIDER" },
    ...overrides,
  };
}

/**
 * SPEC-110 §30 step 2 as 2e-3 will do it: the record of an API-ORD-002 request, committed in its own minimal transaction
 * on the runtime pool before the Provider operation (recordTransportIdempotencyWithoutBusinessUpdate, as TC-S0-3d does).
 * Result: `ORDER`, [order_ref]. Returns the digests it wrote.
 */
export async function recordBeforeProvider(
  pool: Pool,
  order: Pick<SeededOrder, "ref" | "profile">,
  options: ReleaseOptions = {},
): Promise<{ keyDigest: Uint8Array; requestDigest: Uint8Array }> {
  const unique = randomUUID();
  const keyDigest = digestOf(options.key ?? `key-${unique}`);
  const requestDigest = digestOf(options.request ?? `request-${unique}`);
  const recorded = await recordTransportIdempotencyWithoutBusinessUpdate(
    pool,
    {
      principalProfileRef: order.profile.ref,
      operationId: "API-ORD-002",
      keyDigest,
      requestDigest,
    },
    { type: "ORDER", refs: [order.ref] },
  );
  if (recorded.status !== "recorded")
    throw new Error(`fixture: the step 2 record was not written (${recorded.status})`);
  return { keyDigest, requestDigest };
}

/** A server job: expiry of a PREPARED Order without a Checkout Session (no record, no owner). */
export function systemExpiry(
  order: Pick<SeededOrder, "ref">,
  overrides: Partial<ReleaseInputLike> = {},
): ReleaseInputLike {
  return {
    orderRef: order.ref,
    actor: { kind: "SYSTEM" },
    to: "EXPIRED",
    from: ["PREPARED"],
    paymentCheck: { kind: "NO_CHECKOUT_SESSION" },
    idempotency: null,
    ...overrides,
  };
}

// ---- observations (administrator connection) ----------------------------------------------------------

export type ReleaseScope = {
  readonly orderIds: readonly string[];
  readonly profileIds: readonly string[];
  readonly offeringIds: readonly string[];
  readonly goodsIds: readonly string[];
};
export type Row = Record<string, unknown>;
export type ReleaseWorld = {
  readonly orders: readonly Row[];
  readonly items: readonly Row[];
  readonly entryAllocations: readonly Row[];
  readonly goodsAllocations: readonly Row[];
  readonly goodsOrderItems: readonly Row[];
  readonly offerings: readonly Row[];
  readonly inventories: readonly Row[];
  readonly records: readonly Row[];
  /** Every column of the replay records plus xmin: "unchanged" means no INSERT and no UPDATE (SPEC-110 §30 step 4). */
  readonly recordRows: readonly Row[];
  /** Every column of the Consistency Review Cases that name these Orders (REL-REC-018, REL-REC-019). */
  readonly cases: readonly Row[];
  /** goods_handoffs of the Goods Order Items of these Orders: a release creates none (UCR-030-003). */
  readonly goodsHandoffs: readonly Row[];
  readonly attempts: readonly Row[];
  readonly bindings: readonly Row[];
  /** Global counts: a release writes neither an audit event nor a notification request. */
  readonly auditEvents: number;
  readonly notificationRequests: number;
};

/** Everything a release could touch, read as text so that two observations compare with toEqual. */
export async function observeWorld(admin: Client, scope: ReleaseScope): Promise<ReleaseWorld> {
  const rows = async (text: string, values: unknown[]): Promise<Row[]> =>
    (await admin.query(text, values)).rows as Row[];
  const orderIds = [...scope.orderIds];
  const count = async (table: string) =>
    Number((await admin.query(`SELECT count(*) AS n FROM app.${table}`)).rows[0].n);
  return {
    orders: await rows(
      `SELECT id::text AS id, public_ref::text AS ref, customer_profile_id::text AS customer, purpose, state, currency,
              total_amount::text AS total, confirmed_at::text AS confirmed_at, terminal_at::text AS terminal_at,
              (extract(epoch FROM terminal_at) * 1000)::float8 AS terminal_ms,
              created_at::text AS created_at, updated_at::text AS updated_at
         FROM app.orders WHERE id = ANY($1::bigint[]) ORDER BY app.orders.id`,
      [orderIds],
    ),
    items: await rows(
      `SELECT id::text AS id, order_id::text AS order_id, line_no, quantity, unit_amount::text AS unit_amount,
              item_name_snapshot
         FROM app.order_items WHERE order_id = ANY($1::bigint[]) ORDER BY app.order_items.id`,
      [orderIds],
    ),
    entryAllocations: await rows(
      `SELECT id::text AS id, order_id::text AS order_id, offering_id::text AS offering_id, quantity, state,
              held_at::text AS held_at, committed_at::text AS committed_at, released_at::text AS released_at
         FROM app.entry_sales_allocations WHERE order_id = ANY($1::bigint[]) ORDER BY app.entry_sales_allocations.id`,
      [orderIds],
    ),
    goodsAllocations: await rows(
      `SELECT a.id::text AS id, gi.order_id::text AS order_id, a.goods_id::text AS goods_id, a.quantity, a.state,
              a.held_at::text AS held_at, a.committed_at::text AS committed_at, a.released_at::text AS released_at
         FROM app.goods_sales_allocations a JOIN app.goods_order_items gi ON gi.order_item_id = a.goods_order_item_id
        WHERE gi.order_id = ANY($1::bigint[]) ORDER BY a.id`,
      [orderIds],
    ),
    goodsOrderItems: await rows(
      `SELECT order_item_id::text AS order_item_id, order_id::text AS order_id, state, created_at::text AS created_at,
              updated_at::text AS updated_at
         FROM app.goods_order_items WHERE order_id = ANY($1::bigint[]) ORDER BY app.goods_order_items.order_item_id`,
      [orderIds],
    ),
    offerings: await rows(
      `SELECT id::text AS id, held_quantity AS held, committed_quantity AS committed, sales_capacity AS capacity,
              updated_at::text AS updated_at
         FROM app.entry_ticket_offerings WHERE id = ANY($1::bigint[]) ORDER BY app.entry_ticket_offerings.id`,
      [[...scope.offeringIds]],
    ),
    inventories: await rows(
      `SELECT goods_id::text AS goods_id, held_quantity AS held, committed_quantity AS committed,
              saleable_capacity AS capacity, updated_at::text AS updated_at
         FROM app.goods_inventory WHERE goods_id = ANY($1::bigint[]) ORDER BY app.goods_inventory.goods_id`,
      [[...scope.goodsIds]],
    ),
    records: await rows(
      `SELECT principal_profile_id::text AS principal, operation_id, encode(key_digest, 'hex') AS key_digest,
              encode(request_digest, 'hex') AS request_digest, result_ref_type, result_refs::text[] AS result_refs,
              created_at::text AS created_at
         FROM app.idempotency_records WHERE principal_profile_id = ANY($1::bigint[]) ORDER BY id`,
      [[...scope.profileIds]],
    ),
    recordRows: await rows(
      `SELECT id::text AS id, xmin::text AS xmin, principal_profile_id::text AS principal, operation_id,
              encode(key_digest, 'hex') AS key_digest, encode(request_digest, 'hex') AS request_digest,
              result_ref_type, result_refs::text[] AS result_refs, created_at::text AS created_at,
              expires_at::text AS expires_at
         FROM app.idempotency_records WHERE principal_profile_id = ANY($1::bigint[]) ORDER BY app.idempotency_records.id`,
      [[...scope.profileIds]],
    ),
    cases: await rows(
      `SELECT id::text AS id, public_ref::text AS ref, dedupe_key, reason_code, order_id::text AS order_id,
              checkout_attempt_id::text AS checkout_attempt_id, payment_binding_id::text AS payment_binding_id,
              refund_record_id::text AS refund_record_id, karaoke_slot_id::text AS karaoke_slot_id,
              karaoke_hold_id::text AS karaoke_hold_id, karaoke_reservation_id::text AS karaoke_reservation_id,
              entry_ticket_id::text AS entry_ticket_id, karaoke_ticket_id::text AS karaoke_ticket_id,
              goods_order_item_id::text AS goods_order_item_id, auth_subject::text AS auth_subject,
              details, opened_at::text AS opened_at, resolved_at::text AS resolved_at, resolution_note
         FROM app.consistency_review_cases WHERE order_id = ANY($1::bigint[]) ORDER BY app.consistency_review_cases.id`,
      [orderIds],
    ),
    goodsHandoffs: await rows(
      `SELECT h.id::text AS id, h.goods_order_item_id::text AS goods_order_item_id, h.state,
              h.created_at::text AS created_at, h.updated_at::text AS updated_at
         FROM app.goods_handoffs h JOIN app.goods_order_items gi ON gi.order_item_id = h.goods_order_item_id
        WHERE gi.order_id = ANY($1::bigint[]) ORDER BY h.id`,
      [orderIds],
    ),
    attempts: await rows(
      `SELECT id::text AS id, order_id::text AS order_id, attempt_no, creation_result, updated_at::text AS updated_at
         FROM app.checkout_attempts WHERE order_id = ANY($1::bigint[]) ORDER BY app.checkout_attempts.id`,
      [orderIds],
    ),
    bindings: await rows(
      `SELECT id::text AS id, order_id::text AS order_id, is_active, deactivated_at::text AS deactivated_at
         FROM app.payment_bindings WHERE order_id = ANY($1::bigint[]) ORDER BY app.payment_bindings.id`,
      [orderIds],
    ),
    auditEvents: await count("audit_events"),
    notificationRequests: await count("notification_requests"),
  };
}

export const scopeOf = (
  orders: readonly SeededOrder[],
  extra: { offerings?: readonly Seeded[]; goods?: readonly Seeded[] } = {},
): ReleaseScope => {
  const unique = (values: string[]) => [...new Set(values)];
  return {
    orderIds: orders.map((order) => order.id),
    profileIds: unique(orders.map((order) => order.profile.id)),
    offeringIds: unique([
      ...orders.flatMap((order) => order.entry.map((line) => line.offering.id)),
      ...(extra.offerings ?? []).map((offering) => offering.id),
    ]),
    goodsIds: unique([
      ...orders.flatMap((order) => order.goods.map((line) => line.goods.id)),
      ...(extra.goods ?? []).map((goods) => goods.id),
    ]),
  };
};

/** The transaction time of a release as the database wrote it, in the wire format of SPEC-110 §10 (milliseconds). */
export async function wireTime(admin: Client, orderId: string): Promise<string> {
  return (
    await admin.query(
      `SELECT to_char(terminal_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS t
         FROM app.orders WHERE id = $1::bigint`,
      [orderId],
    )
  ).rows[0]?.t as string;
}

/** The database clock now (clock_timestamp), to bracket a call in time without trusting the test host's clock. */
export async function dbNow(admin: Client): Promise<Date> {
  return (await admin.query("SELECT clock_timestamp() AS t")).rows[0].t as Date;
}

/**
 * The counters equal the Allocations they count (DI-030-004, DI-030-006): held = sum of HELD, committed = sum of
 * COMMITTED, for every Offering and Goods the Orders touch. Returns the differences (empty when they agree).
 */
export async function counterMismatches(
  admin: Client,
  scope: Pick<ReleaseScope, "offeringIds" | "goodsIds">,
): Promise<Row[]> {
  return (
    await admin.query(
      `SELECT 'entry' AS kind, o.id::text AS id, o.held_quantity AS held, o.committed_quantity AS committed,
              coalesce(sum(a.quantity) FILTER (WHERE a.state = 'HELD'), 0)::int AS allocated_held,
              coalesce(sum(a.quantity) FILTER (WHERE a.state = 'COMMITTED'), 0)::int AS allocated_committed
         FROM app.entry_ticket_offerings o LEFT JOIN app.entry_sales_allocations a ON a.offering_id = o.id
        WHERE o.id = ANY($1::bigint[]) GROUP BY o.id
       HAVING o.held_quantity <> coalesce(sum(a.quantity) FILTER (WHERE a.state = 'HELD'), 0)
           OR o.committed_quantity <> coalesce(sum(a.quantity) FILTER (WHERE a.state = 'COMMITTED'), 0)
       UNION ALL
       SELECT 'goods', i.goods_id::text, i.held_quantity, i.committed_quantity,
              coalesce(sum(a.quantity) FILTER (WHERE a.state = 'HELD'), 0)::int,
              coalesce(sum(a.quantity) FILTER (WHERE a.state = 'COMMITTED'), 0)::int
         FROM app.goods_inventory i LEFT JOIN app.goods_sales_allocations a ON a.goods_id = i.goods_id
        WHERE i.goods_id = ANY($2::bigint[]) GROUP BY i.goods_id
       HAVING i.held_quantity <> coalesce(sum(a.quantity) FILTER (WHERE a.state = 'HELD'), 0)
           OR i.committed_quantity <> coalesce(sum(a.quantity) FILTER (WHERE a.state = 'COMMITTED'), 0)`,
      [[...scope.offeringIds], [...scope.goodsIds]],
    )
  ).rows as Row[];
}

/** Cumulative deadlocks the server counted for the current database (stats are flushed with a delay, so only a
 * non-zero difference is conclusive; the retry log and the thrown errors are the primary evidence). */
export async function deadlockCount(admin: Client): Promise<number> {
  return Number(
    (
      await admin.query(
        "SELECT deadlocks AS n FROM pg_stat_database WHERE datname = current_database()",
      )
    ).rows[0]?.n ?? 0,
  );
}

// ---- barrier (TST-CON-001: PostgreSQL itself reports the waiting backends, no sleep) -----------------

/** Every backend of the current database waiting on a lock, whatever its role (the stand-in runs as the setup identity). */
export async function blockedBackendPids(admin: Client): Promise<number[]> {
  return (
    await admin.query(
      `SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()
        ORDER BY pid`,
    )
  ).rows.map((row) => row.pid as number);
}

export async function untilBlockedAny(admin: Client, expected: number): Promise<number[]> {
  const giveUp = performance.now() + BARRIER_MS;
  while (performance.now() < giveUp) {
    const pids = await blockedBackendPids(admin);
    if (pids.length >= expected) return pids;
    await delay(5);
  }
  throw new Error(
    `barrier not reached: ${(await blockedBackendPids(admin)).length} of ${expected} backends blocked on a lock`,
  );
}

/** A request digest of a label that two requests share when they are the same request. */
export const requestDigestOf = (label: string): Uint8Array =>
  new Uint8Array(createHash("sha256").update(`r39x-test:request:${label}`).digest());

// ---- shortage and resolve (administrator connection; runtime has no UPDATE on these columns) ------------------

/** Sets an Offering's held_quantity, which makes it smaller than what an Order's HELD Allocations need (REL-REC-018). */
export async function setOfferingHeld(
  admin: Client,
  offeringId: string,
  held: number,
): Promise<void> {
  await admin.query(
    "UPDATE app.entry_ticket_offerings SET held_quantity = $2 WHERE id = $1::bigint",
    [offeringId, held],
  );
}

/** Sets a Goods Inventory's held_quantity (REL-REC-018). */
export async function setInventoryHeld(
  admin: Client,
  goodsId: string,
  held: number,
): Promise<void> {
  await admin.query(
    "UPDATE app.goods_inventory SET held_quantity = $2 WHERE goods_id = $1::bigint",
    [goodsId, held],
  );
}

/**
 * Resolves every unresolved Case of an Order the way the Recovery API would (API-ADM-REC-007: resolved_at, which the
 * runtime role cannot write). Returns how many rows it resolved. A new incident then opens epoch + 1 (REL-REC-013).
 */
export async function resolveCasesOf(admin: Client, orderId: string): Promise<number> {
  return (
    (
      await admin.query(
        `UPDATE app.consistency_review_cases SET resolved_at = now(), resolution_note = 'synthetic-resolution'
          WHERE order_id = $1::bigint AND resolved_at IS NULL`,
        [orderId],
      )
    ).rowCount ?? 0
  );
}

/** The dedupe key REL-REC-019 fixes: r150:<reason_code>:order:<order_public_ref>:epoch-<n>. */
export const caseKey = (reason: string, orderRef: string, epoch: number): string =>
  `r150:${reason}:order:${orderRef}:epoch-${epoch}`;
