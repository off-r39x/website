// SPEC-100 §55: read-only modules for the public content (API-PUB-001..005, API-PUB-012; SPEC-110 §26.1)
// the public Goods (API-PUB-010..011; SPEC-110 §26.2) and the public Karaoke reads (API-PUB-006..009;
// SPEC-110 §26.3).
// One use case per function, database work only. Every function is exactly one plain statement on the
// pool (an autocommit statement is one snapshot; DEV-DB-008): no transaction, no write, no row lock.
// The rows, the Event count and, for the Entry read, the sales period judgement (statement_timestamp()
// compared with the timestamptz columns, microseconds kept) all come out of that one statement, so they
// are mutually consistent.
//
// The "current Event" is the only Event there is (SPEC-100 DB-SEED-001, DB-SEED-007): the statements read
// at most two Events to learn whether there are 0, 1 or 2 or more, and select content rows only when
// there is exactly one (API-PUB-READ-002). FAQ / Announcement / Sponsor Logo rows are selected by
// `state = 'PUBLISHED'` in the statement's WHERE (DB-SAL-001, DB-SAL-002), never filtered afterwards.
// No Internal ID, Publication State, administrative timestamp or counter is selected (SPEC-110 §9, §55).
//
// The statements are hand-written SQL because the Event count and the content rows must come from the
// same statement, which the query builder does not express. Identifiers are static text and the one
// value (the Announcement ref) is a bound parameter (DEV-DB-004). timestamptz and bigint columns are
// cast to text in the statement and decoded here with node-postgres's own parser / as a lossless string.

