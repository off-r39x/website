// PR-L1-3b C1 (G3 DB, real PostgreSQL 17): the Checkout Attempt repository. prepareCheckoutAttempt() is transaction A of
// SPEC-110 §29 steps 1-5 (create or recover the one Checkout Attempt of a PREPARED Order), recordCheckoutAttemptResult()
// writes the provider outcome the service gets (FAILED / UNKNOWN), and bindCheckoutAndAwaitPayment() is transaction B of
// steps 8-11 (re-verify amount, currency and expiry, save the Payment Binding, move the Order PREPARED -> AWAITING_PAYMENT)
// (SPEC-070 §11-§13 and PAY-CHK-*, SPEC-100 §20-§21 and §46-§49, SPEC-150 §21 and REL-PAY-013, SPEC-170 TST-PAY-001..002).
// Plan: ref/planning/20261204-l1-3b-checkout-attempt-repo.md ("Test plan", PR-L1-3b). The specification text is the
// revision branch docs/spec-ucr-checkout-attempt (UCR-070-001, UCR-150-007, UCR-070-002): where the plan and that text
// differ, the text is the source (the new Rule ID REL-PAY-013 and the Karaoke expires_at <= usage_end, which this PR
// meets by refusing KARAOKE_PURCHASE Orders).
//
// The functions run as app_api_runtime over verified TLS (privileges of migrations 0011, 0013 and 0015). PREPARED Orders
// are created through the real purchase repository, every other state is written and read back on the administrator
// connection (TST-CON "fresh connection"), and each case owns its Event, Offerings and Profiles. No Provider is called
// at this layer: the repository takes no Stripe port, so there is no Provider postcondition (TST-CON-003: not
// applicable), and no audit event is written. Needs TEST_DATABASE_URL and TEST_DATABASE_CA and fails (does not skip)
// without them. Synthetic data only. Written before the implementation: until
// packages/db/src/transactions/checkout-attempt.ts exists, every case fails because the factory is missing.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import * as domain from "@off-r39x/domain";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createCheckoutAttemptRepository,
  type PrepareCheckoutAttemptInput,
} from "../../packages/db/src/index.ts";
import {
  auditEventCount,
  bindInput,
  checkoutIdempotency,
  checkoutState,
  expectStatus,
  forceAttempt,
  insertAttempt,
  keysOf,
  LIFETIME_SECONDS,
  MARGIN_SECONDS,
  movePeriod,
  type PreparedOrder,
  pinAttemptStart,
  readAttempts,
  readBindings,
  readOrder,
  recordRowsOf,
  recordsOf,
  releaseAllocations,
  seedKaraokeOrder,
  seedPreparedOrder,
  sessionFor,
  setOrderState,
  setPeriod,
  shifted,
  skewTotal,
  startAttempt,
  stringsOf,
  suspendSale,
} from "../harness/db/checkout-attempt-fixtures.ts";
import { recordCheckoutCalls } from "../harness/db/checkout-call-recorder.ts";
import { startCommitAcknowledgementDropProxy } from "../harness/db/commit-proxy.ts";
import {
  runtimePool,
  seedProfiles,
  settle,
  untilBlocked,
} from "../harness/db/entry-purchase-fixtures.ts";
import { createFakePool } from "../harness/db/fake-pool.ts";
import { withControlledClockTimestamp } from "../harness/db/fixed-statement-clock.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

let admin: Client;
let ca: string;
let pool: Pool;

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  await installSyntheticDirectory(admin);
  ca = await readFile(caPath as string, "utf8");
  pool = runtimePool(url as string, ca, 4);
});
afterAll(async () => {
  await pool?.end();
  await admin?.end();
});

const checkout = () => createCheckoutAttemptRepository(pool);

// The runtime role over the controlled clock (tests/harness/db/fixed-statement-clock.ts): the pool has one connection.
const runtimeUrl = new URL(url as string);
runtimeUrl.username = "app_api_runtime";
runtimeUrl.password = "";
runtimeUrl.search = "";
const controlled = <T>(
  clockInstant: string,
  fn: (clocked: Pool, clock: { setClockInstant(instant: string): Promise<void> }) => Promise<T>,
) => withControlledClockTimestamp({ admin, runtimeUrl: runtimeUrl.href, ca, clockInstant }, fn);

// Instants far from the real clock (2031), so a judgement that reads the real clock instead of clock_timestamp() gives
// another answer. S is the request start of an Attempt; D is the Payment Deadline of a Session created one second later.
const S = "2031-06-15 12:00:00.000000+00";
const S_SEC = Date.parse("2031-06-15T12:00:00Z") / 1000;

/**
 * A setup session locks the Order (or only the Attempt row) first; `call` starts; the helper waits until PostgreSQL
 * reports the runtime backend blocked on a lock (no sleep), reports the relation it waits on, runs `whileBlocked` (move
 * the clock), and commits the holder, all inside lock_timeout (1000 ms).
 */
async function waitingOnLock<T>(
  lock: { kind: "order"; orderId: string } | { kind: "attempt"; attemptRef: string },
  call: () => Promise<T>,
  whileBlocked: () => Promise<void>,
): Promise<{ value: T; waitingOn: string[] }> {
  const holder = new Client({ connectionString: url });
  await holder.connect();
  let pending: Promise<unknown> | undefined;
  try {
    await holder.query("BEGIN");
    if (lock.kind === "order")
      await holder.query("SELECT id FROM app.orders WHERE id = $1::bigint FOR UPDATE", [
        lock.orderId,
      ]);
    else
      await holder.query(
        "SELECT id FROM app.checkout_attempts WHERE public_ref = $1::uuid FOR UPDATE",
        [lock.attemptRef],
      );
    const settled = settle(call());
    pending = settled;
    const [pid] = await untilBlocked(admin, 1);
    // A backend that waits for a row lock holds the tuple lock of the relation it waits on.
    const waitingOn = (
      await admin.query(
        `SELECT c.relname AS rel FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
          WHERE l.pid = $1 AND l.locktype = 'tuple'`,
        [pid],
      )
    ).rows.map((row) => row.rel as string);
    await whileBlocked();
    await holder.query("COMMIT");
    const outcome = await settled;
    if (outcome.settled !== "value") throw new Error(`the call threw: ${outcome.message}`);
    return { value: outcome.value, waitingOn };
  } finally {
    await holder.query("ROLLBACK").catch(() => undefined);
    if (pending !== undefined) await pending;
    await holder.end().catch(() => undefined);
  }
}
const order = (options: Parameters<typeof seedPreparedOrder>[2] = {}) =>
  seedPreparedOrder(admin, pool, options);
const prepare = (o: PreparedOrder, extra: Partial<PrepareCheckoutAttemptInput> = {}) =>
  checkout().prepareCheckoutAttempt({
    orderRef: o.orderRef,
    principalProfileRef: o.profile.ref,
    ...extra,
  });
const bind = (o: PreparedOrder, attemptRef: string, session: Parameters<typeof bindInput>[2]) =>
  checkout().bindCheckoutAndAwaitPayment(bindInput(o, { attemptRef }, session));
const first = <T>(list: readonly T[], index = 0): T => {
  const value = list[index];
  if (value === undefined) throw new Error("fixture missing");
  return value;
};
const KEY_FORMAT = /^r39x-checkout-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// ---- TC-DB-PAY-001-002 -----------------------------------------------------------------------------------

describe("TC-DB-PAY-001-002 the first transaction A creates the one Checkout Attempt with its own Stripe idempotency key and hands the provider input back (DB-PAY-001, PAY-CHK-008, REL-PAY-003, PAY-ORD-005..008, SPEC-110 §29 steps 1-5)", () => {
  it("TC-DB-PAY-001-002 an Entry Order: start/created, attempt_no 1, PENDING, a random r39x-checkout key, the start time is the transaction time, and the snapshot is the Order's", async () => {
    const o = await order({ quantity: 2 });
    const auditBefore = await auditEventCount(admin);
    const orderBefore = await readOrder(admin, o.orderRef);

    const result = expectStatus(await prepare(o), "start");

    expect(result.mode).toBe("created");
    const attempts = await readAttempts(admin, o.orderId);
    expect(attempts).toHaveLength(1);
    const a = first(attempts);
    expect(a).toMatchObject({ attemptNo: 1, result: "PENDING", responseAt: null, errorCode: null });
    expect(a.key).toMatch(KEY_FORMAT);
    // provider_request_started_at is the transaction's own time, written before Stripe is called (plan D-3).
    expect(a.startedAt).not.toBeNull();
    expect(a.startedAt).toBe(a.createdAt);
    expect(a.startedSec).not.toBeNull();
    expect(result.attemptRef).toBe(a.ref);
    expect(result.request).toEqual({
      idempotencyKey: a.key,
      orderRef: o.orderRef,
      attemptRef: a.ref,
      currency: "JPY",
      lineItems: [{ name: "synthetic-entry-checkout", unitAmount: 3000, quantity: 2 }],
      expiresAt: (a.startedSec as number) + LIFETIME_SECONDS + MARGIN_SECONDS,
      businessCauseRef: o.causeKey,
    });
    // Nothing else is written: the Order and its Allocations stay, no Binding, no audit event, no Provider (no port).
    expect(await readOrder(admin, o.orderRef)).toEqual(orderBefore);
    expect(await readBindings(admin, o.orderId)).toEqual([]);
    expect(await auditEventCount(admin)).toBe(auditBefore);
  }, 30000);

  it("TC-DB-PAY-001-002 Goods and mixed Orders: the line items are the Order Items in line_no order with their snapshot name, unit amount and quantity, and they add up to the Order total", async () => {
    for (const kind of ["goods", "mixed"] as const) {
      const o = await order({ kind });
      const result = expectStatus(await prepare(o), "start");
      expect(result.request.lineItems).toEqual(o.lines);
      expect(result.request.lineItems).toHaveLength(kind === "mixed" ? 2 : 1);
      expect(
        result.request.lineItems.reduce((sum, line) => sum + line.unitAmount * line.quantity, 0),
      ).toBe(Number(o.total));
      expect(result.request.currency).toBe(o.currency);
      expect(result.request.businessCauseRef).toBe(o.causeKey);
    }
  }, 30000);

  it("TC-DB-PAY-001-002 an Attempt whose request has not started (PENDING, no start time) is resumed: start/resumed with the same key, and the start time is set", async () => {
    const o = await order();
    const ref = await insertAttempt(admin, o.orderId, {
      attemptNo: 1,
      result: "PENDING",
      startedSecondsAgo: null,
    });
    const before = first(await readAttempts(admin, o.orderId));

    const result = expectStatus(await prepare(o), "start");

    expect(result.mode).toBe("resumed");
    expect(result.attemptRef).toBe(ref);
    const attempts = await readAttempts(admin, o.orderId);
    expect(attempts).toHaveLength(1);
    const a = first(attempts);
    expect(a.key).toBe(before.key);
    expect(result.request.idempotencyKey).toBe(before.key);
    expect(a.startedAt).not.toBeNull();
    expect(a.result).toBe("PENDING");
    expect(result.request.expiresAt).toBe(
      (a.startedSec as number) + LIFETIME_SECONDS + MARGIN_SECONDS,
    );
    // A second call now sees a request that is running (Q8), and does not start another one.
    expect(expectStatus(await prepare(o), "in_progress").attemptRef).toBe(ref);
    expect(await readAttempts(admin, o.orderId)).toEqual(attempts);
  }, 30000);
});

// ---- TC-REL-PAY-004-001 ----------------------------------------------------------------------------------

describe("TC-REL-PAY-004-001 an Attempt with an unknown result is never replaced: no new Attempt, no new key, nothing written (REL-PAY-004, PAY-CHK-009, REL-GEN-008, DEV-PAY-002, DEV-REL-008)", () => {
  it("TC-REL-PAY-004-001 UNKNOWN (fresh or old) and a SUCCEEDED Attempt with no Binding answer unresolved, the Attempt stays the only one, and its key and updated_at do not change", async () => {
    const cases = [
      { result: "UNKNOWN", startedSecondsAgo: 5 },
      { result: "UNKNOWN", startedSecondsAgo: 3600 },
      { result: "SUCCEEDED", startedSecondsAgo: 120 },
    ] as const;
    for (const c of cases) {
      const o = await order();
      const start = await startAttempt(checkout(), o);
      await forceAttempt(admin, start.attemptRef, {
        result: c.result,
        startedSecondsAgo: c.startedSecondsAgo,
      });
      const before = await checkoutState(admin, o);
      for (let call = 0; call < 2; call += 1) {
        expect(await prepare(o)).toEqual({
          status: "unresolved",
          attemptRef: start.attemptRef,
          creationResult: c.result,
          converted: false,
        });
      }
      expect(await checkoutState(admin, o)).toEqual(before);
      expect(before.attempts).toHaveLength(1);
    }
  }, 60000);
});

// ---- TC-REL-PAY-013-001 ----------------------------------------------------------------------------------

