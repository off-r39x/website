import { createOwnerTicketQrRepository } from "@off-r39x/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { serve } from "../../apps/api/node_modules/@hono/node-server";
import { createApp } from "../../apps/api/src/api/app.ts";
import { bootstrap } from "../../apps/api/src/bootstrap/index.ts";
import { syntheticApiEnv } from "../harness/config/api-env.ts";
import { expectSameBytes, qrKeyBytes, syntheticQrKeyringEnv } from "../harness/qr.ts";
import { createMemoryStore } from "../harness/rate-limit/memory-store.ts";

// PR-L1-5c (TC-API-003-229, G1 unit): bootstrap() wires the Entry QR repository and the configured QR keyring into the
// app (API-TKT-003, SPEC-110 §33, SPEC-180 §26, INF-HLT-002). Without the wiring the route answers 503 in production only.
// The database package, the server and the rate limit store are doubles; createApp is the real one wrapped in a spy.
// Synthetic env only; the keyring is not the harness default, so a key that does not come from the environment fails.
const repository = vi.hoisted(() => ({
  findOwnerTicket: async () => ({ kind: "unavailable" as const }),
  readOwnerTicketQr: async () => ({ kind: "unavailable" as const }),
  provisionEntryQrToken: async () => ({ kind: "unavailable" as const }),
  openQrTokenCorrelationCase: async () => ({ kind: "unavailable" as const }),
}));
const pool = vi.hoisted(() => ({}));
vi.mock("@off-r39x/db", async (get) => {
  const real = await get<typeof import("@off-r39x/db")>();
  return {
    ...real,
    createDatabase: vi.fn(() => ({ pool, close: vi.fn(async () => {}) })),
    createPrincipalRepository: vi.fn(() => ({})),
    createCurrentProfileRepository: vi.fn(() => ({})),
    createOwnerTicketQrRepository: vi.fn(() => repository),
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
  vi.mocked(createOwnerTicketQrRepository).mockClear();
});

describe("TC-API-003-229 bootstrap wires the Entry QR display (API-TKT-003, SPEC-110 §33, SPEC-180 §26)", () => {
  it("TC-API-003-229 createApp receives, as ownerTicketQr, the repository built on the database pool and the keyring of the environment, with no random override", async () => {
    const env = syntheticApiEnv(syntheticQrKeyringEnv({ current: 2, allowed: [1, 2] }));
    const runtime = bootstrap(env, { rateLimitStore: createMemoryStore() });
    try {
      expect(serve).toHaveBeenCalled();
      expect(createOwnerTicketQrRepository).toHaveBeenCalledTimes(1);
      expect(vi.mocked(createOwnerTicketQrRepository).mock.calls[0]?.[0]).toBe(pool);
      const dependency = vi.mocked(createApp).mock.calls[0]?.[0].ownerTicketQr;
      expect(dependency?.store).toBe(repository);
      expect(dependency?.random, "the system CSPRNG (SEC-QR-005)").toBeUndefined();
      const keyring = dependency?.keyring;
      expect(keyring?.currentVersion).toBe(2);
      expect(keyring?.allowedReadVersions).toEqual([1, 2]);
      for (const version of [1, 2]) {
        const key = keyring?.keyFor(version);
        if (!key) throw new Error("no keyring");
        expectSameBytes(key.hmacKey, qrKeyBytes(version, "hmac"));
        expectSameBytes(key.aeadKey, qrKeyBytes(version, "aead"));
      }
    } finally {
      await runtime.close();
    }
  });
});
