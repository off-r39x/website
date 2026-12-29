// PR-L2-5a C1 (TC-API-ADM-CNT-002-007, G10 concurrency, real PostgreSQL 17): two updates of the Event that overlap (SPEC-110 §46,
// §52 "Public content command", DB-TIM-004, API-IDM-009, UCR-110-030). The race window is made by a barrier, not by sleeps: a
// trigger holds the first writer between its `FOR UPDATE` and its UPDATE (tests/harness/db/event-update-faults.ts), and the test
// waits until PostgreSQL itself reports the second one waiting on a lock. The wait is bounded (BARRIER_MS): past it the case
// fails. Needs TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them. Synthetic data only. Written
// before the repository exists: every case fails until PR-L2-5a C3.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { keyDigest, requestDigest } from "../../apps/api/src/api/middleware/idempotency.ts";
import * as dbPackage from "../../packages/db/src/index.ts";
import {
  type AdminEventRowLike,
  EVENT_REF,
  type EventChangesLike,
  type EventRepositoryLike,
  type EventUpdateInputLike,
  type EventUpdateResultLike,
  KEY,
  OTHER_KEY,
} from "../harness/api/admin-event-rig.ts";
import { runtimePool, settle, warmPool } from "../harness/db/entry-purchase-fixtures.ts";
import { installEventUpdateBarrier, lockWaitOf } from "../harness/db/event-update-faults.ts";
import { prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { untilBlockedAny } from "../harness/db/order-release-fixtures.ts";
import { seedOwner } from "../harness/db/owner-order-fixtures.ts";
import { insertEvent, resetPublicContent } from "../harness/db/public-content-rows.ts";
import { roleAuditRows, roleRecords } from "../harness/db/role-assignment-fixtures.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 60000 });

let admin: Client;
let pool: Pool;
let actor: { ref: string };

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  const ca = await readFile(caPath as string, "utf8");
  // A longer lock_timeout than production's, so that the held writer outlives the time it takes to see the second one wait.
  pool = runtimePool(url as string, ca, 4, { lockMs: 5000 });
  await warmPool(pool, 4);
  actor = await seedOwner(admin);
});
afterAll(async () => {
  await pool?.end();
  await admin?.end();
});
beforeEach(async () => {
  await admin.query("DELETE FROM app.idempotency_records");
  await admin.query("DELETE FROM app.audit_events");
  await resetPublicContent(admin);
  await insertEvent(admin, { ref: EVENT_REF });
});

const repository = (): EventRepositoryLike =>
  (
    dbPackage as unknown as { createEventRepository(pool: Pool): EventRepositoryLike }
  ).createEventRepository(pool);

const input = (
  changes: EventChangesLike,
  key: string,
  expected?: string,
): EventUpdateInputLike => ({
  claim: {
    principalProfileRef: actor.ref,
    operationId: "API-ADM-CNT-002",
    keyDigest: keyDigest(key),
    requestDigest: requestDigest({
      params: {},
      query: {},
      body: { ...changes, ...(expected ? { expected_updated_at: expected } : {}) },
    }),
  },
  actorProfileRef: actor.ref,
  audit: { requestId: randomUUID(), operationExecutionId: randomUUID() },
  changes,
  ...(expected === undefined ? {} : { expectedUpdatedAt: expected }),
  acceptsDetail: () => true,
});

/**
 * Where the second update waits, judged by pid without any statement text: on the Event row (`event_row`: its SELECT ... FOR
 * UPDATE already holds the RowShareLock of app.events) or on the replay record of the same key (`idempotency_record`: it has not
 * reached app.events). Either way it waits on a lock that is not the test barrier and that the first update holds.
 */
type WaitPlace = "event_row" | "idempotency_record";

/**
 * Runs `first` up to the barrier (its row locked, not yet updated), then `second` until it waits, by pid, on a lock held by
 * `first` at `waitsOn`, then releases the barrier and returns both results.
 */
