// PR-SL-2 catalog goldens for the CHECKs of SPEC-100 DB-SAL-003 and DB-MNY-003 (migration 0019), hand-written from the
// specification and never derived from the live database. `definition` is the pg_get_constraintdef text (PostgreSQL 17
// expands BETWEEN into >= and <= and casts the patterns to text); `declared` is the Drizzle declaration serialized
// without schema qualifiers. The regular expressions keep their \uXXXX escapes as text.

const CC = "[\\u0001-\\u001f\\u007f-\\u009f]";
const TRIMMED =
  "[\\u0009-\\u000d\\u0020\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]";

/** pg_get_constraintdef of the DB-SAL-003 name CHECK on `column`. */
export const saleNameDefinition = (column: string): string =>
  `CHECK ((((char_length(${column}) >= 1) AND (char_length(${column}) <= 200)) AND (${column} !~ '${CC}'::text) AND (${column} !~ '^${TRIMMED}'::text) AND (${column} !~ '${TRIMMED}$'::text)))`;

/** The Drizzle declaration of the DB-SAL-003 name CHECK on `column`, as the migration writes it. */
export const saleNameDeclared = (column: string): string =>
  `char_length(${column}) BETWEEN 1 AND 200 AND ${column} !~ '${CC}' AND ${column} !~ '^${TRIMMED}' AND ${column} !~ '${TRIMMED}$'`;

/** pg_get_constraintdef of the DB-MNY-003 amount limit CHECK on `column`. */
export const saleAmountLimitDefinition = (column: string): string =>
  `CHECK ((${column} <= 99999999))`;

/** The Drizzle declaration of the DB-MNY-003 amount limit CHECK on `column`. */
export const saleAmountLimitDeclared = (column: string): string => `${column} <= 99999999`;
