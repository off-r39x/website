// PR-L1-2c C1 (G10 concurrency, real PostgreSQL 17): parallel acquireEntryAllocationAndCreateOrder() never sells more
// than the capacity or the purchase limit, takes its locks in the SPEC-100 §47 order (Profile, then every Offering in ID
// order) and never deadlocks (TST-CON-001..003, DI-030-004, BR-TKT-003, BR-TKT-004, DB-ENT-002, DB-IDM-002, TST-IDM-007).
// Plan: ref/planning/20261127-l1-2c-entry-allocation-repo.md §6.2 and §6.3.
//
// The race window is made by a barrier, not by a sleep: a setup session holds a row lock, the calls start together, and
// the test waits until PostgreSQL itself reports that the expected number of app_api_runtime backends are blocked
// (pg_stat_activity wait_event_type = 'Lock') before it releases the holder. The verdict is the counts and the final
// database state only, never which request wins. Each case has its own Event, Offerings and Profiles, and its own
// Pool (sized for the case, warmed first so no TLS handshake falls into the window); the runtime options are those of
// createDatabase (lock_timeout 1000 ms, connectionTimeoutMillis 2000 ms), not loosened. The retry setting is the
// production one, and a call that ends `unavailable` or throws is a failure of the case. This file runs alone against
// its own database. Needs TEST_DATABASE_URL and TEST_DATABASE_CA and fails (it does not skip) without them.
// Written before the implementation: until entry-purchase.ts exists, every case fails because the function is missing.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { LogEvent } from "@off-r39x/observability";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type AcquireEntryAllocationInput,
  createEntryPurchaseRepository,
  type EntryAllocationOrderCreate,
} from "../../packages/db/src/index.ts";
import { observeDatabase } from "../../packages/db/src/observability.ts";
import {
  entryItem,
  purchaseInput,
  runtimePool,
  type Seeded,
  type Settled,
  seedEvent,
  seedOffering,
  seedProfiles,
  settle,
  snapshot,
  untilBlocked,
  warmPool,
} from "../harness/db/entry-purchase-fixtures.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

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

const first = <T>(list: readonly T[], index: number): T => {
  const value = list[index];
  if (value === undefined) throw new Error("fixture missing");
  return value;
};

type Outcome = Settled<EntryAllocationOrderCreate>;
type Race = {
  inputs: AcquireEntryAllocationInput[];
  outcomes: Outcome[];
  deadlockRetries: number;
  retries: number;
  auditBefore: number;
  auditAfter: number;
};

const auditCount = async (): Promise<number> =>
  Number((await admin.query("SELECT count(*) AS n FROM app.audit_events")).rows[0].n);

/**
 * TST-CON-003 bookkeeping of a race: a purchase writes no audit event (nothing in this transaction is an audited
 * administrative or security change), and every created Order carries the purchase cause key of its own input. No
 * Provider is called at this layer (Stripe starts after the commit, in a later PR), so there is no Provider
 * postcondition to assert: not applicable.
 */
async function expectBookkeeping(result: Race): Promise<void> {
  expect(result.auditAfter, "no audit event is written by a purchase").toBe(result.auditBefore);
  for (const [index, outcome] of result.outcomes.entries()) {
    if (outcome.settled !== "value" || outcome.value.status !== "created") continue;
    const cause = (
      await admin.query(
        "SELECT purchase_cause_key::text AS cause FROM app.orders WHERE public_ref = $1::uuid",
        [outcome.value.order.orderRef],
      )
    ).rows[0]?.cause;
    expect(cause, "the Order carries the cause key of its input").toBe(
      result.inputs[index]?.purchaseCauseKey,
    );
  }
}

/**
 * Starts every input together while `holderSql` is locked by a setup session, waits until `blockedExpected` runtime
 * backends are blocked on a lock, runs `beforeRelease`, then commits the holder.
 */
