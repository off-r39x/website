// Issue #127 (SPEC-160 §8, §9, §15, §22, §23, OBS-GEN-002) on a real PostgreSQL 17: API-PUR-ENTRY-001 through createApp
// with the real Entry purchase (PR-L1-2c) and pre-check (PR-L1-2b) repositories on the app_api_runtime role over
// verified TLS. The pool's database logger (observeDatabase) records what transaction() and the repositories log; every
// database event of a request carries that request's request_id (the response's X-Request-Id), operation_id and
// operation_execution_id, equal to its http.request.completed, so a 503 can be matched with the database failure that
// caused it. TC-OBS-GEN-002-004 (201), TC-OBS-GEN-002-005 (503 for a 57014 before COMMIT and on COMMIT; a 40001 retry
// keeps the execution, plan Q2), TC-OBS-GEN-002-006 (two concurrent requests), TC-OBS-GEN-002-007 (transaction() outside
// a request carries none, SPEC-160 §8). Faults are triggers of the test database (entry-purchase-faults.ts); nothing is
// patched in production code. Needs TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them.
// Written before the code: the cases fail until the implementation commit. Synthetic data only.
import { readFile } from "node:fs/promises";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createEntryPurchaseRepository,
  createPurchaseEligibilityRepository,
} from "../../packages/db/src/index.ts";
import { observeDatabase } from "../../packages/db/src/observability.ts";
import { transaction } from "../../packages/db/src/transaction.ts";
import { createLogger } from "../../packages/observability/src/index.ts";
import {
  createCheckoutActivationDouble,
  purchaseStartDbApp,
} from "../harness/api/purchase-start-rig.ts";
import {
  installAllocationQueryCanceledFault,
  installCommitQueryCanceledFault,
  installSerializationFailureOnce,
} from "../harness/db/entry-purchase-faults.ts";
import {
  runtimePool,
  type Seeded,
  seedEvent,
  seedOffering,
  seedProfiles,
} from "../harness/db/entry-purchase-fixtures.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 60000 });

type Event = Record<string, unknown>;
const IDS = ["request_id", "operation_id", "operation_execution_id"] as const;
const OPERATION = "API-PUR-ENTRY-001";
const strict = createLogger({ service: "API", environment: "test", actor_type: "GUEST" }, () => {});

let admin: Client;
let pool: Pool;
/** Every event the pool's database logger received; emptied before each case. */
const dbEvents: Event[] = [];

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  await installSyntheticDirectory(admin);
  pool = runtimePool(url as string, await readFile(caPath as string, "utf8"), 4);
  observeDatabase(pool, { log: (event) => dbEvents.push(event as Event) });
});
afterAll(async () => {
  await pool?.end();
  await admin?.end();
});
beforeEach(() => {
  dbEvents.length = 0;
});

type Who = Seeded & { readonly subject: string };

async function people(count: number): Promise<{ eventId: string; people: Who[] }> {
  const eventId = await seedEvent(admin);
  const profiles = await seedProfiles(admin, count);
  const rows = (
    await admin.query(
      "SELECT id::text AS id, auth_subject::text AS subject FROM app.business_profiles WHERE id = ANY($1::bigint[])",
      [profiles.map((profile) => profile.id)],
    )
  ).rows as { id: string; subject: string }[];
  return {
    eventId,
    people: profiles.map((profile) => ({
      ...profile,
      subject: rows.find((row) => row.id === profile.id)?.subject ?? "",
    })),
  };
}

function appFor(me: Who) {
  return purchaseStartDbApp({
    entryPurchases: createEntryPurchaseRepository(pool),
    eligibility: createPurchaseEligibilityRepository(pool),
    checkout: createCheckoutActivationDouble(),
    subject: me.subject,
    profileRef: me.ref,
    profileId: me.id,
  });
}

async function onePerson() {
  const { eventId, people: [me] = [] } = await people(1);
  if (!me) throw new Error("fixture missing");
  const offering = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 4 });
  return { me, body: { offering_ref: offering.ref, quantity: 2 } };
}

const completionOf = (records: Record<string, unknown>[]) =>
  records.find((record) => record.event_name === "http.request.completed");

/** Every database event names the request: the response's X-Request-Id and the IDs of http.request.completed. */
function expectCorrelated(events: Event[], res: Response, completion: Event | undefined) {
  expect(completion?.operation_id).toBe(OPERATION);
  expect(completion?.operation_execution_id).toEqual(expect.any(String));
  expect(events.length).toBeGreaterThan(0);
  for (const event of events) {
    const label = String(event.event_name);
    expect(event.request_id, label).toBe(res.headers.get("X-Request-Id"));
    for (const key of IDS) expect(event[key], `${label} ${key}`).toBe(completion?.[key]);
    expect(() => strict.log(event as Parameters<typeof strict.log>[0]), label).not.toThrow();
  }
}

