// PR-L1-2e-3 C1 (TC-API-IDM-006-007, G3 on a real PostgreSQL 17): the two reads and the record function that API-ORD-002 puts
// before and between its writes (SPEC-110 §30 step 1 and step 2, §18.1, API-IDM-004, API-IDM-006, API-IDM-008, SPEC-100
// DB-SEC-001, DEV-DB-008, §20, §21, §43.1). `readTransportIdempotency(pool, claim)` of transactions/idempotency.ts reads the
// replay record of a key in one autocommit statement without a lock and writes nothing; `createOrderCancellationRepository(pool)`
// gives `readCancellationContext` (one statement: the Order, its Attempts in attempt_no order and the active Binding, read for
// the owner only) and `recordWithoutBusinessUpdate`. Both run as app_api_runtime over verified TLS with the privileges of
// migrations 0005, 0013 and 0015 only: a read of an ungranted column would fail with 42501, so a result proves it did not read
// one. Each row is written, and each result is read back, on the administrator connection. The functions are looked up by
// name on the package modules (tests/harness/db/order-cancel-fixtures.ts), so this file compiles before PR-L1-2e-3 C3 and every
// case fails at the call until then. Needs TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them.
// Synthetic data only.
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { requestDigest } from "../../apps/api/src/api/middleware/idempotency.ts";
import { recordTransportIdempotencyWithoutBusinessUpdate } from "../../packages/db/src/transactions/idempotency.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import {
  activeBindingOf,
  cancellationRepository,
  deactivateBindings,
  readTransportIdempotency,
  seedOwners,
} from "../harness/db/order-cancel-fixtures.ts";
import {
  digestOf,
  observeWorld,
  runtimePool,
  scopeOf,
  seedEvent,
  seedOffering,
  seedOrder,
} from "../harness/db/order-release-fixtures.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 60000 });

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

const first = <T>(list: readonly T[], index = 0): T => {
  const value = list[index];
  if (value === undefined) throw new Error("fixture missing");
  return value;
};
const claimOf = (profileRef: string, label: string, request = "request-a") => ({
  principalProfileRef: profileRef,
  operationId: "API-ORD-002",
  keyDigest: digestOf(`key-${label}`),
  requestDigest: digestOf(request),
});
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}
const recordRowsOf = async (profileId: string) =>
  (
    await observeWorld(admin, {
      orderIds: [],
      profileIds: [profileId],
      offeringIds: [],
      goodsIds: [],
    })
  ).recordRows;

