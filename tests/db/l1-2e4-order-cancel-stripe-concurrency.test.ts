// PR-L1-2e-4 C1 (TC-API-IDM-009-003, G10 concurrency, real PostgreSQL 17): two requests of API-ORD-002 for the same AWAITING_PAYMENT
// Order at the same time, with the production Stripe closure (SPEC-150 REL-PAY-016) on the Stripe closure double (SPEC-170 §32 (j)).
// Both requests are sent with (1) the same Transport Idempotency-Key and (2) different Transport keys. Both ask Stripe to expire the
// same Session with the same key checkout-expire:<Attempt ref> (REL-GEN-008), so Stripe answers one of them and tells the other that
// the key is being processed (409 idempotency_key_in_use, an UNKNOWN_RESULT), and the decision of the last lookup (REL-PAY-016 3) is
// what the second request gets: when the first expire has finished before that lookup the Session is expired and unpaid and both
// requests are 200 (the Order is released once, the later release reads CANCELED: already_released; both orders of the two releases are
// run); when the first expire is still held the second request is 424 and releases nothing, and the first one is 200 afterwards.
// The race windows are made by gates, not by sleeps: the double holds the first expire request until the second one has arrived (the
// double marks a key as being processed on arrival), a lookup that follows the second expire waits for the first expire to finish
// where the case needs it, and a decorator of the closure puts the later release behind the earlier one by polling PostgreSQL for the
// Order's State (TST-CON-001..003). For the same Transport key the test-database trigger of tests/harness/db/order-cancel-faults.ts
// holds the first replay record INSERT until PostgreSQL reports both backends blocked on a lock (pg_stat_activity), so the two
// requests meet at step 2 (as TC-API-IDM-009-002 does). The verdict is counts and the final database state, never which request wins.
// Each case has its own Event, Offerings, Goods, Profile and Pool. The Provider is a test double of Stripe: this is evidence by a double
// (TST-PRV-001), not the G9 contract. Needs TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them. Written
// before the adapter exists: every case fails until PR-L1-2e-4 C2. Synthetic data only.
import { readFile } from "node:fs/promises";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createOwnerOrderReadRepository } from "../../packages/db/src/index.ts";
import { KEY, OTHER_KEY, orderCancelRig } from "../harness/api/order-cancel-rig.ts";
import { principalFor } from "../harness/api/purchase-start-rig.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { installRecordInsertBarrier } from "../harness/db/order-cancel-faults.ts";
import {
  activeBindingOf,
  cancellationRepository,
  seedOwners,
} from "../harness/db/order-cancel-fixtures.ts";
import {
  closureWithBetween,
  deferred,
  untilOrderState,
} from "../harness/db/order-cancel-stripe-fixtures.ts";
import {
  counterMismatches,
  deadlockCount,
  observeWorld,
  runtimePool,
  scopeOf,
  seedEvent,
  seedOffering,
  seedOrder,
  untilBlockedAny,
  warmPool,
} from "../harness/db/order-release-fixtures.ts";
import { createStripeClosureDouble } from "../harness/providers/stripe-closure-double.ts";
import { closerOn, expireKeyOf } from "../harness/providers/stripe-closure-support.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 90000 });

let admin: Client;
let ca: string;

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  await installSyntheticDirectory(admin);
  ca = await readFile(caPath as string, "utf8");
});
afterAll(async () => {
  await admin?.end();
});

const first = <T>(list: readonly T[], index = 0): T => {
  const value = list[index];
  if (value === undefined) throw new Error("fixture missing");
  return value;
};

type Mode = "closed" | "open";
type KeyMode = "same" | "other";
type Who = "A" | "B";

/**
 * Two requests for one AWAITING_PAYMENT Order. `mode`: "closed" lets the first expire finish before the second request's last lookup
 * (the Session is then expired and unpaid), "open" holds it until the second request has been answered. `releasesFirst` (mode
 * "closed"): which request's release reaches the database first. A is the request whose expire Stripe took (two Provider calls), B the one
 * that was told the key was in use (three).
 */
