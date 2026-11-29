// PR-L2-1d C1 (TC-REL-AUTH-009-001..003, TC-REL-REC-016-002; G3 and G10): provisionCurrentBusinessProfile of
// createCurrentProfileRepository (@off-r39x/db) on a real PostgreSQL 17 as the runtime role app_api_runtime (verified
// TLS, own database per file) when the INSERT ... ON CONFLICT (auth_subject) DO NOTHING returns no row and the
// observation statement finds none either (API-AUTH-003, REL-AUTH-009, REL-AUTH-005, REL-REC-016, DB-AUTH-003,
// DB-XFN-002, DB-XFN-004). The zero-row state is made by a trigger that exists in this test database only
// (tests/harness/db/profile-provision-faults.ts: PROFILE.INSERT_SUPPRESSED is a harness injection point, not a SPEC-170
// Fault Point). The Case is written in the same transaction and the result is returned only after COMMIT, so every
// assertion reads the committed rows through the setup connection (TST-GEN-002). Constraints, privileges, locks and
// SQLSTATE retries are never proven by a fake (TST-GEN-004, DEV-TST-003). Barriers are PostgreSQL's own lock waits
// (pg_stat_activity), not sleeps (TST-CON-001..003). Needs TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not
// skip) without them. Synthetic data only.
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { checkServerIdentity } from "node:tls";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCurrentProfileRepository, createDatabase } from "../../packages/db/src/index.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import {
  type InstalledProfileFault,
  installCaseInsertCounter,
  installCaseInsertFault,
  installProfileInsertSuppression,
} from "../harness/db/profile-provision-faults.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

const REASON = "AUTH_PROFILE_RELATION_INCONSISTENT";
const LOWER_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SUBJECT_A = "00000000-0000-4000-8000-0000000000a1";
const REF_A = "00000000-0000-4000-8000-0000000000b1";
/** Poll limit for the barrier: well below lock_timeout (1000 ms), so a blocked backend is not yet retried. */
const BARRIER_MS = 700;

let admin: Client;
let ca: string;
let runtime: ReturnType<typeof createDatabase>;
let repo: ReturnType<typeof createCurrentProfileRepository>;
let events: Record<string, unknown>[] = [];
let subjectCounter = 0;
/** A subject of its own per test, so a test never depends on another test's rows. */
const nextSubject = (): string => {
  subjectCounter += 1;
  return `00000000-0000-4000-8000-${(0x1d0000 + subjectCounter).toString(16).padStart(12, "0")}`;
};
const dedupeOf = (subject: string, epoch: number) =>
  `r150:${REASON}:auth_subject:${subject}:epoch-${epoch}`;

function runtimeUrl(): URL {
  const target = new URL(url as string);
  target.username = "app_api_runtime";
  target.password = "";
  target.search = "";
  return target;
}

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  await installSyntheticDirectory(admin);
  ca = await readFile(caPath as string, "utf8");
  runtime = createDatabase({
    connectionString: runtimeUrl().href,
    environment: "test",
    service: "api",
    ca,
    logger: { log: (event) => events.push(event as unknown as Record<string, unknown>) },
  });
  repo = createCurrentProfileRepository(runtime.pool);
});
afterAll(async () => {
  await runtime?.close();
  await admin?.end();
});

/** The runtime role over verified TLS with the options of createDatabase, and `max` connections. */
function runtimePool(max: number): Pool {
  const target = runtimeUrl();
  const pool = new Pool({
    connectionString: target.href,
    max,
    min: 0,
    connectionTimeoutMillis: 2000,
    idleTimeoutMillis: 30000,
    ssl: { rejectUnauthorized: true, servername: target.hostname, checkServerIdentity, ca },
    application_name: "r39x/test/api",
    options:
      "-c timezone=UTC -c statement_timeout=5000 -c lock_timeout=1000 -c idle_in_transaction_session_timeout=8000",
  });
  pool.on("error", () => undefined);
  return pool;
}

