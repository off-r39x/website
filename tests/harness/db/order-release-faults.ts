import { randomBytes } from "node:crypto";
import type { Client } from "pg";

// PR-L1-2e-2 fault injection for releaseOrderResources() (SPEC-170 §22 FP.DB.INSIDE_STATEMENT, TST-DB-005). Each fault is
// a trigger created by the setup identity in the test database only; nothing is added to production code and nothing
// here is reachable from it (production-no-tests). The trigger functions are SECURITY DEFINER and keep their counters in
// sequences, which are not rolled back, so a test can tell afterwards how often the fault fired even though the
// transaction that hit it left nothing behind. remove() drops the whole private schema (function, sequences and trigger
// with it); a test calls it in `finally`. The install mechanism is the one of entry-purchase-faults.ts (kept private
// there, so it is repeated here instead of changing that file).

export type InstalledFault = {
  /** How many times the fault raised an error (kept across ROLLBACK). */
  raised(): Promise<number>;
  /** A value the fault recorded when it raised (0 if it never did). Kept across ROLLBACK. */
  observed(): Promise<number>;
  remove(): Promise<void>;
};

async function install(
  admin: Client,
  table: string,
  triggerTiming: string,
  body: string,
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
    CREATE TRIGGER fault ${triggerTiming} ON ${table} FOR EACH ROW EXECUTE FUNCTION ${schema}.fault()`);
  const read = async (sequence: string) =>
    Number(
      (
        await admin.query(
          `SELECT CASE WHEN is_called THEN last_value ELSE 0 END AS n FROM ${schema}.${sequence}`,
        )
      ).rows[0].n,
    );
  return {
    raised: () => read("raised_seq"),
    observed: () => read("observed_seq"),
    remove: async () => {
      await admin.query(`DROP TRIGGER IF EXISTS fault ON ${table}; DROP SCHEMA ${schema} CASCADE`);
    },
  };
}

/**
 * The second Goods Allocation row to change from HELD to RELEASED fails with P0001, after the Entry Allocations and
 * their Offering counters were already written by the same transaction (a failure in the middle of a composite
 * Order's release: DI-030-013, DB-TXN-002). The failure is not retried (it is not a transient code).
 */
export function installSecondGoodsAllocationReleaseFault(admin: Client): Promise<InstalledFault> {
  return install(
    admin,
    "app.goods_sales_allocations",
    "BEFORE UPDATE OF state",
    `IF OLD.state = 'HELD' AND NEW.state = 'RELEASED' AND nextval('SCHEMA.calls_seq') = 2 THEN
       PERFORM nextval('SCHEMA.raised_seq');
       RAISE EXCEPTION 'synthetic goods allocation fault' USING ERRCODE = 'P0001';
     END IF;
     RETURN NEW;`,
  );
}

/**
 * The Order UPDATE that moves an Order to CANCELED fails with P0001: the very last write of the release, after every
 * Allocation and counter was written (PAY-CHK-013: no "RELEASED Allocation but PREPARED Order").
 */
export function installOrderCanceledUpdateFault(admin: Client): Promise<InstalledFault> {
  return install(
    admin,
    "app.orders",
    "BEFORE UPDATE OF state",
    `IF NEW.state = 'CANCELED' AND OLD.state IS DISTINCT FROM NEW.state THEN
       PERFORM nextval('SCHEMA.raised_seq');
       RAISE EXCEPTION 'synthetic order update fault' USING ERRCODE = 'P0001';
     END IF;
     RETURN NEW;`,
  );
}

/**
 * The first Entry Offering counter UPDATE that lowers held_quantity (and only the first) is followed by a 40001, so the
 * whole callback must run again and the counter must not be lowered twice (REL-DB-001, REL-DB-003, DB-TXN-001). The
 * held_quantity the fault saw in the new row is kept in observed(), which tells that the failure came after the
 * counter UPDATE.
 */
export function installSerializationFailureAfterCounterOnce(
  admin: Client,
): Promise<InstalledFault> {
  return install(
    admin,
    "app.entry_ticket_offerings",
    "AFTER UPDATE OF held_quantity",
    `IF NEW.held_quantity < OLD.held_quantity AND nextval('SCHEMA.calls_seq') = 1 THEN
       PERFORM nextval('SCHEMA.raised_seq');
       PERFORM setval('SCHEMA.observed_seq', NEW.held_quantity);
       RAISE EXCEPTION 'synthetic serialization failure' USING ERRCODE = '40001';
     END IF;
     RETURN NULL;`,
  );
}

/**
 * A 23514 after the check (REL-REC-018, last bullet): the first UPDATE that lowers held_quantity of an Entry Offering
 * (`kind` "entry") or a Goods Inventory ("goods") makes the new value negative, so the table's own CHECK
 * (ck_entry_ticket_offerings_held_quantity / ck_goods_inventory_held_quantity) fails on that very row, although the
 * counter was sufficient when the release looked. This stands for a defect in the check, which a release must not
 * classify, re-read or hide (it is thrown, 500), and must not turn into a Case. Install it after the fixtures are written.
 */
export function installCounterGoesNegativeFault(
  admin: Client,
  kind: "entry" | "goods",
): Promise<InstalledFault> {
  return install(
    admin,
    kind === "entry" ? "app.entry_ticket_offerings" : "app.goods_inventory",
    "BEFORE UPDATE OF held_quantity",
    `IF NEW.held_quantity < OLD.held_quantity THEN
       PERFORM nextval('SCHEMA.raised_seq');
       NEW.held_quantity := -1;
     END IF;
     RETURN NEW;`,
  );
}
