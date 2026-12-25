// PR-L1-3b C1 (G10 concurrency, real PostgreSQL 17): parallel Checkout Attempt creation and Payment Binding converge on
// one Attempt and one active Binding, and every operation takes the Order row lock before the Attempt row lock without a
// deadlock (TC-CON-CHECKOUT-001 of SPEC-170 §62, TST-CON-001..003, DEV-TST-006, PAY-CHK-008, PAY-CHK-011, PAY-IDM-001,
// PAY-IDM-002, DB-PAY-001, DB-PAY-003, REL-PAY-006, SPEC-100 §47-§48, SPEC-110 §29). Plan:
// ref/planning/20261204-l1-3b-checkout-attempt-repo.md (Test plan, PR-L1-3b concurrency); shaped like
// l1-2c-entry-purchase-concurrency.test.ts.
//
// The race window is made by a barrier, not by a sleep: a setup session holds a row lock, the calls start together, and
// the test waits until PostgreSQL itself reports that the expected number of app_api_runtime backends are blocked
// (pg_stat_activity wait_event_type = 'Lock') before it releases the holder. The verdict is the counts and the final
// database state only, never which request wins. Each case has its own Order and its own Pool (sized for the case and
// warmed first, so no TLS handshake falls into the window); the runtime options are those of createDatabase (lock_timeout
// 1000 ms, connectionTimeoutMillis 2000 ms). The runner retry is 0 and a call that ends `unavailable` or throws is a
// failure of the case. TST-CON-003: no Provider is called at this layer (the repository has no Stripe port, so the
// Provider call count is 0 and not applicable) and no audit event is written. Needs TEST_DATABASE_URL and
// TEST_DATABASE_CA and fails (does not skip) without them. Written before the implementation: until
// packages/db/src/transactions/checkout-attempt.ts exists, every case fails because the factory is missing.
import { readFile } from "node:fs/promises";
import type { LogEvent } from "@off-r39x/observability";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type BindCheckoutInput,
  type CheckoutAttemptPrepare,
  type CheckoutBind,
  createCheckoutAttemptRepository,
} from "../../packages/db/src/index.ts";
import { observeDatabase } from "../../packages/db/src/observability.ts";
import {
  auditEventCount,
  bindInput,
  type CheckoutRepository,
  checkoutIdempotency,
  checkoutState,
  expectStatus,
  type PreparedOrder,
  readAttempts,
  readBindings,
  readOrder,
  recordsOf,
  seedPreparedOrder,
  sessionFor,
  startAttempt,
} from "../harness/db/checkout-attempt-fixtures.ts";
import {
  hex,
  runtimePool,
  type Settled,
  settle,
  untilBlocked,
  warmPool,
} from "../harness/db/entry-purchase-fixtures.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

let admin: Client;
let ca: string;
let seedPool: Pool;

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  await installSyntheticDirectory(admin);
  ca = await readFile(caPath as string, "utf8");
  seedPool = runtimePool(url as string, ca, 2);
});
afterAll(async () => {
  await seedPool?.end();
  await admin?.end();
});

const first = <T>(list: readonly T[], index = 0): T => {
  const value = list[index];
  if (value === undefined) throw new Error("fixture missing");
  return value;
};

const lockOrder = "SELECT id FROM app.orders WHERE id = $1::bigint FOR UPDATE";
const lockAttempt = "SELECT id FROM app.checkout_attempts WHERE public_ref = $1::uuid FOR UPDATE";

type Race<T> = {
  outcomes: Settled<T>[];
  deadlockRetries: number;
  retries: number;
  auditBefore: number;
  auditAfter: number;
};

/**
 * Starts every call together while `holderSql` is locked by a setup session, waits until `blockedExpected` runtime
 * backends are blocked on a lock, then commits the holder.
 */
