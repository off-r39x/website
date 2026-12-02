// REL-TMO-003 / REL-DB-006 / OBS-DB-004 on a real PostgreSQL 17 (SPEC-150 section 9 "normal Business DB transaction wall
// clock 8 s", SPEC-160 section 22, SPEC-170 section 24 "COMMIT acknowledgement loss", TST-GEN-004, TST-DB-001). The 8 s
// wall-clock deadline of transaction() is reached while COMMIT is in flight: a DEFERRABLE INITIALLY DEFERRED constraint
// trigger sleeps 10 s at COMMIT (a statement_timeout does not reach COMMIT, TC-REL-DB-010-002 (b)), so the deadline, not
// the COMMIT result, ends the call. The expected answer is commit_unknown after one reliability.timeout.occurred
// (UNKNOWN_RESULT / PENDING, no SQLSTATE) immediately followed by reliability.unknown_result.opened, with no retry and no
// retry exhaustion. Written before the fix: until transaction() records the deadline on COMMIT, the timeout event is
// missing. Needs TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them, and every connection
// verifies the certificate chain and host name over TLS. Synthetic data only.
import { readFileSync } from "node:fs";
import { checkServerIdentity } from "node:tls";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { transaction } from "../../packages/db/src/transaction.ts";
import { createLogger } from "../../packages/observability/src/index.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 60000 });

// Verified TLS for both the administrator connection and the pool under test, as createDatabase does: the CA of
// TEST_DATABASE_CA, rejectUnauthorized and a host name check, so a plain-text connection cannot pass.
const target = new URL(url);
target.search = "";
const ssl = {
  rejectUnauthorized: true,
  servername: target.hostname,
  checkServerIdentity,
  ca: readFileSync(caPath, "utf8"),
};

const PROBE_APPLICATION = "r39x-rel-tmo-003-probe";
const QUERY_NAME = "commit_deadline.real_on_commit";

let admin: Client;
let probes: Pool;

beforeAll(async () => {
  admin = new Client({ connectionString: target.href, ssl });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  await installSyntheticDirectory(admin);
  await admin.query(`
    CREATE TABLE public.commit_deadline_probe (id int);
    CREATE FUNCTION public.commit_deadline_probe_sleep() RETURNS trigger LANGUAGE plpgsql AS $fn$
    BEGIN
      PERFORM pg_sleep(10);
      RETURN NULL;
    END
    $fn$;
    CREATE CONSTRAINT TRIGGER commit_deadline_probe_sleep AFTER INSERT ON public.commit_deadline_probe
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.commit_deadline_probe_sleep()`);
  // The probe table belongs to the setup identity, so transaction() runs on a pool of that identity (max 2: a
  // discarded connection must be replaceable), as in tests/db/rel-db-010-statement-timeout.test.ts.
  probes = new Pool({
    connectionString: target.href,
    ssl,
    max: 2,
    idleTimeoutMillis: 0,
    application_name: PROBE_APPLICATION,
  });
  probes.on("error", () => undefined);
});
afterAll(async () => {
  await probes?.end();
  await admin?.end();
});

type Event = Record<string, unknown> & { event_name: string };
function collector() {
  const lines: string[] = [];
  const logger = createLogger(
    { service: "API", environment: "test", actor_type: "SYSTEM_WORKER" },
    (line) => {
      lines.push(line);
    },
  );
  return { logger, events: (): Event[] => lines.map((line) => JSON.parse(line) as Event) };
}

