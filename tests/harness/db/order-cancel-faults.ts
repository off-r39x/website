import { randomBytes } from "node:crypto";
import type { Client } from "pg";

// PR-L1-2e-3 barrier for API-ORD-002 (SPEC-110 §30 step 2, API-IDM-009, SPEC-100 DB-IDM-002, SPEC-170 TST-CON-001..003,
// TST-DB-005). A trigger created by the setup identity in the test database only; nothing is added to production code and
// nothing here is reachable from it (production-no-tests). It is the mechanism of tests/harness/db/profile-provision-faults.ts
// (a private schema with a SECURITY DEFINER function and a sequence that ROLLBACK does not undo; remove() drops the whole
// schema), with a barrier instead of a fault:
//
// `installRecordInsertBarrier` holds the first INSERT of a replay record of API-ORD-002 inside its transaction, before it can
// commit, until the administrator releases an advisory lock the administrator took first. Every other transaction that
// reaches its own INSERT of the same key waits for the held one on the UNIQUE index, so `pg_stat_activity` shows the
// waiting backends (a Lock wait) and the test needs no sleep: the held backend itself is the one Lock wait on the advisory
// lock, and each racing request is one more. The trigger is AFTER INSERT, so an INSERT that ends as ON CONFLICT DO NOTHING
// (a racing request that lost) never reaches it.

export type InstalledBarrier = {
  /** How many record INSERTs of API-ORD-002 reached the barrier (kept across ROLLBACK). */
  reached(): Promise<number>;
  /** Takes the advisory lock on the administrator connection: from now on the barrier holds. */
  hold(): Promise<void>;
  /** Releases it: the held transaction goes on to commit. */
  release(): Promise<void>;
  /** Drops the trigger and its schema (and releases the lock if it is still held). */
  remove(): Promise<void>;
};

export async function installRecordInsertBarrier(admin: Client): Promise<InstalledBarrier> {
  const schema = `r39x_fault_${randomBytes(6).toString("hex")}`;
  // A positive 31-bit key of the advisory lock, private to this installation.
  const lockKey = randomBytes(4).readUInt32BE(0) & 0x7fffffff;
  await admin.query(`CREATE SCHEMA ${schema};
    CREATE SEQUENCE ${schema}.reached_seq;
    CREATE FUNCTION ${schema}.barrier() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
      SET search_path = pg_catalog, pg_temp AS $fn$
    BEGIN
      IF NEW.operation_id = 'API-ORD-002' THEN
        PERFORM nextval('${schema}.reached_seq');
        PERFORM pg_advisory_xact_lock(${lockKey}::bigint);
      END IF;
      RETURN NEW;
    END
    $fn$;
    CREATE TRIGGER barrier AFTER INSERT ON app.idempotency_records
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
        `DROP TRIGGER IF EXISTS barrier ON app.idempotency_records; DROP SCHEMA ${schema} CASCADE`,
      );
    },
  };
}
