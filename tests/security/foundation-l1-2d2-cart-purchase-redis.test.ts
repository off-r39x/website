// PR-L1-2d-2 C1 (TC-API-004-309, G5 against a real Redis): API-PUR-CART-001's Stage 3 position and counters on the real
// shared rate limit store (SEC-ABU-013, SEC-ABU-015, SEC-ABU-029, API-RLC-006, TST-RLM-001 / 002 / 004). TEST_REDIS_URL is
// mandatory: a missing or unreachable Redis fails, it never skips. The name matches security/foundation-*redis.test.ts, so
// the backend config runs it one file at a time in its own project and the unit run (`pnpm test:unit`) does not collect
// it. The database is not under test here: the Cart purchase store, the pre-check store and the Checkout port are
// recording doubles (TC-API-004-001 / 310 are the real-PostgreSQL proof). Every case has its own references and Auth
// Subject, so no counter is shared between cases (the key version is unique per session, too). Written before the route
// exists: until PR-L1-2d-2 C4 the Cart route is 404 and no counter is written.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createVerificationGate } from "../../apps/api/src/api/rate-limit.ts";
import { createRedisRateLimitStore } from "../../packages/rate-limit-redis/src/index.ts";
import {
  createCounterKeyFactory,
  createRateLimiter,
  parseRateLimitConfig,
  type RateLimitStore,
} from "../../packages/security/src/index.ts";
import {
  createRecordingPurchaseEligibilityStore,
  entryRow,
  goodsRow,
} from "../harness/api/purchase-eligibility.ts";
import {
  cartCreated,
  cartRejected,
  errorOf,
  purchaseStartRig,
  ref,
} from "../harness/api/purchase-start-rig.ts";
import { ceilingConfigText, TEST_HMAC_KEY, testAuthSubjectRef } from "../harness/rate-limit/api.ts";
import { openRedisTestSession, type RedisTestSession } from "../harness/rate-limit/redis.ts";

let session: RedisTestSession;
const stores: RateLimitStore[] = [];
beforeAll(async () => {
  session = await openRedisTestSession();
});
afterAll(async () => {
  for (const store of stores) await store.close();
  await session.close();
});

let sequence = 0;
/** Fresh Offering and Goods references and a fresh Auth Subject for one case. */
function fresh() {
  sequence += 1;
  return {
    offering: ref(0x6000 + sequence),
    goods: ref(0x7000 + sequence),
    second: ref(0x8000 + sequence),
    subject: ref(0x9000 + sequence),
  };
}
const resourceLimit = (limit: number) => ({
  purchase_checkout: {
    burst_limit: 3,
    sustained_limit: 12,
    additional: { "purchase_checkout.resource": { limit, window_seconds: 60 } },
  },
});

/** An app on the real store; `url` may point at a Redis that is not there (a stopped store). */
function build(options: { limit?: number; url?: string; known?: "all" | "none" | "entry" }) {
  const real = createRedisRateLimitStore({ url: options.url ?? session.url, deadlineMs: 500 });
  stores.push(real);
  const limiter = createRateLimiter({
    store: real,
    config: parseRateLimitConfig(
      ceilingConfigText(options.limit === undefined ? {} : resourceLimit(options.limit)),
    ),
    hmacKey: TEST_HMAC_KEY,
    hmacKeyVersion: session.keyVersion,
  });
  const c = fresh();
  const known = options.known ?? "all";
  const eligibility = createRecordingPurchaseEligibilityStore({
    entries:
      known === "none"
        ? []
        : [
            entryRow({ publicRef: c.offering, purchaseLimit: 5 }),
            entryRow({ publicRef: c.second, purchaseLimit: 5 }),
          ],
    goods: known === "all" ? [goodsRow({ publicRef: c.goods, purchaseLimit: 5 })] : [],
    karaoke: [],
  });
  const rig = purchaseStartRig({
    eligibility,
    subject: c.subject,
    rateLimit: {
      limiter,
      trustedProxyHops: 0,
      authSubjectRef: testAuthSubjectRef,
      gate: createVerificationGate(),
    },
  });
  const keyFactory = createCounterKeyFactory(TEST_HMAC_KEY, session.keyVersion);
  const counter = (kind: "offering_ref" | "goods_ref", reference: string) =>
    session.redis.zcard(
      keyFactory.key("purchase_checkout.resource", "resource", `${kind}\0${reference}`),
    );
  const items = (...parts: ("entry" | "second" | "goods")[]) =>
    parts.map((part) =>
      part === "goods"
        ? { kind: "GOODS", goods_ref: c.goods, quantity: 1 }
        : { kind: "ENTRY", offering_ref: part === "entry" ? c.offering : c.second, quantity: 2 },
    );
  return { ...rig, counter, items, ids: c };
}

