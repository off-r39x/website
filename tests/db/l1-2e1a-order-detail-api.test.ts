// PR-L1-2e-1a C1 (TC-API-003-201, TC-API-003-204, TC-PAY-BRW-002-201, TC-PAY-BRW-003-201, TC-API-008-001,
// TC-REL-DB-009-007, G3/G4 on a real PostgreSQL 17): API-ORD-003 (GET /api/v1/self/orders/{order_ref}, SPEC-110 §31,
// UCR-110-019) from an HTTP request to the database, as in tests/db/l1-2b-purchase-eligibility-api.test.ts: createApp with
// createOwnerOrderReadRepository on the app_api_runtime role (verified TLS) and the in-memory rate limit; the Principal
// source is a stub (the real Neon Auth is not under test; the Business Profile it names is a real row). The runtime role
// needs only the column grants of migrations 0013 and 0015 (entry_tickets: public_ref, order_id, order_item_id,
// issuance_ordinal; payment_bindings: order_id, payment_completed_at, stripe_receipt_url; notification_requests:
// source_order_id, notification_type, state): the privilege is not worked around (no admin pool in the reads), so a
// repository that reads payment_bindings.id or a recipient column fails with 42501. SPEC-100 §16-§18, §21, §24, §42,
// DB-SEC-001, DEV-DB-008, PAY-BRW-002 / 003, PAY-ORD-010..012, BR-ORD-004, BR-GDS-005, AR-OWN-001..007, EML-NTF-003,
// REL-DB-009 / 010.
// Decisions of the user (G-a 2026-12-06): Q14(a)-A the query is not read; Q14(b)-A the Receipt of an Order with several
// completed Payment Bindings is the one with the earliest payment_completed_at, and for the same instant the first
// stripe_receipt_url in COLLATE "C" (byte) order; Q14(c)-A a stored URL that is not an absolute https: URL is `receipt:
// null` (200). Needs TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them. Synthetic data only.
// Written before the repository, the route and the schema exist, so each case fails until PR-L1-2e-1a C3 / C4.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import type { LogEvent } from "@off-r39x/observability";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../../apps/api/src/api/app.ts";
import type { PrincipalRecord } from "../../packages/auth/src/index.ts";
import { createDatabase, createOwnerOrderReadRepository } from "../../packages/db/src/index.ts";
import { observeDatabase } from "../../packages/db/src/observability.ts";
import { prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { runtimePool } from "../harness/db/order-release-fixtures.ts";
import {
  failingStatement,
  readBlockedBy,
  sqlstateError,
} from "../harness/db/owner-order-faults.ts";
import {
  ALL_STATES,
  CONFIRMATION_TYPE,
  counts,
  goodsItemRefs,
  type NotificationStateName,
  type NotificationTypeName,
  type OrderStateName,
  OUTCOME_OF,
  orderRow,
  rewriteFingerprint,
  type Seeded,
  type SeededOrder,
  seedBinding,
  seedEvent,
  seedGoodsLine,
  seedNotification,
  seedOfferingNamed,
  seedOrder,
  seedOwner,
  seedTicket,
  setGoodsItemRef,
} from "../harness/db/owner-order-fixtures.ts";
import { fingerprintAllTables } from "../harness/db/purchase-eligibility-rows.ts";
import { createTestRateLimit, peer } from "../harness/rate-limit/api.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 60000 });

const WEB = "https://web.example.test";
const API = "https://api.example.test";
const GOOD = "e30.e30.c2ln";
const ref = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const RECEIPT = (tail: string) => `https://receipt.example.test/r/${tail}`;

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

const principalOf = (owner: Owner, roles: string[] = []): PrincipalRecord => ({
  directory: { authSubject: owner.authSubject, emailVerified: true },
  profile: { id: "1", publicRef: owner.ref, authSubject: owner.authSubject },
  roles: roles as PrincipalRecord["roles"],
});

/** A fresh app (and so a fresh in-memory rate limit) on the given pool, signed in as `owner`. */
function appFor(owner: Owner, pool: Pool = runtime.pool, roles: string[] = []) {
  const trs = createTestRateLimit();
  const app = createApp({
    webOrigin: WEB,
    ready: async () => true,
    rateLimit: trs.rateLimit,
    auth: {
      verifier: { verify: async () => ({ subject: owner.authSubject }) },
      store: { findByAuthSubject: async () => principalOf(owner, roles) },
    },
    ...{ ownerOrders: createOwnerOrderReadRepository(pool) },
  });
  return {
    get: async (orderRef: string, query = "") =>
      app.request(
        `${API}/api/v1/self/orders/${orderRef}${query}`,
        { headers: { Authorization: `Bearer ${GOOD}` } },
        peer(),
      ),
  };
}

type Money = { amount: string; currency: string };
type Data = {
  order_ref: string;
  purpose: string;
  state: string;
  outcome: string;
  created_at: string;
  total: Money;
  items: {
    line_no: number;
    kind: string;
    target_ref: string;
    name: string;
    quantity: number;
    unit_price: Money;
    subtotal: Money;
    slot: unknown;
  }[];
  notification_summary: { status: string } | null;
  receipt: { url: string } | null;
  entitlements: {
    entry_ticket_refs: string[];
    reservation_ref: string | null;
    goods_item_refs: string[];
  };
};
const dataOf = async (res: Response): Promise<Data> => ((await res.json()) as { data: Data }).data;
const errorOf = async (res: Response) =>
  ((await res.json()) as { error: { code: string; retryable: boolean; details: unknown } }).error;
// Drops what is per request: meta, and the error's request_id (respond.ts puts it in the error body too).
const withoutMeta = async (res: Response) => {
  const { meta: _meta, ...rest } = (await res.json()) as Record<string, unknown>;
  const error = rest.error as Record<string, unknown> | undefined;
  if (error !== undefined) {
    const { request_id: _requestId, ...errorRest } = error;
    return { ...rest, error: errorRest };
  }
  return rest;
};
const errorRequestId = async (res: Response) =>
  ((await res.json()) as { error: { request_id?: unknown } }).error.request_id;

const NOW = "2026-12-01T00:00:00.000Z";
const at = (minutes: number) => new Date(Date.parse(NOW) + minutes * 60_000).toISOString();

/** An Entry Offering of one Order Item and, optionally, one Goods line: the smallest Order with both entitlements. */
async function compositeOrder(
  owner: Owner,
  state: OrderStateName,
  options: { attempts?: ("SUCCEEDED" | "PENDING")[] } = {},
) {
  const offering = await seedOfferingNamed(admin, eventId, {
    unitAmount: 3000,
    name: "synthetic-entry-ticket",
  });
  const goods = await seedGoodsLine(admin, eventId, { unitAmount: 1500, name: "synthetic-goods" });
  const order = await seedOrder(admin, {
    profile: owner,
    state,
    entry: [{ offering, quantity: 1 }],
    goods: [{ goods, quantity: 1 }],
    ...(options.attempts ? { attempts: options.attempts } : {}),
  });
  return { order, offering, goods };
}
const entryOnlyOrder = async (owner: Owner, state: OrderStateName, quantity = 1) => {
  const offering = await seedOfferingNamed(admin, eventId, {
    unitAmount: 3000,
    name: "synthetic-entry-ticket",
  });
  return seedOrder(admin, { profile: owner, state, entry: [{ offering, quantity }] });
};

describe("TC-API-003-201 the owner lookup is part of the read (API-ORD-003, DB-SEC-001, AR-OWN-001..007, DEV-API-005, PAY-AZ-004 / 005, PAY-ORD-010)", () => {
  let a: Owner;
  let b: Owner;
  let x: SeededOrder;
  beforeAll(async () => {
    a = await seedOwner(admin);
    b = await seedOwner(admin);
    // B's Order X: CONFIRMED with a Ticket, a completed Payment Binding and a Receipt URL (the thing A must not see).
    x = await entryOnlyOrder(b, "CONFIRMED", 2);
    const [line] = x.entry;
    if (!line) throw new Error("fixture");
    await seedTicket(admin, x, { itemId: line.itemId, ordinal: 1 });
    await seedBinding(admin, x, {
      attemptNo: 1,
      completedAt: at(1),
      receiptUrl: RECEIPT("foreign-order-receipt"),
      active: true,
    });
  });

  it("TC-API-003-201 (a) (b) another Profile's Order and a Order that does not exist are the same 404 RESOURCE_NOT_FOUND: status and body are equal but for meta.request_id, and neither shows the state, the amount or the Receipt URL (PAY-ORD-010)", async () => {
    const before = await fingerprintAllTables(admin);
    const foreign = await appFor(a).get(x.ref);
    const missing = await appFor(a).get(randomUUID());
    expect([foreign.status, missing.status]).toEqual([404, 404]);
    expect(typeof (await errorRequestId(foreign.clone()))).toBe("string");
    expect(typeof (await errorRequestId(missing.clone()))).toBe("string");
    const foreignBody = await withoutMeta(foreign.clone());
    expect(await withoutMeta(missing.clone())).toEqual(foreignBody);
    expect((await errorOf(foreign.clone())).code).toBe("RESOURCE_NOT_FOUND");
    const text = JSON.stringify(foreignBody);
    expect(foreignBody).not.toHaveProperty("data");
    for (const word of [
      "CONFIRMED",
      "6000",
      "receipt.example.test",
      "foreign-order-receipt",
      "ENTRY_TICKET_PURCHASE",
    ])
      expect(text, word).not.toContain(word);
    expect(await fingerprintAllTables(admin)).toEqual(before);
  });

  it("TC-API-003-201 (c) the owner reads the Order: 200 with the Order's own reference and state", async () => {
    const res = await appFor(b).get(x.ref);
    expect(res.status).toBe(200);
    const data = await dataOf(res);
    expect([data.order_ref, data.state, data.outcome]).toEqual([x.ref, "CONFIRMED", "CONFIRMED"]);
  });

  it("TC-API-003-201 (d) an upper-case reference reads the same Order and the body shows it in lower case; the two bodies are equal but for meta.request_id", async () => {
    const lower = await appFor(b).get(x.ref);
    const upper = await appFor(b).get(x.ref.toUpperCase());
    expect([lower.status, upper.status]).toEqual([200, 200]);
    const upperBody = await withoutMeta(upper.clone());
    expect(upperBody).toEqual(await withoutMeta(lower));
    expect(((await upper.json()) as { data: Data }).data.order_ref).toBe(x.ref);
  });

  it("TC-API-003-201 (e) the Order's Receipt URL stays out of every response another Profile gets, an administrator Principal of another Profile included, and a Profile, owner or customer named in the query changes nothing (DEV-API-005)", async () => {
    const before = await fingerprintAllTables(admin);
    const attempts = [
      await appFor(a).get(x.ref),
      await appFor(a).get(x.ref, `?profile_ref=${b.ref}&customer_profile_id=${b.id}`),
      await appFor(a, runtime.pool, ["ADMINISTRATOR"]).get(x.ref),
      await appFor(a, runtime.pool, ["STAFF"]).get(x.ref.toUpperCase()),
    ];
    for (const res of attempts) {
      expect(res.status).toBe(404);
      const text = await res.text();
      expect(text).not.toContain("foreign-order-receipt");
      expect(text).not.toContain(b.ref);
    }
    expect(await fingerprintAllTables(admin)).toEqual(before);
  });

  it("TC-API-003-201 a reference of the right form that names no Order (not the nil or max UUID) is the same 404, a malformed one is 400 VALIDATION_FAILED, and no row changes on any path (AR-OWN-005)", async () => {
    const before = await fingerprintAllTables(admin);
    const unknown = await appFor(b).get("12345678-1234-4234-8234-123456789abc");
    expect(unknown.status).toBe(404);
    for (const malformed of [
      "not-a-uuid",
      "00000000-0000-0000-0000-000000000000",
      "ffffffff-ffff-ffff-ffff-ffffffffffff",
    ]) {
      const res = await appFor(b).get(malformed);
      expect(res.status, malformed).toBe(400);
      expect((await errorOf(res)).code).toBe("VALIDATION_FAILED");
    }
    expect(await fingerprintAllTables(admin)).toEqual(before);
  });
});

describe("TC-API-003-204 the lines, the Receipt and the entitlements of an Order (API-ORD-003, PAY-ORD-010..012, BR-ORD-004, SEC-API-029)", () => {
  let owner: Owner;
  beforeAll(async () => {
    owner = await seedOwner(admin);
  });

  it("TC-API-003-204 a CONFIRMED composite Order (two Entry lines, one Goods line): lines in line_no order with kind, target_ref, the purchase-time name, quantity, unit_price and subtotal as decimal strings of the Order currency, slot null; created_at in UTC milliseconds; Ticket refs in line_no then issuance order whatever the references and states; slot and Internal IDs are not shown", async () => {
    const first = await seedOfferingNamed(admin, eventId, {
      unitAmount: 3333,
      name: "synthetic-entry-first",
    });
    const second = await seedOfferingNamed(admin, eventId, {
      unitAmount: 1200,
      name: "synthetic-entry-second",
    });
    const goods = await seedGoodsLine(admin, eventId, {
      unitAmount: 700,
      name: "synthetic-goods-one",
    });
    const order = await seedOrder(admin, {
      profile: owner,
      state: "CONFIRMED",
      entry: [
        { offering: first, quantity: 2 },
        { offering: second, quantity: 1 },
      ],
      goods: [{ goods, quantity: 3 }],
    });
    const [item1, item2] = order.entry;
    if (!item1 || !item2) throw new Error("fixture");
    // The references run against the order the answer must follow, and the insertion order does too.
    const t21 = await seedTicket(admin, order, {
      itemId: item2.itemId,
      ordinal: 1,
      ref: ref(0xf01),
      state: "CANCELED",
    });
    const t12 = await seedTicket(admin, order, {
      itemId: item1.itemId,
      ordinal: 2,
      ref: ref(0xf02),
      state: "USED",
    });
    const t11 = await seedTicket(admin, order, {
      itemId: item1.itemId,
      ordinal: 1,
      ref: ref(0xf03),
    });
    await seedBinding(admin, order, {
      attemptNo: 1,
      completedAt: at(3),
      receiptUrl: RECEIPT("composite-order"),
      active: true,
    });
    await seedNotification(admin, order, "ENTRY_GOODS_PURCHASE_CONFIRMED", "SENT");
    const goodsItem = [...(await goodsItemRefs(admin, order.id)).values()];
    // The Offerings and the Goods are renamed after the purchase: the Order keeps the name it was bought under.
    await admin.query("UPDATE app.entry_ticket_offerings SET name = 'renamed-after-purchase'");
    await admin.query("UPDATE app.goods SET name = 'renamed-after-purchase'");
    const row = await orderRow(admin, order.id);
    expect(row.total).toBe("9966");

    const res = await appFor(owner).get(order.ref);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: unknown; meta: { request_id: string } };
    expect(body).toEqual({
      data: {
        order_ref: order.ref,
        purpose: "ENTRY_GOODS_PURCHASE",
        state: "CONFIRMED",
        outcome: "CONFIRMED",
        created_at: row.createdAt,
        total: { amount: "9966", currency: "JPY" },
        items: [
          {
            line_no: 1,
            kind: "ENTRY",
            target_ref: first.ref,
            name: "synthetic-entry-first",
            quantity: 2,
            unit_price: { amount: "3333", currency: "JPY" },
            subtotal: { amount: "6666", currency: "JPY" },
            slot: null,
          },
          {
            line_no: 2,
            kind: "ENTRY",
            target_ref: second.ref,
            name: "synthetic-entry-second",
            quantity: 1,
            unit_price: { amount: "1200", currency: "JPY" },
            subtotal: { amount: "1200", currency: "JPY" },
            slot: null,
          },
          {
            line_no: 3,
            kind: "GOODS",
            target_ref: goods.ref,
            name: "synthetic-goods-one",
            quantity: 3,
            unit_price: { amount: "700", currency: "JPY" },
            subtotal: { amount: "2100", currency: "JPY" },
            slot: null,
          },
        ],
        notification_summary: { status: "SENT" },
        receipt: { url: RECEIPT("composite-order") },
        entitlements: {
          entry_ticket_refs: [t11, t12, t21],
          reservation_ref: null,
          goods_item_refs: goodsItem,
        },
      },
      meta: { request_id: res.headers.get("X-Request-Id") },
    });
    expect(row.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(goodsItem).toHaveLength(1);
  });

  it("TC-API-003-204 Goods Order Item references follow line_no, not the references (two Goods lines whose references run the other way)", async () => {
    const one = await seedGoodsLine(admin, eventId, { unitAmount: 500, name: "synthetic-goods-a" });
    const two = await seedGoodsLine(admin, eventId, { unitAmount: 600, name: "synthetic-goods-b" });
    const order = await seedOrder(admin, {
      profile: owner,
      state: "CONFIRMED",
      goods: [
        { goods: one, quantity: 1 },
        { goods: two, quantity: 2 },
      ],
    });
    const [g1, g2] = order.goods;
    if (!g1 || !g2) throw new Error("fixture");
    await setGoodsItemRef(admin, g1.itemId, ref(0x702));
    await setGoodsItemRef(admin, g2.itemId, ref(0x701));
    const data = await dataOf(await appFor(owner).get(order.ref));
    expect(data.purpose).toBe("GOODS_PURCHASE");
    expect(data.items.map((item) => [item.line_no, item.kind])).toEqual([
      [1, "GOODS"],
      [2, "GOODS"],
    ]);
    expect(data.entitlements).toEqual({
      entry_ticket_refs: [],
      reservation_ref: null,
      goods_item_refs: [ref(0x702), ref(0x701)],
    });
  });

  async function receiptOf(
    bindings: {
      attemptNo: number;
      completedAt: string | null;
      receiptUrl: string | null;
      active?: boolean;
    }[],
  ) {
    const order = await entryOnlyOrder(owner, "CONFIRMED");
    const [line] = order.entry;
    if (!line) throw new Error("fixture");
    await seedTicket(admin, order, { itemId: line.itemId, ordinal: 1 });
    for (const binding of bindings) await seedBinding(admin, order, binding);
    const res = await appFor(owner).get(order.ref);
    expect(res.status).toBe(200);
    return dataOf(res);
  }

  it("TC-API-003-204 receipt (i) a completed Payment Binding with a URL gives { url } and nothing else in the object", async () => {
    const data = await receiptOf([
      { attemptNo: 1, completedAt: at(1), receiptUrl: RECEIPT("one-completed"), active: true },
    ]);
    expect(data.receipt).toEqual({ url: RECEIPT("one-completed") });
  });

  it("TC-API-003-204 receipt (i) an absolute https: URL that carries a query is returned as stored, never nulled (Q14(c)-A)", async () => {
    const stored = `${RECEIPT("with-query")}?s=ap`;
    const data = await receiptOf([
      { attemptNo: 1, completedAt: at(1), receiptUrl: stored, active: true },
    ]);
    expect(data.receipt).toEqual({ url: stored });
  });

  it("TC-API-003-204 receipt (ii) a Binding that has not completed (payment_completed_at NULL) gives null even when a URL is stored", async () => {
    const data = await receiptOf([
      { attemptNo: 1, completedAt: null, receiptUrl: RECEIPT("not-completed"), active: true },
    ]);
    expect(data.receipt).toBeNull();
  });

  it("TC-API-003-204 receipt (iii) a completed Binding with no URL gives null and the entitlements stay filled (PAY-ORD-012)", async () => {
    const data = await receiptOf([
      { attemptNo: 1, completedAt: at(1), receiptUrl: null, active: true },
    ]);
    expect(data.receipt).toBeNull();
    expect(data.entitlements.entry_ticket_refs).toHaveLength(1);
    expect(data.state).toBe("CONFIRMED");
  });

  it("TC-API-003-204 receipt (iv) with several completed Bindings the URL is the one with the earliest payment_completed_at (Q14(b)-A), whatever its URL, its attempt number or the order the rows were written in", async () => {
    const data = await receiptOf([
      // Written first, completed later, and its URL sorts first: both a lowest-id and a lowest-URL rule would pick it.
      { attemptNo: 1, completedAt: at(9), receiptUrl: RECEIPT("a-completed-later"), active: true },
      { attemptNo: 2, completedAt: at(2), receiptUrl: RECEIPT("b-completed-earlier") },
      { attemptNo: 3, completedAt: at(5), receiptUrl: RECEIPT("c-completed-between") },
    ]);
    expect(data.receipt).toEqual({ url: RECEIPT("b-completed-earlier") });
  });

  it('TC-API-003-204 receipt (iv) at the same payment_completed_at the first URL in COLLATE "C" (byte) order wins: an upper-case letter sorts before a lower-case one', async () => {
    const data = await receiptOf([
      { attemptNo: 1, completedAt: at(4), receiptUrl: RECEIPT("a-lower"), active: true },
      { attemptNo: 2, completedAt: at(4), receiptUrl: RECEIPT("B-upper") },
      { attemptNo: 3, completedAt: at(4), receiptUrl: RECEIPT("c-lower") },
    ]);
    expect(data.receipt).toEqual({ url: RECEIPT("B-upper") });
  });

  it("TC-API-003-204 receipt (iv) a completed Binding without a URL is skipped: the earliest completed Binding that has a URL is the Receipt", async () => {
    const data = await receiptOf([
      { attemptNo: 1, completedAt: at(1), receiptUrl: null, active: true },
      { attemptNo: 2, completedAt: at(2), receiptUrl: RECEIPT("has-a-url") },
      { attemptNo: 3, completedAt: null, receiptUrl: RECEIPT("not-completed") },
    ]);
    expect(data.receipt).toEqual({ url: RECEIPT("has-a-url") });
  });

  it("TC-API-003-204 receipt (v) a stored URL that is not an absolute https: URL (http:, a relative path, javascript:) gives null with a 200 and the entitlements intact (Q14(c)-A)", async () => {
    for (const stored of [
      "http://receipt.example.test/r/plain-http",
      "/r/relative-path",
      "receipt.example.test/r/no-scheme",
      "javascript:void(0)",
    ]) {
      const data = await receiptOf([
        { attemptNo: 1, completedAt: at(1), receiptUrl: stored, active: true },
      ]);
      expect(data.receipt, stored).toBeNull();
      expect(data.entitlements.entry_ticket_refs, stored).toHaveLength(1);
    }
  });

  it("TC-API-003-204 the body's key set is the schema's: no Internal ID, no Stripe ID, no Profile column, no address; the 200 carries Cache-Control no-store, private, max-age=0 and Pragma no-cache", async () => {
    const order = await entryOnlyOrder(owner, "CONFIRMED");
    const [line] = order.entry;
    if (!line) throw new Error("fixture");
    await seedTicket(admin, order, { itemId: line.itemId, ordinal: 1 });
    await seedBinding(admin, order, {
      attemptNo: 1,
      completedAt: at(1),
      receiptUrl: RECEIPT("keys"),
      active: true,
    });
    const res = await appFor(owner).get(order.ref);
    expect(res.headers.get("Cache-Control")).toBe("no-store, private, max-age=0");
    expect(res.headers.get("Pragma")).toBe("no-cache");
    const body = (await res.json()) as { data: Record<string, unknown> };
    expect(Object.keys(body.data).sort()).toEqual([
      "created_at",
      "entitlements",
      "items",
      "notification_summary",
      "order_ref",
      "outcome",
      "purpose",
      "receipt",
      "state",
      "total",
    ]);
    const text = JSON.stringify(body);
    expect(text).not.toMatch(/(cs|pi|ch)_test_/);
    expect(text).not.toContain(owner.ref);
    expect(text).not.toContain(owner.authSubject);
    expect(text).not.toMatch(
      /"(id|customer_profile_id|owner_profile_id|order_id|checkout_attempt_id)"/,
    );
    expect(text).not.toContain("@");
  });

  it("TC-API-003-204 a KARAOKE_PURCHASE Order is not readable by this Operation: 500 INTERNAL_ERROR with no data (no creation path exists; UCR-110-019 does not cover it)", async () => {
    const order = await seedOrder(admin, { profile: owner, state: "CONFIRMED", karaoke: true });
    const res = await appFor(owner).get(order.ref);
    expect(res.status).toBe(500);
    const body = (await res.json()) as { data?: unknown; error: { code: string } };
    expect(body.error.code).toBe("INTERNAL_ERROR");
    expect(body).not.toHaveProperty("data");
  });
});

describe("TC-PAY-BRW-002-201 polling creates nothing and changes nothing (API-ORD-003, PAY-BRW-002, AR-OWN-005)", () => {
  it("TC-PAY-BRW-002-201 twenty reads of each of the seven states (a Goods item in PENDING_PAYMENT, a Checkout Attempt and Payment Binding for AWAITING_PAYMENT, Tickets and a completed Binding for CONFIRMED) leave every table of the app schema as it was, rewritten rows included", async () => {
    const owner = await seedOwner(admin);
    const orders: SeededOrder[] = [];
    for (const state of ALL_STATES) {
      const { order } = await compositeOrder(owner, state, {
        ...(state === "AWAITING_PAYMENT" ? { attempts: ["SUCCEEDED" as const] } : {}),
      });
      if (state === "CONFIRMED") {
        const [line] = order.entry;
        if (!line) throw new Error("fixture");
        await seedTicket(admin, order, { itemId: line.itemId, ordinal: 1 });
        await seedBinding(admin, order, {
          attemptNo: 1,
          completedAt: at(1),
          receiptUrl: RECEIPT("polling"),
          active: true,
        });
      }
      orders.push(order);
    }
    const watched = [
      "idempotency_records",
      "audit_events",
      "notification_requests",
      "checkout_attempts",
      "entry_tickets",
      "goods_order_items",
      "consistency_review_cases",
      "orders",
      "payment_bindings",
    ];
    const before = {
      rows: await fingerprintAllTables(admin),
      rewritten: await rewriteFingerprint(admin),
      counts: await counts(admin, watched),
    };
    for (const order of orders) {
      const app = appFor(owner);
      for (let i = 0; i < 20; i++) {
        // Half of the polls carry a query, as a Checkout return URL would (Q14(a): it is not read).
        const res = await app.get(
          order.ref,
          i % 2 === 0 ? "" : "?session_id=cs_test_synthetic_poll",
        );
        expect(res.status, `${order.ref} #${i}`).toBe(200);
      }
    }
    expect(await counts(admin, watched)).toEqual(before.counts);
    expect(await fingerprintAllTables(admin)).toEqual(before.rows);
    expect(await rewriteFingerprint(admin)).toEqual(before.rewritten);
    // Counters and updated_at in particular (they are in the row text above): the Order, its Allocations, its Goods item.
    const states = (
      await admin.query("SELECT state FROM app.orders WHERE id = ANY($1::bigint[]) ORDER BY id", [
        orders.map((order) => order.id),
      ])
    ).rows.map((row) => row.state);
    expect(states).toEqual([...ALL_STATES]);
  });
});

describe("TC-PAY-BRW-003-201 the answer follows the Order's state, and only a CONFIRMED Order shows a result (API-ORD-003, PAY-BRW-001 / 003, BR-ORD-004, BR-GDS-005)", () => {
  it("TC-PAY-BRW-003-201 each of the seven states answers 200 with the §31 outcome; a state other than CONFIRMED shows receipt null and empty entitlements even though a Ticket, a Goods Order Item and a completed Binding with a URL exist; ?session_id=... changes nothing", async () => {
    const owner = await seedOwner(admin);
    for (const state of ALL_STATES) {
      const { order } = await compositeOrder(owner, state);
      const [line] = order.entry;
      if (!line) throw new Error("fixture");
      const ticket = await seedTicket(admin, order, { itemId: line.itemId, ordinal: 1 });
      await seedBinding(admin, order, {
        attemptNo: 1,
        completedAt: at(1),
        receiptUrl: RECEIPT(`state-${state.toLowerCase()}`),
        active: true,
      });
      const goodsRef = [...(await goodsItemRefs(admin, order.id)).values()];
      expect(goodsRef, state).toHaveLength(1);
      const rowsBefore = await fingerprintAllTables(admin);

      for (const query of ["", "?session_id=cs_test_synthetic_paid&status=success"]) {
        const res = await appFor(owner).get(order.ref, query);
        expect(res.status, `${state} ${query}`).toBe(200);
        const data = await dataOf(res);
        expect([data.state, data.outcome], `${state} ${query}`).toEqual([state, OUTCOME_OF[state]]);
        if (state === "CONFIRMED") {
          expect(data.receipt).toEqual({ url: RECEIPT("state-confirmed") });
          expect(data.entitlements).toEqual({
            entry_ticket_refs: [ticket],
            reservation_ref: null,
            goods_item_refs: goodsRef,
          });
        } else {
          expect(data.receipt, state).toBeNull();
          expect(data.entitlements, state).toEqual({
            entry_ticket_refs: [],
            reservation_ref: null,
            goods_item_refs: [],
          });
        }
      }
      expect(await fingerprintAllTables(admin), state).toEqual(rowsBefore);
    }
  });

  it("TC-PAY-BRW-003-201 REVIEW_REQUIRED is a readable resource: 200 and outcome REVIEW_REQUIRED, never CONFIRMED or an error", async () => {
    const owner = await seedOwner(admin);
    const order = await entryOnlyOrder(owner, "REVIEW_REQUIRED");
    const res = await appFor(owner).get(order.ref);
    expect(res.status).toBe(200);
    const data = await dataOf(res);
    expect([data.state, data.outcome]).toEqual(["REVIEW_REQUIRED", "REVIEW_REQUIRED"]);
  });
});

describe("TC-API-008-001 notification_summary (SPEC-110 §31, SPEC-120 §7.2, EML-NTF-003, plan O-24)", () => {
  type Purpose = "ENTRY_TICKET_PURCHASE" | "GOODS_PURCHASE" | "ENTRY_GOODS_PURCHASE";
  const PURPOSES: Purpose[] = ["ENTRY_TICKET_PURCHASE", "GOODS_PURCHASE", "ENTRY_GOODS_PURCHASE"];
  const OTHER: Record<Purpose, NotificationTypeName> = {
    ENTRY_TICKET_PURCHASE: "GOODS_PURCHASE_CONFIRMED",
    GOODS_PURCHASE: "ENTRY_PURCHASE_CONFIRMED",
    ENTRY_GOODS_PURCHASE: "ENTRY_PURCHASE_CONFIRMED",
  };
  let owner: Owner;
  beforeAll(async () => {
    owner = await seedOwner(admin);
    // Another Order of the same owner with every kind of request: it must never reach another Order's summary.
    const decoy = await entryOnlyOrder(owner, "CONFIRMED");
    await seedNotification(admin, decoy, "ENTRY_PURCHASE_CONFIRMED", "FAILED_RETRYABLE");
    await seedNotification(admin, decoy, "ENTRY_PURCHASE_CONFIRMED", "PENDING");
  });

  async function orderOf(purpose: Purpose, state: OrderStateName): Promise<SeededOrder> {
    if (purpose === "ENTRY_TICKET_PURCHASE") return entryOnlyOrder(owner, state);
    const goods = await seedGoodsLine(admin, eventId, { unitAmount: 800, name: "synthetic-goods" });
    if (purpose === "GOODS_PURCHASE")
      return seedOrder(admin, { profile: owner, state, goods: [{ goods, quantity: 1 }] });
    return (await compositeOrder(owner, state)).order;
  }
  async function summaryOf(
    purpose: Purpose,
    state: OrderStateName,
    rows: [NotificationTypeName, NotificationStateName][],
  ) {
    const order = await orderOf(purpose, state);
    for (const [type, notificationState] of rows)
      await seedNotification(admin, order, type, notificationState);
    const res = await appFor(owner).get(order.ref);
    expect(res.status).toBe(200);
    const text = await res.clone().text();
    expect(text).not.toContain("synthetic-render-marker");
    const data = await dataOf(res);
    return { data, order, text };
  }

  for (const purpose of PURPOSES) {
    const own = CONFIRMATION_TYPE[purpose] as NotificationTypeName;
    const other = OTHER[purpose];
    const table: [
      string,
      OrderStateName,
      [NotificationTypeName, NotificationStateName][],
      string,
    ][] = [
      [
        "a FAILED_RETRYABLE request",
        "CONFIRMED",
        [[own, "FAILED_RETRYABLE"]],
        "ATTENTION_REQUIRED",
      ],
      ["a PENDING request", "CONFIRMED", [[own, "PENDING"]], "PENDING"],
      ["a SENT request", "CONFIRMED", [[own, "SENT"]], "SENT"],
      [
        "only CANCELED requests (a missing request, not a suppression)",
        "CONFIRMED",
        [[own, "CANCELED"]],
        "ATTENTION_REQUIRED",
      ],
      ["no request at all", "CONFIRMED", [], "ATTENTION_REQUIRED"],
      ["no request before payment", "AWAITING_PAYMENT", [], "NONE"],
      [
        "FAILED_RETRYABLE and SENT",
        "CONFIRMED",
        [
          [own, "SENT"],
          [own, "FAILED_RETRYABLE"],
        ],
        "ATTENTION_REQUIRED",
      ],
      [
        "PENDING and SENT",
        "CONFIRMED",
        [
          [own, "SENT"],
          [own, "PENDING"],
        ],
        "PENDING",
      ],
      [
        "CANCELED and SENT",
        "CONFIRMED",
        [
          [own, "CANCELED"],
          [own, "SENT"],
        ],
        "SENT",
      ],
      [
        "a SENT request of another Purpose's type only",
        "CONFIRMED",
        [[other, "SENT"]],
        "ATTENTION_REQUIRED",
      ],
      [
        "a FAILED_RETRYABLE request of another Purpose's type only",
        "AWAITING_PAYMENT",
        [[other, "FAILED_RETRYABLE"]],
        "NONE",
      ],
    ];
    for (const [label, state, rows, status] of table)
      it(`TC-API-008-001 ${purpose} ${state}, ${label}: ${status}`, async () => {
        const { data } = await summaryOf(purpose, state, rows);
        expect(data.notification_summary).toEqual({ status });
        expect(data.state).toBe(state);
      });
  }

  it("TC-API-008-001 the summary names the status only: no recipient, body, Provider field or request state is in the answer", async () => {
    const own = CONFIRMATION_TYPE.ENTRY_TICKET_PURCHASE as NotificationTypeName;
    const { data, text } = await summaryOf("ENTRY_TICKET_PURCHASE", "CONFIRMED", [
      [own, "FAILED_RETRYABLE"],
    ]);
    expect(Object.keys(data.notification_summary ?? {})).toEqual(["status"]);
    expect(text).not.toContain("FAILED_RETRYABLE");
    expect(text).not.toContain("recipient");
    expect(text).not.toContain("render_context");
  });

  const codes: [string, string | undefined][] = [
    ["an error with no SQLSTATE", undefined],
    ["XX000", "XX000"],
    ["42501 (a missing privilege)", "42501"],
    ["57014 (a statement timeout)", "57014"],
    ["08006 (a lost connection)", "08006"],
    ["P0001", "P0001"],
  ];
  for (const [label, code] of codes)
    it(`TC-API-008-001 (i) the notification statement alone fails with ${label}: 200, notification_summary null and every other field as it is without the fault (a partial failure, not 503, and not a guessed NONE / SENT)`, async () => {
      const own = CONFIRMATION_TYPE.ENTRY_TICKET_PURCHASE as NotificationTypeName;
      const order = await entryOnlyOrder(owner, "CONFIRMED");
      await seedNotification(admin, order, own, "SENT");
      const baseline = await dataOf(await appFor(owner).get(order.ref));
      expect(baseline.notification_summary).toEqual({ status: "SENT" });

      const fault = failingStatement(runtime.pool, /notification_requests/i, sqlstateError(code));
      const events: LogEvent[] = [];
      observeDatabase(fault.pool, { log: (event) => events.push(event) });
      const before = await fingerprintAllTables(admin);
      const res = await appFor(owner, fault.pool).get(order.ref);
      expect(res.status).toBe(200);
      const data = await dataOf(res);
      expect(data.notification_summary).toBeNull();
      expect({ ...data, notification_summary: undefined }).toEqual({
        ...baseline,
        notification_summary: undefined,
      });
      expect(fault.fired()).toBe(1);
      expect(fault.statements().length).toBeGreaterThanOrEqual(2);
      expect(await fingerprintAllTables(admin)).toEqual(before);
      // Only a statement timeout is observed, once, under the statement's own name (OBS-DB-002).
      const timeouts = events.filter(
        (event) => event.event_name === "reliability.timeout.occurred",
      );
      if (code === "57014")
        expect(timeouts).toEqual([
          expect.objectContaining({
            query_name: "owner_orders.read_notification_summary",
            sqlstate: "57014",
          }),
        ]);
      else expect(timeouts).toEqual([]);
    });

  it("TC-API-008-001 (ii) a real statement timeout on the notification table alone (the administrator holds ACCESS EXCLUSIVE on app.notification_requests) is 200 with null, one 57014 observation, and the same pool answers normally once the lock is gone", async () => {
    const own = CONFIRMATION_TYPE.ENTRY_TICKET_PURCHASE as NotificationTypeName;
    const order = await entryOnlyOrder(owner, "CONFIRMED");
    await seedNotification(admin, order, own, "SENT");
    const application = "r39x-2e1a-notification-timeout";
    const pool = runtimePool(url as string, ca, 2, {
      statementMs: 1500,
      lockMs: 0,
      applicationName: application,
    });
    try {
      const events: LogEvent[] = [];
      observeDatabase(pool, { log: (event) => events.push(event) });
      const app = appFor(owner, pool);
      const res = await readBlockedBy(
        admin,
        "app.notification_requests",
        application,
        () => app.get(order.ref),
        connect,
      );
      expect(res.status).toBe(200);
      const data = await dataOf(res);
      expect(data.notification_summary).toBeNull();
      expect(data.order_ref).toBe(order.ref);
      expect(data.state).toBe("CONFIRMED");
      expect(events.filter((event) => event.event_name === "reliability.timeout.occurred")).toEqual(
        [
          expect.objectContaining({
            query_name: "owner_orders.read_notification_summary",
            sqlstate: "57014",
            failure_class: "TEMPORARY_FAILURE",
          }),
        ],
      );
      expect(JSON.stringify(events)).not.toContain("canceling statement");
      const again = await dataOf(await app.get(order.ref));
      expect(again.notification_summary).toEqual({ status: "SENT" });
    } finally {
      await pool.end();
    }
  });

  it("TC-API-008-001 the partial failure does not bypass the owner lookup or a failure of the Order itself: another Profile's Order is 404 (the notification statement is never sent), and with app.orders locked the whole read is 503 DATABASE_TEMPORARY_FAILURE, not a 200 with null", async () => {
    const own = CONFIRMATION_TYPE.ENTRY_TICKET_PURCHASE as NotificationTypeName;
    const other = await seedOwner(admin);
    const order = await entryOnlyOrder(owner, "CONFIRMED");
    await seedNotification(admin, order, own, "SENT");
    const fault = failingStatement(runtime.pool, /notification_requests/i, sqlstateError("XX000"));
    const foreign = await appFor(other, fault.pool).get(order.ref);
    expect(foreign.status).toBe(404);
    expect(fault.fired()).toBe(0);

    const application = "r39x-2e1a-order-timeout-in-notification-case";
    const pool = runtimePool(url as string, ca, 2, {
      statementMs: 1500,
      lockMs: 0,
      applicationName: application,
    });
    try {
      const app = appFor(owner, pool);
      const res = await readBlockedBy(
        admin,
        "app.orders",
        application,
        () => app.get(order.ref),
        connect,
      );
      expect(res.status).toBe(503);
      const body = (await res.json()) as { data?: unknown; error: { code: string } };
      expect(body.error.code).toBe("DATABASE_TEMPORARY_FAILURE");
      expect(body).not.toHaveProperty("data");
    } finally {
      await pool.end();
    }
  });
});

describe("TC-REL-DB-009-007 a failure of the Order read is a 503, never a 404 or a 200 (API-ORD-003, REL-DB-009, REL-DB-010, SPEC-110 §31 / §51)", () => {
  it("TC-REL-DB-009-007 (a) a Pool that cannot connect (a closed loopback port) answers 503 DATABASE_TEMPORARY_FAILURE, retryable, with no data, and a bad connection is not an unknown Order", async () => {
    const owner = await seedOwner(admin);
    const order = await entryOnlyOrder(owner, "CONFIRMED");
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
      const res = await appFor(owner, pool).get(order.ref);
      expect(res.status).toBe(503);
      expect(res.headers.get("Cache-Control")).toBe("no-store, private, max-age=0");
      const body = (await res.json()) as {
        data?: unknown;
        error: { code: string; retryable: boolean };
      };
      expect(body.error).toMatchObject({ code: "DATABASE_TEMPORARY_FAILURE", retryable: true });
      expect(body).not.toHaveProperty("data");
    } finally {
      await pool.end();
    }
    expect(await fingerprintAllTables(admin)).toEqual(before);
  });

  it("TC-REL-DB-009-007 (b) with app.orders held in ACCESS EXCLUSIVE MODE by the administrator and a short statement_timeout, the Order statement is cancelled (57014): 503 DATABASE_TEMPORARY_FAILURE with one timeout observation, not a null-summary 200, and the pool answers normally once the lock is gone", async () => {
    const owner = await seedOwner(admin);
    const order = await entryOnlyOrder(owner, "CONFIRMED");
    const application = "r39x-2e1a-order-timeout";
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
      const res = await readBlockedBy(
        admin,
        "app.orders",
        application,
        () => app.get(order.ref),
        connect,
      );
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
            query_name: "owner_orders.read_order",
            sqlstate: "57014",
            failure_class: "TEMPORARY_FAILURE",
          }),
        ],
      );
      expect(JSON.stringify(events)).not.toContain("canceling statement");
      expect(await fingerprintAllTables(admin)).toEqual(before);
      const again = await app.get(order.ref);
      expect(again.status).toBe(200);
      expect((await dataOf(again)).order_ref).toBe(order.ref);
    } finally {
      await pool.end();
    }
  });
});