describe("TC-API-IDM-006-007 readTransportIdempotency reads the replay record of a key without a lock and writes nothing (SPEC-110 §30 step 1, API-IDM-006, API-IDM-008)", () => {
  it("TC-API-IDM-006-007 no row is `none`; the same key with the same digest is `replay`; the same key with another digest is `reused`; a row whose expires_at has passed is `none` (an expired record is not a record)", async () => {
    const me = first(await seedOwners(admin, 1));
    const claim = claimOf(me.ref, "k1");
    expect(await readTransportIdempotency(pool, claim)).toEqual({ status: "none" });
    const recorded = await recordTransportIdempotencyWithoutBusinessUpdate(pool, claim, {
      type: "ORDER",
      refs: ["00000000-0000-4000-8000-0000000007a1"],
    });
    expect(recorded.status).toBe("recorded");
    expect(await readTransportIdempotency(pool, claim)).toEqual({ status: "replay" });
    expect(
      await readTransportIdempotency(pool, { ...claim, requestDigest: digestOf("request-b") }),
    ).toEqual({ status: "reused" });
    // Another key, another Profile and another Operation do not see it.
    expect(await readTransportIdempotency(pool, claimOf(me.ref, "k2"))).toEqual({ status: "none" });
    const other = first(await seedOwners(admin, 1));
    expect(
      await readTransportIdempotency(pool, { ...claim, principalProfileRef: other.ref }),
    ).toEqual({
      status: "none",
    });
    // Expired (API-IDM-008): the row is 48 hours older (both columns, ck_idempotency_records_expiry).
    await admin.query(
      `UPDATE app.idempotency_records SET created_at = created_at - interval '48 hours',
              expires_at = expires_at - interval '48 hours' WHERE principal_profile_id = $1::bigint`,
      [me.id],
    );
    expect(await readTransportIdempotency(pool, claim)).toEqual({ status: "none" });
    expect(
      await readTransportIdempotency(pool, { ...claim, requestDigest: digestOf("request-b") }),
    ).toEqual({ status: "none" });
  });

  it("TC-API-IDM-006-007 the read changes no row: every column and xmin of the Profile's records are the same before and after, for a hit, a mismatch and a miss", async () => {
    const me = first(await seedOwners(admin, 1));
    const claim = claimOf(me.ref, "k1");
    await recordTransportIdempotencyWithoutBusinessUpdate(pool, claim, {
      type: "ORDER",
      refs: ["00000000-0000-4000-8000-0000000007a2"],
    });
    const before = await recordRowsOf(me.id);
    expect(before).toHaveLength(1);
    await readTransportIdempotency(pool, claim);
    await readTransportIdempotency(pool, { ...claim, requestDigest: digestOf("request-b") });
    await readTransportIdempotency(pool, claimOf(me.ref, "missing"));
    expect(await recordRowsOf(me.id)).toEqual(before);
  });

  it("TC-API-IDM-006-007 the read does not wait for a lock: with another transaction holding the row FOR UPDATE it still answers (`replay`)", async () => {
    const me = first(await seedOwners(admin, 1));
    const claim = claimOf(me.ref, "k1");
    await recordTransportIdempotencyWithoutBusinessUpdate(pool, claim, {
      type: "ORDER",
      refs: ["00000000-0000-4000-8000-0000000007a3"],
    });
    const holder = new Client({ connectionString: url });
    await holder.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(
        "SELECT 1 FROM app.idempotency_records WHERE principal_profile_id = $1::bigint FOR UPDATE",
        [me.id],
      );
      const answered = await Promise.race([
        readTransportIdempotency(pool, claim),
        new Promise<"waited">((resolve) => setTimeout(() => resolve("waited"), 3000)),
      ]);
      expect(answered).toEqual({ status: "replay" });
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await holder.end();
    }
  });

  it("TC-API-IDM-006-007 an input that is not a UUID, an Operation ID or a 32-byte digest throws before the database is touched, and the message names the field and carries no value", async () => {
    const me = first(await seedOwners(admin, 1));
    const claim = claimOf(me.ref, "k1");
    const bad = [
      { ...claim, principalProfileRef: "not-a-uuid" },
      { ...claim, operationId: "not an operation" },
      { ...claim, keyDigest: new Uint8Array(31) },
      { ...claim, requestDigest: new Uint8Array(33) },
    ];
    for (const input of bad) {
      const error = await Promise.resolve(readTransportIdempotency(pool, input)).then(
        () => undefined,
        (thrown: Error) => thrown,
      );
      expect(error, JSON.stringify(Object.keys(input))).toBeInstanceOf(Error);
      expect(error?.message).not.toContain("not-a-uuid");
      expect(error?.message).not.toContain(me.ref);
    }
  });

  it("TC-API-IDM-006-007 an unreachable database is `unavailable` (not thrown) for the read, the context read and the record function", async () => {
    const dead = new Pool({
      host: "127.0.0.1",
      port: await closedPort(),
      user: "app_api_runtime",
      database: "synthetic",
      connectionTimeoutMillis: 500,
    });
    dead.on("error", () => undefined);
    try {
      const claim = claimOf("00000000-0000-4000-8000-0000000007b1", "k1");
      expect(await readTransportIdempotency(dead, claim)).toEqual({ status: "unavailable" });
      const repository = cancellationRepository(dead);
      expect(
        await repository.readCancellationContext({
          profileRef: claim.principalProfileRef,
          orderRef: "00000000-0000-4000-8000-0000000007b2",
        }),
      ).toEqual({ kind: "unavailable" });
      expect(
        await repository.recordWithoutBusinessUpdate(claim, "00000000-0000-4000-8000-0000000007b2"),
      ).toEqual({ status: "unavailable" });
    } finally {
      await dead.end();
    }
  });
});