async function race<T>(options: {
  poolMax: number;
  holderSql: string;
  holderValues: unknown[];
  blockedExpected: number;
  calls: ((repo: CheckoutRepository) => Promise<T>)[];
}): Promise<Race<T>> {
  const pool = runtimePool(url as string, ca, options.poolMax);
  const events: LogEvent[] = [];
  observeDatabase(pool, { log: (event) => events.push(event) });
  const holder = new Client({ connectionString: url });
  let pending: Promise<Settled<T>>[] = [];
  await holder.connect();
  try {
    await warmPool(pool, options.poolMax);
    const repo = createCheckoutAttemptRepository(pool);
    const auditBefore = await auditEventCount(admin);
    await holder.query("BEGIN");
    await holder.query(options.holderSql, options.holderValues);
    pending = options.calls.map((call) => settle(call(repo)));
    await untilBlocked(admin, options.blockedExpected);
    await holder.query("COMMIT");
    const outcomes = await Promise.all(pending);
    const retried = events.filter((event) => event.event_name === "db.transaction.retry_scheduled");
    return {
      outcomes,
      auditBefore,
      auditAfter: await auditEventCount(admin),
      retries: retried.length,
      deadlockRetries: retried.filter(
        (event) => (event as { sqlstate?: string }).sqlstate === "40P01",
      ).length,
    };
  } finally {
    await holder.query("ROLLBACK").catch(() => undefined);
    await Promise.all(pending);
    await holder.end().catch(() => undefined);
    await pool.end();
  }
}

const valuesOf = <T>(race: Race<T>): T[] =>
  race.outcomes.flatMap((outcome) => (outcome.settled === "value" ? [outcome.value] : []));
const errorsOf = <T>(race: Race<T>) =>
  race.outcomes.filter((outcome) => outcome.settled === "error");

/** TST-CON-003 bookkeeping: no audit event, no deadlock retry, no lock-timeout retry (the barrier is far below lock_timeout). */
function expectQuiet<T>(result: Race<T>): void {
  expect(errorsOf(result), "no call threw").toEqual([]);
  expect(result.auditAfter, "no audit event is written").toBe(result.auditBefore);
  expect(result.deadlockRetries, "no 40P01").toBe(0);
  expect(result.retries, "no retry at all").toBe(0);
}

// ---- TC-CON-001-022 -----------------------------------------------------------------------------------

