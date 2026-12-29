// The isolated database of this file (one fresh database per file, as the `db` project does) comes first: this project has no setup file of
// its own, and prepareFoundationDatabase below must never run in the shared setup database.
import "../harness/db/isolated-database.ts";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkoutReturnUrl } from "../../packages/application/src/checkout-reconciliation.ts";
import { createCheckoutAttemptRepository } from "../../packages/db/src/index.ts";
import {
  createStripeCheckoutCreator,
  createStripeLookup,
} from "../../packages/providers/stripe/src/index.ts";
import {
  checkoutState,
  forceAttempt,
  readAttempts,
  readBindings,
  readOrder,
  releaseAllocations,
  setOrderState,
} from "../harness/db/checkout-attempt-fixtures.ts";
import {
  bindOtherOrder,
  bindOwnAttemptElsewhere,
  caseKey,
  insertCase,
  keysOf,
  originalReachedStripe,
  originalRequest,
  type ReconAttempt,
  readAudits,
  readCases,
  reconState,
  resolveCases,
  returnUrlOf,
  seedReconAttempt,
  stringsOf,
  WEB_ORIGIN,
} from "../harness/db/checkout-reconciliation-fixtures.ts";
import {
  holdOrderLock,
  installConflictingBindingFault,
  type OrderLockHolder,
  RECON_ROLE,
  untilBlockedAs,
} from "../harness/db/checkout-reconciliation-hooks.ts";
import {
  buildReconciliationRig,
  type ReconciliationRig,
  type RigHooks,
} from "../harness/db/checkout-reconciliation-rig.ts";
import { runtimePool } from "../harness/db/entry-purchase-fixtures.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { SYNTHETIC_SECRET, validRequest } from "../harness/providers/stripe-checkout-support.ts";
import { createStripeDouble, mutatedSuccess } from "../harness/providers/stripe-double.ts";
import { createStripeLogRig } from "../harness/providers/stripe-log-rig.ts";

// PR-L1-3d C1 (integration: the application orchestration over the real repositories on PostgreSQL 17, and the production Stripe creator and
// lookup over the Stripe double). The scheduled reconciliation of ONE Checkout Attempt: same-key result recovery, the read-only lookup before the
// bind, and the three convergences (bind, FAILED, a Review). SPEC-150 section 21.2 (REL-PAY-003..005, REL-PAY-013..015, REL-REC-020, REL-RTY-006,
// REL-REC-002), SPEC-070 (PAY-CHK-007..011, PAY-REC-001..002), SPEC-160 (OBS-PAY-003, OBS-PAY-010, OBS-REC-002..007), SPEC-170 section 50 item 10 (a)-(f),
// TST-REL-002. Plan: ref/planning/20261216-l1-3d-reconcile-checkout-attempt.md ("1 行の処理の流れ", Test plan). The contract of the store and of the
// orchestration is fixed in the header of tests/db/l1-3d-checkout-reconciliation-repository.test.ts and in tests/harness/db/checkout-reconciliation-rig.ts:
//   deps = { store, creator, lookup, webOrigin, monotonicNow, logger } (the shape of the 3c activation deps; `attempts` -> `store`)
//   creator options { deadlineAt, maxInvocations: 1 }; lookup options { deadlineAt }; both are recorded by the rig
//   logs go to deps.logger with the correlation { operation_id: "RECON.CHECKOUT.UNKNOWN", operation_execution_id: context.operationExecutionId }.
// Written before the implementation: every case that runs the orchestration fails on the missing module until C4. E2E is not involved. Synthetic data
// only (`cs_test_...` Session IDs, example.com, sk_test_synthetic); this is not G8 and not live Provider coverage (that is G9, not executed here).
// Needs TEST_DATABASE_URL and TEST_DATABASE_CA and fails (does not skip) without them.

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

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

const first = <T>(list: readonly T[], index = 0): T => {
  const value = list[index];
  if (value === undefined) throw new Error("fixture missing");
  return value;
};

type Scenario = { attempt: ReconAttempt; rig: ReconciliationRig };
async function scenario(
  options: {
    reached?: boolean;
    startedSecondsAgo?: number;
    createdAtOffset?: number;
    hooks?: RigHooks;
    result?: "UNKNOWN" | "PENDING";
  } = {},
): Promise<Scenario> {
  const attempt = await seedReconAttempt(admin, seedPool, {
    result: options.result ?? "UNKNOWN",
    startedSecondsAgo: options.startedSecondsAgo ?? 120,
  });
  const rig = buildReconciliationRig({
    storePool: reconPool,
    createdAtSec: (attempt.startedSec ?? 0) + (options.createdAtOffset ?? 1),
    ...(options.hooks ? { hooks: options.hooks } : {}),
  });
  if (options.reached) await originalReachedStripe(rig.double, attempt);
  return { attempt, rig };
}

/** Waits (at most 5 s, real time) until `condition` holds: a case acts once the Provider double has seen a request. */
async function until(condition: () => boolean, label: string): Promise<void> {
  const stop = performance.now() + 5_000;
  while (!condition()) {
    if (performance.now() > stop) throw new Error(`timed out waiting: ${label}`);
    await delay(10);
  }
}

const sessionIdOf = (rig: ReconciliationRig, attempt: ReconAttempt): string => {
  const id = rig.double.sessionIdForKey(attempt.key);
  if (id === undefined) throw new Error("no Session exists for the Attempt's key");
  return id;
};

/** Nothing leaves the orchestration that names a Session, a URL, a key or a secret (plan "承認時の確認点" 4, OBS-PAY-001). */
function expectNoProviderValues(value: unknown, extra: readonly string[] = []): void {
  expect(keysOf(value)).not.toEqual(expect.arrayContaining(["sessionId", "url", "idempotencyKey"]));
  const text = stringsOf(value).join("\n");
  for (const forbidden of [
    "cs_test_",
    "checkout.stripe.com",
    "sk_test_",
    "r39x-checkout-",
    ...extra,
  ])
    expect(text, forbidden).not.toContain(forbidden);
}

// ---- TC-REL-PAY-003-401 -------------------------------------------------------------------------------------------------------

describe("TC-REL-PAY-003-401 the same-key result recovery re-sends the original request unchanged: same Attempt, same key, same params, same expires_at, and never a new Attempt or key (REL-PAY-003, REL-PAY-004, PAY-CHK-008, SPEC-150 section 21.2, SPEC-170 section 50 item 9)", () => {
  it("TC-REL-PAY-003-401 the original request had reached Stripe: the re-send is a replay (Idempotent-Replayed) of the same params; the Provider's request equals the original in key, line items, expires_at, URLs and metadata, with no after_expiration; one Attempt, one Session", async () => {
    const { attempt, rig } = await scenario({ reached: true });
    const result = await rig.run(attempt.ref);
    expect(result).toEqual({ status: "bound", orderRef: attempt.order.orderRef });
    const [original, resent] = rig.double.requests;
    expect(rig.double.requests).toHaveLength(2);
    expect(original?.replayed).toBe(false);
    expect(resent?.replayed).toBe(true);
    expect(resent?.idempotencyKey).toBe(attempt.key);
    expect(original?.idempotencyKey).toBe(attempt.key);
    expect(resent?.form).toEqual(original?.form);
    const form = resent?.form ?? {};
    expect(Object.keys(form).filter((name) => name.includes("after_expiration"))).toEqual([]);
    expect(form.expires_at).toBe(String((attempt.startedSec ?? 0) + 1800 + 60));
    expect(form.success_url).toBe(checkoutReturnUrl(WEB_ORIGIN, attempt.order.orderRef));
    expect(form.cancel_url).toBe(checkoutReturnUrl(WEB_ORIGIN, attempt.order.orderRef));
    expect(form.client_reference_id).toBe(attempt.order.orderRef);
    attempt.order.lines.forEach((line, index) => {
      expect(form[`line_items[${index}][price_data][unit_amount]`]).toBe(String(line.unitAmount));
      expect(form[`line_items[${index}][quantity]`]).toBe(String(line.quantity));
    });
    // The request the orchestration handed to the creator is the original one (the 3b snapshot plus the two URLs).
    expect(rig.createRequests).toEqual([originalRequest(attempt)]);
    // One Attempt with the key it always had; no new Attempt, no new key (REL-PAY-004).
    const attempts = await readAttempts(admin, attempt.order.orderId);
    expect(attempts).toHaveLength(1);
    expect(first(attempts).key).toBe(attempt.key);
    expect(rig.double.sessionsCreated).toBe(1);
  });

  it("TC-REL-PAY-003-401 the original request never reached Stripe: the reconciliation creates the Session itself, with the Attempt's own key (not a replay), and binds it", async () => {
    const { attempt, rig } = await scenario({ reached: false });
    expect(await rig.run(attempt.ref)).toEqual({
      status: "bound",
      orderRef: attempt.order.orderRef,
    });
    expect(rig.double.requests).toHaveLength(1);
    expect(first(rig.double.requests)).toMatchObject({
      idempotencyKey: attempt.key,
      replayed: false,
    });
    expect(rig.double.sessionsCreated).toBe(1);
    expect(await readAttempts(admin, attempt.order.orderId)).toHaveLength(1);
  });

  it("TC-REL-PAY-003-401 the return URL helper (Q8) is origin plus /purchase/orders/ plus the Order reference: the same string 3c sends", () => {
    const ref = "11111111-1111-4111-8111-111111111111";
    expect(checkoutReturnUrl("https://web.example.com", ref)).toBe(returnUrlOf(ref));
    expect(checkoutReturnUrl("https://web.example.com", ref)).toBe(
      "https://web.example.com/purchase/orders/11111111-1111-4111-8111-111111111111",
    );
  });
});

// ---- TC-PAY-CHK-009-401 / -402 ----------------------------------------------------------------------------------------------