describe("TC-REL-PAY-013-001 a PENDING Attempt older than 60 seconds is turned into UNKNOWN in the same transaction; a younger one is left alone (REL-PAY-013, UCR-150-007, REL-PAY-005, SPEC-110 §29 step 4, plan Q2 and Q8)", () => {
  it("TC-REL-PAY-013-001 a request that started 30 and 55 seconds ago is in_progress and nothing is written", async () => {
    for (const ago of [1, 30, 55]) {
      const o = await order();
      const start = await startAttempt(checkout(), o);
      await forceAttempt(admin, start.attemptRef, { startedSecondsAgo: ago });
      const before = await checkoutState(admin, o);
      expect(await prepare(o)).toEqual({ status: "in_progress", attemptRef: start.attemptRef });
      expect(await checkoutState(admin, o)).toEqual(before);
    }
  }, 60000);

  // The boundary on a controlled clock_timestamp() (REL-PAY-013, Acceptance 57, SPEC-110 §29 step 4): exactly 60 seconds,
  // and one microsecond less, is in_progress and writes nothing; one microsecond over 60 seconds is UNKNOWN (converted).
  // The clock is 2031-06-15 12:00:00 and the request start is placed at an exact distance before it, so a judgement that
  // reads the real clock (2026) finds the request started in the future and answers in_progress every time.
  const CLOCK = "2031-06-15 12:00:00.000000+00";
  const cases = [
    { elapsed: "60 seconds", expected: "in_progress" },
    { elapsed: "59.999999 seconds", expected: "in_progress" },
    { elapsed: "60.000001 seconds", expected: "unresolved" },
  ] as const;
  for (const c of cases) {
    it(`TC-REL-PAY-013-001 the 60 second boundary: a request started ${c.elapsed} before clock_timestamp() is ${c.expected}`, async () => {
      const o = await order();
      const start = await startAttempt(checkout(), o);
      // The request start is placed at an exact distance before the instant clock_timestamp() returns.
      await admin.query(
        `UPDATE app.checkout_attempts SET provider_request_started_at = $2::timestamptz - $3::interval
              WHERE public_ref = $1::uuid`,
        [start.attemptRef, CLOCK, c.elapsed],
      );
      const before = await checkoutState(admin, o);
      await controlled(CLOCK, async (clocked) => {
        const result = await createCheckoutAttemptRepository(clocked).prepareCheckoutAttempt({
          orderRef: o.orderRef,
          principalProfileRef: o.profile.ref,
        });
        if (c.expected === "in_progress")
          expect(result, c.elapsed).toEqual({
            status: "in_progress",
            attemptRef: start.attemptRef,
          });
        else
          expect(result, c.elapsed).toEqual({
            status: "unresolved",
            attemptRef: start.attemptRef,
            creationResult: "UNKNOWN",
            converted: true,
          });
      });
      const after = await checkoutState(admin, o);
      if (c.expected === "in_progress") expect(after, c.elapsed).toEqual(before);
      else {
        expect(first(after.attempts).result, c.elapsed).toBe("UNKNOWN");
        expect(after.attempts, c.elapsed).toHaveLength(1);
      }
    }, 30000);
  }

  it("TC-REL-PAY-013-001 a request that started 65 seconds ago becomes UNKNOWN (converted), keeps its key and start time, and no new Attempt is created; the next call is plain unresolved", async () => {
    const o = await order();
    const start = await startAttempt(checkout(), o);
    await forceAttempt(admin, start.attemptRef, { startedSecondsAgo: 65 });
    const before = first((await checkoutState(admin, o)).attempts);

    expect(await prepare(o)).toEqual({
      status: "unresolved",
      attemptRef: start.attemptRef,
      creationResult: "UNKNOWN",
      converted: true,
    });

    const state = await checkoutState(admin, o);
    expect(state.attempts).toHaveLength(1);
    const after = first(state.attempts);
    expect(after).toMatchObject({
      result: "UNKNOWN",
      key: before.key,
      startedAt: before.startedAt,
      responseAt: null,
    });
    expect(after.updatedAt).not.toBe(before.updatedAt);
    expect(state.order.state).toBe("PREPARED");
    expect(state.bindings).toEqual([]);

    expect(await prepare(o)).toEqual({
      status: "unresolved",
      attemptRef: start.attemptRef,
      creationResult: "UNKNOWN",
      converted: false,
    });
    expect(await checkoutState(admin, o)).toEqual(state);
  }, 30000);

  it("TC-REL-PAY-013-001 the result of the late request is still accepted after the conversion: bind takes the UNKNOWN Attempt (UCR-150-007, plan D-6)", async () => {
    const o = await order();
    const start = await startAttempt(checkout(), o);
    await forceAttempt(admin, start.attemptRef, { startedSecondsAgo: 65 });
    // The late request carries the expires_at of the start it was sent from (the stored one, UCR-070-001).
    const startedSec = first(await readAttempts(admin, o.orderId)).startedSec as number;
    const session = await sessionFor(admin, o, start, {
      createdAt: startedSec + 1,
      expiresAt: startedSec + LIFETIME_SECONDS + MARGIN_SECONDS,
    });
    expect(expectStatus(await prepare(o), "unresolved").converted).toBe(true);

    expectStatus(await bind(o, start.attemptRef, session), "bound");

    const state = await checkoutState(admin, o);
    expect(state.order.state).toBe("AWAITING_PAYMENT");
    expect(first(state.attempts).result).toBe("SUCCEEDED");
    expect(state.bindings).toHaveLength(1);
  }, 30000);
});

// ---- TC-REL-PAY-013-002 ----------------------------------------------------------------------------------

describe("TC-REL-PAY-013-002 prepare reads the monotonic clock once before it opens the transaction and hands back the deadline of the provider call (REL-PAY-013, SPEC-150 §21.1, SPEC-110 §29 step 6, plan D-9)", () => {
  const M = 5_000_000;
  const BUDGET = 30_000;
  const snapshotKeys = [
    "attemptRef",
    "businessCauseRef",
    "currency",
    "expiresAt",
    "idempotencyKey",
    "lineItems",
    "orderRef",
  ];
  const recorded = (options: Parameters<typeof recordCheckoutCalls>[1] = {}) =>
    recordCheckoutCalls(pool, { monotonicValues: [M], ...options });
  const prepareOn = (rec: ReturnType<typeof recordCheckoutCalls>, o: PreparedOrder) =>
    createCheckoutAttemptRepository(rec.pool, {
      monotonicNow: rec.monotonicNow,
    }).prepareCheckoutAttempt({ orderRef: o.orderRef, principalProfileRef: o.profile.ref });

  it("TC-REL-PAY-013-002 the budget of the provider call is 30 seconds in total (SPEC-150 §21.1)", () => {
    expect(domain.CHECKOUT_PROVIDER_CALL_BUDGET_MS).toBe(30_000);
  });

  it("TC-REL-PAY-013-002 created, resumed and new_attempt carry providerCallDeadlineMs = the value read before BEGIN + 30,000, the one read of the clock comes first, and the snapshot does not hold it", async () => {
    const fresh = await order();
    const resumed = await order();
    await insertAttempt(admin, resumed.orderId, {
      attemptNo: 1,
      result: "PENDING",
      startedSecondsAgo: null,
    });
    const again = await order();
    const startAgain = await startAttempt(checkout(), again);
    await forceAttempt(admin, startAgain.attemptRef, {
      result: "FAILED",
      errorCode: "TEMPORARY_FAILURE",
      responded: true,
    });
    for (const [mode, o] of [
      ["created", fresh],
      ["resumed", resumed],
      ["new_attempt", again],
    ] as const) {
      const rec = recorded();
      const result = expectStatus(await prepareOn(rec, o), "start");
      expect(result.mode, mode).toBe(mode);
      expect(result.providerCallDeadlineMs, mode).toBe(M + BUDGET);
      expect(rec.monotonicReads, mode).toEqual([M]);
      expect(rec.labels()[0], `${mode}: the clock is read before anything is sent`).toBe("MONO");
      expect(rec.labels().indexOf("MONO")).toBeLessThan(rec.labels().indexOf("BEGIN"));
      expect(rec.count("MONO"), mode).toBe(1);
      expect(
        Object.keys(result.request).sort(),
        `${mode}: the snapshot is the provider input only`,
      ).toEqual(snapshotKeys);
    }
  }, 60000);

  it("TC-REL-PAY-013-002 every other answer reads the clock before BEGIN too, but carries no deadline: in_progress, unresolved, state_conflict, not_found and not_activatable", async () => {
    const running = await order();
    await startAttempt(checkout(), running);
    const unknown = await order();
    const startUnknown = await startAttempt(checkout(), unknown);
    await forceAttempt(admin, startUnknown.attemptRef, { result: "UNKNOWN" });
    const conflict = await order();
    await setOrderState(admin, conflict.orderRef, "CANCELED");
    const released = await order();
    await releaseAllocations(admin, released);
    const stranger = await order();
    for (const [name, o, expected] of [
      ["in_progress", running, "in_progress"],
      ["unresolved", unknown, "unresolved"],
      ["state_conflict", conflict, "state_conflict"],
      ["not_activatable", released, "not_activatable"],
    ] as const) {
      const rec = recorded();
      const result = await prepareOn(rec, o);
      expect(result.status, name).toBe(expected);
      expect(result, name).not.toHaveProperty("providerCallDeadlineMs");
      expect(rec.count("MONO"), name).toBe(1);
      expect(rec.labels().indexOf("MONO")).toBeLessThan(rec.labels().indexOf("BEGIN"));
    }
    const rec = recorded();
    const notFound = await createCheckoutAttemptRepository(rec.pool, {
      monotonicNow: rec.monotonicNow,
    }).prepareCheckoutAttempt({
      orderRef: stranger.orderRef,
      principalProfileRef: running.profile.ref,
    });
    expect(notFound).toEqual({ status: "not_found" });
    expect(rec.count("MONO")).toBe(1);
  }, 60000);

  it("TC-REL-PAY-013-002 an active Checkout reads the clock once before BEGIN (the anchor, no deadline) and once more after the Order lock (the URL-return deadline, plan D-11)", async () => {
    const o = await order();
    const start = await startAttempt(checkout(), o);
    expectStatus(await bind(o, start.attemptRef, await sessionFor(admin, o, start)), "bound");
    const rec = recorded({ monotonicValues: [M, M + 777] });
    const result = expectStatus(await prepareOn(rec, o), "active");
    expect(result).not.toHaveProperty("providerCallDeadlineMs");
    expect(rec.monotonicReads).toEqual([M, M + 777]);
    const labels = rec.labels();
    expect(labels.indexOf("MONO")).toBeLessThan(labels.indexOf("BEGIN"));
    expect(labels.lastIndexOf("MONO")).toBeGreaterThan(labels.indexOf("LOCK_ORDER"));
  }, 30000);

  it("TC-REL-PAY-013-002 a retry of the transaction (40001) does not read the clock again: the deadline is the first value, which is earlier than the retry", async () => {
    const o = await order();
    const rec = recorded({
      monotonicValues: [M, M + 5000, M + 9000],
      failOnce: { when: (label) => label === "INSERT_ATTEMPT", code: "40001" },
    });
    const result = expectStatus(await prepareOn(rec, o), "start");
    expect(rec.attempts()).toBe(2);
    expect(rec.monotonicReads).toEqual([M]);
    expect(result.providerCallDeadlineMs).toBe(M + BUDGET);
    expect(await readAttempts(admin, o.orderId)).toHaveLength(1);
  }, 30000);

  it("TC-REL-PAY-013-002 an invalid input is a RangeError before the clock is read and before a connection is opened; a clock that is not a finite number is a defect and writes nothing", async () => {
    const fake = createFakePool();
    const rec = recordCheckoutCalls(fake.pool, { monotonicValues: [M] });
    const bad = createCheckoutAttemptRepository(rec.pool, { monotonicNow: rec.monotonicNow });
    await expect(
      bad.prepareCheckoutAttempt({ orderRef: "order-1", principalProfileRef: "x" }),
    ).rejects.toBeInstanceOf(RangeError);
    expect(rec.count("MONO")).toBe(0);
    expect(fake.connectAttempts()).toBe(0);

    for (const value of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const o = await order();
      const repo = createCheckoutAttemptRepository(pool, { monotonicNow: () => value });
      await expect(
        repo.prepareCheckoutAttempt({ orderRef: o.orderRef, principalProfileRef: o.profile.ref }),
      ).rejects.toThrow();
      expect(await readAttempts(admin, o.orderId), String(value)).toEqual([]);
    }
  }, 30000);

  it("TC-REL-PAY-013-002 the second argument of the factory holds nothing but monotonicNow (a function); without it the clock is the process's own and the deadline is a finite number", async () => {
    expect(() => createCheckoutAttemptRepository(pool, { clock: () => 1 } as never)).toThrow(
      RangeError,
    );
    expect(() =>
      createCheckoutAttemptRepository(pool, { monotonicNow: "performance.now" } as never),
    ).toThrow(RangeError);
    expect(() =>
      createCheckoutAttemptRepository(pool, { monotonicNow: () => 1, extra: 1 } as never),
    ).toThrow(RangeError);

    const o = await order();
    const result = expectStatus(await prepare(o), "start");
    expect(Number.isFinite(result.providerCallDeadlineMs)).toBe(true);
    expect(result.providerCallDeadlineMs).toBeGreaterThanOrEqual(BUDGET);
  }, 30000);
});

// ---- TC-REL-PAY-013-003 ----------------------------------------------------------------------------------

