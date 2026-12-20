import { randomBytes } from "node:crypto";
import type { Client } from "pg";

// PR-L1-4a fault injection for the Receipt of the Stripe Webhook intake (SPEC-170 section 20 FP.WEBHOOK.BEFORE_RECEIPT_COMMIT,
// TST-DB-005, REL-WHK-003). The fault is a trigger created by the setup identity in the test database only; nothing is
// added to production code and nothing here is reachable from it (production-no-tests). The trigger function is SECURITY
// DEFINER and keeps its counter in a sequence, which is not rolled back, so a test can tell afterwards how often the fault
// fired even though the transaction that hit it left nothing behind. remove() drops the whole private schema (function,
// sequence and trigger with it); a test calls it in `finally`. The mechanism is the one of order-release-faults.ts.

export type ReceiptInsertFault = {
  /** How many times the fault raised an error (kept across ROLLBACK). */
  raised(): Promise<number>;
  remove(): Promise<void>;
};

/** Every INSERT into app.webhook_receipts fails with SQLSTATE 57014 (a statement-level database failure before COMMIT). */
export async function installReceiptInsertFault(admin: Client): Promise<ReceiptInsertFault> {
  const schema = `r39x_fault_${randomBytes(6).toString("hex")}`;
  await admin.query(`CREATE SCHEMA ${schema};
    CREATE SEQUENCE ${schema}.raised_seq;
    CREATE FUNCTION ${schema}.fault() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
      SET search_path = pg_catalog, pg_temp AS $fn$
    BEGIN
      PERFORM nextval('${schema}.raised_seq');
      RAISE EXCEPTION 'synthetic receipt insert fault' USING ERRCODE = '57014';
    END
    $fn$;
    CREATE TRIGGER fault BEFORE INSERT ON app.webhook_receipts FOR EACH ROW EXECUTE FUNCTION ${schema}.fault()`);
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
      await admin.query(
        `DROP TRIGGER IF EXISTS fault ON app.webhook_receipts; DROP SCHEMA ${schema} CASCADE`,
      );
    },
  };
}