describe("TC-PAY-CHK-009-401 an UNKNOWN Attempt whose Session exists and can be bound is bound after one read-only lookup (PAY-CHK-009, REL-PAY-014, SPEC-150 section 21.2, SPEC-170 section 50 item 10 (c))", () => {
  it("TC-PAY-CHK-009-401 the answer is open, the lookup is open, transaction B passes -> bound: Attempt SUCCEEDED, one active Binding, the Order AWAITING_PAYMENT, one RECOVERY_EXECUTION Audit Event; the lookup comes before transaction B, once", async () => {
    const { attempt, rig } = await scenario({ reached: true });
    const ids = randomUUID();
    const result = await rig.run(attempt.ref, { operationExecutionId: ids });
    expect(result).toEqual({ status: "bound", orderRef: attempt.order.orderRef });
    expectNoProviderValues(result);

    const state = await checkoutState(admin, attempt.order);
    expect(first(state.attempts)).toMatchObject({ ref: attempt.ref, result: "SUCCEEDED" });
    expect(state.attempts).toHaveLength(1);
    expect(state.bindings).toHaveLength(1);
    expect(first(state.bindings)).toMatchObject({
      attemptRef: attempt.ref,
      sessionId: sessionIdOf(rig, attempt),
      amount: attempt.order.total,
      currency: attempt.order.currency,
      active: true,
    });
    expect(state.order.state).toBe("AWAITING_PAYMENT");
    expect(await readCases(admin, attempt)).toEqual([]);
    const audits = await readAudits(admin, ids);
    expect(audits).toHaveLength(1);
    expect(first(audits)).toMatchObject({
      type: "RECOVERY_EXECUTION",
      actorType: "SYSTEM_WORKER",
      operationId: "RECON.CHECKOUT.UNKNOWN",
      executionId: ids,
      auditResult: "COMMITTED",
    });
    expect(first(audits).recoveryId).toMatch(/^[0-9a-f-]{36}$/);

    // The order of the work (REL-PAY-001: no Provider call inside a transaction; REL-PAY-014: the lookup before transaction B).
    const steps = rig.trace.filter(
      (entry) => !entry.startsWith("log:") && !entry.endsWith(":returned"),
    );
    expect(steps).toEqual(["store:claim", "create", "store:precheck", "lookup", "store:bind"]);
    expect(rig.double.retrieves).toHaveLength(1);
    expect(rig.eventsOf("reliability.unknown_result.resolved")).toHaveLength(1);
    expect(rig.eventsOf("payment.checkout.binding_completed")).toHaveLength(1);
    expect(rig.eventsOf("recovery.automatic.completed")).toHaveLength(1);
    expect(rig.eventsOf("reconciliation.item.completed")).toHaveLength(1);
  });

  it("TC-PAY-CHK-009-401 a Session that is already complete at Stripe (paid after the answer was lost) is bound too, and the lookup says so (a complete lookup has no freshness limit: TC-REL-PAY-014-403 binds it 20 seconds later at the repository; through the orchestration the bind is bounded by the item's 15 seconds, TC-REL-REC-002-401, PR #175 review 2)", async () => {
    const { attempt, rig } = await scenario({ reached: true });
    rig.double.setSessionStatus(sessionIdOf(rig, attempt), "complete");
    expect(await rig.run(attempt.ref)).toEqual({
      status: "bound",
      orderRef: attempt.order.orderRef,
    });
    expect((await readOrder(admin, attempt.order.orderRef)).state).toBe("AWAITING_PAYMENT");
  });
});

describe("TC-PAY-CHK-009-402 the reconciliation is idempotent: a second call on the same row changes nothing and calls no Provider (SPEC-170 section 50 item 10 (e), TST-REC-001..003, INF-WRK-003)", () => {
  it("TC-PAY-CHK-009-402 the call right after bound is already_resolved(SUCCEEDED): the database, the Audit Events and the Provider counts are unchanged", async () => {
    const { attempt, rig } = await scenario({ reached: true });
    expect((await rig.run(attempt.ref)).status).toBe("bound");
    const before = await reconState(admin, attempt);
    const posts = rig.double.requests.length;
    const gets = rig.double.retrieves.length;
    expect(await rig.run(attempt.ref)).toEqual({
      status: "already_resolved",
      creationResult: "SUCCEEDED",
    });
    expect(await reconState(admin, attempt)).toEqual(before);
    expect(rig.double.requests).toHaveLength(posts);
    expect(rig.double.retrieves).toHaveLength(gets);
  });
});

// ---- TC-REL-PAY-014-401 .. -404 --------------------------------------------------------------------------------------------

describe("TC-REL-PAY-014-401 a lookup of expired + unpaid ends the Checkout for good: the Attempt becomes FAILED, and only that (REL-PAY-014, PAY-CHK-007, PAY-CHK-009..011, SPEC-170 section 50 item 10 (c))", () => {
  it("TC-REL-PAY-014-401 the answer is open but the lookup is expired and unpaid -> failed: no Binding, the Order still PREPARED (resources held), no Case, one Audit Event; a following purchase continuation makes a new Attempt with a new key", async () => {
    const { attempt, rig } = await scenario({ reached: true });
    rig.double.setSessionStatus(sessionIdOf(rig, attempt), "expired");
    const ids = randomUUID();
    const result = await rig.run(attempt.ref, { operationExecutionId: ids });
    expect(result).toEqual({ status: "failed", orderRef: attempt.order.orderRef });
    expectNoProviderValues(result);
    const state = await checkoutState(admin, attempt.order);
    expect(first(state.attempts)).toMatchObject({ ref: attempt.ref, result: "FAILED" });
    expect(state.bindings).toEqual([]);
    expect(state.order.state).toBe("PREPARED");
    expect(await readCases(admin, attempt)).toEqual([]);
    const failedAudits = await readAudits(admin, ids);
    expect(failedAudits).toHaveLength(1);
    expect(
      first(failedAudits).reviewRef,
      "no Case exists: the Audit Event has no consistency_review_ref (SPEC-160 section 37)",
    ).toBeNull();

    // PAY-CHK-010: the Order may continue with a new Attempt (a new key); PAY-CHK-011 holds because the FAILED Session is not payable.
    const next = await createCheckoutAttemptRepository(seedPool).prepareCheckoutAttempt({
      orderRef: attempt.order.orderRef,
      principalProfileRef: attempt.order.profile.ref,
    });
    expect(next).toMatchObject({ status: "start", mode: "new_attempt" });
    if (next.status !== "start") throw new Error("a start was expected");
    expect(next.attemptRef).not.toBe(attempt.ref);
    expect(next.request.idempotencyKey).not.toBe(attempt.key);
    expect(await readAttempts(admin, attempt.order.orderId)).toHaveLength(2);
  });

  it("TC-REL-PAY-014-401 a terminal Order does not stop the FAILED: the Order is not changed (a CANCELED Order stays CANCELED)", async () => {
    const { attempt, rig } = await scenario({ reached: true });
    await releaseAllocations(admin, attempt.order);
    await setOrderState(admin, attempt.order.orderRef, "CANCELED");
    rig.double.setSessionStatus(sessionIdOf(rig, attempt), "expired");
    expect(await rig.run(attempt.ref)).toEqual({
      status: "failed",
      orderRef: attempt.order.orderRef,
    });
    expect((await readOrder(admin, attempt.order.orderRef)).state).toBe("CANCELED");
    expect(await readCases(admin, attempt)).toEqual([]);
  });
});

describe("TC-REL-PAY-014-402 a failed lookup, or a Session that is expired but not unpaid, neither binds nor fails the Attempt (REL-PAY-014, SPEC-150 section 21.2)", () => {
  it("TC-REL-PAY-014-402 a lookup that fails (a temporary 5xx, a definitive 404) -> still_unknown LOOKUP_FAILED; nothing is written, no Case, no Audit Event, no new Attempt", async () => {
    for (const status of [500, 404]) {
      const { attempt, rig } = await scenario({ reached: true });
      rig.double.injectRetrieveFault(status);
      const before = await reconState(admin, attempt);
      expect(await rig.run(attempt.ref), `lookup ${status}`).toEqual({
        status: "still_unknown",
        converted: false,
        reason: "LOOKUP_FAILED",
      });
      expect(await reconState(admin, attempt), `lookup ${status}`).toEqual(before);
      expect(rig.double.retrieves, "one lookup, no retry inside the item").toHaveLength(1);
    }
  });

  it("TC-REL-PAY-014-402 an expired Session that is not unpaid (paid) -> still_unknown LOOKUP_UNSETTLED: neither bound nor FAILED, and the next call finds the same Session again", async () => {
    const { attempt, rig } = await scenario({ reached: true });
    const sessionId = sessionIdOf(rig, attempt);
    rig.double.setSessionStatus(sessionId, "expired");
    rig.double.setSessionPaymentStatus(sessionId, "paid");
    const before = await reconState(admin, attempt);
    expect(await rig.run(attempt.ref)).toEqual({
      status: "still_unknown",
      converted: false,
      reason: "LOOKUP_UNSETTLED",
    });
    expect(await reconState(admin, attempt)).toEqual(before);
    expect(await readCases(admin, attempt)).toEqual([]);
  });
});

