import { createCheckoutAttemptRepository } from "@off-r39x/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { serve } from "../../apps/api/node_modules/@hono/node-server";
import { createApp } from "../../apps/api/src/api/app.ts";
import { createCheckoutActivationService } from "../../apps/api/src/api/services/index.ts";
import { bootstrap } from "../../apps/api/src/bootstrap/index.ts";
import { createStripeCheckoutCreator } from "../../packages/providers/stripe/src/index.ts";
import { syntheticApiEnv } from "../harness/config/api-env.ts";
import { createMemoryStore } from "../harness/rate-limit/memory-store.ts";

// PR-L1-3c (TC-API-CHK-001-301, G1 unit): the wiring of bootstrap() for the Checkout continuation (SPEC-110 §29, §28, API-CHK-001,
// DEV-RLM-005, REL-PAY-013). (a) the app bootstrap builds has the three routes of the purchase start (Entry, Cart and API-CHK-001)
// mounted; (b) one monotonic clock goes to the 3b repository (the 30 second call deadline and the URL return deadline), the 3a
// creator (each call's deadline) and the service (the checks before a call and before a URL is returned), and it reads the
// process's monotonic clock. The database package, the server and the rate limit store are doubles (no socket, no database); the
// factories are the real ones wrapped in spies that record their options. Synthetic env only (sk_test_ fake key, example.test).
vi.mock("@off-r39x/db", async (get) => {
  const real = await get<typeof import("@off-r39x/db")>();
  return {
    ...real,
    createDatabase: vi.fn(() => ({ pool: {}, close: vi.fn(async () => {}) })),
    createPrincipalRepository: vi.fn(() => ({})),
    createCurrentProfileRepository: vi.fn(() => ({})),
    checkReadiness: vi.fn(async () => ({ ready: false })),
    createCheckoutAttemptRepository: vi.fn(real.createCheckoutAttemptRepository),
  };
});
vi.mock("../../packages/providers/stripe/src/index.ts", async (get) => {
  const real = await get<typeof import("../../packages/providers/stripe/src/index.ts")>();
  return { ...real, createStripeCheckoutCreator: vi.fn(real.createStripeCheckoutCreator) };
});
vi.mock("../../apps/api/src/api/services/index.ts", async (get) => {
  const real = await get<typeof import("../../apps/api/src/api/services/index.ts")>();
  return { ...real, createCheckoutActivationService: vi.fn(real.createCheckoutActivationService) };
});
vi.mock("../../apps/api/src/api/app.ts", async (get) => {
  const real = await get<typeof import("../../apps/api/src/api/app.ts")>();
  return { ...real, createApp: vi.fn((dependencies) => real.createApp(dependencies)) };
});
vi.mock("../../apps/api/node_modules/@hono/node-server", async (get) => {
  const real = await get<typeof import("../../apps/api/node_modules/@hono/node-server")>();
  return {
    ...real,
    serve: vi.fn(() => ({
      listening: true,
      close: vi.fn((done?: (error?: Error) => void) => done?.()),
    })),
  };
});

afterEach(() => {
  vi.mocked(createApp).mockClear();
  vi.mocked(createCheckoutAttemptRepository).mockClear();
  vi.mocked(createStripeCheckoutCreator).mockClear();
  vi.mocked(createCheckoutActivationService).mockClear();
});

async function started() {
  const runtime = bootstrap(syntheticApiEnv(), { rateLimitStore: createMemoryStore() });
  expect(serve).toHaveBeenCalled();
  const app = vi.mocked(createApp).mock.results[0]?.value as ReturnType<typeof createApp>;
  return { runtime, app };
}

describe("TC-API-CHK-001-301 bootstrap wires the Checkout continuation (API-CHK-001, API-PUR-ENTRY-001, API-PUR-CART-001, DEV-RLM-005, REL-PAY-013)", () => {
  it("TC-API-CHK-001-301 (a) the app of bootstrap mounts the Checkout, Entry and Cart routes: each is mounted for POST (a guard, a validator and a handler at least); a path that is no route is 404", async () => {
    const { runtime, app } = await started();
    try {
      // The mounted routes (the doubles leave the app not ready, so every request is answered fail-closed and a status cannot tell a
      // mounted route from a missing one).
      const mounted = app.routes.map(({ method, path }) => `${method} ${path}`);
      for (const path of [
        "/api/v1/self/orders/:order_ref/checkout",
        "/api/v1/self/purchases/entry",
        "/api/v1/self/purchases/cart",
      ])
        expect(
          mounted.filter((route) => route === `POST ${path}`).length,
          path,
        ).toBeGreaterThanOrEqual(3);
      expect(mounted.some((route) => route.includes("/self/orders/:order_ref/nope"))).toBe(false);
      // The dependency carries the continuation port, and it is the service that the purchase start uses as its activator.
      const passed = vi.mocked(createApp).mock.calls[0]?.[0] as unknown as {
        purchaseStart?: { checkout: unknown; checkoutContinuation: unknown };
      };
      expect(passed.purchaseStart?.checkoutContinuation).toBeDefined();
      expect(passed.purchaseStart?.checkoutContinuation).toBe(passed.purchaseStart?.checkout);
    } finally {
      await runtime.close();
    }
  });

  it("TC-API-CHK-001-301 (b) the repository of Attempts, the Stripe creator and the service receive the same monotonic clock, and it is the process's monotonic clock", async () => {
    const spy = vi.spyOn(performance, "now").mockReturnValue(123456.5);
    const { runtime } = await started();
    try {
      const repositoryOptions = vi.mocked(createCheckoutAttemptRepository).mock.calls[0]?.[1] as
        | { monotonicNow?: () => number }
        | undefined;
      const creatorDeps = vi.mocked(createStripeCheckoutCreator).mock.calls[0]?.[4] as
        | { now?: () => number }
        | undefined;
      const serviceDeps = vi.mocked(createCheckoutActivationService).mock
        .calls[0]?.[0] as unknown as { monotonicNow?: () => number } | undefined;
      const clock = repositoryOptions?.monotonicNow;
      expect(typeof clock).toBe("function");
      expect(creatorDeps?.now).toBe(clock);
      expect(serviceDeps?.monotonicNow).toBe(clock);
      spy.mockClear();
      expect(clock?.()).toBe(123456.5);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
      await runtime.close();
    }
  });

  it("TC-API-CHK-001-301 the Stripe creator is given the configured key and mode (a synthetic sk_test_ key), never a value made by the request", async () => {
    const { runtime } = await started();
    try {
      const call = vi.mocked(createStripeCheckoutCreator).mock.calls[0];
      expect(call?.[0]).toBe(syntheticApiEnv().STRIPE_SECRET_KEY);
      expect(call?.[1]).toBe("test");
    } finally {
      await runtime.close();
    }
  });
});