/** One Profile of another person (the "other rows must not change" witness) and no Cases, no Roles. */
async function resetRows(): Promise<void> {
  events = [];
  await admin.query("DELETE FROM app.consistency_review_cases");
  await admin.query("DELETE FROM app.role_assignments");
  await admin.query("DELETE FROM app.business_profiles");
  await admin.query(
    `INSERT INTO app.business_profiles(public_ref, auth_subject, display_name, created_at, updated_at)
     VALUES ($1, $2, 'other-synthetic', '2026-01-01 00:00:00+00', '2026-01-02 03:04:05.678912+00')`,
    [REF_A, SUBJECT_A],
  );
}
const profileSnapshot = async () =>
  (await admin.query("SELECT to_jsonb(p) AS j FROM app.business_profiles p ORDER BY id")).rows.map(
    (row) => row.j as Record<string, unknown>,
  );
const roleSnapshot = async () =>
  (await admin.query("SELECT to_jsonb(r) AS j FROM app.role_assignments r ORDER BY id")).rows.map(
    (row) => row.j as Record<string, unknown>,
  );
const profilesOf = async (subject: string) =>
  (
    await admin.query("SELECT public_ref FROM app.business_profiles WHERE auth_subject = $1", [
      subject,
    ])
  ).rows;
const caseRows = async () =>
  (
    await admin.query(
      "SELECT to_jsonb(c) - 'id' - 'opened_at' AS j FROM app.consistency_review_cases c ORDER BY id",
    )
  ).rows.map((row) => row.j as Record<string, unknown>);
const auditCount = async (): Promise<number> =>
  (await admin.query("SELECT count(*)::int AS n FROM app.audit_events")).rows[0].n;
const caseCount = async (): Promise<number> =>
  (await admin.query("SELECT count(*)::int AS n FROM app.consistency_review_cases")).rows[0].n;
const NO_TARGETS = {
  order_id: null,
  checkout_attempt_id: null,
  payment_binding_id: null,
  refund_record_id: null,
  karaoke_slot_id: null,
  karaoke_hold_id: null,
  karaoke_reservation_id: null,
  entry_ticket_id: null,
  karaoke_ticket_id: null,
  goods_order_item_id: null,
};
async function insertCase(subject: string, epoch: number, resolved: boolean): Promise<string> {
  return (
    await admin.query(
      `INSERT INTO app.consistency_review_cases(dedupe_key, reason_code, auth_subject, resolved_at, resolution_note)
       VALUES ($1, $2, $3, CASE WHEN $4::boolean THEN now() END, CASE WHEN $4::boolean THEN 'synthetic' END)
       RETURNING public_ref::text AS public_ref`,
      [dedupeOf(subject, epoch), REASON, subject, resolved],
    )
  ).rows[0].public_ref as string;
}
const eventsNamed = (name: string) => events.filter((event) => event.event_name === name);

async function withFaults<T>(
  faults: Promise<InstalledProfileFault>[],
  run: (installed: InstalledProfileFault[]) => Promise<T>,
): Promise<T> {
  const installed = await Promise.all(faults);
  try {
    return await run(installed);
  } finally {
    for (const fault of installed) await fault.remove();
  }
}