describe("TC-API-004-309 the pre-check decides whether the resource counters are touched (SEC-ABU-029 (3), API-RLC-006)", () => {
  it("TC-API-004-309 Items the pre-check finds no row for create no counter key (neither an Offering's nor a Goods'); the repository's 409 with item_failures is the response", async () => {
    const r = build({ known: "none" });
    r.cartStore.respond(
      cartRejected(
        { kind: "ENTRY", targetRef: r.ids.offering, reasons: ["NOT_PUBLIC_OR_NOT_FOUND"] },
        { kind: "GOODS", targetRef: r.ids.goods, reasons: ["NOT_PUBLIC_OR_NOT_FOUND"] },
      ),
    );
    const res = await r.postCart({ items: r.items("entry", "goods") });
    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe("STATE_CONFLICT");
    expect(await r.counter("offering_ref", r.ids.offering)).toBe(0);
    expect(await r.counter("goods_ref", r.ids.goods)).toBe(0);
    expect(r.cartStore.calls).toHaveLength(1);
    expect(r.checkout.calls).toEqual([]);
  });

  it("TC-API-004-309 one unknown Item among purchasable ones records no counter for any Item (the pre-check judges every Item before Stage 3)", async () => {
    const r = build({ known: "entry" });
    r.cartStore.respond(
      cartRejected({ kind: "GOODS", targetRef: r.ids.goods, reasons: ["NOT_PUBLIC_OR_NOT_FOUND"] }),
    );
    const res = await r.postCart({ items: r.items("entry", "second", "goods") });
    expect(res.status).toBe(409);
    expect(await r.counter("offering_ref", r.ids.offering)).toBe(0);
    expect(await r.counter("offering_ref", r.ids.second)).toBe(0);
    expect(await r.counter("goods_ref", r.ids.goods)).toBe(0);
  });

  it("TC-API-004-309 a Cart of purchasable Items records one counter entry per distinct resource in one evaluation, whatever the quantity; the Offering and the Goods keep separate counters", async () => {
    const r = build({});
    expect((await r.postCart({ items: r.items("entry", "second", "goods") })).status).toBe(201);
    expect(await r.counter("offering_ref", r.ids.offering)).toBe(1);
    expect(await r.counter("offering_ref", r.ids.second)).toBe(1);
    expect(await r.counter("goods_ref", r.ids.goods)).toBe(1);
    expect(
      (
        await r.postCart(
          { items: r.items("entry") },
          { "Idempotency-Key": "synthetic-key-0000000002" },
        )
      ).status,
    ).toBe(201);
    expect(await r.counter("offering_ref", r.ids.offering)).toBe(2);
    expect(await r.counter("offering_ref", r.ids.second)).toBe(1);
  });
});

