import type { Client, Pool } from "pg";

// SQLSTATE injection and lock release for a statement that a repository may send either on `pool.query` or on a client of
// `pool.connect()` (inside `transaction()`), which `failingStatement` (owner-order-faults.ts) does not reach (SPEC-170
// §22 FP.DB.INSIDE_STATEMENT, TST-FLT-001, TST-DB-005). Test only: nothing is added to production code, the pool the
// repository gets is wrapped here.

export interface PoolStatementFault {
  /** The pool to give the repository: every method is the real pool's, a matching `query` can fail. */
  readonly pool: Pool;
  /** How many times the fault fired (TST-FLT-001: a fault reports how often it fired). */
  fired(): number;
  /**
   * The statement texts, one list per connection use in order: one list per `pool.connect()` client (one transaction
   * attempt) and one list of a single statement per `pool.query`. A statement that was made to fail is included.
   */
  checkouts(): string[][];
}

const textOf = (first: unknown): string =>
  typeof first === "string"
    ? first
    : typeof first === "object" && first !== null && "text" in first
      ? String((first as { text: unknown }).text)
      : "";

/**
 * A Pool whose `query` (on the pool and on every `connect()` client) rejects a statement matching `match` with `error`
 * without sending it to the server, every time or only the first time, and passes everything else through. A `match`
 * that matches nothing makes it a recorder.
 */
export function failingPoolStatement(
  pool: Pool,
  match: RegExp,
  error: () => Error,
  options: { readonly times?: "every" | "first" } = {},
): PoolStatementFault {
  let fired = 0;
  const checkouts: string[][] = [];
  const send = (target: object, args: unknown[], statements: string[]): unknown => {
    const text = textOf(args[0]);
    statements.push(text);
    if (match.test(text) && (options.times !== "first" || fired === 0)) {
      fired += 1;
      return Promise.reject(error());
    }
    return (target as { query: (...a: unknown[]) => unknown }).query.apply(target, args);
  };
  const wrap = <T extends object>(source: T, query: (args: unknown[]) => unknown): T =>
    new Proxy(source, {
      get(target, property) {
        if (property === "query") return (...args: unknown[]) => query(args);
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function"
          ? (value as (...a: unknown[]) => unknown).bind(target)
          : value;
      },
    });
  const pooled = wrap(pool, (args) => {
    const statements: string[] = [];
    checkouts.push(statements);
    return send(pool, args, statements);
  });
  const proxy = new Proxy(pooled, {
    get(target, property) {
      if (property !== "connect") return Reflect.get(target, property) as unknown;
      return async () => {
        const client = await pool.connect();
        const statements: string[] = [];
        checkouts.push(statements);
        return wrap(client, (args) => send(client, args, statements));
      };
    },
  });
  return { pool: proxy, fired: () => fired, checkouts: () => checkouts.map((list) => [...list]) };
}

/**
 * A Pool whose `connect()` clients run `change` to its end before they send a statement matching `match`: what another
 * connection commits at exactly that point of a transaction. `calls()` counts the runs; `change` gets the number, from 1.
 */
export function changingPoolStatement(
  pool: Pool,
  match: RegExp,
  change: (call: number) => Promise<unknown>,
): { readonly pool: Pool; calls(): number } {
  let calls = 0;
  const bound = (target: object, property: string | symbol): unknown => {
    const value = Reflect.get(target, property, target) as unknown;
    return typeof value === "function"
      ? (value as (...a: unknown[]) => unknown).bind(target)
      : value;
  };
  const proxy = new Proxy(pool, {
    get(target, property) {
      if (property !== "connect") return bound(target, property);
      return async () =>
        new Proxy(await pool.connect(), {
          get(client, key) {
            if (key !== "query") return bound(client, key);
            return async (...args: unknown[]) => {
              if (match.test(textOf(args[0]))) {
                calls += 1;
                await change(calls);
              }
              return (client as unknown as { query: (...a: unknown[]) => unknown }).query(...args);
            };
          },
        });
    },
  });
  return { pool: proxy, calls: () => calls };
}

const BARRIER_MS = 15000;

/**
 * Holds ACCESS EXCLUSIVE on `table` on its own connection, runs `read` and releases the lock only after the first
 * attempt has ended with the lock still held: it waits until a backend of `applicationName` waits for the lock, then
 * until one waits for it in a later transaction (another xact_start), which can only happen after the first attempt
 * failed on its lock timeout and was retried. `retried` is false when the read answered without a second wait.
 * `connect` opens the holder's own administrator connection.
 */
export async function readReleasedAfterLockTimeout<T>(
  admin: Client,
  table: string,
  applicationName: string,
  read: () => Promise<T>,
  connect: () => Promise<Client>,
): Promise<{ result: T; retried: boolean }> {
  const holder = await connect();
  try {
    await holder.query("BEGIN");
    await holder.query(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
    let settled = false;
    const running = read().finally(() => {
      settled = true;
    });
    let first: string | undefined;
    let retried = false;
    const deadline = performance.now() + BARRIER_MS;
    while (!retried && !settled && performance.now() < deadline) {
      const row = (
        await admin.query<{ started: string }>(
          `SELECT a.xact_start::text AS started FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
            WHERE a.application_name = $1 AND a.datname = current_database() AND a.state = 'active'
              AND a.wait_event_type = 'Lock' AND NOT l.granted AND l.locktype = 'relation'
            LIMIT 1`,
          [applicationName],
        )
      ).rows[0];
      if (row !== undefined) {
        first ??= row.started;
        retried = row.started !== first;
      }
      if (!retried) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (first === undefined)
      throw new Error(`barrier not reached: no backend of ${applicationName} waits for ${table}`);
    await holder.query("ROLLBACK");
    return { result: await running, retried };
  } finally {
    await holder.query("ROLLBACK").catch(() => undefined);
    await holder.end();
  }
}