describe("TC-REL-PAY-013-003 the 60 second judgement reads clock_timestamp() in a statement of its own after the Order and Attempt locks, so a wait for a lock counts (REL-PAY-013, Acceptance 57, SPEC-110 §29 step 4, SPEC-100 §48, TST-CON-001, plan D-12)", () => {
  async function pendingAtStart() {
    const o = await order();
    const start = await startAttempt(checkout(), o);
    await pinAttemptStart(admin, start.attemptRef, S);
    return { o, start };
  }
  const call = (repo: ReturnType<typeof createCheckoutAttemptRepository>, o: PreparedOrder) =>
    repo.prepareCheckoutAttempt({ orderRef: o.orderRef, principalProfileRef: o.profile.ref });

  for (const lock of ["order", "attempt"] as const) {
    it(`TC-REL-PAY-013-003 (${lock === "order" ? "a" : "b"}) the ${lock} row is locked elsewhere while the clock is 59 seconds after the request start: when the lock is released at 60.000001 seconds the Attempt is turned into UNKNOWN (converted); at 59 seconds it stays PENDING (in_progress)`, async () => {
      const at59 = await shifted(admin, S, "59 seconds");
      const at60 = await shifted(admin, S, "60.000001 seconds");
      for (const advance of [true, false]) {
        const { o, start } = await pendingAtStart();
        const before = await checkoutState(admin, o);
        const auditBefore = await auditEventCount(admin);
        await controlled(at59, async (clocked, clock) => {
          const rec = recordCheckoutCalls(clocked);
          const repo = createCheckoutAttemptRepository(rec.pool, {
            monotonicNow: rec.monotonicNow,
          });
          const { value, waitingOn } = await waitingOnLock(
            lock === "order"
              ? { kind: "order", orderId: o.orderId }
              : { kind: "attempt", attemptRef: start.attemptRef },
            () => call(repo, o),
            async () => {
              if (lock === "attempt")
                // The call already holds the Order row lock: the Attempt lock comes second (SPEC-100 §47).
                await expect(
                  admin.query("SELECT 1 FROM app.orders WHERE id = $1::bigint FOR UPDATE NOWAIT", [
                    o.orderId,
                  ]),
                ).rejects.toMatchObject({ code: "55P03" });
              if (advance) await clock.setClockInstant(at60);
            },
          );
          expect(waitingOn).toEqual([lock === "order" ? "orders" : "checkout_attempts"]);
          if (advance)
            expect(value).toEqual({
              status: "unresolved",
              attemptRef: start.attemptRef,
              creationResult: "UNKNOWN",
              converted: true,
            });
          else expect(value).toEqual({ status: "in_progress", attemptRef: start.attemptRef });
          expect(rec.attempts(), "no retry: the wait ended inside lock_timeout").toBe(1);
        });
        const after = await checkoutState(admin, o);
        expect(after.attempts, "never a second Attempt or key").toHaveLength(1);
        expect(first(after.attempts).key).toBe(first(before.attempts).key);
        if (advance) expect(first(after.attempts).result).toBe("UNKNOWN");
        else expect(after).toEqual(before);
        expect(after.bindings).toEqual([]);
        expect(await auditEventCount(admin)).toBe(auditBefore);
      }
    }, 60000);
  }

  it("TC-REL-PAY-013-003 (c) a PENDING Attempt with a start is judged by one statement that reads clock_timestamp() after the Attempt lock (the lock statement does not read it); the other branches read it never", async () => {
    const at59 = await shifted(admin, S, "59 seconds");
    const pending = await pendingAtStart();
    const created = await order();
    const resumed = await order();
    await insertAttempt(admin, resumed.orderId, {
      attemptNo: 1,
      result: "PENDING",
      startedSecondsAgo: null,
    });
    const unknown = await order();
    const startUnknown = await startAttempt(checkout(), unknown);
    await forceAttempt(admin, startUnknown.attemptRef, { result: "UNKNOWN" });
    const succeeded = await order();
    const startSucceeded = await startAttempt(checkout(), succeeded);
    await forceAttempt(admin, startSucceeded.attemptRef, { result: "SUCCEEDED", responded: true });

    await controlled(at59, async (clocked) => {
      for (const [name, o, reads, expected] of [
        ["PENDING with a start", pending.o, 1, "in_progress"],
        ["no Attempt yet", created, 0, "start"],
        ["PENDING without a start", resumed, 0, "start"],
        ["UNKNOWN", unknown, 0, "unresolved"],
        ["SUCCEEDED without a Binding", succeeded, 0, "unresolved"],
      ] as const) {
        const rec = recordCheckoutCalls(clocked);
        const result = await call(
          createCheckoutAttemptRepository(rec.pool, { monotonicNow: rec.monotonicNow }),
          o,
        );
        expect(result.status, name).toBe(expected);
        expect(rec.count("CLOCK"), `${name}: statements that read clock_timestamp()`).toBe(reads);
        expect(rec.count("MONO"), `${name}: the monotonic clock is read for the anchor only`).toBe(
          1,
        );
        expect(rec.attempts(), name).toBe(1);
        const labels = rec.labels();
        expect(labels, `${name}: the lock statement does not read the clock`).not.toContain(
          "LOCK_ATTEMPT+CLOCK",
        );
        expect(labels, `${name}: the Order lock statement does not read the clock`).not.toContain(
          "LOCK_ORDER+CLOCK",
        );
        if (reads === 1)
          expect(labels.indexOf("CLOCK")).toBeGreaterThan(labels.indexOf("LOCK_ATTEMPT"));
      }
    });
  }, 60000);
});

// ---- TC-PAY-CHK-010-001 ----------------------------------------------------------------------------------

describe("TC-PAY-CHK-010-001 after a FAILED Attempt a new one is created only while the sales period and sale control still hold (PAY-CHK-010, UCR-070-002, SPEC-070 §13, BR-SAL-003, BR-SAL-007, PAY-ORD-008)", () => {
  async function failed(options: Parameters<typeof order>[0] = {}) {
    const o = await order(options);
    const start = await startAttempt(checkout(), o);
    await forceAttempt(admin, start.attemptRef, {
      result: "FAILED",
      errorCode: "TEMPORARY_FAILURE",
      responded: true,
    });
    return { o, start, firstAttempt: first(await readAttempts(admin, o.orderId)) };
  }

  it("TC-PAY-CHK-010-001 a sold, HELD Order: start/new_attempt, attempt_no 2, a different key, the first Attempt stays FAILED, and the snapshot keeps the Order Item price although the Offering price changed", async () => {
    const { o, start, firstAttempt } = await failed();
    await admin.query(
      "UPDATE app.entry_ticket_offerings SET unit_amount = 9999 WHERE id = $1::bigint",
      [o.offering?.id],
    );

    const result = expectStatus(await prepare(o), "start");

    expect(result.mode).toBe("new_attempt");
    expect(result.attemptRef).not.toBe(start.attemptRef);
    const attempts = await readAttempts(admin, o.orderId);
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toEqual(firstAttempt);
    expect(attempts[1]).toMatchObject({ attemptNo: 2, result: "PENDING", ref: result.attemptRef });
    expect(attempts[1]?.key).toMatch(KEY_FORMAT);
    expect(attempts[1]?.key).not.toBe(firstAttempt.key);
    expect(result.request.idempotencyKey).toBe(attempts[1]?.key);
    expect(result.request.lineItems).toEqual(o.lines);
    expect((await readOrder(admin, o.orderRef)).state).toBe("PREPARED");
  }, 30000);

  it("TC-PAY-CHK-010-001 an Offering whose whole capacity this Order holds still gives a new Attempt (the capacity is not counted again)", async () => {
    const { o } = await failed({ quantity: 2, capacity: 2 });
    const result = expectStatus(await prepare(o), "start");
    expect(result.mode).toBe("new_attempt");
    expect(await readAttempts(admin, o.orderId)).toHaveLength(2);
  }, 30000);

  it("TC-PAY-CHK-010-001 suspended sale, a period that has not begun and a period that has ended each give not_activatable (SALES_RULE) and write nothing; a suspended Goods line in a mixed Order does too", async () => {
    const stops: {
      name: string;
      kind: "entry" | "mixed";
      apply: (o: PreparedOrder) => Promise<void>;
    }[] = [
      {
        name: "suspended",
        kind: "entry",
        apply: (o) => suspendSale(admin, { kind: "entry", id: o.offering?.id as string }),
      },
      {
        name: "not yet on sale",
        kind: "entry",
        apply: (o) =>
          movePeriod(
            admin,
            { kind: "entry", id: o.offering?.id as string },
            { startsIn: "1 hour", endsIn: "2 hours" },
          ),
      },
      {
        name: "sale ended",
        kind: "entry",
        apply: (o) =>
          movePeriod(
            admin,
            { kind: "entry", id: o.offering?.id as string },
            { startsIn: "-2 hours", endsIn: "-1 hour" },
          ),
      },
      {
        name: "goods suspended",
        kind: "mixed",
        apply: (o) => suspendSale(admin, { kind: "goods", id: o.goods?.id as string }),
      },
      {
        name: "goods sale ended",
        kind: "mixed",
        apply: (o) =>
          movePeriod(
            admin,
            { kind: "goods", id: o.goods?.id as string },
            { startsIn: "-2 hours", endsIn: "-1 hour" },
          ),
      },
    ];
    for (const stop of stops) {
      const { o } = await failed({ kind: stop.kind });
      await stop.apply(o);
      const before = await checkoutState(admin, o);
      expect(await prepare(o), stop.name).toEqual({
        status: "not_activatable",
        reason: "SALES_RULE",
      });
      expect(await checkoutState(admin, o), stop.name).toEqual(before);
      expect(before.attempts).toHaveLength(1);
    }
  }, 60000);

  // The sales period is half-open (SPEC-170 §32: the start included, the end not) and is judged at the clock_timestamp()
  // that is read once after the locks (SPEC-110 §29 step 4, plan D-12). T is far from the real clock (2031), so a
  // judgement that reads the real clock sees every period as not begun.
  const T = "2031-06-15 12:00:00.000000+00";

  it("TC-PAY-CHK-010-001 the boundary at clock_timestamp(): a period that starts at T and one that ends one microsecond after T give new_attempt; one that starts one microsecond after T and one that ends at T give not_activatable (SALES_RULE) and write nothing", async () => {
    const hourBefore = await shifted(admin, T, "-1 hour");
    const hourAfter = await shifted(admin, T, "1 hour");
    const microAfter = await shifted(admin, T, "1 microsecond");
    const cases = [
      { name: "starts at T", startsAt: T, endsAt: hourAfter, expected: "new_attempt" },
      {
        name: "ends 1 us after T",
        startsAt: hourBefore,
        endsAt: microAfter,
        expected: "new_attempt",
      },
      {
        name: "starts 1 us after T",
        startsAt: microAfter,
        endsAt: hourAfter,
        expected: "SALES_RULE",
      },
      { name: "ends at T", startsAt: hourBefore, endsAt: T, expected: "SALES_RULE" },
    ] as const;
    for (const c of cases) {
      const { o } = await failed();
      await setPeriod(
        admin,
        { kind: "entry", id: o.offering?.id as string },
        { startsAt: c.startsAt, endsAt: c.endsAt },
      );
      const before = await checkoutState(admin, o);
      await controlled(T, async (clocked) => {
        const rec = recordCheckoutCalls(clocked);
        const result = await createCheckoutAttemptRepository(rec.pool, {
          monotonicNow: rec.monotonicNow,
        }).prepareCheckoutAttempt({ orderRef: o.orderRef, principalProfileRef: o.profile.ref });
        if (c.expected === "new_attempt")
          expect(expectStatus(result, "start").mode, c.name).toBe("new_attempt");
        else expect(result, c.name).toEqual({ status: "not_activatable", reason: "SALES_RULE" });
        expect(rec.count("CLOCK"), `${c.name}: one statement reads clock_timestamp()`).toBe(1);
        expect(rec.labels().indexOf("CLOCK"), c.name).toBeGreaterThan(
          rec.labels().indexOf("LOCK_ATTEMPT"),
        );
        expect(rec.attempts(), c.name).toBe(1);
      });
      const after = await checkoutState(admin, o);
      if (c.expected === "new_attempt") expect(after.attempts, c.name).toHaveLength(2);
      else expect(after, c.name).toEqual(before);
    }
  }, 120000);

  it("TC-PAY-CHK-010-001 every Item is judged at one time: a mixed Order whose Entry period holds at T but whose Goods period ends at T (or the other way round) is SALES_RULE; both holding is new_attempt", async () => {
    const hourBefore = await shifted(admin, T, "-1 hour");
    const hourAfter = await shifted(admin, T, "1 hour");
    const microAfter = await shifted(admin, T, "1 microsecond");
    const cases = [
      {
        name: "goods ends at T",
        entry: [hourBefore, hourAfter],
        goods: [hourBefore, T],
        expected: "SALES_RULE",
      },
      {
        name: "entry ends at T",
        entry: [hourBefore, T],
        goods: [hourBefore, hourAfter],
        expected: "SALES_RULE",
      },
      {
        name: "both hold",
        entry: [hourBefore, hourAfter],
        goods: [hourBefore, microAfter],
        expected: "new_attempt",
      },
    ] as const;
    for (const c of cases) {
      const { o } = await failed({ kind: "mixed" });
      await setPeriod(
        admin,
        { kind: "entry", id: o.offering?.id as string },
        { startsAt: c.entry[0], endsAt: c.entry[1] },
      );
      await setPeriod(
        admin,
        { kind: "goods", id: o.goods?.id as string },
        { startsAt: c.goods[0], endsAt: c.goods[1] },
      );
      const before = await checkoutState(admin, o);
      await controlled(T, async (clocked) => {
        const rec = recordCheckoutCalls(clocked);
        const result = await createCheckoutAttemptRepository(rec.pool, {
          monotonicNow: rec.monotonicNow,
        }).prepareCheckoutAttempt({ orderRef: o.orderRef, principalProfileRef: o.profile.ref });
        if (c.expected === "new_attempt")
          expect(expectStatus(result, "start").mode, c.name).toBe("new_attempt");
        else expect(result, c.name).toEqual({ status: "not_activatable", reason: "SALES_RULE" });
        expect(rec.count("CLOCK"), `${c.name}: one read for all Items`).toBe(1);
      });
      if (c.expected === "SALES_RULE")
        expect(await checkoutState(admin, o), c.name).toEqual(before);
    }
  }, 120000);

  it("TC-PAY-CHK-010-001 a wait for the Order lock counts: the clock is T minus one second when the call starts and T when the lock is released, and the period that ends at T is judged ended (SALES_RULE, nothing written); left at T minus one second it is new_attempt", async () => {
    const hourBefore = await shifted(admin, T, "-1 hour");
    const beforeT = await shifted(admin, T, "-1 second");
    for (const advance of [true, false]) {
      const { o } = await failed();
      await setPeriod(
        admin,
        { kind: "entry", id: o.offering?.id as string },
        { startsAt: hourBefore, endsAt: T },
      );
      const before = await checkoutState(admin, o);
      const auditBefore = await auditEventCount(admin);
      await controlled(beforeT, async (clocked, clock) => {
        const rec = recordCheckoutCalls(clocked);
        const repo = createCheckoutAttemptRepository(rec.pool, { monotonicNow: rec.monotonicNow });
        const { value, waitingOn } = await waitingOnLock(
          { kind: "order", orderId: o.orderId },
          () =>
            repo.prepareCheckoutAttempt({
              orderRef: o.orderRef,
              principalProfileRef: o.profile.ref,
            }),
          async () => {
            if (advance) await clock.setClockInstant(T);
          },
        );
        expect(waitingOn).toEqual(["orders"]);
        if (advance) expect(value).toEqual({ status: "not_activatable", reason: "SALES_RULE" });
        else expect(expectStatus(value, "start").mode).toBe("new_attempt");
        expect(rec.attempts(), "no retry").toBe(1);
        expect(rec.count("CLOCK")).toBe(1);
      });
      const after = await checkoutState(admin, o);
      if (advance) expect(after).toEqual(before);
      else expect(after.attempts).toHaveLength(2);
      expect(await auditEventCount(admin)).toBe(auditBefore);
    }
  }, 60000);
});