describe("TC-CON-001-022 ten parallel starts on one PREPARED Order create one Attempt, and everyone sees the same one (SPEC-170 §62 CHECKOUT-001, PAY-IDM-001, PAY-IDM-002, PAY-CHK-008, DB-PAY-001, REL-PAY-003, plan D-1, Q8)", () => {
  it("TC-CON-001-022 one start (created) and nine in_progress; one Attempt row with the key the start returned; no Binding; the Order stays PREPARED", async () => {
    const o = await seedPreparedOrder(admin, seedPool);
    const result = await race({
      poolMax: 11,
      holderSql: lockOrder,
      holderValues: [o.orderId],
      blockedExpected: 10,
      calls: Array.from(
        { length: 10 },
        () => (repo) =>
          repo.prepareCheckoutAttempt({ orderRef: o.orderRef, principalProfileRef: o.profile.ref }),
      ),
    });
    expectQuiet(result);
    const values = valuesOf(result);
    expect(values).toHaveLength(10);
    const starts = values.filter((value) => value.status === "start");
    expect(starts).toHaveLength(1);
    expect(expectStatus(first(starts), "start").mode).toBe("created");
    const attempts = await readAttempts(admin, o.orderId);
    expect(attempts).toHaveLength(1);
    const attempt = first(attempts);
    expect(attempt).toMatchObject({ attemptNo: 1, result: "PENDING" });
    expect(expectStatus(first(starts), "start").request.idempotencyKey).toBe(attempt.key);
    expect(expectStatus(first(starts), "start").attemptRef).toBe(attempt.ref);
    const others = values.filter((value) => value.status !== "start");
    expect(others).toEqual(
      Array.from({ length: 9 }, () => ({ status: "in_progress", attemptRef: attempt.ref })),
    );
    expect(await readBindings(admin, o.orderId)).toEqual([]);
    expect((await readOrder(admin, o.orderRef)).state).toBe("PREPARED");
  }, 30000);

  it("TC-CON-001-022 ten starts that carry the same API-CHK-001 key and request: one start, one record, one Attempt; the other nine replay into the current state", async () => {
    const o = await seedPreparedOrder(admin, seedPool);
    const idempotency = checkoutIdempotency("race-same-key");
    const result = await race({
      poolMax: 11,
      holderSql: lockOrder,
      holderValues: [o.orderId],
      blockedExpected: 10,
      calls: Array.from(
        { length: 10 },
        () => (repo) =>
          repo.prepareCheckoutAttempt({
            orderRef: o.orderRef,
            principalProfileRef: o.profile.ref,
            idempotency,
          }),
      ),
    });
    expectQuiet(result);
    const values = valuesOf(result);
    expect(values.filter((value) => value.status === "start")).toHaveLength(1);
    expect(values.filter((value) => value.status === "in_progress")).toHaveLength(9);
    const attempts = await readAttempts(admin, o.orderId);
    expect(attempts).toHaveLength(1);
    expect(await recordsOf(admin, o.profile.id)).toEqual([
      { operationId: "API-CHK-001", type: "ORDER", refs: [o.orderRef] },
    ]);
  }, 30000);

  // SPEC-170 §32 and §62 (TC-CON-CHECKOUT-001): requests that carry other API-CHK-001 keys race too. Each claim comes before
  // the Order lock (DB-IDM-002), so all ten wait on the Order row; SPEC-110 §29 step 4 and API-IDM-004: only the call that
  // created the Attempt keeps its record, the other nine give theirs back (the savepoint) and answer in_progress.
  it("TC-CON-001-022 ten starts with ten different keys and request digests: one start (created) that keeps its record, nine in_progress with no record; one Attempt, one new Stripe key, the Order PREPARED, no Binding", async () => {
    const o = await seedPreparedOrder(admin, seedPool);
    const labels = Array.from({ length: 10 }, (_, index) => `race-other-key-${index}`);
    const result = await race({
      poolMax: 11,
      holderSql: lockOrder,
      holderValues: [o.orderId],
      blockedExpected: 10,
      calls: labels.map(
        (label) => (repo: CheckoutRepository) =>
          repo.prepareCheckoutAttempt({
            orderRef: o.orderRef,
            principalProfileRef: o.profile.ref,
            idempotency: checkoutIdempotency(label),
          }),
      ),
    });
    expectQuiet(result);
    const values = valuesOf(result);
    expect(values).toHaveLength(10);
    const starts = values.filter((value) => value.status === "start");
    expect(starts).toHaveLength(1);
    const winner = expectStatus(first(starts), "start");
    expect(winner.mode).toBe("created");
    expect(winner.recordWritten).toBe(true);
    const attempts = await readAttempts(admin, o.orderId);
    expect(attempts).toHaveLength(1);
    const attempt = first(attempts);
    expect(attempt).toMatchObject({ attemptNo: 1, result: "PENDING", ref: winner.attemptRef });
    expect(winner.request.idempotencyKey).toBe(attempt.key);
    expect(
      values.filter((value) => value.status !== "start"),
      "nine in_progress, none of them wrote a record",
    ).toEqual(
      Array.from({ length: 9 }, () => ({
        status: "in_progress",
        attemptRef: attempt.ref,
        recordWritten: false,
      })),
    );
    // Exactly one API-CHK-001 record exists, and its key is the winner's (the other nine were taken back).
    expect(await recordsOf(admin, o.profile.id)).toEqual([
      { operationId: "API-CHK-001", type: "ORDER", refs: [o.orderRef] },
    ]);
    const stored = (
      await admin.query(
        `SELECT encode(key_digest, 'hex') AS key FROM app.idempotency_records
          WHERE principal_profile_id = $1::bigint AND operation_id = 'API-CHK-001'`,
        [o.profile.id],
      )
    ).rows.map((row) => row.key as string);
    const winnerIndex = result.outcomes.findIndex(
      (outcome) => outcome.settled === "value" && outcome.value.status === "start",
    );
    expect(winnerIndex).toBeGreaterThanOrEqual(0);
    expect(stored).toEqual([hex(checkoutIdempotency(labels[winnerIndex] as string).keyDigest)]);
    expect(await readBindings(admin, o.orderId)).toEqual([]);
    expect((await readOrder(admin, o.orderRef)).state).toBe("PREPARED");
  }, 30000);
});