async function scene(mode: Mode, keys: KeyMode, releasesFirst: Who = "A") {
  const eventId = await seedEvent(admin);
  const me = first(await seedOwners(admin, 1));
  const offering = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 6 });
  const order = await seedOrder(admin, {
    profile: me,
    state: "AWAITING_PAYMENT",
    entry: [{ offering, quantity: 2 }],
    attempts: ["SUCCEEDED"],
  });
  const binding = await activeBindingOf(admin, order.id);
  if (binding === undefined) throw new Error("fixture: no active Binding");
  const double = createStripeClosureDouble();
  double.addSession(binding.sessionId);
  const pool: Pool = runtimePool(url as string, ca, 8);
  await warmPool(pool, 8);

  const firstGate = deferred();
  const secondArrived = deferred();
  const firstExpireDone = deferred();
  let firstPost = -1;
  let secondPost = -1;
  double.beforeCall(async (info) => {
    if (info.expire) {
      if (firstPost < 0) {
        firstPost = info.index;
        await firstGate.promise;
      } else {
        secondPost = info.index;
        secondArrived.resolve();
      }
    } else if (mode === "closed" && secondPost >= 0 && info.index > secondPost) {
      // The last lookup of the second request waits for the first expire to have taken its effect.
      await firstExpireDone.promise;
    }
  });
  double.afterCall((info) => {
    if (info.expire && info.index === firstPost) firstExpireDone.resolve();
  });

  const store = cancellationRepository(pool);
  const owner = createOwnerOrderReadRepository(pool);
  const apps = [KEY, keys === "same" ? KEY : OTHER_KEY].map((key) => {
    const rig = orderCancelRig({
      store,
      owner,
      closerWith: (logger) => {
        const built = closerOn(double, logger);
        return closureWithBetween(built.closer, async () => {
          // The request that made two Provider calls is A (its expire was taken), three is B (it was told the key was in use).
          const who: Who = built.transport.calls === 2 ? "A" : "B";
          if (mode === "closed" && who !== releasesFirst)
            await untilOrderState(admin, order.id, "CANCELED");
        });
      },
      subject: me.subject,
      profileRef: me.ref,
      principal: () => principalFor(me.subject, me.ref, me.id),
    });
    return { rig, key };
  });
  const send = ({ rig, key }: (typeof apps)[number]) =>
    rig.cancel(order.ref, { "Idempotency-Key": key }).then(async (res) => ({
      status: res.status,
      body: (await res.json()) as { data?: unknown; error?: { code: string } },
    }));
  return { me, order, binding, double, pool, apps, send, firstGate, secondArrived };
}

const expireCalls = (double: ReturnType<typeof createStripeClosureDouble>) => ({
  taken: double.expires.filter((call) => !call.inUse),
  inUse: double.expires.filter((call) => call.inUse),
});