const names = (events: Event[]) => events.map((event) => event.event_name);

describe("TC-OBS-GEN-002-004 API-PUR-ENTRY-001 (201): every database event carries the request's request_id, operation_id and operation_execution_id (OBS-GEN-002, SPEC-160 §15, §23)", () => {
  it("db.pool.acquire.completed and db.transaction.completed name the response's X-Request-Id and the execution of http.request.completed", async () => {
    const { me, body } = await onePerson();
    const r = appFor(me);
    const res = await r.post(body);
    expect(res.status).toBe(201);
    expect(names(dbEvents)).toEqual(
      expect.arrayContaining(["db.pool.acquire.completed", "db.transaction.completed"]),
    );
    expectCorrelated(dbEvents, res, completionOf(r.records));
  });
});

describe("TC-OBS-GEN-002-005 a 503 of API-PUR-ENTRY-001 can be matched with the database event that caused it (OBS-GEN-002, SPEC-160 §22, §23, OBS-DB-004)", () => {
  it("a 57014 before COMMIT: reliability.timeout.occurred carries the IDs of the 503's http.request.completed", async () => {
    const { me, body } = await onePerson();
    const fault = await installAllocationQueryCanceledFault(admin);
    const r = appFor(me);
    let res: Response;
    try {
      res = await r.post(body);
    } finally {
      await fault.remove();
    }
    expect(res.status).toBe(503);
    const completion = completionOf(r.records);
    expect(completion?.http_status).toBe(503);
    expect(names(dbEvents)).toContain("reliability.timeout.occurred");
    expectCorrelated(dbEvents, res, completion);
  });

  it("a 57014 on COMMIT: reliability.timeout.occurred and reliability.unknown_result.opened carry the IDs of the 503's http.request.completed", async () => {
    const { me, body } = await onePerson();
    const fault = await installCommitQueryCanceledFault(admin);
    const r = appFor(me);
    let res: Response;
    try {
      res = await r.post(body);
    } finally {
      await fault.remove();
    }
    expect(res.status).toBe(503);
    expect(names(dbEvents)).toEqual(
      expect.arrayContaining(["reliability.timeout.occurred", "reliability.unknown_result.opened"]),
    );
    expectCorrelated(dbEvents, res, completionOf(r.records));
  });

  it("a 40001 retried by transaction(): both attempts and db.transaction.retry_scheduled keep the one operation_execution_id (attempt_number tells them apart; plan Q2)", async () => {
    const { me, body } = await onePerson();
    const fault = await installSerializationFailureOnce(admin);
    const r = appFor(me);
    let res: Response;
    try {
      res = await r.post(body);
    } finally {
      await fault.remove();
    }
    expect(res.status).toBe(201);
    const retry = dbEvents.find((event) => event.event_name === "db.transaction.retry_scheduled");
    expect(retry?.attempt_number).toBe(2);
    expect(new Set(dbEvents.map((event) => event.attempt_number))).toEqual(new Set([1, 2]));
    expectCorrelated(dbEvents, res, completionOf(r.records));
  });
});

describe("TC-OBS-GEN-002-006 two concurrent API-PUR-ENTRY-001 requests: each database event carries the IDs of its own request only (OBS-GEN-002)", () => {
  it("the database events split by request_id into the two requests, each with its own operation_execution_id", async () => {
    const { eventId, people: both } = await people(2);
    const [one, two] = both;
    if (!one || !two) throw new Error("fixture missing");
    const offering = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const body = { offering_ref: offering.ref, quantity: 2 };
    const apps = [appFor(one), appFor(two)];
    const responses = await Promise.all(apps.map((app) => app.post(body)));
    expect(responses.map((res) => res.status)).toEqual([201, 201]);
    const requestIds = responses.map((res) => res.headers.get("X-Request-Id"));
    expect(new Set(requestIds).size).toBe(2);
    expect(new Set(dbEvents.map((event) => event.request_id))).toEqual(new Set(requestIds));
    for (const [index, res] of responses.entries()) {
      const own = dbEvents.filter((event) => event.request_id === requestIds[index]);
      expectCorrelated(own, res, completionOf(apps[index]?.records ?? []));
    }
  });
});

describe("TC-OBS-GEN-002-007 transaction() outside any HTTP request carries no request_id, operation_id or operation_execution_id (SPEC-160 §8: a background worker's request_id is null)", () => {
  it("db.pool.acquire.completed and db.transaction.completed have none of the three IDs", async () => {
    const result = await transaction(
      pool,
      async (client) => (await client.query("SELECT 1")).rowCount,
      {
        queryName: "tests.outside_request",
      },
    );
    expect(result.status).toBe("committed");
    expect(names(dbEvents)).toEqual(["db.pool.acquire.completed", "db.transaction.completed"]);
    for (const event of dbEvents) for (const key of IDS) expect(event, key).not.toHaveProperty(key);
  });
});
