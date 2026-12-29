// PR-L2-6a (G3 DB / G10 concurrency, real PostgreSQL 17): the counter UPDATEs of a purchase start and of a release move
// `updated_at` of `app.entry_ticket_offerings` and `app.goods_inventory` by the DB-TIM-004 expression
// `greatest(transaction_timestamp(), date_trunc('milliseconds', updated_at) + interval '1 millisecond')` (SPEC-100 §8.4
// DB-TIM-003 / DB-TIM-004, §67 Acceptance 41, UCR-100-007 requirement 1 and out of scope (1)). The value is stored to the
// microsecond and must be later than its previous value even when both are truncated to the millisecond, so a later
// `expected_updated_at` comparison (SPEC-110 §10) never matches a value read before another change. Plan:
// ref/planning/20261230-l2-6a-counter-updated-at.md section 4.
//
// The cases tell the expression apart from `transaction_timestamp()`: 007 and 008 start from an `updated_at` far in the
// future (the old statement would move it back to the transaction time), 009 sets it inside the purchase transaction's
// own millisecond while the purchase waits for the row lock (the old statement would keep that millisecond). The functions
// run as app_api_runtime over verified TLS; every row is created, and every result read back, on the administrator
// connection. Each case has its own Event, Offering or Goods, and Profile. Needs TEST_DATABASE_URL and TEST_DATABASE_CA
// and fails (it does not skip) without them. Synthetic data only.
import { readFile } from "node:fs/promises";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createEntryPurchaseRepository,
  createOrderReleaseRepository,
  type ReleaseOrderResourcesInput,
} from "../../packages/db/src/index.ts";
import {
  entryItem,
  purchaseInput,
  runtimePool,
  type Seeded,
  seedEvent,
  seedOffering,
  seedProfiles,
  settle,
  untilBlocked,
  warmPool,
} from "../harness/db/entry-purchase-fixtures.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { cartInput, goodsItem, seedGoods } from "../harness/db/goods-purchase-fixtures.ts";
import { customerCancel } from "../harness/db/order-release-fixtures.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

/** An `updated_at` later than any transaction time of the run, with microseconds below the millisecond. */
const FUTURE = "2099-01-01 00:00:00.123456+00";

let admin: Client;
let ca: string;
let pool: Pool;

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  await installSyntheticDirectory(admin);
  ca = await readFile(caPath as string, "utf8");
  pool = runtimePool(url as string, ca, 2);
});
afterAll(async () => {
  await pool?.end();
  await admin?.end();
});

const first = <T>(list: readonly T[]): T => {
  const value = list[0];
  if (value === undefined) throw new Error("fixture missing");
  return value;
};

/** A timestamptz literal as PostgreSQL renders it on this connection (the same rendering as `updated_at::text`). */
async function rendered(literal: string): Promise<string> {
  return (await admin.query("SELECT $1::timestamptz::text AS t", [literal])).rows[0].t as string;
}

type Counter = { held: number; updatedAt: string };

async function offeringCounter(id: string): Promise<Counter> {
  const row = (
    await admin.query(
      "SELECT held_quantity AS held, updated_at::text AS t FROM app.entry_ticket_offerings WHERE id = $1::bigint",
      [id],
    )
  ).rows[0];
  return { held: Number(row.held), updatedAt: row.t as string };
}

async function inventoryCounter(goodsId: string): Promise<Counter> {
  const row = (
    await admin.query(
      "SELECT held_quantity AS held, updated_at::text AS t FROM app.goods_inventory WHERE goods_id = $1::bigint",
      [goodsId],
    )
  ).rows[0];
  return { held: Number(row.held), updatedAt: row.t as string };
}

/** The Order's transaction times: created_at (the purchase) and terminal_at (the release). */
async function orderTimes(
  orderRef: string,
): Promise<{ createdAt: string; terminalAt: string | null }> {
  const row = (
    await admin.query(
      "SELECT created_at::text AS c, terminal_at::text AS t FROM app.orders WHERE public_ref = $1::uuid",
      [orderRef],
    )
  ).rows[0];
  return { createdAt: row.c as string, terminalAt: row.t as string | null };
}

/** true when `a` is strictly later than `b` (both timestamptz text). */
async function later(a: string, b: string): Promise<boolean> {
  return (await admin.query("SELECT $1::timestamptz > $2::timestamptz AS v", [a, b])).rows[0]
    .v as boolean;
}

async function release(orderRef: string, profile: Seeded): Promise<{ status: string }> {
  return (await createOrderReleaseRepository(pool).releaseOrderResources(
    customerCancel({ ref: orderRef, profile }) as unknown as ReleaseOrderResourcesInput,
  )) as { status: string };
}

describe("TC-DB-TIM-004-007 the Offering counter of a purchase start and of a release advances updated_at past its old millisecond (DB-TIM-004)", () => {
  it("TC-DB-TIM-004-007 an Offering updated at 2099-01-01 00:00:00.123456: the purchase writes .124 and the release writes .125", async () => {
    const eventId = await seedEvent(admin);
    const p = first(await seedProfiles(admin, 1));
    const o = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    await admin.query(
      "UPDATE app.entry_ticket_offerings SET updated_at = $2::timestamptz WHERE id = $1::bigint",
      [o.id, FUTURE],
    );

    const bought = await createEntryPurchaseRepository(pool).acquireEntryAllocationAndCreateOrder(
      purchaseInput(p.ref, [entryItem(o.ref, 2)]),
    );
    if (bought.status !== "created") throw new Error(`created expected, got ${bought.status}`);
    const afterPurchase = await offeringCounter(o.id);
    expect(afterPurchase.held).toBe(2);
    expect(
      afterPurchase.updatedAt,
      "greatest(the transaction's time, trunc_ms(old) + 1 ms), not the transaction's time",
    ).toBe(await rendered("2099-01-01 00:00:00.124+00"));
    const { createdAt } = await orderTimes(bought.order.orderRef);
    expect(await later(afterPurchase.updatedAt, createdAt)).toBe(true);

    expect(await release(bought.order.orderRef, p)).toMatchObject({ status: "released" });
    const afterRelease = await offeringCounter(o.id);
    expect(afterRelease.held).toBe(0);
    expect(afterRelease.updatedAt).toBe(await rendered("2099-01-01 00:00:00.125+00"));
    const { terminalAt } = await orderTimes(bought.order.orderRef);
    expect(terminalAt).not.toBeNull();
    expect(await later(afterRelease.updatedAt, terminalAt as string)).toBe(true);
  }, 30000);
});

