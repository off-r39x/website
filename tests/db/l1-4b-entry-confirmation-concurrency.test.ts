// PR-L1-4b C1 (G10 concurrency, real PostgreSQL 17): parallel confirmEntryPurchase() confirms an Order once, issues one
// set of Tickets, moves each counter once, keeps one Consistency Review Case per incident, and treats a unique violation
// on the Payment Binding as a consistency failure that is rolled back and not retried (SPEC-070 PAY-CFM-001 /
// PAY-CFM-005, PAY-WHK-008 / 009, SPEC-100 DB-PAY-008, section 47, SPEC-150 REL-PAY-017, REL-REC-021, REL-DB-002,
// SPEC-170 TST-CON-001..003). Plan: ref/planning/20261226-l1-4b-confirm-entry-purchase.md sections 3.9 and 4.
//
// The race window is made by a barrier, not by a sleep: a setup session holds a row lock (or an advisory lock that a
// trigger waits on), the calls start together, and the test waits until PostgreSQL itself reports the expected number of
// backends blocked (pg_stat_activity wait_event_type = 'Lock') before it releases. The verdict is counts and the final
// database state, never which request wins. Needs TEST_DATABASE_URL and TEST_DATABASE_CA and fails (it does not skip)
// without them. Synthetic data only. Written before the implementation (C1): the types of the function are not imported.
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { LogEvent } from "@off-r39x/observability";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as db from "../../packages/db/src/index.ts";
import { observeDatabase } from "../../packages/db/src/observability.ts";
import {
  type ConfirmationFault,
  type ConfirmationOrder,
  type ConfirmationWorld,
  type ConfirmInputLike,
  confirmationCaseKey,
  confirmInput,
  installBindingUpdateHook,
  observeConfirmation,
  roomyOffering,
  runtimePool,
  type Settled,
  seedConfirmationOrder,
  seedReceipt,
  setOfferingHeld,
  settle,
  syntheticPayment,
  untilBlocked,
  warmPool,
} from "../harness/db/entry-confirmation-fixtures.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { seedEvent } from "../harness/db/order-release-fixtures.ts";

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

type ResultLike = {
  status: string;
  orderRef?: string;
  caseRef?: string;
  condition?: string;
  ticketCount?: number;
};
type RepositoryLike = { confirmEntryPurchase(input: ConfirmInputLike): Promise<ResultLike> };
const confirm = (input: ConfirmInputLike, pool: Pool): Promise<ResultLike> =>
  (db as unknown as { createEntryConfirmationRepository: (on: Pool) => RepositoryLike })
    .createEntryConfirmationRepository(pool)
    .confirmEntryPurchase(input);

const P = <T>(list: readonly T[], index: number): T => {
  const value = list[index];
  if (value === undefined) throw new Error("fixture missing");
  return value;
};

/** Every call settled with a result (no throw, no `unavailable`: TST-CON-002, never a 500). */
function valuesOf(outcomes: readonly Settled<ResultLike>[]): ResultLike[] {
  expect(outcomes.filter((outcome) => outcome.settled === "error")).toEqual([]);
  const values = outcomes.map((outcome) => (outcome as { value: ResultLike }).value);
  expect(values.filter((value) => value.status === "unavailable")).toEqual([]);
  return values;
}

/**
 * Starts the calls while a setup session holds `holder`, waits until `blocked` runtime backends wait on a lock, then
 * releases it. `beforeRelease` runs while they wait.
 */
async function race(
  inputs: readonly ConfirmInputLike[],
  holder: { sql: string; values: unknown[] },
  options: { blocked?: number; beforeRelease?: () => Promise<void> } = {},
): Promise<{ values: ResultLike[]; events: LogEvent[] }> {
  const events: LogEvent[] = [];
  const pool = runtimePool(url as string, ca, inputs.length);
  observeDatabase(pool, { log: (event) => events.push(event) });
  const setup = new Client({ connectionString: url });
  await setup.connect();
  try {
    await warmPool(pool, inputs.length);
    await setup.query("BEGIN");
    await setup.query(holder.sql, holder.values);
    const calls = inputs.map((input) => settle(confirm(input, pool)));
    try {
      await untilBlocked(admin, options.blocked ?? inputs.length);
      await options.beforeRelease?.();
    } finally {
      await setup.query("COMMIT");
    }
    return { values: valuesOf(await Promise.all(calls)), events };
  } finally {
    await setup.end();
    await pool.end();
  }
}

