import { randomBytes } from "node:crypto";
import type { Client, Pool } from "pg";

// PR-L2-4b barriers and statement doubles for API-ADM-ROL-002 / 003 (SPEC-110 §48, SPEC-100 §14.2 / §48 / DB-IDM-002, SPEC-170 §24 /
// §30 TST-CON-001..003, TST-FLT-001..003). Test database only: nothing is added to production code and nothing here is reachable
// from it (production-no-tests, TST-FLT-002). The barriers are the mechanism of tests/harness/db/order-cancel-faults.ts (a private
// schema with a SECURITY DEFINER trigger function and a sequence that ROLLBACK does not undo; remove() drops the whole schema, which
// is the file of the earlier PR-L1-2e-3; it is not changed) with the two triggers the Role Assignment Operations need.
//
// `FP.*` names are SPEC-170 Fault Points; `ROLE.ADMIN_COUNT_ZERO` is this harness's own injection point, not a SPEC-170 Fault Point.

export type InstalledBarrier = {
  /** How many times the trigger reached its lock (kept across ROLLBACK). */
  reached(): Promise<number>;
  /** Takes the advisory lock on the administrator connection: from now on the barrier holds. */
  hold(): Promise<void>;
  /** Releases it: the held transactions go on. */
  release(): Promise<void>;
  /** Drops the trigger and its schema (and releases the lock if it is still held). */
  remove(): Promise<void>;
};

const OPERATION_ID = /^API-[A-Z0-9]+(?:-[A-Z0-9]+)*$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A positive 31-bit key of an advisory lock, private to one installation. */
const privateLockKey = (): number => randomBytes(4).readUInt32BE(0) & 0x7fffffff;

async function install(
  admin: Client,
  options: {
    table: "app.idempotency_records" | "app.role_assignments";
    events: "INSERT" | "INSERT OR UPDATE";
    /** The body of the trigger function's guard: a SQL boolean expression over NEW (already validated text). */
    when: string;
    /** `shared`: waiters proceed together when the administrator releases; `exclusive`: one at a time. */
    mode: "shared" | "exclusive";
  },
): Promise<InstalledBarrier> {
  const schema = `r39x_fault_${randomBytes(6).toString("hex")}`;
  const lockKey = privateLockKey();
  const take = options.mode === "shared" ? "pg_advisory_xact_lock_shared" : "pg_advisory_xact_lock";
  await admin.query(`CREATE SCHEMA ${schema};
    CREATE SEQUENCE ${schema}.reached_seq;
    CREATE FUNCTION ${schema}.barrier() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
      SET search_path = pg_catalog, pg_temp AS $fn$
    BEGIN
      IF ${options.when} THEN
        PERFORM nextval('${schema}.reached_seq');
        PERFORM ${take}(${lockKey}::bigint);
      END IF;
      RETURN NEW;
    END
    $fn$;
    CREATE TRIGGER barrier AFTER ${options.events} ON ${options.table}
      FOR EACH ROW EXECUTE FUNCTION ${schema}.barrier()`);
  let held = false;
  return {
    reached: async () =>
      Number(
        (
          await admin.query(
            `SELECT CASE WHEN is_called THEN last_value ELSE 0 END AS n FROM ${schema}.reached_seq`,
          )
        ).rows[0].n,
      ),
    hold: async () => {
      await admin.query("SELECT pg_advisory_lock($1::bigint)", [lockKey]);
      held = true;
    },
    release: async () => {
      if (!held) return;
      held = false;
      await admin.query("SELECT pg_advisory_unlock($1::bigint)", [lockKey]);
    },
    remove: async () => {
      if (held) {
        held = false;
        await admin.query("SELECT pg_advisory_unlock($1::bigint)", [lockKey]);
      }
      await admin.query(
        `DROP TRIGGER IF EXISTS barrier ON ${options.table}; DROP SCHEMA ${schema} CASCADE`,
      );
    },
  };
}

/**
 * Holds the INSERT of the replay record of `operationId` (SPEC-100 §43.1) inside its transaction until the administrator releases
 * the lock it took first: every request of the Operation is then in its transaction, past the SAVEPOINT and at the record
 * (DB-IDM-002: the record comes before any business row lock), and none has locked a Role Assignment, the Administrator set or
 * the actor's row. The trigger takes the lock SHARED, so releasing lets every held request go on at once (a barrier, not a
 * queue). A request that lost on the UNIQUE index (the same key) waits on the winner, not on this lock.
 */
export function installRoleClaimBarrier(
  admin: Client,
  operationId: string,
): Promise<InstalledBarrier> {
  if (!OPERATION_ID.test(operationId)) throw new Error("Invalid operation id");
  return install(admin, {
    table: "app.idempotency_records",
    events: "INSERT",
    when: `NEW.operation_id = '${operationId}'`,
    mode: "shared",
  });
}

/**
 * Holds the INSERT or UPDATE of a Role Assignment row (the rows whose Public Reference is listed, or every row when no list is
 * given) inside its transaction until the administrator releases the lock it took first. The trigger fires after the statement
 * has written the row, so the held transaction still owns what it took before: the Administrator-set advisory lock, the actor's
 * `FOR SHARE` and the target's row lock. The lock is taken EXCLUSIVE, so the held ones go on one at a time. The administrator's
 * own writes are not blocked by it (it holds the lock itself: a session may take its own advisory lock again).
 */
