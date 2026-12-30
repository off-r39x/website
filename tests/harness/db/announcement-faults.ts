// PR-L2-5c-2 harness for the Audit failure cases of API-ADM-CNT-011 / 012 (SPEC-160 §36.1, §42, OBS-ALT-035, FP.AUDIT.
// INSERT_FAILURE). Test database only: nothing is added to production code and nothing here is reachable from it. The
// mechanism is that of role-assignment-faults.ts (a private schema with a SECURITY DEFINER trigger function; remove() drops
// the schema); the once / always fault follows the form of the L2-5a case TC-API-ADM-CNT-002-005. Synthetic data only.
import { randomBytes } from "node:crypto";
import type { Client, Pool } from "pg";

export interface AnnouncementStatementFault {
  /** How many times the trigger raised (kept across ROLLBACK). */
  raised(): Promise<number>;
  remove(): Promise<void>;
}

/**
 * Makes `timing` on `table` raise SQLSTATE `sqlstate`, on the first call only (`once`) or on every call (`always`), inside
 * the writer's transaction.
 */
export async function installAnnouncementStatementFault(
  admin: Client,
  table: "app.audit_events" | "app.idempotency_records",
  timing: "BEFORE INSERT" | "BEFORE UPDATE",
  sqlstate: string,
  times: "once" | "always",
): Promise<AnnouncementStatementFault> {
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

/**
 * Makes every UPDATE statement on `table` (default app.announcements) raise P0001, one that matches no row included (a
 * statement-level trigger; a row-level one would stay silent then). For a case that proves a command did not run its UPDATE
 * at all.
 */
export async function installAnnouncementUpdateStatementRefusal(
  admin: Client,
  table: "app.announcements" | "app.faq_items" = "app.announcements",
): Promise<{ remove(): Promise<void> }> {
  const schema = `r39x_refuse_${randomBytes(6).toString("hex")}`;
  await admin.query(`CREATE SCHEMA ${schema};
    CREATE FUNCTION ${schema}.refuse() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
      SET search_path = pg_catalog, pg_temp AS $fn$
    BEGIN
      RAISE EXCEPTION 'synthetic update refusal' USING ERRCODE = 'P0001';
    END
    $fn$;
    CREATE TRIGGER ${schema} BEFORE UPDATE ON ${table}
      FOR EACH STATEMENT EXECUTE FUNCTION ${schema}.refuse()`);
  return {
    remove: async () => {
      await admin.query(
        `DROP TRIGGER IF EXISTS ${schema} ON ${table}; DROP SCHEMA ${schema} CASCADE`,
      );
    },
  };
}

/**
 * Makes every row of `timing` (default `BEFORE INSERT`) on `table` sleep `seconds` inside the writer's transaction (below the 5 s
 * statement timeout), so two of them reach the 8 s transaction deadline of SPEC-150 section 9 during the second. remove() waits for
 * a sleeping statement.
 */
export async function installAnnouncementInsertDelay(
  admin: Client,
  table: "app.audit_events" | "app.idempotency_records" | "app.announcements" | "app.faq_items",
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

/**
 * A pool whose `connect()` rejects with a driver error without a server SQLSTATE on its `failOn`-th call (the retry of
 * transaction() after the first attempt), and connects through `pool` otherwise.
 */
export function failingConnectPool(pool: Pool, failOn: number) {
  let connects = 0;
  return {
    pool: {
      connect: async () => {
        connects += 1;
        if (connects === failOn)
          throw Object.assign(new Error("synthetic connection refused"), { code: "ECONNREFUSED" });
        return pool.connect();
      },
    } as unknown as Pool,
    connects: () => connects,
  };
}

/** A pool whose `connect()` never settles on its `hangOn`-th call (the retry of transaction()), and connects through `pool` otherwise. */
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

/** How many backends of the current database wait on a heavyweight lock that is not an advisory lock. */
export async function rowOrIndexLockWaiters(admin: Client): Promise<number> {
  return Number(
    (
      await admin.query(
        `SELECT count(*) AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event <> 'advisory'`,
      )
    ).rows[0].n,
  );
}