const lockOrders = (ids: readonly string[]) => ({
  sql: "SELECT id FROM app.orders WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE",
  values: [ids],
});

/** Exactly one confirmation: Tickets equal the quantities, one request, counters moved once, Allocations COMMITTED. */
function expectConfirmedOnce(order: ConfirmationOrder, after: ConfirmationWorld): void {
  const quantity = order.entry.reduce((sum, line) => sum + line.quantity, 0);
  expect(P(after.orders, 0).state).toBe("CONFIRMED");
  expect(after.tickets).toHaveLength(quantity);
  expect(after.notifications).toHaveLength(1);
  expect(after.cases).toEqual([]);
  expect(after.allocations.every((row) => row.state === "COMMITTED")).toBe(true);
  for (const line of order.entry) {
    const offering = after.offerings.find((row) => row.id === line.offering.id);
    expect(offering).toMatchObject({ held: 0, committed: line.quantity });
  }
}

describe("TC-INV-010-02-001 DUPLICATE_WEBHOOK_ONE_CONFIRMATION the same Event delivered ten times in parallel confirms once (INV-010-02, PAY-WHK-008, DB-PAY-005, TST-CON-001, TST-CON-002)", () => {
  it("TC-INV-010-02-001 N=10 with one Receipt version: one confirmed, the others receipt_superseded or already_confirmed; Tickets = quantity, one request, Receipt PROCESSED", async () => {
    const order = await seedConfirmationOrder(admin, { quantities: [2, 1] });
    const receipt = await seedReceipt(admin, order.sessionId);
    const input = confirmInput(order, { receipt });
    const { values } = await race(Array(10).fill(input), lockOrders([order.id]));
    const statuses = values.map((value) => value.status);
    expect(statuses.filter((status) => status === "confirmed")).toHaveLength(1);
    expect(
      statuses.filter(
        (status) => status === "receipt_superseded" || status === "already_confirmed",
      ),
    ).toHaveLength(9);
    const after = await observeConfirmation(admin, [order]);
    expectConfirmedOnce(order, after);
    expect(after.receipts.map((row) => row.state)).toEqual(["PROCESSED"]);
  }, 60000);
});

describe("TC-INV-010-02-002 PARALLEL_CONFIRMATION_ONE_WINNER different Events for the same Session in parallel: one Business Cause, one confirmation (INV-010-02, PAY-WHK-009, TST-CON-001, TST-CON-003)", () => {
  for (const count of [2, 8])
    it(`TC-INV-010-02-002 N=${count}: one confirmed, ${count - 1} already_confirmed, every Receipt PROCESSED`, async () => {
      const order = await seedConfirmationOrder(admin, { quantities: [2] });
      const payment = syntheticPayment();
      const inputs: ConfirmInputLike[] = [];
      for (let i = 0; i < count; i += 1)
        inputs.push(
          confirmInput(order, { payment, receipt: await seedReceipt(admin, order.sessionId) }),
        );
      const { values } = await race(inputs, lockOrders([order.id]));
      expect(values.map((value) => value.status).sort()).toEqual(
        ["confirmed", ...Array(count - 1).fill("already_confirmed")].sort(),
      );
      const after = await observeConfirmation(admin, [order]);
      expectConfirmedOnce(order, after);
      expect(after.receipts.map((row) => row.state)).toEqual(Array(count).fill("PROCESSED"));
    }, 60000);
});

describe("TC-CON-ORDER-CFM-001 confirmations of one Order without a Receipt (reconciliation, recovery) confirm it once (PAY-CFM-001, PAY-CFM-005, TST-CON-001)", () => {
  it("TC-CON-ORDER-CFM-001 N=8: one confirmed, seven already_confirmed, one set of Tickets", async () => {
    const order = await seedConfirmationOrder(admin, { quantities: [3] });
    const input = confirmInput(order);
    const { values } = await race(Array(8).fill(input), lockOrders([order.id]));
    expect(values.map((value) => value.status).sort()).toEqual(
      ["confirmed", ...Array(7).fill("already_confirmed")].sort(),
    );
    expectConfirmedOnce(order, await observeConfirmation(admin, [order]));
  }, 60000);
});

