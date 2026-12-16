// PR-L1-3c C1-c (G10 concurrency, real PostgreSQL 17): parallel API-CHK-001 requests, and a purchase start's activator racing them,
// converge on one Stripe Checkout Session create, one Checkout Attempt and one active Payment Binding (TC-CON-CHECKOUT-001 of SPEC-170
// §62, TST-CON-001..003, DEV-TST-006, PAY-CHK-011, PAY-CHK-008, REL-PAY-013, DB-PAY-001, DB-PAY-003, SPEC-110 §29). Shaped like
// l1-3b-checkout-attempt-concurrency.test.ts.
//
// The race window is made by a barrier in the Provider double, not by a sleep: the first create that reaches Stripe is held (the
// Stripe simulator's `latency` fault with an injected `sleep` that waits on a gate) while every other request is let go; when nine
// of the ten have answered, the gate is opened. The verdict is the counts and the final database state only, never which request
// wins. The pool is sized for the case and warmed first. The runner retry is 0 and a request that ends in a status the table does
// not allow (a 500 or a 503: a deadlock, a lock timeout, an unavailable store) is a failure of the case. TST-CON-003: the Provider
// call count is asserted, not "not applicable". Needs TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (does not skip) without
// them. Synthetic data only. Written before the route and the service exist: until PR-L1-3c C4 every case fails (modules missing).
import { readFile } from "node:fs/promises";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { errorOf } from "../harness/api/checkout-continuation-rig.ts";
import { dbCheckoutApp, ownerOf } from "../harness/db/checkout-api.ts";
import {
  checkoutState,
  readAttempts,
  readBindings,
  readOrder,
  recordsOf,
  seedPreparedOrder,
} from "../harness/db/checkout-attempt-fixtures.ts";
import { runtimePool, warmPool } from "../harness/db/entry-purchase-fixtures.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

// A case seeds, races and observes every table: well above the 5 s default on a loaded runner.
vi.setConfig({ testTimeout: 60000 });

let admin: Client;
let ca: string;
let seedPool: Pool;

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  await installSyntheticDirectory(admin);
  ca = await readFile(caPath as string, "utf8");
  seedPool = runtimePool(url as string, ca, 2);
});
afterAll(async () => {
  await seedPool?.end();
  await admin?.end();
});

const first = <T>(list: readonly T[], index = 0): T => {
  const value = list[index];
  if (value === undefined) throw new Error("fixture missing");
  return value;
};

/** A gate for the first create at the Provider: `entered` resolves when it arrives, `open()` lets it go on. */
function createGate() {
  let open!: () => void;
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => {
    open = resolve;
  });
  const arrived = new Promise<void>((resolve) => {
    entered = resolve;
  });
  return {
    arrived,
    open,
    /** The `sleep` of a `latency` fault: reports the arrival, then waits for the gate. */
    sleep: async () => {
      entered();
      await waiting;
    },
  };
}

/** Resolves when `count` of the promises have settled (whatever their outcome). */
function untilSettled(promises: Promise<unknown>[], count: number): Promise<void> {
  return new Promise((resolve) => {
    let done = 0;
    const tick = () => {
      done += 1;
      if (done >= count) resolve();
    };
    for (const promise of promises) promise.then(tick, tick);
  });
}

