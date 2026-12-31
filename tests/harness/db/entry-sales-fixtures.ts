import type { Client } from "pg";
import { seedGoods } from "./order-release-fixtures.ts";
import {
  giveRole,
  roleAuditRows,
  roleRecords,
  type SeededProfile,
  seedMember,
} from "./role-assignment-fixtures.ts";

// PR-L2-6 test harness for API-ADM-ENT-SALES-001 / 002 / 003 (SPEC-110 §48.1, UCR-110-028, SPEC-100 §15.1 app.entry_ticket_offerings,
// SPEC-160 §35 / §37 UCR-160-008). Synthetic rows only (reserved names, no real Email or Secret), written by the setup identity (the
// administrator connection); the repository under test runs as app_api_runtime. Nothing here is reachable from production code
// (production-no-tests). The Event, Profile, Order and Goods seeds of the purchase harnesses are reused as they are.

export {
  entryItem,
  purchaseInput,
  runtimePool,
  type Seeded,
  seedEvent,
  seedProfiles,
  settle,
  untilBlocked,
  warmPool,
} from "./entry-purchase-fixtures.ts";
export { deadlockCount, seedGoods, untilBlockedAny } from "./order-release-fixtures.ts";
export { roleAuditRows as salesAuditRows, roleRecords as salesRecords };

export const OPERATION_ID = "API-ADM-ENT-SALES-003";

export interface SalesOfferingSeed {
  readonly ref?: string;
  readonly name?: string;
  readonly description?: string | null;
  readonly unitAmount?: number;
  readonly currency?: string;
  /** Instants as ISO text with any precision (default: a period that is on sale now: [now - 1 day, now + 1 day)). */
  readonly salesStartsAt?: string;
  readonly salesEndsAt?: string;
  readonly state?: "ENABLED" | "SUSPENDED";
  readonly capacity?: number;
  readonly held?: number;
  readonly committed?: number;
  readonly purchaseLimit?: number;
  readonly checkinOpensAt?: string | null;
  readonly checkinClosesAt?: string | null;
  /** `updated_at` with up to microseconds (default: the transaction time of the seed). */
  readonly updatedAt?: string;
  readonly createdAt?: string;
}

/** A fully specified Entry Ticket Offering (a CHECK-satisfying row written directly, counters included). */
export async function seedSalesOffering(
  admin: Client,
  eventId: string,
  seed: SalesOfferingSeed = {},
): Promise<{ id: string; ref: string }> {
  const row = (
    await admin.query(
      `INSERT INTO app.entry_ticket_offerings(public_ref, event_id, name, description, unit_amount, currency,
                                              sales_starts_at, sales_ends_at, sale_control_state, sales_capacity,
                                              held_quantity, committed_quantity, purchase_limit,
                                              checkin_opens_at, checkin_closes_at, created_at, updated_at)
       VALUES (coalesce($1::uuid, gen_random_uuid()), $2::bigint, $3, $4, $5::bigint, $6,
               coalesce($7::timestamptz, now() - interval '1 day'), coalesce($8::timestamptz, now() + interval '1 day'),
               $9, $10, $11, $12, $13, $14::timestamptz, $15::timestamptz,
               coalesce($16::timestamptz, transaction_timestamp()), coalesce($17::timestamptz, transaction_timestamp()))
       RETURNING id::text AS id, public_ref::text AS ref`,
      [
        seed.ref ?? null,
        eventId,
        seed.name ?? "合成 入場券",
        seed.description === undefined ? "合成の説明" : seed.description,
        String(seed.unitAmount ?? 3000),
        seed.currency ?? "JPY",
        seed.salesStartsAt ?? null,
        seed.salesEndsAt ?? null,
        seed.state ?? "ENABLED",
        seed.capacity ?? 10,
        seed.held ?? 0,
        seed.committed ?? 0,
        seed.purchaseLimit ?? 2,
        seed.checkinOpensAt ?? null,
        seed.checkinClosesAt ?? null,
        seed.createdAt ?? null,
        seed.updatedAt ?? null,
      ],
    )
  ).rows[0] as { id: string; ref: string };
  return row;
}

