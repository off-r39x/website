// PR-L1-2e-1b C1 (TC-API-003-202, TC-REL-DB-009-007, G3/G4 on a real PostgreSQL 17): API-ORD-001 (GET /api/v1/self/orders,
// SPEC-110 §31, §12, UCR-110-019) from an HTTP request to the database, as in tests/db/l1-2e1a-order-detail-api.test.ts:
// createApp with createOwnerOrderReadRepository on the app_api_runtime role (verified TLS), the in-memory rate limit and a
// synthetic list cursor key; the Principal source is a stub (the real Neon Auth is not under test; the Business Profile it
// names is a real row). The runtime role needs only the table-level SELECT of migrations 0001 and 0011 (business_profiles,
// orders, order_items): the privilege is not worked around (no admin pool in the reads). The list's order is
// `created_at DESC, public_ref DESC` (SPEC-110 §12, API-QRY-002); `created_at` is a timestamptz with microseconds, the wire
// shows milliseconds (§10), so the tests make Orders that tie to the microsecond and Orders that differ by microseconds
// only (the same millisecond on the wire). SPEC-100 §16, §17, §50.2 DB-SEC-001, REL-DB-009 / 010, OBS-DB-001..003,
// AR-OWN-001..007, DEV-API-005. Needs TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them.
// Synthetic data only. Written before the repository method, the route and the schema exist, so each case fails until
// PR-L1-2e-1b C3 / C4.
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { createLogger, type LogEvent } from "@off-r39x/observability";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../../apps/api/src/api/app.ts";
import type { PrincipalRecord } from "../../packages/auth/src/index.ts";
import { createDatabase, createOwnerOrderReadRepository } from "../../packages/db/src/index.ts";
import { observeDatabase } from "../../packages/db/src/observability.ts";
import { issueListCursor } from "../harness/api/owner-order-detail.ts";
import { prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { runtimePool } from "../harness/db/order-release-fixtures.ts";
import {
  failingStatement,
  readBlockedBy,
  sqlstateError,
} from "../harness/db/owner-order-faults.ts";
import {
  ALL_STATES,
  expectedListOrder,
  type OrderStateName,
  OUTCOME_OF,
  orderRow,
  ordersOf,
  pastInstant,
  plusMicros,
  rewriteFingerprint,
  type Seeded,
  type SeededOrder,
  seedEvent,
  seedGoodsLine,
  seedKaraokeOrder,
  seedOfferingNamed,
  seedOrder,
  seedOwner,
  setOrderCreatedAt,
} from "../harness/db/owner-order-fixtures.ts";
import { fingerprintAllTables } from "../harness/db/purchase-eligibility-rows.ts";
import { BC_INSTANT, setInstant } from "../harness/db/timestamp-range.ts";
import { syntheticCursorKey } from "../harness/pagination.ts";
import { createTestRateLimit, peer } from "../harness/rate-limit/api.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 60000 });

const WEB = "https://web.example.test";
const API = "https://api.example.test";
const GOOD = "e30.e30.c2ln";
const CACHE = "no-store, private, max-age=0";
const KEY = syntheticCursorKey(13, 1);

let admin: Client;
let ca: string;
let runtime: ReturnType<typeof createDatabase>;
let eventId: string;
type Owner = Seeded & { authSubject: string };

const connect = async (): Promise<Client> => {
  const client = new Client({ connectionString: url });
  await client.connect();
  return client;
};

beforeAll(async () => {
  admin = await connect();
  await prepareFoundationDatabase(admin);
  ca = await readFile(caPath as string, "utf8");
  const runtimeUrl = new URL(url as string);
  runtimeUrl.username = "app_api_runtime";
  runtimeUrl.password = "";
  runtimeUrl.search = "";
  runtime = createDatabase({
    connectionString: runtimeUrl.href,
    environment: "test",
    service: "api",
    ca,
  });
  eventId = await seedEvent(admin);
});
afterAll(async () => {
  await runtime?.close();
  await admin?.end();
});

const principalOf = (owner: Owner): PrincipalRecord => ({
  directory: { authSubject: owner.authSubject, emailVerified: true },
  profile: { id: "1", publicRef: owner.ref, authSubject: owner.authSubject },
  roles: [],
});

/** A fresh app (and so a fresh in-memory rate limit) on the given pool, signed in as `owner`. */
function appFor(owner: Owner, pool: Pool = runtime.pool) {
  const trs = createTestRateLimit();
  const app = createApp({
    webOrigin: WEB,
    ready: async () => true,
    rateLimit: trs.rateLimit,
    auth: {
      verifier: { verify: async () => ({ subject: owner.authSubject }) },
      store: { findByAuthSubject: async () => principalOf(owner) },
    },
    ...{ ownerOrders: createOwnerOrderReadRepository(pool), listCursorKey: KEY },
  });
  return {
    list: async (query = "") =>
      app.request(
        `${API}/api/v1/self/orders${query}`,
        { headers: { Authorization: `Bearer ${GOOD}` } },
        peer(),
      ),
  };
}

type Money = { amount: string; currency: string };
type Item = {
  order_ref: string;
  purpose: string;
  state: string;
  outcome: string;
  created_at: string;
  total: Money;
  items: { kind: string; name: string; quantity: number }[];
};
type Page = { items: Item[]; page: { next_cursor: string | null; has_more: boolean } };
// A 200 is asserted first, so that a failure reads "expected 500 to be 200" and not a TypeError on a missing body.
const pageOf = async (res: Response): Promise<Page> => {
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: Page }).data;
};
const errorOf = async (res: Response) =>
  ((await res.json()) as { error: { code: string; retryable: boolean; details: unknown } }).error;