// ---- TC-PAY-CHK-012-001 ----------------------------------------------------------------------------------

describe("TC-PAY-CHK-012-001 transaction A answers the Order's current state: an active Checkout, a state conflict, or not found (PAY-CHK-012, REL-PAY-006, PAY-IDM-002, SPEC-110 §29 steps 1-3)", () => {
  it("TC-PAY-CHK-012-001 an AWAITING_PAYMENT Order answers active with the Binding's Session ID and deadline, usable while the deadline is ahead, and writes nothing", async () => {
    const o = await order();
    const start = await startAttempt(checkout(), o);
    const session = await sessionFor(admin, o, start);
    expectStatus(await bind(o, start.attemptRef, session), "bound");
    const binding = first(await readBindings(admin, o.orderId));
    const before = await checkoutState(admin, o);

    const result = expectStatus(await prepare(o), "active");

    expect(result).toEqual({
      status: "active",
      orderRef: o.orderRef,
      attemptRef: start.attemptRef,
      sessionId: session.sessionId,
      paymentDeadline: new Date(binding.deadlineMs).toISOString(),
      usable: true,
      // The value is checked at a controlled clock in TC-PAY-CHK-003-003.
      urlReturnDeadlineMs: expect.any(Number),
    });
    expect(await checkoutState(admin, o)).toEqual(before);
    expect(await readAttempts(admin, o.orderId)).toHaveLength(1);
  }, 30000);

  it("TC-PAY-CHK-012-001 once the Payment Deadline is behind the database clock the same Binding is still active but not usable", async () => {
    const o = await order();
    const start = await startAttempt(checkout(), o);
    expectStatus(await bind(o, start.attemptRef, await sessionFor(admin, o, start)), "bound");
    await admin.query(
      `UPDATE app.payment_bindings SET checkout_session_created_at = date_trunc('second', now()) - interval '31 minutes'
        WHERE order_id = $1::bigint`,
      [o.orderId],
    );
    const before = await checkoutState(admin, o);

    const result = expectStatus(await prepare(o), "active");

    expect(result.usable).toBe(false);
    expect(result.paymentDeadline).toBe(new Date(first(before.bindings).deadlineMs).toISOString());
    expect(await checkoutState(admin, o)).toEqual(before);
  }, 30000);

  it("TC-PAY-CHK-012-001 CONFIRMED, PAYMENT_FAILED, CANCELED, EXPIRED and REVIEW_REQUIRED answer state_conflict with the state, and no Attempt is created", async () => {
    for (const state of [
      "CONFIRMED",
      "PAYMENT_FAILED",
      "CANCELED",
      "EXPIRED",
      "REVIEW_REQUIRED",
    ] as const) {
      const o = await order();
      await setOrderState(admin, o.orderRef, state);
      const before = await checkoutState(admin, o);
      expect(await prepare(o), state).toEqual({ status: "state_conflict", state });
      expect(await checkoutState(admin, o), state).toEqual(before);
      expect(before.attempts).toEqual([]);
    }
  }, 60000);

  it("TC-PAY-CHK-012-001 another Customer's Order and a reference that does not exist both answer not_found, and no Attempt is created", async () => {
    const o = await order();
    const [stranger] = await seedProfiles(admin, 1);
    const before = await checkoutState(admin, o);
    expect(await prepare(o, { principalProfileRef: (stranger as { ref: string }).ref })).toEqual({
      status: "not_found",
    });
    expect(await prepare(o, { orderRef: randomUUID() })).toEqual({ status: "not_found" });
    expect(await checkoutState(admin, o)).toEqual(before);
    expect(before.attempts).toEqual([]);
  }, 30000);
});

// ---- TC-PAY-CHK-013-001 ----------------------------------------------------------------------------------

describe("TC-PAY-CHK-013-001 a Checkout is started or bound only while every Allocation and Goods Order Item is still held (PAY-CHK-013, PAY-CHK-006, DB-KRK-009; Karaoke fails closed, plan Q7)", () => {
  it("TC-PAY-CHK-013-001 released Entry Allocations: prepare answers not_activatable (RESOURCES_NOT_HELD) and writes nothing", async () => {
    const o = await order();
    await releaseAllocations(admin, o);
    const before = await checkoutState(admin, o);
    expect(await prepare(o)).toEqual({ status: "not_activatable", reason: "RESOURCES_NOT_HELD" });
    expect(await checkoutState(admin, o)).toEqual(before);
    expect(before.attempts).toEqual([]);
  }, 30000);

  it("TC-PAY-CHK-013-001 released Goods Allocations, and a Goods Order Item that is no longer PENDING_PAYMENT, give the same answer", async () => {
    const released = await order({ kind: "mixed" });
    await releaseAllocations(admin, released);
    expect(await prepare(released)).toEqual({
      status: "not_activatable",
      reason: "RESOURCES_NOT_HELD",
    });
    expect(await readAttempts(admin, released.orderId)).toEqual([]);

    const canceled = await order({ kind: "goods" });
    await admin.query(
      "UPDATE app.goods_order_items SET state = 'CANCELED' WHERE order_id = $1::bigint",
      [canceled.orderId],
    );
    expect(await prepare(canceled)).toEqual({
      status: "not_activatable",
      reason: "RESOURCES_NOT_HELD",
    });
    expect(await readAttempts(admin, canceled.orderId)).toEqual([]);
  }, 30000);

  it("TC-PAY-CHK-013-001 bind after the Allocations were released: not_bound (RESOURCES_NOT_HELD), no Binding, the Order stays PREPARED, and the Attempt becomes UNKNOWN with the reason code", async () => {
    const o = await order();
    const start = await startAttempt(checkout(), o);
    const session = await sessionFor(admin, o, start);
    await releaseAllocations(admin, o);
    const before = await checkoutState(admin, o);

    expect(await bind(o, start.attemptRef, session)).toEqual({
      status: "not_bound",
      reason: "RESOURCES_NOT_HELD",
      attemptMarkedUnknown: true,
    });

    const after = await checkoutState(admin, o);
    expect(after.bindings).toEqual([]);
    expect(after.order).toEqual(before.order);
    expect(first(after.attempts)).toMatchObject({
      result: "UNKNOWN",
      errorCode: "RESOURCES_NOT_HELD",
      key: first(before.attempts).key,
    });
  }, 30000);

  it("TC-PAY-CHK-013-001 a KARAOKE_PURCHASE Order is refused by prepare and by bind with an error (not a result), and nothing is written", async () => {
    const [profile] = await seedProfiles(admin, 1);
    const karaoke = await seedKaraokeOrder(admin, profile as { id: string; ref: string });
    const k = {
      ...karaoke,
      profile: profile as { id: string; ref: string },
    } as unknown as PreparedOrder;
    const before = await checkoutState(admin, k);

    await expect(prepare(k)).rejects.toThrow();
    expect(await checkoutState(admin, k)).toEqual(before);
    expect(before.attempts).toEqual([]);

    const attemptRef = await insertAttempt(admin, karaoke.orderId, {
      attemptNo: 1,
      result: "PENDING",
      startedSecondsAgo: 5,
    });
    const withAttempt = await checkoutState(admin, k);
    const nowSec = Math.floor(Date.now() / 1000);
    await expect(
      bind(k, attemptRef, {
        sessionId: "cs_test_synthetic_karaoke",
        createdAt: nowSec,
        expiresAt: nowSec + 1860,
        amountTotal: 1000,
        currency: "JPY",
      }),
    ).rejects.toThrow();
    expect(await checkoutState(admin, k)).toEqual(withAttempt);
  }, 30000);
});

// ---- TC-DB-PAY-003-003 -----------------------------------------------------------------------------------

describe("TC-DB-PAY-003-003 transaction B saves the Payment Binding, completes the Attempt and moves the Order PREPARED -> AWAITING_PAYMENT in one commit (DB-PAY-003, DB-PAY-002, DB-ORD-001, PAY-CHK-011, SPEC-110 §29 steps 8-11)", () => {
  it("TC-DB-PAY-003-003 an Entry Order: one active Binding for the Session, a 30 minute deadline from the Session's created time, the Attempt SUCCEEDED, the Order AWAITING_PAYMENT, all with one transaction time", async () => {
    const o = await order();
    const start = await startAttempt(checkout(), o);
    const attemptBefore = first(await readAttempts(admin, o.orderId));
    const orderBefore = await readOrder(admin, o.orderRef);
    const auditBefore = await auditEventCount(admin);
    const session = await sessionFor(admin, o, start);

    const result = expectStatus(await bind(o, start.attemptRef, session), "bound");

    const binding = first(await readBindings(admin, o.orderId));
    expect(await readBindings(admin, o.orderId)).toHaveLength(1);
    expect(binding).toMatchObject({
      attemptRef: start.attemptRef,
      sessionId: session.sessionId,
      createdAtSec: session.createdAt,
      amount: o.total,
      currency: o.currency,
      active: true,
      deactivatedAt: null,
      paymentIntent: null,
      charge: null,
      completedAt: null,
    });
    expect(binding.deadlineMs - binding.createdAtSec * 1000).toBe(LIFETIME_SECONDS * 1000);
    expect(result).toEqual({
      status: "bound",
      orderRef: o.orderRef,
      paymentDeadline: new Date(binding.deadlineMs).toISOString(),
      urlReturnDeadlineMs: expect.any(Number),
    });

    const attempt = first(await readAttempts(admin, o.orderId));
    expect(attempt).toMatchObject({
      result: "SUCCEEDED",
      key: attemptBefore.key,
      startedAt: attemptBefore.startedAt,
      attemptNo: 1,
      errorCode: null,
    });
    expect(attempt.responseAt).not.toBeNull();
    const after = await readOrder(admin, o.orderRef);
    expect(after).toMatchObject({
      state: "AWAITING_PAYMENT",
      confirmedAt: null,
      terminalAt: null,
      total: orderBefore.total,
      currency: orderBefore.currency,
      purpose: orderBefore.purpose,
      createdAt: orderBefore.createdAt,
    });
    // One transaction: the Order, the Attempt's response and the Binding carry the same transaction timestamp.
    expect(after.updatedAt).not.toBe(orderBefore.updatedAt);
    expect(attempt.responseAt).toBe(after.updatedAt);
    expect(binding.boundAt).toBe(after.updatedAt);
    expect(await auditEventCount(admin)).toBe(auditBefore);
  }, 30000);

  it("TC-DB-PAY-003-003 Goods and mixed Orders bind the same way", async () => {
    for (const kind of ["goods", "mixed"] as const) {
      const o = await order({ kind });
      const start = await startAttempt(checkout(), o);
      const session = await sessionFor(admin, o, start);
      expectStatus(await bind(o, start.attemptRef, session), "bound");
      const state = await checkoutState(admin, o);
      expect(state.order.state).toBe("AWAITING_PAYMENT");
      expect(first(state.attempts).result).toBe("SUCCEEDED");
      expect(state.bindings).toHaveLength(1);
      expect(first(state.bindings)).toMatchObject({
        amount: o.total,
        currency: o.currency,
        active: true,
      });
    }
  }, 60000);

  it("TC-DB-PAY-003-003 the same input again is already_bound and changes nothing; another Session ID on the same Attempt is not_bound (SESSION_MISMATCH) and the Binding stays one", async () => {
    const o = await order();
    const start = await startAttempt(checkout(), o);
    const session = await sessionFor(admin, o, start);
    const bound = expectStatus(await bind(o, start.attemptRef, session), "bound");
    const before = await checkoutState(admin, o);

    expect(await bind(o, start.attemptRef, session)).toEqual({
      status: "already_bound",
      orderRef: o.orderRef,
      paymentDeadline: bound.paymentDeadline,
      urlReturnDeadlineMs: expect.any(Number),
    });
    expect(await checkoutState(admin, o)).toEqual(before);

    const other = await sessionFor(admin, o, start);
    expect(await bind(o, start.attemptRef, other)).toEqual({
      status: "not_bound",
      reason: "SESSION_MISMATCH",
      attemptMarkedUnknown: false,
    });
    expect(await checkoutState(admin, o)).toEqual(before);
    expect(before.bindings).toHaveLength(1);
  }, 30000);

  it("TC-DB-PAY-003-003 a Session ID already bound to another Order is not_bound (SESSION_MISMATCH): no second Binding, the Order stays PREPARED and its Attempt becomes UNKNOWN (DB-PAY-002)", async () => {
    const a = await order();
    const startA = await startAttempt(checkout(), a);
    const sessionA = await sessionFor(admin, a, startA);
    expectStatus(await bind(a, startA.attemptRef, sessionA), "bound");

    const b = await order();
    const startB = await startAttempt(checkout(), b);
    const orderBefore = await readOrder(admin, b.orderRef);
    const stolen = await sessionFor(admin, b, startB, { sessionId: sessionA.sessionId });

    expect(await bind(b, startB.attemptRef, stolen)).toEqual({
      status: "not_bound",
      reason: "SESSION_MISMATCH",
      attemptMarkedUnknown: true,
    });

    expect(await readBindings(admin, b.orderId)).toEqual([]);
    expect(await readOrder(admin, b.orderRef)).toEqual(orderBefore);
    expect(first(await readAttempts(admin, b.orderId))).toMatchObject({
      result: "UNKNOWN",
      errorCode: "SESSION_MISMATCH",
    });
    expect(await readBindings(admin, a.orderId)).toHaveLength(1);
  }, 30000);

  it("TC-DB-PAY-003-003 an Attempt that is FAILED or SUCCEEDED without a Binding is not_bound (ATTEMPT_NOT_BINDABLE) and untouched; an Order that is not PREPARED is not_bound (ORDER_NOT_PREPARED) and unchanged", async () => {
    for (const result of ["FAILED", "SUCCEEDED"] as const) {
      const o = await order();
      const start = await startAttempt(checkout(), o);
      const session = await sessionFor(admin, o, start);
      await forceAttempt(admin, start.attemptRef, { result, responded: true });
      const before = await checkoutState(admin, o);
      expect(await bind(o, start.attemptRef, session), result).toEqual({
        status: "not_bound",
        reason: "ATTEMPT_NOT_BINDABLE",
        attemptMarkedUnknown: false,
      });
      expect(await checkoutState(admin, o), result).toEqual(before);
    }

    const o = await order();
    const start = await startAttempt(checkout(), o);
    const session = await sessionFor(admin, o, start);
    await setOrderState(admin, o.orderRef, "CANCELED");
    const before = await checkoutState(admin, o);
    expect(await bind(o, start.attemptRef, session)).toEqual({
      status: "not_bound",
      reason: "ORDER_NOT_PREPARED",
      attemptMarkedUnknown: true,
    });
    const after = await checkoutState(admin, o);
    expect(after.order).toEqual(before.order);
    expect(after.bindings).toEqual([]);
    expect(first(after.attempts).result).toBe("UNKNOWN");
  }, 60000);

  it("TC-DB-PAY-003-003 an Attempt or an Order that does not exist, or an Attempt of another Order, is a defect: the call throws and nothing is written", async () => {
    const a = await order();
    const startA = await startAttempt(checkout(), a);
    const b = await order();
    const startB = await startAttempt(checkout(), b);
    const before = [await checkoutState(admin, a), await checkoutState(admin, b)];
    const session = await sessionFor(admin, a, startA);

    await expect(bind(a, randomUUID(), session)).rejects.toThrow();
    await expect(
      bind({ ...a, orderRef: randomUUID() }, startA.attemptRef, session),
    ).rejects.toThrow();
    await expect(bind(a, startB.attemptRef, session)).rejects.toThrow();

    expect([await checkoutState(admin, a), await checkoutState(admin, b)]).toEqual(before);
  }, 30000);
});

