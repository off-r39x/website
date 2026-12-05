import { randomBytes, randomUUID } from "node:crypto";
import type { Client } from "pg";
import {
  type Seeded,
  type SeededOrder,
  seedGoods,
  seedOffering,
} from "./order-release-fixtures.ts";

// PR-L1-2e-1a test harness for API-ORD-003 (SPEC-110 §31, UCR-110-019; SPEC-100 §16-§18, §21, §24, §42). Synthetic rows only
// (no real name, Email address, Secret or Stripe object; Receipt URLs are https://receipt.example.test/... strings that do
// not exist and Checkout Session IDs are cs_test_ strings that do not exist), written by the setup identity (the
// administrator connection); the repository under test runs as app_api_runtime. Nothing here is reachable from production
// code (production-no-tests). `seedOrder`, `seedGoods`, `seedOffering` and the pool helpers of the Order release harness
// are reused as they are; this file adds the rows an owner read looks at: Entry Tickets, completed Payment Bindings and
// Notification Requests.

export {
  type AllocationStateValue,
  type OrderStateValue,
  type Seeded,
  type SeededOrder,
  seedEvent,
  seedGoods,
  seedOffering,
  seedOrder,
} from "./order-release-fixtures.ts";

export const ALL_STATES = [
  "PREPARED",
  "AWAITING_PAYMENT",
  "CONFIRMED",
  "PAYMENT_FAILED",
  "CANCELED",
  "EXPIRED",
  "REVIEW_REQUIRED",
] as const;
export type OrderStateName = (typeof ALL_STATES)[number];

/** SPEC-110 §31: PREPARED / AWAITING_PAYMENT -> PENDING; PAYMENT_FAILED / CANCELED / EXPIRED -> TERMINAL_FAILURE. */
export const OUTCOME_OF: Record<OrderStateName, string> = {
  PREPARED: "PENDING",
  AWAITING_PAYMENT: "PENDING",
  CONFIRMED: "CONFIRMED",
  PAYMENT_FAILED: "TERMINAL_FAILURE",
  CANCELED: "TERMINAL_FAILURE",
  EXPIRED: "TERMINAL_FAILURE",
  REVIEW_REQUIRED: "REVIEW_REQUIRED",
};

/** A Business Profile with a fixed Public Reference and Auth Subject (the Principal stub names both). */
export async function seedOwner(
  admin: Client,
  seed: { ref?: string; authSubject?: string } = {},
): Promise<Seeded & { authSubject: string }> {
  const authSubject = seed.authSubject ?? randomUUID();
  const row = (
    await admin.query(
      `INSERT INTO app.business_profiles(public_ref, auth_subject) VALUES (coalesce($1::uuid, gen_random_uuid()), $2)
       RETURNING id::text AS id, public_ref::text AS ref`,
      [seed.ref ?? null, authSubject],
    )
  ).rows[0] as Seeded;
  return { id: row.id, ref: row.ref, authSubject };
}

/** The Order's own columns an owner read shows, in the wire format the API uses (UTC, milliseconds). */
export async function orderRow(
  admin: Client,
  orderId: string,
): Promise<{
  ref: string;
  purpose: string;
  state: string;
  createdAt: string;
  total: string;
  currency: string;
}> {
  const row = (
    await admin.query(
      `SELECT public_ref::text AS ref, purpose, state, total_amount::text AS total, currency,
              to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at
         FROM app.orders WHERE id = $1::bigint`,
      [orderId],
    )
  ).rows[0] as {
    ref: string;
    purpose: string;
    state: string;
    created_at: string;
    total: string;
    currency: string;
  };
  return {
    ref: row.ref,
    purpose: row.purpose,
    state: row.state,
    createdAt: row.created_at,
    total: row.total,
    currency: row.currency,
  };
}

/**
 * An Entry Ticket of an Order Item (`itemId` is one of `SeededOrder.entry[].itemId`). `ref` fixes the Public Reference,
 * so that a test can make the reference order differ from the order the answer must follow (line_no, issuance ordinal).
 */
export async function seedTicket(
  admin: Client,
  order: Pick<SeededOrder, "id" | "profile">,
  seed: {
    itemId: string;
    ordinal: number;
    ref?: string;
    state?: "VALID" | "USED" | "CANCELED" | "EXPIRED";
  },
): Promise<string> {
  const purpose = (
    await admin.query("SELECT purpose FROM app.orders WHERE id = $1::bigint", [order.id])
  ).rows[0].purpose as string;
  return (
    await admin.query(
      `INSERT INTO app.entry_tickets(public_ref, order_id, order_item_id, order_purpose, owner_profile_id,
                                     issuance_ordinal, state)
       VALUES (coalesce($1::uuid, gen_random_uuid()), $2::bigint, $3::bigint, $4, $5::bigint, $6, $7)
       RETURNING public_ref::text AS ref`,
      [
        seed.ref ?? null,
        order.id,
        seed.itemId,
        purpose,
        order.profile.id,
        seed.ordinal,
        seed.state ?? "VALID",
      ],
    )
  ).rows[0].ref as string;
}

/** Fixes the Public Reference of a Goods Order Item (so that its order differs from the line order). */
export async function setGoodsItemRef(admin: Client, itemId: string, ref: string): Promise<void> {
  await admin.query(
    "UPDATE app.goods_order_items SET public_ref = $2::uuid WHERE order_item_id = $1::bigint",
    [itemId, ref],
  );
}

/** The Public References of an Order's Goods Order Items, whatever order the database returns them in. */
export async function goodsItemRefs(admin: Client, orderId: string): Promise<Map<string, string>> {
  const rows = (
    await admin.query(
      "SELECT order_item_id::text AS item, public_ref::text AS ref FROM app.goods_order_items WHERE order_id = $1::bigint",
      [orderId],
    )
  ).rows as { item: string; ref: string }[];
  return new Map(rows.map((row) => [row.item, row.ref]));
}

