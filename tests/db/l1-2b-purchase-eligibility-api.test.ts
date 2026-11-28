// PR-L1-2b C1 (TC-API-005-208, G4 on a real PostgreSQL 17): API-PUR-ELG-001 from an HTTP request to the database
// as in tests/db/l2-3-public-read-api.test.ts: createApp with createPurchaseEligibilityRepository on the
// app_api_runtime role (verified TLS) and the in-memory rate limit; the Principal source is a stub (the real
// Neon Auth is not under test; the Business Profile it names is a real row). SPEC-110 §28, SEC-API-029,
// BR-SAL-005 / 006, DB-ENT-003, DEV-DB-008. The business database must be identical before and after (every
// table, every row), no lock is taken, another Profile's consumption reaches the answer only through the
// counters, and the answer is an instant judgement (a later purchase changes a later answer).
// Needs TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them. Synthetic data only.
//
// The runtime role's SELECT on the six consumption tables (orders, entry_sales_allocations, goods_order_items,
// goods_sales_allocations, karaoke_holds, karaoke_reservations) comes from migration 0011 (the separate
// permission PR, OI-1). The privilege is deliberately not worked around here (no admin pool): without the
// grant the cases fail with 42501. Instants come from the database clock (dbNow), not the test machine's.
// With no purchase start route registered (UCR-110-004), every existing target also has SALES_STOPPED.
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { performance } from "node:perf_hooks";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../apps/api/src/api/app.ts";
import type { PrincipalRecord } from "../../packages/auth/src/index.ts";
import {
  createDatabase,
  createPurchaseEligibilityRepository,
} from "../../packages/db/src/index.ts";
import { prepareFoundationDatabase } from "../harness/db/foundation.ts";
import {
  dbNow,
  fingerprintAllTables,
  giveEntryAllocation,
  giveGoodsAllocation,
  giveKaraokeHold,
  HOUR,
  inPeriod,
  insertEligibilityEvent,
  insertGoodsRow,
  insertOfferingRow,
  insertProfile,
  insertSalesConfiguration,
  insertScope,
  insertSlotRow,
  resetEligibilityRows,
} from "../harness/db/purchase-eligibility-rows.ts";
import { createTestRateLimit, peer } from "../harness/rate-limit/api.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

const WEB = "https://web.example.test";
const API = "https://api.example.test";
const PATH = "/api/v1/self/purchases/eligibility";
const ref = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const EVENT_REF = ref(0xe1);
const ME_SUBJECT = ref(0xa1);
const OTHER_SUBJECT = ref(0xa2);
const ME_REF = ref(0xa3);
const OTHER_REF = ref(0xa4);
const GOOD = "e30.e30.c2ln";
const ENTRY_LIMIT = ref(0x11);
const ENTRY_SOLD_OUT = ref(0x12);
const ENTRY_SHORT = ref(0x13);
const ENTRY_LATER = ref(0x14);
const GOODS_REF = ref(0x21);
const SLOT_REF = ref(0x31);
const MISSING_REF = ref(0x1f);

let admin: Client;
let runtime: ReturnType<typeof createDatabase>;
const ctx = { eventId: "", me: "", other: "" };
/** The database clock (ms), read once per case; every instant below is positioned relative to it. */
let clock = 0;

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  const runtimeUrl = new URL(url as string);
  runtimeUrl.username = "app_api_runtime";
  runtimeUrl.password = "";
  runtimeUrl.search = "";
  runtime = createDatabase({
    connectionString: runtimeUrl.href,
    environment: "test",
    service: "api",
    ca: await readFile(caPath as string, "utf8"),
  });
});
afterAll(async () => {
  await runtime?.close();
  await admin?.end();
});
beforeEach(async () => {
  clock = (await dbNow(admin)).getTime();
  await resetEligibilityRows(admin);
  ctx.eventId = await insertEligibilityEvent(admin, EVENT_REF);
  ctx.me = await insertProfile(admin, { authSubject: ME_SUBJECT, ref: ME_REF });
  ctx.other = await insertProfile(admin, { authSubject: OTHER_SUBJECT, ref: OTHER_REF });
});

