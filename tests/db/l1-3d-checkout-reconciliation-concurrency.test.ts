// PR-L1-3d C1 (G10 concurrency, real PostgreSQL 17): the Checkout reconciliation of one Attempt converges when it runs twice at once, when
// another path settles the Attempt between its steps, and when a Case is recorded by two transactions at once (TC-REL-PAY-004-402/-403,
// TC-REL-PAY-013-402, TC-CON-REVIEW-401; REL-PAY-004, REL-PAY-013, REL-PAY-015, REL-REC-020, REL-DB-002, UCR-110-023, TST-CON-001..003,
// SPEC-170 section 50 item 10 (e) and (f), SPEC-100 section 48). Plan: ref/planning/20261216-l1-3d-reconcile-checkout-attempt.md (Test plan).
// The contract of the store and of the orchestration is fixed in the header of l1-3d-checkout-reconciliation-repository.test.ts.
//
// The race window is made by a barrier, not by a sleep: both reconciliations wait at the read-only lookup (createBarrier), a setup session then
// holds the Order row, both go on and queue behind it at transaction B, and the test waits until PostgreSQL itself reports the two backends
// blocked (untilBlockedAs) before it releases the holder. The verdict is the final database state and the counts, never which call wins.
// TC-CON-REVIEW-401 also drives the Case helper directly (a transaction that does not hold the Order lock, which is where a 23505 DEDUPE can
// occur at all: the reconciliation itself serializes on the Order, REL-PAY-015). Written before the implementation: every case fails on the
// missing module until C4. Synthetic data only; needs TEST_DATABASE_URL and TEST_DATABASE_CA and fails (does not skip) without them.
//
// recordCheckoutReconciliationCase (packages/db/src/consistency-review-cases.ts; REL-REC-020), the Case helper these cases fix:
//   recordCheckoutReconciliationCase(tx: PoolClient, input: {
//     orderId: bigint, checkoutAttemptId: bigint, checkoutAttemptRef: string,
//     reasonCode: "PAY_BINDING_INCONSISTENT" | "PAY_CHECKOUT_RESULT_UNRESOLVED", condition: string,
//     providerStatus: "open" | "complete" | "expired" | "unavailable", epoch: number })
//     -> { status: "opened" | "existing", caseRef: string, resolved: boolean }      (the shape of openOrderReleaseCounterCase)
//   It works on the caller's transaction (never opens one, never retries, never logs); the key is r150:<reason>:checkout_attempt:<ref>:epoch-<n>
//   with `n` given by the caller (counted under the Order -> Attempt locks); the INSERT is ON CONFLICT (dedupe_key) DO NOTHING and a re-select
//   of the existing Case; details are exactly { condition, provider_status }.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { recordCheckoutReconciliationCase } from "../../packages/db/src/consistency-review-cases.ts";
import { createCheckoutAttemptRepository } from "../../packages/db/src/index.ts";
import { createCheckoutReconciliationRepository } from "../../packages/db/src/transactions/checkout-reconciliation.ts";
import {
  bindInput,
  checkoutState,
  forceAttempt,
  readAttempts,
} from "../harness/db/checkout-attempt-fixtures.ts";
import {
  caseKey,
  type ReconAttempt,
  readAudits,
  readCases,
  reconciliationDouble,
  reconState,
  seedReconAttempt,
  sessionFactsFor,
} from "../harness/db/checkout-reconciliation-fixtures.ts";
import {
  API_ROLE,
  createBarrier,
  holdOrderLock,
  RECON_ROLE,
  untilBlockedAs,
} from "../harness/db/checkout-reconciliation-hooks.ts";
import { buildReconciliationRig } from "../harness/db/checkout-reconciliation-rig.ts";
import { runtimePool, type Settled, settle } from "../harness/db/entry-purchase-fixtures.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

type Outcome = { status: string } & Record<string, unknown>;

let admin: Client;
let seedPool: Pool;
let reconPool: Pool;

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  await installSyntheticDirectory(admin);
  const ca = await readFile(caPath as string, "utf8");
  seedPool = runtimePool(url as string, ca, 3);
  reconPool = runtimePool(url as string, ca, 6, {
    role: RECON_ROLE,
    applicationName: "r39x/test/reconciliation",
  });
}, 120_000);
afterAll(async () => {
  await reconPool?.end();
  await seedPool?.end();
  await admin?.end();
});

const execution = () => ({ operationExecutionId: randomUUID(), recoveryExecutionId: randomUUID() });
const first = <T>(list: readonly T[], index = 0): T => {
  const value = list[index];
  if (value === undefined) throw new Error("fixture missing");
  return value;
};
const settledValue = <T>(settled: Settled<T>): T => {
  if (settled.settled !== "value") throw new Error(`a call threw: ${settled.message}`);
  return settled.value;
};