/** Every page from the first, `limit` at a time; each page's size and the continuation are asserted on the way. */
async function readAll(app: ReturnType<typeof appFor>, limit: number): Promise<Page[]> {
  const pages: Page[] = [];
  let query = `?limit=${limit}`;
  for (let guard = 0; guard < 50; guard++) {
    const page = await pageOf(await app.list(query));
    pages.push(page);
    expect(page.items.length).toBeLessThanOrEqual(limit);
    expect(page.page.has_more).toBe(page.page.next_cursor !== null);
    if (page.page.next_cursor === null) return pages;
    query = `?limit=${limit}&cursor=${page.page.next_cursor}`;
  }
  throw new Error("the cursor never ended");
}
const refsOf = (pages: Page[]): string[] =>
  pages.flatMap((page) => page.items.map((item) => item.order_ref));

const entryOnlyOrder = async (owner: Owner, state: OrderStateName, quantity = 1) => {
  const offering = await seedOfferingNamed(admin, eventId, {
    unitAmount: 3000,
    name: "synthetic-entry-ticket",
  });
  return seedOrder(admin, { profile: owner, state, entry: [{ offering, quantity }] });
};
const goodsOnlyOrder = async (owner: Owner, state: OrderStateName, quantity = 1) => {
  const goods = await seedGoodsLine(admin, eventId, { unitAmount: 1500, name: "synthetic-goods" });
  return seedOrder(admin, { profile: owner, state, goods: [{ goods, quantity }] });
};
const compositeOrder = async (owner: Owner, state: OrderStateName) => {
  const offering = await seedOfferingNamed(admin, eventId, {
    unitAmount: 3000,
    name: "synthetic-entry-ticket",
  });
  const goods = await seedGoodsLine(admin, eventId, { unitAmount: 1500, name: "synthetic-goods" });
  const order = await seedOrder(admin, {
    profile: owner,
    state,
    entry: [{ offering, quantity: 2 }],
    goods: [{ goods, quantity: 1 }],
  });
  return { order, offering, goods };
};