type Who = "me" | "other" | "no_profile";
const principalOf = (who: Who): PrincipalRecord => {
  const subject = who === "other" ? OTHER_SUBJECT : ME_SUBJECT;
  return {
    directory: { authSubject: subject, emailVerified: true },
    profile:
      who === "no_profile"
        ? null
        : { id: "1", publicRef: who === "other" ? OTHER_REF : ME_REF, authSubject: subject },
    roles: [],
  };
};

/** A fresh app (and so a fresh in-memory rate limit) on the given pool. */
function makeApp(pool: Pool = runtime.pool, who: Who = "me") {
  const trs = createTestRateLimit();
  const app = createApp({
    webOrigin: WEB,
    ready: async () => true,
    rateLimit: trs.rateLimit,
    auth: {
      verifier: { verify: async () => ({ subject: who === "other" ? OTHER_SUBJECT : ME_SUBJECT }) },
      store: { findByAuthSubject: async () => principalOf(who) },
    },
    ...{ purchaseEligibility: createPurchaseEligibilityRepository(pool) },
  });
  return {
    post: (body: unknown, headers: Record<string, string> = {}) =>
      app.request(
        `${API}${PATH}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${GOOD}`,
            Origin: WEB,
            "Content-Type": "application/json",
            ...headers,
          },
          body: JSON.stringify(body),
        },
        peer(),
      ),
  };
}
const item = (kind: "ENTRY" | "GOODS" | "KARAOKE", targetRef: string, quantity = 1) => ({
  kind,
  target_ref: targetRef,
  requested_quantity: quantity,
});
const itemsOf = async (res: Response) =>
  ((await res.json()) as { data: { items: Record<string, unknown>[] } }).data.items;
const errorOf = async (res: Response) =>
  ((await res.json()) as { error: { code: string; retryable: boolean; details: unknown } }).error;
const STOPPED = (kind: string, targetRef: string, extra: string[] = []) => ({
  kind,
  target_ref: targetRef,
  purchasable: false,
  reasons: ["SALES_STOPPED", ...extra],
  max_purchasable_quantity: 0,
});

/** One of each kind, in period and for sale, plus consumption of both Profiles. */
async function seedWorld() {
  const entry = await insertOfferingRow(admin, ctx.eventId, {
    ref: ENTRY_LIMIT,
    ...inPeriod(clock),
    capacity: 20,
    held: 1,
    committed: 2,
    purchaseLimit: 3,
  });
  await giveEntryAllocation(admin, {
    profileId: ctx.me,
    offeringId: entry,
    quantity: 1,
    state: "HELD",
  });
  await giveEntryAllocation(admin, {
    profileId: ctx.me,
    offeringId: entry,
    quantity: 2,
    state: "COMMITTED",
  });
  const goods = await insertGoodsRow(admin, ctx.eventId, {
    ref: GOODS_REF,
    ...inPeriod(clock),
    inventory: { capacity: 10, held: 1, committed: 0 },
  });
  await giveGoodsAllocation(admin, {
    profileId: ctx.me,
    goodsId: goods,
    quantity: 1,
    state: "HELD",
  });
  const config = await insertSalesConfiguration(admin, ctx.eventId, {
    ref: ref(0x41),
    ...inPeriod(clock),
  });
  const slot = await insertSlotRow(admin, {
    ref: SLOT_REF,
    scopeId: await insertScope(admin, ctx.eventId),
    configurationId: config,
    usageEnd: clock + 5 * HOUR,
  });
  await giveKaraokeHold(admin, { profileId: ctx.other, slotId: slot, state: "ACTIVE" });
}

