// PR-B2 R1 (TC-OBS-COR-012-001): the entry wiring of the two Workers writes the section 19.2 process actor
// (SPEC-160 v2.11.0 OBS-COR-012, section 19.2 Process-level events, OBS-REC-010, section 22.3 / 22.4, section 59 item 76).
//
// bootstrapEmailWorker and bootstrapReconciliationWorker build their logger context (service and actor_type) and hand
// the host a `report` that writes workerHostFailureRecord(...) through that logger. The two pieces are correct only
// together: Email Worker is EMAIL_WORKER / SYSTEM_WORKER, Reconciliation Worker is RECONCILIATION_WORKER /
// SCHEDULED_RECONCILIATION, and every process-level record of the host has an explicit actor_ref null. This file
// drives the real entry code with the real logger schema and a collecting sink. The database is stubbed (no socket,
// no database), startWorkerHost is a double that records the dependencies it was given, and createWorker is the real
// one with its job failure callback recorded. Synthetic data only.
//
// Written before the implementation: the records carry no actor_ref yet, so the actor_ref assertions fail.
import { describe, expect, it, vi } from "vitest";
import { bootstrapEmailWorker } from "../../apps/email-worker/src/main.ts";
import { bootstrapReconciliationWorker } from "../../apps/reconciliation-worker/src/main.ts";
import { syntheticWorkerEnv } from "../harness/config/api-env.ts";

const captured = vi.hoisted(() => ({
  lines: [] as string[],
  hosts: [] as { report: (failure: unknown) => void }[],
  jobFailures: [] as ((job: { operationId: string; operationExecutionId: string }) => void)[],
}));

vi.mock("@off-r39x/db", async (get) => {
  const real = await get<typeof import("@off-r39x/db")>();
  return {
    ...real,
    createDatabase: vi.fn(() => ({ pool: {}, close: async () => {} })),
    checkReadiness: vi.fn(async () => ({ ready: true, failures: [] })),
  };
});
vi.mock("@off-r39x/application/worker", async (get) => {
  const real = await get<typeof import("@off-r39x/application/worker")>();
  return {
    ...real,
    createWorker: vi.fn((...args: Parameters<typeof real.createWorker>) => {
      const failure = args[2];
      if (failure) captured.jobFailures.push(failure);
      return real.createWorker(...args);
    }),
  };
});
// The schema is the real one; only the sink (stdout by default) is replaced.
vi.mock("@off-r39x/observability", async (get) => {
  const real = await get<typeof import("@off-r39x/observability")>();
  return {
    ...real,
    createLogger: vi.fn((context: Parameters<typeof real.createLogger>[0]) =>
      real.createLogger(context, (line) => {
        captured.lines.push(line);
      }),
    ),
  };
});
vi.mock("../../apps/email-worker/src/bootstrap/host.ts", () => ({
  startWorkerHost: vi.fn((dependencies: { report: (failure: unknown) => void }) => {
    captured.hosts.push(dependencies);
    return { server: {}, stop: async () => {} };
  }),
}));
vi.mock("../../apps/reconciliation-worker/src/bootstrap/host.ts", () => ({
  startWorkerHost: vi.fn((dependencies: { report: (failure: unknown) => void }) => {
    captured.hosts.push(dependencies);
    return { server: {}, stop: async () => {} };
  }),
}));

const EXECUTION_ID = "00000000-0000-4000-8000-0000000c0121";
const WORKERS = [
  {
    name: "Email Worker",
    service: "email-worker",
    boot: bootstrapEmailWorker,
    logService: "EMAIL_WORKER",
    actorType: "SYSTEM_WORKER",
    operationId: "WORKER.EMAIL.DELIVERY",
  },
  {
    name: "Reconciliation Worker",
    service: "reconciliation-worker",
    boot: bootstrapReconciliationWorker,
    logService: "RECONCILIATION_WORKER",
    actorType: "SCHEDULED_RECONCILIATION",
    operationId: "RECON.REFUND",
  },
] as const;

describe.each(WORKERS)(
  "TC-OBS-COR-012-001 $name entry wiring writes the section 19.2 process actor (OBS-COR-012, OBS-REC-010)",
  (worker) => {
    it(`TC-OBS-COR-012-001 ${worker.name}: the six host failure records carry its service, its section 19.2 actor_type, an explicit actor_ref null and the validated environment`, () => {
      captured.lines.length = 0;
      captured.hosts.length = 0;
      captured.jobFailures.length = 0;
      const env = syntheticWorkerEnv(worker.service);
      worker.boot(env);
      expect(captured.hosts).toHaveLength(1);
      expect(captured.jobFailures).toHaveLength(1);
      const [host] = captured.hosts;
      const [jobFailed] = captured.jobFailures;
      // Startup wrote nothing: only the failures below are logged (the database and the host are doubles).
      expect(captured.lines).toEqual([]);

      for (const failure of [
        { kind: "TICK_FAILED" },
        { kind: "HEALTH_SERVER_FAILED" },
        { kind: "SHUTDOWN_FAILED" },
        { kind: "SHUTDOWN_TIMEOUT", durationMs: 15_000 },
        { kind: "READINESS_EXCEPTION" },
      ])
        host?.report(failure);
      jobFailed?.({ operationId: worker.operationId, operationExecutionId: EXECUTION_ID });

      const records = captured.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(records).toHaveLength(6);
      expect(records.map((record) => record.event_name).sort()).toEqual([
        "health.readiness.failed",
        "reliability.timeout.occurred",
        "worker.host.failed",
        "worker.host.failed",
        "worker.host.failed",
        "worker.host.failed",
      ]);
      for (const record of records) {
        const name = String(record.event_name);
        expect(record.service, name).toBe(worker.logService);
        expect(record.actor_type, name).toBe(worker.actorType);
        expect("actor_ref" in record, `${name} has the actor_ref key`).toBe(true);
        expect(record.actor_ref, `${name} actor_ref`).toBeNull();
        expect(record.environment, name).toBe(env.APP_ENV);
        // OBS-REC-010 6: a Worker host failure is not a security fail-closed event.
        expect(name).not.toBe("security.fail_closed.triggered");
        expect(record, name).not.toHaveProperty("control_category");
      }
    });

    it(`TC-OBS-COR-012-001 ${worker.name}: no record holds an exception message or a configuration value`, () => {
      captured.lines.length = 0;
      captured.hosts.length = 0;
      captured.jobFailures.length = 0;
      const env = syntheticWorkerEnv(worker.service);
      worker.boot(env);
      const [host] = captured.hosts;
      const [jobFailed] = captured.jobFailures;
      for (const failure of [
        { kind: "TICK_FAILED" },
        { kind: "HEALTH_SERVER_FAILED" },
        { kind: "SHUTDOWN_FAILED" },
        { kind: "SHUTDOWN_TIMEOUT", durationMs: 15_000 },
        { kind: "READINESS_EXCEPTION" },
      ])
        host?.report(failure);
      jobFailed?.({ operationId: worker.operationId, operationExecutionId: EXECUTION_ID });
      expect(captured.lines).toHaveLength(6);
      const output = captured.lines.join("\n");
      expect(output).not.toContain("Synthetic");
      for (const value of Object.values(env)) {
        // Short values ("1", "test", a port) are not distinguishable from record text; the secrets, URLs and
        // identifiers of the configuration are all longer.
        if (value && value.length >= 8) expect(output).not.toContain(value);
      }
      for (const key of ["message", "stack", "error", "cause", "input", "job"])
        for (const line of captured.lines)
          expect(JSON.parse(line) as object, key).not.toHaveProperty(key);
    });
  },
);
