// UCR-030-006 C1 (TC-RLM-004-297, G5 against a real Redis): a Cart (and an Entry purchase) whose read total is above
// 99,999,999 reaches Transaction A without evaluating or recording Stage 3, so five authenticated principals who send such
// requests over and over cannot fill the shared Stage 3 counter of a resource, and a legitimate purchase of the same resource
// afterwards is not answered 429 (SPEC-140 SEC-ABU-029 and section 99 item 18, SPEC-170 TST-RLM-004 (iii), SPEC-030
// BR-SAL-011, SPEC-110 section 24.1). TEST_REDIS_URL is mandatory: a missing or unreachable Redis fails, it never skips.
// The name matches security/foundation-*redis.test.ts, so the backend config runs it one file at a time in its own
// project and the unit run (`pnpm test:unit`) does not collect it. The database is not under test: the purchase stores, the
// pre-check store and the Checkout port are recording doubles (TC-API-004-210 / 312 are the real-PostgreSQL proof). The
// repository status of an over-limit total is named `total_over_limit` (plan S-2). Every case has its own references and Auth
// Subjects, so no counter is shared between cases (the key version is unique per session). Written before the implementation:
// until the pre-check applies the sum, every over-limit request is recorded in Stage 3 and the limit is spent.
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
  created,
  errorOf,
  purchaseStartRig,
  ref,
} from "../harness/api/purchase-start-rig.ts";
import { ceilingConfigText, TEST_HMAC_KEY, testAuthSubjectRef } from "../harness/rate-limit/api.ts";
import { openRedisTestSession, type RedisTestSession } from "../harness/rate-limit/redis.ts";

const OVER = { status: "total_over_limit" } as never;
const INT_MAX = 2147483647;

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
/** The Stage 3 limit of one resource: `limit` evaluations per 60 seconds (the other limits as in the other Redis files). */
const resourceLimit = (limit: number) => ({
  purchase_checkout: {
    burst_limit: 3,
    sustained_limit: 12,
    additional: { "purchase_checkout.resource": { limit, window_seconds: 60 } },
  },
});

/**
 * One shared limiter on the real store, and a rig per principal over the same references. `stageThree()` counts the Stage 3
 * resource evaluations that reached the real Redis store (the rig's own memory store is not used when a limiter is given).
 */
function world(limit: number) {
  sequence += 1;
  const real = createRedisRateLimitStore({ url: session.url, deadlineMs: 500 });
  stores.push(real);
  let stageThreeEvaluations = 0;
  const recording: RateLimitStore = {
    evaluate: (mode, rules, requestId) => {
      if (rules.some((rule) => rule.key.includes("purchase_checkout.resource")))
        stageThreeEvaluations += 1;
      return real.evaluate(mode, rules, requestId);
    },
    assertReady: () => real.assertReady(),
    close: () => real.close(),
  };
  const limiter = createRateLimiter({
    store: recording,
    config: parseRateLimitConfig(ceilingConfigText(resourceLimit(limit))),
    hmacKey: TEST_HMAC_KEY,
    hmacKeyVersion: session.keyVersion,
  });
  const ids = { offering: ref(0xa000 + sequence), goods: ref(0xb000 + sequence) };
  const keyFactory = createCounterKeyFactory(TEST_HMAC_KEY, session.keyVersion);
  const key = (kind: "offering_ref" | "goods_ref", reference: string) =>
    keyFactory.key("purchase_checkout.resource", "resource", `${kind}\0${reference}`);
  const observe = async () => ({
    offering: await session.redis.zrange(key("offering_ref", ids.offering), 0, -1, "WITHSCORES"),
    goods: await session.redis.zrange(key("goods_ref", ids.goods), 0, -1, "WITHSCORES"),
  });
  const rigFor = (n: number, unitAmount: string) => {
    const eligibility = createRecordingPurchaseEligibilityStore({
      entries: [
        entryRow({
          publicRef: ids.offering,
          unitAmount,
          purchaseLimit: INT_MAX,
          salesCapacity: INT_MAX,
        }),
      ],
      // Every target is purchasable at any requested quantity, so only the read total can make the pre-check skip Stage 3.
      goods: [
        goodsRow({
          publicRef: ids.goods,
          unitAmount,
          purchaseLimit: INT_MAX,
          inventory: { saleableCapacity: INT_MAX, heldQuantity: 0, committedQuantity: 0 },
        }),
      ],
      karaoke: [],
    });
    return purchaseStartRig({
      eligibility,
      subject: ref(0xc000 + sequence * 100 + n),
      rateLimit: {
        limiter,
        trustedProxyHops: 0,
        authSubjectRef: testAuthSubjectRef,
        gate: createVerificationGate(),
      },
    });
  };
  const cartItems = (quantity: number) => [
    { kind: "ENTRY", offering_ref: ids.offering, quantity },
    { kind: "GOODS", goods_ref: ids.goods, quantity },
  ];
  return { ids, observe, rigFor, cartItems, stageThree: () => stageThreeEvaluations };
}

