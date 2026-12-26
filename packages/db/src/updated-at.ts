// SPEC-100 DB-TIM-004 (UCR-100-007), SPEC-110 section 10 / section 46.1 item 3: SQL fragments for a table whose Operations take
// `expected_updated_at`. `updated_at` is stored to the microsecond; the wire and the comparison use the millisecond it is truncated
// to, and every UPDATE moves it past its previous value even within the same millisecond. A repository builds its constant
// statements from these at module load. The column is a code-written identifier checked against a fixed form and a value is always
// a `$n` placeholder (SEC-API-018, SEC-API-019); a bad argument is a programming error that fails when the module is loaded.

/** A code-defined column reference: `updated_at` or `<alias>.updated_at` (the alias is a lower-case identifier). */
export type UpdatedAtColumn = "updated_at" | `${string}.updated_at`;

const COLUMN = /^(?:[a-z][a-z0-9_]{0,62}\.)?updated_at$/;

function checkedColumn(column: string): string {
  if (typeof column !== "string" || !COLUMN.test(column))
    throw new Error("Invalid updated_at SQL fragment: column");
  return column;
}

/** DB-TIM-004: the value an UPDATE sets `updated_at` to (the right-hand `updated_at` is the value before the update). */
export function advanceUpdatedAtSql(column: UpdatedAtColumn = "updated_at"): string {
  return `greatest(transaction_timestamp(), date_trunc('milliseconds', ${checkedColumn(column)}) + interval '1 millisecond')`;
}

/** DB-TIM-004: the column truncated to the millisecond equals the parameter (NULL when the parameter is NULL). */
export function expectedUpdatedAtMatchSql(column: UpdatedAtColumn, parameter: number): string {
  const checked = checkedColumn(column);
  if (!Number.isInteger(parameter) || parameter < 1 || parameter > 65535)
    throw new Error("Invalid updated_at SQL fragment: parameter");
  return `(date_trunc('milliseconds', ${checked}) = $${parameter}::timestamptz)`;
}

/** SPEC-110 section 10: the wire value `YYYY-MM-DDTHH:mm:ss.sssZ` of the column truncated (never rounded) to the millisecond. */
export function updatedAtWireSql(column: UpdatedAtColumn): string {
  return `to_char(date_trunc('milliseconds', ${checkedColumn(column)}) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
}
