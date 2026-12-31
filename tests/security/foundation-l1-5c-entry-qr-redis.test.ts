// PR-L1-5c C1 (TC-API-RLC-007-201, G5 against a real Redis): API-TKT-003's Stage 3 position and counter on the real
// shared rate limit store (API-RLC-001, API-RLC-007, SEC-ABU-013, SEC-ABU-015, SEC-ABU-029, class `qr_display`,
// TST-RLM-001 / 002 / 004, SPEC-110 §24.1, §33). TEST_REDIS_URL is mandatory: a missing or unreachable Redis fails, it
// never skips. The name matches security/foundation-*redis.test.ts, so the backend config runs it one file at a time and
// the unit run does not collect it. The database is not under test: the QR store is a recording stand-in. Every case has
// its own Ticket reference and Auth Subject, so no counter is shared. Written before the route exists: until PR-L1-5c C4
// the route is 404 and no counter is written.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../apps/api/src/api/app.ts";
import { createVerificationGate } from "../../apps/api/src/api/rate-limit.ts";
import type { PrincipalRecord } from "../../packages/auth/src/index.ts";
import { createRedisRateLimitStore } from "../../packages/rate-limit-redis/src/index.ts";
import {
  createCounterKeyFactory,
  createRateLimiter,
  issueQrTokenMaterial,
  parseRateLimitConfig,
  type RateLimitStore,
} from "../../packages/security/src/index.ts";
import { syntheticQrKeyring } from "../harness/qr.ts";
import {
  ceilingConfigText,
  peer,
  TEST_HMAC_KEY,
  testAuthSubjectRef,
} from "../harness/rate-limit/api.ts";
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

const WEB = "https://web.example.test";
const API = "https://api.example.test";
const keyring = syntheticQrKeyring({ current: 1 });
const ref = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

let sequence = 0;
function build(
  options: { limit?: number; stage3Url?: string; missing?: boolean; state?: "VALID" | "USED" } = {},
) {
  sequence += 1;
  const ticketRef = ref(0x7100 + sequence);
  const subject = ref(0x7200 + sequence);
  const profileRef = ref(0x7300 + sequence);
  const real = createRedisRateLimitStore({ url: session.url, deadlineMs: 500 });
  stores.push(real);
  const stage3Store =
    options.stage3Url === undefined
      ? real
      : createRedisRateLimitStore({ url: options.stage3Url, deadlineMs: 500 });
  if (stage3Store !== real) stores.push(stage3Store);
  const order: string[] = [];
  const observed: RateLimitStore = {
    evaluate: (mode, rules, requestId) => {
      const stage3 = rules.some((rule) => rule.key.includes("qr_display.ticket"));
      order.push(stage3 ? "store:resource" : `store:${mode}`);
      return (stage3 ? stage3Store : real).evaluate(mode, rules, requestId);
    },
    assertReady: () => real.assertReady(),
    close: () => real.close(),
  };
  const limiter = createRateLimiter({
    store: observed,
    config: parseRateLimitConfig(
      ceilingConfigText(
        options.limit === undefined
          ? {}
          : {
              qr_display: {
                burst_limit: 6,
                sustained_limit: 30,
                additional: {
                  "qr_display.ticket": { limit: options.limit, window_seconds: 60 },
                },
              },
            },
      ),
    ),
    hmacKey: TEST_HMAC_KEY,
    hmacKeyVersion: session.keyVersion,
  });
  const issued = issueQrTokenMaterial(keyring, { purpose: "ENTRY", ticketInternalId: 1n });
  const unexpected = async () => {
    throw new Error("unexpected call");
  };
  const calls = { find: 0, read: 0 };
  const store = {
    findOwnerTicket: async () => {
      order.push("db:find");
      calls.find += 1;
      return options.missing ? { kind: "not_found" as const } : { kind: "found" as const };
    },
    readOwnerTicketQr: async () => {
      order.push("db:read");
      calls.read += 1;
      return {
        kind: "found" as const,
        ticketInternalId: 1n,
        state: options.state ?? "VALID",
        checkedIn: false,
        activeToken: {
          lookupDigest: issued.lookupDigest,
          protectedTokenMaterial: issued.protectedTokenMaterial,
          protectionKeyVersion: issued.protectionKeyVersion,
        },
      };
    },
    provisionEntryQrToken: unexpected,
    openQrTokenCorrelationCase: unexpected,
  };
  const principal: PrincipalRecord = {
    directory: { authSubject: subject, emailVerified: true },
    profile: { id: "1", publicRef: profileRef, authSubject: subject },
    roles: [],
  };
  const app = createApp({
    webOrigin: WEB,
    ready: async () => true,
    rateLimit: {
      limiter,
      trustedProxyHops: 0,
      authSubjectRef: testAuthSubjectRef,
      gate: createVerificationGate(),
    },
    auth: {
      verifier: { verify: async () => ({ subject }) },
      store: { findByAuthSubject: async () => principal },
    },
    ownerTicketQr: { store, keyring },
  });
  const keyFactory = createCounterKeyFactory(TEST_HMAC_KEY, session.keyVersion);
  return {
    order,
    calls,
    ticketRef,
    get: (target = ticketRef, authorization: string | undefined = "Bearer e30.e30.c2ln") =>
      app.request(
        `${API}/api/v1/self/entry-tickets/${target}/qr`,
        { headers: authorization ? { Authorization: authorization } : {} },
        peer(),
      ),
    counter: (target = ticketRef) =>
      session.redis.zcard(keyFactory.key("qr_display.ticket", "resource", `ticket_ref\0${target}`)),
  };
}

