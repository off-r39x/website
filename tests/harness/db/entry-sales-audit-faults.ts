// PR-L2-6 v1.12: the faults of the Audit Event that the Entry Ticket Offering update writes in its own transaction
// (API-ADM-ENT-SALES-003, SPEC-160 §36.1 / §42, FP.AUDIT.INSERT_FAILURE). Test database only: nothing is added to production code
// and nothing here is reachable from it. installStatementFault is the mechanism of the harness of #197
// (tests/harness/db/event-update-faults.ts, not on this branch: a private schema with a SECURITY DEFINER trigger function;
// remove() drops it); the two can be merged into one once both are on dev. Synthetic data only.
// v1.14: the delay triggers and the connect that never settles are the mechanism of announcement-faults.ts of #200, used to
// reach the 8 s transaction deadline of SPEC-150 §9.
import { randomBytes } from "node:crypto";
import type { Client, Pool } from "pg";

export interface StatementFault {
  /** How many times the trigger raised (kept across ROLLBACK). */
  raised(): Promise<number>;
  remove(): Promise<void>;
}

/**
 * Makes `timing` on `table` raise SQLSTATE `sqlstate`, on its first call only (`once`) or on every call (`always`), inside the
 * writer's transaction.
 */
export async function installStatementFault(
  admin: Client,
  table: "app.audit_events" | "app.idempotency_records",
  timing: "BEFORE INSERT" | "BEFORE UPDATE",
  sqlstate: string,
  times: "once" | "always",
): Promise<StatementFault> {
  if (!/^[0-9A-Z]{5}$/.test(sqlstate)) throw new RangeError("sqlstate must be five characters");
  const schema = `r39x_fault_${randomBytes(6).toString("hex")}`;
  await admin.query(`CREATE SCHEMA ${schema};
    CREATE SEQUENCE ${schema}.calls_seq;
    CREATE SEQUENCE ${schema}.raised_seq;
    CREATE FUNCTION ${schema}.fault() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
      SET search_path = pg_catalog, pg_temp AS $fn$
    BEGIN
      IF ${times === "once" ? `nextval('${schema}.calls_seq') = 1` : "true"} THEN
        PERFORM nextval('${schema}.raised_seq');
        RAISE EXCEPTION 'synthetic statement fault' USING ERRCODE = '${sqlstate}';
      END IF;
      RETURN NEW;
    END
    $fn$;
    CREATE TRIGGER fault ${timing} ON ${table} FOR EACH ROW EXECUTE FUNCTION ${schema}.fault()`);
  return {
    raised: async () =>
      Number(
        (
          await admin.query(
            `SELECT CASE WHEN is_called THEN last_value ELSE 0 END AS n FROM ${schema}.raised_seq`,
          )
        ).rows[0].n,
      ),
    remove: async () => {
      await admin.query(`DROP TRIGGER IF EXISTS fault ON ${table}; DROP SCHEMA ${schema} CASCADE`);
    },
  };
}

const AUDIT_INSERT = /insert\s+into\s+"?app"?\."?audit_events"?/i;

const textOf = (first: unknown): string =>
  typeof first === "string"
    ? first
    : typeof first === "object" && first !== null && "text" in first
      ? String((first as { text: unknown }).text)
      : "";

export interface DisconnectingAuditInsert {
  /** The pool to give the repository. */
  readonly pool: Pool;
  /** How many Audit Event inserts were rejected. */
  fired(): number;
}

/**
 * A pool double: the Audit Event insert of its clients is never sent to the server and rejects with ECONNRESET, a failure without
 * an SQLSTATE (the path `transaction()` wraps in DatabaseUnavailableError with the insert's error as `cause`). Every other
 * statement and member passes through.
 */
export function disconnectingAuditInsert(
  pool: Pool,
  times: "once" | "always",
): DisconnectingAuditInsert {
  let fired = 0;
  const wrap = (client: object): object =>
    new Proxy(client, {
      get(target, property) {
        const value = Reflect.get(target, property, target) as unknown;
        if (typeof value !== "function") return value;
        const bound = (value as (...args: unknown[]) => unknown).bind(target);
        if (property !== "query") return bound;
        return (...args: unknown[]) => {
          if (AUDIT_INSERT.test(textOf(args[0])) && (times === "always" || fired === 0)) {
            fired += 1;
            return Promise.reject(
              Object.assign(new Error("synthetic connection reset"), { code: "ECONNRESET" }),
            );
          }
          return bound(...args);
        };
      },
    });
  return {
    pool: {
      connect: async () => wrap(await pool.connect()),
    } as unknown as Pool,
    fired: () => fired,
  };
}

/**
 * Makes every row of `timing` (default `BEFORE INSERT`) on `table` sleep `seconds` inside the writer's transaction (below the 5 s
 * statement timeout), so two of them reach the 8 s transaction deadline of SPEC-150 §9 during the second. The trigger is named after
 * its own schema, so two can sit on one table. remove() waits for a sleeping statement to end: DROP TRIGGER waits for the lock the
 * cut-off backend still holds.
 */
export async function installInsertDelay(
  admin: Client,
  table: "app.audit_events" | "app.idempotency_records" | "app.entry_ticket_offerings",
  seconds: number,
  timing: "BEFORE INSERT" | "BEFORE UPDATE" = "BEFORE INSERT",
): Promise<{ remove(): Promise<void> }> {
  if (!(seconds > 0 && seconds < 5))
    throw new RangeError("seconds must be below the statement timeout");
  const schema = `r39x_delay_${randomBytes(6).toString("hex")}`;
  await admin.query(`CREATE SCHEMA ${schema};
    CREATE FUNCTION ${schema}.delay() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
      SET search_path = pg_catalog, pg_temp AS $fn$
    BEGIN
      PERFORM pg_sleep(${seconds});
      RETURN NEW;
    END
    $fn$;
    CREATE TRIGGER ${schema} ${timing} ON ${table} FOR EACH ROW EXECUTE FUNCTION ${schema}.delay()`);
  return {
    remove: async () => {
      await admin.query(
        `DROP TRIGGER IF EXISTS ${schema} ON ${table}; DROP SCHEMA ${schema} CASCADE`,
      );
    },
  };
}

/** A pool whose `connect()` never settles on its `hangOn`-th call, and connects through `pool` otherwise. */
export function hangingConnectPool(pool: Pool, hangOn: number) {
  let connects = 0;
  return {
    pool: {
      connect: async () => {
        connects += 1;
        if (connects === hangOn) return new Promise<never>(() => undefined);
        return pool.connect();
      },
    } as unknown as Pool,
    connects: () => connects,
  };
}