// ---- TC-DB-PAY-004-001 -----------------------------------------------------------------------------------

describe("TC-DB-PAY-004-001 a Session whose amount or currency is not the Order's is never bound: the Attempt becomes UNKNOWN in the same transaction and the Order and Binding do not change (DB-PAY-004, PAY-ORD-009, TST-PAY-002, OBS-PAY-003, DB-TXN-003)", () => {
  it("TC-DB-PAY-004-001 one yen too many or too few: AMOUNT_MISMATCH with the expected and observed amount as strings; no Binding, the Order PREPARED, the Attempt UNKNOWN with the reason code", async () => {
    for (const delta of [1, -1]) {
      const o = await order();
      const start = await startAttempt(checkout(), o);
      const session = await sessionFor(admin, o, start, { amountTotal: Number(o.total) + delta });
      const before = await checkoutState(admin, o);

      expect(await bind(o, start.attemptRef, session)).toEqual({
        status: "not_bound",
        reason: "AMOUNT_MISMATCH",
        attemptMarkedUnknown: true,
        expected: { amount: o.total, currency: o.currency },
        observed: { amount: String(Number(o.total) + delta), currency: o.currency },
      });

      const after = await checkoutState(admin, o);
      expect(after.bindings).toEqual([]);
      expect(after.order).toEqual(before.order);
      expect(after.order.state).toBe("PREPARED");
      expect(first(after.attempts)).toMatchObject({
        result: "UNKNOWN",
        errorCode: "AMOUNT_MISMATCH",
        key: first(before.attempts).key,
      });
    }
  }, 60000);

  it("TC-DB-PAY-004-001 another currency: CURRENCY_MISMATCH with the expected and observed currency; the same state as above", async () => {
    const o = await order();
    const start = await startAttempt(checkout(), o);
    const session = await sessionFor(admin, o, start, { currency: "USD" });
    const before = await checkoutState(admin, o);

    expect(await bind(o, start.attemptRef, session)).toEqual({
      status: "not_bound",
      reason: "CURRENCY_MISMATCH",
      attemptMarkedUnknown: true,
      expected: { amount: o.total, currency: "JPY" },
      observed: { amount: o.total, currency: "USD" },
    });

    const after = await checkoutState(admin, o);
    expect(after.bindings).toEqual([]);
    expect(after.order).toEqual(before.order);
    expect(first(after.attempts)).toMatchObject({
      result: "UNKNOWN",
      errorCode: "CURRENCY_MISMATCH",
    });
  }, 30000);

  it("TC-DB-PAY-004-001 a refusal on an Attempt that is already UNKNOWN does not report a new UNKNOWN (attemptMarkedUnknown false; SPEC-160 reliability.unknown_result.opened is for the start of UNKNOWN only) and changes nothing, the reason code and updated_at included (SPEC-110 section 29 branches 3 and 5, 既に UNKNOWN ならそのまま)", async () => {
    const o = await order();
    const start = await startAttempt(checkout(), o);
    const mismatched = await sessionFor(admin, o, start, { amountTotal: Number(o.total) + 1 });
    expect(await bind(o, start.attemptRef, mismatched)).toMatchObject({
      status: "not_bound",
      reason: "AMOUNT_MISMATCH",
      attemptMarkedUnknown: true,
    });
    const once = await checkoutState(admin, o);

    // The same mismatched Session again: the Attempt was UNKNOWN before this transaction.
    expect(await bind(o, start.attemptRef, mismatched)).toEqual({
      status: "not_bound",
      reason: "AMOUNT_MISMATCH",
      attemptMarkedUnknown: false,
      expected: { amount: o.total, currency: o.currency },
      observed: { amount: String(Number(o.total) + 1), currency: o.currency },
    });
    const twice = await checkoutState(admin, o);
    expect(twice).toEqual(once);
    expect(first(twice.attempts)).toMatchObject({
      result: "UNKNOWN",
      errorCode: "AMOUNT_MISMATCH",
      key: first(once.attempts).key,
    });

    // Another reason on the UNKNOWN Attempt: the code of the first refusal stays, still not a new UNKNOWN.
    expect(
      await bind(o, start.attemptRef, await sessionFor(admin, o, start, { currency: "USD" })),
    ).toMatchObject({
      status: "not_bound",
      reason: "CURRENCY_MISMATCH",
      attemptMarkedUnknown: false,
    });
    expect(await checkoutState(admin, o)).toEqual(once);
  }, 60000);

  it("TC-DB-PAY-004-001 the UNKNOWN Attempt can still be bound by a Session that matches (the reconciliation path, plan O-5)", async () => {
    const o = await order();
    const start = await startAttempt(checkout(), o);
    expect(
      expectStatus(
        await bind(o, start.attemptRef, await sessionFor(admin, o, start, { amountTotal: 1 })),
        "not_bound",
      ).reason,
    ).toBe("AMOUNT_MISMATCH");

    expectStatus(await bind(o, start.attemptRef, await sessionFor(admin, o, start)), "bound");

    const state = await checkoutState(admin, o);
    expect(state.order.state).toBe("AWAITING_PAYMENT");
    expect(first(state.attempts).result).toBe("SUCCEEDED");
    expect(state.bindings).toHaveLength(1);
  }, 30000);
});

// ---- TC-PAY-CHK-003-001 ----------------------------------------------------------------------------------

describe("TC-PAY-CHK-003-001 transaction B re-verifies the Session's expiry and the Payment Deadline against the database clock (SPEC-070 §11, PAY-CHK-003, UCR-070-001, SPEC-110 §29 step 9, REL-TMO-001)", () => {
  async function started() {
    const o = await order();
    const start = await startAttempt(checkout(), o);
    const attempt = first(await readAttempts(admin, o.orderId));
    return { o, start, startedSec: attempt.startedSec as number };
  }

  async function expectRefused(
    reason: "EXPIRY_MISMATCH" | "DEADLINE_PASSED",
    override: (startedSec: number, expiresAt: number) => { createdAt?: number; expiresAt?: number },
  ) {
    const { o, start, startedSec } = await started();
    const session = await sessionFor(
      admin,
      o,
      start,
      override(startedSec, start.request.expiresAt),
    );
    const before = await checkoutState(admin, o);
    expect(await bind(o, start.attemptRef, session), reason).toEqual({
      status: "not_bound",
      reason,
      attemptMarkedUnknown: true,
    });
    const after = await checkoutState(admin, o);
    expect(after.bindings).toEqual([]);
    expect(after.order).toEqual(before.order);
    expect(after.order.state).toBe("PREPARED");
    expect(first(after.attempts)).toMatchObject({ result: "UNKNOWN", errorCode: reason });
  }

  it("TC-PAY-CHK-003-001 an expires_at that is not the value that was sent (one second later or earlier) is EXPIRY_MISMATCH", async () => {
    await expectRefused("EXPIRY_MISMATCH", (_s, expiresAt) => ({ expiresAt: expiresAt + 1 }));
    await expectRefused("EXPIRY_MISMATCH", (_s, expiresAt) => ({ expiresAt: expiresAt - 1 }));
  }, 60000);

  it("TC-PAY-CHK-003-001 a created time whose 30 minutes run past expires_at is EXPIRY_MISMATCH (also a created at or after expires_at: transaction B judges it, the input check does not refuse it, PR #175 review 3); exactly at expires_at is accepted", async () => {
    await expectRefused("EXPIRY_MISMATCH", (_s, expiresAt) => ({
      createdAt: expiresAt - LIFETIME_SECONDS + 1,
    }));
    await expectRefused("EXPIRY_MISMATCH", (_s, expiresAt) => ({ createdAt: expiresAt }));
    await expectRefused("EXPIRY_MISMATCH", (_s, expiresAt) => ({ createdAt: expiresAt + 60 }));
    const { o, start } = await started();
    const session = await sessionFor(admin, o, start, {
      createdAt: start.request.expiresAt - LIFETIME_SECONDS,
    });
    expectStatus(await bind(o, start.attemptRef, session), "bound");
    expect((await readOrder(admin, o.orderRef)).state).toBe("AWAITING_PAYMENT");
  }, 60000);

  it("TC-PAY-CHK-003-001 a Session created 31 minutes ago is DEADLINE_PASSED (the database clock decides); one created 29 minutes ago is bound", async () => {
    await expectRefused("DEADLINE_PASSED", (startedSec) => ({ createdAt: startedSec - 31 * 60 }));
    const { o, start, startedSec } = await started();
    expectStatus(
      await bind(
        o,
        start.attemptRef,
        await sessionFor(admin, o, start, { createdAt: startedSec - 29 * 60 }),
      ),
      "bound",
    );
  }, 60000);
});

// ---- TC-PAY-CHK-003-002 and TC-PAY-CHK-003-003 -----------------------------------------------------------

// Transaction B judges the Payment Deadline with bind_now: clock_timestamp() read once, in a statement of its own, after
// the Order and Attempt locks and just before the Binding is written (SPEC-110 §29 step 9, SPEC-070 §11, SPEC-100 §32).
// The Attempt's request start is S (2031) and the Session is created one second later, so the Payment Deadline D is
// S + 1801 seconds; the controlled clock is placed around D. A judgement that reads the real clock (2026) finds D far
// ahead and binds in every case below.
async function pinnedForBind() {
  const o = await order();
  const start = await startAttempt(checkout(), o);
  await pinAttemptStart(admin, start.attemptRef, S);
  const session = await sessionFor(admin, o, start, {
    createdAt: S_SEC + 1,
    expiresAt: S_SEC + LIFETIME_SECONDS + MARGIN_SECONDS,
  });
  const deadline = await shifted(admin, S, `${1 + LIFETIME_SECONDS} seconds`);
  return { o, start, session, deadline };
}

describe("TC-PAY-CHK-003-002 transaction B judges the Payment Deadline at bind_now, the clock_timestamp() read after the locks: the deadline itself is passed, and a wait for a lock counts (PAY-CHK-003, SPEC-070 §11, SPEC-110 §29 step 9, SPEC-100 §32, DB-TXN-003, TST-CON-001)", () => {
  it("TC-PAY-CHK-003-002 (a) at the deadline D exactly, and one microsecond after it, the call is not_bound (DEADLINE_PASSED, the Attempt UNKNOWN, no Binding, the Order PREPARED and unchanged); one microsecond before D it binds", async () => {
    for (const c of [
      { at: "0 seconds", expected: "DEADLINE_PASSED" },
      { at: "1 microsecond", expected: "DEADLINE_PASSED" },
      { at: "-1 microsecond", expected: "bound" },
    ] as const) {
      const { o, start, session, deadline } = await pinnedForBind();
      const at = await shifted(admin, deadline, c.at);
      const before = await checkoutState(admin, o);
      const auditBefore = await auditEventCount(admin);
      await controlled(at, async (clocked) => {
        const rec = recordCheckoutCalls(clocked);
        const result = await createCheckoutAttemptRepository(rec.pool, {
          monotonicNow: rec.monotonicNow,
        }).bindCheckoutAndAwaitPayment(bindInput(o, start, session));
        expect(rec.attempts(), `${c.at}: the transaction ran once`).toBe(1);
        if (c.expected === "bound") expect(result.status, c.at).toBe("bound");
        else
          expect(result, c.at).toEqual({
            status: "not_bound",
            reason: "DEADLINE_PASSED",
            attemptMarkedUnknown: true,
          });
      });
      const after = await checkoutState(admin, o);
      if (c.expected === "DEADLINE_PASSED") {
        expect(after.bindings, c.at).toEqual([]);
        expect(after.order, `${c.at}: the Order is not touched (updated_at included)`).toEqual(
          before.order,
        );
        expect(after.order.state).toBe("PREPARED");
        expect(first(after.attempts)).toMatchObject({
          result: "UNKNOWN",
          errorCode: "DEADLINE_PASSED",
          key: first(before.attempts).key,
        });
      } else {
        expect(after.bindings, c.at).toHaveLength(1);
        expect(after.order.state).toBe("AWAITING_PAYMENT");
      }
      expect(await auditEventCount(admin)).toBe(auditBefore);
    }
  }, 120000);

  for (const lateBy of ["0 seconds", "1 second"] as const) {
    it(`TC-PAY-CHK-003-002 (b) the transaction starts one second before the deadline and waits for the Order lock; the clock is ${lateBy === "0 seconds" ? "at the deadline" : "one second past the deadline"} when the lock is released: DEADLINE_PASSED; left one second before the deadline it binds`, async () => {
      for (const advance of [true, false]) {
        const { o, start, session, deadline } = await pinnedForBind();
        const startClock = await shifted(admin, deadline, "-1 second");
        const lateClock = await shifted(admin, deadline, lateBy);
        const before = await checkoutState(admin, o);
        const auditBefore = await auditEventCount(admin);
        await controlled(startClock, async (clocked, clock) => {
          const rec = recordCheckoutCalls(clocked);
          const repo = createCheckoutAttemptRepository(rec.pool, {
            monotonicNow: rec.monotonicNow,
          });
          const { value, waitingOn } = await waitingOnLock(
            { kind: "order", orderId: o.orderId },
            () => repo.bindCheckoutAndAwaitPayment(bindInput(o, start, session)),
            async () => {
              if (advance) await clock.setClockInstant(lateClock);
            },
          );
          expect(waitingOn).toEqual(["orders"]);
          if (advance)
            expect(value).toEqual({
              status: "not_bound",
              reason: "DEADLINE_PASSED",
              attemptMarkedUnknown: true,
            });
          else expect(value.status).toBe("bound");
          expect(rec.attempts(), "no retry: the wait ended inside lock_timeout").toBe(1);
        });
        const after = await checkoutState(admin, o);
        if (advance) {
          expect(after.bindings).toEqual([]);
          expect(after.order).toEqual(before.order);
          expect(first(after.attempts)).toMatchObject({
            result: "UNKNOWN",
            errorCode: "DEADLINE_PASSED",
          });
        } else {
          expect(after.bindings).toHaveLength(1);
          expect(after.order.state).toBe("AWAITING_PAYMENT");
        }
        expect(await auditEventCount(admin)).toBe(auditBefore);
      }
    }, 120000);
  }
});