describe("TC-RLM-004-297 requests whose read total is above 99,999,999 do not spend the Stage 3 limit of the resource (SEC-ABU-029, TST-RLM-004 (iii), BR-SAL-011)", () => {
  it("TC-RLM-004-297 five authenticated principals send over-limit Carts over and over: every one is 422 DOMAIN_RULE_VIOLATION, the Stage 3 counters of the Offering and the Goods keep their value, and the legitimate purchases afterwards are 201 until the limit itself (2) is reached", async () => {
    const w = world(2);
    const before = await w.observe();
    expect(before).toEqual({ offering: [], goods: [] });
    // Both lines are purchasable; 50,000,000 + 50,000,000 is one unit above the limit, so only the total is wrong.
    const quantity = 1;
    for (let round = 0; round < 3; round++) {
      for (let principal = 1; principal <= 5; principal++) {
        const rig = w.rigFor(principal, "50000000");
        rig.cartStore.respond(OVER);
        const res = await rig.postCart(
          { items: w.cartItems(quantity) },
          { "Idempotency-Key": `synthetic-flood-key-${round}-${principal}-aaaa` },
        );
        // Each principal is a fresh rig over the same real counters; the status and the counters are what matter.
        expect(res.status, `round ${round} principal ${principal}`).toBe(422);
        expect(await errorOf(res)).toMatchObject({
          code: "DOMAIN_RULE_VIOLATION",
          retryable: false,
          details: null,
        });
        expect(rig.checkout.calls).toEqual([]);
      }
    }
    expect(w.stageThree(), "Stage 3 was not evaluated on the real store").toBe(0);
    expect(await w.observe(), "the 15 refused requests left no Stage 3 entry").toEqual(before);

    // Legitimate purchases of the same resources (a total of 2,000): Stage 3 admits them, up to the limit of 2.
    const legit: number[] = [];
    for (const principal of [6, 7, 8]) {
      const rig = w.rigFor(principal, "1000");
      rig.cartStore.respond(cartCreated());
      const res = await rig.postCart({ items: w.cartItems(2) });
      legit.push(res.status);
    }
    expect(legit.slice(0, 2)).toEqual([201, 201]);
    // The limit is real (the third legitimate request is refused), so the 15 refusals above were not simply uncounted.
    expect(legit[2]).toBe(429);
    expect(w.stageThree(), "each legitimate request was evaluated on the real store").toBe(3);
    const after = await w.observe();
    expect(after.offering.length / 2).toBe(2);
    expect(after.goods.length / 2).toBe(2);
  });

  it("TC-RLM-004-297 five principals send an over-limit Entry purchase over and over: every one is 422 and the Offering's Stage 3 counter keeps its value; the legitimate purchase afterwards is 201, not 429", async () => {
    const w = world(1);
    const before = await w.observe();
    for (let principal = 1; principal <= 5; principal++) {
      for (let round = 0; round < 3; round++) {
        // The Offering admits INT_MAX; 1,000 x 2,147,483,647 is above the limit, so only the total is wrong.
        const rig = w.rigFor(principal, "1000");
        rig.entryStore.respond(OVER);
        const res = await rig.post(
          { offering_ref: w.ids.offering, quantity: INT_MAX },
          { "Idempotency-Key": `synthetic-flood-key-${round}-${principal}-bbbb` },
        );
        expect(res.status, `principal ${principal} round ${round}`).toBe(422);
      }
    }
    expect(w.stageThree(), "Stage 3 was not evaluated on the real store").toBe(0);
    expect(await w.observe()).toEqual(before);
    const rig = w.rigFor(6, "1000");
    rig.entryStore.respond(created());
    expect((await rig.post({ offering_ref: w.ids.offering, quantity: 2 })).status).toBe(201);
    expect(w.stageThree()).toBe(1);
    expect((await w.observe()).offering.length / 2).toBe(1);
  });

  it("TC-RLM-004-297 a total of exactly 99,999,999 is still evaluated and recorded (the skip starts one unit above the limit)", async () => {
    const w = world(5);
    const rig = w.rigFor(1, "33333333");
    rig.cartStore.respond(cartCreated());
    const res = await rig.postCart({
      items: [{ kind: "ENTRY", offering_ref: w.ids.offering, quantity: 3 }],
    });
    expect(res.status).toBe(201);
    expect((await w.observe()).offering.length / 2).toBe(1);
    const over = w.rigFor(2, "33333334");
    over.cartStore.respond(OVER);
    const refused = await over.postCart({
      items: [{ kind: "ENTRY", offering_ref: w.ids.offering, quantity: 3 }],
    });
    expect(refused.status).toBe(422);
    expect(w.stageThree(), "only the request at the limit was evaluated").toBe(1);
    expect((await w.observe()).offering.length / 2, "unchanged by the refused one").toBe(1);
  });

  it("TC-RLM-004-297 a Cart that is over the limit and also has a target that is not purchasable is not evaluated either: the Transaction's 409 is the answer and no counter is written", async () => {
    const w = world(1);
    const rig = w.rigFor(1, "1000");
    rig.eligibility.set({
      entries: [
        entryRow({
          publicRef: w.ids.offering,
          unitAmount: "1000",
          saleControlState: "SUSPENDED",
          purchaseLimit: INT_MAX,
          salesCapacity: INT_MAX,
        }),
      ],
      goods: [],
    });
    rig.cartStore.respond({
      status: "rejected",
      itemFailures: [{ kind: "ENTRY", targetRef: w.ids.offering, reasons: ["SALES_STOPPED"] }],
    } as never);
    const res = await rig.postCart({
      items: [{ kind: "ENTRY", offering_ref: w.ids.offering, quantity: INT_MAX }],
    });
    expect(res.status).toBe(409);
    expect(w.stageThree()).toBe(0);
    expect((await w.observe()).offering).toEqual([]);
  });
});
