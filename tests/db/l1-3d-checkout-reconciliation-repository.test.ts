// PR-L1-3d C1 (real PostgreSQL 17, G10): the transactions of the Checkout reconciliation of one Attempt, run as app_reconciliation_runtime
// over verified TLS (SPEC-150 section 21.2, REL-PAY-013, REL-PAY-005, REL-PAY-014, REL-PAY-015, REL-REC-020, REL-DB-008, SPEC-070 PAY-REC-001..002,
// OBS-AUD-009, SPEC-170 section 50 item 10, TST-GEN-004, DEV-TST-003). Plan: ref/planning/20261216-l1-3d-reconcile-checkout-attempt.md
// ("1 行の処理の流れ", "担当2と合意すべき型", Test plan). Written before the implementation: until
// packages/db/src/transactions/checkout-reconciliation.ts and packages/application/src/checkout-reconciliation.ts exist, every case fails on the
// missing module, and until migration 0021 (name: *_checkout_reconciliation_case_grants.sql) grants the Case columns it fails on 42501.
//
// THE CONTRACT THESE TESTS FIX (the coder implements to it; where the plan was silent it follows the 3b repository and 3c service shapes)
//
//   createCheckoutReconciliationRepository(pool, { monotonicNow? })  ->  { claim, precheck, markFailed, bind }
//     `monotonicNow` defaults to performance.now and is the same clock the orchestration reads (REL-PAY-014's 15 seconds, the item deadline).
//     There is no other hook in the repository: races are made by an external lock holder and by the wrappers of the orchestration.
//   Every method takes `execution: { operationExecutionId, recoveryExecutionId }` (UUIDs of the item; the recovery Audit Event carries both) and
//   `checkoutAttemptRef` (the Attempt's public_ref). Session facts are `{ sessionId, createdAt, expiresAt, amountTotal, currency }` (epoch seconds,
//   as BindCheckoutInput.session of 3b). All of them are judged under the Order -> Attempt row locks, with the database's `clock_timestamp()`.
//
//   claim(input)       T1. -> { status: "proceed", converted, orderRef, request, providerCallDeadlineMs }
//                          request = the 3b snapshot: { idempotencyKey, orderRef, attemptRef, currency, lineItems[{name,unitAmount,quantity}], expiresAt,
//                          businessCauseRef } (no URLs: the orchestration adds them); providerCallDeadlineMs = the monotonic value of start + 30 minutes
//                          | { status: "not_target", reason: NOT_FOUND | NOT_STARTED | PENDING_IN_PROGRESS | UNSUPPORTED_PURPOSE }
//                          | { status: "already_resolved", creationResult: "SUCCEEDED" | "FAILED" }
//                          | a Review result (below), when the DB's now is past start + 30 minutes (UNRESOLVED_AFTER_30_MINUTES, provider_status unavailable)
//                          | { status: "commit_unknown" } | { status: "unavailable" }
//   precheck(input)    T2, input adds `session`. -> { status: "continue" } | already_resolved | a Review result (REL-PAY-015 items 1 to 3, provider_status "open")
//   markFailed(input)  T3. -> { status: "failed", orderRef } | already_resolved | commit_unknown | unavailable     (Order and Case are not changed)
//   bind(input)        T4, input adds `session`, `lookup: { status: "open" | "complete" }`, `lookupStartedAtMs` (the monotonic value read BEFORE the lookup was sent).
//                      -> { status: "bound", orderRef } | already_resolved | a Review result | { status: "stale_lookup" } (open and more than 15000 ms; nothing written)
//                         | commit_unknown | unavailable
//   limits             every method takes an optional second argument `{ deadlineAt, signal? }`: the item's deadline as an absolute value on
//                      `monotonicNow`, and its signal (REL-REC-002, PR #175 review 2). The transaction ends at the earlier of that deadline and its
//                      own 8 seconds, or when the signal aborts: before COMMIT nothing is written (unavailable); during COMMIT commit_unknown.
//   Review result      { status: "review_required", orderRef, caseRef, reason, condition, caseLifecycle: "OPEN"|"RECURRENCE"|"DEDUPE", orderMovedToReview }
//                      | { status: "review_already_open", orderRef, caseRef, moneyMismatch? } (moneyMismatch: AMOUNT_MISMATCH | CURRENCY_MISMATCH, only when this
//                        call found one; for the log of OBS-PAY-003, never in the public result of the orchestration, PR #175 review 4)
//   Neither a result nor a Case `details` ever carries a Session ID, a URL, an amount or a key (SPEC-100 DB-XFN-004, REL-REC-020).
//
// Synthetic data only. Needs TEST_DATABASE_URL and TEST_DATABASE_CA and fails (does not skip) without them.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createCheckoutReconciliationRepository } from "../../packages/db/src/transactions/checkout-reconciliation.ts";
import { createFakeMonotonicClock } from "../harness/clock/monotonic.ts";
import {
  checkoutState,
  pinAttemptStart,
  readAttempts,
  readBindings,
  readOrder,
  releaseAllocations,
  seedKaraokeOrder,
  setOrderState,
  shifted,
} from "../harness/db/checkout-attempt-fixtures.ts";
import {
  bindOwnAttemptElsewhere,
  caseKey,
  insertCase,
  keysOf,
  originalReachedStripe,
  type ReconAttempt,
  readAudits,
  readCases,
  readReconAttempt,
  reconState,
  seedAttemptRow,
  seedReconAttempt,
  sessionFactsFor,
  stringsOf,
} from "../harness/db/checkout-reconciliation-fixtures.ts";
import {
  holdOrderLock,
  installAuditInsertFault,
  RECON_ROLE,
  untilBlockedAs,
} from "../harness/db/checkout-reconciliation-hooks.ts";
import { buildReconciliationRig } from "../harness/db/checkout-reconciliation-rig.ts";
import { startCommitAcknowledgementDropProxy } from "../harness/db/commit-proxy.ts";
import { runtimePool, seedProfiles } from "../harness/db/entry-purchase-fixtures.ts";
import { createFakePool, syntheticSqlstateError } from "../harness/db/fake-pool.ts";
import { withControlledClockTimestamp } from "../harness/db/fixed-statement-clock.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

type Outcome = { status: string } & Record<string, unknown>;

let admin: Client;
let ca: string;
let seedPool: Pool;
let reconPool: Pool;