describe("TC-PAY-CHK-003-003 the answers that lead to a Checkout URL carry the deadline of the return on the monotonic clock, read just before the statement that reads clock_timestamp() (PAY-CHK-003, PAY-CHK-012, REL-PAY-006, SPEC-110 §29 steps 3, 9 and 12, SPEC-070 §11)", () => {
  const M = 7_000_000;
  const monotonicTrace = (clocked: Pool, monotonicValues: number[], options = {}) => {
    const rec = recordCheckoutCalls(clocked, { monotonicValues, ...options });
    const repo = createCheckoutAttemptRepository(rec.pool, { monotonicNow: rec.monotonicNow });
    return { rec, repo };
  };
  const BIND_CORE = [
    "LOCK_ORDER",
    "LOCK_ATTEMPT",
    "MONO",
    "CLOCK",
    "INSERT_BINDING",
    "UPDATE_ATTEMPT",
    "UPDATE_ORDER",
  ];
  const coreOf = (labels: string[], keep: string[]) =>
    labels.filter((label) => keep.includes(label));
  const directlyBeforeClock = (labels: string[]) => {
    const mono = labels.lastIndexOf("MONO");
    return mono >= 0 && labels[mono + 1] === "CLOCK";
  };

  it("TC-PAY-CHK-003-003 bound: the clock is read once per attempt, between the locks and the writes, directly before the statement that reads clock_timestamp(); urlReturnDeadlineMs = the value read + the time left (cut to the millisecond)", async () => {
    for (const c of [
      { at: "-2.5 seconds", extra: 2500 },
      { at: "-1 microsecond", extra: 0 },
    ]) {
      const { o, start, session, deadline } = await pinnedForBind();
      const at = await shifted(admin, deadline, c.at);
      await controlled(at, async (clocked) => {
        const { rec, repo } = monotonicTrace(clocked, [M]);
        const result = expectStatus(
          await repo.bindCheckoutAndAwaitPayment(bindInput(o, start, session)),
          "bound",
        );
        expect(result.urlReturnDeadlineMs, c.at).toBe(M + c.extra);
        expect(rec.monotonicReads).toEqual([M]);
        expect(rec.count("CLOCK"), "one statement reads clock_timestamp()").toBe(1);
        expect(coreOf(rec.labels(), BIND_CORE)).toEqual(BIND_CORE);
        expect(directlyBeforeClock(rec.labels())).toBe(true);
      });
    }
  }, 60000);

  it("TC-PAY-CHK-003-003 bound after a retry (40001 on the statement that reads the clock): the second attempt reads the clock again and the deadline is computed from the second pair, not the first", async () => {
    const { o, start, session, deadline } = await pinnedForBind();
    const at = await shifted(admin, deadline, "-2.5 seconds");
    await controlled(at, async (clocked) => {
      const { rec, repo } = monotonicTrace(clocked, [M, M + 20_000], {
        failOnce: { when: (label: string) => label === "CLOCK", code: "40001" },
      });
      const result = expectStatus(
        await repo.bindCheckoutAndAwaitPayment(bindInput(o, start, session)),
        "bound",
      );
      expect(rec.attempts()).toBe(2);
      expect(rec.monotonicReads).toEqual([M, M + 20_000]);
      expect(result.urlReturnDeadlineMs).toBe(M + 20_000 + 2500);
    });
  }, 30000);

  it("TC-PAY-CHK-003-003 already_bound: the clock is read after both locks and directly before one statement that reads clock_timestamp(); nothing is written; once the deadline has passed it is still already_bound, with a deadline that is not ahead of the read", async () => {
    const { o, start, session, deadline } = await pinnedForBind();
    const early = await shifted(admin, deadline, "-2.5 seconds");
    const late = await shifted(admin, deadline, "1 second");
    await controlled(early, async (clocked, clock) => {
      expectStatus(
        await createCheckoutAttemptRepository(clocked).bindCheckoutAndAwaitPayment(
          bindInput(o, start, session),
        ),
        "bound",
      );
      const committed = await checkoutState(admin, o);
      for (const [instant, expected] of [
        [early, M + 2500],
        [late, M - 1000],
      ] as const) {
        await clock.setClockInstant(instant);
        const { rec, repo } = monotonicTrace(clocked, [M]);
        const result = await repo.bindCheckoutAndAwaitPayment(bindInput(o, start, session));
        expect(result.status, instant).toBe("already_bound");
        expect((result as { urlReturnDeadlineMs: number }).urlReturnDeadlineMs, instant).toBe(
          expected,
        );
        expect(coreOf(rec.labels(), [...BIND_CORE, "MONO"])).toEqual([
          "LOCK_ORDER",
          "LOCK_ATTEMPT",
          "MONO",
          "CLOCK",
        ]);
        expect(directlyBeforeClock(rec.labels())).toBe(true);
        expect(rec.count("MONO")).toBe(1);
        expect(rec.count("CLOCK")).toBe(1);
        expect(await checkoutState(admin, o), `${instant}: nothing is written`).toEqual(committed);
      }
    });
  }, 60000);

  it("TC-PAY-CHK-003-003 active: the clock is read before BEGIN (the anchor) and once after the Order lock, directly before the statement that reads clock_timestamp(); usable is false at the deadline itself; the deadline of the return follows the second read; nothing is written", async () => {
    const { o, start, session, deadline } = await pinnedForBind();
    const early = await shifted(admin, deadline, "-2.5 seconds");
    const atDeadline = deadline;
    const late = await shifted(admin, deadline, "1 second");
    await controlled(early, async (clocked, clock) => {
      expectStatus(
        await createCheckoutAttemptRepository(clocked).bindCheckoutAndAwaitPayment(
          bindInput(o, start, session),
        ),
        "bound",
      );
      const committed = await checkoutState(admin, o);
      const binding = first(committed.bindings);
      for (const [instant, usable, extra] of [
        [early, true, 2500],
        [atDeadline, false, 0],
        [late, false, -1000],
      ] as const) {
        await clock.setClockInstant(instant);
        const { rec, repo } = monotonicTrace(clocked, [M, M + 50_000]);
        const result = expectStatus(
          await repo.prepareCheckoutAttempt({
            orderRef: o.orderRef,
            principalProfileRef: o.profile.ref,
          }),
          "active",
        );
        expect(result.usable, instant).toBe(usable);
        expect(result.urlReturnDeadlineMs, instant).toBe(M + 50_000 + extra);
        expect(result.paymentDeadline).toBe(new Date(binding.deadlineMs).toISOString());
        expect(rec.monotonicReads).toEqual([M, M + 50_000]);
        const labels = rec.labels();
        expect(coreOf(labels, ["MONO", "LOCK_ORDER", "CLOCK"])).toEqual([
          "MONO",
          "LOCK_ORDER",
          "MONO",
          "CLOCK",
        ]);
        expect(labels.indexOf("MONO")).toBeLessThan(labels.indexOf("BEGIN"));
        expect(directlyBeforeClock(labels)).toBe(true);
        expect(rec.count("CLOCK")).toBe(1);
        expect(await checkoutState(admin, o), `${instant}: nothing is written`).toEqual(committed);
      }
    });
  }, 60000);

  it("TC-PAY-CHK-003-003 a refusal that is decided before the clock is needed (an expires_at that is not the one sent, an amount that is not the Order's) reads neither the monotonic clock nor clock_timestamp()", async () => {
    for (const override of [
      { expiresAt: S_SEC + LIFETIME_SECONDS + MARGIN_SECONDS + 1 },
      { amountTotal: 1 },
    ]) {
      const { o, start, session, deadline } = await pinnedForBind();
      const at = await shifted(admin, deadline, "-2.5 seconds");
      await controlled(at, async (clocked) => {
        const { rec, repo } = monotonicTrace(clocked, [M]);
        const result = await repo.bindCheckoutAndAwaitPayment(
          bindInput(o, start, { ...session, ...override }),
        );
        expect(result.status).toBe("not_bound");
        expect(rec.count("MONO")).toBe(0);
        expect(rec.count("CLOCK")).toBe(0);
      });
    }
  }, 60000);
});

// ---- TC-DB-ORD-003-002 -----------------------------------------------------------------------------------

describe("TC-DB-ORD-003-002 an Order whose total is not the sum of its Items is a defect: prepare and bind throw and write nothing (DB-ORD-003, PAY-ORD-009)", () => {
  it("TC-DB-ORD-003-002 prepare throws before any Attempt exists, and bind throws even for a Session that matches the changed total", async () => {
    const skewed = await order();
    await skewTotal(admin, skewed.orderRef);
    const before = await checkoutState(admin, skewed);
    await expect(prepare(skewed)).rejects.toThrow();
    expect(await checkoutState(admin, skewed)).toEqual(before);
    expect(before.attempts).toEqual([]);

    const o = await order();
    const start = await startAttempt(checkout(), o);
    await skewTotal(admin, o.orderRef);
    const changed = await readOrder(admin, o.orderRef);
    const session = await sessionFor(admin, o, start, { amountTotal: Number(changed.total) });
    const bindBefore = await checkoutState(admin, o);
    await expect(bind(o, start.attemptRef, session)).rejects.toThrow();
    expect(await checkoutState(admin, o)).toEqual(bindBefore);
    expect(first(bindBefore.attempts).result).toBe("PENDING");
  }, 60000);
});

// ---- TC-DB-TXN-003-001 -----------------------------------------------------------------------------------

