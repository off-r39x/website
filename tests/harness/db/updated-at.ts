// Helpers for the updated_at precision tests of the public content administration (PR-L2-5-0, SPEC-100 DB-TIM-004, UCR-100-007).
// Test only: a row's `updated_at` is set to, and read back at, the microsecond, so that a case can place a row at a sub-millisecond
// instant and prove that an operation that must not change the row (a NOOP) leaves it unchanged to the microsecond, and that an
// operation that changes it moves it forward even inside the same millisecond. Used by the PR-L2-5-0 database case and by the
// resource cases of PR-L2-5a to PR-L2-5d. Synthetic data only; nothing here is reachable from production code.
//
// The table is one of a closed union that only test code writes (never a client value), so interpolating it is not an injection
// path. Use it with the setup (administrator) connection, or with a runtime connection inside a transaction that is rolled back.
import type { ClientBase } from "pg";

/** The tables whose rows an administrator edits with an `expected_updated_at` (DB-TIM-004). */
export type UpdatedAtTable =
  | "app.events"
  | "app.faq_items"
  | "app.announcements"
  | "app.sponsor_logos";

/** `YYYY-MM-DDTHH:mm:ss.ffffffZ` (UTC, six fraction digits). */
export const MICROS_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

const TABLES: readonly UpdatedAtTable[] = [
  "app.events",
  "app.faq_items",
  "app.announcements",
  "app.sponsor_logos",
];
function checkedTable(table: UpdatedAtTable): UpdatedAtTable {
  if (!TABLES.includes(table)) throw new Error("Unexpected updated_at table");
  return table;
}

/** Sets `updated_at` of the row with this Public Reference to an instant with microseconds (UTC, `...ffffffZ`). */
export async function setUpdatedAtMicros(
  client: ClientBase,
  table: UpdatedAtTable,
  publicRef: string,
  isoMicros: string,
): Promise<void> {
  if (!MICROS_UTC.test(isoMicros)) throw new Error("Expected an instant with six fraction digits");
  const result = await client.query(
    `UPDATE ${checkedTable(table)} SET updated_at = $2::timestamptz WHERE public_ref = $1::uuid`,
    [publicRef, isoMicros],
  );
  if (result.rowCount !== 1) throw new Error("Expected exactly one row to be updated");
}

/** The `updated_at` of the row, to the microsecond (`YYYY-MM-DDTHH:mm:ss.ffffffZ`, UTC). */
export async function readUpdatedAtMicros(
  client: ClientBase,
  table: UpdatedAtTable,
  publicRef: string,
): Promise<string> {
  const result = await client.query(
    `SELECT to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
       FROM ${checkedTable(table)} WHERE public_ref = $1::uuid`,
    [publicRef],
  );
  const row = result.rows[0] as { at: string } | undefined;
  if (row === undefined) throw new Error("Expected one row");
  return row.at;
}