// ---- TC-CON-001-023 -----------------------------------------------------------------------------------

describe("TC-CON-001-023 ten parallel binds on one Attempt leave one active Binding and one AWAITING_PAYMENT transition (SPEC-170 §62 CHECKOUT-001, PAY-CHK-011, PAY-CHK-012, DB-PAY-003, DB-PAY-002, REL-PAY-006, DB-ORD-001)", () => {
  it("TC-CON-001-023 nine calls with one Session ID and one with another: exactly one bound, the others already_bound or SESSION_MISMATCH, one Binding, the Order AWAITING_PAYMENT once, the Attempt SUCCEEDED", async () => {
    const o = await seedPreparedOrder(admin, seedPool);
    const start = await startAttempt(createCheckoutAttemptRepository(seedPool), o);
    const same = await sessionFor(admin, o, start);
    const other = await sessionFor(admin, o, start);
    const orderBefore = await readOrder(admin, o.orderRef);
    const result = await race({
      poolMax: 11,
      holderSql: lockOrder,
      holderValues: [o.orderId],
      blockedExpected: 10,
      calls: [
        ...Array.from(
          { length: 9 },
          () => (repo: CheckoutRepository) =>
            repo.bindCheckoutAndAwaitPayment(bindInput(o, start, same)),
        ),
        (repo) => repo.bindCheckoutAndAwaitPayment(bindInput(o, start, other)),
      ],
    });
    expectQuiet(result);
    const values = valuesOf(result);
    expect(values).toHaveLength(10);
    expect(values.filter((value) => value.status === "bound")).toHaveLength(1);
    for (const value of values.filter((v) => v.status !== "bound")) {
      if (value.status === "already_bound") continue;
      expect(value).toEqual({
        status: "not_bound",
        reason: "SESSION_MISMATCH",
        attemptMarkedUnknown: false,
      });
    }

    const state = await checkoutState(admin, o);
    expect(state.bindings).toHaveLength(1);
    const binding = first(state.bindings);
    expect(binding).toMatchObject({
      active: true,
      attemptRef: start.attemptRef,
      amount: o.total,
      currency: o.currency,
    });
    expect([same.sessionId, other.sessionId]).toContain(binding.sessionId);
    expect(state.order.state).toBe("AWAITING_PAYMENT");
    expect(state.attempts).toHaveLength(1);
    const attempt = first(state.attempts);
    expect(attempt.result).toBe("SUCCEEDED");
    // One transition: the Order, the Attempt's response and the Binding carry one transaction timestamp.
    expect(state.order.updatedAt).not.toBe(orderBefore.updatedAt);
    expect(attempt.responseAt).toBe(state.order.updatedAt);
    expect(binding.boundAt).toBe(state.order.updatedAt);
    const winner = expectStatus(first(values.filter((v) => v.status === "bound")), "bound");
    expect(winner.paymentDeadline).toBe(new Date(binding.deadlineMs).toISOString());
    const activeCount = Number(
      (
        await admin.query(
          "SELECT count(*) AS n FROM app.payment_bindings WHERE order_id = $1::bigint AND is_active",
          [o.orderId],
        )
      ).rows[0].n,
    );
    expect(activeCount).toBe(1);
  }, 30000);
});