/** A Karaoke Sales Configuration of the Event (the other販売設定 a currency change is compared with). */
export async function seedKaraokeSales(
  admin: Client,
  eventId: string,
  currency: string,
): Promise<{ id: string; ref: string }> {
  return (
    await admin.query(
      `INSERT INTO app.karaoke_sales_configurations(event_id, name, unit_amount, currency, sales_starts_at, sales_ends_at,
                                                    sale_control_state, purchase_limit)
       VALUES ($1::bigint, '合成 カラオケ', 500, $2, now() - interval '1 day', now() + interval '1 day', 'ENABLED', 2)
       RETURNING id::text AS id, public_ref::text AS ref`,
      [eventId, currency],
    )
  ).rows[0] as { id: string; ref: string };
}
export const seedGoodsWithCurrency = (admin: Client, eventId: string, currency: string) =>
  seedGoods(admin, eventId, { currency });

/** One Offering as the setup identity reads it, in the wire formats (milliseconds) and the stored one (microseconds). */
export interface StoredOffering {
  ref: string;
  name: string;
  description: string | null;
  unitAmount: string;
  currency: string;
  salesStartsAt: string;
  salesEndsAt: string;
  saleControlState: string;
  salesCapacity: number;
  heldQuantity: number;
  committedQuantity: number;
  purchaseLimit: number;
  checkinOpensAt: string | null;
  checkinClosesAt: string | null;
  /** Milliseconds, UTC (the wire value). */
  updatedAt: string;
  /** Microseconds, UTC (the stored value). */
  updatedAtMicro: string;
}
const MS = `'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`;
const US = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;
const utc = (column: string, format: string) => `to_char(${column} AT TIME ZONE 'UTC', ${format})`;

export async function storedOffering(admin: Client, id: string): Promise<StoredOffering> {
  const r = (
    await admin.query(
      `SELECT public_ref::text AS ref, name, description, unit_amount::text AS unit_amount, currency,
              ${utc("sales_starts_at", MS)} AS starts, ${utc("sales_ends_at", MS)} AS ends, sale_control_state AS state,
              sales_capacity, held_quantity, committed_quantity, purchase_limit,
              ${utc("checkin_opens_at", MS)} AS c_open, ${utc("checkin_closes_at", MS)} AS c_close,
              ${utc("updated_at", MS)} AS updated_ms, ${utc("updated_at", US)} AS updated_us
         FROM app.entry_ticket_offerings WHERE id = $1::bigint`,
      [id],
    )
  ).rows[0] as Record<string, unknown>;
  return {
    ref: r.ref as string,
    name: r.name as string,
    description: r.description as string | null,
    unitAmount: r.unit_amount as string,
    currency: r.currency as string,
    salesStartsAt: r.starts as string,
    salesEndsAt: r.ends as string,
    saleControlState: r.state as string,
    salesCapacity: Number(r.sales_capacity),
    heldQuantity: Number(r.held_quantity),
    committedQuantity: Number(r.committed_quantity),
    purchaseLimit: Number(r.purchase_limit),
    checkinOpensAt: r.c_open as string | null,
    checkinClosesAt: r.c_close as string | null,
    updatedAt: r.updated_ms as string,
    updatedAtMicro: r.updated_us as string,
  };
}

/** The wire detail of a stored Offering (SPEC-110 §48.1 API-ADM-ENT-SALES-002), independent of the code under test. */
export const wireDetail = (row: StoredOffering) => ({
  offering_ref: row.ref,
  name: row.name,
  description: row.description,
  unit_price: { amount: row.unitAmount, currency: row.currency },
  sales_starts_at: row.salesStartsAt,
  sales_ends_at: row.salesEndsAt,
  sale_control_state: row.saleControlState,
  sales_capacity: row.salesCapacity,
  held_quantity: row.heldQuantity,
  committed_quantity: row.committedQuantity,
  purchase_limit: row.purchaseLimit,
  checkin_opens_at: row.checkinOpensAt,
  checkin_closes_at: row.checkinClosesAt,
  updated_at: row.updatedAt,
});

