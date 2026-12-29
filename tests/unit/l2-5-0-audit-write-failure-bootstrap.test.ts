import { afterEach, describe, expect, it, vi } from "vitest";
import { serve } from "../../apps/api/node_modules/@hono/node-server";
import { createApp } from "../../apps/api/src/api/app.ts";
import { bootstrap } from "../../apps/api/src/bootstrap/index.ts";
import { OPERATION_CLASS_ASSIGNMENT } from "../../packages/security/src/index.ts";
import { roleAssignmentRig, rolePrincipal } from "../harness/api/role-assignment-rig.ts";
import { syntheticApiEnv } from "../harness/config/api-env.ts";
import { createMemoryStore } from "../harness/rate-limit/memory-store.ts";

// PR-L2-5-0 (TC-SPEC-160-36-3-003): bootstrap() gives the app the registry of r39x_audit_write_failures_total (SPEC-160 §36.3,
// §42) with the environment of the configuration and the Operation IDs of the release as its bounded operation set. The database
// package and the server are doubles (no socket, no database). Written before the wiring exists. Synthetic env only.
vi.mock("@off-r39x/db", async (get) => {
  const real = await get<typeof import("@off-r39x/db")>();
  return {
    ...real,
    createDatabase: vi.fn(() => ({ pool: { synthetic: "pool" }, close: vi.fn(async () => {}) })),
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
});

interface Metrics {
  failure(operation: string, reason: string): void;
  snapshot(): { failures: unknown[] };
}

describe("TC-SPEC-160-36-3-003 bootstrap gives the app the audit write failure metrics (SPEC-160 §36.3, §42, OBS-MET-001)", () => {
  it("TC-SPEC-160-36-3-003 createApp receives auditWriteFailures: empty at start, labelled with the configured environment, accepting every Operation ID of the release and refusing another", async () => {
    const runtime = bootstrap(syntheticApiEnv(), { rateLimitStore: createMemoryStore() });
    try {
      expect(serve).toHaveBeenCalled();
      const dependencies = vi.mocked(createApp).mock.calls[0]?.[0] as unknown as {
        auditWriteFailures?: Metrics;
      };
      const metrics = dependencies.auditWriteFailures;
      expect(metrics).toBeDefined();
      expect(metrics?.snapshot().failures).toEqual([]);
      metrics?.failure("API-ADM-CNT-007", "temporary_failure");
      expect(metrics?.snapshot().failures).toEqual([
        {
          environment: "test",
          operation: "API-ADM-CNT-007",
          reason_category: "temporary_failure",
          value: 1,
        },
      ]);
      const operations = [...OPERATION_CLASS_ASSIGNMENT.keys()];
      expect(operations).toEqual(
        expect.arrayContaining(["API-ADM-ROL-001", "API-ADM-ROL-002", "API-ADM-ROL-003"]),
      );
      for (const operation of operations)
        expect(() => metrics?.failure(operation, "unexpected_error"), operation).not.toThrow();
      expect(() => metrics?.failure("API-NOT-AN-OPERATION", "unexpected_error")).toThrow();
    } finally {
      await runtime.close();
    }
  });

  it("TC-SPEC-160-36-3-003 (b) bootstrap returns the same registry as auditWriteFailureMetrics, so a real Capability denial whose Audit fails is read back from the runtime", async () => {
    const runtime = bootstrap(syntheticApiEnv(), { rateLimitStore: createMemoryStore() });
    try {
      const dependencies = vi.mocked(createApp).mock.calls[0]?.[0] as unknown as {
        auditWriteFailures?: Metrics;
      };
      const exposed = (runtime as unknown as { auditWriteFailureMetrics?: Metrics })
        .auditWriteFailureMetrics;
      expect(exposed).toBeDefined();
      expect(exposed).toBe(dependencies.auditWriteFailures);
      expect(exposed?.snapshot().failures).toEqual([]);
      // The real routes of API-ADM-ROL-001 with the runtime's registry: a Staff-only Principal is refused at the Capability
      // gate and the denial Audit fails (the store reports a temporary failure).
      const rig = roleAssignmentRig({
        principal: () => rolePrincipal("staff_only"),
        dependencies: { auditWriteFailures: exposed },
      });
      rig.roles.inject("ROLE.DENIAL_UNAVAILABLE");
      expect((await rig.listRoles()).status).toBe(403);
      expect(exposed?.snapshot().failures).toEqual([
        {
          environment: "test",
          operation: "API-ADM-ROL-001",
          reason_category: "temporary_failure",
          value: 1,
        },
      ]);
    } finally {
      await runtime.close();
    }
  });
});
