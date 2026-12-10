import { randomBytes, randomUUID } from "node:crypto";
import type { Client } from "pg";
import {
  type OrderStateValue,
  type Seeded,
  type SeededOrder,
  seedEvent,
  seedGoods,
  seedOffering,
} from "./order-release-fixtures.ts";
import {
  insertSalesConfiguration,
  insertScope,
  insertSlotRow,
} from "./purchase-eligibility-rows.ts";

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
  KARAOKE_PURCHASE: "KARAOKE_RESERVATION_CONFIRMED",
};

/** A Notification Request of the Order. render_context carries a marker no answer may show. */
export async function seedNotification(
  admin: Client,
  order: Pick<SeededOrder, "id" | "profile">,
  type: NotificationTypeName,
  state: NotificationStateName,
  marker = "synthetic-render-marker",
  /**
   * The Karaoke Reservation's internal id, written to `source_reservation_id` (SPEC-120 §11: a Karaoke notification names
   * its Order and its Reservation). The runtime role cannot read this column (migration 0013), so it must not change an
   * answer; it is written only to reproduce the real shape of the row.
   */
  reservationId?: string,
): Promise<void> {
  await admin.query(
    `INSERT INTO app.notification_requests(business_cause_key, notification_type, recipient_profile_id, source_order_id,
                                           source_reservation_id, state, render_context, sent_at)
     VALUES (gen_random_uuid(), $1, $2::bigint, $3::bigint, $6::bigint, $4, jsonb_build_object('marker', $5::text),
             CASE WHEN $4 = 'SENT' THEN now() END)`,
    [type, order.profile.id, order.id, state, marker, reservationId ?? null],
  );
}

// ---- Karaoke (PR-L1-2e-1a review, plan v6.3 C-1a-K) ---------------------------------------------------------------

export type KaraokeReservationSeed = "CONFIRMED" | "CANCELED" | "NONE";
export type SeededKaraokeItem = {
  readonly itemId: string;
  readonly slotId: string;
  /** The Karaoke Slot's Public Reference (the answer's `target_ref`). */
  readonly slotRef: string;
  /** The Slot's usage window as the API writes it: UTC, milliseconds, `...Z` (SPEC-100 §28). */
  readonly usageStart: string;
  readonly usageEnd: string;
  readonly reservationRef?: string;
  readonly reservationId?: string;
};
export type SeededKaraokeOrder = {
  readonly id: string;
  readonly ref: string;
  readonly profile: Seeded;
  readonly eventId: string;
  readonly items: readonly SeededKaraokeItem[];
};

const WIRE = `'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`;
const DAY_MS = 24 * 60 * 60 * 1000;
/** The first Slot's end of use; later Slots follow one day apart, each in a Scope of its own (no overlap). */
const FIRST_USAGE_END = Date.parse("2026-12-20T03:30:00.000Z");

/**
 * A KARAOKE_PURCHASE Order written by the administrator with everything a Karaoke read looks at: a Sales Configuration,
 * a Scope and a Slot per line, the KARAOKE Order Items (quantity 1, a synthetic name snapshot, unit amount 3000), the Hold
 * (COMMITTED when the Order is CONFIRMED, EXPIRED / RELEASED when it is terminal, ACTIVE otherwise; the Slot follows:
 * SOLD / AVAILABLE / HELD) and, unless `reservation` is "NONE", the Reservation (CONFIRMED or CANCELED). Default
 * `reservation`: CONFIRMED for a CONFIRMED Order, NONE otherwise. The Reservation's usage snapshot equals the Slot's
 * unless `reservationSnapshot` gives other instants (so that SPEC-100 §28 and §33 can be told apart; the CHECK is only
 * start < end). `slots` is the number of lines (default 1); each line has its own Slot, Hold and Reservation.
 */