/** Sets an Offering's `updated_at` (microseconds allowed) as the setup identity: the setup of a freshness case. */
export async function setUpdatedAt(admin: Client, id: string, instant: string): Promise<void> {
  await admin.query(
    "UPDATE app.entry_ticket_offerings SET updated_at = $2::timestamptz WHERE id = $1::bigint",
    [id, instant],
  );
}

/** The rows a mutation may write (Audit Events and replay records) and the Offerings of a scope. */
export async function salesWorldCounts(
  admin: Client,
): Promise<{ records: number; audits: number }> {
  return (
    await admin.query(
      `SELECT (SELECT count(*) FROM app.idempotency_records WHERE operation_id = '${OPERATION_ID}')::int AS records,
              (SELECT count(*) FROM app.audit_events WHERE operation_id = '${OPERATION_ID}')::int AS audits`,
    )
  ).rows[0] as { records: number; audits: number };
}

/** A previous test's replay records and Audit Events of every Operation are removed (the runtime role has no DELETE). */
export async function resetSalesWorld(admin: Client): Promise<void> {
  await admin.query("DELETE FROM app.idempotency_records");
  await admin.query("DELETE FROM app.audit_events");
}

/** The Actor: an ACTIVE Administrator with a Business Profile and a directory identity. */
export async function seedAdministrator(admin: Client): Promise<SeededProfile> {
  const profile = await seedMember(admin);
  await giveRole(admin, profile, "ADMINISTRATOR");
  return profile;
}

/** Order Items and Orders that carry the Offering, in the stored form (the Snapshot BR-SAL-002 must keep). */
export async function orderSnapshotsOf(
  admin: Client,
  offeringId: string,
): Promise<
  {
    orderRef: string;
    itemName: string;
    unitAmount: string;
    lineTotal: string;
    orderTotal: string;
    orderCurrency: string;
    allocationState: string;
    quantity: number;
  }[]
> {
  const rows = (
    await admin.query(
      `SELECT o.public_ref::text AS order_ref, i.item_name_snapshot, i.unit_amount::text AS unit_amount,
              i.line_total_amount::text AS line_total, o.total_amount::text AS order_total, o.currency AS order_currency,
              a.state AS allocation_state, i.quantity
         FROM app.order_items i
         JOIN app.orders o ON o.id = i.order_id
         JOIN app.entry_sales_allocations a ON a.order_item_id = i.id
        WHERE i.entry_offering_id = $1::bigint ORDER BY i.id`,
      [offeringId],
    )
  ).rows as Record<string, unknown>[];
  return rows.map((r) => ({
    orderRef: r.order_ref as string,
    itemName: r.item_name_snapshot as string,
    unitAmount: r.unit_amount as string,
    lineTotal: r.line_total as string,
    orderTotal: r.order_total as string,
    orderCurrency: r.order_currency as string,
    allocationState: r.allocation_state as string,
    quantity: Number(r.quantity),
  }));
}

/** Sum of HELD Allocation quantities of an Offering (must equal held_quantity). */
export async function heldAllocationSum(admin: Client, offeringId: string): Promise<number> {
  return Number(
    (
      await admin.query(
        `SELECT coalesce(sum(quantity), 0)::int AS n FROM app.entry_sales_allocations
          WHERE offering_id = $1::bigint AND state = 'HELD'`,
        [offeringId],
      )
    ).rows[0].n,
  );
}