// ---- TC-CON-001-024 -----------------------------------------------------------------------------------

describe("TC-CON-001-024 every operation takes the Order row lock before the Attempt row lock (SPEC-100 §47-§48, DB-TXN-001, plan D-1, TST-CON-001)", () => {
  type Context = {
    o: PreparedOrder;
    attemptRef: string;
    session: BindCheckoutInput["session"] | undefined;
  };
  type Scenario = {
    name: string;
    setup: () => Promise<Context>;
    call: (repo: CheckoutRepository, context: Context) => Promise<{ status: string }>;
    needsAttempt: boolean;
    expected: string;
  };
  const withAttempt = async (): Promise<Context> => {
    const o = await seedPreparedOrder(admin, seedPool);
    const start = await startAttempt(createCheckoutAttemptRepository(seedPool), o);
    return { o, attemptRef: start.attemptRef, session: await sessionFor(admin, o, start) };
  };
  const prepareCall = (repo: CheckoutRepository, { o }: Context) =>
    repo.prepareCheckoutAttempt({ orderRef: o.orderRef, principalProfileRef: o.profile.ref });
  const scenarios: Scenario[] = [
    {
      name: "prepare (no Attempt yet)",
      needsAttempt: false,
      expected: "start",
      setup: async () => ({
        o: await seedPreparedOrder(admin, seedPool),
        attemptRef: "",
        session: undefined,
      }),
      call: prepareCall,
    },
    {
      name: "prepare (an Attempt exists)",
      needsAttempt: true,
      expected: "in_progress",
      setup: withAttempt,
      call: prepareCall,
    },
    {
      name: "bind",
      needsAttempt: true,
      expected: "bound",
      setup: withAttempt,
      call: (repo, { o, attemptRef, session }) =>
        repo.bindCheckoutAndAwaitPayment(
          bindInput(o, { attemptRef }, session as BindCheckoutInput["session"]),
        ),
    },
    {
      name: "record",
      needsAttempt: true,
      expected: "recorded",
      setup: withAttempt,
      call: (repo, { o, attemptRef }) =>
        repo.recordCheckoutAttemptResult({
          orderRef: o.orderRef,
          attemptRef,
          result: "FAILED",
          errorCode: "TEMPORARY_FAILURE",
        }),
    },
  ];

  async function waiting(scenario: Scenario, holder: "order" | "attempt") {
    const pool = runtimePool(url as string, ca, 2);
    const holderClient = new Client({ connectionString: url });
    let pending: Promise<Settled<{ status: string }>> | undefined;
    await holderClient.connect();
    try {
      await warmPool(pool, 2);
      const context = await scenario.setup();
      const { o, attemptRef } = context;
      const holderPid = (await holderClient.query("SELECT pg_backend_pid() AS pid")).rows[0]
        .pid as number;
      await holderClient.query("BEGIN");
      if (holder === "order") await holderClient.query(lockOrder, [o.orderId]);
      else await holderClient.query(lockAttempt, [attemptRef]);
      pending = settle(scenario.call(createCheckoutAttemptRepository(pool), context));
      const [pid] = await untilBlocked(admin, 1);
      const held = new Map<string, string[]>();
      for (const row of (
        await admin.query(
          `SELECT c.relname AS rel, l.mode FROM pg_locks l
             JOIN pg_class c ON c.oid = l.relation JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE l.pid = $1 AND l.locktype = 'relation' AND l.granted AND n.nspname = 'app' AND c.relkind = 'r'`,
          [pid],
        )
      ).rows as { rel: string; mode: string }[])
        held.set(row.rel, [...(held.get(row.rel) ?? []), row.mode]);
      const blockers = (await admin.query("SELECT pg_blocking_pids($1) AS pids", [pid])).rows[0]
        .pids as number[];
      if (holder === "attempt") {
        // The waiting call already holds the Order row: FOR UPDATE NOWAIT on it fails at once.
        await expect(
          admin.query("SELECT 1 FROM app.orders WHERE id = $1::bigint FOR UPDATE NOWAIT", [
            o.orderId,
          ]),
        ).rejects.toMatchObject({ code: "55P03" });
      }
      await holderClient.query("COMMIT");
      const settled = await pending;
      if (settled.settled !== "value") throw new Error(`the call threw: ${settled.message}`);
      return { held, blockers, holderPid, outcome: settled.value };
    } finally {
      await holderClient.query("ROLLBACK").catch(() => undefined);
      if (pending) await pending;
      await holderClient.end().catch(() => undefined);
      await pool.end();
    }
  }

  for (const scenario of scenarios) {
    it(`TC-CON-001-024 ${scenario.name}: while the Order row is locked elsewhere the call waits on the Order and holds no lock on the Attempt or Binding table; it then completes`, async () => {
      const result = await waiting(scenario, "order");
      expect(result.blockers).toEqual([result.holderPid]);
      expect(result.held.has("orders")).toBe(true);
      expect(
        result.held.has("checkout_attempts"),
        "the Attempt table is not touched before the Order lock",
      ).toBe(false);
      expect(
        result.held.has("payment_bindings"),
        "the Binding table is not touched before the Order lock",
      ).toBe(false);
      expect(result.outcome.status).toBe(scenario.expected);
    }, 30000);

    if (scenario.needsAttempt)
      it(`TC-CON-001-024 ${scenario.name}: while the Attempt row is locked elsewhere the call already holds the Order row lock, waits only for the holder, and then completes`, async () => {
        const result = await waiting(scenario, "attempt");
        expect(result.blockers).toEqual([result.holderPid]);
        expect(result.outcome.status).toBe(scenario.expected);
      }, 30000);
  }
});