import { performance } from "node:perf_hooks";
import { DrizzleQueryError, type SQL, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { type Pool, types } from "pg";
import { isDatabaseTemporaryFailure, typeDirectQueryFailure } from "../errors.ts";
import { logDirectQueryTimeout } from "../observability.ts";

/** `YYYY-MM-DDTHH:mm:ss.sssZ` (SPEC-110 §10). */
type IsoUtc = string;

export type PublicEventRow = {
  publicRef: string;
  name: string;
  summary: string | null;
  startsAt: IsoUtc | null;
  endsAt: IsoUtc | null;
  businessTimezone: string;
  venueName: string | null;
  venueDetails: string | null;
  accessInformation: string | null;
  participantNotices: string | null;
};
export type PublicFaqRow = {
  publicRef: string;
  question: string;
  answer: string;
  sortOrder: number;
};
export type PublicAnnouncementRow = {
  publicRef: string;
  title: string;
  body: string;
  /** NULL is returned as it is; the API's response schema refuses it (API-PUB-READ-006). */
  publishedAt: IsoUtc | null;
};
export type PublicEntryOfferingRow = {
  publicRef: string;
  name: string;
  description: string | null;
  /** bigint as a decimal string (lossless, DEV-DB-006). */
  unitAmount: string;
  currency: string;
  salesStartsAt: IsoUtc;
  salesEndsAt: IsoUtc;
  saleControlState: "ENABLED" | "SUSPENDED";
  purchaseLimit: number;
  /** `sales_capacity - held_quantity - committed_quantity > 0`. The counters themselves never leave here. */
  hasRemainingCapacity: boolean;
  /** `statement_timestamp() < sales_starts_at`, judged in SQL on timestamptz (API-PUB-005). */
  salesNotStarted: boolean;
  /** `statement_timestamp() >= sales_ends_at`, judged in SQL on timestamptz (API-PUB-005). */
  salesClosed: boolean;
};
export type PublicGoodsRow = {
  publicRef: string;
  name: string;
  description: string | null;
  /** bigint as a decimal string (lossless, DEV-DB-006). */
  unitAmount: string;
  currency: string;
  salesStartsAt: IsoUtc;
  salesEndsAt: IsoUtc;
  saleControlState: "ENABLED" | "SUSPENDED";
  purchaseLimit: number;
  /**
   * `saleable_capacity - held_quantity - committed_quantity > 0` over the Goods Inventory row. `null`:
   * the Goods has no Inventory row (DB-GDS-001 broken); passed on, never guessed (API-PUB-GDS-004).
   * The counters themselves never leave here.
   */
  hasRemainingCapacity: boolean | null;
  /** `statement_timestamp() < sales_starts_at`, judged in SQL on timestamptz (API-PUB-GDS-003). */
  salesNotStarted: boolean;
  /** `statement_timestamp() >= sales_ends_at`, judged in SQL on timestamptz (API-PUB-GDS-003). */
  salesClosed: boolean;
};
export type PublicSponsorLogoRow = {
  publicRef: string;
  displayName: string;
  imageUrl: string;
  linkUrl: string | null;
  sortOrder: number;
};

export type PublicEventRead =
  | { status: "found"; event: PublicEventRow }
  | { status: "none" }
  | { status: "multiple" }
  | { status: "unavailable" };
export type PublicListRead<Row> =
  | { status: "ok"; items: Row[] }
  | { status: "multiple_events" }
  | { status: "unavailable" };
export type PublicAnnouncementRead =
  | { status: "found"; announcement: PublicAnnouncementRow }
  | { status: "not_found" }
  | { status: "multiple_events" }
  | { status: "unavailable" };
export type PublicGoodsListRead =
  | { status: "ok"; items: PublicGoodsRow[] }
  | { status: "multiple_events" }
  | { status: "unavailable" };
export type PublicGoodsRead =
  | { status: "found"; goods: PublicGoodsRow }
  | { status: "not_found" }
  | { status: "multiple_events" }
  | { status: "unavailable" };
export type PublicEntryOfferingsRead =
  | { status: "ok"; items: PublicEntryOfferingRow[] }
  | { status: "multiple_events" }
  | { status: "unavailable" };

/** A Karaoke Slot state as ck_karaoke_slots_state allows it; an unknown stored value is passed on as it is. */
type PublicKaraokeSlotState = "AVAILABLE" | "HELD" | "SOLD" | "SALES_STOPPED";
/**
 * The Karaoke Sales Configuration of the Event, as stored (API-PUB-KRK-005, plan 5.3). Instants are
 * `YYYY-MM-DDTHH:mm:ss.sssZ`, or the text of a non-finite value (`infinity`) which the service refuses
 * (API-PUB-KRK-006). `saleControlState` is passed on even when it is outside the CHECK list.
 */
export type PublicKaraokeConfigurationRow = {
  name: string;
  /** bigint as a decimal string (lossless, DEV-DB-006). */
  unitAmount: string;
  currency: string;
  salesStartsAt: IsoUtc;
  salesEndsAt: IsoUtc;
  saleControlState: "ENABLED" | "SUSPENDED";
  purchaseLimit: number;
  standardUsageMinutes: number;
  standardMaintenanceMinutes: number;
  /** `statement_timestamp() < sales_starts_at`, judged in SQL on timestamptz (API-PUB-KRK-003). */
  salesNotStarted: boolean;
  /** `statement_timestamp() >= sales_ends_at`, judged in SQL on timestamptz (API-PUB-KRK-003). */
  salesClosed: boolean;
};
/**
 * One Slot (API-PUB-KRK-005). `businessDate` and `hour` are `usage_start` in Asia/Tokyo; both are `null` when the
 * Slot has no business date (a non-finite `usage_start`, or a JST date outside years 0001..9999).
 */
export type PublicKaraokeSlotRow = {
  publicRef: string;
  state: PublicKaraokeSlotState;
  usageStart: IsoUtc;
  usageEnd: IsoUtc;
  /** `statement_timestamp() >= usage_end - 30 minutes`, judged in SQL on timestamptz (API-PUB-KRK-004 (7)). */
  paymentWindowTooShort: boolean;
  businessDate: string | null;
  hour: number | null;
};
export type PublicKaraokeCountStatus =
  | { status: "no_configuration" }
  | { status: "multiple_events" }
  | { status: "multiple_configurations" }
  | { status: "unavailable" };
export type PublicKaraokeSalesRead =
  | {
      status: "ok";
      configuration: PublicKaraokeConfigurationRow;
      /** The distinct business dates of every Slot of the Event, ascending. */
      saleDates: string[];
      /** Any Slot of the Event has no business date, a non-finite `usage_end` or a `state` outside the four. */
      hasInvalidSlot: boolean;
    }
  | PublicKaraokeCountStatus;
export type PublicKaraokeDaySlotsRead =
  | {
      status: "ok";
      configuration: PublicKaraokeConfigurationRow;
      /** Any Slot of the Event has no business date, whatever the requested date is. */
      hasUndatableSlot: boolean;
      items: PublicKaraokeSlotRow[];
    }
  | PublicKaraokeCountStatus;
export type PublicKaraokeSlotRead =
  | {
      status: "found";
      configuration: PublicKaraokeConfigurationRow;
      slot: PublicKaraokeSlotRow;
    }
  | { status: "not_found"; configuration: PublicKaraokeConfigurationRow }
  | PublicKaraokeCountStatus;

// node-postgres's own timestamptz parser (pg-types / postgres-date), as in transactions/profile.ts: it
// keeps the year, the offset and the BC era of the text PostgreSQL sends.
const parseTimestamptz = types.getTypeParser(types.builtins.TIMESTAMPTZ) as (text: string) => Date;
// PostgreSQL accepts 'infinity' / '-infinity' for timestamptz, which the parser does not turn into an
// instant (it answers a number, not a Date). Such a value is not guessed and not thrown (a 500): the
// text is passed on unchanged, so the response schema refuses the row (SPEC-110 §26.1 API-PUB-READ-006).
const iso = (text: string): IsoUtc => {
  const parsed: unknown = parseTimestamptz(text);
  return parsed instanceof Date && Number.isFinite(parsed.getTime()) ? parsed.toISOString() : text;
};
const isoOrNull = (text: string | null): IsoUtc | null => (text === null ? null : iso(text));
/** A column the table declares NOT NULL. A NULL here is a defect, never a value to hide. */
function present<T>(value: T | null): T {
  if (value === null) throw new Error("Unexpected NULL in a NOT NULL public content column");
  return value;
}

/** drizzle-orm wraps driver errors in DrizzleQueryError (the SQLSTATE is on `cause`). */
const isFromDriver = (error: unknown): error is DrizzleQueryError =>
  error instanceof DrizzleQueryError && error.cause !== undefined;

// The Event scope shared by the content reads: `cnt` is always exactly one row, holding the number of
// Events seen (0, 1, or 2 meaning "2 or more") and the Event's id when there is exactly one.
const EVENT_SCOPE: SQL = sql`
  ev AS (SELECT id FROM app.events ORDER BY id LIMIT 2),
  cnt AS (SELECT count(*)::int AS event_count, min(id) AS event_id FROM ev)`;
// The row filter of a content read (alias `e` is the content table): the single Event's rows only. With
// 0 or 2 or more Events no row is selected.
const IN_EVENT: SQL = sql`(SELECT event_count FROM cnt) = 1 AND e.event_id = (SELECT event_id FROM cnt)`;

type EventCount = { event_count: number };

// API-PUB-010 / 011 (SPEC-110 §26.2): the Goods of the single Event with its Inventory. A LEFT JOIN, so a
// Goods without an Inventory row (DB-GDS-001 broken) is still read, with a NULL capacity flag, and the
// service fails the Operation (API-PUB-GDS-004) instead of the row silently disappearing. The sales
// period is judged with this statement's own statement_timestamp() on timestamptz (microseconds kept).
// `goodsRef` narrows to one Goods (the detail) when given.
const goodsStatement = (goodsRef: string | undefined): SQL => sql`
  WITH ${EVENT_SCOPE},
  pub AS (
    SELECT e.public_ref AS public_ref, e.name AS name, e.description AS description,
      e.unit_amount AS unit_amount, e.currency AS currency,
      e.sales_starts_at AS sales_starts_at, e.sales_ends_at AS sales_ends_at,
      e.sale_control_state AS sale_control_state, e.purchase_limit AS purchase_limit,
      CASE WHEN i.goods_id IS NULL THEN NULL
        ELSE (i.saleable_capacity::bigint - i.held_quantity - i.committed_quantity) > 0
      END AS has_remaining_capacity,
      statement_timestamp() < e.sales_starts_at AS sales_not_started,
      statement_timestamp() >= e.sales_ends_at AS sales_closed,
      e.created_at AS created_at
    FROM app.goods e
    LEFT JOIN app.goods_inventory i ON i.goods_id = e.id
    WHERE ${IN_EVENT}${goodsRef === undefined ? sql`` : sql` AND e.public_ref = ${goodsRef}::uuid`}
  )
  SELECT cnt.event_count AS event_count,
    pub.public_ref::text AS public_ref, pub.name AS name, pub.description AS description,
    pub.unit_amount::text AS unit_amount, pub.currency AS currency,
    pub.sales_starts_at::text AS sales_starts_at, pub.sales_ends_at::text AS sales_ends_at,
    pub.sale_control_state AS sale_control_state, pub.purchase_limit AS purchase_limit,
    pub.has_remaining_capacity AS has_remaining_capacity,
    pub.sales_not_started AS sales_not_started, pub.sales_closed AS sales_closed
  FROM cnt LEFT JOIN pub ON true
  ORDER BY pub.created_at ASC, pub.public_ref ASC`;

type GoodsStatementRow = EventCount & {
  public_ref: string | null;
  name: string | null;
  description: string | null;
  unit_amount: string | null;
  currency: string | null;
  sales_starts_at: string | null;
  sales_ends_at: string | null;
  sale_control_state: "ENABLED" | "SUSPENDED" | null;
  purchase_limit: number | null;
  has_remaining_capacity: boolean | null;
  sales_not_started: boolean | null;
  sales_closed: boolean | null;
};

/** The Goods rows of a goodsStatement result (the `cnt` row without a Goods is skipped). */
function goodsRowsOf(rows: GoodsStatementRow[]): PublicGoodsRow[] {
  const items: PublicGoodsRow[] = [];
  for (const row of rows)
    if (row.public_ref !== null)
      items.push({
        publicRef: row.public_ref,
        name: present(row.name),
        description: row.description,
        unitAmount: present(row.unit_amount),
        currency: present(row.currency),
        salesStartsAt: iso(present(row.sales_starts_at)),
        salesEndsAt: iso(present(row.sales_ends_at)),
        saleControlState: present(row.sale_control_state),
        purchaseLimit: present(row.purchase_limit),
        hasRemainingCapacity: row.has_remaining_capacity,
        salesNotStarted: present(row.sales_not_started),
        salesClosed: present(row.sales_closed),
      });
  return items;
}

// API-PUB-006..009 (SPEC-110 §26.3). One statement per read, built from the same parts:
//   * `cnt` (Events, 0 / 1 / 2 or more) and `cc` (Karaoke Sales Configurations of the single Event, 0 / 1 / 2 or
//     more) are counted before any Slot is read: Slots are selected only when both counts are exactly one
//     (API-PUB-KRK-001), so a count problem never depends on which Slot or date was asked for;
//   * the configuration row and its two period flags come out of the same statement as the Slots, judged with
//     this statement's own statement_timestamp() on timestamptz (no millisecond rounding);
//   * a Slot's business date and hour are `usage_start AT TIME ZONE 'Asia/Tokyo'` (KRK-TIM-004). A Slot has no
//     business date when `usage_start` is not finite or its JST date is outside years 0001..9999; that is
//     `usage_start < lo OR usage_start >= hi` on the instants of JST 0001-01-01 00:00 and JST 10000-01-01 00:00
//     (-infinity is below every finite value and infinity above, so one condition catches both kinds, and
//     ix_karaoke_slots_usage_start serves it). A Slot like that is never filtered away by a date range: the
//     range of any valid business date lies inside [lo, hi), and the flag is read by its own EXISTS;
//   * the Slots of one business date are those whose `usage_start AT TIME ZONE 'Asia/Tokyo'` falls on that
//     date, the same expression as the business date itself. A range on the instants of local midnight alone
//     is not enough: on a day with a repeated hour (1948-09-12, the end of Japanese daylight time) PostgreSQL
//     resolves the ambiguous 00:00 to the later instant, which would move the first 00:xx to the previous
//     day. The range is one day wider on each side (so ix_karaoke_slots_usage_start still serves it) and the
//     date equality decides;
//   * the payment window is `statement_timestamp() + 30 minutes >= usage_end`, the same comparison as
//     `>= usage_end - 30 minutes` without subtracting from usage_end, which overflows near the lowest
//     timestamptz (a Slot like that has no business date and must reach the service, which answers 503);
//   * a value the contract cannot carry (a non-finite instant, an unknown state or control state) is passed on
//     as it is, never thrown and never dropped (the service answers 503, API-PUB-KRK-006).
// No Internal ID, cycle end, Scope, generation key, Hold, Order, Reservation, counter or timestamp is selected.
const KARAOKE_SLOT_STATES_SQL = sql`('AVAILABLE', 'HELD', 'SOLD', 'SALES_STOPPED')`;
const KARAOKE_DATABLE_FROM: SQL = sql`(SELECT lo FROM bounds)`;
const KARAOKE_DATABLE_TO: SQL = sql`(SELECT hi FROM bounds)`;
const karaokeDatable = (alias: string): SQL =>
  sql`(${sql.raw(alias)}.usage_start >= ${KARAOKE_DATABLE_FROM} AND ${sql.raw(alias)}.usage_start < ${KARAOKE_DATABLE_TO})`;
const karaokeUndatable = (alias: string): SQL =>
  sql`(${sql.raw(alias)}.usage_start < ${KARAOKE_DATABLE_FROM} OR ${sql.raw(alias)}.usage_start >= ${KARAOKE_DATABLE_TO})`;
const karaokeBusinessDate = (alias: string): SQL =>
  sql`CASE WHEN ${karaokeDatable(alias)} THEN to_char(${sql.raw(alias)}.usage_start AT TIME ZONE 'Asia/Tokyo', 'YYYY-MM-DD') END`;
const karaokeHour = (alias: string): SQL =>
  sql`CASE WHEN ${karaokeDatable(alias)} THEN extract(hour FROM ${sql.raw(alias)}.usage_start AT TIME ZONE 'Asia/Tokyo')::int END`;

// The Event and configuration counts and the configuration row. `cfg` is empty unless there is exactly one
// Event with exactly one configuration.
const KARAOKE_HEAD: SQL = sql`
  WITH ${EVENT_SCOPE},
  bounds AS (
    SELECT make_timestamp(1, 1, 1, 0, 0, 0) AT TIME ZONE 'Asia/Tokyo' AS lo,
      make_timestamp(10000, 1, 1, 0, 0, 0) AT TIME ZONE 'Asia/Tokyo' AS hi),
  cfgs AS (
    SELECT c.id AS id FROM app.karaoke_sales_configurations c
    WHERE (SELECT event_count FROM cnt) = 1 AND c.event_id = (SELECT event_id FROM cnt)
    ORDER BY c.id LIMIT 2),
  cc AS (SELECT count(*)::int AS configuration_count, min(id) AS configuration_id FROM cfgs),
  cfg AS (
    SELECT c.name AS name, c.unit_amount AS unit_amount, c.currency AS currency,
      c.sales_starts_at AS sales_starts_at, c.sales_ends_at AS sales_ends_at,
      c.sale_control_state AS sale_control_state, c.purchase_limit AS purchase_limit,
      c.standard_usage_minutes AS standard_usage_minutes,
      c.standard_maintenance_minutes AS standard_maintenance_minutes,
      statement_timestamp() < c.sales_starts_at AS sales_not_started,
      statement_timestamp() >= c.sales_ends_at AS sales_closed
    FROM app.karaoke_sales_configurations c
    WHERE (SELECT configuration_count FROM cc) = 1 AND c.id = (SELECT configuration_id FROM cc))`;
// The Slots of the single Event (a Slot belongs to an Event through its Exclusive Scope).
const KARAOKE_SLOT_SCOPE: SQL = sql`
    JOIN app.karaoke_exclusive_scopes x ON x.id = s.exclusive_scope_id
    WHERE (SELECT configuration_count FROM cc) = 1 AND x.event_id = (SELECT event_id FROM cnt)`;
const KARAOKE_SLOT_CTE = (filter: SQL): SQL => sql`
  sl AS (
    SELECT s.public_ref AS public_ref, s.state AS state, s.usage_start AS usage_start,
      s.usage_end AS usage_end,
      statement_timestamp() + interval '30 minutes' >= s.usage_end AS payment_window_too_short,
      ${karaokeBusinessDate("s")} AS business_date, ${karaokeHour("s")} AS slot_hour
    FROM app.karaoke_slots s${KARAOKE_SLOT_SCOPE} AND ${filter})`;
const KARAOKE_COLUMNS: SQL = sql`
  cnt.event_count AS event_count, cc.configuration_count AS configuration_count,
  cfg.name AS name, cfg.unit_amount::text AS unit_amount, cfg.currency AS currency,
  cfg.sales_starts_at::text AS sales_starts_at, cfg.sales_ends_at::text AS sales_ends_at,
  cfg.sale_control_state AS sale_control_state, cfg.purchase_limit AS purchase_limit,
  cfg.standard_usage_minutes AS standard_usage_minutes,
  cfg.standard_maintenance_minutes AS standard_maintenance_minutes,
  cfg.sales_not_started AS sales_not_started, cfg.sales_closed AS sales_closed`;
const KARAOKE_SLOT_COLUMNS: SQL = sql`
  sl.public_ref::text AS slot_ref, sl.state AS slot_state, sl.usage_start::text AS slot_usage_start,
  sl.usage_end::text AS slot_usage_end, sl.payment_window_too_short AS payment_window_too_short,
  sl.business_date AS business_date, sl.slot_hour AS slot_hour`;

// API-PUB-006: the configuration, the distinct business dates of every Slot and the invalid-Slot flag.
const karaokeSalesStatement = (): SQL => sql`
  ${KARAOKE_HEAD},
  all_slots AS (
    SELECT s.state AS state, s.usage_end AS usage_end, ${karaokeBusinessDate("s")} AS business_date
    FROM app.karaoke_slots s${KARAOKE_SLOT_SCOPE}),
  agg AS (
    SELECT coalesce(
        (SELECT array_agg(d.business_date) FROM (
          SELECT DISTINCT a.business_date AS business_date FROM all_slots a
          WHERE a.business_date IS NOT NULL) d),
        ARRAY[]::text[]) AS sale_dates,
      EXISTS (
        SELECT 1 FROM all_slots a
        WHERE a.business_date IS NULL OR NOT isfinite(a.usage_end)
          OR a.state NOT IN ${KARAOKE_SLOT_STATES_SQL}) AS has_invalid_slot)
  SELECT ${KARAOKE_COLUMNS}, agg.sale_dates AS sale_dates, agg.has_invalid_slot AS has_invalid_slot
  FROM cnt CROSS JOIN cc LEFT JOIN cfg ON true CROSS JOIN agg`;

// API-PUB-007 / 008: the Slots of one business date (`date` is a bound parameter) in `usage_start ASC,
// public_ref ASC` order, and whether the Event has any Slot without a business date.
const karaokeDaySlotsStatement = (date: string): SQL => sql`
  ${KARAOKE_HEAD},
  ${KARAOKE_SLOT_CTE(sql`s.usage_start >= ((${date}::date - 1)::timestamp AT TIME ZONE 'Asia/Tokyo')
      AND s.usage_start < ((${date}::date + 2)::timestamp AT TIME ZONE 'Asia/Tokyo')
      AND ${karaokeDatable("s")}
      AND (s.usage_start AT TIME ZONE 'Asia/Tokyo')::date = ${date}::date`)},
  und AS (
    SELECT EXISTS (
      SELECT 1 FROM app.karaoke_slots s${KARAOKE_SLOT_SCOPE} AND ${karaokeUndatable("s")}
    ) AS has_undatable_slot)
  SELECT ${KARAOKE_COLUMNS}, und.has_undatable_slot AS has_undatable_slot, ${KARAOKE_SLOT_COLUMNS}
  FROM cnt CROSS JOIN cc LEFT JOIN cfg ON true CROSS JOIN und LEFT JOIN sl ON true
  ORDER BY sl.usage_start ASC, sl.public_ref ASC`;

// API-PUB-009: the Slot of one ref (a bound parameter) of the single Event, with its business date or null.
const karaokeSlotStatement = (slotRef: string): SQL => sql`
  ${KARAOKE_HEAD},
  ${KARAOKE_SLOT_CTE(sql`s.public_ref = ${slotRef}::uuid`)}
  SELECT ${KARAOKE_COLUMNS}, ${KARAOKE_SLOT_COLUMNS}
  FROM cnt CROSS JOIN cc LEFT JOIN cfg ON true LEFT JOIN sl ON true`;

type KaraokeStatementRow = EventCount & {
  configuration_count: number;
  name: string | null;
  unit_amount: string | null;
  currency: string | null;
  sales_starts_at: string | null;
  sales_ends_at: string | null;
  sale_control_state: "ENABLED" | "SUSPENDED" | null;
  purchase_limit: number | null;
  standard_usage_minutes: number | null;
  standard_maintenance_minutes: number | null;
  sales_not_started: boolean | null;
  sales_closed: boolean | null;
  sale_dates?: string[];
  has_invalid_slot?: boolean;
  has_undatable_slot?: boolean;
  slot_ref?: string | null;
  slot_state?: PublicKaraokeSlotState | null;
  slot_usage_start?: string | null;
  slot_usage_end?: string | null;
  payment_window_too_short?: boolean | null;
  business_date?: string | null;
  slot_hour?: number | null;
};

/** The count outcome of a Karaoke statement (API-PUB-KRK-001): `undefined` when exactly one Event and one configuration. */
function karaokeCountStatus(row: KaraokeStatementRow): PublicKaraokeCountStatus | undefined {
  if (row.event_count > 1) return { status: "multiple_events" };
  if (row.event_count === 0 || row.configuration_count === 0) return { status: "no_configuration" };
  if (row.configuration_count > 1) return { status: "multiple_configurations" };
  return undefined;
}
function karaokeConfigurationOf(row: KaraokeStatementRow): PublicKaraokeConfigurationRow {
  return {
    name: present(row.name),
    unitAmount: present(row.unit_amount),
    currency: present(row.currency),
    salesStartsAt: iso(present(row.sales_starts_at)),
    salesEndsAt: iso(present(row.sales_ends_at)),
    saleControlState: present(row.sale_control_state),
    purchaseLimit: present(row.purchase_limit),
    standardUsageMinutes: present(row.standard_usage_minutes),
    standardMaintenanceMinutes: present(row.standard_maintenance_minutes),
    salesNotStarted: present(row.sales_not_started),
    salesClosed: present(row.sales_closed),
  };
}
/** The Slot of a row of the Slot statements, or `undefined` for the row that carries none (the LEFT JOIN row). */
function karaokeSlotOf(row: KaraokeStatementRow): PublicKaraokeSlotRow | undefined {
  if (row.slot_ref === undefined || row.slot_ref === null) return undefined;
  return {
    publicRef: row.slot_ref,
    state: present(row.slot_state ?? null),
    usageStart: iso(present(row.slot_usage_start ?? null)),
    usageEnd: iso(present(row.slot_usage_end ?? null)),
    paymentWindowTooShort: present(row.payment_window_too_short ?? null),
    businessDate: row.business_date ?? null,
    hour: row.slot_hour ?? null,
  };
}

export function createPublicContentRepository(pool: Pool) {
  const db = drizzle(pool);

  // Runs the one statement. A driver rejection that is a database temporary failure (a statement
  // timeout, 57014, included: SPEC-110 section 50) is `undefined` (the caller answers `unavailable`);
  // anything else is rethrown (a defect, a constraint: the HTTP boundary answers 500), as in
  // transactions/profile.ts. Only the driver's
  // rejection (the cause drizzle wraps) came from the database: one without a SQLSTATE (a refused
  // connection, a pool acquisition timeout) is typed as unavailable first.
  async function run<Row extends Record<string, unknown>>(
    queryName: string,
    statement: SQL,
  ): Promise<Row[] | undefined> {
    const startedAt = performance.now();
    try {
      // The statement names and casts every column (see the SELECT lists), so a row is the declared shape.
      return (await db.execute(statement)).rows as Row[];
    } catch (caught) {
      const fromDriver = isFromDriver(caught);
      const error = fromDriver ? caught.cause : caught;
      if (fromDriver) logDirectQueryTimeout(pool, error, { queryName, startedAt });
      if (isDatabaseTemporaryFailure(fromDriver ? typeDirectQueryFailure(error) : error))
        return undefined;
      throw error;
    }
  }

  return {
    /** API-PUB-001. */
    async readPublicEvent(): Promise<PublicEventRead> {
      type Row = {
        public_ref: string;
        name: string;
        summary: string | null;
        starts_at: string | null;
        ends_at: string | null;
        business_timezone: string;
        venue_name: string | null;
        venue_details: string | null;
        access_information: string | null;
        participant_notices: string | null;
      };
      const rows = await run<Row>(
        "public_content.read_event",
        sql`
        SELECT e.public_ref::text AS public_ref, e.name AS name, e.summary AS summary,
          e.starts_at::text AS starts_at, e.ends_at::text AS ends_at,
          e.business_timezone AS business_timezone, e.venue_name AS venue_name,
          e.venue_details AS venue_details, e.access_information AS access_information,
          e.participant_notices AS participant_notices
        FROM app.events e
        ORDER BY e.id
        LIMIT 2`,
      );
      if (!rows) return { status: "unavailable" };
      const [row, second] = rows;
      if (!row) return { status: "none" };
      if (second) return { status: "multiple" };
      return {
        status: "found",
        event: {
          publicRef: row.public_ref,
          name: row.name,
          summary: row.summary,
          startsAt: isoOrNull(row.starts_at),
          endsAt: isoOrNull(row.ends_at),
          businessTimezone: row.business_timezone,
          venueName: row.venue_name,
          venueDetails: row.venue_details,
          accessInformation: row.access_information,
          participantNotices: row.participant_notices,
        },
      };
    },

    /** API-PUB-002. Order: `sort_order ASC, public_ref ASC` (API-PUB-READ-005). */
    async listPublishedFaqs(): Promise<PublicListRead<PublicFaqRow>> {
      type Row = EventCount & {
        public_ref: string | null;
        question: string | null;
        answer: string | null;
        sort_order: number | null;
      };
      const rows = await run<Row>(
        "public_content.list_faqs",
        sql`
        WITH ${EVENT_SCOPE},
        pub AS (
          SELECT e.public_ref AS public_ref, e.question AS question, e.answer AS answer,
            e.sort_order AS sort_order
          FROM app.faq_items e
          WHERE e.state = 'PUBLISHED' AND ${IN_EVENT}
        )
        SELECT cnt.event_count AS event_count, pub.public_ref::text AS public_ref,
          pub.question AS question, pub.answer AS answer, pub.sort_order AS sort_order
        FROM cnt LEFT JOIN pub ON true
        ORDER BY pub.sort_order ASC, pub.public_ref ASC`,
      );
      if (!rows) return { status: "unavailable" };
      if (rows.some((row) => row.event_count > 1)) return { status: "multiple_events" };
      const items: PublicFaqRow[] = [];
      for (const row of rows)
        if (row.public_ref !== null)
          items.push({
            publicRef: row.public_ref,
            question: present(row.question),
            answer: present(row.answer),
            sortOrder: present(row.sort_order),
          });
      return { status: "ok", items };
    },

    /** API-PUB-003. Order: `published_at DESC, public_ref DESC` (API-PUB-READ-005, SPEC-110 §12). */
    async listPublishedAnnouncements(): Promise<PublicListRead<PublicAnnouncementRow>> {
      type Row = EventCount & {
        public_ref: string | null;
        title: string | null;
        body: string | null;
        published_at: string | null;
      };
      const rows = await run<Row>(
        "public_content.list_announcements",
        sql`
        WITH ${EVENT_SCOPE},
        pub AS (
          SELECT e.public_ref AS public_ref, e.title AS title, e.body AS body,
            e.published_at AS published_at
          FROM app.announcements e
          WHERE e.state = 'PUBLISHED' AND ${IN_EVENT}
        )
        SELECT cnt.event_count AS event_count, pub.public_ref::text AS public_ref,
          pub.title AS title, pub.body AS body, pub.published_at::text AS published_at
        FROM cnt LEFT JOIN pub ON true
        ORDER BY pub.published_at DESC, pub.public_ref DESC`,
      );
      if (!rows) return { status: "unavailable" };
      if (rows.some((row) => row.event_count > 1)) return { status: "multiple_events" };
      const items: PublicAnnouncementRow[] = [];
      for (const row of rows)
        if (row.public_ref !== null)
          items.push({
            publicRef: row.public_ref,
            title: present(row.title),
            body: present(row.body),
            publishedAt: isoOrNull(row.published_at),
          });
      return { status: "ok", items };
    },

    /**
     * API-PUB-004. A DRAFT / ARCHIVED row and an absent row are the same `not_found`: the statement
     * selects only a PUBLISHED row, so the other kinds are not even read.
     */
    async readPublishedAnnouncement(announcementRef: string): Promise<PublicAnnouncementRead> {
      type Row = EventCount & {
        public_ref: string | null;
        title: string | null;
        body: string | null;
        published_at: string | null;
      };
      const rows = await run<Row>(
        "public_content.read_announcement",
        sql`
        WITH ${EVENT_SCOPE},
        pub AS (
          SELECT e.public_ref AS public_ref, e.title AS title, e.body AS body,
            e.published_at AS published_at
          FROM app.announcements e
          WHERE e.public_ref = ${announcementRef}::uuid AND e.state = 'PUBLISHED' AND ${IN_EVENT}
        )
        SELECT cnt.event_count AS event_count, pub.public_ref::text AS public_ref,
          pub.title AS title, pub.body AS body, pub.published_at::text AS published_at
        FROM cnt LEFT JOIN pub ON true`,
      );
      if (!rows) return { status: "unavailable" };
      if (rows.some((row) => row.event_count > 1)) return { status: "multiple_events" };
      for (const row of rows)
        if (row.public_ref !== null)
          return {
            status: "found",
            announcement: {
              publicRef: row.public_ref,
              title: present(row.title),
              body: present(row.body),
              publishedAt: isoOrNull(row.published_at),
            },
          };
      return { status: "not_found" };
    },

    /**
     * API-PUB-005. Order: `created_at ASC, public_ref ASC`. The judgement time is the statement's own
     * `statement_timestamp()`, compared with the timestamptz columns in the same statement (not rounded to
     * milliseconds), so the capacity flag and the period flags are one snapshot (API-PUB-005 販売状態).
     */
    async listEntryOfferings(): Promise<PublicEntryOfferingsRead> {
      type Row = EventCount & {
        public_ref: string | null;
        name: string | null;
        description: string | null;
        unit_amount: string | null;
        currency: string | null;
        sales_starts_at: string | null;
        sales_ends_at: string | null;
        sale_control_state: "ENABLED" | "SUSPENDED" | null;
        purchase_limit: number | null;
        has_remaining_capacity: boolean | null;
        sales_not_started: boolean | null;
        sales_closed: boolean | null;
      };
      const rows = await run<Row>(
        "public_content.list_entry_offerings",
        sql`
        WITH ${EVENT_SCOPE},
        pub AS (
          SELECT e.public_ref AS public_ref, e.name AS name, e.description AS description,
            e.unit_amount AS unit_amount, e.currency AS currency,
            e.sales_starts_at AS sales_starts_at, e.sales_ends_at AS sales_ends_at,
            e.sale_control_state AS sale_control_state, e.purchase_limit AS purchase_limit,
            (e.sales_capacity::bigint - e.held_quantity - e.committed_quantity) > 0
              AS has_remaining_capacity,
            statement_timestamp() < e.sales_starts_at AS sales_not_started,
            statement_timestamp() >= e.sales_ends_at AS sales_closed,
            e.created_at AS created_at
          FROM app.entry_ticket_offerings e
          WHERE ${IN_EVENT}
        )
        SELECT cnt.event_count AS event_count,
          pub.public_ref::text AS public_ref, pub.name AS name, pub.description AS description,
          pub.unit_amount::text AS unit_amount, pub.currency AS currency,
          pub.sales_starts_at::text AS sales_starts_at, pub.sales_ends_at::text AS sales_ends_at,
          pub.sale_control_state AS sale_control_state, pub.purchase_limit AS purchase_limit,
          pub.has_remaining_capacity AS has_remaining_capacity,
          pub.sales_not_started AS sales_not_started, pub.sales_closed AS sales_closed
        FROM cnt LEFT JOIN pub ON true
        ORDER BY pub.created_at ASC, pub.public_ref ASC`,
      );
      if (!rows) return { status: "unavailable" };
      if (rows.some((row) => row.event_count > 1)) return { status: "multiple_events" };
      const items: PublicEntryOfferingRow[] = [];
      for (const row of rows)
        if (row.public_ref !== null)
          items.push({
            publicRef: row.public_ref,
            name: present(row.name),
            description: row.description,
            unitAmount: present(row.unit_amount),
            currency: present(row.currency),
            salesStartsAt: iso(present(row.sales_starts_at)),
            salesEndsAt: iso(present(row.sales_ends_at)),
            saleControlState: present(row.sale_control_state),
            purchaseLimit: present(row.purchase_limit),
            hasRemainingCapacity: present(row.has_remaining_capacity),
            salesNotStarted: present(row.sales_not_started),
            salesClosed: present(row.sales_closed),
          });
      return { status: "ok", items };
    },

    /** API-PUB-010. Order: `created_at ASC, public_ref ASC` (API-PUB-GDS-001); every Goods of the Event. */
    async listGoods(): Promise<PublicGoodsListRead> {
      const rows = await run<GoodsStatementRow>(
        "public_content.list_goods",
        goodsStatement(undefined),
      );
      if (!rows) return { status: "unavailable" };
      if (rows.some((row) => row.event_count > 1)) return { status: "multiple_events" };
      return { status: "ok", items: goodsRowsOf(rows) };
    },

    /**
     * API-PUB-011. An absent Goods and a Goods of no current Event are the same `not_found` (the
     * statement selects only the single Event's Goods of that ref).
     */
    async readGoods(goodsRef: string): Promise<PublicGoodsRead> {
      const rows = await run<GoodsStatementRow>(
        "public_content.read_goods",
        goodsStatement(goodsRef),
      );
      if (!rows) return { status: "unavailable" };
      if (rows.some((row) => row.event_count > 1)) return { status: "multiple_events" };
      const [goods] = goodsRowsOf(rows);
      return goods ? { status: "found", goods } : { status: "not_found" };
    },

    /**
     * API-PUB-006. The configuration with its period flags, the distinct business dates of every Slot of the
     * Event (all states, ascending) and whether any Slot is one the response cannot carry (no business date, a
     * non-finite `usage_end`, an unknown state). No Slot field leaves here.
     */
    async readKaraokeSales(): Promise<PublicKaraokeSalesRead> {
      const rows = await run<KaraokeStatementRow>(
        "public_content.read_karaoke_sales",
        karaokeSalesStatement(),
      );
      if (!rows) return { status: "unavailable" };
      const [row] = rows;
      if (!row) throw new Error("The Karaoke sales statement returned no row");
      const counted = karaokeCountStatus(row);
      if (counted) return counted;
      return {
        status: "ok",
        configuration: karaokeConfigurationOf(row),
        // ISO dates sort as text; the order does not depend on the database collation.
        saleDates: [...(row.sale_dates ?? [])].sort(),
        hasInvalidSlot: present(row.has_invalid_slot ?? null),
      };
    },

    /**
     * API-PUB-007 / 008. Every Slot of the business date `date` (a validated `YYYY-MM-DD`; it is a bound
     * parameter), whatever its state, in `usage_start ASC, public_ref ASC` order. A date without a Slot is
     * `ok` with no items and still carries the configuration (the service validates it first, A-1).
     */
    async listKaraokeDaySlots(date: string): Promise<PublicKaraokeDaySlotsRead> {
      const rows = await run<KaraokeStatementRow>(
        "public_content.list_karaoke_day_slots",
        karaokeDaySlotsStatement(date),
      );
      if (!rows) return { status: "unavailable" };
      const [first] = rows;
      if (!first) throw new Error("The Karaoke day statement returned no row");
      const counted = karaokeCountStatus(first);
      if (counted) return counted;
      const items: PublicKaraokeSlotRow[] = [];
      for (const row of rows) {
        const slot = karaokeSlotOf(row);
        if (slot) items.push(slot);
      }
      return {
        status: "ok",
        configuration: karaokeConfigurationOf(first),
        hasUndatableSlot: present(first.has_undatable_slot ?? null),
        items,
      };
    },

    /**
     * API-PUB-009. The Slot of that ref in the single Event, with the same row shape as the list. A ref that is
     * absent (or not of the Event) is `not_found` and still carries the configuration (A-1).
     */
    async readKaraokeSlot(slotRef: string): Promise<PublicKaraokeSlotRead> {
      const rows = await run<KaraokeStatementRow>(
        "public_content.read_karaoke_slot",
        karaokeSlotStatement(slotRef),
      );
      if (!rows) return { status: "unavailable" };
      const [row] = rows;
      if (!row) throw new Error("The Karaoke slot statement returned no row");
      const counted = karaokeCountStatus(row);
      if (counted) return counted;
      const slot = karaokeSlotOf(row);
      const configuration = karaokeConfigurationOf(row);
      return slot
        ? { status: "found", configuration, slot }
        : { status: "not_found", configuration };
    },

    /** API-PUB-012. Order: `sort_order ASC, public_ref ASC`. */
    async listPublishedSponsorLogos(): Promise<PublicListRead<PublicSponsorLogoRow>> {
      type Row = EventCount & {
        public_ref: string | null;
        display_name: string | null;
        image_url: string | null;
        link_url: string | null;
        sort_order: number | null;
      };
      const rows = await run<Row>(
        "public_content.list_sponsor_logos",
        sql`
        WITH ${EVENT_SCOPE},
        pub AS (
          SELECT e.public_ref AS public_ref, e.display_name AS display_name,
            e.image_url AS image_url, e.link_url AS link_url, e.sort_order AS sort_order
          FROM app.sponsor_logos e
          WHERE e.state = 'PUBLISHED' AND ${IN_EVENT}
        )
        SELECT cnt.event_count AS event_count, pub.public_ref::text AS public_ref,
          pub.display_name AS display_name, pub.image_url AS image_url,
          pub.link_url AS link_url, pub.sort_order AS sort_order
        FROM cnt LEFT JOIN pub ON true
        ORDER BY pub.sort_order ASC, pub.public_ref ASC`,
      );
      if (!rows) return { status: "unavailable" };
      if (rows.some((row) => row.event_count > 1)) return { status: "multiple_events" };
      const items: PublicSponsorLogoRow[] = [];
      for (const row of rows)
        if (row.public_ref !== null)
          items.push({
            publicRef: row.public_ref,
            displayName: present(row.display_name),
            imageUrl: present(row.image_url),
            linkUrl: row.link_url,
            sortOrder: present(row.sort_order),
          });
      return { status: "ok", items };
    },
  };
}