describe("TC-REL-PAY-014-404 the FAILED rule applies whether or not an unresolved Case exists, and leaves the Case and the Order as they are (REL-PAY-014, REL-PAY-015, UCR-150-009)", () => {
  it("TC-REL-PAY-014-404 a Case is recorded first (the answer disagreed with the Order); within 30 minutes the lookup then says expired + unpaid -> the Attempt is FAILED, the Case is still unresolved, the Order is still REVIEW_REQUIRED", async () => {
    const { attempt, rig } = await scenario();
    rig.double.inject(mutatedSuccess({ amount_total: Number(attempt.order.total) + 1 }));
    const review = await rig.run(attempt.ref);
    expect(review).toMatchObject({ status: "review_required", reason: "PAY_BINDING_INCONSISTENT" });
    const caseRows = await readCases(admin, attempt);
    expect(caseRows).toHaveLength(1);
    expect(first(caseRows).resolved).toBe(false);

    rig.double.setSessionStatus(sessionIdOf(rig, attempt), "expired");
    const ids = randomUUID();
    expect(await rig.run(attempt.ref, { operationExecutionId: ids })).toEqual({
      status: "failed",
      orderRef: attempt.order.orderRef,
    });
    const state = await checkoutState(admin, attempt.order);
    expect(first(state.attempts).result).toBe("FAILED");
    expect(
      state.order.state,
      "Order REVIEW_REQUIRED -> PAYMENT_FAILED is the Order reconciliation's (section 42), not this one's",
    ).toBe("REVIEW_REQUIRED");
    expect(await readCases(admin, attempt)).toEqual(caseRows);
    expect(state.bindings).toEqual([]);
    const audits = await readAudits(admin, ids);
    expect(audits).toHaveLength(1);
    // SPEC-160 section 37 "repaired target + Case when present": the Case that already exists is the Audit Event's consistency_review_ref.
    expect(first(audits).reviewRef).toBe(first(caseRows).ref);
  });
});

// ---- TC-REL-PAY-015-401 .. -405 --------------------------------------------------------------------------------------------

type Mismatch = {
  readonly condition:
    | "AMOUNT_MISMATCH"
    | "CURRENCY_MISMATCH"
    | "EXPIRES_AT_MISMATCH"
    | "CREATED_EXPIRY_WINDOW_MISMATCH";
  readonly patch: (attempt: ReconAttempt) => Parameters<typeof mutatedSuccess>[0];
};
const MISMATCHES: readonly Mismatch[] = [
  { condition: "AMOUNT_MISMATCH", patch: (a) => ({ amount_total: Number(a.order.total) + 1 }) },
  { condition: "CURRENCY_MISMATCH", patch: () => ({ currency: "usd" }) },
  {
    condition: "EXPIRES_AT_MISMATCH",
    patch: (a) => ({ expires_at: (a.startedSec ?? 0) + 1800 + 60 + 10 }),
  },
  // created + 30 minutes lands after expires_at (the request's expires_at is start + 1860).
  {
    condition: "CREATED_EXPIRY_WINDOW_MISMATCH",
    patch: (a) => ({ created: (a.startedSec ?? 0) + 100 }),
  },
];

describe("TC-REL-PAY-015-401 a Session whose answer disagrees with the Order is an immediate Review, without waiting 30 minutes and without a lookup (REL-PAY-015 item 1, REL-REC-020, OBS-PAY-003, SPEC-170 section 50 item 10 (a))", () => {
  for (const mismatch of MISMATCHES) {
    it(`TC-REL-PAY-015-401 ${mismatch.condition}: PAY_BINDING_INCONSISTENT, the Order PREPARED -> REVIEW_REQUIRED, one Case (epoch-1, two FKs, details only condition and provider_status open), the Attempt stays UNKNOWN, no Binding, no lookup`, async () => {
      const { attempt, rig } = await scenario();
      rig.double.inject(mutatedSuccess(mismatch.patch(attempt)));
      const ids = randomUUID();
      const result = await rig.run(attempt.ref, { operationExecutionId: ids });
      const cases = await readCases(admin, attempt);
      expect(cases).toHaveLength(1);
      const row = first(cases);
      expect(result).toEqual({
        status: "review_required",
        orderRef: attempt.order.orderRef,
        caseRef: row.ref,
        reason: "PAY_BINDING_INCONSISTENT",
        condition: mismatch.condition,
        caseLifecycle: "OPEN",
        orderMovedToReview: true,
      });
      expectNoProviderValues(result);
      expect(row).toMatchObject({
        key: `r150:PAY_BINDING_INCONSISTENT:checkout_attempt:${attempt.ref}:epoch-1`,
        reason: "PAY_BINDING_INCONSISTENT",
        orderId: attempt.order.orderId,
        attemptId: attempt.id,
        onlyOrderAndAttempt: true,
        resolved: false,
        details: { condition: mismatch.condition, provider_status: "open" },
      });
      expect(Object.keys(row.details).sort()).toEqual(["condition", "provider_status"]);
      expectNoProviderValues(row.details, [attempt.order.total]);
      const state = await checkoutState(admin, attempt.order);
      expect(first(state.attempts).result).toBe("UNKNOWN");
      expect(state.order.state).toBe("REVIEW_REQUIRED");
      expect(state.bindings).toEqual([]);
      expect(rig.calls.lookup, "REL-PAY-015 items 1 to 3 are judged before the lookup").toBe(0);
      expect(rig.double.retrieves).toHaveLength(0);
      expect(await readAudits(admin, ids)).toHaveLength(1);
      // OBS-PAY-003 / PAY-ORD-009: an amount or currency that differs from the Order is a CONSISTENCY_FAILURE record; the observed values are
      // only ever in the log (never in the result or in the Case). The lifecycle event (OPEN) is also CONSISTENCY_FAILURE by OBS-REC-006, so it is excluded by event_name.
      const consistency = rig.log.records.filter(
        (record) =>
          record.failure_class === "CONSISTENCY_FAILURE" &&
          record.event_name === "payment.checkout.binding_completed",
      );
      expect(consistency).toHaveLength(
        mismatch.condition === "AMOUNT_MISMATCH" || mismatch.condition === "CURRENCY_MISMATCH"
          ? 1
          : 0,
      );
      for (const record of consistency) expect(record).toMatchObject({ level: "ERROR" });
    });
  }
});

describe("TC-OBS-PAY-003-401 an amount or currency that differs from the Order is a CONSISTENCY_FAILURE record also when the Attempt already has an unresolved Case: only the Case's own events are held back (OBS-PAY-003, PAY-ORD-009, REL-PAY-015, OBS-REC-004..007, PR #175 review 4)", () => {
  const consistencyOf = (rig: ReconciliationRig) =>
    rig.log.records.filter((record) => record.failure_class === "CONSISTENCY_FAILURE");

  /** An unresolved Case of another reason is there first (a Payment Deadline that had passed); then the answer disagrees with the Order. */
  async function withOpenCase(patch: Mismatch["patch"]) {
    const { attempt, rig } = await scenario();
    const caseRef = await insertCase(admin, attempt, {
      reason: "PAY_CHECKOUT_RESULT_UNRESOLVED",
      epoch: 1,
      resolved: false,
      condition: "PAYMENT_DEADLINE_PASSED",
    });
    rig.double.inject(mutatedSuccess(patch(attempt)), 2);
    return { attempt, rig, caseRef, before: await reconState(admin, attempt) };
  }

  for (const mismatch of MISMATCHES) {
    const money =
      mismatch.condition === "AMOUNT_MISMATCH" || mismatch.condition === "CURRENCY_MISMATCH";
    it(`TC-OBS-PAY-003-401 ${mismatch.condition} with an unresolved Case: review_already_open, nothing written, no lifecycle or review_required event, ${money ? "one CONSISTENCY_FAILURE record for each detection" : "no CONSISTENCY_FAILURE record (not a money mismatch)"}`, async () => {
      const { attempt, rig, caseRef, before } = await withOpenCase(mismatch.patch);
      for (const detections of [1, 2]) {
        const result = await rig.run(attempt.ref);
        // The public result does not name the mismatch (the contract with the worker is unchanged).
        expect(result).toEqual({
          status: "review_already_open",
          orderRef: attempt.order.orderRef,
          caseRef,
        });
        const records = consistencyOf(rig);
        expect(records).toHaveLength(money ? detections : 0);
        for (const record of records)
          expect(record).toMatchObject({
            event_name: "payment.checkout.binding_completed",
            level: "ERROR",
            result: "FAILED",
            error_code: mismatch.condition,
            target_type: "CHECKOUT_ATTEMPT",
            target_ref: attempt.ref,
          });
      }
      expect(rig.eventsOf("consistency_review.lifecycle.changed")).toEqual([]);
      expect(rig.eventsOf("payment.order.review_required")).toEqual([]);
      expect(rig.calls.lookup).toBe(0);
      expect(await reconState(admin, attempt)).toEqual(before);
    });
  }
});

describe("TC-REL-PAY-015-407 a same-key answer whose created is at or after its expires_at is the same immediate Review as any created + 30 minutes after expires_at: the Provider adapter hands it over and the pre-check judges it (REL-PAY-015 item 1, SPEC-110 section 29 step 9, REL-REC-020 condition table, PR #175 review 3)", () => {
  // The request's expires_at is start + 1860: `created` equal to it, and one minute after it.
  for (const [name, offset] of [
    ["equal to", 1860],
    ["after", 1920],
  ] as const)
    it(`TC-REL-PAY-015-407 created ${name} expires_at: PAY_BINDING_INCONSISTENT / CREATED_EXPIRY_WINDOW_MISMATCH at once (not PROVIDER_UNKNOWN until 30 minutes), the Order PREPARED -> REVIEW_REQUIRED, one Case with provider_status open, the Attempt stays UNKNOWN, no Binding, no lookup`, async () => {
      const { attempt, rig } = await scenario();
      rig.double.inject(mutatedSuccess({ created: (attempt.startedSec ?? 0) + offset }));
      const ids = randomUUID();
      const result = await rig.run(attempt.ref, { operationExecutionId: ids });
      const cases = await readCases(admin, attempt);
      expect(cases).toHaveLength(1);
      const row = first(cases);
      expect(result).toEqual({
        status: "review_required",
        orderRef: attempt.order.orderRef,
        caseRef: row.ref,
        reason: "PAY_BINDING_INCONSISTENT",
        condition: "CREATED_EXPIRY_WINDOW_MISMATCH",
        caseLifecycle: "OPEN",
        orderMovedToReview: true,
      });
      expect(row).toMatchObject({
        key: `r150:PAY_BINDING_INCONSISTENT:checkout_attempt:${attempt.ref}:epoch-1`,
        resolved: false,
        details: { condition: "CREATED_EXPIRY_WINDOW_MISMATCH", provider_status: "open" },
      });
      const state = await checkoutState(admin, attempt.order);
      expect(first(state.attempts).result).toBe("UNKNOWN");
      expect(state.order.state).toBe("REVIEW_REQUIRED");
      expect(state.bindings).toEqual([]);
      expect(rig.calls).toMatchObject({ create: 1, precheck: 1, lookup: 0, bind: 0 });
      expect(rig.double.retrieves).toHaveLength(0);
      expect(await readAudits(admin, ids)).toHaveLength(1);
    });
});

