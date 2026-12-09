import { createDatabase } from "@off-r39x/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { serve } from "../../apps/api/node_modules/@hono/node-server";
import { createApp } from "../../apps/api/src/api/app.ts";
import { bootstrap } from "../../apps/api/src/bootstrap/index.ts";
import { syntheticApiEnv } from "../harness/config/api-env.ts";
import { createMemoryStore } from "../harness/rate-limit/memory-store.ts";

// PR-L1-2e-1a C-1a-R (TC-INF-PRV-004-003, G1): bootstrap reads STRIPE_RECEIPT_ALLOWED_HOSTS (SPEC-180 v2.10.0 §30.1,
// INF-PRV-004) and hands the set to createApp; an invalid value stops the API before anything is created (no Ready).
// Written before the setting exists, so the wiring case fails (createApp gets no stripeReceiptAllowedHosts) and the
// invalid cases fail (bootstrap starts).
// Harness-only doubles (as in TC-INF-SEC-007-006/007): the database package is stubbed so no database is
// needed; createApp is the real one wrapped in a spy that records its dependencies; serve is a double
// that opens no socket, so no port is bound and the tests never depend on a free port.
vi.mock("@off-r39x/db", async (get) => {
  const real = await get<typeof import("@off-r39x/db")>();
  return {
    ...real,
    createDatabase: vi.fn(() => ({ pool: {}, close: vi.fn(async () => {}) })),
    createPrincipalRepository: vi.fn(() => ({})),
    createCurrentProfileRepository: vi.fn(() => ({})),
    checkReadiness: vi.fn(async () => ({ ready: false })),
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
  vi.mocked(serve).mockClear();
});

async function attempt(env: Record<string, string | undefined>) {
  let runtime: ReturnType<typeof bootstrap> | undefined;
  let failure: unknown;
  try {
    runtime = bootstrap(env, { rateLimitStore: createMemoryStore() });
  } catch (error) {
    failure = error;
  } finally {
    if (runtime) await runtime.close();
  }
  return { runtime, failure };
}

describe("bootstrap wiring of the Stripe receipt host allowlist (INF-PRV-004)", () => {
  it("TC-INF-PRV-004-003 bootstrap passes the parsed host set to createApp, and the empty set when the variable is unset", async () => {
    const cases: [string | undefined, string[]][] = [
      [
        JSON.stringify(["receipt.example.test", "pay.example.test", "receipt.example.test"]),
        ["receipt.example.test", "pay.example.test"],
      ],
      [undefined, []],
      ["", []],
    ];
    for (const [raw, expected] of cases) {
      vi.mocked(createApp).mockClear();
      const { failure } = await attempt(syntheticApiEnv({ STRIPE_RECEIPT_ALLOWED_HOSTS: raw }));
      expect(failure, String(raw)).toBeUndefined();
      expect(createApp, String(raw)).toHaveBeenCalledTimes(1);
      const passed = vi.mocked(createApp).mock.calls[0]?.[0] as unknown as {
        stripeReceiptAllowedHosts?: readonly string[];
      };
      expect(passed.stripeReceiptAllowedHosts, String(raw)).toEqual(expected);
    }
  });

  it("TC-INF-PRV-004-003 an invalid value stops bootstrap before any resource is created, and the value is not in the error", async () => {
    for (const raw of [
      "receipt.example.test",
      JSON.stringify(["*.example.test"]),
      JSON.stringify(["localhost"]),
    ]) {
      const { failure } = await attempt(syntheticApiEnv({ STRIPE_RECEIPT_ALLOWED_HOSTS: raw }));
      expect((failure as Error | undefined)?.message, raw).toBe("Invalid server configuration");
      expect(String((failure as Error | undefined)?.stack), raw).not.toContain(raw);
      expect(createDatabase, raw).not.toHaveBeenCalled();
      expect(createApp, raw).not.toHaveBeenCalled();
      expect(serve, raw).not.toHaveBeenCalled();
    }
  });
});
