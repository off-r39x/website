// PR-L1-3c C1-d (TC-API-RLC-006-301, G5 against a real Redis): API-CHK-001's Stage 3 position and counters on the real shared rate limit
// store (SEC-ABU-013, SEC-ABU-029, API-RLC-006, TST-RLM-001 / 002 / 004, SPEC-110 §24.1, §29 Auth). TEST_REDIS_URL is mandatory: a
// missing or unreachable Redis fails, it never skips. The name matches security/foundation-*redis.test.ts, so the backend config runs it
// one file at a time in its own project and the unit run (`pnpm test:unit`) does not collect it. The database is not under test here: the
// 3b repository, the NOOP record and the Stripe ports are recording doubles. Every case has its own Order reference and Auth Subject, so
// no counter is shared between cases (the key version is unique per session, too). Written before the route exists: until PR-L1-3c C4
// the checkout route is 404 and no counter is written.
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
  checkoutRig,
  errorOf,
  OTHER_KEY,
  ownedOrder,
  PROFILE_REF,
  ref,
} from "../harness/api/checkout-continuation-rig.ts";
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
/** A fresh Order reference and a fresh Auth Subject for one case. */
function fresh() {
  sequence += 1;
  return { orderRef: ref(0x8000 + sequence), subject: ref(0x9000 + sequence) };
}
const resourceLimit = (limit: number) => ({
  purchase_checkout: {
    burst_limit: 3,
    sustained_limit: 12,
    additional: { "purchase_checkout.resource": { limit, window_seconds: 60 } },
  },
});

/**
 * An app on the real store. The real store is wrapped only to put its Stage 3 evaluations into the rig's shared call order
 * (`store:resource`); the evaluation itself is the real one. With `stage3Url`, the Stage 3 evaluation goes to a second real store on
 * that URL (a Redis that is not there), while Stages 1 and 2 stay on the running one.
 */
async function build(options: { limit?: number; stage3Url?: string; missing?: boolean } = {}) {
  const real = createRedisRateLimitStore({ url: session.url, deadlineMs: 500 });
  stores.push(real);
  const stage3Store =
    options.stage3Url === undefined
      ? real
      : createRedisRateLimitStore({ url: options.stage3Url, deadlineMs: 500 });
  if (stage3Store !== real) stores.push(stage3Store);
  const sink: { trace: string[] } = { trace: [] };
  const observed: RateLimitStore = {
    evaluate: (mode, rules, requestId) => {
      const stage3 = rules.some((rule) => rule.key.includes("purchase_checkout.resource"));
      sink.trace.push(stage3 ? "store:resource" : `store:${mode}`);
      return (stage3 ? stage3Store : real).evaluate(mode, rules, requestId);
    },
    assertReady: () => real.assertReady(),
    close: () => real.close(),
  };
  const limiter = createRateLimiter({
    store: observed,
    config: parseRateLimitConfig(
      ceilingConfigText(options.limit === undefined ? {} : resourceLimit(options.limit)),
    ),
    hmacKey: TEST_HMAC_KEY,
    hmacKeyVersion: session.keyVersion,
  });
  const c = fresh();
  const rig = await checkoutRig({
    subject: c.subject,
    orders: options.missing ? [] : [ownedOrder(c.orderRef, PROFILE_REF)],
    rateLimit: {
      limiter,
      trustedProxyHops: 0,
      authSubjectRef: testAuthSubjectRef,
      gate: createVerificationGate(),
    },
  });
  // The rig's own trace takes the owner read, prepare and the ports; the store's entries go into the same list.
  sink.trace = rig.trace;
  const keyFactory = createCounterKeyFactory(TEST_HMAC_KEY, session.keyVersion);
  const counter = (orderRef: string) =>
    session.redis.zcard(
      keyFactory.key("purchase_checkout.resource", "resource", `order_ref\0${orderRef}`),
    );
  return { ...rig, counter, orderRef: c.orderRef };
}