const codeOf = async (res: Response) =>
  ((await res.json()) as { error: { code: string } }).error.code;

describe("TC-API-RLC-007-201 Stage 3 of the Entry QR is counted per Ticket on the real store, after the owner-safe lookup (API-RLC-007, SEC-ABU-029, SEC-ABU-015, SPEC-110 §24.1)", () => {
  it("TC-API-RLC-007-201 a missing or foreign Ticket is 404, a refused caller is 401: no counter key is created", async () => {
    const r = build({ missing: true });
    const res = await r.get();
    expect([res.status, await codeOf(res)]).toEqual([404, "RESOURCE_NOT_FOUND"]);
    expect((await r.get(r.ticketRef, "")).status).toBe(401);
    expect(await r.counter()).toBe(0);
    expect(r.calls.read).toBe(0);
  });

  it("TC-API-RLC-007-201 an admitted request records one entry for its ticket_ref between the lookup and the read, whatever the case of the reference; a terminal Ticket's 409 counts too", async () => {
    const r = build();
    expect((await r.get()).status).toBe(200);
    expect(await r.counter()).toBe(1);
    expect((await r.get(r.ticketRef.toUpperCase())).status).toBe(200);
    expect(await r.counter()).toBe(2);
    expect(await r.counter(ref(0x7fff))).toBe(0);
    const at = r.order.indexOf("store:resource");
    expect(r.order.indexOf("db:find")).toBeLessThan(at);
    expect(at).toBeLessThan(r.order.indexOf("db:read"));
    const used = build({ state: "USED" });
    expect((await used.get()).status).toBe(409);
    expect(await used.counter()).toBe(1);
  });

  it("TC-API-RLC-007-201 after the limit the next request is 429 with Retry-After and reads no Token; another Ticket of the same store is not affected", async () => {
    const r = build({ limit: 2 });
    expect((await r.get()).status).toBe(200);
    expect((await r.get()).status).toBe(200);
    const reads = r.calls.read;
    const res = await r.get();
    expect([res.status, await codeOf(res)]).toEqual([429, "RATE_LIMIT_EXCEEDED"]);
    expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(r.calls.read).toBe(reads);
    expect(await r.counter()).toBe(2);
    const other = ref(0x7eee);
    expect((await r.get(other)).status).toBe(200);
    expect(await r.counter(other)).toBe(1);
  });

  it("TC-API-RLC-007-201 a store that cannot be reached at Stage 3 is 503 TEMPORARY_UNAVAILABLE: the Token is not read", async () => {
    const r = build({ stage3Url: "redis://127.0.0.1:1" });
    const res = await r.get();
    expect([res.status, await codeOf(res)]).toEqual([503, "TEMPORARY_UNAVAILABLE"]);
    expect([r.calls.find, r.calls.read]).toEqual([1, 0]);
  });
});
