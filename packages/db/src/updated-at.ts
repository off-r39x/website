// SPEC-100 DB-TIM-004 (UCR-100-007), SPEC-110 section 10 / section 46.1 item 3: SQL fragments for a table whose Operations take
// `expected_updated_at`; `timestampWireSql` also produces the wire expression of any other timestamptz column (for example
// `published_at`). `updated_at` is stored to the microsecond; the wire and the comparison use the millisecond it is truncated
// to, and every UPDATE moves it past its previous value even within the same millisecond. A repository builds its constant
// statements from these at module load. The column is a code-written identifier checked against a fixed form and a value is always
// a `$n` placeholder (SEC-API-018, SEC-API-019); a bad argument is a programming error that fails when the module is loaded.
// The wire expression (`timestampWireSql`) passes only a finite instant in the years 0001-9999 (the format is SPEC-110
// section 10; the range and the 500 are section 41 API-ADM-READ-004 item 1, UCR-110-031): PG17 `to_char` turns a BC instant
// into a four-digit AD year and +-infinity into NULL, so the CASE returns NULL only for NULL and the fixed text 'out-of-range'
// for every other instant outside the range. That text fails the isoUtc response schema, so the response is a 500.
// `timestampMicrosecondSql` guards the same range for the two values kept at microsecond precision: a list cursor's sort key
// (SPEC-110 section 12 API-QRY-005) and the webhook Receipt version (section 32 step 16); there 'out-of-range' is refused by
// the cursor encoder and by `versionOf`.

/** A code-defined column reference: `updated_at` or `<alias>.updated_at` (the alias is a lower-case identifier). */
export type UpdatedAtColumn = "updated_at" | `${string}.updated_at`;

/**
 * A code-defined timestamp column reference: `<identifier>` or `<alias>.<identifier>`. Each part has exactly the form
 * `[a-z][a-z0-9_]{0,62}` (lower-case, at most 63 characters), and there is at most one alias. Only an identifier written in code is
 * accepted (SEC-API-018). The column must be `timestamptz`: on a `timestamp without time zone` column the range comparison and
 * `AT TIME ZONE 'UTC'` mean something else, so do not use it there.
 */
export type TimestampColumn = string;

const TIMESTAMP_COLUMN = /^(?:[a-z][a-z0-9_]{0,62}\.)?[a-z][a-z0-9_]{0,62}$/;

const COLUMN = /^(?:[a-z][a-z0-9_]{0,62}\.)?updated_at$/;

function checkedColumn(column: string): string {
  if (typeof column !== "string" || !COLUMN.test(column))
    throw new Error("Invalid timestamp SQL fragment: column");
  return column;
}

function checkedTimestampColumn(column: string): string {
  if (typeof column !== "string" || !TIMESTAMP_COLUMN.test(column))
    throw new Error("Invalid timestamp SQL fragment: column");
  return column;
}

// NULL stays NULL; `formatted` is used only inside years 0001-9999. `c` is an already checked column.
function inRangeSql(c: string, formatted: string): string {
  return `CASE WHEN ${c} IS NULL THEN NULL WHEN ${c} >= '0001-01-01 00:00:00+00'::timestamptz AND ${c} < '10000-01-01 00:00:00+00'::timestamptz THEN ${formatted} ELSE 'out-of-range' END`;
}

/** DB-TIM-004: the value an UPDATE sets `updated_at` to (the right-hand `updated_at` is the value before the update). */
export function advanceUpdatedAtSql(column: UpdatedAtColumn = "updated_at"): string {
  return `greatest(transaction_timestamp(), date_trunc('milliseconds', ${checkedColumn(column)}) + interval '1 millisecond')`;
}

/** DB-TIM-004: the column truncated to the millisecond equals the parameter (NULL when the parameter is NULL). */
export function expectedUpdatedAtMatchSql(column: UpdatedAtColumn, parameter: number): string {
  const checked = checkedColumn(column);
  if (!Number.isInteger(parameter) || parameter < 1 || parameter > 65535)
    throw new Error("Invalid timestamp SQL fragment: parameter");
  return `(date_trunc('milliseconds', ${checked}) = $${parameter}::timestamptz)`;
}

/**
 * The value to bind to the `$n` of `expectedUpdatedAtMatchSql`; a caller always binds this result. PG17 `timestamptz` refuses
 * year 0000, which the canonical request form accepts, so such a value becomes null: the comparison is then never true and the
 * caller takes its mismatch path (409, SPEC-110 section 10). No stored instant can match it anyway, because `timestampWireSql`
 * never returns year 0000 (it renders that instant as 'out-of-range'). Every other value is returned unchanged.
 */
export function expectedUpdatedAtParameter(value: string): string | null {
  return value.startsWith("0000-") ? null : value;
}

/**
 * SPEC-110 section 10 / UCR-110-031: the wire value `YYYY-MM-DDTHH:mm:ss.sssZ` of a timestamp column truncated (never rounded) to the
 * millisecond. NULL stays NULL; an instant outside years 0001-9999 (BC, year 10000 or later, +-infinity) becomes the text
 * 'out-of-range', which the isoUtc response schema rejects (a 500).
 *
 * The column must be `timestamptz`, not `timestamp without time zone` (the range comparison and `AT TIME ZONE 'UTC'` change meaning
 * there). It must be an identifier written in code (SEC-API-018) of exactly the form `[a-z][a-z0-9_]{0,62}`, optionally prefixed by
 * `<alias>.` of the same form (one alias at most); anything else throws.
 */
export function timestampWireSql(column: TimestampColumn): string {
  const c = checkedTimestampColumn(column);
  return inRangeSql(
    c,
    `to_char(date_trunc('milliseconds', ${c}) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
  );
}

/**
 * The same range guard as `timestampWireSql` with all six fractional digits (`YYYY-MM-DDTHH:mm:ss.ffffffZ`, not truncated): a list
 * cursor's sort key and the webhook Receipt version. 'out-of-range' matches neither form, so the value's user refuses it.
 */
export function timestampMicrosecondSql(column: TimestampColumn): string {
  const c = checkedTimestampColumn(column);
  return inRangeSql(c, `to_char(${c} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`);
}

/** SPEC-110 section 10: `timestampWireSql` of an `updated_at` column. */
export function updatedAtWireSql(column: UpdatedAtColumn): string {
  return timestampWireSql(checkedColumn(column));
}