async function overlapped(
  first: EventUpdateInputLike,
  second: EventUpdateInputLike,
  waitsOn: WaitPlace,
): Promise<[EventUpdateResultLike, EventUpdateResultLike]> {
  const barrier = await installEventUpdateBarrier(admin);
  try {
    await barrier.hold();
    const one = settle(repository().update(first));
    const [firstPid] = await untilBlockedAny(admin, 1);
    expect(await barrier.reached()).toBe(1);
    expect((await lockWaitOf(admin, firstPid as number)).waitEvent).toBe("advisory");
    const two = settle(repository().update(second));
    const secondPid = (await untilBlockedAny(admin, 2)).find((pid) => pid !== firstPid) as number;
    const wait = await lockWaitOf(admin, secondPid);
    expect(wait.waitEventType, JSON.stringify(wait)).toBe("Lock");
    expect(wait.waitEvent, JSON.stringify(wait)).not.toBe("advisory");
    expect(wait.blockedBy, JSON.stringify(wait)).toContain(firstPid);
    expect(wait.holdsEventsRowShare, JSON.stringify(wait)).toBe(waitsOn === "event_row");
    await barrier.release();
    const results = [await one, await two].map((settled) => {
      if (settled.settled === "error") throw new Error(settled.message);
      return settled.value;
    });
    return results as [EventUpdateResultLike, EventUpdateResultLike];
  } finally {
    await barrier.remove();
  }
}

const currentUpdatedAt = async (): Promise<string> => {
  const read = await repository().readForAdmin();
  return (read as { event: AdminEventRowLike }).event.updated_at;
};
const storedName = async (): Promise<string> =>
  (await admin.query("SELECT name FROM app.events")).rows[0].name as string;
const audits = () => roleAuditRows(admin, ["API-ADM-CNT-002"]);

describe("TC-API-ADM-CNT-002-007 overlapping updates are serialised by the Event row lock (API-ADM-CNT-002, SPEC-110 §52, DB-TIM-004, API-IDM-009)", () => {
  it("TC-API-ADM-CNT-002-007 (a) two keys with the same expected_updated_at: one updates, the other waits for the lock and is a conflict", async () => {
    const expected = await currentUpdatedAt();
    const [one, two] = await overlapped(
      input({ name: "synthetic first" }, KEY, expected),
      input({ name: "synthetic second" }, OTHER_KEY, expected),
      "event_row",
    );
    expect(one.status).toBe("updated");
    expect(two).toEqual({ status: "conflict" });
    expect(await storedName()).toBe("synthetic first");
    expect((await audits()).map((row) => row.audit_result)).toEqual(["COMMITTED"]);
    expect(await roleRecords(admin, "API-ADM-CNT-002")).toHaveLength(1);
  });

  it("TC-API-ADM-CNT-002-007 (b) without expected_updated_at both succeed and the later one wins", async () => {
    const [one, two] = await overlapped(
      input({ name: "synthetic first" }, KEY),
      input({ name: "synthetic second" }, OTHER_KEY),
      "event_row",
    );
    expect([one.status, two.status]).toEqual(["updated", "updated"]);
    expect(await storedName()).toBe("synthetic second");
    const first = (one as { event: AdminEventRowLike }).event.updated_at;
    const second = (two as { event: AdminEventRowLike }).event.updated_at;
    expect(Date.parse(second)).toBeGreaterThanOrEqual(Date.parse(first) + 1);
    expect((await audits()).map((row) => row.audit_result)).toEqual(["COMMITTED", "COMMITTED"]);
    expect(await roleRecords(admin, "API-ADM-CNT-002")).toHaveLength(2);
  });

  it("TC-API-ADM-CNT-002-007 (c) the same key and body: the second waits on the replay record and is a replay", async () => {
    const [one, two] = await overlapped(
      input({ name: "synthetic first" }, KEY),
      input({ name: "synthetic first" }, KEY),
      "idempotency_record",
    );
    expect(one.status).toBe("updated");
    expect(two).toEqual({ status: "replay", event: (one as { event: AdminEventRowLike }).event });
    expect(await audits()).toHaveLength(1);
    expect(await roleRecords(admin, "API-ADM-CNT-002")).toHaveLength(1);
  });
});