async function race(
  inputs: AcquireEntryAllocationInput[],
  options: {
    poolMax: number;
    holderSql: string;
    holderValues?: unknown[];
    blockedExpected: number;
    beforeRelease?: (pool: Pool) => Promise<void>;
  },
): Promise<Race> {
  const pool = runtimePool(url as string, ca, options.poolMax);
  const events: LogEvent[] = [];
  observeDatabase(pool, { log: (event) => events.push(event) });
  const holder = new Client({ connectionString: url });
  let calls: Promise<Outcome>[] = [];
  await holder.connect();
  try {
    await warmPool(pool, options.poolMax);
    const repo = createEntryPurchaseRepository(pool);
    const auditBefore = await auditCount();
    await holder.query("BEGIN");
    await holder.query(options.holderSql, options.holderValues);
    calls = inputs.map((input) => settle(repo.acquireEntryAllocationAndCreateOrder(input)));
    await untilBlocked(admin, options.blockedExpected);
    await options.beforeRelease?.(pool);
    await holder.query("COMMIT");
    const outcomes = await Promise.all(calls);
    const retried = events.filter((event) => event.event_name === "db.transaction.retry_scheduled");
    return {
      inputs,
      outcomes,
      auditBefore,
      auditAfter: await auditCount(),
      retries: retried.length,
      deadlockRetries: retried.filter(
        (event) => (event as { sqlstate?: string }).sqlstate === "40P01",
      ).length,
    };
  } finally {
    await holder.query("ROLLBACK").catch(() => undefined);
    await Promise.all(calls);
    await holder.end().catch(() => undefined);
    await pool.end();
  }
}

const valuesOf = (outcomes: Outcome[]): EntryAllocationOrderCreate[] =>
  outcomes.flatMap((outcome) => (outcome.settled === "value" ? [outcome.value] : []));
const errorsOf = (outcomes: Outcome[]) => outcomes.filter((outcome) => outcome.settled === "error");
const lockOffering = "SELECT id FROM app.entry_ticket_offerings WHERE id = $1::bigint FOR UPDATE";
const lockProfile = "SELECT id FROM app.business_profiles WHERE id = $1::bigint FOR UPDATE";

async function world(profiles: number) {
  return { eventId: await seedEvent(admin), profiles: await seedProfiles(admin, profiles) };
}
const soldOut = (offering: Seeded) => ({
  status: "rejected",
  itemFailures: [{ kind: "ENTRY", targetRef: offering.ref, reasons: ["SOLD_OUT"] }],
});

// ---- TC-DB-ENT-002-002 ------------------------------------------------------------------------------