describe("TC-REL-TMO-003-005 the 8 s transaction deadline reached while a real COMMIT is in flight is commit_unknown with a timeout event (REL-TMO-003, REL-DB-006, OBS-DB-004, SPEC-150 section 9, SPEC-160 section 22)", () => {
  it("TC-REL-TMO-003-005 a COMMIT held past 8 s by a deferred trigger returns commit_unknown after one timeout event (no SQLSTATE) and one unknown_result event, with no retry, and the pool stays usable", async () => {
    const { logger, events } = collector();
    let calls = 0;
    let session: { pid: number; ssl: boolean } | undefined;
    const started = performance.now();
    const running = transaction(
      probes,
      async (client) => {
        calls++;
        session = (
          await client.query("SELECT pid, ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()")
        ).rows[0] as { pid: number; ssl: boolean };
        // The deferred trigger sleeps at COMMIT; nothing else is slow.
        await client.query("INSERT INTO public.commit_deadline_probe VALUES (1)");
      },
      { logger, queryName: QUERY_NAME },
    ).catch((error: unknown) => ({ status: "rejected" as const, error }));

    // Barrier: the backend is executing COMMIT and is inside the trigger's pg_sleep, well before the 8 s deadline.
    let pid: number | undefined;
    for (let i = 0; i < 250 && pid === undefined; i++) {
      const rows = (
        await admin.query(
          `SELECT pid FROM pg_stat_activity
            WHERE application_name = $1 AND datname = current_database()
              AND state = 'active' AND query = 'COMMIT' AND wait_event = 'PgSleep'`,
          [PROBE_APPLICATION],
        )
      ).rows as { pid: number }[];
      pid = rows[0]?.pid;
      if (pid === undefined) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const caught = performance.now() - started;
    expect(pid, "the backend reached COMMIT and sleeps in the deferred trigger").toBeDefined();
    expect(session?.ssl, "the connection under test uses TLS").toBe(true);
    expect(pid, "the sleeping COMMIT is the transaction's own connection").toBe(session?.pid);
    expect(
      (await admin.query("SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()")).rows[0]?.ssl,
      "the administrator connection uses TLS",
    ).toBe(true);
    expect(caught, "COMMIT was in flight before the 8 s deadline").toBeLessThan(8000);

    const result = await running;
    const elapsed = performance.now() - started;
    expect(result).toEqual({ status: "commit_unknown" });
    expect(calls).toBe(1);
    // The deadline (8 s), not the COMMIT result (10 s sleep), ended the call.
    expect(elapsed).toBeGreaterThanOrEqual(7990);
    expect(elapsed).toBeLessThan(10000);

    const all = events();
    const named = (name: string) => all.filter((event) => event.event_name === name);
    const timeouts = named("reliability.timeout.occurred");
    expect(timeouts).toHaveLength(1);
    expect(timeouts[0]).toMatchObject({
      level: "WARN",
      result: "PENDING",
      failure_class: "UNKNOWN_RESULT",
      is_retry: false,
      attempt_number: 1,
      query_name: QUERY_NAME,
    });
    expect(timeouts[0]).not.toHaveProperty("sqlstate");
    // SPEC-160 section 17: UNKNOWN_RESULT is WARN, for both the timeout and the unknown result.
    expect(named("reliability.unknown_result.opened")).toEqual([
      expect.objectContaining({
        level: "WARN",
        result: "PENDING",
        failure_class: "UNKNOWN_RESULT",
      }),
    ]);
    const names = all.map((event) => event.event_name);
    expect(names[names.indexOf("reliability.timeout.occurred") + 1]).toBe(
      "reliability.unknown_result.opened",
    );
    expect(named("db.transaction.retry_scheduled")).toHaveLength(0);
    expect(named("reliability.retry.exhausted")).toHaveLength(0);
    // Whether the row exists is deliberately not asserted: PostgreSQL does not notice the client leaving while the
    // trigger sleeps, so the commit may well succeed. That is the unknown result (REL-GEN-008, REL-TMO-003).

    // The connection whose COMMIT outlived the deadline is destroyed, not returned to the pool: the next transaction on
    // the same pool commits on another backend, and the original backend leaves pg_stat_activity once its trigger ends
    // and it finds the client gone. A connection returned to the pool would instead run the next transaction on the
    // same backend (the same PID) once its COMMIT completed.
    const next = await transaction(
      probes,
      async (client) =>
        ((await client.query("SELECT pg_backend_pid() AS pid")).rows[0] as { pid: number }).pid,
      {
        logger,
        queryName: "commit_deadline.real_after_commit",
      },
    );
    expect(next.status).toBe("committed");
    expect(next.status === "committed" ? next.value : undefined).not.toBe(pid);
    let lingering = true;
    for (let i = 0; i < 500 && lingering; i++) {
      lingering =
        (await admin.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1", [pid])).rowCount !== 0;
      if (lingering) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(lingering, "the original backend has gone from pg_stat_activity").toBe(false);
  });
});