describe("TC-API-RLC-006-301 Stage 3 is evaluated once, after the owner-safe read and before prepare and any Provider call (SEC-ABU-029, API-RLC-006, §24.1)", () => {
  it("TC-API-RLC-006-301 an Order that does not exist (or is another Profile's) is 404 and creates no counter key: the request does not reach Stage 3, prepare or the Provider", async () => {
    const r = await build({ missing: true });
    const res = await r.post(r.orderRef);
    expect(res.status).toBe(404);
    expect((await errorOf(res)).code).toBe("RESOURCE_NOT_FOUND");
    expect(await r.counter(r.orderRef)).toBe(0);
    expect(r.attempts.prepare.calls).toEqual([]);
    expect(r.creator.create.calls).toEqual([]);
    expect(r.lookup.lookups.calls).toEqual([]);
  });

  it("TC-API-RLC-006-301 a request with an invalid key, and a request that is refused before the owner read, record no counter either", async () => {
    const r = await build();
    const badKey = await r.post(r.orderRef, { "Idempotency-Key": "short" });
    expect(badKey.status).toBe(400);
    const noToken = await r.post(r.orderRef, { Authorization: undefined });
    expect(noToken.status).toBe(401);
    expect(await r.counter(r.orderRef)).toBe(0);
  });

  it("TC-API-RLC-006-301 an admitted request records one counter entry for its order_ref, whatever the key; another Order's counter is not touched; the owner read comes first and prepare after", async () => {
    const r = await build();
    expect((await r.post(r.orderRef)).status).toBe(200);
    expect(await r.counter(r.orderRef)).toBe(1);
    expect((await r.post(r.orderRef, { "Idempotency-Key": OTHER_KEY })).status).toBeLessThan(500);
    expect(await r.counter(r.orderRef)).toBe(2);
    expect(await r.counter(ref(0x7fff))).toBe(0);
    const names = r.trace.filter((entry) =>
      ["owner-read", "store:resource", "prepare"].includes(entry),
    );
    expect(names.slice(0, 3)).toEqual(["owner-read", "store:resource", "prepare"]);
  });
});

describe("TC-API-RLC-006-301 the shared limit stops the continuation before prepare and the Provider (SEC-ABU-013, API-RLC-006, TST-RLM-004)", () => {
  it("TC-API-RLC-006-301 after the limit is used the next request is 429 RATE_LIMIT_EXCEEDED with Retry-After; prepare and the ports are not reached again and the counter does not grow", async () => {
    const r = await build({ limit: 2 });
    for (const key of ["synthetic-key-0000000001", "synthetic-key-0000000002"])
      expect((await r.post(r.orderRef, { "Idempotency-Key": key })).status, key).toBeLessThan(500);
    expect(await r.counter(r.orderRef)).toBe(2);
    const prepares = r.attempts.prepare.calls.length;
    const creates = r.creator.create.calls.length;
    const res = await r.post(r.orderRef, { "Idempotency-Key": "synthetic-key-0000000003" });
    expect(res.status).toBe(429);
    expect((await errorOf(res)).code).toBe("RATE_LIMIT_EXCEEDED");
    expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(r.attempts.prepare.calls).toHaveLength(prepares);
    expect(r.creator.create.calls).toHaveLength(creates);
    expect(r.noop.record.calls).toEqual([]);
    expect(await r.counter(r.orderRef)).toBe(2);
  });

  it("TC-API-RLC-006-301 a store that cannot be reached at Stage 3 is 503 TEMPORARY_UNAVAILABLE (not 429): the owner-safe read was made, nothing was prepared, recorded or asked of the Provider", async () => {
    const r = await build({ stage3Url: "redis://127.0.0.1:1" });
    const res = await r.post(r.orderRef);
    expect(res.status).toBe(503);
    expect((await errorOf(res)).code).toBe("TEMPORARY_UNAVAILABLE");
    expect(r.ownerStore.calls).toHaveLength(1);
    const names = r.trace.filter((entry) => entry === "owner-read" || entry === "store:resource");
    expect(names).toEqual(["owner-read", "store:resource"]);
    expect(r.attempts.prepare.calls).toEqual([]);
    expect(r.creator.create.calls).toEqual([]);
    expect(r.noop.record.calls).toEqual([]);
  });
});
