import { randomBytes } from "node:crypto";
import type { Client } from "pg";

// PR-L2-1d fault injection for provisionCurrentBusinessProfile (API-AUTH-003, REL-AUTH-009; SPEC-170 §22
// FP.DB.INSIDE_STATEMENT, TST-DB-005). Each fault is a trigger created by the setup identity in the test database
// only; nothing is added to production code and nothing here is reachable from it (production-no-tests). The trigger
// functions are SECURITY DEFINER and keep their counters in sequences, which ROLLBACK does not undo, so a test can tell
// afterwards how often the fault fired even though the transaction that hit it left nothing behind. remove() drops the
// whole private schema (function, sequences and trigger with it); a test calls it in `finally`.
//
// This is the same small installer as tests/harness/db/entry-purchase-faults.ts. That file does not export its
// `install` and belongs to PR-L1-2d, so it is not touched; the duplicate (about thirty lines) is deliberate.
//
// The two faults are harness injection points, not SPEC-170 Fault Points:
//  - PROFILE.INSERT_SUPPRESSED: the Business Profile INSERT of one Auth Subject is dropped, so INSERT ... ON CONFLICT
//    DO NOTHING returns no row and the later select finds none either (REL-AUTH-009's zero-row observation). It stands
//    for a row that was committed and then removed out of band; to the repository the observation is the same.
//  - FP.DB.INSIDE_STATEMENT (the Case INSERT): the INSERT of a Consistency Review Case raises a chosen SQLSTATE.

export type InstalledProfileFault = {
  /** How many times the fault fired (kept across ROLLBACK). */
  raised(): Promise<number>;
  remove(): Promise<void>;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SQLSTATE = /^[0-9A-Z]{5}$/;

async function install(admin: Client, table: string, body: string): Promise<InstalledProfileFault> {
  const schema = `r39x_fault_${randomBytes(6).toString("hex")}`;
  await admin.query(`CREATE SCHEMA ${schema};
    CREATE SEQUENCE ${schema}.raised_seq;
    CREATE SEQUENCE ${schema}.calls_seq;
    CREATE FUNCTION ${schema}.fault() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
      SET search_path = pg_catalog, pg_temp AS $fn$
    BEGIN
      ${body.replaceAll("SCHEMA.", `${schema}.`)}
    END
    $fn$;
    CREATE TRIGGER fault BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION ${schema}.fault()`);
  return {
    raised: async () => {
      const row = (
        await admin.query(
          `SELECT CASE WHEN is_called THEN last_value ELSE 0 END AS n FROM ${schema}.raised_seq`,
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
 * The INSERT of the Business Profile of `subject` is dropped (the trigger returns NULL): always, or with `once` the
 * first time only (a retry of the transaction then creates the row).
 */
export function installProfileInsertSuppression(
  admin: Client,
  subject: string,
  options: { once?: boolean } = {},
): Promise<InstalledProfileFault> {
  if (!UUID.test(subject)) throw new Error("fault subject must be a lower case UUID");
  const drop = `PERFORM nextval('SCHEMA.raised_seq');
         RETURN NULL;`;
  return install(
    admin,
    "app.business_profiles",
    `IF NEW.auth_subject = '${subject}'::uuid THEN
       ${options.once === true ? `IF nextval('SCHEMA.calls_seq') = 1 THEN ${drop} END IF;` : drop}
     END IF;
     RETURN NEW;`,
  );
}

/**
 * The INSERT of a Consistency Review Case raises `sqlstate` (for example `P0001`, or `40001` to be retried by
 * transaction()) the first `times` times, and every time with `Infinity`. The trigger fires before the conflict check,
 * so it also fires for an INSERT that would have converged on an existing Case.
 */
export function installCaseInsertFault(
  admin: Client,
  options: { sqlstate: string; times: number },
): Promise<InstalledProfileFault> {
  if (!SQLSTATE.test(options.sqlstate)) throw new Error("fault sqlstate must be five characters");
  if (options.times !== Infinity && !(Number.isInteger(options.times) && options.times > 0))
    throw new Error("fault times must be a positive integer or Infinity");
  const raise = `PERFORM nextval('SCHEMA.raised_seq');
         RAISE EXCEPTION 'synthetic case insert fault' USING ERRCODE = '${options.sqlstate}';`;
  return install(
    admin,
    "app.consistency_review_cases",
    `${
      options.times === Infinity
        ? raise
        : `IF nextval('SCHEMA.calls_seq') <= ${options.times} THEN ${raise} END IF;`
    }
     RETURN NEW;`,
  );
}

/**
 * A counter, not a fault: every INSERT of a Consistency Review Case advances the sequence and goes on. raised() is how
 * many INSERT statements have reached the table (the trigger fires before the conflict check and before any wait on a
 * conflicting row), so a test can wait for "the Case INSERT has begun" without a fixed sleep.
 */
export function installCaseInsertCounter(admin: Client): Promise<InstalledProfileFault> {
  return install(
    admin,
    "app.consistency_review_cases",
    `PERFORM nextval('SCHEMA.raised_seq');
     RETURN NEW;`,
  );
}
