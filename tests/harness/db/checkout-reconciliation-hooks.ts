// PR-L1-3d test harness (plan ref/planning/20261216-l1-3d-reconcile-checkout-attempt.md, C1 "checkout-reconciliation-hooks.ts"):
// the deterministic race tools of TST-CON-001..003 for the Checkout reconciliation (SPEC-150 section 21.2, REL-PAY-013..015,
// REL-REC-020, SPEC-170 section 50 item 10). Test only; nothing here is reachable from production code (production-no-tests).
//
// - createBarrier: holds N callers at one point (for example both reconciliations at the read-only lookup) until the test lets them go.
// - untilBlockedAs: PostgreSQL itself reports that N backends of the given roles wait on a lock (pg_stat_activity, no sleep), like
//   `untilBlocked` of entry-purchase-fixtures.ts, but for the reconciliation role (that helper only counts app_api_runtime).
// - holdOrderLock: a setup session that keeps one Order row locked (SPEC-100 section 48: the Order is locked first), so that every
//   reconciliation transaction (T1 claim, T2 pre-check, T3 failed, T4 bind, R) queues behind it at the same point.
// - installAuditInsertFault / installConflictingBindingFault: statement faults inside the database (FP.AUDIT.INSERT_FAILURE, and the
//   Payment Binding INSERT that meets a Session ID another Order took after the read, SQLSTATE 23505). Both are installed by the setup
//   identity in the test database only and removed with their schema.
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";
import { BARRIER_MS } from "./entry-purchase-fixtures.ts";

export const RECON_ROLE = "app_reconciliation_runtime";
export const API_ROLE = "app_api_runtime";

// ---- barrier --------------------------------------------------------------------------------------------------------

export type Barrier = {
  /** A caller waits here until `release()` (and tells the barrier it arrived). */
  arrive(): Promise<void>;
  /** Resolves when `parties` callers have arrived. */
  readonly allArrived: Promise<void>;
  /** Lets everybody who arrived (and everybody who arrives later) go on. */
  release(): void;
  readonly arrived: number;
};

export function createBarrier(parties: number): Barrier {
  let arrivedCount = 0;
  let reached: () => void = () => undefined;
  let go: () => void = () => undefined;
  const allArrived = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const released = new Promise<void>((resolve) => {
    go = resolve;
  });
  return {
    allArrived,
    get arrived() {
      return arrivedCount;
    },
    arrive: async () => {
      arrivedCount += 1;
      if (arrivedCount >= parties) reached();
      await released;
    },
    release: () => go(),
  };
}

// ---- who is waiting on a lock ---------------------------------------------------------------------------------------

export async function blockedPidsOf(admin: Client, roles: readonly string[]): Promise<number[]> {
  return (
    await admin.query(
      `SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND usename = ANY($1::text[])
          AND wait_event_type = 'Lock' AND pid <> pg_backend_pid() ORDER BY pid`,
      [[...roles]],
    )
  ).rows.map((row) => row.pid as number);
}

/** Polls until `expected` backends of these roles wait on a lock; fails inside BARRIER_MS (below lock_timeout, so nobody is retried yet). */
export async function untilBlockedAs(
  admin: Client,
  roles: readonly string[],
  expected: number,
): Promise<number[]> {
  const giveUp = performance.now() + BARRIER_MS;
  while (performance.now() < giveUp) {
    const pids = await blockedPidsOf(admin, roles);
    if (pids.length >= expected) return pids;
    await delay(5);
  }
  throw new Error(
    `barrier not reached: ${(await blockedPidsOf(admin, roles)).length} of ${expected} backends blocked on a lock`,
  );
}

// ---- a setup session that holds the Order row ------------------------------------------------------------------------

export type OrderLockHolder = { release(): Promise<void> };

/** Locks the Order row FOR UPDATE on its own connection until `release()` (commit); a caller of the reconciliation then queues behind it. */
export async function holdOrderLock(url: string, orderId: string): Promise<OrderLockHolder> {
  const holder = new Client({ connectionString: url });
  await holder.connect();
  await holder.query("BEGIN");
  await holder.query("SELECT id FROM app.orders WHERE id = $1::bigint FOR UPDATE", [orderId]);
  let done = false;
  return {
    release: async () => {
      if (done) return;
      done = true;
      try {
        await holder.query("COMMIT");
      } finally {
        await holder.end().catch(() => undefined);
      }
    },
  };
}

