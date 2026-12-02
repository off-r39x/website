import { randomBytes } from "node:crypto";
import type { Client } from "pg";

// PR-L1-2c fault injection for acquireEntryAllocationAndCreateOrder (SPEC-170 §22 FP.DB.INSIDE_STATEMENT, TST-DB-005).
// Each fault is a trigger created by the setup identity in the test database only; nothing is added to production code
// and nothing here is reachable from it (production-no-tests). The trigger functions are SECURITY DEFINER and keep their
// counters in sequences, which are not rolled back, so a test can tell afterwards how often the fault fired even though
// the transaction that hit it left nothing behind. remove() drops the whole private schema (function, sequences and
// trigger with it); a test calls it in `finally`.

export type InstalledFault = {
  /** How many times the fault raised an error (kept across ROLLBACK). */
  raised(): Promise<number>;
  /**
   * The held_quantity of the Offering of the row being inserted, as it was when the fault raised (0 if it never
   * did; only the Allocation faults record it). Kept across ROLLBACK, so a test can tell where in the transaction the
   * failure happened.
   */
  observedHeld(): Promise<number>;
  remove(): Promise<void>;
};

async function install(
  admin: Client,
  table: string,
  triggerTiming: string,
  body: string,
  deferred = false,
): Promise<InstalledFault> {
  const schema = `r39x_fault_${randomBytes(6).toString("hex")}`;
  await admin.query(`CREATE SCHEMA ${schema};
    CREATE SEQUENCE ${schema}.raised_seq;
    CREATE SEQUENCE ${schema}.calls_seq;
    CREATE SEQUENCE ${schema}.observed_seq MINVALUE 0 START 0;
    CREATE FUNCTION ${schema}.fault() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
      SET search_path = pg_catalog, pg_temp AS $fn$
    BEGIN
      ${body.replaceAll("SCHEMA.", `${schema}.`)}
    END
    $fn$;
    ${
      deferred
        ? `CREATE CONSTRAINT TRIGGER fault ${triggerTiming} ON ${table} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${schema}.fault()`
        : `CREATE TRIGGER fault ${triggerTiming} ON ${table} FOR EACH ROW EXECUTE FUNCTION ${schema}.fault()`
    }`);
  return {
    raised: async () => {
      const row = (
        await admin.query(
          `SELECT CASE WHEN is_called THEN last_value ELSE 0 END AS n FROM ${schema}.raised_seq`,
        )
      ).rows[0];
      return Number(row.n);
    },
    observedHeld: async () => {
      const row = (
        await admin.query(
          `SELECT CASE WHEN is_called THEN last_value ELSE 0 END AS n FROM ${schema}.observed_seq`,
        )
      ).rows[0];
      return Number(row.n);
    },
    remove: async () => {
      await admin.query(`DROP TRIGGER IF EXISTS fault ON ${table}; DROP SCHEMA ${schema} CASCADE`);
    },
  };
}

/**
 * The Allocation INSERT of the Order Item with line number 2 fails with P0001, after the Order, its Items, the
 * Offering counters and the replay record have been written in the same transaction (a failure in the middle).
 */
export function installSecondAllocationFault(admin: Client): Promise<InstalledFault> {
  return install(
    admin,
    "app.entry_sales_allocations",
    "BEFORE INSERT",
    `IF (SELECT i.line_no FROM app.order_items i WHERE i.id = NEW.order_item_id) = 2 THEN
       PERFORM nextval('SCHEMA.raised_seq');
       RAISE EXCEPTION 'synthetic allocation fault' USING ERRCODE = 'P0001';
     END IF;
     RETURN NEW;`,
  );
}

/**
 * Every change of held_quantity of an Entry Offering is rewritten to capacity + 1, so the Offering row violates
 * ck_entry_ticket_offerings_capacity (23514) at the counter UPDATE, as a counter that disagrees with the lock-time check
 * would (DI-030-004, REL-DB-002).
 */