describe("TC-DB-TXN-003-001 recordCheckoutAttemptResult() writes FAILED or UNKNOWN once and never overwrites a result that is already decided (DB-TXN-003, REL-PAY-004, PAY-CHK-009, SPEC-150 §8)", () => {
  const record = (
    o: PreparedOrder,
    attemptRef: string,
    result: "FAILED" | "UNKNOWN",
    errorCode: string,
  ) =>
    checkout().recordCheckoutAttemptResult({ orderRef: o.orderRef, attemptRef, result, errorCode });

  it("TC-DB-TXN-003-001 PENDING -> FAILED sets the response time and the error code; PENDING -> UNKNOWN sets the error code and leaves the response time empty; the Order does not change", async () => {
    const failed = await order();
    const startF = await startAttempt(checkout(), failed);
    const beforeF = await checkoutState(admin, failed);
    expect(await record(failed, startF.attemptRef, "FAILED", "TEMPORARY_FAILURE")).toEqual({
      status: "recorded",
      previous: "PENDING",
    });
    const afterF = await checkoutState(admin, failed);
    expect(first(afterF.attempts)).toMatchObject({
      result: "FAILED",
      errorCode: "TEMPORARY_FAILURE",
      key: first(beforeF.attempts).key,
      startedAt: first(beforeF.attempts).startedAt,
    });
    expect(first(afterF.attempts).responseAt).not.toBeNull();
    expect(afterF.order).toEqual(beforeF.order);
    expect(afterF.bindings).toEqual([]);

    const unknown = await order();
    const startU = await startAttempt(checkout(), unknown);
    expect(await record(unknown, startU.attemptRef, "UNKNOWN", "UNKNOWN_RESULT")).toEqual({
      status: "recorded",
      previous: "PENDING",
    });
    const afterU = await checkoutState(admin, unknown);
    expect(first(afterU.attempts)).toMatchObject({
      result: "UNKNOWN",
      errorCode: "UNKNOWN_RESULT",
      responseAt: null,
    });
    expect(afterU.order.state).toBe("PREPARED");
  }, 30000);

  it("TC-DB-TXN-003-001 UNKNOWN is not turned into FAILED here (that is the reconciliation's decision): unchanged with the current result; UNKNOWN again only refreshes the error code", async () => {
    const o = await order();
    const start = await startAttempt(checkout(), o);
    await record(o, start.attemptRef, "UNKNOWN", "UNKNOWN_RESULT");
    const before = await checkoutState(admin, o);

    expect(await record(o, start.attemptRef, "FAILED", "TEMPORARY_FAILURE")).toEqual({
      status: "unchanged",
      creationResult: "UNKNOWN",
    });
    expect(await checkoutState(admin, o)).toEqual(before);

    // previous UNKNOWN: the unknown result opened before, so the caller opens none again (SPEC-160 section 22).
    expect(await record(o, start.attemptRef, "UNKNOWN", "SESSION_MISMATCH")).toEqual({
      status: "recorded",
      previous: "UNKNOWN",
    });
    const after = first((await checkoutState(admin, o)).attempts);
    expect(after).toMatchObject({
      result: "UNKNOWN",
      errorCode: "SESSION_MISMATCH",
      responseAt: null,
    });
  }, 30000);

  it("TC-DB-TXN-003-001 onlyIfPending (the note after a failed transaction B, SPEC-110 section 29 branch 4): PENDING -> UNKNOWN is recorded; an UNKNOWN Attempt is unchanged, updated_at and the error code too", async () => {
    const o = await order();
    const start = await startAttempt(checkout(), o);
    const note = (errorCode: string) =>
      checkout().recordCheckoutAttemptResult({
        orderRef: o.orderRef,
        attemptRef: start.attemptRef,
        result: "UNKNOWN",
        errorCode,
        onlyIfPending: true,
      });
    expect(await note("BINDING_NOT_SAVED")).toEqual({ status: "recorded", previous: "PENDING" });
    const before = await checkoutState(admin, o);
    expect(first(before.attempts)).toMatchObject({
      result: "UNKNOWN",
      errorCode: "BINDING_NOT_SAVED",
    });
    expect(await note("OTHER_CODE")).toEqual({ status: "unchanged", creationResult: "UNKNOWN" });
    expect(await checkoutState(admin, o)).toEqual(before);
  }, 30000);

  it("TC-DB-TXN-003-001 a FAILED and a SUCCEEDED Attempt are unchanged by either result", async () => {
    const failed = await order();
    const startF = await startAttempt(checkout(), failed);
    await record(failed, startF.attemptRef, "FAILED", "TEMPORARY_FAILURE");
    const beforeF = await checkoutState(admin, failed);
    for (const result of ["FAILED", "UNKNOWN"] as const)
      expect(await record(failed, startF.attemptRef, result, "OTHER_CODE")).toEqual({
        status: "unchanged",
        creationResult: "FAILED",
      });
    expect(await checkoutState(admin, failed)).toEqual(beforeF);

    const succeeded = await order();
    const startS = await startAttempt(checkout(), succeeded);
    expectStatus(
      await bind(succeeded, startS.attemptRef, await sessionFor(admin, succeeded, startS)),
      "bound",
    );
    const beforeS = await checkoutState(admin, succeeded);
    for (const result of ["FAILED", "UNKNOWN"] as const)
      expect(await record(succeeded, startS.attemptRef, result, "OTHER_CODE")).toEqual({
        status: "unchanged",
        creationResult: "SUCCEEDED",
      });
    expect(await checkoutState(admin, succeeded)).toEqual(beforeS);
  }, 60000);

  it("TC-DB-TXN-003-001 an Attempt of another Order is a defect: the call throws and nothing changes", async () => {
    const a = await order();
    const startA = await startAttempt(checkout(), a);
    const b = await order();
    await startAttempt(checkout(), b);
    const before = [await checkoutState(admin, a), await checkoutState(admin, b)];
    await expect(record(b, startA.attemptRef, "FAILED", "TEMPORARY_FAILURE")).rejects.toThrow();
    await expect(record(a, randomUUID(), "UNKNOWN", "UNKNOWN_RESULT")).rejects.toThrow();
    expect([await checkoutState(admin, a), await checkoutState(admin, b)]).toEqual(before);
  }, 30000);
});

// ---- TC-DB-IDM-002-003 -----------------------------------------------------------------------------------

describe("TC-DB-IDM-002-003 the API-CHK-001 replay record is written in transaction A, only when the Attempt was written, and never holds a Session ID or URL (DB-IDM-002, DB-IDM-001, API-IDM-004, API-IDM-006, TST-IDM-008, plan Q9)", () => {
  it("TC-DB-IDM-002-003 a start writes one ORDER record whose only reference is the Order's public reference; the same key and request is a replay that follows the current state; the same key with another request is reused and writes nothing", async () => {
    const o = await order();
    const idempotency = checkoutIdempotency("record-start");

    const result = await prepare(o, { idempotency });
    expect(expectStatus(result, "start")).toMatchObject({ mode: "created", recordWritten: true });
    expect(await recordsOf(admin, o.profile.id)).toEqual([
      { operationId: "API-CHK-001", type: "ORDER", refs: [o.orderRef] },
    ]);
    const stored = JSON.stringify(await recordsOf(admin, o.profile.id));
    expect(stored).not.toMatch(/cs_|https?:|r39x-checkout-/);

    // Same key, same request: the first execution's record says the Order; the answer is the current state.
    const again = await prepare(o, { idempotency });
    expect(expectStatus(again, "in_progress").attemptRef).toBe(
      expectStatus(result, "start").attemptRef,
    );
    expect(await readAttempts(admin, o.orderId)).toHaveLength(1);
    expect(await recordsOf(admin, o.profile.id)).toHaveLength(1);

    // Same key, another request digest, another Order of the same Customer: reused, and that Order is untouched.
    const second = await order({ profile: o.profile, eventId: o.eventId });
    const before = await checkoutState(admin, second);
    expect(
      await prepare(second, {
        idempotency: checkoutIdempotency("record-start", "another-request"),
      }),
    ).toEqual({
      status: "reused",
    });
    expect(await checkoutState(admin, second)).toEqual(before);
    expect(before.attempts).toEqual([]);
    expect(await recordsOf(admin, o.profile.id)).toHaveLength(1);
  }, 60000);

  it("TC-DB-IDM-002-003 in_progress, state_conflict, not_found and active leave no record (recordWritten false)", async () => {
    const inProgress = await order();
    await startAttempt(checkout(), inProgress);
    expect(
      await prepare(inProgress, { idempotency: checkoutIdempotency("in-progress") }),
    ).toMatchObject({ status: "in_progress", recordWritten: false });

    const conflict = await order();
    await setOrderState(admin, conflict.orderRef, "CANCELED");
    expect(await prepare(conflict, { idempotency: checkoutIdempotency("conflict") })).toMatchObject(
      {
        status: "state_conflict",
        state: "CANCELED",
        recordWritten: false,
      },
    );

    const own = await order();
    const [stranger] = await seedProfiles(admin, 1);
    expect(
      await prepare(own, {
        principalProfileRef: (stranger as { ref: string }).ref,
        idempotency: checkoutIdempotency("not-found"),
      }),
    ).toMatchObject({ status: "not_found", recordWritten: false });

    const active = await order();
    const start = await startAttempt(checkout(), active);
    expectStatus(
      await bind(active, start.attemptRef, await sessionFor(admin, active, start)),
      "bound",
    );
    expect(await prepare(active, { idempotency: checkoutIdempotency("active") })).toMatchObject({
      status: "active",
      recordWritten: false,
    });

    for (const profile of [
      inProgress.profile,
      conflict.profile,
      active.profile,
      stranger as { id: string },
    ])
      expect(await recordsOf(admin, profile.id)).toEqual([]);
  }, 60000);

  it("TC-DB-IDM-002-003 a record that was removed does not make a second Attempt: the same key starts again and finds the Attempt that is running", async () => {
    const o = await order();
    const idempotency = checkoutIdempotency("record-lost");
    const start = expectStatus(await prepare(o, { idempotency }), "start");
    await admin.query(
      "DELETE FROM app.idempotency_records WHERE principal_profile_id = $1::bigint",
      [o.profile.id],
    );

    expect(expectStatus(await prepare(o, { idempotency }), "in_progress").attemptRef).toBe(
      start.attemptRef,
    );
    expect(await readAttempts(admin, o.orderId)).toHaveLength(1);
    expect(await recordsOf(admin, o.profile.id)).toEqual([]);
  }, 30000);

  // SPEC-110 §29 step 4 and SPEC-170 §50 item 6 (API-IDM-004, API-IDM-006): a PENDING Attempt older than 60 seconds is turned
  // into UNKNOWN in transaction A. The record of the request is written only for the call that wrote the conversion and
  // is never changed by a replay; another request digest on the same key is reused and converts nothing.
  it("TC-DB-IDM-002-003 a PENDING Attempt older than 60 seconds: the first call with a new key writes the conversion and one ORDER record (recordWritten true); another new key finds UNKNOWN and writes nothing; the same key and digest replays and leaves the one record as it is", async () => {
    const o = await order();
    const start = await startAttempt(checkout(), o);
    await forceAttempt(admin, start.attemptRef, { startedSecondsAgo: 65 });
    const k2 = checkoutIdempotency("stale-k2");
    const k3 = checkoutIdempotency("stale-k3");

    expect(await prepare(o, { idempotency: k2 })).toEqual({
      status: "unresolved",
      attemptRef: start.attemptRef,
      creationResult: "UNKNOWN",
      converted: true,
      recordWritten: true,
    });
    expect(first((await checkoutState(admin, o)).attempts).result).toBe("UNKNOWN");
    expect(await recordsOf(admin, o.profile.id)).toEqual([
      { operationId: "API-CHK-001", type: "ORDER", refs: [o.orderRef] },
    ]);
    const recordRows = await recordRowsOf(admin, o.profile.id);
    const settledState = await checkoutState(admin, o);

    expect(await prepare(o, { idempotency: k3 })).toEqual({
      status: "unresolved",
      attemptRef: start.attemptRef,
      creationResult: "UNKNOWN",
      converted: false,
      recordWritten: false,
    });
    expect(await prepare(o, { idempotency: k2 })).toEqual({
      status: "unresolved",
      attemptRef: start.attemptRef,
      creationResult: "UNKNOWN",
      converted: false,
      recordWritten: false,
    });
    expect(await recordRowsOf(admin, o.profile.id), "K3 left no record, K2's is unchanged").toEqual(
      recordRows,
    );
    expect(await checkoutState(admin, o)).toEqual(settledState);
    expect(settledState.attempts).toHaveLength(1);
  }, 60000);

  it("TC-DB-IDM-002-003 an Order that is not activatable leaves no record even with a new key", async () => {
    const released = await order();
    await releaseAllocations(admin, released);
    expect(
      await prepare(released, { idempotency: checkoutIdempotency("released-new-key") }),
    ).toEqual({ status: "not_activatable", reason: "RESOURCES_NOT_HELD", recordWritten: false });
    expect(await recordsOf(admin, released.profile.id)).toEqual([]);
    expect(await readAttempts(admin, released.orderId)).toEqual([]);
  }, 30000);

  it("TC-DB-IDM-002-003 the key of a start, sent again after the request is older than 60 seconds: another request digest is reused and converts nothing; the same digest is a replay that converts and leaves the record exactly as it was", async () => {
    const o = await order();
    const started = expectStatus(
      await prepare(o, { idempotency: checkoutIdempotency("k1", "d1") }),
      "start",
    );
    expect(started.recordWritten).toBe(true);
    await forceAttempt(admin, started.attemptRef, { startedSecondsAgo: 65 });
    const recordRows = await recordRowsOf(admin, o.profile.id);
    expect(recordRows).toHaveLength(1);
    const pending = await checkoutState(admin, o);
    expect(first(pending.attempts).result).toBe("PENDING");

    expect(await prepare(o, { idempotency: checkoutIdempotency("k1", "d2") })).toEqual({
      status: "reused",
    });
    expect(await checkoutState(admin, o), "reused: no conversion, updated_at included").toEqual(
      pending,
    );
    expect(await recordRowsOf(admin, o.profile.id)).toEqual(recordRows);

    expect(await prepare(o, { idempotency: checkoutIdempotency("k1", "d1") })).toEqual({
      status: "unresolved",
      attemptRef: started.attemptRef,
      creationResult: "UNKNOWN",
      converted: true,
      recordWritten: false,
    });
    const converted = await checkoutState(admin, o);
    expect(converted.attempts).toHaveLength(1);
    expect(first(converted.attempts)).toMatchObject({
      result: "UNKNOWN",
      key: first(pending.attempts).key,
    });
    expect(
      await recordRowsOf(admin, o.profile.id),
      "the record: digests, result and created_at",
    ).toEqual(recordRows);
  }, 60000);
});

// ---- TC-PAY-SEC-005-001 ----------------------------------------------------------------------------------