describe("TC-REL-AUTH-009-001 a reselect that finds no row opens one Case in the same transaction and never re-creates the Profile (REL-AUTH-009, REL-AUTH-005, DB-AUTH-003, REL-REC-008, REL-REC-016, DB-XFN-004, SPEC-150 §66 Acceptance 53)", () => {
  it("returns review_required (opened) after commit: one Case with the REL-REC-016 key and no other row changed; a repeat is existing with the same caseRef; the INSERT ran once per call", async () => {
    await resetRows();
    const subject = nextSubject();
    const profilesBefore = await profileSnapshot();
    const rolesBefore = await roleSnapshot();
    const auditBefore = await auditCount();
    await withFaults([installProfileInsertSuppression(admin, subject)], async ([suppression]) => {
      const first = await repo.provisionCurrentBusinessProfile(subject);
      expect(first).toMatchObject({
        status: "review_required",
        review: { status: "opened", resolved: false, epoch: 1 },
      });
      if (first.status !== "review_required") return;
      expect(first.review.caseRef).toMatch(LOWER_UUID);
      // The Profile INSERT was attempted once, not a second time after the empty observation (REL-AUTH-005).
      expect(await suppression?.raised()).toBe(1);

      expect(await caseRows()).toEqual([
        {
          public_ref: first.review.caseRef,
          dedupe_key: dedupeOf(subject, 1),
          reason_code: REASON,
          ...NO_TARGETS,
          auth_subject: subject,
          details: {},
          resolved_at: null,
          resolution_note: null,
        },
      ]);
      expect(await profilesOf(subject)).toEqual([]);
      expect(await profileSnapshot()).toEqual(profilesBefore);
      expect(await roleSnapshot()).toEqual(rolesBefore);
      // Neither the Auth Subject nor the dedupe key is part of the result (DB-XFN-004).
      const text = JSON.stringify(first);
      expect(text).not.toContain(subject);
      expect(text).not.toContain("r150:");
      expect(Object.keys(first.review).sort()).toEqual(["caseRef", "epoch", "resolved", "status"]);

      const second = await repo.provisionCurrentBusinessProfile(subject);
      expect(second).toEqual({
        status: "review_required",
        review: {
          status: "existing",
          caseRef: first.review.caseRef,
          resolved: false,
          epoch: 1,
        },
      });
      expect(await suppression?.raised()).toBe(2);
      expect(await caseCount()).toBe(1);
      expect(await profileSnapshot()).toEqual(profilesBefore);
      // Opening a Case, and converging on it, writes no Audit Event: the count is unchanged by both calls.
      expect(await auditCount()).toBe(auditBefore);
    });
  });

  it("an unresolved Case does not block a later provision that can INSERT: created (201), the Case stays unresolved (REL-AUTH-009)", async () => {
    await resetRows();
    const subject = nextSubject();
    const opened = await withFaults(
      [installProfileInsertSuppression(admin, subject)],
      async () => await repo.provisionCurrentBusinessProfile(subject),
    );
    expect(opened.status).toBe("review_required");
    const casesBefore = await caseRows();
    expect(casesBefore).toHaveLength(1);

    const created = await repo.provisionCurrentBusinessProfile(subject);
    expect(created.status).toBe("created");
    expect(await profilesOf(subject)).toHaveLength(1);
    expect(await caseRows()).toEqual(casesBefore);
    // From now on the row exists: existing (200), and the Case table is neither read into the result nor written.
    const again = await repo.provisionCurrentBusinessProfile(subject);
    expect(again.status).toBe("existing");
    if (created.status === "created" && again.status === "existing")
      expect(again.profile).toEqual(created.profile);
    expect(await caseRows()).toEqual(casesBefore);
  });
});

