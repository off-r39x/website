// Synthetic Karaoke rows for the PR-GK-5 real-PostgreSQL tests (TC-API-011-004, TC-API-011-005). Test only: every
// row is inserted by the setup identity (a plain `pg` Client, never the runtime role) and read back through the
// repository as app_api_runtime. Builds on tests/harness/db/purchase-eligibility-rows.ts (Event, Sales
// Configuration, Scope, Hold) and adds a Slot inserter that takes the usage start and end as given (the older
// insertSlotRow fixes a 15-minute use), a snapshot of the tables a public read must not change, and a helper that
// drops CHECK constraints for the cases that need a value the schema would refuse (non-finite instants, an unknown
// state), restoring them afterwards. Synthetic values only.
import type { Client } from "pg";

import { resetEligibilityRows } from "./purchase-eligibility-rows.ts";

export {
  dbNow,
  giveKaraokeHold,
  insertEligibilityEvent,
  insertProfile,
  insertSalesConfiguration,
  insertScope,
  resetEligibilityRows,
} from "./purchase-eligibility-rows.ts";

const MINUTE = 60_000;
export type SlotStateText = "AVAILABLE" | "HELD" | "SOLD" | "SALES_STOPPED";

export interface SlotSeed {
  ref: string;
  scopeId: string;
  configurationId: string;
  /** Any text when the state CHECK has been dropped (relaxedKaraokeConstraints). */
  state?: SlotStateText | string;
  /** A timestamptz literal (`2030-06-15T01:00:00.000Z`, `infinity`, `10000-01-01 00:00:00+09`, ...). */
  usageStart: string;
  usageEnd: string;
  /** Default: the usage end plus 5 minutes (a finite end only; give it for `infinity` / BC values). */
  cycleEnd?: string;
}

/** Adds minutes to a finite `Date`-parsable instant and returns an ISO text (microseconds are not kept). */
export const plusMinutes = (instant: string, minutes: number): string =>
  new Date(Date.parse(instant) + minutes * MINUTE).toISOString();

/** A Slot with the given usage start and end (the cycle ends 5 minutes after the end unless `cycleEnd` is given). */
export async function insertKaraokeSlot(admin: Client, seed: SlotSeed): Promise<string> {
  const cycleEnd = seed.cycleEnd ?? plusMinutes(seed.usageEnd, 5);
  const result = await admin.query(
    `INSERT INTO app.karaoke_slots(public_ref, exclusive_scope_id, sales_configuration_id, state, usage_start,
        usage_end, cycle_end, generation_cause_key, generation_candidate_no)
     VALUES ($1, $2, $3, $4, $5::timestamptz, $6::timestamptz, $7::timestamptz, gen_random_uuid(), 0)
     RETURNING id::text AS id`,
    [
      seed.ref,
      seed.scopeId,
      seed.configurationId,
      seed.state ?? "AVAILABLE",
      seed.usageStart,
      seed.usageEnd,
      cycleEnd,
    ],
  );
  return result.rows[0].id as string;
}

/**
 * Every row of the tables a public Karaoke read touches or could disturb, as JSON (updated_at included): proves
 * a call wrote nothing (events, the three Karaoke tables, holds, reservations, orders and order items).
 */
export async function karaokeSnapshot(admin: Client): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const table of [
    "events",
    "karaoke_sales_configurations",
    "karaoke_exclusive_scopes",
    "karaoke_slots",
    "karaoke_holds",
    "karaoke_reservations",
    "orders",
    "order_items",
    "business_profiles",
  ])
    out[table] = (
      await admin.query(`SELECT to_jsonb(t) AS j FROM app.${table} t ORDER BY t.id`)
    ).rows.map((row) => row.j);
  return out;
}

/** The Internal IDs and non-public references of every row a public Karaoke response must not show. */
export async function nonPublicKaraokeValues(
  admin: Client,
): Promise<{ ids: string[]; refs: string[] }> {
  const ids: string[] = [];
  const refs: string[] = [];
  for (const table of [
    "events",
    "karaoke_sales_configurations",
    "karaoke_exclusive_scopes",
    "karaoke_slots",
    "karaoke_holds",
    "karaoke_reservations",
    "orders",
    "order_items",
    "business_profiles",
  ]) {
    for (const row of (await admin.query(`SELECT id::text AS id FROM app.${table}`)).rows)
      ids.push(String(row.id));
  }
  for (const table of [
    "karaoke_sales_configurations",
    "karaoke_exclusive_scopes",
    "business_profiles",
  ])
    for (const row of (await admin.query(`SELECT public_ref::text AS ref FROM app.${table}`)).rows)
      refs.push(String(row.ref));
  for (const row of (
    await admin.query("SELECT generation_cause_key::text AS ref FROM app.karaoke_slots")
  ).rows)
    refs.push(String(row.ref));
  return { ids, refs };
}

const RELAXED = [
  ["karaoke_sales_configurations", "ck_karaoke_sales_configurations_sale_control_state"],
  ["karaoke_sales_configurations", "ck_karaoke_sales_configurations_sales_period"],
  ["karaoke_slots", "ck_karaoke_slots_state"],
  ["karaoke_slots", "ck_karaoke_slots_usage_period"],
  ["karaoke_slots", "ck_karaoke_slots_cycle_end"],
] as const;

/**
 * Drops the CHECK constraints a non-finite instant or an unknown state would violate, in the disposable database
 * of the test file, and returns `restore()`. `restore` deletes every row the Karaoke tests insert first (nothing that violated a
 * constraint may remain) and puts the constraints back with their original definitions, so the rest of the file
 * runs against the real schema again. Call it in a `try ... finally`.
 */
export async function relaxKaraokeConstraints(admin: Client): Promise<() => Promise<void>> {
  const saved: { table: string; name: string; definition: string }[] = [];
  for (const [table, name] of RELAXED) {
    const found = await admin.query<{ definition: string }>(
      `SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
        WHERE conrelid = $1::regclass AND conname = $2`,
      [`app.${table}`, name],
    );
    const definition = found.rows[0]?.definition;
    if (!definition) throw new Error(`constraint ${name} is not on app.${table}`);
    saved.push({ table, name, definition });
  }
  for (const { table, name } of saved)
    await admin.query(`ALTER TABLE app.${table} DROP CONSTRAINT ${name}`);
  return async () => {
    // Children first (Holds, Reservations, Orders and the Karaoke tables all go): nothing that violated a constraint may remain.
    await resetEligibilityRows(admin);
    for (const { table, name, definition } of [...saved].reverse())
      await admin.query(`ALTER TABLE app.${table} ADD CONSTRAINT ${name} ${definition}`);
  };
}