describe("TC-PAY-SEC-005-001 what the repository returns holds no Checkout URL and no Internal ID, and a Stripe Session ID only in the server-internal active answer (PAY-SEC-005, SPEC-110 §29, DEV-TS-005, DEV-TS-006, DEV-TS-012)", () => {
  it("TC-PAY-SEC-005-001 every kind of answer is checked for URL keys, Internal IDs and the Session ID", async () => {
    const o = await order();
    const answers: Record<string, unknown> = {};
    const start = await startAttempt(checkout(), o);
    answers.start = start;
    answers.in_progress = await prepare(o);
    const session = await sessionFor(admin, o, start);
    answers.bound = await bind(o, start.attemptRef, session);
    answers.already_bound = await bind(o, start.attemptRef, session);
    answers.not_bound_mismatch = await bind(o, start.attemptRef, await sessionFor(admin, o, start));
    answers.active = await prepare(o);

    const unknown = await order();
    const startU = await startAttempt(checkout(), unknown);
    answers.not_bound_amount = await bind(
      unknown,
      startU.attemptRef,
      await sessionFor(admin, unknown, startU, { amountTotal: 1 }),
    );
    answers.unresolved = await prepare(unknown);
    answers.recorded = await checkout().recordCheckoutAttemptResult({
      orderRef: unknown.orderRef,
      attemptRef: startU.attemptRef,
      result: "UNKNOWN",
      errorCode: "UNKNOWN_RESULT",
    });
    answers.unchanged = await checkout().recordCheckoutAttemptResult({
      orderRef: unknown.orderRef,
      attemptRef: startU.attemptRef,
      result: "FAILED",
      errorCode: "TEMPORARY_FAILURE",
    });

    const conflict = await order();
    await setOrderState(admin, conflict.orderRef, "EXPIRED");
    answers.state_conflict = await prepare(conflict);
    const released = await order();
    await releaseAllocations(admin, released);
    answers.not_activatable = await prepare(released);
    answers.not_found = await prepare(released, { orderRef: randomUUID() });

    const internalIds = new Set<string>();
    for (const row of [o, unknown, conflict, released]) {
      internalIds.add(row.orderId);
      internalIds.add(row.profile.id);
      for (const a of await readAttempts(admin, row.orderId)) internalIds.add(a.id);
      for (const b of await readBindings(admin, row.orderId)) internalIds.add(b.id);
    }
    const idKey = /^id$|[a-z]Id$/;
    for (const [name, answer] of Object.entries(answers)) {
      const keys = keysOf(answer);
      // urlReturnDeadlineMs is a number on the monotonic clock (not a URL): it is the only key that may say "url".
      expect(
        keys.filter((key) => /url/i.test(key) && key !== "urlReturnDeadlineMs"),
        `${name}: no URL key`,
      ).toEqual([]);
      for (const deadline of ["providerCallDeadlineMs", "urlReturnDeadlineMs"] as const) {
        const carried = (answer as Record<string, unknown>)[deadline];
        if (carried !== undefined)
          expect(Number.isFinite(carried), `${name}: ${deadline} is a finite number`).toBe(true);
      }
      expect(
        keys.filter((key) => idKey.test(key) && key !== "sessionId"),
        `${name}: no internal id key`,
      ).toEqual([]);
      for (const text of stringsOf(answer)) {
        expect(internalIds.has(text), `${name}: no Internal ID value`).toBe(false);
        expect(text, `${name}: no URL value`).not.toMatch(/^https?:/);
      }
      if (name !== "active")
        expect(
          stringsOf(answer).filter((text) => text.startsWith("cs_")),
          `${name}: no Session ID outside active`,
        ).toEqual([]);
      if (name !== "active") expect(keys, `${name}: no sessionId key`).not.toContain("sessionId");
    }
    for (const [name, deadline] of [
      ["start", "providerCallDeadlineMs"],
      ["bound", "urlReturnDeadlineMs"],
      ["already_bound", "urlReturnDeadlineMs"],
      ["active", "urlReturnDeadlineMs"],
    ] as const)
      expect(
        typeof (answers[name] as Record<string, unknown>)[deadline],
        `${name}: ${deadline}`,
      ).toBe("number");
    expect(keysOf(answers.active)).toContain("sessionId");
    expect((answers.active as { sessionId: string }).sessionId).toBe(session.sessionId);
  }, 60000);
});

// ---- TC-DEV-DB-010-001 -----------------------------------------------------------------------------------

describe("TC-DEV-DB-010-001 the repository does not call the provider: no Stripe port, no provider or network import, no Stripe dependency (DEV-DB-010, DEV-PAY-001, plan implementation boundary)", () => {
  it("TC-DEV-DB-010-001 the factory takes the pool and an optional dependency that holds the monotonic clock only (never a provider port), offers exactly the three operations, and the source and package import nothing of providers, Stripe or the network", async () => {
    // The pool, and an optional dependency object that holds the monotonic clock only (plan D-9; never a provider port).
    expect(createCheckoutAttemptRepository.length).toBe(2);
    expect(Object.keys(createCheckoutAttemptRepository(pool)).sort()).toEqual([
      "bindCheckoutAndAwaitPayment",
      "prepareCheckoutAttempt",
      "recordCheckoutAttemptResult",
    ]);

    const source = await readFile(
      new URL("../../packages/db/src/transactions/checkout-attempt.ts", import.meta.url),
      "utf8",
    );
    const specifiers = [...source.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map(
      (m) => m[1] as string,
    );
    expect(specifiers.length).toBeGreaterThan(0);
    for (const specifier of specifiers) {
      expect(specifier, specifier).not.toMatch(
        /providers|stripe|^apps\/|\/apps\/|node:(?:http|https|net|tls|dns|http2)|undici|node-fetch|axios/i,
      );
    }
    expect(source).not.toMatch(/\bfetch\s*\(|\bXMLHttpRequest\b|\bhttps?\.request\b/);

    const manifest = JSON.parse(
      await readFile(new URL("../../packages/db/package.json", import.meta.url), "utf8"),
    ) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    const dependencies = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
    expect(dependencies.filter((name) => /stripe|providers/i.test(name))).toEqual([]);
  }, 30000);
});

// ---- TC-REL-DB-008-001 -----------------------------------------------------------------------------------

describe("TC-REL-DB-008-001 a lost COMMIT acknowledgement is commit_unknown, and the same input then converges without a second Attempt or Binding (REL-DB-006, REL-DB-008, DB-TXN-003, REL-PAY-004, FP.DB.AFTER_COMMIT_SENT_BEFORE_ACK)", () => {
  async function throughProxy(mode: "drop_ack" | "drop_request") {
    const target = new URL(url as string);
    target.username = "app_api_runtime";
    target.password = "";
    const proxy = await startCommitAcknowledgementDropProxy(target, { mode });
    const lossy = new Pool({ connectionString: proxy.url, ssl: false, max: 1 });
    lossy.on("error", () => undefined);
    return { proxy, lossy };
  }

  it("TC-REL-DB-008-001 prepare, drop_ack: commit_unknown, the Attempt is committed, and the same call finds it running (same key, still one Attempt)", async () => {
    const o = await order();
    const { proxy, lossy } = await throughProxy("drop_ack");
    try {
      expect(
        await createCheckoutAttemptRepository(lossy).prepareCheckoutAttempt({
          orderRef: o.orderRef,
          principalProfileRef: o.profile.ref,
        }),
      ).toEqual({ status: "commit_unknown" });
      expect(proxy.didDrop()).toBe(true);
    } finally {
      await lossy.end();
      await proxy.close();
    }
    const committed = await readAttempts(admin, o.orderId);
    expect(committed).toHaveLength(1);
    expect(expectStatus(await prepare(o), "in_progress").attemptRef).toBe(first(committed).ref);
    expect(await readAttempts(admin, o.orderId)).toEqual(committed);
  }, 60000);

  it("TC-REL-DB-008-001 prepare, drop_request: commit_unknown, nothing is committed, and the same call then creates exactly one Attempt", async () => {
    const o = await order();
    const { proxy, lossy } = await throughProxy("drop_request");
    try {
      expect(
        await createCheckoutAttemptRepository(lossy).prepareCheckoutAttempt({
          orderRef: o.orderRef,
          principalProfileRef: o.profile.ref,
        }),
      ).toEqual({ status: "commit_unknown" });
      expect(proxy.didDrop()).toBe(true);
    } finally {
      await lossy.end();
      await proxy.close();
    }
    expect(await readAttempts(admin, o.orderId)).toEqual([]);
    expect(expectStatus(await prepare(o), "start").mode).toBe("created");
    expect(await readAttempts(admin, o.orderId)).toHaveLength(1);
  }, 60000);

  it("TC-REL-DB-008-001 bind, drop_ack: commit_unknown, the Binding is committed, and the same input is already_bound; bind, drop_request: nothing is committed and the same input then binds once", async () => {
    const acked = await order();
    const startA = await startAttempt(checkout(), acked);
    const sessionA = await sessionFor(admin, acked, startA);
    const ackProxy = await throughProxy("drop_ack");
    try {
      expect(
        await createCheckoutAttemptRepository(ackProxy.lossy).bindCheckoutAndAwaitPayment(
          bindInput(acked, startA, sessionA),
        ),
      ).toEqual({ status: "commit_unknown" });
      expect(ackProxy.proxy.didDrop()).toBe(true);
    } finally {
      await ackProxy.lossy.end();
      await ackProxy.proxy.close();
    }
    const committed = await checkoutState(admin, acked);
    expect(committed.bindings).toHaveLength(1);
    expect(committed.order.state).toBe("AWAITING_PAYMENT");
    expect(
      expectStatus(await bind(acked, startA.attemptRef, sessionA), "already_bound").status,
    ).toBe("already_bound");
    expect(await checkoutState(admin, acked)).toEqual(committed);

    const dropped = await order();
    const startD = await startAttempt(checkout(), dropped);
    const sessionD = await sessionFor(admin, dropped, startD);
    const before = await checkoutState(admin, dropped);
    const dropProxy = await throughProxy("drop_request");
    try {
      expect(
        await createCheckoutAttemptRepository(dropProxy.lossy).bindCheckoutAndAwaitPayment(
          bindInput(dropped, startD, sessionD),
        ),
      ).toEqual({ status: "commit_unknown" });
      expect(dropProxy.proxy.didDrop()).toBe(true);
    } finally {
      await dropProxy.lossy.end();
      await dropProxy.proxy.close();
    }
    expect(await checkoutState(admin, dropped)).toEqual(before);
    expectStatus(await bind(dropped, startD.attemptRef, sessionD), "bound");
    expect(await readBindings(admin, dropped.orderId)).toHaveLength(1);
  }, 60000);
});

// ---- TC-DEV-TS-012-001 -----------------------------------------------------------------------------------

describe("TC-DEV-TS-012-001 inputs are checked exactly before the database is touched: an invalid value is a RangeError with no connection (DEV-TS-012, DEV-DB-009, SPEC-110 §29)", () => {
  const ref = "0b1f6c1e-3c7e-4a53-9f55-3a8d1f6a2b11";
  const digest = new Uint8Array(32);
  const goodPrepare = { orderRef: ref, principalProfileRef: ref };
  const goodSession = {
    sessionId: "cs_test_synthetic_valid",
    createdAt: 1_700_000_000,
    expiresAt: 1_700_001_860,
    amountTotal: 6000,
    currency: "JPY",
  };
  const goodBind = { orderRef: ref, attemptRef: ref, session: goodSession };
  const goodRecord = {
    orderRef: ref,
    attemptRef: ref,
    result: "FAILED",
    errorCode: "TEMPORARY_FAILURE",
  };

  const prepareCases: [string, unknown][] = [
    ["orderRef is not a UUID", { ...goodPrepare, orderRef: "order-1" }],
    ["orderRef is uppercase", { ...goodPrepare, orderRef: ref.toUpperCase() }],
    ["principalProfileRef is empty", { ...goodPrepare, principalProfileRef: "" }],
    ["an unknown key", { ...goodPrepare, customerId: "1" }],
    [
      "idempotency of another operation",
      {
        ...goodPrepare,
        idempotency: { operationId: "API-PUR-CART-001", keyDigest: digest, requestDigest: digest },
      },
    ],
    [
      "a short key digest",
      {
        ...goodPrepare,
        idempotency: {
          operationId: "API-CHK-001",
          keyDigest: new Uint8Array(31),
          requestDigest: digest,
        },
      },
    ],
    [
      "a string key digest",
      {
        ...goodPrepare,
        idempotency: { operationId: "API-CHK-001", keyDigest: "abc", requestDigest: digest },
      },
    ],
  ];
  const bindCases: [string, unknown][] = [
    ["attemptRef is not a UUID", { ...goodBind, attemptRef: "attempt" }],
    ["an unknown key", { ...goodBind, extra: 1 }],
    ["a session with an unknown key", { ...goodBind, session: { ...goodSession, url: "x" } }],
    [
      "a session ID that is not a Checkout Session",
      { ...goodBind, session: { ...goodSession, sessionId: "pi_test_1" } },
    ],
    ["an empty Session ID", { ...goodBind, session: { ...goodSession, sessionId: "cs_" } }],
    [
      "a Session ID with a space",
      { ...goodBind, session: { ...goodSession, sessionId: "cs_test 1" } },
    ],
    [
      "a Session ID over 255 characters",
      { ...goodBind, session: { ...goodSession, sessionId: `cs_${"a".repeat(253)}` } },
    ],
    ["createdAt zero", { ...goodBind, session: { ...goodSession, createdAt: 0 } }],
    ["createdAt fractional", { ...goodBind, session: { ...goodSession, createdAt: 1.5 } }],
    ["a negative amount", { ...goodBind, session: { ...goodSession, amountTotal: -1 } }],
    ["a fractional amount", { ...goodBind, session: { ...goodSession, amountTotal: 1.5 } }],
    [
      "an amount beyond a safe integer",
      { ...goodBind, session: { ...goodSession, amountTotal: 2 ** 53 } },
    ],
    ["a string amount", { ...goodBind, session: { ...goodSession, amountTotal: "6000" } }],
    ["a lowercase currency", { ...goodBind, session: { ...goodSession, currency: "jpy" } }],
    ["a two letter currency", { ...goodBind, session: { ...goodSession, currency: "JP" } }],
  ];
  const recordCases: [string, unknown][] = [
    ["a result that is not FAILED or UNKNOWN", { ...goodRecord, result: "SUCCEEDED" }],
    ["a lowercase error code", { ...goodRecord, errorCode: "temporary failure" }],
    ["an error code over 64 characters", { ...goodRecord, errorCode: `E${"A".repeat(64)}` }],
    ["an empty error code", { ...goodRecord, errorCode: "" }],
    ["attemptRef is not a UUID", { ...goodRecord, attemptRef: "1" }],
    ["an unknown key", { ...goodRecord, note: "x" }],
    ["onlyIfPending false", { ...goodRecord, result: "UNKNOWN", onlyIfPending: false }],
    ["onlyIfPending with FAILED", { ...goodRecord, result: "FAILED", onlyIfPending: true }],
  ];

  it("TC-DEV-TS-012-001 prepare, bind and record each reject every invalid input with a RangeError and open no connection", async () => {
    const fake = createFakePool();
    const repo = createCheckoutAttemptRepository(fake.pool);
    const rejection = async (call: () => unknown) => {
      try {
        await call();
      } catch (error) {
        return error;
      }
      return undefined;
    };
    for (const [name, input] of prepareCases)
      expect(
        await rejection(() => repo.prepareCheckoutAttempt(input as never)),
        `prepare: ${name}`,
      ).toBeInstanceOf(RangeError);
    for (const [name, input] of bindCases)
      expect(
        await rejection(() => repo.bindCheckoutAndAwaitPayment(input as never)),
        `bind: ${name}`,
      ).toBeInstanceOf(RangeError);
    for (const [name, input] of recordCases)
      expect(
        await rejection(() => repo.recordCheckoutAttemptResult(input as never)),
        `record: ${name}`,
      ).toBeInstanceOf(RangeError);
    expect(fake.connectAttempts()).toBe(0);
  }, 30000);
});