describe("TC-REL-AUTH-009-002 retry and failure of the Case opening (REL-AUTH-009, REL-DB-001, REL-DB-002, DEV-DB-007, FP.DB.INSIDE_STATEMENT)", () => {
  it("(1) a Case INSERT that fails with P0001 is thrown, not unavailable: no Case, no Profile, nothing else changes, and the failing statement was reached once", async () => {
    await resetRows();
    const subject = nextSubject();
    const profilesBefore = await profileSnapshot();
    await withFaults(
      [
        installProfileInsertSuppression(admin, subject),
        installCaseInsertFault(admin, { sqlstate: "P0001", times: Infinity }),
      ],
      async ([, caseFault]) => {
        await expect(repo.provisionCurrentBusinessProfile(subject)).rejects.toMatchObject({
          code: "P0001",
        });
        expect(await caseFault?.raised()).toBe(1);
      },
    );
    expect(await caseCount()).toBe(0);
    expect(await profilesOf(subject)).toEqual([]);
    expect(await profileSnapshot()).toEqual(profilesBefore);
    expect(eventsNamed("db.transaction.retry_scheduled")).toEqual([]);
  });

  it("(2) the first attempt observes no row and its Case INSERT fails with 40001: the transaction is evaluated again, the INSERT now succeeds (created) and no Case is committed", async () => {
    await resetRows();
    const subject = nextSubject();
    await withFaults(
      [
        installProfileInsertSuppression(admin, subject, { once: true }),
        installCaseInsertFault(admin, { sqlstate: "40001", times: 1 }),
      ],
      async ([suppression, caseFault]) => {
        const result = await repo.provisionCurrentBusinessProfile(subject);
        expect(result.status).toBe("created");
        expect(await suppression?.raised()).toBe(1);
        expect(await caseFault?.raised()).toBe(1);
      },
    );
    expect(await profilesOf(subject)).toHaveLength(1);
    expect(await caseCount()).toBe(0);
    const retries = eventsNamed("db.transaction.retry_scheduled");
    expect(retries).toHaveLength(1);
    expect(retries[0]).toMatchObject({
      sqlstate: "40001",
      query_name: "profile.provision_current",
    });
  });

  it("(3) no row on every attempt and a 40001 once: the retry opens the Case, which is committed exactly once (review_required, opened)", async () => {
    await resetRows();
    const subject = nextSubject();
    await withFaults(
      [
        installProfileInsertSuppression(admin, subject),
        installCaseInsertFault(admin, { sqlstate: "40001", times: 1 }),
      ],
      async ([suppression, caseFault]) => {
        const result = await repo.provisionCurrentBusinessProfile(subject);
        expect(result).toMatchObject({
          status: "review_required",
          review: { status: "opened", resolved: false },
        });
        // One INSERT per attempt: the failed attempt and its retry (REL-AUTH-005).
        expect(await suppression?.raised()).toBe(2);
        expect(await caseFault?.raised()).toBe(1);
      },
    );
    expect(await caseCount()).toBe(1);
    expect((await caseRows())[0]?.dedupe_key).toBe(dedupeOf(subject, 1));
    expect(await profilesOf(subject)).toEqual([]);
    expect(eventsNamed("db.transaction.retry_scheduled")).toHaveLength(1);
  });

  it("(4) a 40001 on every attempt exhausts the retry budget: unavailable (503), no Case, no Profile, reliability.retry.exhausted logged", async () => {
    await resetRows();
    const subject = nextSubject();
    const profilesBefore = await profileSnapshot();
    await withFaults(
      [
        installProfileInsertSuppression(admin, subject),
        installCaseInsertFault(admin, { sqlstate: "40001", times: Infinity }),
      ],
      async ([, caseFault]) => {
        expect(await repo.provisionCurrentBusinessProfile(subject)).toEqual({
          status: "unavailable",
        });
        expect(await caseFault?.raised()).toBeGreaterThanOrEqual(2);
      },
    );
    expect(await caseCount()).toBe(0);
    expect(await profilesOf(subject)).toEqual([]);
    expect(await profileSnapshot()).toEqual(profilesBefore);
    expect(eventsNamed("reliability.retry.exhausted").length).toBeGreaterThanOrEqual(1);
  }, 30000);
});