describe("TC-DB-ENT-002-002 the locks are taken in the SPEC-100 §47 order: the Profile row first, the replay record before the Offering, the Order tables after (SPEC-100 §19, §47, §48, DB-IDM-002)", () => {
  it("TC-DB-ENT-002-002 a purchase waiting for the Offering already holds the Profile lock and the replay record, holds nothing on the Order Item and Allocation tables, and is blocked only by the holder; it then completes", async () => {
    const { eventId, profiles } = await world(1);
    const p = first(profiles, 0);
    const o = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const pool = runtimePool(url as string, ca, 2);
    const holder = new Client({ connectionString: url });
    let call: Promise<Outcome> | undefined;
    await holder.connect();
    try {
      await warmPool(pool, 2);
      const holderPid = (await holder.query("SELECT pg_backend_pid() AS pid")).rows[0]
        .pid as number;
      const auditBefore = await auditCount();
      const input = purchaseInput(p.ref, [entryItem(o.ref, 1)]);
      await holder.query("BEGIN");
      await holder.query(lockOffering, [o.id]);
      call = settle(
        createEntryPurchaseRepository(pool).acquireEntryAllocationAndCreateOrder(input),
      );
      const [waiting] = await untilBlocked(admin, 1);

      // (a) The Profile row is already locked by the waiting purchase. FOR SHARE conflicts with the FOR UPDATE of step 1
      // but not with the KEY SHARE the replay record INSERT takes through its foreign key, so this passes only if the
      // purchase holds the Profile row itself.
      await expect(
        admin.query("SELECT 1 FROM app.business_profiles WHERE id = $1::bigint FOR SHARE NOWAIT", [
          p.id,
        ]),
      ).rejects.toMatchObject({ code: "55P03" });

      // (b) Relation locks of the waiting backend: the replay record is written, the Order is only read, the rest is untouched.
      const held = new Map<string, string[]>();
      for (const row of (
        await admin.query(
          `SELECT c.relname AS rel, l.mode FROM pg_locks l
             JOIN pg_class c ON c.oid = l.relation JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE l.pid = $1 AND l.locktype = 'relation' AND l.granted AND n.nspname = 'app' AND c.relkind = 'r'`,
          [waiting],
        )
      ).rows as { rel: string; mode: string }[])
        held.set(row.rel, [...(held.get(row.rel) ?? []), row.mode]);
      expect(held.get("idempotency_records")).toContain("RowExclusiveLock");
      expect(held.get("orders")).toEqual(["AccessShareLock"]);
      expect(held.has("order_items")).toBe(false);
      expect(held.has("entry_sales_allocations")).toBe(false);

      // (c) It waits for the holder and for nobody else.
      const blockers = (await admin.query("SELECT pg_blocking_pids($1) AS pids", [waiting])).rows[0]
        .pids as number[];
      expect(blockers).toEqual([holderPid]);

      await holder.query("COMMIT");
      const outcome = await call;
      expect(outcome.settled).toBe("value");
      if (outcome.settled === "value") expect(outcome.value.status).toBe("created");
      // TST-CON-003: no audit event, and the Order carries the cause key of the input (no Provider at this layer).
      expect(await auditCount()).toBe(auditBefore);
      if (outcome.settled === "value" && outcome.value.status === "created")
        expect(
          (
            await admin.query(
              "SELECT purchase_cause_key::text AS cause FROM app.orders WHERE public_ref = $1::uuid",
              [outcome.value.order.orderRef],
            )
          ).rows[0]?.cause,
        ).toBe(input.purchaseCauseKey);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      if (call) await call;
      await holder.end().catch(() => undefined);
      await pool.end();
    }
  }, 30000);
});

// ---- TC-CON-001-006 -----------------------------------------------------------------------------------

describe("TC-CON-001-006 binary race: two Profiles, one ticket left (TST-CON-001, SPEC-170 §61, DI-030-004, BR-TKT-003)", () => {
  it("TC-CON-001-006 exactly one is created and the other is rejected with SOLD_OUT; the counter is 1; no error, no unavailable", async () => {
    const { eventId, profiles } = await world(2);
    const o = await seedOffering(admin, eventId, { capacity: 1, purchaseLimit: 1 });
    const scope = { profileIds: profiles.map((p) => p.id), offeringIds: [o.id] };
    const result = await race(
      profiles.map((p) => purchaseInput(p.ref, [entryItem(o.ref, 1)])),
      { poolMax: 3, holderSql: lockOffering, holderValues: [o.id], blockedExpected: 2 },
    );
    expect(errorsOf(result.outcomes)).toEqual([]);
    const values = valuesOf(result.outcomes);
    expect(values.filter((v) => v.status === "created")).toHaveLength(1);
    expect(values.filter((v) => v.status === "rejected")).toEqual([soldOut(o)]);
    expect(values).toHaveLength(2);
    const after = await snapshot(admin, scope);
    expect(after).toMatchObject({ orders: 1, orderItems: 1, allocations: 1, records: 1 });
    expect(after.offerings[0]).toMatchObject({ held: 1, committed: 0 });
    expect(result.deadlockRetries).toBe(0);
    await expectBookkeeping(result);
  }, 30000);
});

// ---- TC-CON-001-007 -----------------------------------------------------------------------------------