describe("TC-API-005-208 the business database is identical after any request (SEC-API-029, API-IDM-003, DEV-API-005)", () => {
  it("TC-API-005-208 every table of the app schema has the same content after answered requests, with an Idempotency-Key, and app.idempotency_records stays empty", async () => {
    await seedWorld();
    const before = await fingerprintAllTables(admin);
    const app = makeApp();
    const key = { "Idempotency-Key": "00000000-0000-4000-8000-0000000000b1" };
    const body = {
      items: [
        item("ENTRY", ENTRY_LIMIT),
        item("GOODS", GOODS_REF),
        item("KARAOKE", SLOT_REF),
        item("ENTRY", MISSING_REF),
      ],
    };
    for (const headers of [key, key, {}]) expect((await app.post(body, headers)).status).toBe(200);
    expect(await fingerprintAllTables(admin)).toEqual(before);
    const records = await admin.query("SELECT count(*)::int AS n FROM app.idempotency_records");
    expect(records.rows[0].n).toBe(0);
  });

  it("TC-API-005-208 refused and failed requests change nothing either, and an unresolved Profile gets 409 and is not provisioned", async () => {
    await seedWorld();
    const profilesBefore = (
      await admin.query("SELECT count(*)::int AS n FROM app.business_profiles")
    ).rows[0].n;
    const before = await fingerprintAllTables(admin);
    const invalid = await makeApp().post({ items: [] });
    expect(invalid.status).toBe(400);
    const unresolved = await makeApp(runtime.pool, "no_profile").post({
      items: [item("ENTRY", ENTRY_LIMIT)],
    });
    expect(unresolved.status).toBe(409);
    expect((await errorOf(unresolved)).code).toBe("STATE_CONFLICT");
    expect(await fingerprintAllTables(admin)).toEqual(before);
    expect(
      (await admin.query("SELECT count(*)::int AS n FROM app.business_profiles")).rows[0].n,
    ).toBe(profilesBefore);
  });

  it("TC-API-005-208 a Profile that the Principal names but the table lacks is 409 STATE_CONFLICT, not a purchasable answer and not a created row (OI-15)", async () => {
    await resetEligibilityRows(admin);
    ctx.eventId = await insertEligibilityEvent(admin, EVENT_REF);
    await insertOfferingRow(admin, ctx.eventId, {
      ref: ENTRY_LIMIT,
      ...inPeriod(clock),
      capacity: 20,
    });
    const res = await makeApp().post({ items: [item("ENTRY", ENTRY_LIMIT)] });
    expect(res.status).toBe(409);
    const error = await errorOf(res);
    expect(error).toMatchObject({ code: "STATE_CONFLICT", retryable: false, details: null });
    const rows = await admin.query("SELECT count(*)::int AS n FROM app.business_profiles");
    expect(rows.rows[0].n).toBe(0);
  });
});

describe("TC-API-005-208 no row lock is taken (API-PUR-ELG-001 DB / effects, SEC-ABU-029)", () => {
  it("TC-API-005-208 with every table the read touches held in EXCLUSIVE MODE by another session, the answer is 200 and prompt (a row lock or a write would wait and end in 55P03)", async () => {
    await seedWorld();
    const holder = new Client({ connectionString: url });
    await holder.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(
        `LOCK TABLE app.business_profiles, app.entry_ticket_offerings, app.goods, app.goods_inventory,
           app.karaoke_sales_configurations, app.karaoke_slots, app.orders, app.entry_sales_allocations,
           app.goods_order_items, app.goods_sales_allocations, app.karaoke_holds, app.karaoke_reservations
           IN EXCLUSIVE MODE`,
      );
      const started = performance.now();
      const res = await makeApp().post({
        items: [item("ENTRY", ENTRY_LIMIT), item("GOODS", GOODS_REF), item("KARAOKE", SLOT_REF)],
      });
      const elapsed = performance.now() - started;
      expect(res.status).toBe(200);
      expect(elapsed).toBeLessThan(800);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await holder.end();
    }
  });
});