describe("TC-CON-ORDER-CFM-002 eight Orders that share two Offerings are confirmed together: each counter moves exactly once, Offerings are locked in ID order, no deadlock (SPEC-100 section 47, DB-ENT-002, TST-CON-003)", () => {
  it("TC-CON-ORDER-CFM-002 while they wait for the first Offering the second is free; all confirmed, held 0, committed = the sum", async () => {
    const eventId = await seedEvent(admin);
    const first = await roomyOffering(admin, eventId, 3000, "first");
    const second = await roomyOffering(admin, eventId, 2000, "second");
    const orders: ConfirmationOrder[] = [];
    for (let i = 0; i < 8; i += 1) {
      const lines = [
        { offering: first, quantity: 1 + (i % 2) },
        { offering: second, quantity: 1 },
      ];
      orders.push(
        await seedConfirmationOrder(admin, {
          eventId,
          // Half of the Orders list the higher ID first: the lock order must not follow the Item order.
          entry: i % 2 === 0 ? lines : [...lines].reverse(),
        }),
      );
    }
    const { values, events } = await race(
      orders.map((order) => confirmInput(order)),
      {
        sql: "SELECT id FROM app.entry_ticket_offerings WHERE id = $1::bigint FOR UPDATE",
        values: [first.id],
      },
      {
        beforeRelease: async () => {
          await admin.query(
            "SELECT id FROM app.entry_ticket_offerings WHERE id = $1::bigint FOR UPDATE NOWAIT",
            [second.id],
          );
        },
      },
    );
    expect(values.map((value) => value.status)).toEqual(Array(8).fill("confirmed"));
    expect(events.filter((event) => event.sqlstate === "40P01")).toEqual([]);
    const after = await observeConfirmation(admin, orders);
    expect(after.tickets).toHaveLength(20);
    const counters = Object.fromEntries(
      after.offerings.map((row) => [row.id as string, [row.held, row.committed]]),
    );
    expect(counters).toEqual({ [first.id]: [0, 12], [second.id]: [0, 8] });
  }, 60000);
});

describe("TC-REL-REC-021-002 parallel retries of one unconfirmable payment keep one Case and lose no Receipt record (REL-PAY-017, REL-REC-021, DB-XFN-002, TST-CON-001)", () => {
  async function shortOrder(): Promise<ConfirmationOrder> {
    const order = await seedConfirmationOrder(admin, { quantities: [2] });
    await setOfferingHeld(admin, P(order.entry, 0).offering.id, 1);
    return order;
  }

  for (const count of [2, 8])
    it(`TC-REL-REC-021-002 N=${count} different Events: all review_required naming one Case, one Case row, every Receipt REVIEW_REQUIRED`, async () => {
      const order = await shortOrder();
      const inputs: ConfirmInputLike[] = [];
      for (let i = 0; i < count; i += 1)
        inputs.push(confirmInput(order, { receipt: await seedReceipt(admin, order.sessionId) }));
      const { values } = await race(inputs, lockOrders([order.id]));
      expect(values.map((value) => value.status)).toEqual(Array(count).fill("review_required"));
      expect(new Set(values.map((value) => value.caseRef)).size).toBe(1);
      const after = await observeConfirmation(admin, [order]);
      expect(after.cases).toHaveLength(1);
      expect(P(after.cases, 0)).toMatchObject({
        ref: values[0]?.caseRef,
        dedupe_key: confirmationCaseKey(order.ref, 1),
        details: { condition: "OFFERING_COUNTER_INSUFFICIENT" },
      });
      expect(after.receipts.map((row) => row.state)).toEqual(Array(count).fill("REVIEW_REQUIRED"));
      expect(after.tickets).toEqual([]);
    }, 60000);

  it("TC-REL-REC-021-002 N=4 with the same Receipt version: one review_required, three receipt_superseded, one Case", async () => {
    const order = await shortOrder();
    const input = confirmInput(order, { receipt: await seedReceipt(admin, order.sessionId) });
    const { values } = await race(Array(4).fill(input), lockOrders([order.id]));
    expect(values.map((value) => value.status).sort()).toEqual(
      ["review_required", ...Array(3).fill("receipt_superseded")].sort(),
    );
    const after = await observeConfirmation(admin, [order]);
    expect(after.cases).toHaveLength(1);
    expect(after.receipts.map((row) => row.state)).toEqual(["REVIEW_REQUIRED"]);
  }, 60000);
});

