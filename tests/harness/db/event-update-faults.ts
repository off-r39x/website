// PR-L2-5a harness for the Event update of API-ADM-CNT-002 (SPEC-110 §46, §41 API-ADM-READ-004, SPEC-100 app.events): the
// barrier that holds a writer between its `FOR UPDATE` and its UPDATE, the lock waits PostgreSQL reports, the rows a refusal
// must leave as they were, and the rows that pass every database constraint but not the response schema. Test database only:
// nothing is added to production code and nothing here is reachable from it. The barrier is the mechanism of
// role-assignment-faults.ts (a private schema with a SECURITY DEFINER trigger function; remove() drops the schema).
// Synthetic data only.
import { randomBytes } from "node:crypto";
import type { Client } from "pg";

export interface EventUpdateBarrier {
  /** How many times an UPDATE of app.events reached the trigger (kept across ROLLBACK). */
  reached(): Promise<number>;
  hold(): Promise<void>;
  release(): Promise<void>;
  remove(): Promise<void>;
}

/**
 * Holds every UPDATE of app.events before the row is written, inside its transaction: the writer already owns the row lock of its
 * `SELECT ... FOR UPDATE`. The advisory lock is exclusive and transaction scoped.
 */
export async function installEventUpdateBarrier(admin: Client): Promise<EventUpdateBarrier> {
  const schema = `r39x_fault_${randomBytes(6).toString("hex")}`;
  const lockKey = randomBytes(4).readUInt32BE(0) & 0x7fffffff;
  await admin.query(`CREATE SCHEMA ${schema};
    CREATE SEQUENCE ${schema}.reached_seq;
    CREATE FUNCTION ${schema}.barrier() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
      SET search_path = pg_catalog, pg_temp AS $fn$
    BEGIN
      PERFORM nextval('${schema}.reached_seq');
      PERFORM pg_advisory_xact_lock(${lockKey}::bigint);
      RETURN NEW;
    END
    $fn$;
    CREATE TRIGGER barrier BEFORE UPDATE ON app.events
      FOR EACH ROW EXECUTE FUNCTION ${schema}.barrier()`);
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
    release,
    remove: async () => {
      await release();
      await admin.query(
        `DROP TRIGGER IF EXISTS barrier ON app.events; DROP SCHEMA ${schema} CASCADE`,
      );
    },
  };
}

export interface LockWait {
  /** pg_stat_activity.wait_event_type of the waiting backend (`Lock` while it waits on a heavyweight lock). */
  waitEventType: string | null;
  /** pg_stat_activity.wait_event (for example `transactionid` or `tuple`; `advisory` is the test barrier). */
  waitEvent: string | null;
  /** pg_blocking_pids of the waiting backend. */
  blockedBy: number[];
  /** Whether the waiting backend already holds the granted RowShareLock of app.events that SELECT ... FOR UPDATE takes first. */
  holdsEventsRowShare: boolean;
}
/**
 * What the backend `pid` waits on, read by pid from pg_stat_activity, pg_blocking_pids and pg_locks: no statement text is
 * matched (pg_stat_activity keeps only the first track_activity_query_size bytes of it).
 */
export async function lockWaitOf(admin: Client, pid: number): Promise<LockWait> {
  const row = (
    await admin.query(
      `SELECT a.wait_event_type, a.wait_event, pg_blocking_pids(a.pid) AS blocked_by,
              EXISTS (SELECT 1 FROM pg_locks l
                       WHERE l.pid = a.pid AND l.locktype = 'relation' AND l.relation = 'app.events'::regclass
                         AND l.mode = 'RowShareLock' AND l.granted) AS holds_events_row_share
         FROM pg_stat_activity a WHERE a.pid = $1`,
      [pid],
    )
  ).rows[0];
  if (!row) throw new Error(`backend ${pid} is gone`);
  return {
    waitEventType: row.wait_event_type as string | null,
    waitEvent: row.wait_event as string | null,
    blockedBy: (row.blocked_by as number[]).map(Number),
    holdsEventsRowShare: row.holds_events_row_share as boolean,
  };
}

