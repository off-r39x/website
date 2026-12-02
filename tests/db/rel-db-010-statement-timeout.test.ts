// UCR-110-017 / REL-DB-010 on a real PostgreSQL 17 (SPEC-110 section 50 and 51, SPEC-150 section 9 and REL-DB-010, SPEC-170
// section 24 "application mapping of the 5 s statement_timeout" and "COMMIT acknowledgement loss", ACC-DB-007, TST-GEN-004,
// TST-DB-001). A statement timeout (SQLSTATE 57014) before COMMIT is a TEMPORARY_FAILURE: ROLLBACK, nothing written, no
// automatic retry (REL-DB-001 does not list 57014). A 57014 on COMMIT is an unknown commit result: transaction() returns
// commit_unknown, discards the connection and the caller reconciles with the same Idempotency-Key (REL-DB-006 / 007).
// Written before the fix: until packages/db classifies 57014 that way, the cases fail on those expectations.
//
// TC-REL-DB-010-002 (a) uses a REAL statement timeout (SET LOCAL statement_timeout + pg_sleep) before COMMIT; (b) cancels
// the backend with pg_cancel_backend while a deferred constraint trigger sleeps at COMMIT, a cancel request that returns
// the same SQLSTATE 57014 (PostgreSQL stops the statement timer before the commit, so a timeout cannot reach COMMIT
// here). TC-REL-DB-010-007 makes a single read sent straight to the pool hit a REAL statement timeout (the administrator
// holds ACCESS EXCLUSIVE on the table) and expects `unavailable` plus one reliability.timeout.occurred. TC-REL-DB-010-003 raises 57014 with a trigger (RAISE ... ERRCODE '57014'), which is the
// code the server returns but not a real timeout; it exercises the production repositories. Needs TEST_DATABASE_URL and
// TEST_DATABASE_CA; it fails (it does not skip) without them. Synthetic data only. A deterministic fake pool can never prove
// this (TST-DB-001); the fake-pool case is TC-REL-DB-010-001.
import { readFile } from "node:fs/promises";
import type { LogEvent } from "@off-r39x/observability";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createCurrentProfileRepository,
  createEntryPurchaseRepository,
  createPrincipalRepository,
  createPublicContentRepository,
  createPurchaseEligibilityRepository,
  isDatabaseTemporaryFailure,
} from "../../packages/db/src/index.ts";
import { observeDatabase } from "../../packages/db/src/observability.ts";
import { transaction } from "../../packages/db/src/transaction.ts";
import { recordTransportIdempotencyWithoutBusinessUpdate } from "../../packages/db/src/transactions/idempotency.ts";
import { createLogger } from "../../packages/observability/src/index.ts";
import {
  installAllocationQueryCanceledFault,
  installCommitQueryCanceledFault,
  installQueryCanceledFault,
} from "../harness/db/entry-purchase-faults.ts";
import {
  entryItem,
  purchaseInput,
  runtimePool,
  seedEvent,
  seedOffering,
  seedProfiles,
  snapshot,
} from "../harness/db/entry-purchase-fixtures.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { claimInput, RESULT_TYPE, ref } from "../harness/db/idempotency.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 60000 });

const PROBE_APPLICATION = "r39x-rel-db-010-probe";