// ---- 23505 (plan section 3.9 (1)) -------------------------------------------------------------------

/**
 * The call passes the read of section 3.4 row 6, then its UPDATE of the Binding waits on the test's advisory lock. Another
 * session commits the same identifier on another Binding, and the lock is released: the UPDATE raises 23505.
 */
async function referenceRace(
  column: "stripe_payment_intent_id" | "stripe_charge_id",
): Promise<void> {
  const order = await seedConfirmationOrder(admin, { quantities: [2] });
  const other = await seedConfirmationOrder(admin);
  const payment = syntheticPayment();
  const value = column === "stripe_payment_intent_id" ? payment.paymentIntentId : payment.chargeId;
  const input = confirmInput(order, {
    payment,
    receipt: await seedReceipt(admin, order.sessionId),
  });
  const before = await observeConfirmation(admin, [order]);
  const lockKey = Number(order.bindingId) + 4_100_000;
  const events: LogEvent[] = [];
  const pool = runtimePool(url as string, ca, 1);
  observeDatabase(pool, { log: (event) => events.push(event) });
  const holder = new Client({ connectionString: url });
  await holder.connect();
  let hook: ConfirmationFault | undefined;
  try {
    hook = await installBindingUpdateHook(admin, order.bindingId, column, lockKey);
    await warmPool(pool, 1);
    await holder.query("BEGIN");
    await holder.query("SELECT pg_advisory_xact_lock($1::bigint)", [lockKey]);
    const call = settle(confirm(input, pool));
    try {
      await untilBlocked(admin, 1);
      await admin.query(`UPDATE app.payment_bindings SET ${column} = $2 WHERE id = $1::bigint`, [
        other.bindingId,
        value,
      ]);
    } finally {
      await holder.query("COMMIT");
    }
    expect(valuesOf([await call])).toEqual([{ status: "payment_reference_race" }]);
    expect(await hook.fired(), "the UPDATE ran once: a unique violation is not retried").toBe(1);
    expect(events.filter((event) => event.event_name === "db.transaction.retry_scheduled")).toEqual(
      [],
    );
    // The driver's 23505 leaves the transaction as it is (plan v2.1, F-6): logged once as a constraint loser with its
    // SQLSTATE, never as a temporary failure, and no retry budget is spent (REL-DB-002).
    const failures = events.filter(
      (event) =>
        (event as { query_name?: string }).query_name === "orders.confirm_entry_purchase" &&
        (event as { sqlstate?: string }).sqlstate !== undefined,
    );
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      event_name: "db.constraint_loser.completed",
      sqlstate: "23505",
      failure_class: "CONFLICT_LOSER",
    });
    expect(
      events.filter(
        (event) => (event as { failure_class?: string }).failure_class === "TEMPORARY_FAILURE",
      ),
    ).toEqual([]);
    expect(events.filter((event) => event.event_name === "reliability.retry.exhausted")).toEqual(
      [],
    );
    expect(
      await observeConfirmation(admin, [order]),
      "Order, Allocations, counters, Tickets, request, Binding, Case and Receipt are as before",
    ).toEqual(before);
  } finally {
    await hook?.remove();
    await holder.end();
    await pool.end();
  }
  // The next attempt sees the duplicate in the read and records the Review.
  const again = runtimePool(url as string, ca, 1);
  try {
    expect(await confirm(input, again)).toMatchObject({
      status: "review_required",
      condition: "PAYMENT_REFERENCE_CONFLICT",
    });
  } finally {
    await again.end();
  }
  const after = await observeConfirmation(admin, [order]);
  expect(after.cases).toHaveLength(1);
  expect(P(after.cases, 0)).toMatchObject({
    details: { condition: "PAYMENT_REFERENCE_CONFLICT" },
    payment_binding_id: order.bindingId,
  });
  expect(after.receipts.map((row) => row.state)).toEqual(["REVIEW_REQUIRED"]);
  expect(after.tickets).toEqual([]);
}