describe("TC-API-005-208 the Purchase Limit is the Profile's own; another Profile's consumption acts only through the counters (BR-SAL-006)", () => {
  async function limitWorld() {
    const limit = await insertOfferingRow(admin, ctx.eventId, {
      ref: ENTRY_LIMIT,
      ...inPeriod(clock),
      capacity: 20,
      held: 1,
      committed: 2,
      purchaseLimit: 3,
    });
    await giveEntryAllocation(admin, {
      profileId: ctx.me,
      offeringId: limit,
      quantity: 1,
      state: "HELD",
    });
    await giveEntryAllocation(admin, {
      profileId: ctx.me,
      offeringId: limit,
      quantity: 2,
      state: "COMMITTED",
    });
    const soldOut = await insertOfferingRow(admin, ctx.eventId, {
      ref: ENTRY_SOLD_OUT,
      ...inPeriod(clock),
      capacity: 6,
      held: 6,
      purchaseLimit: 3,
    });
    await giveEntryAllocation(admin, {
      profileId: ctx.other,
      offeringId: soldOut,
      quantity: 6,
      state: "HELD",
    });
    const short = await insertOfferingRow(admin, ctx.eventId, {
      ref: ENTRY_SHORT,
      ...inPeriod(clock),
      capacity: 5,
      held: 4,
      purchaseLimit: 4,
    });
    await giveEntryAllocation(admin, {
      profileId: ctx.other,
      offeringId: short,
      quantity: 4,
      state: "HELD",
    });
  }
  const askAll = {
    items: [
      item("ENTRY", ENTRY_LIMIT),
      item("ENTRY", ENTRY_SOLD_OUT),
      item("ENTRY", ENTRY_SHORT, 2),
    ],
  };

  it("TC-API-005-208 own HELD + COMMITTED at the limit is PURCHASE_LIMIT_EXCEEDED; another Profile's HELD is SOLD_OUT / INSUFFICIENT_QUANTITY and never PURCHASE_LIMIT_EXCEEDED; each item has five keys", async () => {
    await limitWorld();
    const res = await makeApp().post(askAll);
    expect(res.status).toBe(200);
    expect(await itemsOf(res)).toEqual([
      STOPPED("ENTRY", ENTRY_LIMIT, ["PURCHASE_LIMIT_EXCEEDED"]),
      STOPPED("ENTRY", ENTRY_SOLD_OUT, ["SOLD_OUT"]),
      STOPPED("ENTRY", ENTRY_SHORT, ["INSUFFICIENT_QUANTITY"]),
    ]);
  });

  it("TC-API-005-208 the same questions asked as the other Profile differ only by that Profile's own counts: no extra key, and no count, reference or other Profile's data in the text", async () => {
    await limitWorld();
    const res = await makeApp(runtime.pool, "other").post(askAll);
    expect(res.status).toBe(200);
    const items = await itemsOf(res);
    // The first Offering is open to the other Profile (it consumed nothing there). On the other two it holds 6 of
    // a limit of 3 and 4 of a limit of 4 itself, so its own limit is exceeded there, besides the stock reasons.
    expect(items).toEqual([
      STOPPED("ENTRY", ENTRY_LIMIT),
      STOPPED("ENTRY", ENTRY_SOLD_OUT, ["SOLD_OUT", "PURCHASE_LIMIT_EXCEEDED"]),
      STOPPED("ENTRY", ENTRY_SHORT, ["INSUFFICIENT_QUANTITY", "PURCHASE_LIMIT_EXCEEDED"]),
    ]);
    for (const entry of items)
      expect(Object.keys(entry).sort()).toEqual([
        "kind",
        "max_purchasable_quantity",
        "purchasable",
        "reasons",
        "target_ref",
      ]);
    const text = JSON.stringify(items);
    for (const word of [
      "held",
      "committed",
      "profile",
      ME_REF,
      OTHER_REF,
      ME_SUBJECT,
      OTHER_SUBJECT,
    ])
      expect(text, word).not.toContain(word);
  });

  it("TC-API-005-208 a COMMITTED Allocation of a canceled Order still counts against the limit (DB-ENT-003)", async () => {
    const offering = await insertOfferingRow(admin, ctx.eventId, {
      ref: ENTRY_LIMIT,
      ...inPeriod(clock),
      capacity: 20,
      committed: 3,
      purchaseLimit: 3,
    });
    await giveEntryAllocation(admin, {
      profileId: ctx.me,
      offeringId: offering,
      quantity: 3,
      state: "COMMITTED",
      orderState: "CANCELED",
    });
    const res = await makeApp().post({ items: [item("ENTRY", ENTRY_LIMIT)] });
    expect(await itemsOf(res)).toEqual([
      STOPPED("ENTRY", ENTRY_LIMIT, ["PURCHASE_LIMIT_EXCEEDED"]),
    ]);
  });
});

