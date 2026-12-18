// UCR-030-006 C6 (TC-BR-SAL-011-003, G3 DB, real PostgreSQL 17; SPEC-070 section 8 line 163, PAY-ORD-007, BR-SAL-011): the
// conversion of a stored Order into the provider input does not refuse an amount BR-SAL-011 allows and does not change it.
// prepareCheckoutAttempt() reads unit_amount (bigint, as text), converts it to a Number and checks it is a safe integer;
// the Order total is compared with the sum of the line totals as text. The boundary values are: a unit price of exactly
// 99,999,999, an Order whose lines sum to exactly 99,999,999 (two lines, or one line of 33,333,333 x 3), and a unit price
// of 0 at the largest quantity 2,147,483,647 (Order total 0, outside UCR-030-006 for the Order itself: this case only shows
// what the conversion does with it). Each snapshot is then given to the production Stripe Checkout Session creator on the
// simulator double (the same double as TC-BR-SAL-011-002): SUCCEEDED, one call, and the unit_amount and quantity sent are the
// stored values (the conversion-to-Adapter link). Every boundary Order is created by the real purchase repository from sale
// settings of the boundary price and a purchase of the boundary quantity, so its lines and its HELD Allocations are written
// together and each Allocation.quantity equals its Item.quantity (SPEC-100 DB-TXN-005; nothing is rewritten afterwards,
// PR #159 review). Needs TEST_DATABASE_URL and TEST_DATABASE_CA and fails without them. Synthetic data only.
import { readFile } from "node:fs/promises";
import type { CheckoutSessionRequest } from "@off-r39x/application";
import { Client, type Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createCheckoutAttemptRepository } from "../../packages/db/src/index.ts";
import {
  type PreparedOptions,
  type PreparedOrder,
  seedPreparedOrder,
  startAttempt,
} from "../harness/db/checkout-attempt-fixtures.ts";
import { runtimePool } from "../harness/db/entry-purchase-fixtures.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import {
  CANCEL_URL,
  createHarness,
  run,
  SUCCESS_URL,
} from "../harness/providers/stripe-checkout-support.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

let admin: Client;
let pool: Pool;

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  await installSyntheticDirectory(admin);
  pool = runtimePool(url as string, await readFile(caPath as string, "utf8"), 2);
});
afterAll(async () => {
  await pool?.end();
  await admin?.end();
});

