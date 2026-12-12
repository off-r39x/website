// PR-L1-2e-3 C1 (TC-API-IDM-009-002, G10 concurrency, real PostgreSQL 17): requests of API-ORD-002 that use the same
// Idempotency-Key at the same time are serialized by the UNIQUE index of the replay record: the later request is judged
// by the earlier one's record, so a key used for two Orders asks the Provider about one of them only, and a key used for
// one Order cancels it once (SPEC-110 §30 step 2, §18.1, API-IDM-009, API-IDM-006, SPEC-100 DB-IDM-002, SPEC-170 TST-CON-001..003,
// SPEC-170 line "UCR-110-019..020": Test Case IDs for the same-key serialization are assigned by the Work Plan).
//
// The race window is made by a barrier, not by a sleep: a test-database trigger (tests/harness/db/order-cancel-faults.ts) holds
// the first INSERT of a replay record of API-ORD-002 inside its transaction on an advisory lock the administrator took, the
// requests are started together, and the test waits until PostgreSQL itself reports that the expected number of backends are
// blocked on a lock (pg_stat_activity wait_event_type = 'Lock', TST-CON-001) before it releases the lock. The verdict is counts
// and the final database state, never which request wins. Each case has its own Event, Offerings, Goods and Profiles and its
// own Pool (sized for the case, warmed first); the runtime options are those of createDatabase (lock_timeout 1000 ms),
// not loosened. N = 2 (the binary race, every run) and N = 8 (hot, the same file) are both run. The Provider port is the
// scripted double (Q-A=A: no adapter in this PR), so the port-call counts are evidence by a test double (TST-PRV-001).
// Needs TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them. Synthetic data only.
import { readFile } from "node:fs/promises";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { keyDigest } from "../../apps/api/src/api/middleware/idempotency.ts";
import { createOwnerOrderReadRepository } from "../../packages/db/src/index.ts";
import {
  createCheckoutClosureDouble,
  KEY,
  orderCancelRig,
} from "../harness/api/order-cancel-rig.ts";
import { principalFor } from "../harness/api/purchase-start-rig.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { installRecordInsertBarrier } from "../harness/db/order-cancel-faults.ts";
import {
  activeBindingOf,
  cancellationRepository,
  recordsOf,
  seedOwners,
  type Who,
} from "../harness/db/order-cancel-fixtures.ts";
import {
  counterMismatches,
  deadlockCount,
  hex,
  observeWorld,
  type ReleaseWorld,
  runtimePool,
  type SeededOrder,
  scopeOf,
  seedEvent,
  seedOffering,
  seedOrder,
  untilBlockedAny,
  warmPool,
} from "../harness/db/order-release-fixtures.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 60000 });

const KEY_HEX = hex(keyDigest(KEY));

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

async function seedOne(
  who: Who,
  eventId: string,
  state: "PREPARED" | "AWAITING_PAYMENT",
): Promise<SeededOrder> {
  const offering = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 6 });
  return seedOrder(admin, {
    profile: who,
    state,
    entry: [{ offering, quantity: 2 }],
    ...(state === "AWAITING_PAYMENT" ? { attempts: ["SUCCEEDED"] as const } : {}),
  });
}

/** `count` requests with the same key, one app each (so no in-memory limiter is shared), on one warmed Pool. */
async function race(
  who: Who,
  orders: readonly SeededOrder[],
  count: number,
  closer: ReturnType<typeof createCheckoutClosureDouble>,
  expectedBlocked: number,
) {
  const pool: Pool = runtimePool(url as string, ca, count + 2);
  await warmPool(pool, count + 2);
  const barrier = await installRecordInsertBarrier(admin);
  try {
    const store = cancellationRepository(pool);
    const owner = createOwnerOrderReadRepository(pool);
    const apps = Array.from({ length: count }, () =>
      orderCancelRig({
        store,
        owner,
        closer,
        subject: who.subject,
        profileRef: who.ref,
        principal: () => principalFor(who.subject, who.ref, who.id),
      }),
    );
    const deadlocksBefore = await deadlockCount(admin);
    await barrier.hold();
    const pending = apps.map((app, index) =>
      app.cancel(first(orders, index % orders.length).ref).then(async (res) => ({
        status: res.status,
        body: (await res.json()) as { data?: unknown; error?: { code: string } },
      })),
    );
    await untilBlockedAny(admin, expectedBlocked);
    await barrier.release();
    const results = await Promise.all(pending);
    return {
      results,
      reached: await barrier.reached(),
      deadlocks: (await deadlockCount(admin)) - deadlocksBefore,
    };
  } finally {
    await barrier.remove();
    await pool.end();
  }
}