/** A double that creates its Sessions the way the Provider would have for this Attempt (one second after the request started). */
const doubleFor = (attempt: ReconAttempt) =>
  reconciliationDouble(() => (attempt.startedSec ?? 0) + 1);

// ---- TC-CON-REVIEW-401 --------------------------------------------------------------------------------------------------------

describe("TC-CON-REVIEW-401 two transactions that both judged `no unresolved Case` and record the same incident end with one Case: one OPEN, the other converges (DEDUPE); the Order moves once (REL-REC-020, REL-DB-002, REL-PAY-015, SPEC-170 section 50 item 10 (e))", () => {
  it("TC-CON-REVIEW-401 the Case helper in two transactions at the same key: the second INSERT waits for the first (ON CONFLICT), then answers `existing` with the same Case reference; one row, details of the first", async () => {
    const attempt = await seedReconAttempt(admin, seedPool, { startedSecondsAgo: 1860 });
    const input = (condition: string) => ({
      orderId: BigInt(attempt.order.orderId),
      checkoutAttemptId: BigInt(attempt.id),
      checkoutAttemptRef: attempt.ref,
      reasonCode: "PAY_CHECKOUT_RESULT_UNRESOLVED" as const,
      condition,
      providerStatus: "unavailable" as const,
      epoch: 1,
    });
    const one = await reconPool.connect();
    const two = await reconPool.connect();
    try {
      await one.query("BEGIN");
      await two.query("BEGIN");
      const opened = await recordCheckoutReconciliationCase(
        one,
        input("UNRESOLVED_AFTER_30_MINUTES"),
      );
      expect(opened).toMatchObject({ status: "opened", resolved: false });
      // The second transaction INSERTs the same key while the first has not committed: it waits on the first one's unique index entry.
      const pending = settle(
        recordCheckoutReconciliationCase(two, input("UNRESOLVED_AFTER_30_MINUTES")),
      );
      await untilBlockedAs(admin, [RECON_ROLE], 1);
      await one.query("COMMIT");
      const converged = settledValue(await pending);
      expect(converged).toEqual({ status: "existing", caseRef: opened.caseRef, resolved: false });
      await two.query("COMMIT");
    } finally {
      await one.query("ROLLBACK").catch(() => undefined);
      await two.query("ROLLBACK").catch(() => undefined);
      one.release();
      two.release();
    }
    const cases = await readCases(admin, attempt);
    expect(cases).toHaveLength(1);
    expect(first(cases)).toMatchObject({
      key: caseKey("PAY_CHECKOUT_RESULT_UNRESOLVED", attempt.ref, 1),
      onlyOrderAndAttempt: true,
      details: { condition: "UNRESOLVED_AFTER_30_MINUTES", provider_status: "unavailable" },
    });
  });

  it("TC-CON-REVIEW-401 two reconciliations of the same Attempt past 30 minutes (queued behind the Order lock): one records the Case (OPEN, the Order moves once, one Audit Event) and the other writes nothing (review_already_open)", async () => {
    const attempt = await seedReconAttempt(admin, seedPool, { startedSecondsAgo: 1860 });
    const store = createCheckoutReconciliationRepository(reconPool);
    const ids = [execution(), execution()] as const;
    const holder = await holdOrderLock(url as string, attempt.order.orderId);
    let pending: Promise<Settled<unknown>>[] = [];
    try {
      pending = ids.map((execution) =>
        settle(store.claim({ checkoutAttemptRef: attempt.ref, execution })),
      );
      await untilBlockedAs(admin, [RECON_ROLE], 2);
    } finally {
      await holder.release();
    }
    const outcomes = (await Promise.all(pending)).map(
      (settled) => settledValue(settled) as Outcome,
    );
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual([
      "review_already_open",
      "review_required",
    ]);
    const opened = first(outcomes.filter((outcome) => outcome.status === "review_required"));
    expect(opened).toMatchObject({ caseLifecycle: "OPEN", orderMovedToReview: true });
    const state = await reconState(admin, attempt);
    expect(state.cases).toHaveLength(1);
    expect(state.checkout.order.state).toBe("REVIEW_REQUIRED");
    expect(first(state.checkout.attempts).result).toBe("UNKNOWN");
    const audits = [
      ...(await readAudits(admin, ids[0].operationExecutionId)),
      ...(await readAudits(admin, ids[1].operationExecutionId)),
    ];
    expect(audits, "the Order moved once, so one recovery Audit Event").toHaveLength(1);
    expect(
      first(outcomes.filter((outcome) => outcome.status === "review_already_open")).caseRef,
    ).toBe(first(state.cases).ref);
  });
});