// ---- statement faults ------------------------------------------------------------------------------------------------

export type InjectedFault = {
  /** How many times the fault fired (kept across ROLLBACK). */
  raised(): Promise<number>;
  remove(): Promise<void>;
};

async function raisedOf(admin: Client, schema: string): Promise<number> {
  return Number(
    (
      await admin.query(
        `SELECT CASE WHEN is_called THEN last_value ELSE 0 END AS n FROM ${schema}.raised_seq`,
      )
    ).rows[0].n,
  );
}

/**
 * FP.AUDIT.INSERT_FAILURE: every INSERT into app.audit_events fails with SQLSTATE 57014 (query_canceled, a temporary database
 * failure), so the Audit Event of a recovery cannot be written and the whole transaction must roll back (OBS-AUD-009, TST-REC-003).
 */
export async function installAuditInsertFault(admin: Client): Promise<InjectedFault> {
  const schema = `r39x_fault_${randomBytes(6).toString("hex")}`;
  await admin.query(`CREATE SCHEMA ${schema};
    CREATE SEQUENCE ${schema}.raised_seq;
    CREATE FUNCTION ${schema}.fault() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
      SET search_path = pg_catalog, pg_temp AS $fn$
    BEGIN
      PERFORM nextval('${schema}.raised_seq');
      RAISE EXCEPTION 'synthetic audit fault' USING ERRCODE = '57014';
    END
    $fn$;
    CREATE TRIGGER fault BEFORE INSERT ON app.audit_events FOR EACH ROW EXECUTE FUNCTION ${schema}.fault()`);
  return {
    raised: () => raisedOf(admin, schema),
    remove: async () => {
      await admin.query(
        `DROP TRIGGER IF EXISTS fault ON app.audit_events; DROP SCHEMA ${schema} CASCADE`,
      );
    },
  };
}

/**
 * REL-PAY-015 item 2 (the Payment Binding INSERT meets the unique Session ID, SQLSTATE 23505): the INSERT of a Binding for any Order
 * other than `other.orderId` first inserts a Binding with the same Session ID for `other` (inside the same statement), so the row
 * the reconciliation writes collides with another Order's row after every read of the transaction found nothing. PostgreSQL undoes
 * the whole failing statement, the helper row included; the Order and the Attempt `other` names must exist (a SUCCEEDED Attempt).
 */
export async function installConflictingBindingFault(
  admin: Client,
  other: { readonly orderId: string; readonly attemptId: string },
): Promise<InjectedFault> {
  const schema = `r39x_fault_${randomBytes(6).toString("hex")}`;
  await admin.query(`CREATE SCHEMA ${schema};
    CREATE SEQUENCE ${schema}.raised_seq;
    CREATE FUNCTION ${schema}.fault() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
      SET search_path = pg_catalog, pg_temp AS $fn$
    BEGIN
      PERFORM nextval('${schema}.raised_seq');
      INSERT INTO app.payment_bindings (order_id, checkout_attempt_id, stripe_checkout_session_id,
                                        checkout_session_created_at, amount_total, currency)
      VALUES (${Number(other.orderId)}, ${Number(other.attemptId)}, NEW.stripe_checkout_session_id,
              NEW.checkout_session_created_at, NEW.amount_total, NEW.currency);
      RETURN NEW;
    END
    $fn$;
    CREATE TRIGGER fault BEFORE INSERT ON app.payment_bindings FOR EACH ROW
      WHEN (NEW.order_id <> ${Number(other.orderId)}) EXECUTE FUNCTION ${schema}.fault()`);
  return {
    raised: () => raisedOf(admin, schema),
    remove: async () => {
      await admin.query(
        `DROP TRIGGER IF EXISTS fault ON app.payment_bindings; DROP SCHEMA ${schema} CASCADE`,
      );
    },
  };
}