describe("TC-REL-PAY-015-402 a Session ID that belongs to another Order, or an Attempt Binding that names another Session, is an immediate Review and never an exception (REL-PAY-015 items 2 and 3, REL-REC-020, SPEC-170 section 50 item 10 (a))", () => {
  async function expectReview(
    s: Scenario,
    condition: string,
    providerStatus: string,
    lookups: number,
  ): Promise<void> {
    const result = await s.rig.run(s.attempt.ref);
    const row = first(await readCases(admin, s.attempt));
    expect(result).toEqual({
      status: "review_required",
      orderRef: s.attempt.order.orderRef,
      caseRef: row.ref,
      reason: "PAY_BINDING_INCONSISTENT",
      condition,
      caseLifecycle: "OPEN",
      orderMovedToReview: true,
    });
    expect(row).toMatchObject({
      onlyOrderAndAttempt: true,
      details: { condition, provider_status: providerStatus },
    });
    expect(s.rig.double.retrieves).toHaveLength(lookups);
    const state = await checkoutState(admin, s.attempt.order);
    expect(first(state.attempts).result).toBe("UNKNOWN");
    expect(state.order.state).toBe("REVIEW_REQUIRED");
    expect(state.bindings).toEqual([]);
  }

  it("TC-REL-PAY-015-402 the Session ID is already bound to another Order, found by the pre-check (before the lookup): SESSION_BOUND_TO_OTHER_ORDER with provider_status open, no lookup", async () => {
    const s = await scenario();
    await bindOtherOrder(admin, seedPool, s.rig.double.peekNextSessionId());
    await expectReview(s, "SESSION_BOUND_TO_OTHER_ORDER", "open", 0);
  });

  it("TC-REL-PAY-015-402 the other Order's Binding appears after the pre-check and is found by transaction B's read: provider_status is the lookup's (the answer was open, the lookup says complete)", async () => {
    const s = await scenario({ reached: true });
    const sessionId = sessionIdOf(s.rig, s.attempt);
    s.rig.hooks.onRetrieve = async () => {
      s.rig.double.setSessionStatus(sessionId, "complete");
      await bindOtherOrder(admin, seedPool, sessionId);
    };
    await expectReview(s, "SESSION_BOUND_TO_OTHER_ORDER", "complete", 1);
  });

  it("TC-REL-PAY-015-402 the Binding INSERT meets the unique Session ID (23505) after every read found nothing: the savepoint is rolled back, the result is the same Review (not an exception), provider_status is the lookup's complete", async () => {
    const s = await scenario({ reached: true });
    const sessionId = sessionIdOf(s.rig, s.attempt);
    const other = await seedReconAttempt(admin, seedPool, { result: "SUCCEEDED" });
    const fault = await installConflictingBindingFault(admin, {
      orderId: other.order.orderId,
      attemptId: other.id,
    });
    try {
      s.rig.hooks.onRetrieve = () => s.rig.double.setSessionStatus(sessionId, "complete");
      await expectReview(s, "SESSION_BOUND_TO_OTHER_ORDER", "complete", 1);
      expect(
        await fault.raised(),
        "the INSERT really ran into the unique Session ID",
      ).toBeGreaterThan(0);
    } finally {
      await fault.remove();
    }
    expect(
      await readBindings(admin, other.order.orderId),
      "the helper row was undone with the failed statement",
    ).toEqual([]);
  });

  it("TC-REL-PAY-015-402 the Attempt already has a Binding of another Session ID: ATTEMPT_BINDING_SESSION_MISMATCH, provider_status open, no lookup", async () => {
    const s = await scenario({ reached: true });
    await bindOwnAttemptElsewhere(admin, s.attempt);
    const result = await s.rig.run(s.attempt.ref);
    const row = first(await readCases(admin, s.attempt));
    expect(result).toMatchObject({
      status: "review_required",
      reason: "PAY_BINDING_INCONSISTENT",
      condition: "ATTEMPT_BINDING_SESSION_MISMATCH",
      caseRef: row.ref,
    });
    expect(row.details).toEqual({
      condition: "ATTEMPT_BINDING_SESSION_MISMATCH",
      provider_status: "open",
    });
    expect(s.rig.double.retrieves).toHaveLength(0);
    expect((await readOrder(admin, s.attempt.order.orderRef)).state).toBe("REVIEW_REQUIRED");
    expect(first(await readAttempts(admin, s.attempt.order.orderId)).result).toBe("UNKNOWN");
  });
});

describe("TC-REL-PAY-015-403 an Order, a Payment Deadline or resources that no longer allow the bind, with a lookup of open or complete, is a Review of PAY_CHECKOUT_RESULT_UNRESOLVED (REL-PAY-015 item 4, REL-REC-020, SPEC-170 section 50 item 10 (b))", () => {
  async function expectUnresolved(
    s: Scenario,
    condition: string,
    providerStatus: "open" | "complete",
    orderMoved: boolean,
  ): Promise<void> {
    const ids = randomUUID();
    const result = await s.rig.run(s.attempt.ref, { operationExecutionId: ids });
    const row = first(await readCases(admin, s.attempt));
    expect(result).toEqual({
      status: "review_required",
      orderRef: s.attempt.order.orderRef,
      caseRef: row.ref,
      reason: "PAY_CHECKOUT_RESULT_UNRESOLVED",
      condition,
      caseLifecycle: "OPEN",
      orderMovedToReview: orderMoved,
    });
    expect(row).toMatchObject({
      key: caseKey("PAY_CHECKOUT_RESULT_UNRESOLVED", s.attempt.ref, 1),
      onlyOrderAndAttempt: true,
      details: { condition, provider_status: providerStatus },
    });
    expect(s.rig.double.retrieves, "the lookup came first").toHaveLength(1);
    const state = await checkoutState(admin, s.attempt.order);
    expect(first(state.attempts).result).toBe("UNKNOWN");
    expect(state.bindings).toEqual([]);
    expect(await readAudits(admin, ids)).toHaveLength(orderMoved ? 1 : 0);
  }

  for (const lookupStatus of ["open", "complete"] as const)
    it(`TC-REL-PAY-015-403 the Order is AWAITING_PAYMENT (not PREPARED) and the lookup is ${lookupStatus}: ORDER_NOT_PREPARED, the Order moves AWAITING_PAYMENT -> REVIEW_REQUIRED, provider_status ${lookupStatus}`, async () => {
      const s = await scenario({ reached: true });
      await setOrderState(admin, s.attempt.order.orderRef, "AWAITING_PAYMENT");
      if (lookupStatus === "complete")
        s.rig.double.setSessionStatus(sessionIdOf(s.rig, s.attempt), "complete");
      await expectUnresolved(s, "ORDER_NOT_PREPARED", lookupStatus, true);
      expect((await readOrder(admin, s.attempt.order.orderRef)).state).toBe("REVIEW_REQUIRED");
    });

  it("TC-REL-PAY-015-403 the Payment Deadline (the Session's created + 30 minutes) is already past when the lookup says open: PAYMENT_DEADLINE_PASSED, the Order PREPARED -> REVIEW_REQUIRED", async () => {
    // The Attempt started 1795 seconds ago (inside the 30 minutes) and the Session was created 10 seconds before the request started (still
    // before expires_at), so created + 30 minutes is 5 seconds in the past.
    const s = await scenario({ reached: true, startedSecondsAgo: 1795, createdAtOffset: -10 });
    await expectUnresolved(s, "PAYMENT_DEADLINE_PASSED", "open", true);
    expect((await readOrder(admin, s.attempt.order.orderRef)).state).toBe("REVIEW_REQUIRED");
  });

  it("TC-REL-PAY-015-403 the Allocations were released while the Order is still PREPARED and the lookup says open: RESOURCES_NOT_HELD, the Order PREPARED -> REVIEW_REQUIRED", async () => {
    const s = await scenario({ reached: true });
    await releaseAllocations(admin, s.attempt.order);
    await expectUnresolved(s, "RESOURCES_NOT_HELD", "open", true);
  });
});