describe("TC-API-003-202 the owner's Orders, newest first, page by page (API-ORD-001, API-QRY-002, API-QRY-004, DB-SEC-001, AR-OWN-001..007, DEV-API-005, INV-010-08)", () => {
  let a: Owner;
  let b: Owner;
  let c: Owner;
  let composite: SeededOrder;
  let compositeOffering: Seeded;
  let compositeGoods: Seeded;
  let karaoke: Awaited<ReturnType<typeof seedKaraokeOrder>>;
  const states = new Map<string, OrderStateName>();
  const aRefs: string[] = [];
  const bRefs: string[] = [];
  let tie: string[] = [];
  let micro: { older: string; newer: string };
  let initial: Record<string, string>;

  beforeAll(async () => {
    a = await seedOwner(admin);
    b = await seedOwner(admin);
    c = await seedOwner(admin);
    const remember = (order: { ref: string }, state: OrderStateName) => {
      states.set(order.ref, state);
      aRefs.push(order.ref);
    };
    // Seven states and four Purposes: Entry, Goods, Entry + Goods and Karaoke.
    const created: { id: string; ref: string }[] = [];
    const add = (order: { id: string; ref: string }, state: OrderStateName) => {
      remember(order, state);
      created.push(order);
    };
    add(await entryOnlyOrder(a, "PREPARED"), "PREPARED");
    add(await goodsOnlyOrder(a, "AWAITING_PAYMENT"), "AWAITING_PAYMENT");
    const withBoth = await compositeOrder(a, "CONFIRMED");
    composite = withBoth.order;
    compositeOffering = withBoth.offering;
    compositeGoods = withBoth.goods;
    add(composite, "CONFIRMED");
    add(await entryOnlyOrder(a, "PAYMENT_FAILED"), "PAYMENT_FAILED");
    add(await goodsOnlyOrder(a, "CANCELED"), "CANCELED");
    add(await entryOnlyOrder(a, "EXPIRED"), "EXPIRED");
    add(await entryOnlyOrder(a, "REVIEW_REQUIRED"), "REVIEW_REQUIRED");
    karaoke = await seedKaraokeOrder(admin, { profile: a, state: "CONFIRMED" });
    add(karaoke, "CONFIRMED");
    // Two Orders of the same instant to the microsecond, and two that differ by microseconds only (the same millisecond).
    add(await entryOnlyOrder(a, "AWAITING_PAYMENT"), "AWAITING_PAYMENT");
    add(await entryOnlyOrder(a, "AWAITING_PAYMENT"), "AWAITING_PAYMENT");
    add(await entryOnlyOrder(a, "AWAITING_PAYMENT"), "AWAITING_PAYMENT");
    add(await entryOnlyOrder(a, "AWAITING_PAYMENT"), "AWAITING_PAYMENT");
    for (const order of [await entryOnlyOrder(b, "CONFIRMED"), await entryOnlyOrder(b, "PREPARED")])
      bRefs.push(order.ref);

    const base = await pastInstant(admin, 30);
    // The first eight get distinct minutes; the last four are the tie (two) and the microsecond pair (two).
    for (const [index, order] of created.slice(0, 8).entries())
      await setOrderCreatedAt(admin, order.id, plusMicros(base, (index + 1) * 60_000_000));
    const tieAt = plusMicros(base, 20 * 60_000_000 + 123_456);
    const [t1, t2, m1, m2] = created.slice(8) as { id: string; ref: string }[];
    if (!t1 || !t2 || !m1 || !m2) throw new Error("fixture");
    await setOrderCreatedAt(admin, t1.id, tieAt);
    await setOrderCreatedAt(admin, t2.id, tieAt);
    tie = [t1.ref, t2.ref];
    const olderAt = plusMicros(base, 21 * 60_000_000 + 500_100);
    const newerAt = plusMicros(base, 21 * 60_000_000 + 500_400);
    await setOrderCreatedAt(admin, m1.id, newerAt);
    await setOrderCreatedAt(admin, m2.id, olderAt);
    micro = { older: m2.ref, newer: m1.ref };
    // B's Orders sit among A's in time.
    const bOrders = await ordersOf(admin, b.id);
    for (const [index, row] of bOrders.entries()) {
      const id = (
        await admin.query("SELECT id::text AS id FROM app.orders WHERE public_ref = $1::uuid", [
          row.ref,
        ])
      ).rows[0].id as string;
      await setOrderCreatedAt(admin, id, plusMicros(base, (index + 3) * 60_000_000 + 7));
    }
    initial = await rewriteFingerprint(admin);
  });

  it("TC-API-003-202 (a) (g) A pages through the list two at a time: no page is longer than two, only the last has has_more false and next_cursor null, every Order of A comes exactly once in `created_at DESC, public_ref DESC` order, none of B's comes, and C (no Order) gets an empty list", async () => {
    const before = await fingerprintAllTables(admin);
    const pages = await readAll(appFor(a), 2);
    expect(pages.length).toBeGreaterThan(1);
    for (const page of pages.slice(0, -1)) {
      expect(page.items).toHaveLength(2);
      expect(page.page.has_more).toBe(true);
    }
    expect(pages.at(-1)?.page).toEqual({ next_cursor: null, has_more: false });
    const refs = refsOf(pages);
    expect(new Set(refs).size).toBe(refs.length);
    expect([...refs].sort()).toEqual([...aRefs].sort());
    expect(refs).toEqual(expectedListOrder(await ordersOf(admin, a.id)));
    for (const bRef of bRefs) expect(refs).not.toContain(bRef);

    const byB = refsOf(await readAll(appFor(b), 100));
    expect(byB).toEqual(expectedListOrder(await ordersOf(admin, b.id)));
    for (const aRef of aRefs) expect(byB).not.toContain(aRef);

    const empty = await appFor(c).list();
    expect(empty.status).toBe(200);
    expect(empty.headers.get("Cache-Control")).toBe(CACHE);
    expect(await pageOf(empty)).toEqual({
      items: [],
      page: { next_cursor: null, has_more: false },
    });
    expect(await fingerprintAllTables(admin)).toEqual(before);
  });

  it("TC-API-003-202 (a) one page of 100 and one page of the default size hold the same Orders in the same order as the two-at-a-time walk", async () => {
    const expected = expectedListOrder(await ordersOf(admin, a.id));
    expect(refsOf(await readAll(appFor(a), 100))).toEqual(expected);
    const page = await pageOf(await appFor(a).list());
    expect(page.items.map((item) => item.order_ref)).toEqual(expected.slice(0, 30));
    expect(page.page).toEqual({ next_cursor: null, has_more: false });
    expect(refsOf(await readAll(appFor(a), 1))).toEqual(expected);
  });

  it("TC-API-003-202 (a) two Orders of the same instant to the microsecond are listed by public_ref descending, and the two walks of different page sizes split them across a page boundary without losing or repeating either", async () => {
    const expected = expectedListOrder(await ordersOf(admin, a.id));
    const [higher, lower] = [...tie].sort().reverse() as [string, string];
    const at = expected.indexOf(higher);
    expect(expected[at + 1]).toBe(lower);
    // A page size that ends the page between the two.
    const size = at + 1;
    const pages = await readAll(appFor(a), size);
    expect(pages[0]?.items.at(-1)?.order_ref).toBe(higher);
    expect(pages[1]?.items[0]?.order_ref).toBe(lower);
    expect(refsOf(pages)).toEqual(expected);
  });

  it("TC-API-003-202 (b) two Orders that differ by microseconds only show the same created_at on the wire (milliseconds) and are listed in their real order, newer first, also across a page boundary", async () => {
    const expected = expectedListOrder(await ordersOf(admin, a.id));
    const at = expected.indexOf(micro.newer);
    expect(expected[at + 1]).toBe(micro.older);
    const pages = await readAll(appFor(a), at + 1);
    const items = pages.flatMap((page) => page.items);
    const newer = items.find((item) => item.order_ref === micro.newer);
    const older = items.find((item) => item.order_ref === micro.older);
    expect(newer?.created_at).toBe(older?.created_at);
    expect(newer?.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(pages[0]?.items.at(-1)?.order_ref).toBe(micro.newer);
    expect(items.map((item) => item.order_ref)).toEqual(expected);
  });

  it("TC-API-003-202 (c) (d) every item is exactly the seven keys of §31, with the state, Purpose, total and created_at the database holds and the outcome of §31 for each of the seven states; every line is exactly { kind, name, quantity }", async () => {
    const items = (await readAll(appFor(a), 100)).flatMap((page) => page.items);
    expect(items).toHaveLength(aRefs.length);
    expect(new Set(items.map((item) => item.state))).toEqual(new Set(ALL_STATES));
    expect(new Set(items.map((item) => item.purpose))).toEqual(
      new Set([
        "ENTRY_TICKET_PURCHASE",
        "GOODS_PURCHASE",
        "ENTRY_GOODS_PURCHASE",
        "KARAOKE_PURCHASE",
      ]),
    );
    for (const item of items) {
      expect(Object.keys(item).sort()).toEqual([
        "created_at",
        "items",
        "order_ref",
        "outcome",
        "purpose",
        "state",
        "total",
      ]);
      const id = (
        await admin.query("SELECT id::text AS id FROM app.orders WHERE public_ref = $1::uuid", [
          item.order_ref,
        ])
      ).rows[0].id as string;
      const row = await orderRow(admin, id);
      expect(item.state).toBe(states.get(item.order_ref));
      expect([item.purpose, item.state, item.created_at]).toEqual([
        row.purpose,
        row.state,
        row.createdAt,
      ]);
      expect(item.total).toEqual({ amount: row.total, currency: row.currency });
      expect(item.total.amount).toMatch(/^\d+$/);
      expect(item.outcome).toBe(OUTCOME_OF[item.state as OrderStateName]);
      expect(item.items.length).toBeGreaterThan(0);
      for (const line of item.items) {
        expect(Object.keys(line).sort()).toEqual(["kind", "name", "quantity"]);
        expect(Number.isInteger(line.quantity)).toBe(true);
      }
    }
  });

  it("TC-API-003-202 (c) the lines of an Entry + Goods Order are in line_no order whatever their ids and Order Item creation order are, with the kinds, snapshot names and quantities of the rows; a Karaoke Order is KARAOKE, quantity 1, with its name snapshot and no slot", async () => {
    // Swap the two line numbers (the Goods line becomes 1): the answer must follow line_no, not the id.
    await admin.query(
      `UPDATE app.order_items SET line_no = line_no + 10 WHERE order_id = $1::bigint`,
      [composite.id],
    );
    await admin.query(
      `UPDATE app.order_items SET line_no = CASE WHEN goods_id IS NOT NULL THEN 1 ELSE 2 END WHERE order_id = $1::bigint`,
      [composite.id],
    );
    const items = (await readAll(appFor(a), 100)).flatMap((page) => page.items);
    const own = items.find((item) => item.order_ref === composite.ref);
    expect(own?.purpose).toBe("ENTRY_GOODS_PURCHASE");
    expect(own?.items).toEqual([
      { kind: "GOODS", name: "synthetic-goods", quantity: 1 },
      { kind: "ENTRY", name: "synthetic-entry-ticket", quantity: 2 },
    ]);
    const k = items.find((item) => item.order_ref === karaoke.ref);
    expect(k?.purpose).toBe("KARAOKE_PURCHASE");
    expect(k?.items).toEqual([{ kind: "KARAOKE", name: "synthetic-karaoke-slot-1", quantity: 1 }]);
    expect(JSON.stringify(k)).not.toContain(karaoke.items[0]?.slotRef ?? "no-slot");
    expect(JSON.stringify(k)).not.toContain(karaoke.items[0]?.reservationRef ?? "no-reservation");
  });

  it("TC-API-003-202 (c) the name is the purchase-time snapshot: renaming the Offering and the Goods afterwards (the administrator) changes nothing in the list", async () => {
    const before = (await readAll(appFor(a), 100)).flatMap((page) => page.items);
    await admin.query("UPDATE app.entry_ticket_offerings SET name = $2 WHERE id = $1::bigint", [
      compositeOffering.id,
      "synthetic-renamed-entry",
    ]);
    await admin.query("UPDATE app.goods SET name = $2 WHERE id = $1::bigint", [
      compositeGoods.id,
      "synthetic-renamed-goods",
    ]);
    const after = (await readAll(appFor(a), 100)).flatMap((page) => page.items);
    expect(after).toEqual(before);
    const text = JSON.stringify(after);
    expect(text).not.toContain("synthetic-renamed");
    expect(text).toContain("synthetic-goods");
  });

  it("TC-API-003-202 (f) a cursor of limit 3 is good for limit 5: the next five Orders follow, and a limit is not part of what the cursor is bound to", async () => {
    const expected = expectedListOrder(await ordersOf(admin, a.id));
    const app = appFor(a);
    const first = await pageOf(await app.list("?limit=3"));
    expect(first.items.map((item) => item.order_ref)).toEqual(expected.slice(0, 3));
    const second = await pageOf(await app.list(`?limit=5&cursor=${first.page.next_cursor}`));
    expect(second.items.map((item) => item.order_ref)).toEqual(expected.slice(3, 8));
    const third = await pageOf(await app.list(`?limit=1&cursor=${second.page.next_cursor}`));
    expect(third.items.map((item) => item.order_ref)).toEqual(expected.slice(8, 9));
  });

  it("TC-API-003-202 (h) the cursor of A's page is 400 VALIDATION_FAILED (details null, no data) for B, and a cursor B would be given is not accepted by A; `?profile_ref=` naming B is 400 for A and a Profile named in the query never selects another Profile's Orders (DEV-API-005)", async () => {
    const before = await fingerprintAllTables(admin);
    const first = await pageOf(await appFor(a).list("?limit=2"));
    const token = first.page.next_cursor as string;
    const foreign = await appFor(b).list(`?limit=2&cursor=${token}`);
    expect(foreign.status).toBe(400);
    const text = await foreign.text();
    const body = JSON.parse(text) as { data?: unknown; error: { code: string; details: unknown } };
    expect(body.error).toMatchObject({ code: "VALIDATION_FAILED", details: null });
    expect(body).not.toHaveProperty("data");
    expect(text).not.toContain(token);
    for (const aRef of aRefs) expect(text).not.toContain(aRef);

    const bFirst = await pageOf(await appFor(b).list("?limit=1"));
    expect(bFirst.page.next_cursor).not.toBeNull();
    const crossed = await appFor(a).list(`?limit=1&cursor=${bFirst.page.next_cursor}`);
    expect(crossed.status).toBe(400);

    for (const owner of [a, b]) {
      const named = await appFor(owner).list(`?profile_ref=${(owner === a ? b : a).ref}`);
      expect(named.status).toBe(400);
      expect((await errorOf(named)).code).toBe("VALIDATION_FAILED");
    }
    // A cursor signed for A with the right key, but naming an Order of B, shows nothing of B: the position is a place in A's list.
    const forged = issueListCursor(
      { sortKey: (await ordersOf(admin, b.id))[0]?.sortKey ?? "x", orderRef: bRefs[0] as string },
      a.ref,
    );
    const viaForged = await appFor(a).list(`?limit=100&cursor=${forged}`);
    expect(viaForged.status).toBe(200);
    const shown = refsOf([await pageOf(viaForged)]);
    for (const bRef of bRefs) expect(shown).not.toContain(bRef);
    expect(await fingerprintAllTables(admin)).toEqual(before);
  });

  it("TC-API-003-202 (i) (j) no read of any kind (a first page, every page of a walk, a 400, an empty list) adds, removes or rewrites a row of any table of the app schema, and the reads run as the app_api_runtime role", async () => {
    const role = (await runtime.pool.query("SELECT current_user AS name")).rows[0].name;
    expect(role).toBe("app_api_runtime");
    await readAll(appFor(a), 2);
    await readAll(appFor(b), 1);
    await appFor(c).list();
    await appFor(a).list("?limit=0");
    await appFor(a).list("?cursor=garbage");
    // Every earlier case of this describe only read: the rows are byte for byte, xmin and ctid included, as the setup left them
    // (but for the two administrator writes of the cases above: the line numbers and the names, which are not Orders' rows).
    const after = await rewriteFingerprint(admin);
    for (const table of Object.keys(initial)) {
      if (["order_items", "entry_ticket_offerings", "goods"].includes(table)) continue;
      expect(after[table], table).toBe(initial[table]);
    }
  });
});

describe("TC-API-003-202 (e) a page read, then a new Order: the rest of the walk has no duplicate and no gap (API-QRY-004)", () => {
  it("TC-API-003-202 (e) an Order created after the first page is not in the remaining pages and shifts nothing; a fresh walk shows it first", async () => {
    const owner = await seedOwner(admin);
    const base = await pastInstant(admin, 20);
    const orders: SeededOrder[] = [];
    for (let index = 0; index < 7; index++) {
      const order = await entryOnlyOrder(owner, "AWAITING_PAYMENT");
      await setOrderCreatedAt(admin, order.id, plusMicros(base, (index + 1) * 1_000_000));
      orders.push(order);
    }
    const expected = expectedListOrder(await ordersOf(admin, owner.id));
    const app = appFor(owner);
    const first = await pageOf(await app.list("?limit=3"));
    expect(first.items.map((item) => item.order_ref)).toEqual(expected.slice(0, 3));

    const added = await entryOnlyOrder(owner, "AWAITING_PAYMENT");
    const rest: string[] = [];
    let cursor = first.page.next_cursor;
    for (let guard = 0; cursor !== null && guard < 20; guard++) {
      const page = await pageOf(await app.list(`?limit=3&cursor=${cursor}`));
      rest.push(...page.items.map((item) => item.order_ref));
      cursor = page.page.next_cursor;
    }
    expect(rest).toEqual(expected.slice(3));
    expect(rest).not.toContain(added.ref);
    const fresh = await pageOf(await app.list("?limit=3"));
    expect(fresh.items[0]?.order_ref).toBe(added.ref);
    expect(fresh.items.map((item) => item.order_ref)).toEqual([added.ref, ...expected.slice(0, 2)]);
  });
});

// PR #151 review (F-3, A-1), revised by PR-SL-2: SPEC-100 DB-SAL-003 (migration 0024) refuses an empty Snapshot name, so
// the case now stores the longest name BR-SAL-010 allows (200 code points with four-byte characters and inner U+0020 /
// U+3000): the page that holds it is a 200 together with the Profile's other Order, and the name is shown unchanged.
// A new Profile keeps the counts of the cases above unchanged.
describe("TC-API-003-202 (k) an Order whose line has a boundary name snapshot is listed unchanged (API-ORD-001, DEV-API-003)", () => {
  it("TC-API-003-202 (k) an Order whose line has a 200-code-point item_name_snapshot with four-byte characters and inner spaces is listed with that name unchanged on a 200 page together with the Profile's other Order, and the read changes no row", async () => {
    const boundaryName = `合成 カラオケ\u3000枠${"\u{1F600}".repeat(191)}`;
    expect([...boundaryName]).toHaveLength(200);
    const d = await seedOwner(admin);
    const named = await entryOnlyOrder(d, "AWAITING_PAYMENT");
    const boundary = await seedKaraokeOrder(admin, {
      profile: d,
      state: "CONFIRMED",
      name: boundaryName,
    });
    const stored = (
      await admin.query(
        "SELECT item_name_snapshot AS name FROM app.order_items WHERE order_id = $1::bigint",
        [boundary.id],
      )
    ).rows.map((row) => row.name as string);
    expect(stored).toEqual([boundaryName]);
    const before = await fingerprintAllTables(admin);
    const pages = await readAll(appFor(d), 100);
    const items = pages.flatMap((page) => page.items);
    expect(items.map((item) => item.order_ref).sort()).toEqual([boundary.ref, named.ref].sort());
    expect(items.find((item) => item.order_ref === boundary.ref)?.items).toEqual([
      { kind: "KARAOKE", name: boundaryName, quantity: 1 },
    ]);
    expect(items.find((item) => item.order_ref === named.ref)?.items).toEqual([
      { kind: "ENTRY", name: "synthetic-entry-ticket", quantity: 1 },
    ]);
    expect(await fingerprintAllTables(admin)).toEqual(before);
  });
});

// The injected failures of the list statement, labelled for the test names (the same set as the detail's).
const STATEMENT_FAULTS: [string, string | undefined][] = [
  ["an error with no SQLSTATE", undefined],
  ["XX000", "XX000"],
  ["42501 (a missing privilege)", "42501"],
  ["57014 (a statement timeout)", "57014"],
  ["08006 (a lost connection)", "08006"],
  ["40001 (a serialization failure)", "40001"],
  ["P0001", "P0001"],
];

/**
 * The production logger with a capturing sink on `pool`: an event its schema rejects would throw there and be dropped
 * silently by logDatabase, so an event that is not in the returned lines was not logged (SPEC-160 §14).
 */
function captureDatabaseLog(pool: Pool): string[] {
  const lines: string[] = [];
  observeDatabase(
    pool,
    createLogger(
      { service: "API", environment: "test", actor_type: "AUTHENTICATED_USER" },
      (line) => {
        lines.push(line);
      },
    ),
  );
  return lines;
}

/**
 * The one event a failure of a single read is recorded as (SPEC-160 §17, §23, OBS-DB-001 / 002; the same table as the
 * detail's C-1a-L): a statement timeout as reliability.timeout.occurred, an unreachable database (no SQLSTATE, or 08xxx)
 * as db.availability.failed, a retryable SQLSTATE (40001) as a db.statement.completed with TEMPORARY_FAILURE, and any
 * other SQLSTATE as a FAILED db.statement.completed with error_code UNEXPECTED_INTERNAL_ERROR (failure_class null).
 */
function expectedFailureEvent(code: string | undefined): Record<string, unknown> {
  if (code === "57014")
    return {
      event_name: "reliability.timeout.occurred",
      level: "ERROR",
      failure_class: "TEMPORARY_FAILURE",
      sqlstate: "57014",
    };
  if (code === undefined || code.startsWith("08"))
    return {
      event_name: "db.availability.failed",
      level: "ERROR",
      failure_class: "TEMPORARY_FAILURE",
      ...(code === undefined ? {} : { sqlstate: code }),
    };
  if (code === "40001")
    return {
      event_name: "db.statement.completed",
      level: "ERROR",
      failure_class: "TEMPORARY_FAILURE",
      sqlstate: code,
    };
  return {
    event_name: "db.statement.completed",
    level: "ERROR",
    failure_class: null,
    error_code: "UNEXPECTED_INTERNAL_ERROR",
    sqlstate: code,
  };
}

/** The database events among the captured lines. */
const databaseEventsOf = (lines: string[]): Record<string, unknown>[] =>
  lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter(
      (event) =>
        event.event_name === "reliability.timeout.occurred" ||
        event.event_name === "db.availability.failed" ||
        event.event_name === "db.statement.completed",
    );

describe("TC-REL-DB-009-007 a failure of the Order list read is a 503, never a 404 or an empty 200 (API-ORD-001, REL-DB-009, REL-DB-010, SPEC-110 §31 / §51)", () => {
  it("TC-REL-DB-009-007 (a) a Pool that cannot connect (a closed loopback port) answers 503 DATABASE_TEMPORARY_FAILURE for the list, with and without a cursor, retryable, with no data and both protective headers: a bad connection is not an empty list", async () => {
    const owner = await seedOwner(admin);
    await entryOnlyOrder(owner, "CONFIRMED");
    const before = await fingerprintAllTables(admin);
    const port = await new Promise<number>((resolve) => {
      const server = createServer();
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        const free = typeof address === "object" && address ? address.port : 0;
        server.close(() => resolve(free));
      });
    });
    const pool = new Pool({
      host: "127.0.0.1",
      port,
      user: "app_api_runtime",
      database: "synthetic",
      connectionTimeoutMillis: 500,
    });
    pool.on("error", () => undefined);
    try {
      const cursor = issueListCursor(
        {
          sortKey: "2026-12-01T00:00:00.000000Z",
          orderRef: "00000000-0000-4000-8000-000000000999",
        },
        owner.ref,
      );
      const attempts = [
        await appFor(owner, pool).list(),
        await appFor(owner, pool).list(`?cursor=${cursor}`),
      ];
      for (const res of attempts) {
        expect(res.status).toBe(503);
        expect(res.headers.get("Cache-Control")).toBe(CACHE);
        expect(res.headers.get("Pragma")).toBe("no-cache");
        const body = (await res.json()) as {
          data?: unknown;
          error: { code: string; retryable: boolean };
        };
        expect(body.error).toMatchObject({ code: "DATABASE_TEMPORARY_FAILURE", retryable: true });
        expect(body).not.toHaveProperty("data");
      }
    } finally {
      await pool.end();
    }
    expect(await fingerprintAllTables(admin)).toEqual(before);
  });

  it("TC-REL-DB-009-007 (b) with app.orders held in ACCESS EXCLUSIVE MODE by the administrator and a short statement_timeout, the list statement is cancelled (57014): 503 DATABASE_TEMPORARY_FAILURE with one timeout observation under owner_orders.list_orders, not an empty 200, and the pool answers normally once the lock is gone", async () => {
    const owner = await seedOwner(admin);
    const order = await entryOnlyOrder(owner, "CONFIRMED");
    const application = "r39x-2e1b-list-timeout";
    const pool = runtimePool(url as string, ca, 2, {
      statementMs: 1500,
      lockMs: 0,
      applicationName: application,
    });
    try {
      const events: LogEvent[] = [];
      observeDatabase(pool, { log: (event) => events.push(event) });
      const app = appFor(owner, pool);
      const before = await fingerprintAllTables(admin);
      const res = await readBlockedBy(admin, "app.orders", application, () => app.list(), connect);
      expect(res.status).toBe(503);
      const text = await res.text();
      const body = JSON.parse(text) as {
        data?: unknown;
        error: { code: string; retryable: boolean };
      };
      expect(body.error).toMatchObject({ code: "DATABASE_TEMPORARY_FAILURE", retryable: true });
      expect(body).not.toHaveProperty("data");
      expect(text).not.toContain(order.ref);
      expect(events.filter((event) => event.event_name === "reliability.timeout.occurred")).toEqual(
        [
          expect.objectContaining({
            query_name: "owner_orders.list_orders",
            sqlstate: "57014",
            failure_class: "TEMPORARY_FAILURE",
          }),
        ],
      );
      expect(JSON.stringify(events)).not.toContain("canceling statement");
      expect(await fingerprintAllTables(admin)).toEqual(before);
      const again = await pageOf(await app.list());
      expect(again.items.map((item) => item.order_ref)).toEqual([order.ref]);
    } finally {
      await pool.end();
    }
  });

  for (const [label, code] of STATEMENT_FAULTS)
    it(`TC-REL-DB-009-007 (c) the list statement fails with ${label}: a temporary failure is 503 DATABASE_TEMPORARY_FAILURE and any other is 500 INTERNAL_ERROR, never a 404 or a 200, and the failure is recorded once under owner_orders.list_orders with its class (SPEC-160 §23, OBS-DB-001 / 002 / 003)`, async () => {
      const owner = await seedOwner(admin);
      await entryOnlyOrder(owner, "CONFIRMED");
      const fault = failingStatement(
        runtime.pool,
        /ORDER BY o\.created_at DESC/,
        sqlstateError(code),
      );
      const lines = captureDatabaseLog(fault.pool);
      const before = await fingerprintAllTables(admin);
      const res = await appFor(owner, fault.pool).list();
      const temporary = code === undefined || ["57014", "08006", "40001"].includes(code);
      expect(res.status).toBe(temporary ? 503 : 500);
      expect(res.headers.get("Cache-Control")).toBe(CACHE);
      const text = await res.text();
      const body = JSON.parse(text) as {
        data?: unknown;
        error: { code: string; retryable: boolean };
      };
      expect(body.error).toMatchObject(
        temporary
          ? { code: "DATABASE_TEMPORARY_FAILURE", retryable: true }
          : { code: "INTERNAL_ERROR" },
      );
      expect(body).not.toHaveProperty("data");
      expect(text).not.toContain("synthetic-owner-order-fault");
      expect(fault.fired()).toBe(1);
      expect(await fingerprintAllTables(admin)).toEqual(before);
      const observed = databaseEventsOf(lines);
      expect(observed).toEqual([
        expect.objectContaining({
          ...expectedFailureEvent(code),
          result: "FAILED",
          is_retry: false,
          attempt_number: 1,
          query_name: "owner_orders.list_orders",
          duration_ms: expect.any(Number),
        }),
      ]);
      if (code === undefined) expect(observed[0]).not.toHaveProperty("sqlstate");
      const logged = lines.join("\n");
      expect(logged).not.toContain("synthetic-owner-order-fault");
      expect(logged).not.toMatch(/select|from app\./i);
    });
});