describe("TC-CON-001-007 one Profile, five parallel purchases, limit 2 (TST-CON-001, BR-SAL-006, BR-TKT-004, DB-IDM-002, TST-IDM-007)", () => {
  it("TC-CON-001-007 exactly 2 are created and 3 are rejected with PURCHASE_LIMIT_EXCEEDED; the Profile holds 2 in total; no deadlock", async () => {
    const { eventId, profiles } = await world(1);
    const p = first(profiles, 0);
    const o = await seedOffering(admin, eventId, { capacity: 100, purchaseLimit: 2 });
    const scope = { profileIds: [p.id], offeringIds: [o.id] };
    const result = await race(
      Array.from({ length: 5 }, () => purchaseInput(p.ref, [entryItem(o.ref, 1)])),
      { poolMax: 6, holderSql: lockProfile, holderValues: [p.id], blockedExpected: 5 },
    );
    expect(errorsOf(result.outcomes)).toEqual([]);
    const values = valuesOf(result.outcomes);
    expect(values).toHaveLength(5);
    expect(values.filter((v) => v.status === "created")).toHaveLength(2);
    expect(values.filter((v) => v.status === "rejected")).toEqual(
      Array.from({ length: 3 }, () => ({
        status: "rejected",
        itemFailures: [{ kind: "ENTRY", targetRef: o.ref, reasons: ["PURCHASE_LIMIT_EXCEEDED"] }],
      })),
    );
    const after = await snapshot(admin, scope);
    expect(after).toMatchObject({ orders: 2, orderItems: 2, allocations: 2, records: 2 });
    expect(after.offerings[0]).toMatchObject({ held: 2, committed: 0 });
    const own = (
      await admin.query(
        `SELECT coalesce(sum(a.quantity), 0)::int AS n FROM app.entry_sales_allocations a
           JOIN app.orders o ON o.id = a.order_id
          WHERE o.customer_profile_id = $1::bigint AND a.state = 'HELD'`,
        [p.id],
      )
    ).rows[0].n as number;
    expect(own).toBe(2);
    expect(result.deadlockRetries).toBe(0);
    await expectBookkeeping(result);
  }, 30000);
});

describe("TC-CON-001-007 one Profile, one Idempotency-Key, five parallel requests (TST-IDM-007 (4), API-IDM-005..007, INV-010-10)", () => {
  it("TC-CON-001-007 three requests with one content and two with another content under the same key: exactly one Order is created, the same content converges on replay, the other content on reused, and there is no 40P01", async () => {
    const { eventId, profiles } = await world(1);
    const p = first(profiles, 0);
    const o = await seedOffering(admin, eventId, { capacity: 100, purchaseLimit: 5 });
    const scope = { profileIds: [p.id], offeringIds: [o.id] };
    const causeA = randomUUID();
    const causeB = randomUUID();
    const contentOf = ["A", "A", "A", "B", "B"] as const;
    const inputs = contentOf.map((content) =>
      purchaseInput(p.ref, [entryItem(o.ref, 1)], {
        key: "synthetic-same-key",
        request: `synthetic-content-${content}`,
        cause: content === "A" ? causeA : causeB,
      }),
    );
    const result = await race(inputs, {
      poolMax: 6,
      holderSql: lockProfile,
      holderValues: [p.id],
      blockedExpected: 5,
    });
    expect(errorsOf(result.outcomes)).toEqual([]);
    const values = valuesOf(result.outcomes);
    expect(values).toHaveLength(5);
    const winner = values.findIndex((v) => v.status === "created");
    expect(values.filter((v) => v.status === "created")).toHaveLength(1);
    const created = values[winner];
    if (created?.status !== "created") throw new Error("one created expected");
    for (const [index, value] of values.entries()) {
      if (index === winner) continue;
      if (contentOf[index] === contentOf[winner]) {
        expect(value, "the same content replays the winner's Order").toMatchObject({
          status: "replay",
          order: { orderRef: created.order.orderRef },
        });
      } else {
        expect(value, "another content under the same key is reused").toEqual({ status: "reused" });
      }
    }
    const after = await snapshot(admin, scope);
    expect(after).toMatchObject({ orders: 1, orderItems: 1, allocations: 1, records: 1 });
    expect(after.offerings[0]).toMatchObject({ held: 1, committed: 0 });
    expect(result.deadlockRetries).toBe(0);
    await expectBookkeeping(result);
  }, 30000);
});