const stateOf = (world: ReleaseWorld, order: SeededOrder) =>
  world.orders.find((row) => row.id === order.id)?.state;

describe("TC-API-IDM-009-002 the same key at the same time (API-IDM-009, SPEC-110 §30 step 2, DB-IDM-002, TST-CON-001..003)", () => {
  it("TC-API-IDM-009-002 (a) one key for two AWAITING_PAYMENT Orders at the same time: one 200 and one 409 IDEMPOTENCY_KEY_REUSED; the Provider is asked about the Order that won only, the other Order's Binding, State and counters are untouched; one record row", async () => {
    const eventId = await seedEvent(admin);
    const me = first(await seedOwners(admin, 1));
    const d = await seedOne(me, eventId, "AWAITING_PAYMENT");
    const e = await seedOne(me, eventId, "AWAITING_PAYMENT");
    const closer = createCheckoutClosureDouble();
    const before = await observeWorld(admin, scopeOf([d, e]));
    const { results, reached, deadlocks } = await race(me, [d, e], 2, closer, 2);
    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    const loser = results.find((result) => result.status === 409);
    expect(loser?.body.error?.code).toBe("IDEMPOTENCY_KEY_REUSED");
    const after = await observeWorld(admin, scopeOf([d, e]));
    const states = [stateOf(after, d), stateOf(after, e)].sort();
    expect(states).toEqual(["AWAITING_PAYMENT", "CANCELED"]);
    const winner = stateOf(after, d) === "CANCELED" ? d : e;
    const other = winner === d ? e : d;
    expect(closer.calls).toHaveLength(1);
    const binding = await activeBindingOf(admin, winner.id);
    expect(closer.calls[0]).toEqual({
      orderRef: winner.ref,
      checkoutAttemptRef: binding?.attemptRef,
      checkoutSessionId: binding?.sessionId,
    });
    // The loser's Order: every row as before.
    const forOther = (world: ReleaseWorld) => ({
      orders: world.orders.filter((row) => row.id === other.id),
      entryAllocations: world.entryAllocations.filter((row) => row.order_id === other.id),
      bindings: world.bindings.filter((row) => row.order_id === other.id),
      attempts: world.attempts.filter((row) => row.order_id === other.id),
      offerings: world.offerings.filter((row) =>
        other.entry.some((line) => line.offering.id === row.id),
      ),
    });
    expect(forOther(after)).toEqual(forOther(before));
    expect(after.records).toHaveLength(1);
    expect(after.records[0]).toMatchObject({
      result_ref_type: "ORDER",
      result_refs: [winner.ref],
      key_digest: KEY_HEX,
    });
    expect(reached).toBeGreaterThanOrEqual(1);
    expect(deadlocks).toBe(0);
    expect(await counterMismatches(admin, scopeOf([d, e]))).toEqual([]);
  });

  it("TC-API-IDM-009-002 (a2) one key for two PREPARED Orders at the same time: one 200 and one 409 IDEMPOTENCY_KEY_REUSED; exactly one Order is cancelled, the other is as before; one record row", async () => {
    const eventId = await seedEvent(admin);
    const me = first(await seedOwners(admin, 1));
    const d = await seedOne(me, eventId, "PREPARED");
    const e = await seedOne(me, eventId, "PREPARED");
    const closer = createCheckoutClosureDouble();
    const { results, deadlocks } = await race(me, [d, e], 2, closer, 2);
    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    expect(results.find((result) => result.status === 409)?.body.error?.code).toBe(
      "IDEMPOTENCY_KEY_REUSED",
    );
    const after = await observeWorld(admin, scopeOf([d, e]));
    expect([stateOf(after, d), stateOf(after, e)].sort()).toEqual(["CANCELED", "PREPARED"]);
    expect(after.records).toHaveLength(1);
    expect(after.records[0]).toMatchObject({ result_ref_type: "ORDER", key_digest: KEY_HEX });
    expect(closer.calls).toEqual([]);
    expect(deadlocks).toBe(0);
    expect(await counterMismatches(admin, scopeOf([d, e]))).toEqual([]);
    expect(await recordsOf(admin, me.id)).toHaveLength(1);
  });

  for (const count of [2, 8])
    it(`TC-API-IDM-009-002 (b) the same key and the same AWAITING_PAYMENT Order, ${count} at the same time: every request is 200; one record row; the Order is released once (each counter lowered once); the Provider is asked between 1 and ${count} times, always about the same Session; no deadlock`, async () => {
      const eventId = await seedEvent(admin);
      const me = first(await seedOwners(admin, 1));
      const order = await seedOne(me, eventId, "AWAITING_PAYMENT");
      const closer = createCheckoutClosureDouble();
      const binding = await activeBindingOf(admin, order.id);
      const before = await observeWorld(admin, scopeOf([order]));
      const { results, deadlocks } = await race(me, [order], count, closer, count);
      expect(results.map((result) => result.status)).toEqual(Array(count).fill(200));
      const after = await observeWorld(admin, scopeOf([order]));
      expect(stateOf(after, order)).toBe("CANCELED");
      for (const allocation of after.entryAllocations) expect(allocation.state).toBe("RELEASED");
      for (const offering of after.offerings) expect(offering.held).toBe(0);
      expect(before.offerings.map((offering) => offering.held)).toEqual([2]);
      expect(after.records).toHaveLength(1);
      expect(closer.calls.length).toBeGreaterThanOrEqual(1);
      expect(closer.calls.length).toBeLessThanOrEqual(count);
      for (const call of closer.calls)
        expect(call).toEqual({
          orderRef: order.ref,
          checkoutAttemptRef: binding?.attemptRef,
          checkoutSessionId: binding?.sessionId,
        });
      expect(deadlocks).toBe(0);
      expect(await counterMismatches(admin, scopeOf([order]))).toEqual([]);
    });

  for (const count of [2, 8])
    it(`TC-API-IDM-009-002 (c) the same key and the same PREPARED Order, ${count} at the same time: every request is 200; one record row; the Order is cancelled once (each counter lowered once); the Provider is not asked; no deadlock`, async () => {
      const eventId = await seedEvent(admin);
      const me = first(await seedOwners(admin, 1));
      const order = await seedOne(me, eventId, "PREPARED");
      const closer = createCheckoutClosureDouble();
      const { results, deadlocks } = await race(me, [order], count, closer, count);
      expect(
        results.map((result) => result.status),
        JSON.stringify(results.map((r) => r.body.error)),
      ).toEqual(Array(count).fill(200));
      const after = await observeWorld(admin, scopeOf([order]));
      expect(stateOf(after, order)).toBe("CANCELED");
      for (const allocation of after.entryAllocations) expect(allocation.state).toBe("RELEASED");
      for (const offering of after.offerings) expect(offering.held).toBe(0);
      expect(after.records).toHaveLength(1);
      expect(closer.calls).toEqual([]);
      expect(deadlocks).toBe(0);
      expect(await counterMismatches(admin, scopeOf([order]))).toEqual([]);
    });

  it("TC-API-IDM-009-002 (d) the barrier is real: the replay record of the first request is not visible to another connection while the request is held, and a racing request is not answered before the hold is released", async () => {
    const eventId = await seedEvent(admin);
    const me = first(await seedOwners(admin, 1));
    const d = await seedOne(me, eventId, "AWAITING_PAYMENT");
    const e = await seedOne(me, eventId, "AWAITING_PAYMENT");
    const closer = createCheckoutClosureDouble();
    const pool: Pool = runtimePool(url as string, ca, 4);
    await warmPool(pool, 4);
    const barrier = await installRecordInsertBarrier(admin);
    try {
      const store = cancellationRepository(pool);
      const owner = createOwnerOrderReadRepository(pool);
      const make = () =>
        orderCancelRig({
          store,
          owner,
          closer,
          subject: me.subject,
          profileRef: me.ref,
          principal: () => principalFor(me.subject, me.ref, me.id),
        });
      await barrier.hold();
      let answered = 0;
      const pending = [d, e].map((order) =>
        make()
          .cancel(order.ref)
          .then((res) => {
            answered += 1;
            return res;
          }),
      );
      await untilBlockedAny(admin, 2);
      expect(answered).toBe(0);
      expect(await recordsOf(admin, me.id)).toEqual([]);
      expect(closer.calls).toEqual([]);
      await barrier.release();
      const statuses = (await Promise.all(pending)).map((res) => res.status).sort();
      expect(statuses).toEqual([200, 409]);
    } finally {
      await barrier.remove();
      await pool.end();
    }
  });
});