const reconUrl = new URL(url as string);
reconUrl.username = RECON_ROLE;
reconUrl.password = "";
reconUrl.search = "";

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  await installSyntheticDirectory(admin);
  ca = await readFile(caPath as string, "utf8");
  seedPool = runtimePool(url as string, ca, 3);
  reconPool = runtimePool(url as string, ca, 4, {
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
const storeOf = (pool: Pool, monotonicNow?: () => number) =>
  createCheckoutReconciliationRepository(pool, monotonicNow ? { monotonicNow } : {});

// Instants far from the real clock (2031), so a judgement that reads the real clock instead of the controlled clock_timestamp() answers differently.
const S = "2031-06-15 12:00:00.000000+00";
const S_SEC = Date.parse("2031-06-15T12:00:00Z") / 1000;

/** `fn` with a one-connection pool of the reconciliation role whose clock_timestamp() is `S` moved by an interval literal. */
async function atClock<T>(interval: string, fn: (pool: Pool) => Promise<T>): Promise<T> {
  const clockInstant = await shifted(admin, S, interval);
  return withControlledClockTimestamp(
    { admin, runtimeUrl: reconUrl.href, ca, clockInstant },
    (pool) => fn(pool),
  );
}

/** An Attempt whose request started exactly at S (2031). */
async function attemptAtS(result: "PENDING" | "UNKNOWN"): Promise<ReconAttempt> {
  const made = await seedReconAttempt(admin, seedPool, { result });
  await pinAttemptStart(admin, made.ref, S);
  return readReconAttempt(admin, made.order, made.ref);
}

const first = <T>(list: readonly T[], index = 0): T => {
  const value = list[index];
  if (value === undefined) throw new Error("fixture missing");
  return value;
};

// ---- TC-REL-PAY-013-401 -------------------------------------------------------------------------------------------------------

describe("TC-REL-PAY-013-401 the claim (T1) judges the 60 second rule and the Order's purpose under the locks, with the database's clock (REL-PAY-013, SPEC-150 section 21.2, SPEC-170 section 50 item 6)", () => {
  it("TC-REL-PAY-013-401 a PENDING Attempt 59.999999 seconds and exactly 60 seconds after its start is not a target (PENDING_IN_PROGRESS): nothing is written, no Audit Event", async () => {
    for (const interval of ["59.999999 seconds", "60 seconds"]) {
      const attempt = await attemptAtS("PENDING");
      const before = await reconState(admin, attempt);
      const outcome = (await atClock(interval, (pool) =>
        storeOf(pool).claim({ checkoutAttemptRef: attempt.ref, execution: execution() }),
      )) as Outcome;
      expect(outcome, interval).toEqual({ status: "not_target", reason: "PENDING_IN_PROGRESS" });
      expect(await reconState(admin, attempt), interval).toEqual(before);
      expect(first(await readAttempts(admin, attempt.order.orderId)).result).toBe("PENDING");
    }
  });

  it("TC-REL-PAY-013-401 60.000001 seconds after the start the PENDING Attempt becomes UNKNOWN in the same transaction (converted: true), and the second claim sees an UNKNOWN Attempt (converted: false); the conversion writes no Audit Event", async () => {
    const attempt = await attemptAtS("PENDING");
    const first1 = execution();
    const converted = (await atClock("60.000001 seconds", (pool) =>
      storeOf(pool).claim({ checkoutAttemptRef: attempt.ref, execution: first1 }),
    )) as Outcome;
    expect(converted).toMatchObject({
      status: "proceed",
      converted: true,
      orderRef: attempt.order.orderRef,
    });
    // The snapshot is the original request (the 3b snapshot of the same Order and key, SPEC-070 section 11, PAY-CHK-008): no URLs yet.
    expect(converted.request).toEqual({
      idempotencyKey: attempt.key,
      orderRef: attempt.order.orderRef,
      attemptRef: attempt.ref,
      currency: attempt.order.currency,
      lineItems: attempt.order.lines.map((line) => ({
        name: line.name,
        unitAmount: line.unitAmount,
        quantity: line.quantity,
      })),
      expiresAt: S_SEC + 1800 + 60,
      businessCauseRef: attempt.order.causeKey,
    });
    expect(typeof converted.providerCallDeadlineMs).toBe("number");
    const afterFirst = await checkoutState(admin, attempt.order);
    expect(afterFirst.attempts).toHaveLength(1);
    expect(first(afterFirst.attempts)).toMatchObject({ result: "UNKNOWN", ref: attempt.ref });
    expect(first(afterFirst.attempts).startedAt, "the request start is never moved").toBe(
      first(await readAttempts(admin, attempt.order.orderId)).startedAt,
    );
    expect(afterFirst.order.state).toBe("PREPARED");
    expect(afterFirst.bindings).toEqual([]);
    expect(await readAudits(admin, first1.operationExecutionId)).toEqual([]);

    const second = (await atClock("60.000002 seconds", (pool) =>
      storeOf(pool).claim({ checkoutAttemptRef: attempt.ref, execution: execution() }),
    )) as Outcome;
    expect(second).toMatchObject({ status: "proceed", converted: false });
    expect((await checkoutState(admin, attempt.order)).attempts).toEqual(afterFirst.attempts);
  });

  it("TC-REL-PAY-013-401 a PENDING Attempt with no request start is NOT_STARTED, an unknown reference is NOT_FOUND, a SUCCEEDED or FAILED Attempt is already_resolved: nothing is written", async () => {
    const notStarted = await seedReconAttempt(admin, seedPool, {
      result: "PENDING",
      startedSecondsAgo: null,
    });
    const settled = [
      await seedReconAttempt(admin, seedPool, { result: "SUCCEEDED" }),
      await seedReconAttempt(admin, seedPool, { result: "FAILED" }),
    ];
    const store = storeOf(reconPool);
    const beforeNotStarted = await reconState(admin, notStarted);
    expect(
      await store.claim({ checkoutAttemptRef: notStarted.ref, execution: execution() }),
    ).toEqual({ status: "not_target", reason: "NOT_STARTED" });
    expect(await reconState(admin, notStarted)).toEqual(beforeNotStarted);

    expect(await store.claim({ checkoutAttemptRef: randomUUID(), execution: execution() })).toEqual(
      { status: "not_target", reason: "NOT_FOUND" },
    );

    for (const [index, attempt] of settled.entries()) {
      const before = await reconState(admin, attempt);
      expect(
        await store.claim({ checkoutAttemptRef: attempt.ref, execution: execution() }),
      ).toEqual({
        status: "already_resolved",
        creationResult: index === 0 ? "SUCCEEDED" : "FAILED",
      });
      expect(await reconState(admin, attempt)).toEqual(before);
    }
  });

  it("TC-REL-PAY-013-401 a Karaoke Order is not a target (UNSUPPORTED_PURPOSE; the Karaoke purchase has no Checkout Operation yet): nothing is written, the Attempt stays as it is", async () => {
    const [profile] = await seedProfiles(admin, 1);
    const karaoke = await seedKaraokeOrder(admin, first([profile as { id: string; ref: string }]));
    const attemptRef = await seedAttemptRow(admin, karaoke, "UNKNOWN", 120);
    const rows = async () => ({
      attempts: await readAttempts(admin, karaoke.orderId),
      order: await readOrder(admin, karaoke.orderRef),
    });
    const before = await rows();
    expect(
      await storeOf(reconPool).claim({ checkoutAttemptRef: attemptRef, execution: execution() }),
    ).toEqual({ status: "not_target", reason: "UNSUPPORTED_PURPOSE" });
    expect(await rows()).toEqual(before);
  });

  it("TC-REL-PAY-013-401 through the orchestration no Provider call is made for a not-yet-due PENDING Attempt, a NOT_STARTED one or an already resolved one (the creator and the lookup are never called)", async () => {
    const pending = await seedReconAttempt(admin, seedPool, {
      result: "PENDING",
      startedSecondsAgo: 5,
    });
    const notStarted = await seedReconAttempt(admin, seedPool, {
      result: "PENDING",
      startedSecondsAgo: null,
    });
    const done = await seedReconAttempt(admin, seedPool, { result: "SUCCEEDED" });
    const rig = buildReconciliationRig({ storePool: reconPool });
    expect(await rig.run(pending.ref)).toEqual({
      status: "not_target",
      reason: "PENDING_IN_PROGRESS",
    });
    expect(await rig.run(notStarted.ref)).toEqual({ status: "not_target", reason: "NOT_STARTED" });
    expect(await rig.run(done.ref)).toEqual({
      status: "already_resolved",
      creationResult: "SUCCEEDED",
    });
    expect(rig.calls.create).toBe(0);
    expect(rig.calls.lookup).toBe(0);
    expect(rig.providerCalls()).toEqual({ posts: 0, gets: 0 });
    // One reconciliation.item.completed per call, the result of each (SPEC-160 section 25, plan "log の分担").
    expect(rig.eventsOf("reconciliation.item.completed")).toHaveLength(3);
    expect(rig.eventsOf("reliability.unknown_result.opened")).toEqual([]);
  });

  it("TC-REL-PAY-013-401 through the orchestration a committed conversion PENDING -> UNKNOWN is reported once, whatever the result (OBS-REC-002, review F-2): reliability.unknown_result.opened is logged after the claim returned for a bound item and for a still_unknown one, and not for an Attempt that was UNKNOWN already", async () => {
    const stale = await seedReconAttempt(admin, seedPool, {
      result: "PENDING",
      startedSecondsAgo: 120,
    });
    const bound = buildReconciliationRig({
      storePool: reconPool,
      createdAtSec: (stale.startedSec ?? 0) + 1,
    });
    await originalReachedStripe(bound.double, stale);
    expect(await bound.run(stale.ref)).toEqual({ status: "bound", orderRef: stale.order.orderRef });
    const opened = bound.eventsOf("reliability.unknown_result.opened");
    expect(opened).toHaveLength(1);
    expect(first(opened)).toMatchObject({ operation_id: "RECON.CHECKOUT.UNKNOWN" });
    expect(bound.trace.indexOf("log:reliability.unknown_result.opened")).toBeGreaterThan(
      bound.trace.indexOf("store:claim:returned"),
    );
    expect(bound.eventsOf("reliability.unknown_result.resolved")).toHaveLength(1);

    const unsure = await seedReconAttempt(admin, seedPool, {
      result: "PENDING",
      startedSecondsAgo: 120,
    });
    const refused = buildReconciliationRig({ storePool: reconPool });
    refused.double.inject({ point: "status_5xx", status: 503 }, "always");
    expect(await refused.run(unsure.ref)).toEqual({
      status: "still_unknown",
      converted: true,
      reason: "PROVIDER_UNKNOWN",
    });
    expect(refused.eventsOf("reliability.unknown_result.opened")).toHaveLength(1);

    const already = await seedReconAttempt(admin, seedPool, {
      result: "UNKNOWN",
      startedSecondsAgo: 120,
    });
    const quiet = buildReconciliationRig({
      storePool: reconPool,
      createdAtSec: (already.startedSec ?? 0) + 1,
    });
    await originalReachedStripe(quiet.double, already);
    expect((await quiet.run(already.ref)).status).toBe("bound");
    expect(quiet.eventsOf("reliability.unknown_result.opened")).toEqual([]);
  });
});

// ---- TC-REL-PAY-005-402 -------------------------------------------------------------------------------------------------------

describe("TC-REL-PAY-005-402 the 30 minute boundary is judged with the database's clock after the locks: exactly 30 minutes is still reconciled, 30 minutes and 1 microsecond is not (REL-PAY-005, REL-PAY-015, plan Q6, SPEC-170 section 50 item 10 (d))", () => {
  it("TC-REL-PAY-005-402 at exactly start + 30 minutes the claim proceeds to the Provider; no Case, the Order stays PREPARED", async () => {
    const attempt = await attemptAtS("UNKNOWN");
    const outcome = (await atClock("30 minutes", (pool) =>
      storeOf(pool).claim({ checkoutAttemptRef: attempt.ref, execution: execution() }),
    )) as Outcome;
    expect(outcome).toMatchObject({ status: "proceed", converted: false });
    expect(await readCases(admin, attempt)).toEqual([]);
    expect((await readOrder(admin, attempt.order.orderRef)).state).toBe("PREPARED");
  });

  it("TC-REL-PAY-005-402 through the orchestration the claim at exactly start + 30 minutes proceeds but no time is left (providerCallDeadlineMs is the moment of the claim): the creator sends nothing and the item is still_unknown ITEM_DEADLINE (plan v2.3: no Provider call could be started within the deadline, the item's 15 seconds or start + 30 minutes); no Case, no Order move, no Audit Event (REL-PAY-005 forbids a call after 30 minutes; a call at exactly 30 is allowed, not required; review F-9)", async () => {
    const attempt = await attemptAtS("UNKNOWN");
    const before = await reconState(admin, attempt);
    let rigOf: ReturnType<typeof buildReconciliationRig> | undefined;
    const result = await atClock("30 minutes", async (pool) => {
      rigOf = buildReconciliationRig({ storePool: pool, createdAtSec: S_SEC + 1 });
      await originalReachedStripe(rigOf.double, attempt);
      return rigOf.run(attempt.ref);
    });
    const rig = rigOf as ReturnType<typeof buildReconciliationRig>;
    expect(first(rig.results).result).toMatchObject({ status: "proceed", converted: false });
    expect(rig.providerCallDeadlineMs()).toBeLessThanOrEqual(rig.clock.now());
    expect(result).toEqual({
      status: "still_unknown",
      converted: false,
      reason: "ITEM_DEADLINE",
    });
    expect(
      rig.double.requests.length,
      "the one POST of the original request, none from the item",
    ).toBe(1);
    expect(rig.double.retrieves).toHaveLength(0);
    expect(rig.calls.precheck).toBe(0);
    expect(await reconState(admin, attempt)).toEqual(before);
  });

  it("TC-REL-PAY-005-402 30 minutes and 1 microsecond after the start the Provider is not called: the Order moves PREPARED -> REVIEW_REQUIRED and one PAY_CHECKOUT_RESULT_UNRESOLVED Case (UNRESOLVED_AFTER_30_MINUTES, provider_status unavailable) is recorded with one Audit Event (REL-REC-020)", async () => {
    const attempt = await attemptAtS("UNKNOWN");
    const ids = execution();
    const outcome = (await atClock("30 minutes 1 microsecond", (pool) =>
      storeOf(pool).claim({ checkoutAttemptRef: attempt.ref, execution: ids }),
    )) as Outcome;
    const cases = await readCases(admin, attempt);
    expect(cases).toHaveLength(1);
    const row = first(cases);
    expect(outcome).toEqual({
      status: "review_required",
      orderRef: attempt.order.orderRef,
      caseRef: row.ref,
      reason: "PAY_CHECKOUT_RESULT_UNRESOLVED",
      condition: "UNRESOLVED_AFTER_30_MINUTES",
      caseLifecycle: "OPEN",
      orderMovedToReview: true,
      // The store-level claim also reports whether it converted a PENDING Attempt (plan v2.3 / F-2); the orchestration strips it from the public result.
      converted: false,
      // The Order's purchase cause, for the log records of the item (OBS-REC-002, PR #175 review 6); stripped as well.
      businessCauseRef: attempt.order.causeKey,
    });
    expect(row).toMatchObject({
      key: caseKey("PAY_CHECKOUT_RESULT_UNRESOLVED", attempt.ref, 1),
      reason: "PAY_CHECKOUT_RESULT_UNRESOLVED",
      orderId: attempt.order.orderId,
      attemptId: attempt.id,
      resolved: false,
      onlyOrderAndAttempt: true,
      details: { condition: "UNRESOLVED_AFTER_30_MINUTES", provider_status: "unavailable" },
    });
    expect(Object.keys(row.details).sort()).toEqual(["condition", "provider_status"]);
    const state = await checkoutState(admin, attempt.order);
    expect(state.order.state).toBe("REVIEW_REQUIRED");
    expect(
      first(state.attempts).result,
      "the Attempt stays UNKNOWN (recovery is section 46's)",
    ).toBe("UNKNOWN");
    expect(state.bindings).toEqual([]);
    const audits = await readAudits(admin, ids.operationExecutionId);
    expect(audits).toHaveLength(1);
    expect(first(audits)).toMatchObject({
      type: "RECOVERY_EXECUTION",
      actorType: "SYSTEM_WORKER",
      operationId: "RECON.CHECKOUT.UNKNOWN",
      recoveryId: ids.recoveryExecutionId,
      preconditionResult: "PASSED",
      auditResult: "COMMITTED",
    });
    expect(stringsOf(outcome).join(" ")).not.toMatch(/cs_|https?:/);
  });

  it("TC-REL-PAY-005-402 a PENDING Attempt older than 30 minutes is converted to UNKNOWN and judged in the same transaction (REL-PAY-013 then REL-PAY-015): one Case, the Order REVIEW_REQUIRED", async () => {
    const attempt = await attemptAtS("PENDING");
    const outcome = (await atClock("31 minutes", (pool) =>
      storeOf(pool).claim({ checkoutAttemptRef: attempt.ref, execution: execution() }),
    )) as Outcome;
    expect(outcome).toMatchObject({
      status: "review_required",
      reason: "PAY_CHECKOUT_RESULT_UNRESOLVED",
      condition: "UNRESOLVED_AFTER_30_MINUTES",
    });
    expect(first(await readAttempts(admin, attempt.order.orderId)).result).toBe("UNKNOWN");
    expect(await readCases(admin, attempt)).toHaveLength(1);
  });

  it("TC-REL-PAY-005-402 through the orchestration the conversion of a PENDING Attempt older than 30 minutes is reported: exactly one reliability.unknown_result.opened (OBS-REC-002), after the claim transaction returned, whatever the result (here the Review), with the Provider never called (review F-2)", async () => {
    const attempt = await attemptAtS("PENDING");
    let rigOf: ReturnType<typeof buildReconciliationRig> | undefined;
    const result = await atClock("31 minutes", async (pool) => {
      rigOf = buildReconciliationRig({ storePool: pool });
      return rigOf.run(attempt.ref);
    });
    const rig = rigOf as ReturnType<typeof buildReconciliationRig>;
    expect(result).toMatchObject({
      status: "review_required",
      condition: "UNRESOLVED_AFTER_30_MINUTES",
    });
    expect(first(await readAttempts(admin, attempt.order.orderId)).result).toBe("UNKNOWN");
    const opened = rig.eventsOf("reliability.unknown_result.opened");
    expect(opened).toHaveLength(1);
    expect(first(opened)).toMatchObject({
      operation_id: "RECON.CHECKOUT.UNKNOWN",
      target_type: "CHECKOUT_ATTEMPT",
      target_ref: attempt.ref,
      // OBS-REC-002: the same Business Cause as the purchase, although this item never had a request to re-send (PR #175 review 6).
      business_cause_ref: attempt.order.causeKey,
    });
    expect(Object.keys(result as object)).not.toContain("businessCauseRef");
    expect(rig.trace.indexOf("log:reliability.unknown_result.opened")).toBeGreaterThan(
      rig.trace.indexOf("store:claim:returned"),
    );
    expect(rig.providerCalls()).toEqual({ posts: 0, gets: 0 });
  });
});

// ---- TC-REL-PAY-014-403 -------------------------------------------------------------------------------------------------------

describe("TC-REL-PAY-014-403 the freshness of an `open` lookup is judged inside transaction B, after its locks, on the monotonic clock read before the lookup was sent (REL-PAY-014, SPEC-110 section 29 steps 3 and 12)", () => {
  async function bindWith(
    lookupStatus: "open" | "complete",
    elapsedMs: number,
    prepare?: (attempt: ReconAttempt) => Promise<void>,
  ): Promise<{
    outcome: Outcome;
    attempt: ReconAttempt;
    before: Awaited<ReturnType<typeof reconState>>;
  }> {
    const attempt = await seedReconAttempt(admin, seedPool);
    await prepare?.(attempt);
    const clock = createFakeMonotonicClock();
    const store = storeOf(reconPool, clock.now);
    const lookupStartedAtMs = clock.now();
    clock.advance(elapsedMs);
    const before = await reconState(admin, attempt);
    const outcome = (await store.bind({
      checkoutAttemptRef: attempt.ref,
      execution: execution(),
      session: sessionFactsFor(attempt),
      lookup: { status: lookupStatus },
      lookupStartedAtMs,
    })) as Outcome;
    return { outcome, attempt, before };
  }

  it("TC-REL-PAY-014-403 open and exactly 15000 ms after the clock was read: the Session is bound (Attempt SUCCEEDED, one active Binding, the Order AWAITING_PAYMENT)", async () => {
    const { outcome, attempt } = await bindWith("open", 15_000);
    expect(outcome).toEqual({ status: "bound", orderRef: attempt.order.orderRef });
    const state = await checkoutState(admin, attempt.order);
    expect(first(state.attempts).result).toBe("SUCCEEDED");
    expect(state.bindings).toHaveLength(1);
    expect(first(state.bindings)).toMatchObject({ active: true, attemptRef: attempt.ref });
    expect(state.order.state).toBe("AWAITING_PAYMENT");
  });

  it("TC-REL-PAY-014-403 open and 15001 ms: nothing is written, the transaction rolls back and the item is deferred (stale_lookup); not FAILED, no Case, no Audit Event", async () => {
    const { outcome, attempt, before } = await bindWith("open", 15_001);
    expect(outcome).toEqual({ status: "stale_lookup" });
    expect(await reconState(admin, attempt)).toEqual(before);
    expect(first(before.checkout.attempts).result).toBe("UNKNOWN");
  });

  it("TC-REL-PAY-014-403 open and 15001 ms while the Order no longer allows the bind (AWAITING_PAYMENT, REL-PAY-015 item 4): the freshness is judged before item 4, so nothing is written and the item is deferred (stale_lookup); no Case, the Order is not moved, no Audit Event (PR #175 review, plan v2.4)", async () => {
    const { outcome, attempt, before } = await bindWith("open", 15_001, (made) =>
      setOrderState(admin, made.order.orderRef, "AWAITING_PAYMENT"),
    );
    expect(outcome).toEqual({ status: "stale_lookup" });
    expect(await reconState(admin, attempt)).toEqual(before);
    expect(before.checkout.order.state).toBe("AWAITING_PAYMENT");
    expect(await readCases(admin, attempt)).toEqual([]);
  });

  it("TC-REL-PAY-014-403 open and exactly 15000 ms while the Order is AWAITING_PAYMENT: the lookup is still fresh, so item 4 is a Review (ORDER_NOT_PREPARED, provider_status open)", async () => {
    const { outcome, attempt } = await bindWith("open", 15_000, (made) =>
      setOrderState(admin, made.order.orderRef, "AWAITING_PAYMENT"),
    );
    expect(outcome).toMatchObject({
      status: "review_required",
      reason: "PAY_CHECKOUT_RESULT_UNRESOLVED",
      condition: "ORDER_NOT_PREPARED",
    });
    expect(first(await readCases(admin, attempt)).details).toEqual({
      condition: "ORDER_NOT_PREPARED",
      provider_status: "open",
    });
  });

  it("TC-REL-PAY-014-403 complete and 20000 ms while the Order is AWAITING_PAYMENT: a `complete` lookup is never stale, so item 4 is still a Review (provider_status complete)", async () => {
    const { outcome, attempt } = await bindWith("complete", 20_000, (made) =>
      setOrderState(admin, made.order.orderRef, "AWAITING_PAYMENT"),
    );
    expect(outcome).toMatchObject({
      status: "review_required",
      reason: "PAY_CHECKOUT_RESULT_UNRESOLVED",
      condition: "ORDER_NOT_PREPARED",
    });
    expect(first(await readCases(admin, attempt)).details).toEqual({
      condition: "ORDER_NOT_PREPARED",
      provider_status: "complete",
    });
  });

  it("TC-REL-PAY-014-403 open and 15001 ms with REL-PAY-015 item 3 found in transaction B (the Attempt has a Binding of another Session): items 1 to 3 do not depend on the lookup and come before the freshness, so the Review is recorded with the lookup's status (SPEC-150 section 43 provider_status)", async () => {
    const { outcome, attempt } = await bindWith("open", 15_001, (made) =>
      bindOwnAttemptElsewhere(admin, made),
    );
    expect(outcome).toMatchObject({
      status: "review_required",
      reason: "PAY_BINDING_INCONSISTENT",
      condition: "ATTEMPT_BINDING_SESSION_MISMATCH",
    });
    expect(first(await readCases(admin, attempt)).details).toEqual({
      condition: "ATTEMPT_BINDING_SESSION_MISMATCH",
      provider_status: "open",
    });
  });

  it("TC-REL-PAY-014-403 a `complete` lookup is never stale: 20 seconds later it is still bound (PAY-CHK-007: a Session that is complete stays complete)", async () => {
    const { outcome, attempt } = await bindWith("complete", 20_000);
    expect(outcome).toEqual({ status: "bound", orderRef: attempt.order.orderRef });
    expect((await readOrder(admin, attempt.order.orderRef)).state).toBe("AWAITING_PAYMENT");
  });

  it("TC-REL-PAY-014-403 expired + unpaid is never stale either: markFailed makes the Attempt FAILED whatever time passed (the Order and the Case are not touched)", async () => {
    const attempt = await seedReconAttempt(admin, seedPool);
    const orderBefore = await readOrder(admin, attempt.order.orderRef);
    const ids = execution();
    const outcome = (await storeOf(reconPool).markFailed({
      checkoutAttemptRef: attempt.ref,
      execution: ids,
    })) as Outcome;
    expect(outcome).toEqual({ status: "failed", orderRef: attempt.order.orderRef });
    const state = await checkoutState(admin, attempt.order);
    expect(first(state.attempts).result).toBe("FAILED");
    expect(state.order).toEqual(orderBefore);
    expect(state.bindings).toEqual([]);
    expect(await readCases(admin, attempt)).toEqual([]);
    expect(await readAudits(admin, ids.operationExecutionId)).toHaveLength(1);
  });

  it("TC-REL-PAY-014-403 through the orchestration: the lookup answers open within the item's 15 seconds, and 15001 ms pass between the orchestration's last deadline check and the bind transaction (a stalled process): the item's 15 seconds, which began before the lookup, are over as well, so the bind transaction stops at the item's deadline (REL-REC-002, PR #175 review 2) -> still_unknown ITEM_DEADLINE with nothing written; the next call starts over (same key, new lookup) and binds. (The stale_lookup answer of transaction B itself is pinned by the cases above; time that passes before that check is TC-REL-REC-002-401.)", async () => {
    const attempt = await seedReconAttempt(admin, seedPool);
    const rig = buildReconciliationRig({
      storePool: reconPool,
      createdAtSec: (attempt.startedSec ?? 0) + 1,
    });
    await originalReachedStripe(rig.double, attempt);
    const before = await reconState(admin, attempt);
    rig.hooks.beforeStore = (method) => {
      if (method === "bind") rig.clock.advance(15_001);
    };
    expect(await rig.run(attempt.ref)).toEqual({
      status: "still_unknown",
      converted: false,
      reason: "ITEM_DEADLINE",
    });
    expect(await reconState(admin, attempt)).toEqual(before);
    delete rig.hooks.beforeStore;
    expect(await rig.run(attempt.ref)).toEqual({
      status: "bound",
      orderRef: attempt.order.orderRef,
    });
    expect(rig.calls.lookup).toBe(2);
    expect(rig.double.sessionsCreated, "one Session for the key, however often it is re-sent").toBe(
      1,
    );
    expect(first(await readBindings(admin, attempt.order.orderId))).toMatchObject({
      active: true,
    });
  });
});

// ---- TC-OBS-AUD-009-401 -------------------------------------------------------------------------------------------------------

describe("TC-OBS-AUD-009-401 an Audit Event (RECOVERY_EXECUTION) is written exactly when business state changes, in the same transaction (OBS-AUD-009, TST-REC-001..003, plan Q9)", () => {
  it("TC-OBS-AUD-009-401 no Audit Event for the conversion alone, an already resolved Attempt, a Review that finds an unresolved Case (review_already_open) or a Review that does not change the Order (a terminal Order); the Cases of those are still recorded exactly once", async () => {
    // The conversion alone (PENDING -> UNKNOWN, then the claim proceeds).
    const pending = await seedReconAttempt(admin, seedPool, { result: "PENDING" });
    const idsConversion = execution();
    expect(
      await storeOf(reconPool).claim({ checkoutAttemptRef: pending.ref, execution: idsConversion }),
    ).toMatchObject({ status: "proceed", converted: true });
    expect(await readAudits(admin, idsConversion.operationExecutionId)).toEqual([]);

    // already_resolved (T3 on a SUCCEEDED Attempt).
    const settled = await seedReconAttempt(admin, seedPool, { result: "SUCCEEDED" });
    const idsSettled = execution();
    expect(
      await storeOf(reconPool).markFailed({
        checkoutAttemptRef: settled.ref,
        execution: idsSettled,
      }),
    ).toEqual({ status: "already_resolved", creationResult: "SUCCEEDED" });
    expect(await readAudits(admin, idsSettled.operationExecutionId)).toEqual([]);
    expect(first(await readAttempts(admin, settled.order.orderId)).result).toBe("SUCCEEDED");

    // review_already_open: an unresolved Case exists, the Attempt is past 30 minutes -> nothing at all is written.
    const open = await seedReconAttempt(admin, seedPool, { startedSecondsAgo: 1860 });
    await insertCase(admin, open, {
      reason: "PAY_BINDING_INCONSISTENT",
      epoch: 1,
      resolved: false,
    });
    const beforeOpen = await reconState(admin, open);
    const idsOpen = execution();
    const reviewOpen = (await storeOf(reconPool).claim({
      checkoutAttemptRef: open.ref,
      execution: idsOpen,
    })) as Outcome;
    expect(reviewOpen).toMatchObject({
      status: "review_already_open",
      orderRef: open.order.orderRef,
    });
    expect(reviewOpen.caseRef).toBe(first(beforeOpen.cases).ref);
    expect(await reconState(admin, open)).toEqual(beforeOpen);
    expect(await readAudits(admin, idsOpen.operationExecutionId)).toEqual([]);

    // A Review that does not change the Order (CANCELED is terminal, PAY-REC-002): the Case only.
    const terminal = await seedReconAttempt(admin, seedPool, { startedSecondsAgo: 1860 });
    await admin.query(
      "UPDATE app.orders SET state = 'CANCELED', terminal_at = now() WHERE public_ref = $1::uuid",
      [terminal.order.orderRef],
    );
    const idsTerminal = execution();
    expect(
      await storeOf(reconPool).claim({ checkoutAttemptRef: terminal.ref, execution: idsTerminal }),
    ).toMatchObject({ status: "review_required", orderMovedToReview: false });
    expect((await readOrder(admin, terminal.order.orderRef)).state).toBe("CANCELED");
    expect(await readCases(admin, terminal)).toHaveLength(1);
    expect(await readAudits(admin, idsTerminal.operationExecutionId)).toEqual([]);
  });

  it("TC-OBS-AUD-009-401 one Audit Event each for bound, failed and a Review that moves the Order: RECOVERY_EXECUTION by SYSTEM_WORKER for RECON.CHECKOUT.UNKNOWN, the item's operation_execution_id and its recovery_execution_id, COMMITTED, no Session ID in it", async () => {
    const store = storeOf(reconPool);
    const bound = await seedReconAttempt(admin, seedPool);
    const idsBound = execution();
    expect(
      await store.bind({
        checkoutAttemptRef: bound.ref,
        execution: idsBound,
        session: sessionFactsFor(bound),
        lookup: { status: "complete" },
        lookupStartedAtMs: performance.now(),
      }),
    ).toMatchObject({ status: "bound" });
    const failed = await seedReconAttempt(admin, seedPool);
    const idsFailed = execution();
    expect(
      await store.markFailed({ checkoutAttemptRef: failed.ref, execution: idsFailed }),
    ).toMatchObject({ status: "failed" });
    const review = await seedReconAttempt(admin, seedPool, { startedSecondsAgo: 1860 });
    const idsReview = execution();
    expect(
      await store.claim({ checkoutAttemptRef: review.ref, execution: idsReview }),
    ).toMatchObject({ status: "review_required", orderMovedToReview: true });

    for (const [name, ids] of [
      ["bound", idsBound],
      ["failed", idsFailed],
      ["review", idsReview],
    ] as const) {
      const audits = await readAudits(admin, ids.operationExecutionId);
      expect(audits, name).toHaveLength(1);
      expect(first(audits), name).toMatchObject({
        type: "RECOVERY_EXECUTION",
        actorType: "SYSTEM_WORKER",
        operationId: "RECON.CHECKOUT.UNKNOWN",
        executionId: ids.operationExecutionId,
        recoveryId: ids.recoveryExecutionId,
        preconditionResult: "PASSED",
        auditResult: "COMMITTED",
      });
      expect(first(audits).summary, name).not.toMatch(/cs_|https?:|r39x-checkout/);
    }
    expect(
      first(await readAudits(admin, idsFailed.operationExecutionId)).reviewRef,
      "a FAILED with no Case has no consistency_review_ref",
    ).toBeNull();
  });

  it("TC-OBS-AUD-009-401 the FAILED Audit Event refers to the Attempt's unresolved Case when there is one (SPEC-160 section 37 \"repaired target + Case when present\", review F-3): consistency_review_ref is that Case's public_ref, and the Case itself is not changed; a resolved Case of an earlier incident is not referred to", async () => {
    const store = storeOf(reconPool);
    const open = await seedReconAttempt(admin, seedPool);
    const caseRef = await insertCase(admin, open, {
      reason: "PAY_BINDING_INCONSISTENT",
      epoch: 1,
      resolved: false,
    });
    const casesBefore = await readCases(admin, open);
    const ids = execution();
    expect(await store.markFailed({ checkoutAttemptRef: open.ref, execution: ids })).toMatchObject({
      status: "failed",
    });
    expect(first(await readAudits(admin, ids.operationExecutionId)).reviewRef).toBe(caseRef);
    expect(await readCases(admin, open)).toEqual(casesBefore);

    const earlier = await seedReconAttempt(admin, seedPool);
    await insertCase(admin, earlier, {
      reason: "PAY_BINDING_INCONSISTENT",
      epoch: 1,
      resolved: true,
    });
    const idsEarlier = execution();
    expect(
      await store.markFailed({ checkoutAttemptRef: earlier.ref, execution: idsEarlier }),
    ).toMatchObject({ status: "failed" });
    expect(first(await readAudits(admin, idsEarlier.operationExecutionId)).reviewRef).toBeNull();
  });

  it("TC-OBS-AUD-009-401 when the Audit Event cannot be written (FP.AUDIT.INSERT_FAILURE) the business change rolls back with it: bind and a Review both answer unavailable and leave the Order, the Attempt, the Bindings and the Cases as they were; once the fault is gone the same calls converge", async () => {
    const store = storeOf(reconPool);
    const toBind = await seedReconAttempt(admin, seedPool);
    const toReview = await seedReconAttempt(admin, seedPool, { startedSecondsAgo: 1860 });
    const beforeBind = await reconState(admin, toBind);
    const beforeReview = await reconState(admin, toReview);
    const fault = await installAuditInsertFault(admin);
    try {
      expect(
        await store.bind({
          checkoutAttemptRef: toBind.ref,
          execution: execution(),
          session: sessionFactsFor(toBind),
          lookup: { status: "complete" },
          lookupStartedAtMs: performance.now(),
        }),
      ).toEqual({ status: "unavailable" });
      expect(
        await store.claim({ checkoutAttemptRef: toReview.ref, execution: execution() }),
      ).toEqual({ status: "unavailable" });
      expect(await fault.raised()).toBeGreaterThanOrEqual(2);
    } finally {
      await fault.remove();
    }
    expect(await reconState(admin, toBind)).toEqual(beforeBind);
    expect(await reconState(admin, toReview)).toEqual(beforeReview);
    expect(
      await store.bind({
        checkoutAttemptRef: toBind.ref,
        execution: execution(),
        session: sessionFactsFor(toBind),
        lookup: { status: "complete" },
        lookupStartedAtMs: performance.now(),
      }),
    ).toMatchObject({ status: "bound" });
    expect(
      await store.claim({ checkoutAttemptRef: toReview.ref, execution: execution() }),
    ).toMatchObject({ status: "review_required" });
  });

  it("TC-OBS-AUD-009-401 through the orchestration a still_unknown result (the Provider refused the same-key re-send) writes nothing and no Audit Event", async () => {
    const attempt = await seedReconAttempt(admin, seedPool);
    const rig = buildReconciliationRig({ storePool: reconPool });
    rig.double.inject({ point: "status_5xx", status: 503 }, "always");
    const before = await reconState(admin, attempt);
    const ids = randomUUID();
    expect(await rig.run(attempt.ref, { operationExecutionId: ids })).toEqual({
      status: "still_unknown",
      converted: false,
      reason: "PROVIDER_UNKNOWN",
    });
    expect(await reconState(admin, attempt)).toEqual(before);
    expect(await readAudits(admin, ids)).toEqual([]);
  });
});

// ---- TC-REL-DB-008-401 --------------------------------------------------------------------------------------------------------

describe("TC-REL-DB-008-401 a lost COMMIT acknowledgement of T3, T4 and a Review answers commit_unknown, and the next call converges from the current state (REL-DB-008, SPEC-170 section 50 item 4, FP.DB.AFTER_COMMIT_SENT_BEFORE_ACK)", () => {
  async function lossy<T>(
    fn: (pool: Pool, proxy: { didDrop(): boolean }) => Promise<T>,
  ): Promise<T> {
    const target = new URL(url as string);
    target.username = RECON_ROLE;
    target.password = "";
    const proxy = await startCommitAcknowledgementDropProxy(target, { mode: "drop_ack" });
    const pool = new Pool({ connectionString: proxy.url, ssl: false, max: 1 });
    pool.on("error", () => undefined);
    try {
      return await fn(pool, proxy);
    } finally {
      await pool.end();
      await proxy.close();
    }
  }

  it("TC-REL-DB-008-401 T3 (FAILED): commit_unknown, the Attempt is FAILED and one Audit Event exists; the same call afterwards is already_resolved(FAILED) and writes nothing", async () => {
    const attempt = await seedReconAttempt(admin, seedPool);
    const ids = execution();
    await lossy(async (pool, proxy) => {
      expect(
        await storeOf(pool).markFailed({ checkoutAttemptRef: attempt.ref, execution: ids }),
      ).toEqual({ status: "commit_unknown" });
      expect(proxy.didDrop()).toBe(true);
    });
    expect(first(await readAttempts(admin, attempt.order.orderId)).result).toBe("FAILED");
    const after = await reconState(admin, attempt);
    expect(await readAudits(admin, ids.operationExecutionId)).toHaveLength(1);
    expect(
      await storeOf(reconPool).markFailed({
        checkoutAttemptRef: attempt.ref,
        execution: execution(),
      }),
    ).toEqual({ status: "already_resolved", creationResult: "FAILED" });
    expect(await reconState(admin, attempt)).toEqual(after);
  });

  it("TC-REL-DB-008-401 T4 (bind): commit_unknown, the Binding and the Order's AWAITING_PAYMENT are committed; the same input afterwards is already_resolved(SUCCEEDED) and never makes a second Binding", async () => {
    const attempt = await seedReconAttempt(admin, seedPool);
    const sessionFacts = sessionFactsFor(attempt);
    const input = () => ({
      checkoutAttemptRef: attempt.ref,
      execution: execution(),
      session: sessionFacts,
      lookup: { status: "complete" as const },
      lookupStartedAtMs: performance.now(),
    });
    await lossy(async (pool, proxy) => {
      expect(await storeOf(pool).bind(input())).toEqual({ status: "commit_unknown" });
      expect(proxy.didDrop()).toBe(true);
    });
    const committed = await reconState(admin, attempt);
    expect(committed.checkout.bindings).toHaveLength(1);
    expect(committed.checkout.order.state).toBe("AWAITING_PAYMENT");
    expect(await storeOf(reconPool).bind(input())).toEqual({
      status: "already_resolved",
      creationResult: "SUCCEEDED",
    });
    expect(await reconState(admin, attempt)).toEqual(committed);
  });

  it("TC-REL-DB-008-401 R (a Review): commit_unknown, the Case and the Order's REVIEW_REQUIRED are committed; the next claim finds the unresolved Case and is review_already_open (still one Case, one Audit Event)", async () => {
    const attempt = await seedReconAttempt(admin, seedPool, { startedSecondsAgo: 1860 });
    const ids = execution();
    await lossy(async (pool, proxy) => {
      expect(
        await storeOf(pool).claim({ checkoutAttemptRef: attempt.ref, execution: ids }),
      ).toEqual({ status: "commit_unknown" });
      expect(proxy.didDrop()).toBe(true);
    });
    const committed = await reconState(admin, attempt);
    expect(committed.cases).toHaveLength(1);
    expect(committed.checkout.order.state).toBe("REVIEW_REQUIRED");
    expect(await readAudits(admin, ids.operationExecutionId)).toHaveLength(1);
    const next = (await storeOf(reconPool).claim({
      checkoutAttemptRef: attempt.ref,
      execution: execution(),
    })) as Outcome;
    expect(next).toEqual({
      status: "review_already_open",
      orderRef: attempt.order.orderRef,
      caseRef: first(committed.cases).ref,
      converted: false,
      businessCauseRef: attempt.order.causeKey,
    });
    expect(await reconState(admin, attempt)).toEqual(committed);
    expect(keysOf(next)).not.toContain("sessionId");
  });
});

// ---- TC-REL-REC-002-402 -------------------------------------------------------------------------------------------------------

describe("TC-REL-REC-002-402 every transaction of the item is bounded by what is left of the item's 15 seconds and by its signal: a transaction still running at the item's deadline, or when the signal aborts, stops there and commits nothing (REL-REC-002, SPEC-150 section 9, REL-TMO-003, PR #175 review 2)", () => {
  const bindInput = (attempt: ReconAttempt) => ({
    checkoutAttemptRef: attempt.ref,
    execution: execution(),
    session: sessionFactsFor(attempt),
    lookup: { status: "complete" as const },
    lookupStartedAtMs: performance.now(),
  });

  /** Runs `start` while another session holds the Order row, and lets the row go only when `releaseWhen` has resolved (after the transaction queued). */
  async function behindOrderLock<T>(
    attempt: ReconAttempt,
    start: () => Promise<T>,
    releaseWhen: () => Promise<void>,
  ): Promise<{ result: T; queued: number[] }> {
    const holder = await holdOrderLock(url as string, attempt.order.orderId);
    try {
      const running = start();
      const queued = await untilBlockedAs(admin, [RECON_ROLE], 1);
      await releaseWhen();
      await holder.release();
      return { result: await running, queued };
    } finally {
      await holder.release();
    }
  }

  it("TC-REL-REC-002-402 a bind that finishes inside the item's deadline commits as before (the deadline is a limit, not a delay)", async () => {
    const attempt = await seedReconAttempt(admin, seedPool);
    expect(
      await storeOf(reconPool).bind(bindInput(attempt), {
        deadlineAt: performance.now() + 5_000,
        signal: new AbortController().signal,
      }),
    ).toEqual({ status: "bound", orderRef: attempt.order.orderRef });
    expect((await readOrder(admin, attempt.order.orderRef)).state).toBe("AWAITING_PAYMENT");
  });

  it("TC-REL-REC-002-402 the item's deadline passes while the bind waits for the Order lock: the transaction stops at the deadline (unavailable) and, once the lock is free, nothing has been written (no Binding, the Attempt UNKNOWN, the Order PREPARED, no Audit Event)", async () => {
    const attempt = await seedReconAttempt(admin, seedPool);
    const before = await reconState(admin, attempt);
    const deadlineAt = performance.now() + 600;
    const { result, queued } = await behindOrderLock(
      attempt,
      () => storeOf(reconPool).bind(bindInput(attempt), { deadlineAt }),
      // The lock is let go 150 ms after the deadline and before lock_timeout (1 s): without the deadline the bind would take it and commit.
      async () => {
        await delay(Math.max(0, deadlineAt + 150 - performance.now()));
      },
    );
    expect(queued).toHaveLength(1);
    expect(result).toEqual({ status: "unavailable" });
    await delay(300);
    expect(await reconState(admin, attempt)).toEqual(before);
    expect(first(before.checkout.attempts).result).toBe("UNKNOWN");
  });

  it("TC-REL-REC-002-402 the item's signal aborts while markFailed waits for the Order lock: the transaction stops (unavailable) and the Attempt stays UNKNOWN once the lock is free", async () => {
    const attempt = await seedReconAttempt(admin, seedPool);
    const before = await reconState(admin, attempt);
    const controller = new AbortController();
    const { result } = await behindOrderLock(
      attempt,
      () =>
        storeOf(reconPool).markFailed(
          { checkoutAttemptRef: attempt.ref, execution: execution() },
          { deadlineAt: performance.now() + 10_000, signal: controller.signal },
        ),
      async () => {
        controller.abort();
        await delay(50);
      },
    );
    expect(result).toEqual({ status: "unavailable" });
    await delay(300);
    expect(await reconState(admin, attempt)).toEqual(before);
  });

  it("TC-REL-REC-002-402 a deadline already passed or a signal already aborted starts no transaction: a PENDING Attempt past 60 seconds is not converted and nothing is written", async () => {
    const attempt = await seedReconAttempt(admin, seedPool, { result: "PENDING" });
    const before = await reconState(admin, attempt);
    const aborted = new AbortController();
    aborted.abort();
    for (const limits of [
      { deadlineAt: performance.now() - 1 },
      { deadlineAt: performance.now() + 10_000, signal: aborted.signal },
    ])
      expect(
        await storeOf(reconPool).claim(
          { checkoutAttemptRef: attempt.ref, execution: execution() },
          limits,
        ),
      ).toEqual({ status: "unavailable" });
    expect(await reconState(admin, attempt)).toEqual(before);
    expect(first(before.checkout.attempts).result).toBe("PENDING");
  });

  it("TC-REL-REC-002-402 the limits are checked: a deadline that is not a finite number, a signal that is not an AbortSignal or an unknown field is a RangeError before any transaction", async () => {
    const attempt = await seedReconAttempt(admin, seedPool);
    const store = storeOf(reconPool);
    const input = { checkoutAttemptRef: attempt.ref, execution: execution() };
    for (const limits of [
      { deadlineAt: Number.NaN },
      { deadlineAt: Number.POSITIVE_INFINITY },
      { deadlineAt: "1000" },
      { deadlineAt: 1000, signal: {} },
      { deadlineAt: 1000, extra: true },
      null,
    ])
      await expect(store.claim(input, limits as never)).rejects.toThrow(RangeError);
  });
});

// ---- TC-REL-REC-002-403 -------------------------------------------------------------------------------------------------------

describe("TC-REL-REC-002-403 the wait between two attempts of a transaction (the retry backoff) is bounded by the item too: the signal ends it at once, and a wait that would pass the item's deadline is not started (REL-REC-002, SPEC-150 sections 9 and 11, PR #175 review 4)", () => {
  // The fake pool answers without any I/O, so once the wait has ended only microtasks are left: the order against a real timer is not a race.
  // It is no evidence of PostgreSQL behaviour. Math.random is fixed near 1, so the waits of 40P01 are 100, 200 and 400 ms.
  const input = () => ({ checkoutAttemptRef: randomUUID(), execution: execution() });
  const deadlock = (onRollback: (count: number) => void = () => undefined) => {
    let rollbacks = 0;
    return createFakePool(({ sql }) => {
      if (sql === "ROLLBACK") onRollback(++rollbacks);
      return sql.includes("app.checkout_attempts") ? syntheticSqlstateError("40P01") : undefined;
    });
  };

  it("TC-REL-REC-002-403 the signal aborts during the third backoff (400 ms): the call ends there (unavailable), not when the wait is over, and no further attempt connects", async () => {
    const random = vi.spyOn(Math, "random").mockReturnValue(0.999);
    try {
      const controller = new AbortController();
      let abortedFor150: (value: string) => void = () => undefined;
      const stillWaiting = new Promise<string>((resolve) => {
        abortedFor150 = resolve;
      });
      const fake = deadlock((count) => {
        // After the ROLLBACK of the third attempt; the immediate runs once the backoff has started.
        if (count === 3)
          setImmediate(() => {
            controller.abort();
            setTimeout(() => abortedFor150("still waiting 150 ms after the abort"), 150);
          });
      });
      const running = storeOf(fake.pool).claim(input(), {
        deadlineAt: performance.now() + 10_000,
        signal: controller.signal,
      });
      expect(await Promise.race([running, stillWaiting])).toEqual({ status: "unavailable" });
      await running;
      expect(fake.connectAttempts()).toBe(3);
      expect(fake.clients.map((client) => client.releases)).toEqual([[false], [false], [false]]);
    } finally {
      random.mockRestore();
    }
  });

  it("TC-REL-REC-002-403 a backoff that would pass the item's deadline is not waited for: the call ends (unavailable) without a second attempt", async () => {
    const random = vi.spyOn(Math, "random").mockReturnValue(0.999);
    try {
      const fake = deadlock();
      expect(
        await storeOf(fake.pool).claim(input(), { deadlineAt: performance.now() + 90 }),
      ).toEqual({ status: "unavailable" });
      expect(fake.connectAttempts()).toBeLessThanOrEqual(1);
    } finally {
      random.mockRestore();
    }
  });

  it("TC-REL-REC-002-403 with a signal that does not abort the retries go on as before: four attempts, then unavailable", async () => {
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    try {
      const fake = deadlock();
      expect(
        await storeOf(fake.pool).claim(input(), {
          deadlineAt: performance.now() + 10_000,
          signal: new AbortController().signal,
        }),
      ).toEqual({ status: "unavailable" });
      expect(fake.connectAttempts()).toBe(4);
    } finally {
      random.mockRestore();
    }
  });
});

// ---- TC-REL-PAY-015-406 -------------------------------------------------------------------------------------------------------

describe("TC-REL-PAY-015-406 transaction B judges the Payment Deadline with clock_timestamp() read after every other check, directly before the writes: a deadline that passes while the resources are being checked is a Review, never a bind (SPEC-110 section 29 step 9, REL-PAY-015 item 4, PR #175 review 2)", () => {
  /** Payment Deadline of sessionFactsFor(attemptAtS(...)): created (S + 1 s) + 30 minutes. */
  const DEADLINE_INTERVAL = "1801 seconds";

  /**
   * The bind of an Attempt that started at S, with clock_timestamp() 1 microsecond before the Payment Deadline. Another session holds
   * app.entry_sales_allocations (ACCESS EXCLUSIVE), so the bind waits in the resource check; while it waits the database's clock moves to
   * exactly the deadline when `passDeadline`, then the table is let go (well inside lock_timeout).
   */
  async function bindWhileResourcesWait(
    attempt: ReconAttempt,
    passDeadline: boolean,
  ): Promise<{ outcome: Outcome; ids: ReturnType<typeof execution> }> {
    const ids = execution();
    const clockInstant = await shifted(admin, S, `${DEADLINE_INTERVAL} -1 microsecond`);
    const deadline = await shifted(admin, S, DEADLINE_INTERVAL);
    return withControlledClockTimestamp(
      { admin, runtimeUrl: reconUrl.href, ca, clockInstant },
      async (pool, clock) => {
        const locker = new Client({ connectionString: url as string });
        await locker.connect();
        try {
          await locker.query("BEGIN");
          await locker.query("LOCK TABLE app.entry_sales_allocations IN ACCESS EXCLUSIVE MODE");
          const running = storeOf(pool).bind({
            checkoutAttemptRef: attempt.ref,
            execution: ids,
            session: sessionFactsFor(attempt),
            lookup: { status: "complete" },
            lookupStartedAtMs: performance.now(),
          });
          expect(await untilBlockedAs(admin, [RECON_ROLE], 1)).toHaveLength(1);
          if (passDeadline) await clock.setClockInstant(deadline);
          await locker.query("COMMIT");
          return { outcome: (await running) as Outcome, ids };
        } finally {
          await locker.end();
        }
      },
    );
  }

  it("TC-REL-PAY-015-406 the Payment Deadline is reached while the bind waits in the resource check: PAYMENT_DEADLINE_PASSED (provider_status complete), the Order PREPARED -> REVIEW_REQUIRED with one Audit Event, no Binding, the Attempt UNKNOWN", async () => {
    const attempt = await attemptAtS("UNKNOWN");
    const { outcome, ids } = await bindWhileResourcesWait(attempt, true);
    const row = first(await readCases(admin, attempt));
    expect(outcome).toEqual({
      status: "review_required",
      orderRef: attempt.order.orderRef,
      caseRef: row.ref,
      reason: "PAY_CHECKOUT_RESULT_UNRESOLVED",
      condition: "PAYMENT_DEADLINE_PASSED",
      caseLifecycle: "OPEN",
      orderMovedToReview: true,
    });
    expect(row).toMatchObject({
      details: { condition: "PAYMENT_DEADLINE_PASSED", provider_status: "complete" },
    });
    const state = await checkoutState(admin, attempt.order);
    expect(state.order.state).toBe("REVIEW_REQUIRED");
    expect(state.bindings).toEqual([]);
    expect(first(state.attempts).result).toBe("UNKNOWN");
    expect(await readAudits(admin, ids.operationExecutionId)).toHaveLength(1);
  });

  it("TC-REL-PAY-015-406 the same wait with the clock still 1 microsecond before the Payment Deadline binds (the wait alone changes nothing)", async () => {
    const attempt = await attemptAtS("UNKNOWN");
    const { outcome } = await bindWhileResourcesWait(attempt, false);
    expect(outcome).toEqual({ status: "bound", orderRef: attempt.order.orderRef });
    expect((await readOrder(admin, attempt.order.orderRef)).state).toBe("AWAITING_PAYMENT");
  });

  it("TC-REL-PAY-015-406 the order of the conditions is still the specification's: a Payment Deadline that has passed and released resources together are PAYMENT_DEADLINE_PASSED, not RESOURCES_NOT_HELD", async () => {
    const attempt = await attemptAtS("UNKNOWN");
    await releaseAllocations(admin, attempt.order);
    const outcome = (await atClock(DEADLINE_INTERVAL, (pool) =>
      storeOf(pool).bind({
        checkoutAttemptRef: attempt.ref,
        execution: execution(),
        session: sessionFactsFor(attempt),
        lookup: { status: "complete" },
        lookupStartedAtMs: performance.now(),
      }),
    )) as Outcome;
    expect(outcome).toMatchObject({
      status: "review_required",
      condition: "PAYMENT_DEADLINE_PASSED",
    });
  });
});