export function installAssignmentWriteBarrier(
  admin: Client,
  options: { publicRefs?: readonly string[] } = {},
): Promise<InstalledBarrier> {
  const refs = options.publicRefs;
  if (refs !== undefined)
    for (const ref of refs) if (!UUID.test(ref)) throw new Error("Invalid ref");
  return install(admin, {
    table: "app.role_assignments",
    events: "INSERT OR UPDATE",
    when:
      refs === undefined
        ? "true"
        : `NEW.public_ref = ANY (ARRAY[${refs.map((ref) => `'${ref}'`).join(",")}]::uuid[])`,
    mode: "exclusive",
  });
}

/**
 * How many backends of the current database wait (`NOT granted`) for the Administrator-set advisory lock
 * (`pg_advisory_xact_lock(hashtext('app:active-administrator-set'))`, SPEC-100 §14.2 / §48, SPEC-150 §20). `pg_locks` shows a
 * bigint key as `classid` (the high 32 bits) and `objid` (the low 32 bits), with `objsubid = 1`.
 */
export async function administratorSetLockWaiters(admin: Client): Promise<number> {
  return Number(
    (
      await admin.query(
        `SELECT count(*) AS n
           FROM pg_locks l, (SELECT hashtext('app:active-administrator-set')::bigint AS k) kk
          WHERE l.locktype = 'advisory' AND NOT l.granted AND l.objsubid = 1
            AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
            AND l.classid::bigint = ((kk.k >> 32) & 4294967295) AND l.objid::bigint = (kk.k & 4294967295)`,
      )
    ).rows[0].n,
  );
}

// ---- the pool double (statements are recorded; one statement's result can be replaced) ---------------------------------------

type Intercept = (text: string) => { rows: unknown[] } | undefined;

const textOf = (first: unknown): string =>
  typeof first === "string"
    ? first
    : typeof first === "object" && first !== null && "text" in first
      ? String((first as { text: unknown }).text)
      : "";

const wrap = (
  owner: object,
  statements: string[],
  intercept: Intercept,
  seen: (text: string, rows: unknown[]) => void,
): object =>
  new Proxy(owner, {
    get(target, property, receiver) {
      if (property === "query")
        return (...args: unknown[]) => {
          const text = textOf(args[0]);
          statements.push(text);
          const replaced = intercept(text);
          if (replaced !== undefined) {
            seen(text, replaced.rows);
            return Promise.resolve({
              command: "SELECT",
              rowCount: replaced.rows.length,
              oid: 0,
              rows: replaced.rows,
              fields: [],
            });
          }
          const out = (target as { query: (...a: unknown[]) => unknown }).query(...args);
          if (typeof out === "object" && out !== null && "then" in out)
            return (out as Promise<{ rows?: unknown[] }>).then((result) => {
              seen(text, result?.rows ?? []);
              return result;
            });
          return out;
        };
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function"
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    },
  });

function poolOf(
  pool: Pool,
  statements: string[],
  intercept: Intercept,
  seen: (text: string, rows: unknown[]) => void,
): Pool {
  return new Proxy(pool, {
    get(target, property, receiver) {
      if (property === "connect")
        return async (...args: unknown[]) => {
          const client = await (target.connect as (...a: unknown[]) => Promise<object>).apply(
            target,
            args,
          );
          return wrap(client, statements, intercept, seen);
        };
      if (property === "query")
        return (wrap(pool, statements, intercept, seen) as Pool).query.bind(pool);
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function"
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

export interface RecordingPool {
  /** The pool to give the repository: every method is the real pool's; the statements pass through unchanged. */
  readonly pool: Pool;
  /** The text of every statement sent through `pool.query` or a client of `pool.connect()`, in order. */
  statements(): string[];
  /** The rows of every statement whose text matches `match`, in order (what the server answered). */
  resultsOf(match: RegExp): unknown[][];
}

/** A pool that records the statements the repository sends and what the server answers, and changes nothing. */
export function recordingPool(pool: Pool): RecordingPool {
  const statements: string[] = [];
  const results: { text: string; rows: unknown[] }[] = [];
  return {
    pool: poolOf(
      pool,
      statements,
      () => undefined,
      (text, rows) => {
        results.push({ text, rows });
      },
    ),
    statements: () => [...statements],
    resultsOf: (match) =>
      results.filter((entry) => match.test(entry.text)).map((entry) => entry.rows),
  };
}

export interface StatementSubstitution {
  /** The pool to give the repository: the statements that match are answered here, never sent to the server. */
  readonly pool: Pool;
  /** How many times the substitution fired (TST-FLT-001: a fault reports how often it fired). */
  fired(): number;
  /** The text of every statement the repository sent, in order (substituted ones included). */
  statements(): string[];
}

/**
 * ROLE.ADMIN_COUNT_ZERO (this harness's own injection point; SPEC-170 TST-FLT-002: a test double on the pool, no hook in
 * production): a pool whose `connect()` clients answer the statement that matches `match` with `rows` without sending it to the
 * server, and pass every other statement (the BEGIN, the locks, the writes, a drizzle config-object call) through unchanged.
 */
export function substituteStatementResult(
  pool: Pool,
  match: RegExp,
  rows: readonly unknown[],
): StatementSubstitution {
  const statements: string[] = [];
  let fired = 0;
  return {
    pool: poolOf(
      pool,
      statements,
      (text) => {
        if (!match.test(text)) return undefined;
        fired += 1;
        return { rows: structuredClone([...rows]) };
      },
      () => undefined,
    ),
    fired: () => fired,
    statements: () => [...statements],
  };
}