describe("TC-REL-PAY-015-404 an Order that cannot move (terminal, or already REVIEW_REQUIRED) keeps its state: the Case is recorded, the Order and the Audit Event are not (REL-PAY-015, PAY-REC-002, REL-REC-020, SPEC-170 section 50 item 10 (b))", () => {
  for (const state of ["CANCELED", "EXPIRED", "REVIEW_REQUIRED"] as const)
    it(`TC-REL-PAY-015-404 the Order is ${state}: ORDER_NOT_PREPARED wins over the lower rows of the condition table, orderMovedToReview false, the Order unchanged, one Case, no Audit Event, no payment.order.review_required`, async () => {
      const s = await scenario({ reached: true });
      if (state !== "REVIEW_REQUIRED") await releaseAllocations(admin, s.attempt.order);
      await setOrderState(admin, s.attempt.order.orderRef, state);
      const orderBefore = await readOrder(admin, s.attempt.order.orderRef);
      const ids = randomUUID();
      const result = await s.rig.run(s.attempt.ref, { operationExecutionId: ids });
      const row = first(await readCases(admin, s.attempt));
      expect(result).toEqual({
        status: "review_required",
        orderRef: s.attempt.order.orderRef,
        caseRef: row.ref,
        reason: "PAY_CHECKOUT_RESULT_UNRESOLVED",
        condition: "ORDER_NOT_PREPARED",
        caseLifecycle: "OPEN",
        orderMovedToReview: false,
      });
      expect(await readOrder(admin, s.attempt.order.orderRef)).toEqual(orderBefore);
      expect(await readCases(admin, s.attempt)).toHaveLength(1);
      expect(await readAudits(admin, ids)).toEqual([]);
      expect(s.rig.eventsOf("payment.order.review_required")).toHaveLength(0);
      expect(s.rig.eventsOf("consistency_review.lifecycle.changed")).toHaveLength(1);
      expect(first(await readAttempts(admin, s.attempt.order.orderId)).result).toBe("UNKNOWN");
    });
});

describe("TC-REL-PAY-015-405 the conditions are judged in the order of the specification: 1 to 3 before 4, whatever the Order's state (REL-PAY-015, REL-REC-020 condition table, SPEC-170 section 50 item 10 (b))", () => {
  it("TC-REL-PAY-015-405 a CANCELED Order and an amount that differs from the Order are both true: PAY_BINDING_INCONSISTENT / AMOUNT_MISMATCH (the lookup is never called), the Order stays CANCELED", async () => {
    const s = await scenario();
    await releaseAllocations(admin, s.attempt.order);
    await setOrderState(admin, s.attempt.order.orderRef, "CANCELED");
    s.rig.double.inject(mutatedSuccess({ amount_total: Number(s.attempt.order.total) + 1 }));
    const result = await s.rig.run(s.attempt.ref);
    const row = first(await readCases(admin, s.attempt));
    expect(result).toEqual({
      status: "review_required",
      orderRef: s.attempt.order.orderRef,
      caseRef: row.ref,
      reason: "PAY_BINDING_INCONSISTENT",
      condition: "AMOUNT_MISMATCH",
      caseLifecycle: "OPEN",
      orderMovedToReview: false,
    });
    expect(row.details).toEqual({ condition: "AMOUNT_MISMATCH", provider_status: "open" });
    expect(s.rig.double.retrieves).toHaveLength(0);
    expect((await readOrder(admin, s.attempt.order.orderRef)).state).toBe("CANCELED");
  });
});

// ---- TC-REL-PAY-005-401 -------------------------------------------------------------------------------------------------------

describe("TC-REL-PAY-005-401 past 30 minutes from the request start the Provider is not called and the Attempt is judged unresolved (REL-PAY-005, REL-PAY-015, REL-REC-020, OBS-REC-004..007, SPEC-170 section 50 item 10 (d))", () => {
  it("TC-REL-PAY-005-401 an UNKNOWN Attempt 31 minutes old: neither the creator nor the lookup is called; UNRESOLVED_AFTER_30_MINUTES, provider_status unavailable; the Order PREPARED -> REVIEW_REQUIRED with one Audit Event; payment.order.review_required and lifecycle(OPEN) are logged after the commit", async () => {
    const { attempt, rig } = await scenario({ startedSecondsAgo: 1860 });
    const ids = randomUUID();
    const result = await rig.run(attempt.ref, { operationExecutionId: ids });
    const row = first(await readCases(admin, attempt));
    expect(result).toEqual({
      status: "review_required",
      orderRef: attempt.order.orderRef,
      caseRef: row.ref,
      reason: "PAY_CHECKOUT_RESULT_UNRESOLVED",
      condition: "UNRESOLVED_AFTER_30_MINUTES",
      caseLifecycle: "OPEN",
      orderMovedToReview: true,
    });
    expect(rig.providerCalls()).toEqual({ posts: 0, gets: 0 });
    expect(rig.calls.create).toBe(0);
    expect(rig.calls.lookup).toBe(0);
    expect(row).toMatchObject({
      key: caseKey("PAY_CHECKOUT_RESULT_UNRESOLVED", attempt.ref, 1),
      onlyOrderAndAttempt: true,
      details: { condition: "UNRESOLVED_AFTER_30_MINUTES", provider_status: "unavailable" },
    });
    const state = await checkoutState(admin, attempt.order);
    expect(state.order.state).toBe("REVIEW_REQUIRED");
    expect(first(state.attempts).result).toBe("UNKNOWN");
    expect(await readAudits(admin, ids)).toHaveLength(1);
    expect(rig.eventsOf("payment.order.review_required")).toHaveLength(1);
    // User decision (plan v2.3): payment.order.review_required is WARN / SUCCESS with no failure_class (SPEC-160 section 25 does not define more).
    const reviewEvent = first(rig.eventsOf("payment.order.review_required"));
    expect(reviewEvent).toMatchObject({ level: "WARN", result: "SUCCESS" });
    expect(reviewEvent.failure_class ?? null).toBeNull();
    const lifecycle = rig.eventsOf("consistency_review.lifecycle.changed");
    expect(lifecycle).toHaveLength(1);
    expect(first(lifecycle)).toMatchObject({ review_lifecycle_action: "OPEN" });
    expect(rig.eventsOf("reconciliation.item.completed")).toHaveLength(1);
    // Both events come after the transaction that recorded the Case has returned (OBS-REC-007: only once the commit is known).
    const returned = rig.trace.indexOf("store:claim:returned");
    expect(returned).toBeGreaterThanOrEqual(0);
    expect(rig.trace.indexOf("log:payment.order.review_required")).toBeGreaterThan(returned);
    expect(rig.trace.indexOf("log:consistency_review.lifecycle.changed")).toBeGreaterThan(returned);
  });
});

// ---- TC-REL-PAY-004-401 -------------------------------------------------------------------------------------------------------

describe("TC-REL-PAY-004-401 a same-key re-send that returns no Session leaves the Attempt UNKNOWN until 30 minutes: not FAILED, no Case, no new Attempt or key (SPEC-150 section 21.2, REL-PAY-004, REL-PAY-014, SPEC-170 section 50 items 9 and 10 (d))", () => {
  type Row = readonly [string, (rig: ReconciliationRig, attempt: ReconAttempt) => void, string];
  const rows: readonly Row[] = [
    [
      "a 503",
      (rig) => rig.double.inject({ point: "status_5xx", status: 503 }, "always"),
      "PROVIDER_UNKNOWN",
    ],
    ["a 408", (rig) => rig.double.inject({ point: "status_408" }, "always"), "PROVIDER_UNKNOWN"],
    [
      "a connection that is reset before the answer",
      (rig) => rig.double.inject({ point: "connection_reset_before_processing" }, "always"),
      "PROVIDER_UNKNOWN",
    ],
    [
      "a 409 idempotency_key_in_use",
      (rig) => rig.double.inject({ point: "status_409_in_use" }, "always"),
      "PROVIDER_UNKNOWN",
    ],
    [
      "a 200 whose body is not a Checkout Session",
      (rig) =>
        rig.double.inject(
          { point: "malformed_success", mutate: (body) => ({ ...body, id: 7 }) },
          "always",
        ),
      "PROVIDER_UNKNOWN",
    ],
    [
      "a 200 whose Session ID is well-formed but 256 characters (PR #175 review 6)",
      (rig) =>
        rig.double.inject(
          {
            point: "malformed_success",
            mutate: (body) => ({ ...body, id: `cs_test_${"a".repeat(248)}` }),
          },
          "always",
        ),
      "PROVIDER_UNKNOWN",
    ],
    [
      "a 429",
      (rig) => rig.double.inject({ point: "rate_limited_429" }, "always"),
      "PROVIDER_TEMPORARY",
    ],
    [
      "a 400 (minimum expiry; never a proof of non-creation)",
      (rig) =>
        rig.double.inject(
          { point: "definitive_4xx", status: 400, message: "expires_at must be later" },
          "always",
        ),
      "PROVIDER_REJECTED",
    ],
    [
      "a 401",
      (rig) => rig.double.inject({ point: "definitive_4xx", status: 401 }, "always"),
      "PROVIDER_REJECTED",
    ],
    [
      "a 403",
      (rig) => rig.double.inject({ point: "definitive_4xx", status: 403 }, "always"),
      "PROVIDER_REJECTED",
    ],
    [
      "an idempotency mismatch (the key was stored for other params)",
      (rig, attempt) =>
        rig.double.seed(attempt.key, { expires_at: "1", "line_items[0][quantity]": "99" }),
      "PROVIDER_REJECTED",
    ],
  ];
  for (const [name, arm, reason] of rows)
    it(`TC-REL-PAY-004-401 ${name} -> still_unknown ${reason}: the Attempt stays UNKNOWN, nothing is written, no lookup, one request`, async () => {
      const { attempt, rig } = await scenario();
      arm(rig, attempt);
      const before = await reconState(admin, attempt);
      const result = await rig.run(attempt.ref);
      expect(result).toEqual({ status: "still_unknown", converted: false, reason });
      expect(await reconState(admin, attempt)).toEqual(before);
      expect(first(before.checkout.attempts).result).toBe("UNKNOWN");
      expect(await readCases(admin, attempt)).toEqual([]);
      expect(await readAttempts(admin, attempt.order.orderId)).toHaveLength(1);
      expect(rig.double.retrieves).toHaveLength(0);
      expect(rig.double.requests, "one invocation for the item (REL-RTY-006)").toHaveLength(1);
      expect(
        rig.eventsOf("reliability.retry.exhausted"),
        "no retry budget is exhausted by a single-invocation reconciliation creation (plan v2.3)",
      ).toEqual([]);
      expect(rig.createRequests.every((request) => request.idempotencyKey === attempt.key)).toBe(
        true,
      );
      expectNoProviderValues(result);
      if (name.startsWith("an idempotency mismatch"))
        expect(
          rig.log.records.some((record) => record.level === "ERROR"),
          "a re-send that differs from the original is a defect and is logged at ERROR",
        ).toBe(true);
    });
});

