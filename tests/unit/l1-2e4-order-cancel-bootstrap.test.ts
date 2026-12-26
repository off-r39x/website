import { createDatabase, createOrderCancellationRepository } from "@off-r39x/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { serve } from "../../apps/api/node_modules/@hono/node-server";
import { createApp } from "../../apps/api/src/api/app.ts";
import { bootstrap } from "../../apps/api/src/bootstrap/index.ts";
import {
  createStripeCheckoutCloser,
  createStripeLookup,
} from "../../packages/providers/stripe/src/index.ts";
import { syntheticApiEnv } from "../harness/config/api-env.ts";
import { createMemoryStore } from "../harness/rate-limit/memory-store.ts";

// PR-L1-2e-4 C1 (TC-API-003-212, G1 unit): the wiring of bootstrap() for the cancellation of an unpaid Order (API-ORD-002, SPEC-110
// §30, SPEC-150 REL-PAY-016, SPEC-170 §32). Since PR-L1-2e-3 the route is mounted only when the app is given `orderCancellation`, and
// bootstrap did not give it, so a deployed API answered 404 (plan Existing code, bootstrap). (a) the app bootstrap builds has the
// route mounted for POST; (b) the dependency is the real repository on the database pool and the Stripe closure built with the
// configured (synthetic) Secret, a lookup that createStripeLookup made, the process logger and the process's monotonic clock; (c) no
// other piece of the app changes (the purchase start stays). The database package, the server and the rate limit store are doubles (no
// socket, no database); the factories are the real ones wrapped in spies that record their arguments. Synthetic env only (an sk_test_
// fake key, example.test). Written before the wiring exists: createStripeCheckoutCloser is not exported and the route is not mounted.
vi.mock("@off-r39x/db", async (get) => {
  const real = await get<typeof import("@off-r39x/db")>();
  return {
    ...real,
    createDatabase: vi.fn(() => ({ pool: { synthetic: "pool" }, close: vi.fn(async () => {}) })),
    createPrincipalRepository: vi.fn(() => ({})),
    createCurrentProfileRepository: vi.fn(() => ({})),
    checkReadiness: vi.fn(async () => ({ ready: false })),
    createOrderCancellationRepository: vi.fn(real.createOrderCancellationRepository),
  };
});
vi.mock("../../packages/providers/stripe/src/index.ts", async (get) => {
  const real = await get<typeof import("../../packages/providers/stripe/src/index.ts")>();
  return {
    ...real,
    createStripeLookup: vi.fn(real.createStripeLookup),
    createStripeCheckoutCloser: vi.fn(real.createStripeCheckoutCloser),
  };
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
  vi.mocked(createDatabase).mockClear();
  vi.mocked(createOrderCancellationRepository).mockClear();
  vi.mocked(createStripeLookup).mockClear();
  vi.mocked(createStripeCheckoutCloser).mockClear();
});

async function started() {
  const runtime = bootstrap(syntheticApiEnv(), { rateLimitStore: createMemoryStore() });
  expect(serve).toHaveBeenCalled();
  const app = vi.mocked(createApp).mock.results[0]?.value as ReturnType<typeof createApp>;
  const dependencies = vi.mocked(createApp).mock.calls[0]?.[0] as unknown as {
    orderCancellation?: { store: unknown; closer: unknown };
    purchaseStart?: unknown;
  };
  return { runtime, app, dependencies };
}

describe("TC-API-003-212 bootstrap wires the cancellation of an unpaid Order to the Stripe closure (API-ORD-002, REL-PAY-016)", () => {
  it("TC-API-003-212 (a) the app of bootstrap mounts POST /api/v1/self/orders/:order_ref/cancel (a guard, a validator and a handler at least) next to the purchase start; a path that is no route is not mounted", async () => {
    const { runtime, app } = await started();
    try {
      const mounted = app.routes.map(({ method, path }) => `${method} ${path}`);
      expect(
        mounted.filter((route) => route === "POST /api/v1/self/orders/:order_ref/cancel").length,
      ).toBeGreaterThanOrEqual(3);
      expect(mounted).toContain("POST /api/v1/self/orders/:order_ref/checkout");
      expect(mounted.some((route) => route.includes("/self/orders/:order_ref/nope"))).toBe(false);
    } finally {
      await runtime.close();
    }
  });

  it("TC-API-003-212 (b) createApp receives orderCancellation: the store is the real repository made on the database pool, the closer is the Stripe closure made with the configured Secret and a lookup that createStripeLookup made", async () => {
    const { runtime, dependencies } = await started();
    try {
      expect(dependencies.orderCancellation).toBeDefined();
      const pool = vi.mocked(createDatabase).mock.results[0]?.value.pool;
      const repository = vi.mocked(createOrderCancellationRepository);
      expect(repository).toHaveBeenCalledTimes(1);
      expect(repository.mock.calls[0]?.[0]).toBe(pool);
      expect(dependencies.orderCancellation?.store).toBe(repository.mock.results[0]?.value);

      const closer = vi.mocked(createStripeCheckoutCloser);
      expect(closer).toHaveBeenCalledTimes(1);
      const call = closer.mock.calls[0];
      expect(call?.[0]).toBe(syntheticApiEnv().STRIPE_SECRET_KEY);
      expect(dependencies.orderCancellation?.closer).toBe(closer.mock.results[0]?.value);
      // The lookup it is given is one that createStripeLookup made with the same Secret (not a value made by a request).
      const lookups = vi.mocked(createStripeLookup);
      const index = lookups.mock.results.findIndex((result) => result.value === call?.[1]);
      expect(index).toBeGreaterThanOrEqual(0);
      expect(lookups.mock.calls[index]?.[0]).toBe(syntheticApiEnv().STRIPE_SECRET_KEY);
      // The closure logs through the process logger.
      expect(call?.[2]).toBeDefined();
    } finally {
      await runtime.close();
    }
  });

  it("TC-API-003-212 (b) the closure's clock is the process's monotonic clock (REL-TMO-001: each Provider call's deadline is measured on it)", async () => {
    const spy = vi.spyOn(performance, "now").mockReturnValue(123456.5);
    const { runtime } = await started();
    try {
      const deps = vi.mocked(createStripeCheckoutCloser).mock.calls[0]?.[4] as
        | { now?: () => number }
        | undefined;
      expect(typeof deps?.now).toBe("function");
      spy.mockClear();
      expect(deps?.now?.()).toBe(123456.5);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
      await runtime.close();
    }
  });

  it("TC-API-003-212 (c) the purchase start is still passed: the cancellation is added, nothing is replaced", async () => {
    const { runtime, dependencies } = await started();
    try {
      expect(dependencies.purchaseStart).toBeDefined();
      expect(dependencies.orderCancellation).toBeDefined();
    } finally {
      await runtime.close();
    }
  });
});