describe("TC-DB-PAY-008-001 a unique violation on the Payment Binding between the read and the UPDATE rolls the whole transaction back, opens no Case and is not retried (DB-PAY-008, DB-PAY-002, REL-PAY-017, REL-DB-002)", () => {
  it("TC-DB-PAY-008-001 PaymentIntent ID: payment_reference_race, nothing remains, the next call is PAYMENT_REFERENCE_CONFLICT", async () => {
    await referenceRace("stripe_payment_intent_id");
  }, 30000);

  it("TC-DB-PAY-008-001 Charge ID: the same", async () => {
    await referenceRace("stripe_charge_id");
  }, 30000);
});

// ---- 23505 on the caller's transaction (plan v2.1, section 3.2: API-ADM-REC-004) -------------------------------------

describe("TC-DB-PAY-008-002 on the caller's own transaction, a unique violation of the Binding correlation leaves as the driver's 23505, told apart by isPaymentReferenceRace, and the caller's rollback leaves nothing, its own earlier statement included (REL-PAY-017, DB-PAY-008, REL-DB-002)", () => {
  it("TC-DB-PAY-008-002 a statement of the caller first, then the confirmation: the 23505 is thrown, and after ROLLBACK neither that row nor any confirmation write remains", async () => {
    const order = await seedConfirmationOrder(admin, { quantities: [2] });
    const other = await seedConfirmationOrder(admin);
    const payment = syntheticPayment();
    const input = confirmInput(order, { payment, receipt: null });
    const before = await observeConfirmation(admin, [order]);
    const lockKey = Number(order.bindingId) + 4_200_000;
    const pool = runtimePool(url as string, ca, 1);
    const holder = new Client({ connectionString: url });
    await holder.connect();
    let hook: ConfirmationFault | undefined;
    const eventId = `evt_test_${randomUUID().replaceAll("-", "")}`;
    try {
      hook = await installBindingUpdateHook(
        admin,
        order.bindingId,
        "stripe_payment_intent_id",
        lockKey,
      );
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        // The caller's own statement before the confirmation (as API-ADM-REC-004 inserts its Transport Idempotency record).
        await client.query(
          `INSERT INTO app.webhook_receipts(stripe_event_id, event_type, stripe_object_id, livemode, processing_state,
                                            payload_sha256, canonical_snapshot)
           VALUES ($1, 'checkout.session.completed', $2, false, 'RECEIVED', $3, $4::jsonb)`,
          [
            eventId,
            order.sessionId,
            createHash("sha256").update(eventId).digest(),
            JSON.stringify({ event_id: eventId }),
          ],
        );
        await holder.query("BEGIN");
        await holder.query("SELECT pg_advisory_xact_lock($1::bigint)", [lockKey]);
        // The rejection itself is kept (settle() keeps only its message), so the driver's error can be checked.
        const call = db.confirmEntryPurchaseOnTransaction(client, input as never).then(
          (value): { value: unknown } => ({ value }),
          (error: unknown): { error: unknown } => ({ error }),
        );
        try {
          await untilBlocked(admin, 1);
          await admin.query(
            "UPDATE app.payment_bindings SET stripe_payment_intent_id = $2 WHERE id = $1::bigint",
            [other.bindingId, payment.paymentIntentId],
          );
        } finally {
          await holder.query("COMMIT");
        }
        const outcome = await call;
        expect(outcome).toHaveProperty("error");
        const error = (outcome as { error: unknown }).error;
        expect(error).toMatchObject({ code: "23505" });
        expect(db.isPaymentReferenceRace(error)).toBe(true);
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }
      expect(await hook.fired()).toBe(1);
      expect(
        (
          await admin.query(
            "SELECT count(*)::int AS n FROM app.webhook_receipts WHERE stripe_event_id = $1",
            [eventId],
          )
        ).rows[0].n,
        "the caller's own row is rolled back too",
      ).toBe(0);
      expect(
        await observeConfirmation(admin, [order]),
        "Order, Allocations, counters, Tickets, request, Binding, Case and Receipt are as before",
      ).toEqual(before);
    } finally {
      await hook?.remove();
      await holder.end();
      await pool.end();
    }
  }, 30000);
});
