import { createOwnerTicketReadRepository } from "@off-r39x/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { serve } from "../../apps/api/node_modules/@hono/node-server";
import { createApp } from "../../apps/api/src/api/app.ts";
import { bootstrap } from "../../apps/api/src/bootstrap/index.ts";
import { syntheticApiEnv } from "../harness/config/api-env.ts";
import { createMemoryStore } from "../harness/rate-limit/memory-store.ts";

// PR-L1-5b (TC-API-003-223, G1 unit): bootstrap() wires the owner Entry Ticket read repository into the app
// (API-TKT-001, API-TKT-002, SPEC-110 §33). Without the wiring both routes answer 503 in production only, and every
// test that builds the app itself still passes. The database package, the server and the rate limit store are doubles
// (no socket, no database); createApp is the real one wrapped in a spy. Synthetic env only.
const repository = vi.hoisted(() => ({
  listOwnerEntryTickets: async () => ({ kind: "unavailable" as const }),
  readOwnerEntryTicket: async () => ({ kind: "unavailable" as const }),
}));
const pool = vi.hoisted(() => ({}));
vi.mock("@off-r39x/db", async (get) => {
  const real = await get<typeof import("@off-r39x/db")>();
  return {
    ...real,
    createDatabase: vi.fn(() => ({ pool, close: vi.fn(async () => {}) })),
    createPrincipalRepository: vi.fn(() => ({})),
    createCurrentProfileRepository: vi.fn(() => ({})),
    createOwnerTicketReadRepository: vi.fn(() => repository),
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
  vi.mocked(createOwnerTicketReadRepository).mockClear();
});

describe("TC-API-003-223 bootstrap wires the owner Entry Ticket reads (API-TKT-001, API-TKT-002, SPEC-110 §33)", () => {
  it("TC-API-003-223 createApp receives, as ownerTickets, the repository built on the database pool", async () => {
    const runtime = bootstrap(syntheticApiEnv(), { rateLimitStore: createMemoryStore() });
    try {
      expect(serve).toHaveBeenCalled();
      expect(createOwnerTicketReadRepository).toHaveBeenCalledTimes(1);
      expect(vi.mocked(createOwnerTicketReadRepository).mock.calls[0]?.[0]).toBe(pool);
      expect(createApp).toHaveBeenCalledTimes(1);
      expect(vi.mocked(createApp).mock.calls[0]?.[0].ownerTickets).toBe(repository);
    } finally {
      await runtime.close();
    }
  });
});