let admin: Client;
let ca: string;
let runtime: Pool;
let probes: Pool;

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  await installSyntheticDirectory(admin);
  await admin.query(`
    CREATE TABLE public.statement_timeout_probe (id int PRIMARY KEY);
    CREATE TABLE public.commit_timeout_probe (id int);
    CREATE FUNCTION public.commit_timeout_probe_sleep() RETURNS trigger LANGUAGE plpgsql AS $fn$
    BEGIN
      PERFORM pg_sleep(5);
      RETURN NULL;
    END
    $fn$;
    CREATE CONSTRAINT TRIGGER commit_timeout_probe_sleep AFTER INSERT ON public.commit_timeout_probe
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.commit_timeout_probe_sleep()`);
  ca = await readFile(caPath as string, "utf8");
  runtime = runtimePool(url as string, ca, 4);
  // The probe tables belong to the setup identity, so transaction() runs on a pool of that identity (max 2: a
  // discarded connection must be replaceable). idleTimeoutMillis 0 keeps idle connections open, so a backend that ends
  // can only have been discarded, never closed for idleness (TC-REL-DB-010-002 (b)).
  probes = new Pool({
    connectionString: url,
    max: 2,
    idleTimeoutMillis: 0,
    application_name: PROBE_APPLICATION,
  });
  probes.on("error", () => undefined);
});
afterAll(async () => {
  await runtime?.end();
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
  return {
    logger,
    named: (name: string): Event[] =>
      lines.map((line) => JSON.parse(line) as Event).filter((e) => e.event_name === name),
  };
}
const codeOf = (error: unknown): unknown =>
  typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
const count = async (table: string): Promise<number> =>
  Number((await admin.query(`SELECT count(*) AS n FROM ${table}`)).rows[0].n);

describe("TC-REL-DB-010-002 a real statement timeout (57014) before COMMIT is a temporary failure, and on COMMIT it is commit_unknown (REL-DB-010, REL-DB-006, ACC-DB-007, SPEC-170 section 24)", () => {
  it("TC-REL-DB-010-002 (a) a statement that exceeds statement_timeout rolls back the INSERT before it, is not retried, and leaves the pool usable", async () => {
    const { logger, named } = collector();
    let calls = 0;
    const caught = await transaction(
      probes,
      async (client) => {
        calls++;
        await client.query("INSERT INTO public.statement_timeout_probe VALUES (1)");
        await client.query("SET LOCAL statement_timeout = '100ms'");
        await client.query("SELECT pg_sleep(1)");
      },
      { logger, queryName: "statement_timeout.real_before_commit" },
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(codeOf(caught)).toBe("57014");
    expect(isDatabaseTemporaryFailure(caught)).toBe(true);
    expect(calls).toBe(1);
    expect(named("db.transaction.retry_scheduled")).toHaveLength(0);
    // Read on another connection: the INSERT before the timeout was rolled back.
    expect(await count("public.statement_timeout_probe")).toBe(0);
    expect(named("reliability.timeout.occurred")).toHaveLength(1);
    expect(named("reliability.unknown_result.opened")).toHaveLength(0);
    // The connection went back to the pool; the next transaction commits.
    const next = await transaction(
      probes,
      async (client) => {
        await client.query("INSERT INTO public.statement_timeout_probe VALUES (2)");
        return "next";
      },
      { logger, queryName: "statement_timeout.real_next" },
    );
    expect(next).toEqual({ status: "committed", value: "next" });
    expect(await count("public.statement_timeout_probe")).toBe(1);
  });

  // Plan Open issues 4: a real statement_timeout does not reach a deferred trigger that runs at COMMIT (PostgreSQL stops
  // the statement timer before it commits, so SET LOCAL statement_timeout + a sleeping deferred trigger commits after the
  // sleep). The cancellation that does reach COMMIT is a cancel request, which the server also answers with 57014; the
  // test sends it from another connection with pg_cancel_backend while the backend is inside the COMMIT.
  it("TC-REL-DB-010-002 (b) a 57014 on COMMIT (cancel request during the COMMIT) is commit_unknown with the callback run once, no retry, a discarded connection and a usable pool", async () => {
    const { logger, named } = collector();
    let calls = 0;
    const running = transaction(
      probes,
      async (client) => {
        calls++;
        // The deferred trigger sleeps at COMMIT; nothing else is slow.
        await client.query("INSERT INTO public.commit_timeout_probe VALUES (1)");
      },
      { logger, queryName: "statement_timeout.real_on_commit" },
    ).catch((error: unknown) => ({ status: "rejected" as const, code: codeOf(error) }));
    // Barrier: the backend is executing COMMIT and is inside the trigger's pg_sleep.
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
    expect(pid, "the backend reached COMMIT and sleeps in the deferred trigger").toBeDefined();
    expect((await admin.query("SELECT pg_cancel_backend($1) AS ok", [pid])).rows[0].ok).toBe(true);
    const result = await running;
    expect(result).toEqual({ status: "commit_unknown" });
    expect(calls).toBe(1);
    // SPEC-160 section 17: UNKNOWN_RESULT is WARN, for both the unknown result and the timeout.
    expect(named("reliability.unknown_result.opened")).toEqual([
      expect.objectContaining({
        failure_class: "UNKNOWN_RESULT",
        result: "PENDING",
        level: "WARN",
      }),
    ]);
    // Plan v1 approval, option B: the timeout is observable as well (SPEC-160 section 22).
    expect(named("reliability.timeout.occurred")).toEqual([
      expect.objectContaining({
        sqlstate: "57014",
        failure_class: "UNKNOWN_RESULT",
        result: "PENDING",
        level: "WARN",
      }),
    ]);
    expect(named("db.transaction.retry_scheduled")).toHaveLength(0);
    // PostgreSQL aborts the commit in this reproduction, so the row is absent. That is a property of the
    // reproduction (REL-GEN-008), not a claim that a 57014 on COMMIT is uncommitted; it is not asserted as a rule.
    // The connection was discarded, not returned to the pool: the cancelled backend ends (polled on pg_stat_activity,
    // not slept on), so a later checkout can never be that session.
    let alive = true;
    for (let i = 0; i < 250 && alive; i++) {
      alive =
        (await admin.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1", [pid])).rowCount !== 0;
      if (alive) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(alive, "the cancelled backend was closed by the discard").toBe(false);
    const next = await transaction(
      probes,
      async (client) =>
        (await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number,
      { logger, queryName: "statement_timeout.real_after_commit" },
    );
    expect(next.status).toBe("committed");
    expect(next.status === "committed" ? next.value : undefined).not.toBe(pid);
  });
});

describe("TC-REL-DB-010-003 the production repositories answer a server-raised 57014 as unavailable before COMMIT and as commit_unknown on COMMIT (REL-DB-010, REL-DB-006, REL-DB-007, API-IDM-004, API-PUR-ENTRY-001)", () => {
  async function entryWorld() {
    const eventId = await seedEvent(admin);
    const profile = (await seedProfiles(admin, 1))[0];
    if (!profile) throw new Error("fixture missing");
    const offering = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const input = purchaseInput(profile.ref, [entryItem(offering.ref, 2)]);
    return {
      input,
      scope: { profileIds: [profile.id], offeringIds: [offering.id] },
    };
  }
  // A repository that rethrows the 57014 is reported as { status: "threw" }, so the expectation fails on the answer.
  const buy = (input: ReturnType<typeof purchaseInput>) =>
    createEntryPurchaseRepository(runtime)
      .acquireEntryAllocationAndCreateOrder(input)
      .catch((error: unknown) => ({ status: "threw" as const, code: codeOf(error) }));

  it("TC-REL-DB-010-003 an Entry purchase whose Allocation INSERT fails with 57014 is unavailable, fires the fault once (no retry), writes nothing, and the same key then creates the Order", async () => {
    const { input, scope } = await entryWorld();
    const before = await snapshot(admin, scope);
    const fault = await installAllocationQueryCanceledFault(admin);
    try {
      expect(await buy(input)).toEqual({ status: "unavailable" });
      expect(await fault.raised()).toBe(1);
    } finally {
      await fault.remove();
    }
    // Order, Item, Allocation, replay record and the Offering counter are all as before.
    expect(await snapshot(admin, scope)).toEqual(before);
    expect((await buy(input)).status).toBe("created");
    expect(await snapshot(admin, scope)).toMatchObject({ orders: 1, allocations: 1, records: 1 });
  });

  it("TC-REL-DB-010-003 an Entry purchase whose COMMIT fails with 57014 is commit_unknown with the fault fired once; the same key then leaves exactly one Order", async () => {
    const { input, scope } = await entryWorld();
    const fault = await installCommitQueryCanceledFault(admin);
    try {
      expect(await buy(input)).toEqual({ status: "commit_unknown" });
      expect(await fault.raised()).toBe(1);
    } finally {
      await fault.remove();
    }
    // Reconciliation with the same key and input. Whether the first attempt committed is not asserted (REL-GEN-008);
    // in this reproduction PostgreSQL aborts it, so the retry creates the Order. No new cause key is made.
    const retry = await buy(input);
    expect(["created", "replay"]).toContain(retry.status);
    expect(await snapshot(admin, scope)).toMatchObject({ orders: 1, allocations: 1, records: 1 });
  });

  it("TC-REL-DB-010-003 the record-only transaction is unavailable when the idempotency INSERT fails with 57014 (no record), and commit_unknown when COMMIT fails with 57014 (the same key then converges)", async () => {
    const profile = (await seedProfiles(admin, 1))[0];
    if (!profile) throw new Error("fixture missing");
    const result = { type: RESULT_TYPE, refs: [ref(0xd10)] };
    const record = (key: string) =>
      recordTransportIdempotencyWithoutBusinessUpdate(
        runtime,
        claimInput(profile.ref, key, "synthetic-request-57014"),
        result,
      ).catch((error: unknown) => ({ status: "threw" as const, code: codeOf(error) }));
    const countOf = async () =>
      Number(
        (
          await admin.query(
            "SELECT count(*) AS n FROM app.idempotency_records WHERE principal_profile_id = $1::bigint",
            [profile.id],
          )
        ).rows[0].n,
      );

    const beforeCommit = await installQueryCanceledFault(admin, "app.idempotency_records");
    try {
      expect(await record("synthetic-idem-key-57014-a")).toEqual({ status: "unavailable" });
      expect(await beforeCommit.raised()).toBe(1);
    } finally {
      await beforeCommit.remove();
    }
    expect(await countOf()).toBe(0);

    const onCommit = await installCommitQueryCanceledFault(admin);
    try {
      expect(await record("synthetic-idem-key-57014-b")).toEqual({ status: "commit_unknown" });
      expect(await onCommit.raised()).toBe(1);
    } finally {
      await onCommit.remove();
    }
    const converged = await record("synthetic-idem-key-57014-b");
    expect(["recorded", "replay"]).toContain(converged.status);
    expect(await countOf()).toBe(1);
  });
});

// PR #125 review finding 1. A single read that goes straight to the pool (no transaction()) must also report a statement
// timeout (SPEC-160 section 22-23, Acceptance 42, OBS-DB-002). The 57014 is REAL: the administrator holds ACCESS
// EXCLUSIVE on the table the read selects from, the read waits for the lock (lock_timeout 0 = wait forever, so only
// statement_timeout can end it) and the server cancels it. The barrier is pg_stat_activity (the read's backend waits on a
// Lock) and pg_locks (an ungranted relation lock), never a sleep. statement_timeout is 1500 ms so that the polling barrier
// observes the waiting backend before the server ends it.
describe("TC-REL-DB-010-007 a real statement timeout on a single read sent to the pool is unavailable with one reliability.timeout.occurred (REL-DB-010, OBS-DB-002, SPEC-160 section 22-23, SPEC-170 section 24)", () => {
  const SUBJECT = "00000000-0000-4000-8000-0000000000c7";
  const PROFILE_REF = "00000000-0000-4000-8000-0000000000c8";
  const APPLICATION = "r39x-rel-db-010-007";
  const STATEMENT_MS = 1500;

  let reads: Pool;
  let events: LogEvent[] = [];
  beforeAll(async () => {
    reads = runtimePool(url as string, ca, 2, {
      statementMs: STATEMENT_MS,
      lockMs: 0,
      applicationName: APPLICATION,
    });
  });
  afterAll(async () => {
    await reads?.end();
  });
  async function seedProfile(): Promise<void> {
    // Other cases of this file leave Profiles (with replay records) behind, so this one only adds its own, once.
    await admin.query(
      "INSERT INTO app.business_profiles(public_ref, auth_subject, display_name) VALUES ($1, $2, NULL) ON CONFLICT DO NOTHING",
      [PROFILE_REF, SUBJECT],
    );
  }
  const timeouts = () => events.filter((e) => e.event_name === "reliability.timeout.occurred");

  /**
   * Holds ACCESS EXCLUSIVE on `table` on its own connection, starts `read` on the short-timeout pool, waits (polling)
   * until the read's backend waits for that lock, and returns the read's answer once the server has cancelled it.
   */
  async function readBlockedBy<T>(table: string, read: () => Promise<T>): Promise<T> {
    events = [];
    observeDatabase(reads, { log: (event) => events.push(event) });
    const holder = new Client({ connectionString: url });
    await holder.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
      const running = read();
      let waitEventType: string | undefined;
      let ungranted = 0;
      for (let i = 0; i < 100 && !(waitEventType === "Lock" && ungranted > 0); i++) {
        const row = (
          await admin.query(
            `SELECT pid, wait_event_type FROM pg_stat_activity
              WHERE application_name = $1 AND datname = current_database()
                AND state = 'active' AND wait_event_type = 'Lock'`,
            [APPLICATION],
          )
        ).rows[0] as { pid: number; wait_event_type: string } | undefined;
        waitEventType = row?.wait_event_type;
        if (row)
          ungranted = Number(
            (
              await admin.query(
                "SELECT count(*) AS n FROM pg_locks WHERE pid = $1 AND NOT granted AND locktype = 'relation'",
                [row.pid],
              )
            ).rows[0].n,
          );
        if (!(waitEventType === "Lock" && ungranted > 0))
          await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(waitEventType, "the read waits for the table lock held by the administrator").toBe(
        "Lock",
      );
      expect(ungranted, "pg_locks shows the read's relation lock as not granted").toBeGreaterThan(
        0,
      );
      return await running;
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await holder.end();
    }
  }
  function expectOneTimeout(queryName: RegExp | string) {
    expect(timeouts()).toEqual([
      expect.objectContaining({
        level: "ERROR",
        result: "FAILED",
        failure_class: "TEMPORARY_FAILURE",
        is_retry: false,
        attempt_number: 1,
        sqlstate: "57014",
        query_name: expect.stringMatching(/^[a-z_]+\.[a-z_]+$/),
        duration_ms: expect.any(Number),
      }),
    ]);
    expect((timeouts()[0] as unknown as { query_name: string }).query_name).toMatch(queryName);
    const logged = JSON.stringify(events);
    expect(logged).not.toContain("canceling statement");
    expect(logged).not.toMatch(/\b(select|from|where)\b\s/i);
    expect(logged).not.toContain(SUBJECT);
  }

  it("TC-REL-DB-010-007 the current Profile read is unavailable with one timeout event (sqlstate 57014) and the same pool reads the Profile once the lock is gone", async () => {
    await seedProfile();
    const repo = createCurrentProfileRepository(reads);
    const result = await readBlockedBy("app.business_profiles", () =>
      repo.readCurrentBusinessProfile(SUBJECT),
    );
    expect(result).toEqual({ status: "unavailable" });
    expectOneTimeout("profiles.find_current");
    // The pool is usable and the row was never touched.
    events = [];
    expect((await repo.readCurrentBusinessProfile(SUBJECT)).status).toBe("found");
    expect(timeouts()).toHaveLength(0);
  });

  it("TC-REL-DB-010-007 the purchase eligibility read is unavailable with one timeout event (sqlstate 57014)", async () => {
    await seedProfile();
    const repo = createPurchaseEligibilityRepository(reads);
    const result = await readBlockedBy("app.business_profiles", () =>
      repo.readPurchaseTargets({
        authSubject: SUBJECT,
        entryRefs: [PROFILE_REF],
        goodsRefs: [],
        karaokeRefs: [],
      }),
    );
    expect(result).toEqual({ status: "unavailable" });
    expectOneTimeout("purchase_eligibility.read_targets");
  });

  it("TC-REL-DB-010-007 a public content read (FAQ list) is unavailable with one timeout event (sqlstate 57014)", async () => {
    const repo = createPublicContentRepository(reads);
    const result = await readBlockedBy("app.faq_items", () => repo.listPublishedFaqs());
    expect(result).toEqual({ status: "unavailable" });
    expectOneTimeout(/^public_content\.[a-z_]+$/);
  });

  it("TC-REL-DB-010-007 the Principal read rejects with the original 57014 (the auth boundary answers it as before) and logs one timeout event", async () => {
    await seedProfile();
    const repo = createPrincipalRepository(reads);
    const caught = await readBlockedBy("app.business_profiles", () =>
      repo.findByAuthSubject(SUBJECT).then(
        () => undefined,
        (error: unknown) => error,
      ),
    );
    expect(codeOf(caught)).toBe("57014");
    expectOneTimeout("principals.find_by_auth_subject");
  });
});