// Issue #184: a stored created_at outside the years 0001-9999 (SPEC-110 section 10) is never shown as another instant.
describe("TC-API-003-213 an Order list page that holds an out-of-range created_at is 500, and the pages before it are unchanged (API-ORD-001, API-QRY-005, DEV-API-003, SPEC-110 §10, §16, §21)", () => {
  const expectOutOfRange500 = async (res: Response, markers: string[]) => {
    expect(res.status).toBe(500);
    const text = await res.text();
    const body = JSON.parse(text) as { data?: unknown; error: { code: string; details: unknown } };
    expect(body.error).toMatchObject({ code: "INTERNAL_ERROR", details: null });
    expect(body).not.toHaveProperty("data");
    expect(res.headers.get("X-Request-Id")).toBeTruthy();
    expect(body.error).toMatchObject({ request_id: res.headers.get("X-Request-Id") });
    for (const marker of ["out-of-range", "0044-03-15", ...markers])
      expect(text).not.toContain(marker);
  };

  it("TC-API-003-213 (a) limit 1 over three Orders whose oldest is BC: pages one and two are 200, the page holding it is 500 with no row value, another owner is unaffected and no row changes", async () => {
    const owner = await seedOwner(admin);
    const other = await seedOwner(admin);
    const base = await pastInstant(admin, 10);
    const orders: SeededOrder[] = [];
    for (let index = 0; index < 3; index++) {
      const order = await entryOnlyOrder(owner, "AWAITING_PAYMENT");
      await setOrderCreatedAt(admin, order.id, plusMicros(base, (index + 1) * 1_000_000));
      orders.push(order);
    }
    const others = await entryOnlyOrder(other, "AWAITING_PAYMENT");
    const [oldest, middle, newest] = orders as [SeededOrder, SeededOrder, SeededOrder];
    await setInstant(admin, "orders.created_at", oldest.id, BC_INSTANT);
    const before = await fingerprintAllTables(admin);
    const app = appFor(owner);
    const first = await pageOf(await app.list("?limit=1"));
    expect(first.items.map((item) => item.order_ref)).toEqual([newest.ref]);
    const second = await pageOf(await app.list(`?limit=1&cursor=${first.page.next_cursor}`));
    expect(second.items.map((item) => item.order_ref)).toEqual([middle.ref]);
    await expectOutOfRange500(await app.list(`?limit=1&cursor=${second.page.next_cursor}`), [
      oldest.ref,
    ]);
    expect((await pageOf(await appFor(other).list())).items.map((item) => item.order_ref)).toEqual([
      others.ref,
    ]);
    expect(await fingerprintAllTables(admin)).toEqual(before);
  });

  it("TC-API-003-213 (b) an Order created at +infinity sorts first, so the first page is already 500", async () => {
    const owner = await seedOwner(admin);
    const bad = await entryOnlyOrder(owner, "AWAITING_PAYMENT");
    await entryOnlyOrder(owner, "AWAITING_PAYMENT");
    await setInstant(admin, "orders.created_at", bad.id, "infinity");
    const before = await fingerprintAllTables(admin);
    await expectOutOfRange500(await appFor(owner).list("?limit=1"), [bad.ref]);
    expect(await fingerprintAllTables(admin)).toEqual(before);
  });
});
