// PR-L1-2d C1 (TC-API-004-209, G5 against a real Redis): API-PUR-ENTRY-001's Stage 3 position and counters on the real
// shared rate limit store (SEC-ABU-013, SEC-ABU-029, API-RLC-006, TST-RLM-001 / 002 / 004). TEST_REDIS_URL is mandatory: a
// missing or unreachable Redis fails, it never skips. The name matches security/foundation-*redis.test.ts, so the backend
// config runs it one file at a time in its own project and the unit run (`pnpm test:unit`) does not collect it. The
// database is not under test here: the Entry purchase store, the pre-check store and the Checkout port are recording
// doubles (TC-API-004-206 is the real-PostgreSQL proof). Every case has its own Offering reference and Auth Subject, so
// no counter is shared between cases (the key version is unique per session, too). Written before the route exists:
// until PR-L1-2d C4 the Entry route is 404 and no counter is written.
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
} from "../harness/api/purchase-eligibility.ts";
import { errorOf, purchaseStartRig, ref } from "../harness/api/purchase-start-rig.ts";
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
/** A fresh Offering reference and a fresh Auth Subject for one case. */
function fresh() {
  sequence += 1;
  return {
    offering: ref(0x3000 + sequence),
    subject: ref(0x4000 + sequence),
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
function build(options: { limit?: number; url?: string; eligibleOffering?: string | null }) {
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
  const offering = options.eligibleOffering === undefined ? c.offering : options.eligibleOffering;
  const eligibility = createRecordingPurchaseEligibilityStore({
    entries: offering === null ? [] : [entryRow({ publicRef: offering, purchaseLimit: 5 })],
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
  const counter = (offeringRef: string) =>
    session.redis.zcard(
      keyFactory.key("purchase_checkout.resource", "resource", `offering_ref\0${offeringRef}`),
    );
  const body = (quantity = 2, offeringRef = c.offering) => ({
    offering_ref: offeringRef,
    quantity,
  });
  return { ...rig, counter, body, offering: c.offering, subject: c.subject };
}

describe("TC-API-004-209 the pre-check decides whether the resource counter is touched (SEC-ABU-029 (3), API-RLC-006)", () => {
  it("TC-API-004-209 an Offering that does not exist (the pre-check finds no row) creates no counter key; the repository's answer is the response", async () => {
    const r = build({ eligibleOffering: null });
    r.entryStore.respond({
      status: "rejected",
      itemFailures: [
        { kind: "ENTRY", targetRef: r.offering, reasons: ["NOT_PUBLIC_OR_NOT_FOUND"] },
      ],
    });
    const res = await r.post(r.body());
    expect(res.status).toBe(404);
    expect(await r.counter(r.offering)).toBe(0);
    expect(r.entryStore.calls).toHaveLength(1);
    expect(r.checkout.calls).toEqual([]);
  });

  it("TC-API-004-209 a stopped sale (SUSPENDED) records no counter either", async () => {
    const r = build({});
    r.eligibility.set({
      entries: [entryRow({ publicRef: r.offering, saleControlState: "SUSPENDED" })],
    });
    r.entryStore.respond({
      status: "rejected",
      itemFailures: [{ kind: "ENTRY", targetRef: r.offering, reasons: ["SALES_STOPPED"] }],
    });
    const res = await r.post(r.body());
    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe("STATE_CONFLICT");
    expect(await r.counter(r.offering)).toBe(0);
    expect(r.checkout.calls).toEqual([]);
  });

  it("TC-API-004-209 a purchasable Offering records one counter entry per request, whatever the quantity", async () => {
    const r = build({});
    expect((await r.post(r.body(4))).status).toBe(201);
    expect(await r.counter(r.offering)).toBe(1);
    expect(
      (await r.post(r.body(1), { "Idempotency-Key": "synthetic-key-0000000002" })).status,
    ).toBe(201);
    expect(await r.counter(r.offering)).toBe(2);
  });
});

describe("TC-API-004-209 the shared limit stops the purchase before the Transaction (SEC-ABU-013, API-RLC-006, TST-RLM-004)", () => {
  it("TC-API-004-209 after the limit is used the next request is 429 with Retry-After; the repository and the port are not reached again, and the counter does not grow", async () => {
    const r = build({ limit: 2 });
    for (const key of ["synthetic-key-0000000001", "synthetic-key-0000000002"])
      expect((await r.post(r.body(), { "Idempotency-Key": key })).status, key).toBe(201);
    expect(await r.counter(r.offering)).toBe(2);
    const refused = await r.post(r.body(), { "Idempotency-Key": "synthetic-key-0000000003" });
    expect(refused.status).toBe(429);
    expect(refused.headers.get("Retry-After")).toMatch(/^[1-9]\d*$/);
    expect(await errorOf(refused)).toMatchObject({
      code: "RATE_LIMIT_EXCEEDED",
      retryable: true,
      details: null,
    });
    expect(await r.counter(r.offering)).toBe(2);
    expect(r.entryStore.calls).toHaveLength(2);
    expect(r.checkout.calls).toHaveLength(2);
  });

  it("TC-API-004-209 a shared counter is per Offering: another Offering is not limited by the first one's counter", async () => {
    const r = build({ limit: 1 });
    const other = ref(0x5000 + sequence);
    r.eligibility.set({
      entries: [
        entryRow({ publicRef: r.offering, purchaseLimit: 5 }),
        entryRow({ publicRef: other, purchaseLimit: 5 }),
      ],
    });
    expect((await r.post(r.body())).status).toBe(201);
    expect((await r.post(r.body(), { "Idempotency-Key": "synthetic-key-0000000002" })).status).toBe(
      429,
    );
    expect(
      (await r.post(r.body(2, other), { "Idempotency-Key": "synthetic-key-0000000003" })).status,
    ).toBe(201);
    expect(await r.counter(other)).toBe(1);
  });

  it("TC-API-004-209 a store that cannot be reached is 503 TEMPORARY_UNAVAILABLE (retryable), not a 429 and not a pass; the repository and the port are not reached", async () => {
    const r = build({ url: "redis://127.0.0.1:1" });
    const res = await r.post(r.body());
    expect(res.status).toBe(503);
    expect(await errorOf(res)).toMatchObject({
      code: "TEMPORARY_UNAVAILABLE",
      retryable: true,
      details: null,
    });
    expect(r.entryStore.calls).toEqual([]);
    expect(r.checkout.calls).toEqual([]);
    expect(await r.counter(r.offering)).toBe(0);
  });
});