export async function seedKaraokeOrder(
  admin: Client,
  seed: {
    profile: Seeded;
    state?: OrderStateValue;
    slots?: number;
    reservation?: KaraokeReservationSeed;
    reservationSnapshot?: { usageStart: string; usageEnd: string };
    eventId?: string;
    /** The Order Item's name snapshot (the Sales Configuration's own name differs). */
    name?: string;
  },
): Promise<SeededKaraokeOrder> {
  const state = seed.state ?? "PREPARED";
  const count = seed.slots ?? 1;
  const reservation = seed.reservation ?? (state === "CONFIRMED" ? "CONFIRMED" : "NONE");
  const eventId = seed.eventId ?? (await seedEvent(admin));
  const holdState =
    state === "CONFIRMED"
      ? "COMMITTED"
      : state === "EXPIRED"
        ? "EXPIRED"
        : state === "CANCELED" || state === "PAYMENT_FAILED"
          ? "RELEASED"
          : "ACTIVE";
  const slotState =
    holdState === "COMMITTED" ? "SOLD" : holdState === "ACTIVE" ? "HELD" : "AVAILABLE";
  const unit = 3000;
  const order = (
    await admin.query(
      `INSERT INTO app.orders(purchase_cause_key, customer_profile_id, purpose, state, currency, total_amount,
                              confirmed_at, terminal_at)
       VALUES (gen_random_uuid(), $1::bigint, 'KARAOKE_PURCHASE', $2, 'JPY', $3::bigint,
               CASE WHEN $2 = 'CONFIRMED' THEN now() END,
               CASE WHEN $2 IN ('PAYMENT_FAILED','CANCELED','EXPIRED') THEN now() END)
       RETURNING id::text AS id, public_ref::text AS ref`,
      [seed.profile.id, state, String(unit * count)],
    )
  ).rows[0] as { id: string; ref: string };

  const configurationId = await insertSalesConfiguration(admin, eventId, {
    ref: randomUUID(),
    startsAt: "2020-01-01T00:00:00.000Z",
    endsAt: "2040-01-01T00:00:00.000Z",
  });
  const items: SeededKaraokeItem[] = [];
  for (let index = 0; index < count; index++) {
    const slotId = await insertSlotRow(admin, {
      ref: randomUUID(),
      scopeId: await insertScope(admin, eventId, `synthetic-scope-${index + 1}`),
      configurationId,
      state: slotState,
      usageEnd: FIRST_USAGE_END + index * DAY_MS,
    });
    const slot = (
      await admin.query(
        `SELECT public_ref::text AS ref,
                to_char(usage_start AT TIME ZONE 'UTC', ${WIRE}) AS usage_start,
                to_char(usage_end AT TIME ZONE 'UTC', ${WIRE}) AS usage_end
           FROM app.karaoke_slots WHERE id = $1::bigint`,
        [slotId],
      )
    ).rows[0] as { ref: string; usage_start: string; usage_end: string };
    const itemId = (
      await admin.query(
        `INSERT INTO app.order_items(order_id, purpose, line_no, quantity, unit_amount, currency,
                                     item_name_snapshot, karaoke_slot_id)
         VALUES ($1::bigint, 'KARAOKE_PURCHASE', $2, 1, $3::bigint, 'JPY', $4, $5::bigint)
         RETURNING id::text AS id`,
        [
          order.id,
          index + 1,
          String(unit),
          seed.name ?? `synthetic-karaoke-slot-${index + 1}`,
          slotId,
        ],
      )
    ).rows[0].id as string;
    const holdId = (
      await admin.query(
        `INSERT INTO app.karaoke_holds(order_id, order_item_id, customer_profile_id, slot_id, state, committed_at,
                                       released_at, expired_at)
         VALUES ($1::bigint, $2::bigint, $3::bigint, $4::bigint, $5,
                 CASE WHEN $5 = 'COMMITTED' THEN now() END, CASE WHEN $5 = 'RELEASED' THEN now() END,
                 CASE WHEN $5 = 'EXPIRED' THEN now() END)
         RETURNING id::text AS id`,
        [order.id, itemId, seed.profile.id, slotId, holdState],
      )
    ).rows[0].id as string;
    let reservationRef: string | undefined;
    let reservationId: string | undefined;
    if (reservation !== "NONE") {
      const row = (
        await admin.query(
          `INSERT INTO app.karaoke_reservations(order_id, order_item_id, hold_id, customer_profile_id, slot_id, state,
                                                usage_start_snapshot, usage_end_snapshot, canceled_at)
           SELECT $1::bigint, $2::bigint, $3::bigint, $4::bigint, $5::bigint, $6::text,
                  coalesce($7::timestamptz, s.usage_start), coalesce($8::timestamptz, s.usage_end),
                  CASE WHEN $6::text = 'CANCELED' THEN now() END
             FROM app.karaoke_slots s WHERE s.id = $5::bigint
           RETURNING id::text AS id, public_ref::text AS ref`,
          [
            order.id,
            itemId,
            holdId,
            seed.profile.id,
            slotId,
            reservation,
            seed.reservationSnapshot?.usageStart ?? null,
            seed.reservationSnapshot?.usageEnd ?? null,
          ],
        )
      ).rows[0] as { id: string; ref: string };
      reservationRef = row.ref;
      reservationId = row.id;
    }
    items.push({
      itemId,
      slotId,
      slotRef: slot.ref,
      usageStart: slot.usage_start,
      usageEnd: slot.usage_end,
      ...(reservationRef !== undefined ? { reservationRef } : {}),
      ...(reservationId !== undefined ? { reservationId } : {}),
    });
  }
  return { id: order.id, ref: order.ref, profile: seed.profile, eventId, items };
}