// ---- TC-REL-RTY-006-401 -------------------------------------------------------------------------------------------------------

describe("TC-REL-RTY-006-401 one layer retries (the 1 minute cadence): inside one call there is at most one creation request and one lookup, whatever the Provider answers (REL-RTY-006, TST-REL-002, SPEC-150 section 21.2)", () => {
  it("TC-REL-RTY-006-401 the creator with maxInvocations 1 sends one request on a 5xx (invocations 1); without the option the default of 3a (initial + 4) is unchanged", async () => {
    const double = createStripeDouble();
    double.inject({ point: "status_5xx", status: 500 }, "always");
    const rigLog = createStripeLogRig({
      service: "RECONCILIATION_WORKER",
      actor_type: "SCHEDULED_RECONCILIATION",
    });
    const creator = createStripeCheckoutCreator(
      SYNTHETIC_SECRET,
      "test",
      rigLog.logger,
      double.asFetch(),
      {
        sleep: async () => undefined,
        random: () => 0.5,
      },
    );
    const limited = await creator.createCheckoutSession(validRequest(), { maxInvocations: 1 });
    expect(limited).toMatchObject({ kind: "UNKNOWN_RESULT", invocations: 1 });
    expect(double.requests).toHaveLength(1);
    // User decision (plan v2.3): a reconciliation creation with maxInvocations 1 never reaches a retry budget, so it logs no
    // reliability.retry.exhausted (REL-RTY-006, SPEC-160 section 22), however it ends.
    expect(rigLog.of("reliability.retry.exhausted")).toHaveLength(0);
    const unlimited = await creator.createCheckoutSession(validRequest());
    expect(
      rigLog.of("reliability.retry.exhausted"),
      "the default (3c) path still logs it once its five invocations are used",
    ).toHaveLength(1);
    expect(unlimited.kind).toBe("UNKNOWN_RESULT");
    expect(
      double.requests.length - 1,
      "the default retry policy of 3a is not changed",
    ).toBeGreaterThan(1);
  });

  it("TC-REL-RTY-006-401 a 5xx on the re-send: one POST for the item and no lookup; a lookup 5xx: one GET and no second one", async () => {
    const first1 = await scenario();
    first1.rig.double.inject({ point: "status_5xx", status: 502 }, "always");
    await first1.rig.run(first1.attempt.ref);
    expect(first1.rig.providerCalls()).toEqual({ posts: 1, gets: 0 });

    const second = await scenario({ reached: true });
    const posts = second.rig.double.requests.length;
    second.rig.double.injectRetrieveFault(503, 5);
    expect(await second.rig.run(second.attempt.ref)).toEqual({
      status: "still_unknown",
      converted: false,
      reason: "LOOKUP_FAILED",
    });
    expect(second.rig.double.requests.length - posts).toBe(1);
    expect(second.rig.double.retrieves).toHaveLength(1);
  });
});

// ---- TC-REL-REC-002-401 -------------------------------------------------------------------------------------------------------