describe("TC-API-004-309 the shared limit is one atomic evaluation and stops the purchase before the Transaction (SEC-ABU-013, SEC-ABU-029, API-RLC-006, TST-RLM-004)", () => {
  it("TC-API-004-309 when the last Item's counter is full the whole Cart is 429 with Retry-After and every key keeps its value (the earlier Items are not recorded); the repository and the port are not reached again", async () => {
    const r = build({ limit: 1 });
    // Fill the Goods counter only.
    expect((await r.postCart({ items: r.items("goods") })).status).toBe(201);
    expect(await r.counter("goods_ref", r.ids.goods)).toBe(1);
    const refused = await r.postCart(
      { items: r.items("entry", "second", "goods") },
      { "Idempotency-Key": "synthetic-key-0000000002" },
    );
    expect(refused.status).toBe(429);
    expect(refused.headers.get("Retry-After")).toMatch(/^[1-9]\d*$/);
    expect(await errorOf(refused)).toMatchObject({
      code: "RATE_LIMIT_EXCEEDED",
      retryable: true,
      details: null,
    });
    expect(await r.counter("offering_ref", r.ids.offering)).toBe(0);
    expect(await r.counter("offering_ref", r.ids.second)).toBe(0);
    expect(await r.counter("goods_ref", r.ids.goods)).toBe(1);
    expect(r.cartStore.calls).toHaveLength(1);
    expect(r.checkout.calls).toHaveLength(1);
  });

  it("TC-API-004-309 a counter is per resource: a Cart of other resources is not limited by a full counter", async () => {
    const r = build({ limit: 1 });
    expect((await r.postCart({ items: r.items("entry") })).status).toBe(201);
    expect(
      (
        await r.postCart(
          { items: r.items("entry") },
          { "Idempotency-Key": "synthetic-key-0000000002" },
        )
      ).status,
    ).toBe(429);
    expect(
      (
        await r.postCart(
          { items: r.items("second") },
          { "Idempotency-Key": "synthetic-key-0000000003" },
        )
      ).status,
    ).toBe(201);
    expect(await r.counter("offering_ref", r.ids.second)).toBe(1);
  });

  it("TC-API-004-309 a mixed-currency defect after a passed Stage 3 is a 500 and the counters stay recorded; the Cart that is not purchasable records nothing (TST-RLM-004 (i) (ii))", async () => {
    const mixed = build({});
    mixed.cartStore.throws(new Error("An Order has one currency"));
    const res = await mixed.postCart({ items: mixed.items("entry", "goods") });
    expect(res.status).toBe(500);
    expect(await mixed.counter("offering_ref", mixed.ids.offering)).toBe(1);
    expect(await mixed.counter("goods_ref", mixed.ids.goods)).toBe(1);
    const unsellable = build({});
    unsellable.eligibility.set({
      entries: [entryRow({ publicRef: unsellable.ids.offering, purchaseLimit: 5 })],
      goods: [
        goodsRow({
          publicRef: unsellable.ids.goods,
          saleControlState: "SUSPENDED",
          purchaseLimit: 5,
        }),
      ],
    });
    unsellable.cartStore.throws(new Error("An Order has one currency"));
    const second = await unsellable.postCart({ items: unsellable.items("entry", "goods") });
    expect(second.status).toBe(500);
    expect(await unsellable.counter("offering_ref", unsellable.ids.offering)).toBe(0);
    expect(await unsellable.counter("goods_ref", unsellable.ids.goods)).toBe(0);
  });

  it("TC-API-004-309 a store that cannot be reached is 503 TEMPORARY_UNAVAILABLE (retryable), not a 429 and not a pass; the repository and the port are not reached", async () => {
    const r = build({ url: "redis://127.0.0.1:1" });
    r.cartStore.respond(cartCreated());
    const res = await r.postCart({ items: r.items("entry", "goods") });
    expect(res.status).toBe(503);
    expect(await errorOf(res)).toMatchObject({
      code: "TEMPORARY_UNAVAILABLE",
      retryable: true,
      details: null,
    });
    expect(r.cartStore.calls).toEqual([]);
    expect(r.checkout.calls).toEqual([]);
    expect(await r.counter("offering_ref", r.ids.offering)).toBe(0);
  });
});