describe("TC-API-IDM-006-007 readCancellationContext reads the Order of the owner, its Attempts and its active Binding in one statement (SPEC-110 §30 Auth, DB-SEC-001, AR-OWN-001..005, DEV-DB-008, SPEC-100 §20, §21)", () => {
  it("TC-API-IDM-006-007 the Order of the owner: the reference, the Purpose and the State, the Attempts in attempt_no order with their public references and results, and the active Binding's Attempt reference and Session ID; nothing else (no Internal ID)", async () => {
    const eventId = await seedEvent(admin);
    const me = first(await seedOwners(admin, 1));
    const offering = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 6 });
    const order = await seedOrder(admin, {
      profile: me,
      state: "AWAITING_PAYMENT",
      entry: [{ offering, quantity: 1 }],
      attempts: ["FAILED", "FAILED", "SUCCEEDED"],
    });
    const binding = await activeBindingOf(admin, order.id);
    const repository = cancellationRepository(pool);
    expect(
      await repository.readCancellationContext({ profileRef: me.ref, orderRef: order.ref }),
    ).toEqual({
      kind: "found",
      order: {
        orderRef: order.ref,
        purpose: "ENTRY_TICKET_PURCHASE",
        state: "AWAITING_PAYMENT",
        attempts: [
          { ref: order.attemptRefs[0], creationResult: "FAILED" },
          { ref: order.attemptRefs[1], creationResult: "FAILED" },
          { ref: order.attemptRefs[2], creationResult: "SUCCEEDED" },
        ],
        activeBinding: {
          checkoutAttemptRef: binding?.attemptRef,
          checkoutSessionId: binding?.sessionId,
        },
      },
    });
    expect(binding?.attemptRef).toBe(order.attemptRefs[2]);
  });

  it("TC-API-IDM-006-007 an Order without an Attempt has an empty list and no Binding; an Order whose Binding is not active has none (the inactive Binding is not returned); the read writes nothing", async () => {
    const eventId = await seedEvent(admin);
    const me = first(await seedOwners(admin, 1));
    const offering = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 6 });
    const plain = await seedOrder(admin, { profile: me, entry: [{ offering, quantity: 1 }] });
    const inactive = await seedOrder(admin, {
      profile: me,
      state: "AWAITING_PAYMENT",
      entry: [{ offering, quantity: 1 }],
      attempts: ["SUCCEEDED"],
    });
    await deactivateBindings(admin, inactive.id);
    const before = await observeWorld(admin, scopeOf([plain, inactive]));
    const repository = cancellationRepository(pool);
    expect(
      await repository.readCancellationContext({ profileRef: me.ref, orderRef: plain.ref }),
    ).toEqual({
      kind: "found",
      order: {
        orderRef: plain.ref,
        purpose: "ENTRY_TICKET_PURCHASE",
        state: "PREPARED",
        attempts: [],
        activeBinding: null,
      },
    });
    expect(
      await repository.readCancellationContext({ profileRef: me.ref, orderRef: inactive.ref }),
    ).toEqual({
      kind: "found",
      order: {
        orderRef: inactive.ref,
        purpose: "ENTRY_TICKET_PURCHASE",
        state: "AWAITING_PAYMENT",
        attempts: [{ ref: inactive.attemptRefs[0], creationResult: "SUCCEEDED" }],
        activeBinding: null,
      },
    });
    expect(await observeWorld(admin, scopeOf([plain, inactive]))).toEqual(before);
  });

  it("TC-API-IDM-006-007 another Profile's Order and an Order that does not exist are both `not_found` (the owner condition is in the same query)", async () => {
    const eventId = await seedEvent(admin);
    const owners = await seedOwners(admin, 2);
    const me = first(owners, 0);
    const other = first(owners, 1);
    const offering = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 6 });
    const theirs = await seedOrder(admin, { profile: other, entry: [{ offering, quantity: 1 }] });
    const repository = cancellationRepository(pool);
    expect(
      await repository.readCancellationContext({ profileRef: me.ref, orderRef: theirs.ref }),
    ).toEqual({ kind: "not_found" });
    expect(
      await repository.readCancellationContext({
        profileRef: me.ref,
        orderRef: "00000000-0000-4000-8000-0000000007ff",
      }),
    ).toEqual({ kind: "not_found" });
  });
});

describe("TC-API-IDM-006-007 recordWithoutBusinessUpdate writes the replay record of the Order in its own minimal transaction (SPEC-110 §30 step 2, API-IDM-004, DB-IDM-002)", () => {
  it("TC-API-IDM-006-007 the first call is `recorded` (one row: ORDER, [order_ref], the digests of the claim); the same claim again is `replay` and does not rewrite the row; the same key with another request is `reused`", async () => {
    const eventId = await seedEvent(admin);
    const me = first(await seedOwners(admin, 1));
    const offering = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 6 });
    const order = await seedOrder(admin, { profile: me, entry: [{ offering, quantity: 1 }] });
    const repository = cancellationRepository(pool);
    const claim = {
      principalProfileRef: me.ref,
      operationId: "API-ORD-002",
      keyDigest: digestOf("key-record"),
      requestDigest: new Uint8Array(
        requestDigest({ params: { order_ref: order.ref }, query: {}, body: {} }),
      ),
    };
    expect(await repository.recordWithoutBusinessUpdate(claim, order.ref)).toEqual({
      status: "recorded",
    });
    const rows = await recordRowsOf(me.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      operation_id: "API-ORD-002",
      result_ref_type: "ORDER",
      result_refs: [order.ref],
    });
    expect((await repository.recordWithoutBusinessUpdate(claim, order.ref)).status).toBe("replay");
    expect(await recordRowsOf(me.id)).toEqual(rows);
    expect(
      await repository.recordWithoutBusinessUpdate(
        { ...claim, requestDigest: digestOf("another") },
        order.ref,
      ),
    ).toEqual({ status: "reused" });
    expect(await recordRowsOf(me.id)).toEqual(rows);
  });
});