describe("TC-REL-REC-002-401 the item has a 15 second budget: nothing new starts after the signal aborts, and the lookup is limited to what is left (REL-REC-002, SPEC-150 section 9, plan Q-B, SPEC-170 TST-REC)", () => {
  it("TC-REL-REC-002-401 a signal that is already aborted: still_unknown ITEM_DEADLINE, no transaction, no Provider call, nothing written", async () => {
    const { attempt, rig } = await scenario({ reached: true });
    const before = await reconState(admin, attempt);
    const controller = new AbortController();
    controller.abort();
    expect(await rig.run(attempt.ref, { signal: controller.signal })).toEqual({
      status: "still_unknown",
      converted: false,
      reason: "ITEM_DEADLINE",
    });
    expect(rig.calls).toEqual({
      claim: 0,
      precheck: 0,
      markFailed: 0,
      bind: 0,
      create: 0,
      lookup: 0,
    });
    expect(await reconState(admin, attempt)).toEqual(before);
  });

  it("TC-REL-REC-002-401 the signal aborts while the creator is working: no pre-check, no lookup, no bind follow; ITEM_DEADLINE; nothing is written", async () => {
    const { attempt, rig } = await scenario({ reached: true });
    const controller = new AbortController();
    rig.hooks.afterCreate = () => controller.abort();
    const before = await reconState(admin, attempt);
    expect(await rig.run(attempt.ref, { signal: controller.signal })).toEqual({
      status: "still_unknown",
      converted: false,
      reason: "ITEM_DEADLINE",
    });
    expect(rig.calls).toMatchObject({
      claim: 1,
      create: 1,
      precheck: 0,
      lookup: 0,
      bind: 0,
      markFailed: 0,
    });
    expect(await reconState(admin, attempt)).toEqual(before);
  });

  it("TC-REL-REC-002-401 both Provider calls are limited by the item's 15 seconds: the creator gets maxInvocations 1 and a deadlineAt no later than start + 15000 ms; after 11 s the lookup's deadlineAt is the remaining 4 s, not 10 s", async () => {
    const { attempt, rig } = await scenario({ reached: true });
    const itemStart = rig.clock.now();
    rig.hooks.afterCreate = () => rig.clock.advance(11_000);
    expect(await rig.run(attempt.ref)).toEqual({
      status: "bound",
      orderRef: attempt.order.orderRef,
    });
    const creatorOptions = first(rig.createOptions) as {
      deadlineAt?: number;
      maxInvocations?: number;
    };
    expect(creatorOptions.maxInvocations).toBe(1);
    expect(creatorOptions.deadlineAt).toBeLessThanOrEqual(itemStart + 15_000);
    const lookupOptions = first(rig.lookupOptions) as { deadlineAt?: number };
    expect(typeof lookupOptions.deadlineAt).toBe("number");
    expect(lookupOptions.deadlineAt).toBeLessThanOrEqual(itemStart + 15_000);
    expect(lookupOptions.deadlineAt).toBeGreaterThan(itemStart + 11_000);
  });

  it("TC-REL-REC-002-401 when the creation used up the whole 15 seconds the lookup is not called and no bind follows: ITEM_DEADLINE", async () => {
    const { attempt, rig } = await scenario({ reached: true });
    rig.hooks.afterCreate = () => rig.clock.advance(15_001);
    const before = await reconState(admin, attempt);
    expect(await rig.run(attempt.ref)).toEqual({
      status: "still_unknown",
      converted: false,
      reason: "ITEM_DEADLINE",
    });
    expect(rig.calls.lookup).toBe(0);
    expect(rig.calls.bind).toBe(0);
    expect(await reconState(admin, attempt)).toEqual(before);
  });

  for (const lookup of ["expired", "open", "complete"] as const)
    it(`TC-REL-REC-002-401 the lookup answers ${lookup} but the item's 15 seconds have passed on the monotonic clock while the signal has not aborted yet (the abort not delivered): no new transaction starts (no markFailed, no bind), still_unknown ITEM_DEADLINE, nothing is written (PR #175 review)`, async () => {
      const { attempt, rig } = await scenario({ reached: true });
      if (lookup !== "open") rig.double.setSessionStatus(sessionIdOf(rig, attempt), lookup);
      const controller = new AbortController();
      const itemStart = rig.clock.now();
      rig.hooks.afterLookup = () => rig.clock.set(itemStart + 15_000);
      const before = await reconState(admin, attempt);
      expect(await rig.run(attempt.ref, { signal: controller.signal })).toEqual({
        status: "still_unknown",
        converted: false,
        reason: "ITEM_DEADLINE",
      });
      expect(controller.signal.aborted, "the signal itself never aborted").toBe(false);
      expect(rig.calls.lookup).toBe(1);
      expect(rig.calls.markFailed).toBe(0);
      expect(rig.calls.bind).toBe(0);
      expect(await reconState(admin, attempt)).toEqual(before);
    });

  it("TC-REL-REC-002-401 the lookup answers open 1 ms before the item's 15 seconds end: the bind transaction still starts (the check is the item's deadline, not more), handed the item's deadline, and the 1 ms left bounds it: with the Order row held by another session it cannot finish, stops at the deadline, and nothing is written (PR #175 review 2)", async () => {
    const { attempt, rig } = await scenario({ reached: true });
    const itemStart = rig.clock.now();
    let holder: OrderLockHolder | undefined;
    rig.hooks.afterLookup = async () => {
      rig.clock.set(itemStart + 14_999);
      holder = await holdOrderLock(url as string, attempt.order.orderId);
    };
    // The 1 ms went by while the transaction ran: the clock the orchestration reads afterwards shows it.
    rig.hooks.afterStore = (method) => {
      if (method === "bind") rig.clock.set(itemStart + 15_000);
    };
    const before = await reconState(admin, attempt);
    try {
      expect(await rig.run(attempt.ref)).toEqual({
        status: "still_unknown",
        converted: false,
        reason: "ITEM_DEADLINE",
      });
    } finally {
      await holder?.release();
    }
    expect(rig.calls.bind).toBe(1);
    expect(rig.storeLimits.find((entry) => entry.method === "bind")?.limits).toMatchObject({
      deadlineAt: itemStart + 15_000,
    });
    await delay(300);
    expect(await reconState(admin, attempt)).toEqual(before);
  });

  it("TC-REL-REC-002-401 every transaction of the item (claim, precheck, bind; markFailed on the expired path) is handed the item's deadline (its start + 15000 ms on the shared monotonic clock) and the item's signal (PR #175 review 2)", async () => {
    for (const lookup of ["open", "expired"] as const) {
      const { attempt, rig } = await scenario({ reached: true });
      if (lookup === "expired") rig.double.setSessionStatus(sessionIdOf(rig, attempt), "expired");
      const controller = new AbortController();
      const itemStart = rig.clock.now();
      const result = await rig.run(attempt.ref, { signal: controller.signal });
      expect(result.status).toBe(lookup === "open" ? "bound" : "failed");
      expect(rig.storeLimits.map((entry) => entry.method)).toEqual(
        lookup === "open" ? ["claim", "precheck", "bind"] : ["claim", "precheck", "markFailed"],
      );
      for (const entry of rig.storeLimits)
        expect(entry.limits).toEqual({ deadlineAt: itemStart + 15_000, signal: controller.signal });
    }
  });

  it("TC-REL-REC-002-401 the item's signal aborts while the bind waits for the Order lock (another session holds the row): the bind stops there, still_unknown ITEM_DEADLINE, and nothing is written, also after the row is let go (PR #175 review 2)", async () => {
    const { attempt, rig } = await scenario({ reached: true });
    const controller = new AbortController();
    let holder: OrderLockHolder | undefined;
    let bindStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      bindStarted = resolve;
    });
    rig.hooks.afterLookup = async () => {
      holder = await holdOrderLock(url as string, attempt.order.orderId);
    };
    rig.hooks.beforeStore = (method) => {
      if (method === "bind") bindStarted();
    };
    const before = await reconState(admin, attempt);
    try {
      const running = rig.run(attempt.ref, { signal: controller.signal });
      await started;
      expect(await untilBlockedAs(admin, [RECON_ROLE], 1)).toHaveLength(1);
      controller.abort();
      expect(await running).toEqual({
        status: "still_unknown",
        converted: false,
        reason: "ITEM_DEADLINE",
      });
    } finally {
      await holder?.release();
    }
    await delay(300);
    expect(await reconState(admin, attempt)).toEqual(before);
    expect(rig.calls.bind).toBe(1);
  });

  it("TC-REL-REC-002-401 the lookup is bounded by start + 30 minutes too (REL-PAY-005, SPEC-150 section 21.2, review F-1): the creator is handed deadlineAt <= providerCallDeadlineMs, and when the clock has reached providerCallDeadlineMs after the creator the lookup is not sent, no bind follows and nothing is written: still_unknown ITEM_DEADLINE", async () => {
    // The Attempt started 1795 seconds ago, so about 5 seconds of the 30 minutes are left when the claim proceeds, and the item's own 15 seconds are not used up.
    const { attempt, rig } = await scenario({ reached: true, startedSecondsAgo: 1795 });
    rig.hooks.afterCreate = () => {
      rig.clock.set(rig.providerCallDeadlineMs());
    };
    const before = await reconState(admin, attempt);
    const result = await rig.run(attempt.ref);
    const deadline = rig.providerCallDeadlineMs();
    expect((first(rig.createOptions) as { deadlineAt: number }).deadlineAt).toBeLessThanOrEqual(
      deadline,
    );
    expect(result).toEqual({ status: "still_unknown", converted: false, reason: "ITEM_DEADLINE" });
    expect(rig.calls.lookup, "no Provider call at or after start + 30 minutes").toBe(0);
    expect(rig.double.retrieves).toHaveLength(0);
    expect(rig.calls.bind).toBe(0);
    expect(rig.calls.markFailed).toBe(0);
    expect(await reconState(admin, attempt)).toEqual(before);
  });

  it("TC-REL-REC-002-401 inside the 30 minutes the lookup's deadlineAt is no later than providerCallDeadlineMs (and no later than the item's 15 seconds): the item still binds", async () => {
    const { attempt, rig } = await scenario({ reached: true, startedSecondsAgo: 1795 });
    const itemStart = rig.clock.now();
    expect(await rig.run(attempt.ref)).toEqual({
      status: "bound",
      orderRef: attempt.order.orderRef,
    });
    const lookupDeadline = (first(rig.lookupOptions) as { deadlineAt: number }).deadlineAt;
    expect(lookupDeadline).toBeLessThanOrEqual(rig.providerCallDeadlineMs());
    expect(lookupDeadline).toBeLessThanOrEqual(itemStart + 15_000);
  });

  it("TC-REL-REC-002-401 (real clock) with performance.now as the one clock and the options forwarded to the production lookup (review F-6), the lookup's deadlineAt is an absolute performance.now value fixed by the item's 15 seconds, far from start + 30 minutes: it lies in [call start + 15 s, call end + 15 s] and well below providerCallDeadlineMs (the 30 minute side is pinned deterministically by the fake-clock cases above)", async () => {
    // 2 minutes after the start: the 30 minute limit is about 28 minutes away, so no slow machine can reach it (TST-CON-001).
    const attempt = await seedReconAttempt(admin, seedPool, {
      result: "UNKNOWN",
      startedSecondsAgo: 120,
    });
    const rig = buildReconciliationRig({
      storePool: reconPool,
      realMonotonicClock: true,
      createdAtSec: (attempt.startedSec ?? 0) + 1,
    });
    await originalReachedStripe(rig.double, attempt);
    const startedAt = performance.now();
    expect(await rig.run(attempt.ref)).toEqual({
      status: "bound",
      orderRef: attempt.order.orderRef,
    });
    const endedAt = performance.now();
    const lookupDeadline = (first(rig.lookupOptions) as { deadlineAt: number }).deadlineAt;
    // The item's budget starts on entry (between startedAt and endedAt), so its 15 seconds end in this window.
    expect(lookupDeadline).toBeGreaterThanOrEqual(startedAt + 15_000);
    expect(lookupDeadline).toBeLessThanOrEqual(endedAt + 15_000);
    expect(
      rig.providerCallDeadlineMs() - lookupDeadline,
      "the 30 minute side is not the limit here",
    ).toBeGreaterThan(1_000_000);
    expect(rig.double.retrieves).toHaveLength(1);
  }, 30_000);

  it("TC-REL-REC-002-401 (real clock) a lookup that the deadline ends before anything is sent is still_unknown ITEM_DEADLINE, not LOOKUP_FAILED: the deadline passes while the item is between the orchestration's check and the send, and the double sees no GET (review F-6)", async () => {
    const attempt = await seedReconAttempt(admin, seedPool, {
      result: "UNKNOWN",
      startedSecondsAgo: 1798,
    });
    const rig = buildReconciliationRig({
      storePool: reconPool,
      realMonotonicClock: true,
      createdAtSec: (attempt.startedSec ?? 0) + 1,
    });
    await originalReachedStripe(rig.double, attempt);
    rig.hooks.onRetrieve = async () => {
      const deadline = (first(rig.lookupOptions) as { deadlineAt: number }).deadlineAt;
      await new Promise((resolve) =>
        setTimeout(resolve, Math.max(0, deadline - performance.now()) + 50),
      );
    };
    const before = await reconState(admin, attempt);
    expect(await rig.run(attempt.ref)).toEqual({
      status: "still_unknown",
      converted: false,
      reason: "ITEM_DEADLINE",
    });
    expect(
      rig.double.retrieves,
      "the production lookup sent nothing after its deadline",
    ).toHaveLength(0);
    expect(rig.calls.bind).toBe(0);
    expect(await reconState(admin, attempt)).toEqual(before);
  }, 30_000);

  it("TC-REL-REC-002-401 the production lookup honours `deadlineAt` (an absolute time on performance.now): a stalled answer ends at the deadline with a temporary failure, a deadline in the past sends nothing", async () => {
    let calls = 0;
    const stalled: typeof fetch = (_input, init) =>
      new Promise((_, reject) => {
        calls += 1;
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("aborted", "AbortError")),
          {
            once: true,
          },
        );
      });
    const lookup = createStripeLookup(SYNTHETIC_SECRET, undefined, stalled);
    const started = performance.now();
    const answer = await lookup.checkout("cs_test_synthetic1", { deadlineAt: started + 200 });
    expect(answer).toEqual({ kind: "TEMPORARY_FAILURE" });
    expect(
      performance.now() - started,
      "ended near the deadline, far below the 10 s of a call",
    ).toBeLessThan(3_000);
    expect(calls).toBe(1);
    const late = await lookup.checkout("cs_test_synthetic1", { deadlineAt: performance.now() - 1 });
    expect(late).toEqual({ kind: "TEMPORARY_FAILURE" });
    expect(calls, "a deadline in the past sends nothing").toBe(1);
  });

  it("TC-REL-REC-002-401 both Provider calls are handed the item's signal as well as its deadline (PR #175 review 3)", async () => {
    const { attempt, rig } = await scenario({ reached: true });
    const controller = new AbortController();
    expect(await rig.run(attempt.ref, { signal: controller.signal })).toEqual({
      status: "bound",
      orderRef: attempt.order.orderRef,
    });
    expect((first(rig.createOptions) as { signal?: AbortSignal }).signal).toBe(controller.signal);
    expect((first(rig.lookupOptions) as { signal?: AbortSignal }).signal).toBe(controller.signal);
  });

  it("TC-REL-REC-002-401 the signal aborts while the creation request waits at Stripe: the production creator ends the request there, not at its own deadline; ITEM_DEADLINE, no pre-check, no lookup, nothing is written (PR #175 reviews 3 and 7)", async () => {
    const { attempt, rig } = await scenario();
    rig.double.inject({ point: "stall_before_processing" });
    const controller = new AbortController();
    const before = await reconState(admin, attempt);
    const started = performance.now();
    const running = rig.run(attempt.ref, { signal: controller.signal });
    await until(() => rig.double.requests.length === 1, "the creation request reached the double");
    controller.abort();
    const result = await running;
    expect(performance.now() - started, "ended at the abort, far below a call's 10 s").toBeLessThan(
      3_000,
    );
    // The request may have reached Stripe: an unknown result, never a failure (REL-GEN-008); the reason is the item's deadline, which the
    // worker tells apart from an unknown result of the Provider.
    expect(result).toEqual({ status: "still_unknown", converted: false, reason: "ITEM_DEADLINE" });
    expect(rig.calls).toMatchObject({ create: 1, precheck: 0, lookup: 0, bind: 0, markFailed: 0 });
    expect(rig.double.requests).toHaveLength(1);
    expect(await reconState(admin, attempt)).toEqual(before);
  }, 30_000);

  it("TC-REL-REC-002-401 the signal aborts while the lookup waits at Stripe: the production lookup ends the request there, not at its own deadline; ITEM_DEADLINE, no markFailed or bind, nothing is written (PR #175 review 3)", async () => {
    const { attempt, rig } = await scenario({ reached: true });
    rig.double.stallNextRetrieve();
    const controller = new AbortController();
    const before = await reconState(admin, attempt);
    const started = performance.now();
    const running = rig.run(attempt.ref, { signal: controller.signal });
    await until(() => rig.double.retrieves.length === 1, "the lookup reached the double");
    controller.abort();
    const result = await running;
    expect(performance.now() - started, "ended at the abort, far below a call's 10 s").toBeLessThan(
      3_000,
    );
    expect(result).toEqual({ status: "still_unknown", converted: false, reason: "ITEM_DEADLINE" });
    expect(rig.calls).toMatchObject({ create: 1, precheck: 1, lookup: 1, bind: 0, markFailed: 0 });
    expect(await reconState(admin, attempt)).toEqual(before);
  }, 30_000);

  it("TC-REL-REC-002-401 the production lookup and creator honour `signal`: a stalled request ends when it aborts (the lookup a temporary failure, the creator an unknown result after one invocation), an aborted signal sends nothing, and a signal that is not an AbortSignal sends nothing (PR #175 review 3)", async () => {
    let calls = 0;
    const stalled: typeof fetch = (_input, init) =>
      new Promise((_, reject) => {
        calls += 1;
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("aborted", "AbortError")),
          { once: true },
        );
      });
    const abortSoon = () => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 200);
      return controller.signal;
    };
    const aborted = AbortSignal.abort();

    const lookup = createStripeLookup(SYNTHETIC_SECRET, undefined, stalled);
    let started = performance.now();
    expect(await lookup.checkout("cs_test_synthetic1", { signal: abortSoon() })).toEqual({
      kind: "TEMPORARY_FAILURE",
    });
    expect(performance.now() - started, "the lookup ended at the abort").toBeLessThan(3_000);
    expect(calls).toBe(1);
    expect(await lookup.checkout("cs_test_synthetic1", { signal: aborted })).toEqual({
      kind: "TEMPORARY_FAILURE",
    });
    expect(await lookup.checkout("cs_test_synthetic1", { signal: {} as AbortSignal })).toEqual({
      kind: "TEMPORARY_FAILURE",
    });
    expect(calls, "an aborted or invalid signal sends no lookup").toBe(1);

    const creator = createStripeCheckoutCreator(SYNTHETIC_SECRET, "test", undefined, stalled);
    started = performance.now();
    expect(
      await creator.createCheckoutSession(validRequest(), {
        maxInvocations: 1,
        signal: abortSoon(),
      }),
    ).toMatchObject({ kind: "UNKNOWN_RESULT", invocations: 1 });
    expect(performance.now() - started, "the creation ended at the abort").toBeLessThan(3_000);
    expect(calls).toBe(2);
    expect(await creator.createCheckoutSession(validRequest(), { signal: aborted })).toMatchObject({
      kind: "TEMPORARY_FAILURE",
      invocations: 0,
    });
    expect(
      await creator.createCheckoutSession(validRequest(), { signal: {} as AbortSignal }),
    ).toEqual({ kind: "BLOCKED", errorCode: "INPUT_INVALID", invocations: 0 });
    expect(calls, "an aborted or invalid signal sends no creation").toBe(2);
  }, 30_000);
});