// ---- TC-CON-001-025 -----------------------------------------------------------------------------------

describe("TC-CON-001-025 a bind and a start on the same Order at the same time end in one Binding and one Attempt (SPEC-170 §62 CHECKOUT-001, PAY-CHK-011, PAY-CHK-012, PAY-IDM-002, REL-PAY-006)", () => {
  it("TC-CON-001-025 five rounds: the Binding is one, the Order AWAITING_PAYMENT, the Attempt count 1; the start is answered active (bind first) or in_progress (start first) and never creates another Attempt", async () => {
    for (let round = 0; round < 5; round += 1) {
      const o = await seedPreparedOrder(admin, seedPool);
      const start = await startAttempt(createCheckoutAttemptRepository(seedPool), o);
      const session = await sessionFor(admin, o, start);
      const result = await race<CheckoutBind | CheckoutAttemptPrepare>({
        poolMax: 3,
        holderSql: lockOrder,
        holderValues: [o.orderId],
        blockedExpected: 2,
        calls: [
          (repo) => repo.bindCheckoutAndAwaitPayment(bindInput(o, start, session)),
          (repo) =>
            repo.prepareCheckoutAttempt({
              orderRef: o.orderRef,
              principalProfileRef: o.profile.ref,
            }),
        ],
      });
      expectQuiet(result);
      const values = valuesOf(result);
      expect(values.filter((value) => value.status === "bound")).toHaveLength(1);
      const answer = first(values.filter((value) => value.status !== "bound"));
      expect(["active", "in_progress"], `round ${round}`).toContain(answer.status);
      if (answer.status === "active")
        expect(answer).toMatchObject({
          sessionId: session.sessionId,
          attemptRef: start.attemptRef,
        });
      if (answer.status === "in_progress")
        expect(answer).toEqual({ status: "in_progress", attemptRef: start.attemptRef });
      const state = await checkoutState(admin, o);
      expect(state.attempts).toHaveLength(1);
      expect(state.bindings).toHaveLength(1);
      expect(state.order.state).toBe("AWAITING_PAYMENT");
      expect(first(state.attempts).result).toBe("SUCCEEDED");
    }
  }, 60000);
});

