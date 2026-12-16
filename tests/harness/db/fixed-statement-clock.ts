// Test-only clock control for real PostgreSQL tests (fault injection stays in tests/harness): a
// connection pool whose unqualified statement_timestamp() returns a fixed instant, so that a period
// boundary can be placed exactly at, and one microsecond around, the instant the statement judges with.
// It works by name resolution only: a function of the same name in a test schema that the pool's
// search_path lists before pg_catalog. The repository SQL is not changed; a statement that qualified
// pg_catalog.statement_timestamp() would read the real clock instead, which the boundary rows of the
// caller (placed years away from now) would then show.
import { type Client, Pool } from "pg";

const SCHEMA = "r39x_test_clock";

export type FixedStatementClockOptions = {
  /** Superuser connection to the file's own database (creates and drops the test schema). */
  admin: Client;
  /** The runtime role URL without a query (the same as the repository's own pool). */
  runtimeUrl: string;
  ca: string;
  /** The instant statement_timestamp() returns, as a timestamptz literal (microseconds kept). */
  instant: string;
};

/**
 * Runs `fn` with a pool of the runtime role whose statement_timestamp() is `instant`, after checking that
 * the pool really reads that instant. The schema is dropped and the pool closed afterwards.
 */
export async function withFixedStatementClock<T>(
  options: FixedStatementClockOptions,
  fn: (pool: Pool) => Promise<T>,
): Promise<T> {
  const { admin, runtimeUrl, ca, instant } = options;
  const role = decodeURIComponent(new URL(runtimeUrl).username);
  await admin.query(`CREATE SCHEMA ${SCHEMA}`);
  const pool = new Pool({
    connectionString: runtimeUrl,
    max: 1,
    ssl: { rejectUnauthorized: true, ca, servername: new URL(runtimeUrl).hostname },
    options: `-c timezone=UTC -c search_path=${SCHEMA},pg_catalog,"$user",public`,
  });
  pool.on("error", () => undefined);
  try {
    await admin.query(
      `CREATE FUNCTION ${SCHEMA}.statement_timestamp() RETURNS timestamptz LANGUAGE sql STABLE AS $$ SELECT ${literal(instant)}::timestamptz $$`,
    );
    await admin.query(`GRANT USAGE ON SCHEMA ${SCHEMA} TO ${identifier(role)}`);
    const check = await pool.query<{ fixed: boolean }>(
      `SELECT statement_timestamp() = ${literal(instant)}::timestamptz AS fixed`,
    );
    if (check.rows[0]?.fixed !== true)
      throw new Error("the fixed statement clock is not in effect");
    return await fn(pool);
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA ${SCHEMA} CASCADE`);
  }
}

function literal(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function identifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

// ---- clock_timestamp() ------------------------------------------------------------------------------------
//
// PR-L1-3b (SPEC-110 §29 steps 3, 4 and 9, SPEC-100 §32 `bind_now`): the repository judges "now" with an unqualified
// clock_timestamp() that it reads once, in a statement of its own, after every lock is held. Unlike
// statement_timestamp() that clock moves while a statement waits for a lock, so a test has to move it by hand: the
// instant lives in a one-row table of the test schema, the shadowing function reads it, and a test changes the row on the
// administrator connection (autocommit, so the next statement of a waiting session sees it under READ COMMITTED). Name
// resolution only, like the function above: transaction_timestamp() and now() are not shadowed, so the times the
// repository records stay real. Use it instead of withFixedStatementClock (the two share one schema; never nest them).

export type ControlledClock = {
  /** Moves clock_timestamp() of the pool to `instant` (a timestamptz literal, microseconds kept). */
  setClockInstant(instant: string): Promise<void>;
};

export type ControlledClockOptions = {
  /** Superuser connection to the file's own database (creates and drops the test schema). */
  admin: Client;
  /** The runtime role URL without a query (the same as the repository's own pool). */
  runtimeUrl: string;
  ca: string;
  /** The first instant clock_timestamp() returns, as a timestamptz literal. */
  clockInstant: string;
  /** When given, statement_timestamp() is fixed to this instant as well. */
  statementInstant?: string;
};

/**
 * Runs `fn` with a pool (one connection) of the runtime role whose clock_timestamp() is the controlled instant, after
 * checking that the pool reads it. The schema is dropped and the pool closed afterwards.
 */
export async function withControlledClockTimestamp<T>(
  options: ControlledClockOptions,
  fn: (pool: Pool, clock: ControlledClock) => Promise<T>,
): Promise<T> {
  const { admin, runtimeUrl, ca, clockInstant, statementInstant } = options;
  const role = decodeURIComponent(new URL(runtimeUrl).username);
  await admin.query(`CREATE SCHEMA ${SCHEMA}`);
  const pool = new Pool({
    connectionString: runtimeUrl,
    max: 1,
    ssl: { rejectUnauthorized: true, ca, servername: new URL(runtimeUrl).hostname },
    options: `-c timezone=UTC -c search_path=${SCHEMA},pg_catalog,"$user",public`,
  });
  pool.on("error", () => undefined);
  const clock: ControlledClock = {
    async setClockInstant(instant) {
      await admin.query(`UPDATE ${SCHEMA}.clock_value SET at = ${literal(instant)}::timestamptz`);
    },
  };
  try {
    await admin.query(
      `CREATE TABLE ${SCHEMA}.clock_value (at timestamptz NOT NULL);
       INSERT INTO ${SCHEMA}.clock_value VALUES (${literal(clockInstant)}::timestamptz);
       CREATE FUNCTION ${SCHEMA}.clock_timestamp() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$ SELECT at FROM ${SCHEMA}.clock_value $$`,
    );
    if (statementInstant !== undefined)
      await admin.query(
        `CREATE FUNCTION ${SCHEMA}.statement_timestamp() RETURNS timestamptz LANGUAGE sql STABLE AS $$ SELECT ${literal(statementInstant)}::timestamptz $$`,
      );
    await admin.query(
      `GRANT USAGE ON SCHEMA ${SCHEMA} TO ${identifier(role)};
       GRANT SELECT ON ${SCHEMA}.clock_value TO ${identifier(role)}`,
    );
    const check = await pool.query<{ controlled: boolean }>(
      `SELECT clock_timestamp() = ${literal(clockInstant)}::timestamptz AS controlled`,
    );
    if (check.rows[0]?.controlled !== true)
      throw new Error("the controlled clock_timestamp() is not in effect");
    return await fn(pool, clock);
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA ${SCHEMA} CASCADE`);
  }
}
