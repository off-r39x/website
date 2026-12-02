import { randomBytes } from "node:crypto";
import type { Client } from "pg";

// PR-L1-2c-2 fault injection for acquirePurchaseAllocationsAndCreateOrder (SPEC-170 §22 FP.DB.INSIDE_STATEMENT,
// TST-DB-005). The Goods counterpart of entry-purchase-faults.ts, which is not changed (its `install` is not exported,
// so the same small helper is kept here). Each fault is a trigger created by the setup identity in the test database
// only; nothing is added to production code and nothing here is reachable from it (production-no-tests). The trigger
// functions are SECURITY DEFINER and keep their counters in sequences, which are not rolled back, so a test can tell
// afterwards how often the fault fired even though the transaction that hit it left nothing behind. remove() drops the
// whole private schema (function, sequences and trigger with it); a test calls it in `finally`.

export type InstalledFault = {
  /** How many times the fault raised an error (kept across ROLLBACK). */
  raised(): Promise<number>;
  /**
   * The held_quantity of the Inventory of the Goods Allocation being inserted, as it was when the fault raised (0 if it
   * never did). Kept across ROLLBACK, so a test can tell where in the transaction the failure happened.
   */
  observedHeld(): Promise<number>;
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
  const last = async (sequence: string): Promise<number> => {
    const row = (
      await admin.query(
        `SELECT CASE WHEN is_called THEN last_value ELSE 0 END AS n FROM ${schema}.${sequence}`,
      )
    ).rows[0];
    return Number(row.n);
  };
  return {
    raised: () => last("raised_seq"),
    observedHeld: () => last("observed_seq"),
    remove: async () => {
      await admin.query(`DROP TRIGGER IF EXISTS fault ON ${table}; DROP SCHEMA ${schema} CASCADE`);
    },
  };
}

/**
 * The second Goods Allocation INSERT (counted across the whole transaction) fails with P0001, after the Order, its
 * Items, the Entry and Inventory counters, the replay record and the Entry Allocation have been written in the same
 * transaction (a failure in the middle). It needs a Cart with two Goods Items.
 */
export function installSecondGoodsAllocationFault(admin: Client): Promise<InstalledFault> {
  return install(
    admin,
    "app.goods_sales_allocations",
    "BEFORE INSERT",
    `IF nextval('SCHEMA.calls_seq') = 2 THEN
       PERFORM nextval('SCHEMA.raised_seq');
       RAISE EXCEPTION 'synthetic goods allocation fault' USING ERRCODE = 'P0001';
     END IF;
     RETURN NEW;`,
  );
}

/**
 * Every change of held_quantity of a Goods Inventory is rewritten to saleable_capacity + 1, so the Inventory row violates
 * ck_goods_inventory_capacity (23514) at the counter UPDATE, as a counter that disagrees with the lock-time check would
 * (DI-030-006, REL-DB-002).
 */
export function installInventoryCapacityOverrunFault(admin: Client): Promise<InstalledFault> {
  return install(
    admin,
    "app.goods_inventory",
    "BEFORE UPDATE OF held_quantity",
    `IF NEW.held_quantity IS DISTINCT FROM OLD.held_quantity THEN
       PERFORM nextval('SCHEMA.raised_seq');
       NEW.held_quantity := NEW.saleable_capacity + 1;
     END IF;
     RETURN NEW;`,
  );
}

/**
 * The first Goods Allocation INSERT (and only the first) fails with 40001, after the Order, its Items, the Entry and
 * Inventory counters and the replay record were written in that transaction, so a retry that did not roll the counters
 * back would count twice; transaction() runs the callback again (REL-DB-001, REL-DB-003, BR-SAL-007). The held_quantity
 * of the Inventory at that moment is kept (observedHeld).
 */
export function installGoodsSerializationFailureOnce(admin: Client): Promise<InstalledFault> {
  return install(
    admin,
    "app.goods_sales_allocations",
    "BEFORE INSERT",
    `IF nextval('SCHEMA.calls_seq') = 1 THEN
       PERFORM nextval('SCHEMA.raised_seq');
       PERFORM setval('SCHEMA.observed_seq',
         (SELECT i.held_quantity FROM app.goods_inventory i WHERE i.goods_id = NEW.goods_id));
       RAISE EXCEPTION 'synthetic serialization failure' USING ERRCODE = '40001';
     END IF;
     RETURN NEW;`,
  );
}