/** The Orders of a Profile scope (the purchases of a race). */
export async function orderCountOf(admin: Client, offeringId: string): Promise<number> {
  return Number(
    (
      await admin.query(
        "SELECT count(DISTINCT order_id) AS n FROM app.order_items WHERE entry_offering_id = $1::bigint",
        [offeringId],
      )
    ).rows[0].n,
  );
}

/**
 * A test-only fault (SPEC-170 TST-FLT-002: nothing in production): a BEFORE UPDATE trigger on app.entry_ticket_offerings that adds
 * a million to `held_quantity` of the row being written, so that a write the API judged valid is refused by
 * ck_entry_ticket_offerings_capacity (SQLSTATE 23514): a defect of the judgement that only the CHECK still catches (SPEC-110 §50,
 * G-2). `fired()` is how often it ran (kept across ROLLBACK); `remove()` drops the trigger and its schema.
 */
export async function installCounterCorruption(admin: Client): Promise<{
  fired(): Promise<number>;
  remove(): Promise<void>;
}> {
  const schema = `r39x_fault_${Math.random().toString(16).slice(2, 14).padEnd(12, "0")}`;
  await admin.query(`CREATE SCHEMA ${schema};
    CREATE SEQUENCE ${schema}.fired_seq;
    CREATE FUNCTION ${schema}.corrupt() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
      SET search_path = pg_catalog, pg_temp AS $fn$
    BEGIN
      PERFORM nextval('${schema}.fired_seq');
      NEW.held_quantity := NEW.held_quantity + 1000000;
      RETURN NEW;
    END
    $fn$;
    CREATE TRIGGER corrupt BEFORE UPDATE ON app.entry_ticket_offerings
      FOR EACH ROW EXECUTE FUNCTION ${schema}.corrupt()`);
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
      await admin.query(
        `DROP TRIGGER IF EXISTS corrupt ON app.entry_ticket_offerings; DROP SCHEMA ${schema} CASCADE`,
      );
    },
  };
}

/**
 * The advisory lock of the initial data seed (SPEC-100 DB-SEED-002), which a PATCH with a `currency` takes too (SPEC-110 §48.1
 * Currency). The key is written out here, not imported, so that the implementation cannot change both sides at once.
 */
export const takeSeedLock = "SELECT pg_advisory_xact_lock(hashtext('app:initial-data-seed'))";

export async function backendPidOf(client: Client): Promise<number> {
  return Number((await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
}

/**
 * The `usename` (default app_api_runtime) backends that PostgreSQL reports as waiting for the very advisory lock `holderPid`
 * holds (pg_locks).
 */
export async function advisoryWaitersOf(
  admin: Client,
  holderPid: number,
  usename = "app_api_runtime",
): Promise<number[]> {
  return (
    await admin.query(
      `SELECT w.pid FROM pg_locks w
         JOIN pg_locks h ON h.locktype = w.locktype AND h.database = w.database AND h.classid = w.classid
                        AND h.objid = w.objid AND h.objsubid = w.objsubid AND h.granted
         JOIN pg_stat_activity a ON a.pid = w.pid AND a.usename = $2
        WHERE w.locktype = 'advisory' AND NOT w.granted AND h.pid = $1 ORDER BY w.pid`,
      [holderPid, usename],
    )
  ).rows.map((row) => row.pid as number);
}

/** How many advisory locks `pid` holds. */
export async function advisoryLocksHeldBy(admin: Client, pid: number): Promise<number> {
  return Number(
    (
      await admin.query(
        "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid = $1",
        [pid],
      )
    ).rows[0].n,
  );
}

/** The `usename` backends of this database that are inside a pg_sleep (a delay trigger of entry-sales-audit-faults.ts). */
export async function sleepingBackends(admin: Client, usename: string): Promise<number[]> {
  return (
    await admin.query(
      `SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND usename = $1 AND wait_event = 'PgSleep' ORDER BY pid`,
      [usename],
    )
  ).rows.map((row) => row.pid as number);
}