// ---- TC-CON-001-008 -----------------------------------------------------------------------------------

describe("TC-CON-001-008 Offerings are locked in ID order whatever the request order, so crossing Carts do not deadlock (SPEC-100 §47, §48, TST-IDM-007)", () => {
  it("TC-CON-001-008 eight Carts, half [O1, O2] and half [O2, O1]: while they wait for O1 nobody holds O2; then all are created and there is no 40P01", async () => {
    const { eventId, profiles } = await world(8);
    const o1 = await seedOffering(admin, eventId, { capacity: 100, purchaseLimit: 5 });
    const o2 = await seedOffering(admin, eventId, { capacity: 100, purchaseLimit: 5 });
    expect(BigInt(o1.id) < BigInt(o2.id)).toBe(true);
    const scope = { profileIds: profiles.map((p) => p.id), offeringIds: [o1.id, o2.id] };
    const result = await race(
      profiles.map((p, index) =>
        purchaseInput(
          p.ref,
          index % 2 === 0
            ? [entryItem(o1.ref, 1), entryItem(o2.ref, 1)]
            : [entryItem(o2.ref, 1), entryItem(o1.ref, 1)],
        ),
      ),
      {
        poolMax: 9,
        holderSql: lockOffering,
        holderValues: [o1.id],
        blockedExpected: 8,
        // O2 is free: no waiting request took it before O1 (it would be an out-of-order lock).
        beforeRelease: async () => {
          await admin.query("BEGIN");
          try {
            await admin.query(
              "SELECT id FROM app.entry_ticket_offerings WHERE id = $1::bigint FOR UPDATE NOWAIT",
              [o2.id],
            );
          } finally {
            await admin.query("ROLLBACK");
          }
        },
      },
    );
    expect(errorsOf(result.outcomes)).toEqual([]);
    const values = valuesOf(result.outcomes);
    expect(values).toHaveLength(8);
    expect(values.filter((v) => v.status === "created")).toHaveLength(8);
    expect(result.deadlockRetries).toBe(0);
    await expectBookkeeping(result);
    const after = await snapshot(admin, scope);
    expect(after).toMatchObject({ orders: 8, orderItems: 16, allocations: 16, records: 8 });
    expect(after.offerings.map((row) => [row.held, row.committed])).toEqual([
      [8, 0],
      [8, 0],
    ]);
  }, 30000);

  it("TC-CON-001-008 the order is numeric, not textual: with Offering ids 9999999 and 10000000, a purchase of [9999999, 10000000] already holds 9999999 while it waits for 10000000", async () => {
    const { eventId, profiles } = await world(1);
    const p = first(profiles, 0);
    // Ids of different digit counts: as text "10000000" sorts before "9999999", as numbers it sorts after (SPEC-100 §47).
    const low = await seedOffering(admin, eventId, {
      id: "9999999",
      capacity: 10,
      purchaseLimit: 5,
    });
    const high = await seedOffering(admin, eventId, {
      id: "10000000",
      capacity: 10,
      purchaseLimit: 5,
    });
    expect(BigInt(low.id) < BigInt(high.id)).toBe(true);
    const scope = { profileIds: [p.id], offeringIds: [low.id, high.id] };
    const result = await race(
      [purchaseInput(p.ref, [entryItem(low.ref, 1), entryItem(high.ref, 1)])],
      {
        poolMax: 2,
        holderSql: lockOffering,
        holderValues: [high.id],
        blockedExpected: 1,
        // The purchase waits for the higher id, so it must already hold the lower one: FOR SHARE conflicts with its FOR UPDATE.
        beforeRelease: async () => {
          await expect(
            admin.query(
              "SELECT id FROM app.entry_ticket_offerings WHERE id = $1::bigint FOR SHARE NOWAIT",
              [low.id],
            ),
          ).rejects.toMatchObject({ code: "55P03" });
        },
      },
    );
    expect(errorsOf(result.outcomes)).toEqual([]);
    expect(valuesOf(result.outcomes).map((v) => v.status)).toEqual(["created"]);
    expect(result.deadlockRetries).toBe(0);
    await expectBookkeeping(result);
    const after = await snapshot(admin, scope);
    expect(after).toMatchObject({ orders: 1, orderItems: 2, allocations: 2, records: 1 });
    expect(after.offerings.map((row) => [row.held, row.committed])).toEqual([
      [1, 0],
      [1, 0],
    ]);
  }, 30000);
});