// The Stripe double runs under fake timers only while the Adapter runs; the database calls use the real clock.
beforeEach(() => {
  vi.useRealTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

type Stored = { unitAmount: number; quantity: number };

const INT_MAX = 2_147_483_647;

/** Each Order Item's quantity beside the quantity of its own Allocation (Entry or Goods), in line order. */
async function itemsAndAllocations(
  order: PreparedOrder,
): Promise<{ item: number; allocation: number | null }[]> {
  return (
    await admin.query(
      `SELECT oi.quantity AS item, coalesce(ea.quantity, ga.quantity) AS allocation
         FROM app.order_items oi
         LEFT JOIN app.entry_sales_allocations ea ON ea.order_item_id = oi.id
         LEFT JOIN app.goods_sales_allocations ga ON ga.goods_order_item_id = oi.id
        WHERE oi.order_id = $1::bigint ORDER BY oi.line_no`,
      [order.orderId],
    )
  ).rows as { item: number; allocation: number | null }[];
}

const cases: {
  label: string;
  options: PreparedOptions;
  stored: Stored[];
  total: bigint;
}[] = [
  {
    label: "a unit price of exactly 99,999,999 x 1 (Order total 99,999,999)",
    options: { kind: "entry", unitAmount: 99_999_999, quantity: 1 },
    stored: [{ unitAmount: 99_999_999, quantity: 1 }],
    total: 99_999_999n,
  },
  {
    label: "two lines that sum to exactly 99,999,999 (50,000,000 x 1 and 49,999,999 x 1)",
    options: { kind: "mixed", unitAmount: 50_000_000, quantity: 1, goodsUnitAmount: 49_999_999 },
    stored: [
      { unitAmount: 50_000_000, quantity: 1 },
      { unitAmount: 49_999_999, quantity: 1 },
    ],
    total: 99_999_999n,
  },
  {
    label: "one line whose total is exactly 99,999,999 (33,333,333 x 3)",
    options: { kind: "entry", unitAmount: 33_333_333, quantity: 3 },
    stored: [{ unitAmount: 33_333_333, quantity: 3 }],
    total: 99_999_999n,
  },
  {
    label: "a unit price of 0 at the largest quantity 2,147,483,647 (Order total 0)",
    options: {
      kind: "entry",
      unitAmount: 0,
      quantity: INT_MAX,
      capacity: INT_MAX,
      purchaseLimit: INT_MAX,
    },
    stored: [{ unitAmount: 0, quantity: INT_MAX }],
    total: 0n,
  },
];

describe("TC-BR-SAL-011-003 the checkout attempt conversion keeps every amount BR-SAL-011 allows (SPEC-070 section 8, PAY-ORD-007, BR-SAL-011)", () => {
  for (const { label, options, stored, total } of cases) {
    it(`TC-BR-SAL-011-003 ${label}: prepare starts, the snapshot carries the stored values, and the Stripe Adapter sends them unchanged`, async () => {
      // The purchase repository writes the boundary lines, their Allocations and the Order total in one Transaction A.
      const order = await seedPreparedOrder(admin, pool, options);
      expect(
        order.lines.map((line) => ({ unitAmount: line.unitAmount, quantity: line.quantity })),
      ).toEqual(stored);
      expect(BigInt(order.total)).toBe(total);
      // DB-TXN-005: each Allocation.quantity equals its source Item.quantity.
      expect(await itemsAndAllocations(order)).toEqual(
        stored.map((line) => ({ item: line.quantity, allocation: line.quantity })),
      );

      const repository = createCheckoutAttemptRepository(pool);
      const start = await startAttempt(repository, order);
      expect(start.mode).toBe("created");

      // The provider input is the stored lines in line order, with the values unchanged and as safe integers.
      const lineItems = start.request.lineItems;
      expect(lineItems).toHaveLength(stored.length);
      stored.forEach((line, index) => {
        expect(lineItems[index]?.unitAmount).toBe(line.unitAmount);
        expect(lineItems[index]?.quantity).toBe(line.quantity);
        expect(Number.isSafeInteger(lineItems[index]?.unitAmount)).toBe(true);
      });
      expect(start.request.currency).toBe(order.currency);
      expect(start.request.orderRef).toBe(order.orderRef);
      // The stored values are what was read, not what was written in memory: re-read on a fresh statement.
      const reread = (
        await admin.query(
          `SELECT unit_amount::text AS u, quantity AS q, line_total_amount::text AS t
             FROM app.order_items WHERE order_id = $1::bigint ORDER BY line_no`,
          [order.orderId],
        )
      ).rows as { u: string; q: number; t: string }[];
      expect(reread.map((row) => [row.u, row.q])).toEqual(
        stored.map((line) => [String(line.unitAmount), line.quantity]),
      );
      expect(reread.reduce((sum, row) => sum + BigInt(row.t), 0n)).toBe(total);

      // The Attempt was written: the conversion did not refuse the Order.
      const attempts = (
        await admin.query(
          "SELECT creation_result AS result FROM app.checkout_attempts WHERE order_id = $1::bigint",
          [order.orderId],
        )
      ).rows as { result: string }[];
      expect(attempts).toEqual([{ result: "PENDING" }]);

      // The snapshot goes to the production Adapter on the Stripe double: SUCCEEDED, one call, the same amounts sent.
      vi.useFakeTimers({
        now: 0,
        toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
      });
      const harness = createHarness();
      const request = {
        ...start.request,
        successUrl: SUCCESS_URL,
        cancelUrl: CANCEL_URL,
      } as CheckoutSessionRequest;
      const { result } = await run(vi, harness, request);
      vi.useRealTimers();
      expect(result).toMatchObject({
        kind: "SUCCEEDED",
        invocations: 1,
        amountTotal: Number(total),
      });
      expect(harness.double.requests).toHaveLength(1);
      const form = harness.double.requests[0]?.form ?? {};
      stored.forEach((line, index) => {
        expect(form[`line_items[${index}][price_data][unit_amount]`]).toBe(String(line.unitAmount));
        expect(form[`line_items[${index}][quantity]`]).toBe(String(line.quantity));
      });
    });
  }
});
