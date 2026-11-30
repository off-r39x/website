// PR-L1-2d C1 (TC-API-004-207, G3 on a real PostgreSQL 17; a supplement to TC-CON-ENTRY-001, not the formal G10
// evidence): API-PUR-ENTRY-001 under parallel requests, from the HTTP request to the database (API-IDM-009, TST-IDM-007,
// DB-IDM-002, BR-TKT-003, BR-SAL-005, DB-ENT-002). The race window is made by a barrier, not by a sleep: a setup session
// holds a row lock, the requests start together, and the test waits until PostgreSQL itself reports that the expected
// number of app_api_runtime backends are blocked on a lock (pg_stat_activity wait_event_type = 'Lock') before the holder
// commits. The verdict is the counts and the final database state, never which request wins. Every request gets its own
// app (and so its own in-memory rate limit), because the per-subject burst of purchase_checkout (3 per 10 s) is a hard
// ceiling the configuration cannot raise; the rate limit is not what this file tests. The pool is sized for the case,
// warmed first, and has the runtime options of createDatabase (lock_timeout 1000 ms). Needs TEST_DATABASE_URL and
// TEST_DATABASE_CA; it fails (it does not skip) without them. Synthetic data only. Written before the route exists: until
// PR-L1-2d C4 every request is 404 and the counts do not hold.
import { readFile } from "node:fs/promises";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createEntryPurchaseRepository,
  createPurchaseEligibilityRepository,
} from "../../packages/db/src/index.ts";
import {
  createCheckoutActivationDouble,
  purchaseStartDbApp,
} from "../harness/api/purchase-start-rig.ts";
import {
  runtimePool,
  type Seeded,
  seedEvent,
  seedOffering,
  seedProfiles,
  settle,
  snapshot,
  untilBlocked,
  warmPool,
} from "../harness/db/entry-purchase-fixtures.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";

vi.setConfig({ testTimeout: 60000 });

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

type Who = Seeded & { readonly subject: string };
const first = <T>(list: readonly T[], index = 0): T => {
  const value = list[index];
  if (value === undefined) throw new Error("fixture missing");
  return value;
};
async function profiles(count: number): Promise<Who[]> {
  const seeded = await seedProfiles(admin, count);
  const subjects = (
    await admin.query(
      "SELECT id::text AS id, auth_subject::text AS subject FROM app.business_profiles WHERE id = ANY($1::bigint[])",
      [seeded.map((profile) => profile.id)],
    )
  ).rows as { id: string; subject: string }[];
  return seeded.map((profile) => ({
    ...profile,
    subject: subjects.find((row) => row.id === profile.id)?.subject ?? "",
  }));
}

/** One request of one Profile, on its own app, over the shared pool. */
function request(
  pool: Pool,
  who: Who,
  checkout: ReturnType<typeof createCheckoutActivationDouble>,
  offering: Seeded,
  key: string,
  quantity: number,
) {
  return purchaseStartDbApp({
    entryPurchases: createEntryPurchaseRepository(pool),
    eligibility: createPurchaseEligibilityRepository(pool),
    checkout,
    subject: who.subject,
    profileRef: who.ref,
    profileId: who.id,
  }).post({ offering_ref: offering.ref, quantity }, { "Idempotency-Key": key });
}

/** Holds `holderSql` locked from a setup session until `blocked` runtime backends wait on a lock, then commits it. */
async function release<T>(
  holderSql: string,
  holderValues: unknown[],
  blocked: number,
  start: () => Promise<T>[],
): Promise<T[]> {
  const holder = new Client({ connectionString: url });
  await holder.connect();
  try {
    await holder.query("BEGIN");
    await holder.query(holderSql, holderValues);
    const calls = start();
    await untilBlocked(admin, blocked);
    await holder.query("COMMIT");
    return await Promise.all(calls);
  } finally {
    await holder.query("ROLLBACK").catch(() => undefined);
    await holder.end();
  }
}

