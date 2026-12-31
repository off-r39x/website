// PR-L1-5c test harness: barriers and faults inside the Entry QR transactions (SPEC-170 TST-CON-001..003, TST-DB-005,
// TST-FLT-001). Triggers created by the setup identity in the test database only, the mechanism of
// order-cancel-faults.ts (a private schema with a SECURITY DEFINER function and a sequence that ROLLBACK does not undo;
// remove() drops the schema). Nothing is added to production code.
//
// installInsertBarrier: every row INSERT of `table` waits on an advisory lock the administrator holds, so the test
// sees with pg_locks how many backends stand at that point before it lets them all go at once (a shared lock: after the
// release they race each other, not the barrier). `reached()` counts the INSERT attempts, so a repository that needs a
// second transaction shows up. The function's own lock_timeout is 20 s so that the wait is not cut by the
// transaction's; the statement timeout of the runtime still applies, so release as soon as the waiters are there.
import { randomBytes } from "node:crypto";
import type { Client } from "pg";
import { BARRIER_MS } from "./order-release-fixtures.ts";

export type InsertBarrier = {
  reached(): Promise<number>;
  /** Takes the advisory lock: from now on the barrier holds. */
  hold(): Promise<void>;
  /** Waits until PostgreSQL reports `expected` backends waiting at the barrier. */
  waiting(expected: number): Promise<void>;
  release(): Promise<void>;
  remove(): Promise<void>;
};

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function installInsertBarrier(
  admin: Client,
  table: "app.qr_tokens" | "app.consistency_review_cases",
  timing: "BEFORE" | "AFTER" = "BEFORE",
): Promise<InsertBarrier> {
  const schema = `r39x_fault_${randomBytes(6).toString("hex")}`;
  const lockKey = randomBytes(4).readUInt32BE(0) & 0x7fffffff;
  await admin.query(`CREATE SCHEMA ${schema};
    CREATE SEQUENCE ${schema}.reached_seq;
    CREATE FUNCTION ${schema}.barrier() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
      SET search_path = pg_catalog, pg_temp SET lock_timeout = '20s' AS $fn$
    BEGIN
      PERFORM nextval('${schema}.reached_seq');
      PERFORM pg_advisory_xact_lock_shared(${lockKey}::bigint);
      RETURN NEW;
    END
    $fn$;
    CREATE TRIGGER barrier ${timing} INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION ${schema}.barrier()`);
  let held = false;
  const release = async () => {
    if (!held) return;
    held = false;
    await admin.query("SELECT pg_advisory_unlock($1::bigint)", [lockKey]);
  };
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
    waiting: async (expected) => {
      const giveUp = performance.now() + BARRIER_MS;
      let seen = 0;
      while (performance.now() < giveUp) {
        seen = (
          await admin.query(
            `SELECT count(*)::int AS n FROM pg_locks
              WHERE locktype = 'advisory' AND NOT granted AND classid = 0 AND objid = $1::oid
                AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
            [lockKey],
          )
        ).rows[0].n as number;
        if (seen >= expected) return;
        await delay(5);
      }
      throw new Error(`barrier not reached: ${seen} of ${expected} backends wait`);
    },
    release,
    remove: async () => {
      await release();
      await admin.query(
        `DROP TRIGGER IF EXISTS barrier ON ${table}; DROP SCHEMA ${schema} CASCADE`,
      );
    },
  };
}

/**
 * The first `times` INSERTs of a QR Token are dropped silently (the row is not written, no error), which is what an
 * INSERT that lost to a Token revoked before the re-read looks like. `fired()` is the number of INSERT attempts.
 */
export async function installSkippedTokenInsert(
  admin: Client,
  times: number,
): Promise<{ fired(): Promise<number>; remove(): Promise<void> }> {
  if (!Number.isInteger(times) || times < 1) throw new Error("times must be a positive integer");
  const schema = `r39x_fault_${randomBytes(6).toString("hex")}`;
  await admin.query(`CREATE SCHEMA ${schema};
    CREATE SEQUENCE ${schema}.fired_seq;
    CREATE FUNCTION ${schema}.skip() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
      SET search_path = pg_catalog, pg_temp AS $fn$
    BEGIN
      IF nextval('${schema}.fired_seq') <= ${times} THEN
        RETURN NULL;
      END IF;
      RETURN NEW;
    END
    $fn$;
    CREATE TRIGGER skip BEFORE INSERT ON app.qr_tokens FOR EACH ROW EXECUTE FUNCTION ${schema}.skip()`);
  return {
    fired: async () =>
      Number(
        (
          await admin.query(
            `SELECT CASE WHEN is_called THEN last_value ELSE 0 END AS n FROM ${schema}.fired_seq`,
          )
        ).rows[0].n,
      ),
    remove: async () => {
      await admin.query(
        `DROP TRIGGER IF EXISTS skip ON app.qr_tokens; DROP SCHEMA ${schema} CASCADE`,
      );
    },
  };
}
