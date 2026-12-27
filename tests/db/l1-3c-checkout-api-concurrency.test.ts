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
import { createCheckoutAttemptRepository } from "../../packages/db/src/index.ts";
import { bodyText, errorOf, KEY } from "../harness/api/checkout-continuation-rig.ts";
import { dbCheckoutApp, ownerOf } from "../harness/db/checkout-api.ts";
import {
  checkoutState,
  forceAttempt,
  pinAttemptStart,
  readAttempts,
  readBindings,
  readOrder,
  recordRowsOf,
  recordsOf,
  seedPreparedOrder,
  startAttempt,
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

describe("TC-PAY-CHK-003-309 a Session ID that another Order commits while bind waits on the unique index: 500, never retried, nothing bound (PAY-CHK-003, DB-PAY-002, REL-DB-002, SPEC-110 section 29 branch 5, SPEC-170 section 32 (5))", () => {
  it.each([
    ["", false],
    [
      " [a continuation made the Attempt UNKNOWN while the request was held: it is still UNKNOWN after the rollback, with nothing written]",
      true,
    ],
  ] as const)(
    "TC-PAY-CHK-003-309 500 INTERNAL_ERROR (retryable false, details null) without a URL; this Order has no Binding and stays PREPARED; the Attempt is PENDING (or UNKNOWN if the result was recorded); the other Order keeps its Binding; one bind, one create, one CONSISTENCY_FAILURE, the records unchanged; the same key again is 424%s",
    async (_name, convertedFirst) => {
      const other = await seedPreparedOrder(admin, seedPool);
      const otherStart = await startAttempt(createCheckoutAttemptRepository(seedPool), other);
      const otherAttemptId = first(
        (await readAttempts(admin, other.orderId)).filter((a) => a.ref === otherStart.attemptRef),
      ).id;
      const order = await seedPreparedOrder(admin, seedPool);
      const who = await ownerOf(admin, order.profile);
      const pool = runtimePool(url as string, ca, 4);
      const holder = new Client({ connectionString: url });
      await holder.connect();
      try {
        await warmPool(pool, 2);
        const reached: { resolve?: () => void } = {};
        const arrived = new Promise<void>((resolve) => {
          reached.resolve = resolve;
        });
        const seenState: { value?: Awaited<ReturnType<typeof checkoutState>> } = {};
        const app = await dbCheckoutApp({
          pool,
          who,
          hooks: {
            beforeBind: async (input) => {
              if (convertedFirst) {
                // Older than 60 seconds for the continuation only; the expiry that was sent derives from the real start.
                const attempt = first(await readAttempts(admin, order.orderId));
                await forceAttempt(admin, attempt.ref, { startedSecondsAgo: 90 });
                const continued = await app.post(order.orderRef, {
                  "Idempotency-Key": "synthetic-key-other-0001",
                });
                expect(continued.status).toBe(424);
                await pinAttemptStart(admin, attempt.ref, attempt.startedAt as string);
              }
              seenState.value = await checkoutState(admin, order);
              // The other Order's Binding with the same Session ID is inserted and left uncommitted: bind's own read sees nothing,
              // and its INSERT waits on the unique index.
              await holder.query("BEGIN");
              await holder.query(
                `INSERT INTO app.payment_bindings(order_id, checkout_attempt_id, stripe_checkout_session_id,
                                                checkout_session_created_at, amount_total, currency)
               VALUES ($1::bigint, $2::bigint, $3, to_timestamp($4::double precision), $5::bigint, $6)`,
                [
                  other.orderId,
                  otherAttemptId,
                  input.session.sessionId,
                  input.session.createdAt,
                  other.total,
                  other.currency,
                ],
              );
              reached.resolve?.();
            },
          },
        });
        const pending = app.post(order.orderRef, { "Idempotency-Key": KEY });
        await arrived;
        const rows = await recordRowsOf(admin, who.id);
        let observed = false;
        for (let i = 0; i < 200; i++) {
          const waiting = await admin.query(
            `SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE usename = 'app_api_runtime' AND datname = current_database() AND wait_event_type = 'Lock'`,
          );
          if (waiting.rows[0].n >= 1) {
            observed = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        // bind's INSERT must be seen waiting on the unique index before the other transaction commits (F-10).
        expect(observed).toBe(true);
        await holder.query("COMMIT");
        const res = await pending;
        expect(res.status).toBe(500);
        const error = await errorOf(res);
        expect(error.code).toBe("INTERNAL_ERROR");
        expect(error.retryable).toBe(false);
        expect(error.details).toBeNull();
        const text = await bodyText(res);
        expect(text).not.toContain('"url"');
        expect(await readBindings(admin, order.orderId)).toEqual([]);
        expect((await readOrder(admin, order.orderRef)).state).toBe("PREPARED");
        const attempts = await readAttempts(admin, order.orderId);
        expect(attempts).toHaveLength(1);
        expect(["PENDING", "UNKNOWN"]).toContain(first(attempts).result);
        if (convertedFirst) {
          expect(first(attempts).result).toBe("UNKNOWN");
          expect(await checkoutState(admin, order)).toEqual(seenState.value);
        }
        if (app.seen.record === 0 && !convertedFirst)
          expect(first(attempts).result).toBe("PENDING");
        expect(await readBindings(admin, other.orderId)).toHaveLength(1);
        expect(app.seen.bind).toBe(1);
        expect(app.double.requests).toHaveLength(1);
        expect(
          app.records.filter((record) => record.failure_class === "CONSISTENCY_FAILURE"),
        ).toHaveLength(1);
        expect(await recordRowsOf(admin, who.id)).toEqual(rows);
        const again = await app.post(order.orderRef, { "Idempotency-Key": KEY });
        expect(again.status).toBe(424);
        expect(app.double.requests).toHaveLength(1);
      } finally {
        await holder.query("ROLLBACK").catch(() => undefined);
        await holder.end();
        await pool.end();
      }
    },
  );
});