describe("TC-API-005-208 the answer is an instant judgement (BR-SAL-005, the parallel-purchase case of the parent TST-API-005)", () => {
  it("TC-API-005-208 after another Profile's purchase takes the last stock, the next answer has SOLD_OUT where the first had not", async () => {
    const offering = await insertOfferingRow(admin, ctx.eventId, {
      ref: ENTRY_LATER,
      ...inPeriod(clock),
      capacity: 5,
      purchaseLimit: 5,
    });
    const app = makeApp();
    const ask = async () => itemsOf(await app.post({ items: [item("ENTRY", ENTRY_LATER)] }));
    expect(await ask()).toEqual([STOPPED("ENTRY", ENTRY_LATER)]);
    // The other Profile "buys" the whole stock: an Allocation and its counter, as the purchase would.
    await giveEntryAllocation(admin, {
      profileId: ctx.other,
      offeringId: offering,
      quantity: 5,
      state: "HELD",
    });
    await admin.query(
      "UPDATE app.entry_ticket_offerings SET held_quantity = 5 WHERE public_ref = $1",
      [ENTRY_LATER],
    );
    expect(await ask()).toEqual([STOPPED("ENTRY", ENTRY_LATER, ["SOLD_OUT"])]);
  });
});

describe("TC-API-005-208 with the real route registry every existing target is SALES_STOPPED, from real rows (UCR-110-004)", () => {
  it("TC-API-005-208 ENTRY, GOODS and KARAOKE in period, ENABLED, in stock and AVAILABLE answer SALES_STOPPED with a maximum of 0; a missing ref is NOT_PUBLIC_OR_NOT_FOUND only; the answer is private, no-store", async () => {
    await seedWorld();
    const res = await makeApp().post({
      items: [item("GOODS", GOODS_REF), item("KARAOKE", SLOT_REF), item("ENTRY", MISSING_REF)],
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await itemsOf(res)).toEqual([
      STOPPED("GOODS", GOODS_REF),
      STOPPED("KARAOKE", SLOT_REF),
      {
        kind: "ENTRY",
        target_ref: MISSING_REF,
        purchasable: false,
        reasons: ["NOT_PUBLIC_OR_NOT_FOUND"],
        max_purchasable_quantity: 0,
      },
    ]);
  });
});

describe("TC-API-005-208 failures that cannot be decided are failures (SPEC-110 §51, API-PUR-ELG-001 Safety)", () => {
  it("TC-API-005-208 an unreachable database is 503 DATABASE_TEMPORARY_FAILURE (retryable), not an empty or partial success", async () => {
    await seedWorld();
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
      const res = await makeApp(pool).post({ items: [item("ENTRY", ENTRY_LIMIT)] });
      expect(res.status).toBe(503);
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      const error = await errorOf(res);
      expect(error.code).toBe("DATABASE_TEMPORARY_FAILURE");
      expect(error.retryable).toBe(true);
    } finally {
      await pool.end();
    }
    expect(await fingerprintAllTables(admin)).toEqual(before);
  });

  it("TC-API-005-208 a Goods row whose Inventory row was deleted makes the whole request 503 TEMPORARY_UNAVAILABLE, with no item of the other targets", async () => {
    await seedWorld();
    await admin.query("DELETE FROM app.goods_sales_allocations");
    await admin.query("DELETE FROM app.goods_inventory");
    const before = await fingerprintAllTables(admin);
    const res = await makeApp().post({
      items: [item("ENTRY", ENTRY_LIMIT), item("GOODS", GOODS_REF), item("KARAOKE", SLOT_REF)],
    });
    expect(res.status).toBe(503);
    expect(await fingerprintAllTables(admin)).toEqual(before);
    const text = await res.text();
    const body = JSON.parse(text) as { data?: unknown; error: { code: string; details: unknown } };
    expect(body.error.code).toBe("TEMPORARY_UNAVAILABLE");
    expect(body.error.details).toBeNull();
    expect(body).not.toHaveProperty("data");
    expect(text).not.toContain("SALES_STOPPED");
  });
});