// ---- TC-REL-PAY-004-402 -------------------------------------------------------------------------------------------------------

describe("TC-REL-PAY-004-402 two reconciliations of one UNKNOWN Attempt at the same time: one Session at the Provider, one active Binding, one Audit Event; one answers bound and the other already_resolved (REL-PAY-004, PAY-CHK-011, DB-PAY-001, SPEC-170 section 50 item 10 (f), TST-CON-001..003)", () => {
  it("TC-REL-PAY-004-402 both re-send the same key (one Session), both look it up, both queue behind the Order lock at transaction B", async () => {
    const attempt = await seedReconAttempt(admin, seedPool);
    const double = doubleFor(attempt);
    const gate = createBarrier(2);
    const hooks = { onRetrieve: async () => gate.arrive() };
    const a = buildReconciliationRig({ storePool: reconPool, double, hooks });
    const b = buildReconciliationRig({ storePool: reconPool, double, hooks });
    const ids = [execution(), execution()] as const;
    const runs = [
      settle(a.run(attempt.ref, { operationExecutionId: ids[0].operationExecutionId })),
      settle(b.run(attempt.ref, { operationExecutionId: ids[1].operationExecutionId })),
    ];
    await gate.allArrived;
    const holder = await holdOrderLock(url as string, attempt.order.orderId);
    try {
      gate.release();
      await untilBlockedAs(admin, [RECON_ROLE], 2);
    } finally {
      await holder.release();
    }
    const outcomes = (await Promise.all(runs)).map((settled) => settledValue(settled));
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["already_resolved", "bound"]);
    expect(outcomes.find((outcome) => outcome.status === "already_resolved")).toEqual({
      status: "already_resolved",
      creationResult: "SUCCEEDED",
    });
    expect(double.sessionsCreated, "one Session for the Attempt's key").toBe(1);
    expect(double.requests).toHaveLength(2);
    expect(double.requests.filter((request) => request.replayed)).toHaveLength(1);
    const state = await checkoutState(admin, attempt.order);
    expect(state.attempts).toHaveLength(1);
    expect(first(state.attempts).result).toBe("SUCCEEDED");
    expect(state.bindings.filter((binding) => binding.active)).toHaveLength(1);
    expect(state.bindings).toHaveLength(1);
    expect(state.order.state).toBe("AWAITING_PAYMENT");
    expect(await readCases(admin, attempt)).toEqual([]);
    const audits = [
      ...(await readAudits(admin, ids[0].operationExecutionId)),
      ...(await readAudits(admin, ids[1].operationExecutionId)),
    ];
    expect(audits).toHaveLength(1);
    expect(first(audits)).toMatchObject({ type: "RECOVERY_EXECUTION", auditResult: "COMMITTED" });
  }, 30_000);
});

// ---- TC-REL-PAY-004-403 -------------------------------------------------------------------------------------------------------