describe("TC-DB-TIM-004-008 the Goods Inventory counter of a purchase start and of a release advances updated_at past its old millisecond (DB-TIM-004)", () => {
  it("TC-DB-TIM-004-008 an Inventory updated at 2099-01-01 00:00:00.123456: the Cart purchase writes .124, the release writes .125, the Goods row is unchanged", async () => {
    const eventId = await seedEvent(admin);
    const p = first(await seedProfiles(admin, 1));
    const g = await seedGoods(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    await admin.query(
      "UPDATE app.goods_inventory SET updated_at = $2::timestamptz WHERE goods_id = $1::bigint",
      [g.id, FUTURE],
    );
    const goodsRow = async () =>
      (
        await admin.query("SELECT to_jsonb(g) AS row FROM app.goods g WHERE id = $1::bigint", [
          g.id,
        ])
      ).rows[0].row;
    const goodsBefore = await goodsRow();

    const bought = await createEntryPurchaseRepository(
      pool,
    ).acquirePurchaseAllocationsAndCreateOrder(cartInput(p.ref, [goodsItem(g.ref, 2)]));
    if (bought.status !== "created") throw new Error(`created expected, got ${bought.status}`);
    const afterPurchase = await inventoryCounter(g.id);
    expect(afterPurchase.held).toBe(2);
    expect(
      afterPurchase.updatedAt,
      "greatest(the transaction's time, trunc_ms(old) + 1 ms), not the transaction's time",
    ).toBe(await rendered("2099-01-01 00:00:00.124+00"));
    const { createdAt } = await orderTimes(bought.order.orderRef);
    expect(await later(afterPurchase.updatedAt, createdAt)).toBe(true);

    expect(await release(bought.order.orderRef, p)).toMatchObject({ status: "released" });
    const afterRelease = await inventoryCounter(g.id);
    expect(afterRelease.held).toBe(0);
    expect(afterRelease.updatedAt).toBe(await rendered("2099-01-01 00:00:00.125+00"));
    const { terminalAt } = await orderTimes(bought.order.orderRef);
    expect(terminalAt).not.toBeNull();
    expect(await later(afterRelease.updatedAt, terminalAt as string)).toBe(true);
    expect(await goodsRow(), "a purchase or a release changes no Goods row").toEqual(goodsBefore);
  }, 30000);
});

describe("TC-DB-TIM-004-009 a purchase that waited for the Offering row lock moves updated_at past a value written in its own millisecond (DB-TIM-004, TST-CON-001)", () => {
  it("TC-DB-TIM-004-009 the holder writes trunc_ms(the purchase's xact_start) + 200 us and commits: the purchase writes that millisecond + 1 ms", async () => {
    const eventId = await seedEvent(admin);
    const p = first(await seedProfiles(admin, 1));
    const o = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 5 });
    const racePool = runtimePool(url as string, ca, 1);
    const holder = new Client({ connectionString: url });
    await holder.connect();
    let started: Promise<unknown> | undefined;
    try {
      await warmPool(racePool, 1);
      await holder.query("BEGIN");
      await holder.query(
        "SELECT id FROM app.entry_ticket_offerings WHERE id = $1::bigint FOR UPDATE",
        [o.id],
      );
      const purchase = settle(
        createEntryPurchaseRepository(racePool).acquireEntryAllocationAndCreateOrder(
          purchaseInput(p.ref, [entryItem(o.ref, 2)]),
        ),
      );
      started = purchase;
      // Barrier: PostgreSQL reports the purchase backend waiting on the row lock (no sleep).
      const [pid] = await untilBlocked(admin, 1);
      // `read`: the millisecond an administrator would have read for this row while the purchase transaction is open.
      const read = (
        await admin.query(
          "SELECT date_trunc('milliseconds', xact_start)::text AS t FROM pg_stat_activity WHERE pid = $1",
          [pid],
        )
      ).rows[0].t as string;
      await holder.query(
        "UPDATE app.entry_ticket_offerings SET updated_at = $2::timestamptz + interval '200 microseconds' WHERE id = $1::bigint",
        [o.id, read],
      );
      await holder.query("COMMIT");

      const outcome = await purchase;
      expect(outcome).toMatchObject({ settled: "value", value: { status: "created" } });
      const after = await offeringCounter(o.id);
      expect(after.held).toBe(2);
      const advanced = (
        await admin.query(
          `SELECT date_trunc('milliseconds', $1::timestamptz) > $2::timestamptz AS moved,
                  ($2::timestamptz + interval '1 millisecond')::text AS expected`,
          [after.updatedAt, read],
        )
      ).rows[0];
      expect(advanced.moved, "the millisecond the administrator read no longer matches").toBe(true);
      expect(after.updatedAt).toBe(advanced.expected);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await started?.catch(() => undefined);
      await holder.end().catch(() => undefined);
      await racePool.end();
    }
  }, 30000);
});
