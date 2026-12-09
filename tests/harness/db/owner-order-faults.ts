import type { Client, Pool } from "pg";

// PR-L1-2e-1a fault injection for the owner Order read (SPEC-170 §22 FP.DB.INSIDE_STATEMENT, TST-FLT-001, TST-DB-005).
// Nothing is added to production code and nothing here is reachable from it (production-no-tests); the pool the
// repository gets is wrapped here, the production adapter is never patched.

export interface StatementFault {
  /** The pool to give the repository: every method is the real pool's, `query` can fail. */
  readonly pool: Pool;
  /** How many times the fault fired (TST-FLT-001: a fault reports how often it fired). */
  fired(): number;
  /** The text of every statement sent through `query`, in order. */
  statements(): string[];
}

const textOf = (first: unknown): string =>
  typeof first === "string"
    ? first
    : typeof first === "object" && first !== null && "text" in first
      ? String((first as { text: unknown }).text)
      : "";

/**
 * A Pool that rejects every `query` whose text matches `match` with `error` and passes everything else to the real
 * pool (the second statement of the owner read: the one that reads notification_requests). The statement is never
 * sent to the server.
 */
export function failingStatement(pool: Pool, match: RegExp, error: () => Error): StatementFault {
  let fired = 0;
  const statements: string[] = [];
  const proxy = new Proxy(pool, {
    get(target, property, receiver) {
      if (property === "query")
        return (...args: unknown[]) => {
          const text = textOf(args[0]);
          statements.push(text);
          if (match.test(text)) {
            fired += 1;
            return Promise.reject(error());
          }
          return (target.query as (...a: unknown[]) => unknown).apply(target, args);
        };
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function"
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    },
  });
  return { pool: proxy, fired: () => fired, statements: () => [...statements] };
}

/** A synthetic server error carrying only a SQLSTATE; the message is a fixed marker, never real data. */
export const sqlstateError = (code?: string) => (): Error =>
  Object.assign(new Error("synthetic-owner-order-fault"), code === undefined ? {} : { code });

/**
 * Holds ACCESS EXCLUSIVE on `table` on its own connection (the administrator), runs `read`, waits (polling
 * pg_stat_activity and pg_locks, no sleep guess) until a backend of `applicationName` waits for that lock, and returns the
 * read's answer once the server has cancelled it (statement_timeout). `connect` opens the holder's own administrator connection.
 */
export async function readBlockedBy<T>(
  admin: Client,
  table: string,
  applicationName: string,
  read: () => Promise<T>,
  connect: () => Promise<Client>,
): Promise<T> {
  const holder = await connect();
  try {
    await holder.query("BEGIN");
    await holder.query(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
    const running = read();
    let waiting = false;
    for (let i = 0; i < 200 && !waiting; i++) {
      const row = (
        await admin.query(
          `SELECT l.pid FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
            WHERE a.application_name = $1 AND a.datname = current_database() AND a.state = 'active'
              AND a.wait_event_type = 'Lock' AND NOT l.granted AND l.locktype = 'relation'
            LIMIT 1`,
          [applicationName],
        )
      ).rows[0];
      waiting = row !== undefined;
      if (!waiting) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (!waiting)
      throw new Error(`barrier not reached: no backend of ${applicationName} waits for ${table}`);
    return await running;
  } finally {
    await holder.query("ROLLBACK").catch(() => undefined);
    await holder.end();
  }
}