describe("TC-API-IDM-009-003 two requests for the same AWAITING_PAYMENT Order with the Stripe closure (SPEC-170 §32 (j), REL-PAY-016, REL-GEN-008, API-IDM-009, DB-IDM-002, TST-CON-001..003)", () => {
  for (const keys of ["same", "other"] as const)
    for (const releasesFirst of ["A", "B"] as const)
      it(`TC-API-IDM-009-003 (j) ${keys === "same" ? "the same Transport key" : "different Transport keys"}: the first expire finishes before the other request's last lookup, so both are 200; Stripe took one expire (the other was told the key is in use, both with key checkout-expire:<Attempt ref>); the Order is released once and each counter lowered once; ${releasesFirst === "A" ? "the request whose expire was taken" : "the other request"} releases first and the later one reads CANCELED; no deadlock`, async () => {
        const s = await scene("closed", keys, releasesFirst);
        const barrier = keys === "same" ? await installRecordInsertBarrier(admin) : undefined;
        try {
          const before = await observeWorld(admin, scopeOf([s.order]));
          const deadlocksBefore = await deadlockCount(admin);
          await barrier?.hold();
          const pending = s.apps.map((app) => s.send(app));
          if (barrier) {
            await untilBlockedAny(admin, 2);
            await barrier.release();
          }
          await s.secondArrived.promise;
          s.firstGate.resolve();
          const results = await Promise.all(pending);

          expect(results.map((result) => result.status)).toEqual([200, 200]);
          const after = await observeWorld(admin, scopeOf([s.order]));
          expect(after.orders[0]?.state).toBe("CANCELED");
          for (const allocation of after.entryAllocations)
            expect(allocation.state).toBe("RELEASED");
          expect(before.offerings.map((row) => row.held)).toEqual([2]);
          expect(after.offerings.map((row) => row.held)).toEqual([0]);
          expect(after.bindings).toEqual(before.bindings);
          // Stripe: one expire taken, one told "in use"; every expire carried the same key; the Session is closed.
          const { taken, inUse } = expireCalls(s.double);
          expect(taken).toHaveLength(1);
          expect(inUse).toHaveLength(1);
          for (const call of s.double.expires)
            expect(call.idempotencyKey).toBe(expireKeyOf(s.binding.attemptRef));
          expect(s.double.sessionOf(s.binding.sessionId)).toMatchObject({
            status: "expired",
            paymentStatus: "unpaid",
          });
          // A record per Transport key (the step 2 record of each request); a shared key is one row.
          expect(after.records).toHaveLength(keys === "same" ? 1 : 2);
          for (const record of after.records)
            expect(record).toMatchObject({ result_ref_type: "ORDER", result_refs: [s.order.ref] });
          if (barrier) expect(await barrier.reached()).toBeGreaterThanOrEqual(1);
          expect((await deadlockCount(admin)) - deadlocksBefore).toBe(0);
          expect(await counterMismatches(admin, scopeOf([s.order]))).toEqual([]);
        } finally {
          await barrier?.remove();
          await s.pool.end();
        }
      });

  for (const keys of ["same", "other"] as const)
    it(`TC-API-IDM-009-003 (j) ${keys === "same" ? "the same Transport key" : "different Transport keys"}: the first expire is still held when the other request's last lookup runs: that request is 424 STRIPE_TEMPORARY_FAILURE and releases nothing (the Order stays AWAITING_PAYMENT, every counter as before) while the first expire is held; after the first expire is let go the first request is 200 and the Order is released once`, async () => {
      const s = await scene("open", keys);
      const barrier = keys === "same" ? await installRecordInsertBarrier(admin) : undefined;
      try {
        const before = await observeWorld(admin, scopeOf([s.order]));
        const deadlocksBefore = await deadlockCount(admin);
        await barrier?.hold();
        const pending = s.apps.map((app) => s.send(app));
        if (barrier) {
          await untilBlockedAny(admin, 2);
          await barrier.release();
        }
        await s.secondArrived.promise;
        // The request that was told the key is in use decides by its last lookup, which finds the Session open: it is the first answer.
        const early = await Promise.race(pending);
        expect(early.status).toBe(424);
        expect(early.body.error?.code).toBe("STRIPE_TEMPORARY_FAILURE");
        const mid = await observeWorld(admin, scopeOf([s.order]));
        expect(mid.orders[0]?.state).toBe("AWAITING_PAYMENT");
        expect(mid.entryAllocations).toEqual(before.entryAllocations);
        expect(mid.offerings).toEqual(before.offerings);
        expect(mid.bindings).toEqual(before.bindings);
        expect(s.double.sessionOf(s.binding.sessionId)).toMatchObject({ status: "open" });

        s.firstGate.resolve();
        const results = await Promise.all(pending);
        expect(results.map((result) => result.status).sort()).toEqual([200, 424]);
        const after = await observeWorld(admin, scopeOf([s.order]));
        expect(after.orders[0]?.state).toBe("CANCELED");
        for (const allocation of after.entryAllocations) expect(allocation.state).toBe("RELEASED");
        expect(after.offerings.map((row) => row.held)).toEqual([0]);
        const { taken, inUse } = expireCalls(s.double);
        expect(taken).toHaveLength(1);
        expect(inUse).toHaveLength(1);
        for (const call of s.double.expires)
          expect(call.idempotencyKey).toBe(expireKeyOf(s.binding.attemptRef));
        expect(after.records).toHaveLength(keys === "same" ? 1 : 2);
        expect((await deadlockCount(admin)) - deadlocksBefore).toBe(0);
        expect(await counterMismatches(admin, scopeOf([s.order]))).toEqual([]);
      } finally {
        await barrier?.remove();
        await s.pool.end();
      }
    });
});