describe("TC-API-004-207 parallel requests of the same key and request make one Order (API-IDM-009, TST-IDM-007, DB-IDM-002)", () => {
  it("TC-API-004-207 5 parallel requests with one Idempotency-Key and one body: one 201 and four 200, one order_ref, one Order, one Allocation, held_quantity 2, one replay record", async () => {
    const eventId = await seedEvent(admin);
    const me = first(await profiles(1));
    const offering = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const scope = { profileIds: [me.id], offeringIds: [offering.id] };
    const pool = runtimePool(url as string, ca, 7);
    try {
      await warmPool(pool, 7);
      const checkout = createCheckoutActivationDouble();
      const outcomes = await release(
        "SELECT id FROM app.business_profiles WHERE id = $1::bigint FOR UPDATE",
        [me.id],
        5,
        () =>
          Array.from({ length: 5 }, () =>
            settle(request(pool, me, checkout, offering, "synthetic-key-0000000001", 2)),
          ),
      );
      const statuses: number[] = [];
      const refs = new Set<string>();
      for (const outcome of outcomes) {
        expect(outcome.settled).toBe("value");
        if (outcome.settled !== "value") continue;
        statuses.push(outcome.value.status);
        refs.add(((await outcome.value.json()) as { data: { order_ref: string } }).data.order_ref);
      }
      expect(statuses.sort()).toEqual([200, 200, 200, 200, 201]);
      expect(refs.size).toBe(1);
      expect(await snapshot(admin, scope)).toMatchObject({
        orders: 1,
        orderItems: 1,
        allocations: 1,
        records: 1,
      });
      const counters = (await snapshot(admin, scope)).offerings;
      expect(counters).toEqual([expect.objectContaining({ held: 2, committed: 0 })]);
      // Checkout is started for every answer, for the one Order each time (API-IDM-006).
      expect(checkout.calls).toHaveLength(5);
      expect(new Set(checkout.calls.map((call) => call.orderRef))).toEqual(refs);
    } finally {
      await pool.end();
    }
  });
});

describe("TC-API-004-207 parallel requests of different Profiles never sell more than the capacity (BR-TKT-003, BR-SAL-005, DB-ENT-002)", () => {
  it("TC-API-004-207 6 Profiles, 6 keys, one Offering of capacity 3: three 201 and three 409 SOLD_OUT, held_quantity 3 and exactly three HELD Allocations; the port is called only for the three Orders", async () => {
    const eventId = await seedEvent(admin);
    const people = await profiles(6);
    const offering = await seedOffering(admin, eventId, { capacity: 3, purchaseLimit: 2 });
    const scope = { profileIds: people.map((person) => person.id), offeringIds: [offering.id] };
    const pool = runtimePool(url as string, ca, 9);
    try {
      await warmPool(pool, 9);
      const checkout = createCheckoutActivationDouble();
      const outcomes = await release(
        "SELECT id FROM app.entry_ticket_offerings WHERE id = $1::bigint FOR UPDATE",
        [offering.id],
        6,
        () =>
          people.map((person, index) =>
            settle(request(pool, person, checkout, offering, `synthetic-key-00000000${index}1`, 1)),
          ),
      );
      const statuses: number[] = [];
      const codes: string[] = [];
      for (const outcome of outcomes) {
        expect(outcome.settled).toBe("value");
        if (outcome.settled !== "value") continue;
        statuses.push(outcome.value.status);
        if (outcome.value.status !== 201)
          codes.push(((await outcome.value.json()) as { error: { code: string } }).error.code);
      }
      expect(statuses.sort()).toEqual([201, 201, 201, 409, 409, 409]);
      expect(codes).toEqual(["SOLD_OUT", "SOLD_OUT", "SOLD_OUT"]);
      const after = await snapshot(admin, scope);
      expect(after).toMatchObject({ orders: 3, orderItems: 3, allocations: 3, records: 3 });
      expect(after.offerings).toEqual([expect.objectContaining({ held: 3, committed: 0 })]);
      const held = await admin.query(
        "SELECT coalesce(sum(quantity), 0)::int AS n FROM app.entry_sales_allocations WHERE offering_id = $1::bigint AND state = 'HELD'",
        [offering.id],
      );
      expect(held.rows[0].n).toBe(3);
      expect(checkout.calls).toHaveLength(3);
    } finally {
      await pool.end();
    }
  });
});