/** Moves a Karaoke Reservation to CANCELED (canceled_at is set: ck_karaoke_reservations_canceled_at). The Order stays as it is. */
export async function setReservationState(
  admin: Client,
  reservationRef: string,
  state: "CONFIRMED" | "CANCELED",
): Promise<void> {
  await admin.query(
    `UPDATE app.karaoke_reservations
        SET state = $2, canceled_at = CASE WHEN $2 = 'CANCELED' THEN now() END
      WHERE public_ref = $1::uuid`,
    [reservationRef, state],
  );
}

/** A Karaoke Ticket of the Reservation (the runtime role has no SELECT on the table); returns its Public Reference. */
export async function seedKaraokeTicket(
  admin: Client,
  reservationId: string,
  ownerProfileId: string,
): Promise<string> {
  return (
    await admin.query(
      `INSERT INTO app.karaoke_tickets(reservation_id, owner_profile_id, state, expires_at)
       SELECT r.id, $2::bigint, 'VALID', r.usage_end_snapshot FROM app.karaoke_reservations r WHERE r.id = $1::bigint
       RETURNING public_ref::text AS ref`,
      [reservationId, ownerProfileId],
    )
  ).rows[0].ref as string;
}

/** The Karaoke tables a read must leave as they are (SPEC-110 §31 line 1052). */
export const KARAOKE_TABLES = [
  "karaoke_slots",
  "karaoke_holds",
  "karaoke_reservations",
  "karaoke_tickets",
] as const;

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

// ---- PR-L1-2e-1b (API-ORD-001, the owner Order list) -------------------------------------------------------------------

/** The microsecond UTC spelling of `created_at` (plan D-2): the sort key of the list cursor. */
export const MICRO_FORMAT = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;

/**
 * Writes an Order's `created_at` as the administrator (the application never does), to an instant given to the
 * microsecond (`2026-11-01T00:00:00.123456Z`), so that a test can make two Orders tie or differ by microseconds only.
 * Nothing else of the row changes.
 */
export async function setOrderCreatedAt(
  admin: Client,
  orderId: string,
  isoMicros: string,
): Promise<void> {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(isoMicros))
    throw new Error("created_at must be given to the microsecond");
  await admin.query("UPDATE app.orders SET created_at = $1::timestamptz WHERE id = $2::bigint", [
    isoMicros,
    orderId,
  ]);
}

/** An instant `days` before the database clock, truncated to the second, as a microsecond UTC string with `.000000`. */
export async function pastInstant(admin: Client, days: number): Promise<string> {
  return (
    await admin.query(
      `SELECT to_char(date_trunc('second', now() - make_interval(days => $1::int)) AT TIME ZONE 'UTC', ${MICRO_FORMAT}) AS at`,
      [days],
    )
  ).rows[0].at as string;
}

/** `base` plus `micros` microseconds, as a microsecond UTC string. */
export const plusMicros = (base: string, micros: number): string => {
  const millis = Date.parse(base.replace(/\d{3}Z$/, "Z"));
  const sub = Number(base.slice(-4, -1));
  const total = BigInt(millis) * 1000n + BigInt(sub) + BigInt(micros);
  const date = new Date(Number(total / 1000n));
  const rest = Number(total % 1000n)
    .toString()
    .padStart(3, "0");
  return `${date.toISOString().replace(/Z$/, "")}${rest}Z`;
};

export type ListedOrderKey = { ref: string; sortKey: string };

/** The Orders of a Profile as the database holds them: Public Reference and the microsecond sort key. */
export async function ordersOf(admin: Client, profileId: string): Promise<ListedOrderKey[]> {
  const rows = (
    await admin.query(
      `SELECT public_ref::text AS ref, to_char(created_at AT TIME ZONE 'UTC', ${MICRO_FORMAT}) AS sort_key
         FROM app.orders WHERE customer_profile_id = $1::bigint`,
      [profileId],
    )
  ).rows as { ref: string; sort_key: string }[];
  return rows.map((row) => ({ ref: row.ref, sortKey: row.sort_key }));
}

/**
 * The order SPEC-110 §12 gives the owner Order list: `created_at` descending, and for the same instant `public_ref`
 * descending. A canonical UUID's byte order is the order of its lower-case spelling, so the strings compare directly.
 */
export function expectedListOrder(rows: readonly ListedOrderKey[]): string[] {
  return [...rows]
    .sort((a, b) =>
      a.sortKey === b.sortKey ? (a.ref < b.ref ? 1 : -1) : a.sortKey < b.sortKey ? 1 : -1,
    )
    .map((row) => row.ref);
}