/** The three tables an Event update writes, row by row (timestamps to the microsecond). */
export async function eventWorld(
  admin: Client,
): Promise<{ events: unknown[]; audits: unknown[]; records: unknown[] }> {
  const rowsOf = async (table: "events" | "audit_events" | "idempotency_records") =>
    (await admin.query(`SELECT to_jsonb(t) AS j FROM app.${table} t ORDER BY t.id`)).rows.map(
      (row) => row.j as unknown,
    );
  return {
    events: await rowsOf("events"),
    audits: await rowsOf("audit_events"),
    records: await rowsOf("idempotency_records"),
  };
}

export async function auditCount(admin: Client): Promise<number> {
  return (await admin.query("SELECT count(*)::int AS n FROM app.audit_events")).rows[0].n as number;
}

/** A fingerprint of every table of the schema `app` but the three an Event update writes (BR-EVT-003 / 004). */
export async function otherTables(admin: Client): Promise<Record<string, unknown[]>> {
  const tables = (
    await admin.query(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'app'
          AND tablename NOT IN ('events', 'audit_events', 'idempotency_records') ORDER BY tablename`,
    )
  ).rows.map((row) => row.tablename as string);
  const out: Record<string, unknown[]> = {};
  for (const table of tables)
    out[table] = (
      await admin.query(`SELECT to_jsonb(t) AS j FROM app."${table}" t ORDER BY to_jsonb(t)::text`)
    ).rows.map((row) => row.j as unknown);
  return out;
}

/**
 * Rows every database constraint accepts and the response schema refuses (API-ADM-READ-004 item 1). Fixed SQL only; the other
 * time column keeps the valid value of the seed, so that ck_events_period holds.
 */
export const INVALID_EVENT_SQL = {
  "ends_at year 10000": "ends_at = make_timestamptz(10000, 1, 1, 0, 0, 0, 'UTC')",
  "starts_at -infinity": "starts_at = '-infinity'::timestamptz",
  "ends_at infinity": "ends_at = 'infinity'::timestamptz",
  "starts_at BC": "starts_at = make_timestamptz(-1, 1, 1, 0, 0, 0, 'UTC')",
  "public_ref version 0": "public_ref = '00000000-0000-0000-0000-000000000001'::uuid",
} as const;
export type InvalidEventKind = keyof typeof INVALID_EVENT_SQL;

/** Writes the invalid value to every Event row, as the setup identity (`updated_at` is left as it is). */
export async function makeEventInvalid(admin: Client, kind: InvalidEventKind): Promise<void> {
  const result = await admin.query(`UPDATE app.events SET ${INVALID_EVENT_SQL[kind]}`);
  if (result.rowCount !== 1) throw new Error("Expected exactly one Event");
}

/** Puts the valid times of the seed back. */
export async function restoreEventTimes(admin: Client): Promise<void> {
  await admin.query(
    "UPDATE app.events SET starts_at = '2030-06-15T03:00:00.000Z', ends_at = '2030-06-15T09:30:00.000Z'",
  );
}

export interface StatementFault {
  /** How many times the trigger raised (kept across ROLLBACK). */
  raised(): Promise<number>;
  remove(): Promise<void>;
}

/**
 * Makes `timing` (for example `BEFORE INSERT`) on `table` raise SQLSTATE `sqlstate`, on its first call only (`once`) or on
 * every call (`always`), inside the writer's transaction. PR #197 review: the Audit Event insert of API-ADM-CNT-002 failing
 * temporarily, once and then succeeding on the retry of transaction(), and a write after the Audit Event failing. PR-L2-5d-2
 * uses it for the Sponsor Logo create and update (API-ADM-CNT-019 / 020), with a failing business change on app.sponsor_logos.
 * The mechanism of installEventUpdateBarrier (a private schema with a SECURITY DEFINER trigger function; remove() drops it).
 */
export async function installStatementFault(
  admin: Client,
  table: "app.audit_events" | "app.idempotency_records" | "app.sponsor_logos",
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