// ---- TC-REL-REC-020-401 -------------------------------------------------------------------------------------------------------

describe("TC-REL-REC-020-401 one incident is one Case: a repeat is a no-op, a Case resolved earlier makes a new epoch (REL-REC-020, REL-REC-013, REL-PAY-015, OBS-REC-004..007, SPEC-170 section 50 item 10 (e))", () => {
  it("TC-REL-REC-020-401 the same incident twice, then a Case resolved and the incident again: review_already_open leaves the Case, the Order, the Audit Events and the Case's log events as they were (the amount mismatch itself is logged again: TC-OBS-PAY-003-401); the recurrence is epoch-2 (RECURRENCE), and 30 minutes later still no third Case", async () => {
    const { attempt, rig } = await scenario();
    const patch = { amount_total: Number(attempt.order.total) + 1 };
    rig.double.inject(mutatedSuccess(patch), 3);

    const idsOne = randomUUID();
    const one = await rig.run(attempt.ref, { operationExecutionId: idsOne });
    const cases1 = await readCases(admin, attempt);
    expect(cases1).toHaveLength(1);
    const row = first(cases1);
    expect(one).toMatchObject({
      status: "review_required",
      caseLifecycle: "OPEN",
      caseRef: row.ref,
    });
    const lifecycleAfterOne = rig.eventsOf("consistency_review.lifecycle.changed").length;
    const reviewAfterOne = rig.eventsOf("payment.order.review_required").length;
    expect([lifecycleAfterOne, reviewAfterOne]).toEqual([1, 1]);

    // The same incident again (unresolved Case exists): nothing is written, nothing is logged for the Case.
    const orderAfterOne = await readOrder(admin, attempt.order.orderRef);
    const idsTwo = randomUUID();
    const two = await rig.run(attempt.ref, { operationExecutionId: idsTwo });
    expect(two).toEqual({
      status: "review_already_open",
      orderRef: attempt.order.orderRef,
      caseRef: row.ref,
    });
    expect(await readCases(admin, attempt)).toEqual(cases1);
    expect(await readOrder(admin, attempt.order.orderRef)).toEqual(orderAfterOne);
    expect(await readAudits(admin, idsTwo)).toEqual([]);
    expect(rig.eventsOf("consistency_review.lifecycle.changed")).toHaveLength(lifecycleAfterOne);
    expect(rig.eventsOf("payment.order.review_required")).toHaveLength(reviewAfterOne);
    expect(first(await readCases(admin, attempt)).details).toEqual({
      condition: "AMOUNT_MISMATCH",
      provider_status: "open",
    });

    // After the Case is resolved (API-ADM-REC-007's work; an administrator write here) the same incident is a recurrence.
    await resolveCases(admin, attempt);
    const idsThree = randomUUID();
    const three = await rig.run(attempt.ref, { operationExecutionId: idsThree });
    const cases3 = await readCases(admin, attempt);
    expect(cases3).toHaveLength(2);
    const second = first(cases3, 1);
    expect(second.key).toBe(caseKey("PAY_BINDING_INCONSISTENT", attempt.ref, 2));
    expect(three).toMatchObject({
      status: "review_required",
      caseRef: second.ref,
      caseLifecycle: "RECURRENCE",
      orderMovedToReview: false,
    });
    expect(
      rig
        .eventsOf("consistency_review.lifecycle.changed")
        .map((event) => event.review_lifecycle_action),
    ).toEqual(["OPEN", "RECURRENCE"]);
    expect(await readAudits(admin, idsThree)).toEqual([]);

    // Past 30 minutes an unresolved Case still means: no new Case, no Provider call, and the Order is not touched (REL-PAY-015).
    await forceAttempt(admin, attempt.ref, { startedSecondsAgo: 1860 });
    const posts = rig.double.requests.length;
    expect(await rig.run(attempt.ref)).toEqual({
      status: "review_already_open",
      orderRef: attempt.order.orderRef,
      caseRef: second.ref,
    });
    expect(rig.double.requests).toHaveLength(posts);
    expect(await readCases(admin, attempt)).toHaveLength(2);
  });

  it("TC-REL-REC-020-401 an immediate Review (PAY_BINDING_INCONSISTENT) followed by the 30 minute judgement is still one Case, whatever the second reason would have been", async () => {
    const { attempt, rig } = await scenario();
    rig.double.inject(mutatedSuccess({ currency: "usd" }));
    expect((await rig.run(attempt.ref)).status).toBe("review_required");
    await forceAttempt(admin, attempt.ref, { startedSecondsAgo: 1860 });
    const result = await rig.run(attempt.ref);
    expect(result.status).toBe("review_already_open");
    const cases = await readCases(admin, attempt);
    expect(cases).toHaveLength(1);
    expect(first(cases).reason).toBe("PAY_BINDING_INCONSISTENT");
  });

  it("TC-REL-REC-020-401 a resolved Case of an earlier epoch and an unresolved one of another reason: the new Case counts only resolved Cases of its own reason (epoch-n = resolved of the same reason + 1)", async () => {
    const { attempt, rig } = await scenario({ startedSecondsAgo: 1860 });
    await insertCase(admin, attempt, {
      reason: "PAY_CHECKOUT_RESULT_UNRESOLVED",
      epoch: 1,
      resolved: true,
      condition: "UNRESOLVED_AFTER_30_MINUTES",
    });
    const result = await rig.run(attempt.ref);
    expect(result).toMatchObject({
      status: "review_required",
      reason: "PAY_CHECKOUT_RESULT_UNRESOLVED",
      caseLifecycle: "RECURRENCE",
    });
    expect((await readCases(admin, attempt)).map((row) => row.key)).toEqual([
      caseKey("PAY_CHECKOUT_RESULT_UNRESOLVED", attempt.ref, 1),
      caseKey("PAY_CHECKOUT_RESULT_UNRESOLVED", attempt.ref, 2),
    ]);
  });
});