export type BindingSeed = {
  /** The Checkout Attempt number; it must be unused for the Order. */
  attemptNo: number;
  /** `payment_completed_at` as an ISO instant, or null for a Binding that has not completed. */
  completedAt: string | null;
  receiptUrl: string | null;
  /** Only one Binding of an Order may be active (ux_payment_bindings_order_active). Default: inactive. */
  active?: boolean;
};

/** A Checkout Attempt and a Payment Binding with the given completion time and Receipt URL. */
export async function seedBinding(
  admin: Client,
  order: Pick<SeededOrder, "id">,
  seed: BindingSeed,
): Promise<void> {
  const attempt = (
    await admin.query(
      `INSERT INTO app.checkout_attempts(order_id, attempt_no, stripe_idempotency_key, creation_result)
       VALUES ($1::bigint, $2, $3, 'SUCCEEDED') RETURNING id::text AS id`,
      [order.id, seed.attemptNo, `synthetic-idempotency-${randomUUID()}`],
    )
  ).rows[0].id as string;
  const active = seed.active ?? false;
  await admin.query(
    `INSERT INTO app.payment_bindings(order_id, checkout_attempt_id, stripe_checkout_session_id,
                                      checkout_session_created_at, amount_total, currency, payment_completed_at,
                                      stripe_receipt_url, is_active, deactivated_at)
     VALUES ($1::bigint, $2::bigint, $3, now() - interval '1 hour', 0, 'JPY', $4::timestamptz, $5, $6,
             CASE WHEN $6 THEN NULL ELSE now() END)`,
    [
      order.id,
      attempt,
      `cs_test_${randomBytes(12).toString("hex")}`,
      seed.completedAt,
      seed.receiptUrl,
      active,
    ],
  );
}

export type NotificationTypeName =
  | "ENTRY_PURCHASE_CONFIRMED"
  | "GOODS_PURCHASE_CONFIRMED"
  | "ENTRY_GOODS_PURCHASE_CONFIRMED"
  | "KARAOKE_RESERVATION_CONFIRMED"
  | "KARAOKE_RESERVATION_CANCELED"
  | "ORDER_REFUND_SUCCEEDED";
export type NotificationStateName = "PENDING" | "SENT" | "FAILED_RETRYABLE" | "CANCELED";

/** The Notification Type of an Order's own confirmation (SPEC-120 §9). */
export const CONFIRMATION_TYPE: Record<string, NotificationTypeName> = {
  ENTRY_TICKET_PURCHASE: "ENTRY_PURCHASE_CONFIRMED",
  GOODS_PURCHASE: "GOODS_PURCHASE_CONFIRMED",
  ENTRY_GOODS_PURCHASE: "ENTRY_GOODS_PURCHASE_CONFIRMED",
};

/** A Notification Request of the Order. render_context carries a marker no answer may show. */
export async function seedNotification(
  admin: Client,
  order: Pick<SeededOrder, "id" | "profile">,
  type: NotificationTypeName,
  state: NotificationStateName,
  marker = "synthetic-render-marker",
): Promise<void> {
  await admin.query(
    `INSERT INTO app.notification_requests(business_cause_key, notification_type, recipient_profile_id, source_order_id,
                                           state, render_context, sent_at)
     VALUES (gen_random_uuid(), $1, $2::bigint, $3::bigint, $4, jsonb_build_object('marker', $5::text),
             CASE WHEN $4 = 'SENT' THEN now() END)`,
    [type, order.profile.id, order.id, state, marker],
  );
}

/**
 * A fingerprint that also changes when a row is rewritten with the same values: the row text with its system columns
 * (xmin, ctid), over every table of the app schema. An UPDATE of any kind, even a no-op one, changes it.
 */
export async function rewriteFingerprint(admin: Client): Promise<Record<string, string>> {
  const tables = (
    await admin.query("SELECT tablename FROM pg_tables WHERE schemaname = 'app' ORDER BY tablename")
  ).rows as { tablename: string }[];
  const out: Record<string, string> = {};
  for (const { tablename } of tables) {
    const quoted = `app."${tablename.replaceAll('"', '""')}"`;
    out[tablename] = (
      await admin.query(
        `SELECT coalesce(md5(string_agg(t.xmin::text || ':' || t.ctid::text || ':' || t::text, '|'
                                        ORDER BY t.ctid::text)), 'empty') AS digest
           FROM ${quoted} t`,
      )
    ).rows[0].digest as string;
  }
  return out;
}

/** Row counts of the tables a read must never add to (PAY-BRW-002). */
export async function counts(
  admin: Client,
  tables: readonly string[],
): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const table of tables)
    out[table] = Number((await admin.query(`SELECT count(*) AS n FROM app.${table}`)).rows[0].n);
  return out;
}

/** Goods of a given name and price (seedGoods fixes the name). */
export async function seedGoodsLine(
  admin: Client,
  eventId: string,
  options: { unitAmount: number; name: string },
): Promise<Seeded> {
  const goods = await seedGoods(admin, eventId, { unitAmount: options.unitAmount });
  await admin.query("UPDATE app.goods SET name = $2 WHERE id = $1::bigint", [
    goods.id,
    options.name,
  ]);
  return goods;
}

/** An Entry Offering of a given name and price. */
export async function seedOfferingNamed(
  admin: Client,
  eventId: string,
  options: { unitAmount: number; name: string },
): Promise<Seeded> {
  return seedOffering(admin, eventId, { unitAmount: options.unitAmount, name: options.name });
}