describe("TC-CON-CHECKOUT-001 parallel API-CHK-001 requests converge on one Provider create, one Attempt and one active Binding (SPEC-170 §62, TST-CON-001, PAY-CHK-011, PAY-CHK-008, REL-PAY-013, DB-PAY-003)", () => {
  it("TC-CON-CHECKOUT-001 ten requests (five with one key, five with five other keys) on one PREPARED Order: exactly one is 200, the other nine are 424; one create request, one Session, one Attempt (SUCCEEDED), one active Binding, Order AWAITING_PAYMENT; no 500 or 503 (no deadlock)", async () => {
    const order = await seedPreparedOrder(admin, seedPool);
    const who = await ownerOf(admin, order.profile);
    const pool = runtimePool(url as string, ca, 14);
    try {
      await warmPool(pool, 14);
      const app = await dbCheckoutApp({ pool, who });
      const gate = createGate();
      app.double.inject({ point: "latency", ms: 0, sleep: gate.sleep });
      const keys = [
        ...Array.from({ length: 5 }, () => "synthetic-key-shared-0001"),
        ...Array.from({ length: 5 }, (_, index) => `synthetic-key-distinct-${index}-xx`),
      ];
      const requests = keys.map((key) => app.post(order.orderRef, { "Idempotency-Key": key }));
      await gate.arrived;
      await untilSettled(requests, 9);
      // Nobody but the held request has reached the Provider, and nothing has been bound yet.
      expect(app.double.requests).toHaveLength(0);
      expect(await readBindings(admin, order.orderId)).toEqual([]);
      gate.open();
      const responses = await Promise.all(requests);
      const statuses = responses.map((response) => response.status).sort();
      expect(statuses).toEqual([200, 424, 424, 424, 424, 424, 424, 424, 424, 424]);
      for (const response of responses.filter((candidate) => candidate.status === 424))
        expect((await errorOf(response)).code).toBe("STRIPE_TEMPORARY_FAILURE");

      expect(app.double.requests).toHaveLength(1);
      expect(app.double.sessionsCreated).toBe(1);
      const attempts = await readAttempts(admin, order.orderId);
      expect(attempts).toHaveLength(1);
      expect(first(attempts).result).toBe("SUCCEEDED");
      expect(first(app.double.requests).idempotencyKey).toBe(first(attempts).key);
      const bindings = await readBindings(admin, order.orderId);
      expect(bindings.filter((binding) => binding.active)).toHaveLength(1);
      expect(bindings).toHaveLength(1);
      expect((await readOrder(admin, order.orderRef)).state).toBe("AWAITING_PAYMENT");
      // Only the request that started the Attempt wrote its record.
      expect(await recordsOf(admin, who.id)).toHaveLength(1);
    } finally {
      await pool.end();
    }
  });

  it("TC-CON-CHECKOUT-001 a purchase start's activate() racing five API-CHK-001 requests on the same PREPARED Order: one of the six obtains the Checkout, the others are 424 / STRIPE_TEMPORARY_FAILURE, and there is still one create, one Attempt and one active Binding", async () => {
    const order = await seedPreparedOrder(admin, seedPool);
    const who = await ownerOf(admin, order.profile);
    const pool = runtimePool(url as string, ca, 10);
    try {
      await warmPool(pool, 10);
      const app = await dbCheckoutApp({ pool, who });
      const gate = createGate();
      app.double.inject({ point: "latency", ms: 0, sleep: gate.sleep });
      const activations = [
        app.service.activate({ orderRef: order.orderRef, principalProfileRef: order.profile.ref }),
      ];
      const requests = Array.from({ length: 5 }, (_, index) =>
        app.post(order.orderRef, { "Idempotency-Key": `synthetic-key-distinct-${index}-xx` }),
      );
      const all: Promise<unknown>[] = [...activations, ...requests];
      await gate.arrived;
      await untilSettled(all, 5);
      gate.open();
      const [activation, ...responses] = await Promise.all([...activations, ...requests]);
      const outcomes = [
        (activation as { kind: string }).kind === "active"
          ? "won"
          : (activation as { code?: string }).code,
        ...(responses as Response[]).map((response) =>
          response.status === 200 ? "won" : String(response.status),
        ),
      ];
      expect(outcomes.filter((outcome) => outcome === "won")).toHaveLength(1);
      for (const outcome of outcomes.filter((candidate) => candidate !== "won"))
        expect(["424", "STRIPE_TEMPORARY_FAILURE"]).toContain(outcome);

      expect(app.double.requests).toHaveLength(1);
      expect(app.double.sessionsCreated).toBe(1);
      const state = await checkoutState(admin, order);
      expect(state.order.state).toBe("AWAITING_PAYMENT");
      expect(state.attempts).toHaveLength(1);
      expect(first(state.attempts).result).toBe("SUCCEEDED");
      expect(state.bindings.filter((binding) => binding.active)).toHaveLength(1);
    } finally {
      await pool.end();
    }
  });
});