describe("TC-REL-PAY-004-403 after the decision and before the recording another path settles the Attempt: the recording transaction reads again after its locks and writes nothing (T3, T4 and a Review; REL-PAY-004, REL-REC-010, UCR-110-023, SPEC-170 section 50 item 10 (f))", () => {
  it("TC-REL-PAY-004-403 T3: the lookup says expired + unpaid, but another reconciliation made the Attempt FAILED first -> already_resolved(FAILED); no second Audit Event, the Attempt and the Order are as the other path left them", async () => {
    const attempt = await seedReconAttempt(admin, seedPool);
    const double = doubleFor(attempt);
    let afterOther: Awaited<ReturnType<typeof reconState>> | undefined;
    const rig = buildReconciliationRig({
      storePool: reconPool,
      double,
      hooks: {
        onRetrieve: async (sessionId) => {
          double.setSessionStatus(sessionId, "expired");
          await forceAttempt(admin, attempt.ref, { result: "FAILED" });
          afterOther = await reconState(admin, attempt);
        },
      },
    });
    const ids = randomUUID();
    expect(await rig.run(attempt.ref, { operationExecutionId: ids })).toEqual({
      status: "already_resolved",
      creationResult: "FAILED",
    });
    expect(await reconState(admin, attempt)).toEqual(afterOther);
    expect(await readAudits(admin, ids)).toEqual([]);
  });

  it("TC-REL-PAY-004-403 T4: the lookup says open, but the 3c transaction B bound the same Session first -> already_resolved(SUCCEEDED); still one Binding, no Audit Event (3b writes none), no Case", async () => {
    const attempt = await seedReconAttempt(admin, seedPool);
    const double = doubleFor(attempt);
    const api = createCheckoutAttemptRepository(seedPool);
    let afterOther: Awaited<ReturnType<typeof reconState>> | undefined;
    const rig = buildReconciliationRig({
      storePool: reconPool,
      double,
      hooks: {
        onRetrieve: async () => {
          const sessionId = double.sessionIdForKey(attempt.key);
          if (sessionId === undefined) throw new Error("the Session should exist at the lookup");
          const bound = await api.bindCheckoutAndAwaitPayment(
            bindInput(
              attempt.order,
              { attemptRef: attempt.ref },
              sessionFactsFor(attempt, { sessionId }),
            ),
          );
          expect(bound.status).toBe("bound");
          afterOther = await reconState(admin, attempt);
        },
      },
    });
    const ids = randomUUID();
    expect(await rig.run(attempt.ref, { operationExecutionId: ids })).toEqual({
      status: "already_resolved",
      creationResult: "SUCCEEDED",
    });
    expect(await reconState(admin, attempt)).toEqual(afterOther);
    expect((await checkoutState(admin, attempt.order)).bindings).toHaveLength(1);
    expect(await readAudits(admin, ids)).toEqual([]);
  });

  it("TC-REL-PAY-004-403 R: the Provider's answer disagrees with the Order (amount), but the Attempt was settled before the Review is recorded -> already_resolved; no Case, the Order is not moved, no Audit Event", async () => {
    const attempt = await seedReconAttempt(admin, seedPool);
    const double = doubleFor(attempt);
    double.inject({ point: "malformed_success", mutate: (body) => ({ ...body, amount_total: 1 }) });
    let afterOther: Awaited<ReturnType<typeof reconState>> | undefined;
    const rig = buildReconciliationRig({
      storePool: reconPool,
      double,
      hooks: {
        beforeStore: async (method) => {
          if (method !== "precheck") return;
          await forceAttempt(admin, attempt.ref, { result: "FAILED" });
          afterOther = await reconState(admin, attempt);
        },
      },
    });
    const ids = randomUUID();
    expect(await rig.run(attempt.ref, { operationExecutionId: ids })).toEqual({
      status: "already_resolved",
      creationResult: "FAILED",
    });
    expect(await reconState(admin, attempt)).toEqual(afterOther);
    expect(await readCases(admin, attempt)).toEqual([]);
    expect((await checkoutState(admin, attempt.order)).order.state).toBe("PREPARED");
    expect(await readAudits(admin, ids)).toEqual([]);
  });
});

// ---- TC-REL-PAY-013-402 -------------------------------------------------------------------------------------------------------

describe("TC-REL-PAY-013-402 a PENDING Attempt older than 60 seconds that the reconciliation and a purchase continuation (API-CHK-001) reach at the same time is converted to UNKNOWN once, and both see the same UNKNOWN (REL-PAY-013, SPEC-110 section 29 step 4, SPEC-170 section 50 item 6)", () => {
  it("TC-REL-PAY-013-402 both queue behind the Order lock; exactly one of them performs the conversion (converted: true), the Attempt is UNKNOWN once, no new Attempt exists", async () => {
    const attempt = await seedReconAttempt(admin, seedPool, { result: "PENDING" });
    const store = createCheckoutReconciliationRepository(reconPool);
    const api = createCheckoutAttemptRepository(seedPool);
    const holder = await holdOrderLock(url as string, attempt.order.orderId);
    let pending: [Promise<Settled<unknown>>, Promise<Settled<unknown>>] | undefined;
    try {
      pending = [
        settle(store.claim({ checkoutAttemptRef: attempt.ref, execution: execution() })),
        settle(
          api.prepareCheckoutAttempt({
            orderRef: attempt.order.orderRef,
            principalProfileRef: attempt.order.profile.ref,
          }),
        ),
      ];
      await untilBlockedAs(admin, [RECON_ROLE, API_ROLE], 2);
    } finally {
      await holder.release();
    }
    const [claimed, continued] = (await Promise.all(pending ?? [])).map((settled) =>
      settledValue(settled),
    ) as [Outcome, Outcome];
    expect(claimed).toMatchObject({ status: "proceed" });
    expect(continued).toMatchObject({
      status: "unresolved",
      creationResult: "UNKNOWN",
      attemptRef: attempt.ref,
    });
    const conversions = [claimed.converted, continued.converted].filter((value) => value === true);
    expect(conversions, "the conversion happened once").toHaveLength(1);
    const attempts = await readAttempts(admin, attempt.order.orderId);
    expect(attempts).toHaveLength(1);
    expect(first(attempts)).toMatchObject({ ref: attempt.ref, result: "UNKNOWN" });
    expect(await readCases(admin, attempt)).toEqual([]);
  });
});