// ---- TC-DB-PAY-002-002 --------------------------------------------------------------------------------

describe("TC-DB-PAY-002-002 another Order that commits the same Stripe Session ID after bind's own read makes the Binding INSERT fail with 23505, which bind takes back to its savepoint and answers as not_bound SESSION_MISMATCH (attemptMarkedUnknown false), never retried (DB-PAY-002, REL-DB-002, PAY-CHK-005, SPEC-110 §29 step 11)", () => {
  // Unlike TC-DB-PAY-003-003 (the other Order's Binding is already committed when bind reads, so step 4 answers
  // not_bound SESSION_MISMATCH and marks the Attempt UNKNOWN), here the other Binding is uncommitted at that read, so the
  // read sees nothing and bind reaches its INSERT, which waits on the unique index until the other transaction commits.
  // The 23505 does not abort the transaction: bind rolls back to its savepoint, writes nothing, and the transaction ends with the
  // not_bound answer, so this Order's Attempt, Order and Bindings are as they were (UCR-110-023 branch 5).
  it("TC-DB-PAY-002-002 bind answers not_bound / SESSION_MISMATCH / attemptMarkedUnknown false for the 23505 on uq_payment_bindings_stripe_checkout_session_id, the transaction runs once (no retry), and this Order's Binding, Attempt and Order do not change", async () => {
    const other = await seedPreparedOrder(admin, seedPool);
    const otherStart = await startAttempt(createCheckoutAttemptRepository(seedPool), other);
    const otherAttemptId = first(
      (await readAttempts(admin, other.orderId)).filter((a) => a.ref === otherStart.attemptRef),
    ).id;
    const o = await seedPreparedOrder(admin, seedPool);
    const start = await startAttempt(createCheckoutAttemptRepository(seedPool), o);
    const session = await sessionFor(admin, o, start);
    const before = await checkoutState(admin, o);

    const result = await race({
      poolMax: 2,
      // The administrator-side transaction inserts the other Order's Binding with the same Session ID and stays open.
      holderSql: `INSERT INTO app.payment_bindings(order_id, checkout_attempt_id, stripe_checkout_session_id,
                                                   checkout_session_created_at, amount_total, currency)
                  VALUES ($1::bigint, $2::bigint, $3, to_timestamp($4::double precision), $5::bigint, $6)`,
      holderValues: [
        other.orderId,
        otherAttemptId,
        session.sessionId,
        session.createdAt,
        other.total,
        other.currency,
      ],
      blockedExpected: 1,
      calls: [(repo) => repo.bindCheckoutAndAwaitPayment(bindInput(o, start, session))],
    });

    expect(result.outcomes).toHaveLength(1);
    const outcome = first(result.outcomes);
    // UCR-110-023 branch 5: the unique violation is not thrown. It is rolled back and answered as a Session ID collision that
    // did not mark this Attempt (the transaction rolled back, so the Attempt is unchanged).
    if (outcome.settled === "error")
      throw new Error(`bind threw (${outcome.code}) instead of answering not_bound`);
    expect(outcome.value).toEqual({
      status: "not_bound",
      reason: "SESSION_MISMATCH",
      attemptMarkedUnknown: false,
    });
    expect(result.retries, "a unique violation is not retried").toBe(0);
    expect(result.deadlockRetries).toBe(0);
    expect(result.auditAfter, "no audit event is written").toBe(result.auditBefore);
    // This Order is exactly as before (rolled back): no Binding, the Attempt still PENDING, the Order PREPARED.
    expect(await checkoutState(admin, o)).toEqual(before);
    expect(before.bindings).toEqual([]);
    // The other Order keeps the committed Binding.
    expect(await readBindings(admin, other.orderId)).toHaveLength(1);
  }, 30000);
});