export function installCapacityOverrunFault(admin: Client): Promise<InstalledFault> {
  return install(
    admin,
    "app.entry_ticket_offerings",
    "BEFORE UPDATE OF held_quantity",
    `IF NEW.held_quantity IS DISTINCT FROM OLD.held_quantity THEN
       PERFORM nextval('SCHEMA.raised_seq');
       NEW.held_quantity := NEW.sales_capacity + 1;
     END IF;
     RETURN NEW;`,
  );
}

/**
 * The first Entry Allocation INSERT (and only the first) fails with 40001, after the Order, its Items, the Offering
 * counters and the replay record were written in that transaction, so a retry that did not roll the counters back
 * would count twice; transaction() runs the callback again (REL-DB-001, REL-DB-003, BR-SAL-007).
 */
export function installSerializationFailureOnce(admin: Client): Promise<InstalledFault> {
  return install(
    admin,
    "app.entry_sales_allocations",
    "BEFORE INSERT",
    `IF nextval('SCHEMA.calls_seq') = 1 THEN
       PERFORM nextval('SCHEMA.raised_seq');
       PERFORM setval('SCHEMA.observed_seq',
         (SELECT e.held_quantity FROM app.entry_ticket_offerings e WHERE e.id = NEW.offering_id));
       RAISE EXCEPTION 'synthetic serialization failure' USING ERRCODE = '40001';
     END IF;
     RETURN NEW;`,
  );
}

/**
 * Every Order INSERT fails with 23505 (unique_violation), after the Profile lock and the replay record were taken in
 * the same transaction. API-PUR-ENTRY-001 reads such an error as an unknown defect, not as a known loser (plan D-3,
 * SPEC-110 §50 "unknown is 500"): within one Profile the Profile lock serialises requests and the purchase cause key
 * carries the Profile, so no honest 23505 can occur. PR-L1-2d (TC-API-004-206).
 */
export function installOrderUniqueViolationFault(admin: Client): Promise<InstalledFault> {
  return install(
    admin,
    "app.orders",
    "BEFORE INSERT",
    `PERFORM nextval('SCHEMA.raised_seq');
     RAISE EXCEPTION 'synthetic unique violation' USING ERRCODE = '23505';
     RETURN NEW;`,
  );
}

// UCR-110-017 (SPEC-110 section 50, SPEC-150 REL-DB-010). These two raise SQLSTATE 57014 (query_canceled), the code
// the server returns for a statement timeout, at a chosen point. They are NOT a real statement timeout (TST-DB-001):
// the real one is TC-REL-DB-010-002. They only place a server-raised 57014 in a specific statement or at COMMIT.

/**
 * Every INSERT into `table` fails with 57014 (BEFORE INSERT). For app.entry_sales_allocations this is a statement
 * inside the transaction, after the Order, Items, counter and replay record were written; for
 * app.idempotency_records it is the claim's own INSERT.
 */
export function installQueryCanceledFault(admin: Client, table: string): Promise<InstalledFault> {
  return install(
    admin,
    table,
    "BEFORE INSERT",
    `PERFORM nextval('SCHEMA.raised_seq');
     RAISE EXCEPTION 'synthetic query canceled' USING ERRCODE = '57014';
     RETURN NEW;`,
  );
}

/** The Allocation INSERT of an Entry purchase fails with 57014, after the replay record and the Order were written. */
export function installAllocationQueryCanceledFault(admin: Client): Promise<InstalledFault> {
  return installQueryCanceledFault(admin, "app.entry_sales_allocations");
}

/**
 * A DEFERRABLE INITIALLY DEFERRED constraint trigger on `table` (AFTER INSERT) raises 57014 when the transaction
 * COMMITs, so the error is the answer to COMMIT itself and every statement before it succeeded. PostgreSQL aborts the
 * commit in this reproduction; that is a property of the reproduction, not a claim that a 57014 on COMMIT is uncommitted.
 */
export function installCommitQueryCanceledFault(
  admin: Client,
  table = "app.idempotency_records",
): Promise<InstalledFault> {
  return install(
    admin,
    table,
    "AFTER INSERT",
    `PERFORM nextval('SCHEMA.raised_seq');
     RAISE EXCEPTION 'synthetic query canceled on commit' USING ERRCODE = '57014';
     RETURN NULL;`,
    true,
  );
}