describe("TC-REL-AUTH-009-003 N concurrent provisions of one incident converge on one Case (REL-AUTH-009, REL-REC-016, DB-XFN-002, TST-CON-001..003)", () => {
  async function blockedRuntimeBackends(): Promise<number> {
    return (
      await admin.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND usename = 'app_api_runtime'
            AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`,
      )
    ).rows[0].n;
  }
  async function untilBlocked(expected: number): Promise<void> {
    const giveUp = performance.now() + BARRIER_MS;
    while (performance.now() < giveUp) {
      if ((await blockedRuntimeBackends()) >= expected) return;
      await delay(5);
    }
    throw new Error(
      `barrier not reached: ${await blockedRuntimeBackends()} of ${expected} backends blocked on the Case key`,
    );
  }

  type Outcome =
    | { settled: "value"; value: Awaited<ReturnType<typeof repo.provisionCurrentBusinessProfile>> }
    | { settled: "error"; message: string; code?: unknown };

  async function race(n: number, release: "ROLLBACK" | "COMMIT") {
    await resetRows();
    const subject = nextSubject();
    const pool = runtimePool(n + 1);
    const holder = new Client({ connectionString: url });
    const profilesBefore = await profileSnapshot();
    const auditBefore = await auditCount();
    try {
      // Warm every connection first so no provision waits for a TLS handshake inside the race window.
      const warm = await Promise.all(Array.from({ length: n }, () => pool.connect()));
      for (const client of warm) client.release();
      const concurrent = createCurrentProfileRepository(pool);
      return await withFaults([installProfileInsertSuppression(admin, subject)], async () => {
        await holder.connect();
        await holder.query("BEGIN");
        const holderRef = (
          await holder.query(
            `INSERT INTO app.consistency_review_cases(dedupe_key, reason_code, auth_subject)
             VALUES ($1, $2, $3) RETURNING public_ref::text AS public_ref`,
            [dedupeOf(subject, 1), REASON, subject],
          )
        ).rows[0].public_ref as string;
        const calls: Promise<Outcome>[] = Array.from({ length: n }, () =>
          concurrent.provisionCurrentBusinessProfile(subject).then(
            (value): Outcome => ({ settled: "value", value }),
            (error: { message?: string; code?: unknown }): Outcome => ({
              settled: "error",
              message: String(error?.message),
              code: error?.code,
            }),
          ),
        );
        await untilBlocked(n);
        await holder.query(release);
        const outcomes = await Promise.all(calls);
        return { subject, holderRef, outcomes, profilesBefore, auditBefore };
      });
    } finally {
      await holder.end().catch(() => undefined);
      await pool.end();
    }
  }

  const reviews = (outcomes: Outcome[]) =>
    outcomes.flatMap((o) =>
      o.settled === "value" && o.value.status === "review_required" ? [o.value.review] : [],
    );

  for (const n of [2, 20])
    describe(`${n} concurrent provisions`, () => {
      it("the holder of the Case key commits: every call is existing on the holder's Case; one Case, no Profile, no error", async () => {
        const r = await race(n, "COMMIT");
        expect(r.outcomes.filter((o) => o.settled === "error")).toEqual([]);
        expect(reviews(r.outcomes)).toHaveLength(n);
        for (const review of reviews(r.outcomes))
          expect(review).toEqual({
            status: "existing",
            caseRef: r.holderRef,
            resolved: false,
            epoch: 1,
          });
        expect(await caseCount()).toBe(1);
        expect(await auditCount()).toBe(r.auditBefore);
        expect((await caseRows())[0]?.public_ref).toBe(r.holderRef);
        expect(await profilesOf(r.subject)).toEqual([]);
        expect(await profileSnapshot()).toEqual(r.profilesBefore);
      }, 30000);

      it("the holder rolls back: exactly one call opens the Case, the rest are existing on it; one Case, no Profile, no error", async () => {
        const r = await race(n, "ROLLBACK");
        expect(r.outcomes.filter((o) => o.settled === "error")).toEqual([]);
        const found = reviews(r.outcomes);
        expect(found).toHaveLength(n);
        expect(found.filter((review) => review.status === "opened")).toHaveLength(1);
        expect(found.filter((review) => review.status === "existing")).toHaveLength(n - 1);
        expect(new Set(found.map((review) => review.caseRef)).size).toBe(1);
        for (const review of found) expect(review.epoch).toBe(1);
        const rows = await caseRows();
        expect(rows).toHaveLength(1);
        expect(rows[0]?.public_ref).toBe(found[0]?.caseRef);
        // The rolled-back holder's Case was never visible: its reference is not the opener's.
        expect(rows[0]?.public_ref).not.toBe(r.holderRef);
        expect(rows[0]?.dedupe_key).toBe(dedupeOf(r.subject, 1));
        expect(await auditCount()).toBe(r.auditBefore);
        expect(await profilesOf(r.subject)).toEqual([]);
        expect(await profileSnapshot()).toEqual(r.profilesBefore);
      }, 30000);
    });
});

describe("TC-REL-REC-016-002 the epoch is the number of resolved Cases of the incident plus one, counted in the observation statement (REL-REC-016, REL-REC-013, REL-REC-009, REL-AUTH-009)", () => {
  it("(1) a resolved epoch-1 Case: the recurrence is a new Case of epoch-2 (opened, another caseRef)", async () => {
    await resetRows();
    const subject = nextSubject();
    const first = await insertCase(subject, 1, true);
    await withFaults([installProfileInsertSuppression(admin, subject)], async () => {
      const result = await repo.provisionCurrentBusinessProfile(subject);
      expect(result).toMatchObject({
        status: "review_required",
        review: { status: "opened", resolved: false, epoch: 2 },
      });
      if (result.status === "review_required") expect(result.review.caseRef).not.toBe(first);
    });
    expect((await caseRows()).map((row) => row.dedupe_key)).toEqual([
      dedupeOf(subject, 1),
      dedupeOf(subject, 2),
    ]);
  });

  it("(2) two resolved Cases: the next incident is epoch-3", async () => {
    await resetRows();
    const subject = nextSubject();
    await insertCase(subject, 1, true);
    await insertCase(subject, 2, true);
    await withFaults([installProfileInsertSuppression(admin, subject)], async () => {
      expect(await repo.provisionCurrentBusinessProfile(subject)).toMatchObject({
        status: "review_required",
        review: { status: "opened", epoch: 3 },
      });
    });
    expect((await caseRows()).map((row) => row.dedupe_key)).toEqual([
      dedupeOf(subject, 1),
      dedupeOf(subject, 2),
      dedupeOf(subject, 3),
    ]);
  });

  it("(3) a resolved epoch-1 and an unresolved epoch-2: the provision converges on epoch-2 (existing, unresolved) and opens nothing", async () => {
    await resetRows();
    const subject = nextSubject();
    await insertCase(subject, 1, true);
    const second = await insertCase(subject, 2, false);
    await withFaults([installProfileInsertSuppression(admin, subject)], async () => {
      expect(await repo.provisionCurrentBusinessProfile(subject)).toEqual({
        status: "review_required",
        review: { status: "existing", caseRef: second, resolved: false, epoch: 2 },
      });
    });
    expect(await caseCount()).toBe(2);
  });

  it("(4) the resolved Cases of another Auth Subject are not counted: this subject opens epoch-1", async () => {
    await resetRows();
    const subject = nextSubject();
    const other = nextSubject();
    await insertCase(other, 1, true);
    await insertCase(other, 2, true);
    await withFaults([installProfileInsertSuppression(admin, subject)], async () => {
      expect(await repo.provisionCurrentBusinessProfile(subject)).toMatchObject({
        status: "review_required",
        review: { status: "opened", epoch: 1 },
      });
    });
    expect(
      (await caseRows())
        .map((row) => row.dedupe_key)
        .filter((key) => String(key).includes(subject)),
    ).toEqual([dedupeOf(subject, 1)]);
    expect(await caseCount()).toBe(3);
  });

  it("(5) a resolve that races the observation: with the resolve UPDATE uncommitted, the provision still converges on the epoch-1 Case and no epoch-2 Case appears (whether the INSERT waits for the UPDATE is PostgreSQL's)", async () => {
    await resetRows();
    const subject = nextSubject();
    const first = await insertCase(subject, 1, false);
    const auditBefore = await auditCount();
    const resolver = new Client({ connectionString: url });
    await resolver.connect();
    try {
      await withFaults(
        [installProfileInsertSuppression(admin, subject), installCaseInsertCounter(admin)],
        async ([, counter]) => {
          await resolver.query("BEGIN");
          await resolver.query(
            "UPDATE app.consistency_review_cases SET resolved_at = now(), resolution_note = 'synthetic' WHERE public_ref = $1",
            [first],
          );
          const call = repo.provisionCurrentBusinessProfile(subject);
          // Barrier: the observation statement has finished (it reads past the uncommitted UPDATE) and the Case INSERT
          // has begun (the counting trigger fired). The INSERT may be waiting for the UPDATE or may be done; the COMMIT
          // comes only now, whichever it is. A failed call also ends the wait, so a broken call fails here, not by timeout.
          // If the INSERT waits for the UPDATE, the COMMIT must come within the repository's lock_timeout (1000 ms,
          // packages/reliability/src/index.ts): past it the INSERT fails with 55P03 and transaction() re-evaluates after
          // the resolve, which would open epoch-2. The asserts below make that case fail by its cause (a retry and a
          // second INSERT). The 15 s limit only detects an INSERT that never begins.
          let settled = false;
          void call.then(
            () => {
              settled = true;
            },
            () => {
              settled = true;
            },
          );
          const deadline = Date.now() + 15000;
          while ((await counter?.raised()) === 0 && !settled) {
            if (Date.now() > deadline) throw new Error("the Case INSERT did not begin within 15 s");
            await delay(10);
          }
          await resolver.query("COMMIT");
          const result = await call;
          expect(result).toMatchObject({
            status: "review_required",
            review: { status: "existing", caseRef: first, epoch: 1 },
          });
          expect(await counter?.raised()).toBe(1);
          expect(eventsNamed("db.transaction.retry_scheduled")).toEqual([]);
        },
      );
    } finally {
      await resolver.query("ROLLBACK").catch(() => undefined);
      await resolver.end();
    }
    expect((await caseRows()).map((row) => row.dedupe_key)).toEqual([dedupeOf(subject, 1)]);
    expect(await profilesOf(subject)).toEqual([]);
    expect(await auditCount()).toBe(auditBefore);
  }, 30000);
});

describe("TC-REL-AUTH-009-006 with a Profile the observation does not read the Case table (DB-XFN-004, REL-REC-016, REL-AUTH-009, DB-AUTH-003)", () => {
  type PlanNode = {
    "Node Type": string;
    "Relation Name"?: string;
    "Actual Loops"?: number;
    Plans?: PlanNode[];
  };
  const nodesOf = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodesOf)];

  /**
   * The observation statement the repository really sends (recorded from the wire of a runtime pool, not typed by
   * hand), with the values bound to it, for a call whose INSERT returns no row because the Profile exists or is
   * suppressed.
   */
  async function recordedObservation(subject: string) {
    const pool = runtimePool(1);
    const sent: { text: string; values: unknown[] }[] = [];
    pool.on("connect", (client) => {
      const original = client.query.bind(client) as (...args: unknown[]) => unknown;
      (client as unknown as { query: (...args: unknown[]) => unknown }).query = (...args) => {
        const query = args[0] as string | { text: string };
        const text = typeof query === "string" ? query : query.text;
        if (/\bunion all\b/i.test(text)) sent.push({ text, values: (args[1] as unknown[]) ?? [] });
        return original(...args);
      };
    });
    try {
      const result =
        await createCurrentProfileRepository(pool).provisionCurrentBusinessProfile(subject);
      return { sent, result };
    } finally {
      await pool.end();
    }
  }

  async function planOf(statement: { text: string; values: unknown[] }): Promise<PlanNode> {
    const explained = await admin.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${statement.text}`, [
      ...statement.values,
    ]);
    return (explained.rows[0]["QUERY PLAN"] as { Plan: PlanNode }[])[0]?.Plan as PlanNode;
  }

  it("the statement is sent once; with a Profile every node over consistency_review_cases is never executed (Actual Loops 0), the Profile table is scanned", async () => {
    await resetRows();
    const subject = nextSubject();
    await admin.query("INSERT INTO app.business_profiles(auth_subject) VALUES ($1)", [subject]);
    // A Case of the same subject exists, so a plan that did read the table could not be mistaken for an empty one.
    await insertCase(subject, 1, true);
    const { sent, result } = await recordedObservation(subject);
    expect(result.status).toBe("existing");
    expect(sent).toHaveLength(1);
    const statement = sent[0] as { text: string; values: unknown[] };
    expect(statement.values).toEqual([subject, REASON, subject, subject]);

    const nodes = nodesOf(await planOf(statement));
    const caseNodes = nodes.filter((node) => node["Relation Name"] === "consistency_review_cases");
    // Not vacuous: the plan does contain the Case table, and the Profile table was really read.
    expect(caseNodes.length).toBeGreaterThan(0);
    for (const node of caseNodes)
      expect(node["Actual Loops"], `${node["Node Type"]} over the Case table`).toBe(0);
    const profileNodes = nodes.filter((node) => node["Relation Name"] === "business_profiles");
    expect(profileNodes.some((node) => (node["Actual Loops"] ?? 0) >= 1)).toBe(true);
  });

  it("the same statement for a subject without a Profile does read the Case table (the assertion above can fail)", async () => {
    await resetRows();
    const subject = nextSubject();
    await insertCase(subject, 1, true);
    const { sent, result } = await withFaults(
      [installProfileInsertSuppression(admin, subject)],
      async () => await recordedObservation(subject),
    );
    expect(result.status).toBe("review_required");
    expect(sent).toHaveLength(1);
    const nodes = nodesOf(await planOf(sent[0] as { text: string; values: unknown[] }));
    const caseNodes = nodes.filter((node) => node["Relation Name"] === "consistency_review_cases");
    expect(caseNodes.some((node) => (node["Actual Loops"] ?? 0) >= 1)).toBe(true);
  });
});
