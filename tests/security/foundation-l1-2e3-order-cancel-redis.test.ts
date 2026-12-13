// PR-L1-2e-3 C1 (TC-API-RLC-006-201, G5 against a real Redis): API-ORD-002's Stage 3 position and counters on the real shared
// rate limit store (SEC-ABU-013, SEC-ABU-029, API-RLC-006, TST-RLM-001 / 002 / 004, SPEC-110 §24.1, §30 Auth). TEST_REDIS_URL is
// mandatory: a missing or unreachable Redis fails, it never skips. The name matches security/foundation-*redis.test.ts, so the
// backend config runs it one file at a time in its own project and the unit run (`pnpm test:unit`) does not collect it. The
// database is not under test here: the order cancellation store is the recording stand-in and the Provider port is the scripted
// double. Every case has its own Order reference and Auth Subject, so no counter is shared between cases (the key version is
// unique per session, too). Written before the route exists: until PR-L1-2e-3 C4 the cancel route is 404 and no counter is
// written.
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
  errorOf,
  foundContext,
  OTHER_KEY,
  orderCancelRig,
  ref,
} from "../harness/api/order-cancel-rig.ts";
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
  return { orderRef: ref(0x5000 + sequence), subject: ref(0x6000 + sequence) };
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
 * (`store:resource`), the way the rig's in-memory store is; the evaluation itself is the real one. With `stage3Url`, the Stage 3
 * evaluation goes to a second real store on that URL (a Redis that is not there), while Stages 1 and 2 stay on the running one.
 */
function build(options: { limit?: number; stage3Url?: string; missing?: boolean } = {}) {
  const real = createRedisRateLimitStore({ url: session.url, deadlineMs: 500 });
  stores.push(real);
  const stage3Store =
    options.stage3Url === undefined
      ? real
      : createRedisRateLimitStore({ url: options.stage3Url, deadlineMs: 500 });
  if (stage3Store !== real) stores.push(stage3Store);
  const callOrder: { sink: string[] } = { sink: [] };
  const observed: RateLimitStore = {
    evaluate: (mode, rules, requestId) => {
      const stage3 = rules.some((rule) => rule.key.includes("purchase_checkout.resource"));
      callOrder.sink.push(stage3 ? "store:resource" : `store:${mode}`);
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
  const rig = orderCancelRig({
    subject: c.subject,
    // The owner read after a release answers this case's Order (otherwise the default ORDER_REF is not found and the 200 is 500).
    ownerOrderRef: c.orderRef,
    rateLimit: {
      limiter,
      trustedProxyHops: 0,
      authSubjectRef: testAuthSubjectRef,
      gate: createVerificationGate(),
    },
  });
  callOrder.sink = rig.order;
  rig.store.respond(
    "context",
    options.missing ? { kind: "not_found" } : foundContext("PREPARED", { orderRef: c.orderRef }),
  );
  const keyFactory = createCounterKeyFactory(TEST_HMAC_KEY, session.keyVersion);
  const counter = (orderRef: string) =>
    session.redis.zcard(
      keyFactory.key("purchase_checkout.resource", "resource", `order_ref\0${orderRef}`),
    );
  return { ...rig, counter, orderRef: c.orderRef };
}

describe("TC-API-RLC-006-201 Stage 3 is evaluated once, after the owner-safe lookup and before any record or release (SEC-ABU-029, API-RLC-006, §24.1)", () => {
  it("TC-API-RLC-006-201 an Order that does not exist (or is another Profile's) is 404 and creates no counter key: the request does not reach Stage 3", async () => {
    const r = build({ missing: true });
    const res = await r.cancel(r.orderRef);
    expect(res.status).toBe(404);
    expect((await errorOf(res)).code).toBe("RESOURCE_NOT_FOUND");
    expect(await r.counter(r.orderRef)).toBe(0);
    expect(r.store.calls.readRecord).toEqual([]);
    expect(r.store.writes()).toBe(0);
    expect(r.closer.calls).toEqual([]);
  });

  it("TC-API-RLC-006-201 a request with an invalid key, and a request that is refused before the lookup, record no counter either", async () => {
    const r = build();
    const badKey = await r.cancel(r.orderRef, { "Idempotency-Key": "short" });
    expect(badKey.status).toBe(400);
    const noToken = await r.cancel(r.orderRef, { Authorization: undefined });
    expect(noToken.status).toBe(401);
    expect(await r.counter(r.orderRef)).toBe(0);
  });

  it("TC-API-RLC-006-201 an admitted request records one counter entry for its order_ref, whatever the key; another Order's counter is not touched", async () => {
    const r = build();
    expect((await r.cancel(r.orderRef)).status).toBe(200);
    expect(await r.counter(r.orderRef)).toBe(1);
    expect((await r.cancel(r.orderRef, { "Idempotency-Key": OTHER_KEY })).status).toBe(200);
    expect(await r.counter(r.orderRef)).toBe(2);
    expect(await r.counter(ref(0x7fff))).toBe(0);
    // Stage 3 comes after the lookup and before the first record read or release.
    const names = r.order.filter((entry) => entry.startsWith("store:"));
    expect(names.indexOf("store:context")).toBeLessThan(names.indexOf("store:resource"));
    expect(names.indexOf("store:resource")).toBeLessThan(names.indexOf("store:read-record"));
  });
});

describe("TC-API-RLC-006-201 the shared limit stops the cancel before the record and the Provider (SEC-ABU-013, API-RLC-006, TST-RLM-004)", () => {
  it("TC-API-RLC-006-201 after the limit is used the next request is 429 with Retry-After; the record read, the release and the port are not reached again, and the counter does not grow", async () => {
    const r = build({ limit: 2 });
    for (const key of ["synthetic-key-0000000001", "synthetic-key-0000000002"])
      expect((await r.cancel(r.orderRef, { "Idempotency-Key": key })).status, key).toBe(200);
    expect(await r.counter(r.orderRef)).toBe(2);
    const reads = r.store.calls.readRecord.length;
    const releases = r.store.calls.release.length;
    const res = await r.cancel(r.orderRef, { "Idempotency-Key": "synthetic-key-0000000003" });
    expect(res.status).toBe(429);
    expect((await errorOf(res)).code).toBe("RATE_LIMIT_EXCEEDED");
    expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(r.store.calls.readRecord).toHaveLength(reads);
    expect(r.store.calls.release).toHaveLength(releases);
    expect(r.store.calls.record).toEqual([]);
    expect(r.closer.calls).toEqual([]);
    expect(await r.counter(r.orderRef)).toBe(2);
  });

  it("TC-API-RLC-006-201 a store that cannot be reached at Stage 3 is 503 TEMPORARY_UNAVAILABLE: Stages 1 and 2 and the owner-safe lookup were made, nothing was read from the record, recorded, released or asked of the Provider", async () => {
    const r = build({ stage3Url: "redis://127.0.0.1:1" });
    const res = await r.cancel(r.orderRef);
    expect(res.status).toBe(503);
    expect((await errorOf(res)).code).toBe("TEMPORARY_UNAVAILABLE");
    expect(r.store.calls.context).toHaveLength(1);
    const names = r.order.filter((entry) => entry.startsWith("store:"));
    expect(names).toContain("store:context");
    expect(names.indexOf("store:context")).toBeLessThan(names.indexOf("store:resource"));
    expect(names).not.toContain("store:read-record");
    expect(r.store.calls.readRecord).toEqual([]);
    expect(r.store.writes()).toBe(0);
    expect(r.closer.calls).toEqual([]);
  });
});