// ---- TC-CON-ENTRY-001 ---------------------------------------------------------------------------------

describe("TC-CON-ENTRY-001 hot concurrency: 50 Profiles buy one ticket each of an Offering with capacity 10 (SPEC-170 §62, TST-CON-001..003, DI-030-004, BR-TKT-003, DB-ENT-002, INV-010-10)", () => {
  it("TC-CON-ENTRY-001 exactly 10 are created and 40 rejected with SOLD_OUT; held_quantity equals the HELD Allocations; no CHECK violation, no deadlock, no unavailable", async () => {
    const { eventId, profiles } = await world(50);
    const o = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 1 });
    const scope = { profileIds: profiles.map((p) => p.id), offeringIds: [o.id] };
    const result = await race(
      profiles.map((p) => purchaseInput(p.ref, [entryItem(o.ref, 1)])),
      // 16 backends wait on the Offering lock; the other 34 calls wait in the Pool's queue.
      { poolMax: 16, holderSql: lockOffering, holderValues: [o.id], blockedExpected: 16 },
    );
    expect(errorsOf(result.outcomes), "no thrown error (no 23514, no 23505, no 40P01)").toEqual([]);
    const values = valuesOf(result.outcomes);
    expect(values).toHaveLength(50);
    expect(values.filter((v) => v.status === "created")).toHaveLength(10);
    expect(values.filter((v) => v.status === "rejected")).toEqual(
      Array.from({ length: 40 }, () => soldOut(o)),
    );
    expect(
      values.filter((v) => v.status !== "created" && v.status !== "rejected"),
      "no unavailable, commit_unknown, replay, existing or reused",
    ).toEqual([]);

    // Seen from a fresh connection: the counter equals the Allocations, and nothing was written for the losers.
    const after = await snapshot(admin, scope);
    expect(after).toMatchObject({ orders: 10, orderItems: 10, allocations: 10, records: 10 });
    expect(after.offerings[0]).toMatchObject({ held: 10, committed: 0 });
    const held = (
      await admin.query(
        `SELECT coalesce(sum(quantity), 0)::int AS n, count(*)::int AS rows FROM app.entry_sales_allocations
          WHERE offering_id = $1::bigint AND state = 'HELD'`,
        [o.id],
      )
    ).rows[0] as { n: number; rows: number };
    expect(held).toEqual({ n: 10, rows: 10 });
    const orders = (
      await admin.query(
        `SELECT count(*)::int AS n, count(DISTINCT customer_profile_id)::int AS customers,
                count(*) FILTER (WHERE state = 'PREPARED')::int AS prepared
           FROM app.orders WHERE customer_profile_id = ANY($1::bigint[])`,
        [profiles.map((p) => p.id)],
      )
    ).rows[0];
    expect(orders).toEqual({ n: 10, customers: 10, prepared: 10 });
    expect(result.deadlockRetries, "no 40P01 was seen").toBe(0);
    await expectBookkeeping(result);
  }, 60000);
});
