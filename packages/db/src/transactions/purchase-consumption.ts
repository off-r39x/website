// Internal SQL parts that count a Profile's OWN consumption per purchase target. Not exported from
// index.ts. Used by the lock-free eligibility read (API-PUR-ELG-001, transactions/purchase-eligibility.ts)
// and meant to be imported by the purchase-start transaction (L1-2c), which runs it as a separate statement
// after it has locked the Profile and the Offering with FOR UPDATE.
//
// Rules (SPEC-030 §7.5, BR-SAL-006; DB-ENT-001, DB-ENT-003, DB-GDS-001, BR-KRK-010, KRK-CAN-014):
// - Counted by STATE, never by a deadline or a clock: Entry / Goods count HELD and COMMITTED Allocations
//   (RELEASED is excluded); a COMMITTED one stays counted after the Order is canceled or refunded.
// - Karaoke counts the Profile's ACTIVE Holds and its Reservations (CONFIRMED and CANCELED), limited to the
//   Slots of the given Sales Configuration (the sales unit, plan OI-11).
// - The Profile is the internal business_profiles.id (resolving an Auth Subject is the caller's job).
// - No lock clause is emitted here. Values reach the statement as bound parameters: every argument is an SQL
//   fragment (`sql` from drizzle-orm) the caller builds, e.g. a parameter or the name of one of its CTEs;
//   no value is ever spliced into the text (DEV-DB-004).
//
// Passing a bigint[]: a JS array interpolated into `sql` expands to ($1, $2), which is a row, not an array,
// and breaks. Bind ONE parameter and cast it, e.g. sql`${"{1,2}"}::bigint[]`, or build it in SQL with
// ARRAY[${id}::bigint] or a CTE's `(SELECT array_agg(id) FROM cte)`.
//
// Every part is a SELECT (to be used as `WITH name AS (<part>)`) returning one row per distinct target id,
// including targets with no consumption (zeros). Sums are bigint columns: cast to text and check
// Number.isSafeInteger on the way out (DEV-DB-006).
import { type SQL, sql } from "drizzle-orm";

/** The distinct target ids of a `bigint[]` expression. */
const distinctTargets = (ids: SQL): SQL =>
  sql`(SELECT DISTINCT u.id FROM unnest(${ids}) AS u(id)) t`;

/**
 * Entry: columns `target_id` (entry_ticket_offerings.id), `own_held`, `own_committed` (bigint).
 * @param profileId SQL expression of bigint: business_profiles.id.
 * @param offeringIds SQL expression of bigint[]: entry_ticket_offerings.id values.
 */
export function entryConsumption(profileId: SQL, offeringIds: SQL): SQL {
  return sql`
    SELECT t.id AS target_id,
      coalesce(sum(a.quantity) FILTER (WHERE a.state = 'HELD'), 0) AS own_held,
      coalesce(sum(a.quantity) FILTER (WHERE a.state = 'COMMITTED'), 0) AS own_committed
    FROM ${distinctTargets(offeringIds)}
    LEFT JOIN (
      SELECT a.offering_id, a.quantity, a.state
      FROM app.entry_sales_allocations a
      JOIN app.orders o ON o.id = a.order_id
      WHERE o.customer_profile_id = ${profileId} AND a.state IN ('HELD', 'COMMITTED')
    ) a ON a.offering_id = t.id
    GROUP BY t.id`;
}

/**
 * Goods: columns `target_id` (goods.id), `own_held`, `own_committed` (bigint).
 * @param profileId SQL expression of bigint: business_profiles.id.
 * @param goodsIds SQL expression of bigint[]: goods.id values.
 */
export function goodsConsumption(profileId: SQL, goodsIds: SQL): SQL {
  return sql`
    SELECT t.id AS target_id,
      coalesce(sum(a.quantity) FILTER (WHERE a.state = 'HELD'), 0) AS own_held,
      coalesce(sum(a.quantity) FILTER (WHERE a.state = 'COMMITTED'), 0) AS own_committed
    FROM ${distinctTargets(goodsIds)}
    LEFT JOIN (
      SELECT a.goods_id, a.quantity, a.state
      FROM app.goods_sales_allocations a
      JOIN app.goods_order_items i ON i.order_item_id = a.goods_order_item_id
      WHERE i.customer_profile_id = ${profileId} AND a.state IN ('HELD', 'COMMITTED')
    ) a ON a.goods_id = t.id
    GROUP BY t.id`;
}

/**
 * Karaoke: columns `target_id` (karaoke_sales_configurations.id), `own_active_holds`,
 * `own_reservations` (bigint; Reservations in CONFIRMED and CANCELED), over the Slots of that configuration.
 * @param profileId SQL expression of bigint: business_profiles.id.
 * @param configurationIds SQL expression of bigint[]: karaoke_sales_configurations.id values.
 */
export function karaokeConsumption(profileId: SQL, configurationIds: SQL): SQL {
  return sql`
    SELECT t.id AS target_id,
      (SELECT count(*) FROM app.karaoke_holds h
         JOIN app.karaoke_slots s ON s.id = h.slot_id
         WHERE h.customer_profile_id = ${profileId} AND h.state = 'ACTIVE'
           AND s.sales_configuration_id = t.id) AS own_active_holds,
      (SELECT count(*) FROM app.karaoke_reservations r
         JOIN app.karaoke_slots s ON s.id = r.slot_id
         WHERE r.customer_profile_id = ${profileId} AND r.state IN ('CONFIRMED', 'CANCELED')
           AND s.sales_configuration_id = t.id) AS own_reservations
    FROM ${distinctTargets(configurationIds)}`;
}
