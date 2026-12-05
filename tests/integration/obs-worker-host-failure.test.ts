// PR-B C4 (TC-OBS-REC-010-003, G6): what the Worker host reports when it fails outside item processing (SPEC-160
// v2.8.0 section 22.4 OBS-REC-010 1, 3, 4, 6, SPEC-180 section 17 / INF-RWY-005). Both hosts (Email Worker and
// Reconciliation Worker) run on a real socket with a `report` double: a readiness exception is READINESS_EXCEPTION
// (answered 503), a tick that rejects is TICK_FAILED, a port in use is HEALTH_SERVER_FAILED, a dependency close that
// rejects is SHUTDOWN_FAILED (once per shutdown, never a deadline overrun), and a shutdown that outlives the 15 s
// deadline (a child process, the real process deadline) reports SHUTDOWN_TIMEOUT with the elapsed time. What a report
// holds is a fixed kind (and a duration): never an Error and never a security.fail_closed.triggered equivalent. The
// shutdown and drain behavior itself is the one of TC-FOUNDATION-RUNTIME-022 (unchanged).
// Synthetic data only; ports are ephemeral.
//
// Written before the implementation: the hosts take `failure()` and not `report(...)`, so a host failure calls an
// undefined function (an intended failure; this file does not type-check until `report` exists).
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startWorkerHost as emailHost } from "../../apps/email-worker/src/bootstrap/host.ts";
import { startWorkerHost as reconciliationHost } from "../../apps/reconciliation-worker/src/bootstrap/host.ts";

type Report = { kind: string; durationMs?: number };
const HOSTS = [
  ["email", emailHost],
  ["reconciliation", reconciliationHost],
] as const;
const KINDS = [
  "JOB_FAILED",
  "TICK_FAILED",
  "HEALTH_SERVER_FAILED",
  "SHUTDOWN_FAILED",
  "SHUTDOWN_TIMEOUT",
  "READINESS_EXCEPTION",
];

const quietWorker = (
  overrides: Partial<{ tick: () => Promise<void>; stop: () => Promise<void> }> = {},
) => ({
  tick: overrides.tick ?? (async () => {}),
  stop: overrides.stop ?? (async () => {}),
  ready: () => true,
});
async function listening(host: { server: Server }): Promise<number> {
  if (!host.server.listening)
    await new Promise<void>((resolve) => host.server.once("listening", resolve));
  return (host.server.address() as AddressInfo).port;
}
/** A report double: the failures the host reports, in order. */
function reports() {
  const calls: Report[] = [];
  return { calls, report: (failure: Report) => void calls.push(failure) };
}
/** (f) A report is a fixed kind (and a duration): no Error, no message, not the security event. */
function expectOnlyFixedReports(calls: readonly Report[]): void {
  for (const call of calls) {
    expect(KINDS, JSON.stringify(call)).toContain(call.kind);
    expect(Object.keys(call).every((key) => key === "kind" || key === "durationMs")).toBe(true);
    expect(call).not.toBeInstanceOf(Error);
  }
  expect(JSON.stringify(calls)).not.toContain("Synthetic");
  expect(JSON.stringify(calls)).not.toContain("security.fail_closed");
}

const exitCodeBefore = process.exitCode;
afterEach(() => {
  // The host sets process.exitCode on a failed listen; the test process must not inherit it.
  process.exitCode = exitCodeBefore;
});

describe.each(HOSTS)(
  "TC-OBS-REC-010-003 %s Worker host failure reports (OBS-REC-010, INF-RWY-005)",
  (_name, startWorkerHost) => {
    it("TC-OBS-REC-010-003 (a) a readiness check that throws is READINESS_EXCEPTION, once per evaluation, and the answer is 503", async () => {
      const { calls, report } = reports();
      const host = startWorkerHost({
        worker: quietWorker(),
        port: 0,
        checkReadiness: async () => {
          throw new Error("Synthetic readiness failure");
        },
        close: async () => {},
        report,
      });
      const port = await listening(host);
      try {
        const first = await fetch(`http://127.0.0.1:${port}/internal/health/ready`);
        expect(first.status).toBe(503);
        expect(await first.json()).toEqual({ status: "unavailable" });
        expect(calls).toEqual([{ kind: "READINESS_EXCEPTION" }]);
        await fetch(`http://127.0.0.1:${port}/internal/health/ready`);
        expect(calls).toEqual([{ kind: "READINESS_EXCEPTION" }, { kind: "READINESS_EXCEPTION" }]);
        // Liveness runs no check and reports nothing.
        expect((await fetch(`http://127.0.0.1:${port}/internal/health/live`)).status).toBe(200);
        expect(calls).toHaveLength(2);
      } finally {
        await host.stop();
      }
      expectOnlyFixedReports(calls);
    });

    it("TC-OBS-REC-010-003 (b) a tick that rejects is TICK_FAILED once, and the host keeps serving", async () => {
      const { calls, report } = reports();
      const host = startWorkerHost({
        worker: quietWorker({
          tick: async () => {
            throw new Error("Synthetic tick failure");
          },
        }),
        port: 0,
        checkReadiness: async () => true,
        close: async () => {},
        report,
      });
      const port = await listening(host);
      try {
        await vi.waitFor(() => expect(calls).toEqual([{ kind: "TICK_FAILED" }]));
        expect((await fetch(`http://127.0.0.1:${port}/internal/health/live`)).status).toBe(200);
      } finally {
        await host.stop();
      }
      expect(calls).toEqual([{ kind: "TICK_FAILED" }]);
      expectOnlyFixedReports(calls);
    });

    it("TC-OBS-REC-010-003 (c) a port that is in use is HEALTH_SERVER_FAILED once", async () => {
      const occupied = createServer();
      await new Promise<void>((resolve) => occupied.listen(0, "0.0.0.0", resolve));
      const { calls, report } = reports();
      try {
        const host = startWorkerHost({
          worker: quietWorker(),
          port: (occupied.address() as AddressInfo).port,
          checkReadiness: async () => true,
          close: async () => {},
          report,
        });
        await vi.waitFor(() =>
          expect(calls.filter((call) => call.kind === "HEALTH_SERVER_FAILED")).toHaveLength(1),
        );
        await host.stop().catch(() => {});
      } finally {
        await new Promise<void>((resolve) => occupied.close(() => resolve()));
      }
      expect(calls.filter((call) => call.kind === "HEALTH_SERVER_FAILED")).toHaveLength(1);
      // A failed listen is not a readiness, tick or deadline failure.
      for (const kind of ["READINESS_EXCEPTION", "TICK_FAILED", "SHUTDOWN_TIMEOUT"])
        expect(
          calls.some((call) => call.kind === kind),
          kind,
        ).toBe(false);
      expectOnlyFixedReports(calls);
    });

    it("TC-OBS-REC-010-003 (d) a dependency close that rejects is one SHUTDOWN_FAILED, the stop rejects, and it is not a deadline overrun", async () => {
      const { calls, report } = reports();
      const host = startWorkerHost({
        worker: quietWorker(),
        port: 0,
        checkReadiness: async () => true,
        close: async () => {
          throw new Error("Synthetic close failure");
        },
        report,
      });
      await listening(host);
      await expect(host.stop()).rejects.toThrow("Worker shutdown failed");
      expect(calls.filter((call) => call.kind === "SHUTDOWN_FAILED")).toHaveLength(1);
      expect(calls.some((call) => call.kind === "SHUTDOWN_TIMEOUT")).toBe(false);
      expect(calls).toHaveLength(1);
      expectOnlyFixedReports(calls);
    });

    it("TC-OBS-REC-010-003 (d) a worker stop and a dependency close that both reject are still one SHUTDOWN_FAILED per shutdown", async () => {
      const { calls, report } = reports();
      const host = startWorkerHost({
        worker: quietWorker({
          stop: async () => {
            throw new Error("Synthetic worker stop failure");
          },
        }),
        port: 0,
        checkReadiness: async () => true,
        close: async () => {
          throw new Error("Synthetic close failure");
        },
        report,
      });
      await listening(host);
      await expect(host.stop()).rejects.toThrow("Worker shutdown failed");
      // A second stop() joins the same shutdown and reports nothing more.
      await expect(host.stop()).rejects.toThrow("Worker shutdown failed");
      expect(calls).toEqual([{ kind: "SHUTDOWN_FAILED" }]);
      expectOnlyFixedReports(calls);
    });

    it("TC-OBS-REC-010-003 (d) a clean shutdown reports nothing", async () => {
      const { calls, report } = reports();
      const host = startWorkerHost({
        worker: quietWorker(),
        port: 0,
        checkReadiness: async () => true,
        close: async () => {},
        report,
      });
      await listening(host);
      await host.stop();
      expect(calls).toEqual([]);
    });
  },
);

describe.each(["email", "reconciliation"] as const)(
  "TC-OBS-REC-010-003 (e) %s Worker shutdown deadline in a child process (INF-RWY-005)",
  (service) => {
    async function run(mode: "ignored" | "cooperative") {
      const fixture = fileURLToPath(
        new URL("../harness/providers/runtime-shutdown.mts", import.meta.url),
      );
      const start = performance.now();
      const child = spawn(
        process.execPath,
        ["--disable-warning=ExperimentalWarning", fixture, service, mode],
        {
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (data) => {
        stdout += String(data);
      });
      child.stderr.on("data", (data) => {
        stderr += String(data);
      });
      const watchdog = setTimeout(() => child.kill("SIGKILL"), 19_000);
      try {
        const code = await new Promise<number | null>((resolve, reject) => {
          child.once("error", reject);
          child.once("close", (exitCode) => resolve(exitCode));
        });
        return {
          code,
          stdout,
          stderr,
          elapsed: performance.now() - start,
          reports: stdout.split("\n").filter((line) => line.startsWith("report:")),
        };
      } finally {
        clearTimeout(watchdog);
        if (child.exitCode === null) child.kill("SIGKILL");
      }
    }

    it("TC-OBS-REC-010-003 (e) a shutdown that ignores cancellation reports SHUTDOWN_TIMEOUT once with the elapsed time and exits 1", async () => {
      const result = await run("ignored");
      expect(result.stderr).toBe("");
      expect(result.code).toBe(1);
      expect(result.reports).toHaveLength(1);
      const [line] = result.reports;
      const match = /^report:SHUTDOWN_TIMEOUT:(\d+)$/.exec(line ?? "");
      expect(match, line).not.toBeNull();
      const durationMs = Number(match?.[1]);
      // The deadline is 15 s from the start of the shutdown (SPEC-180 section 17); the report is made when it expires.
      expect(durationMs).toBeGreaterThanOrEqual(14_990);
      expect(durationMs).toBeLessThan(19_000);
      // (f) a deadline overrun is not a security event, and no other failure is reported with it.
      expect(result.stdout).not.toContain("security.fail_closed");
    }, 20_000);

    it("TC-OBS-REC-010-003 (e) a shutdown that stops cooperatively reports nothing and exits 0", async () => {
      const result = await run("cooperative");
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      expect(result.reports).toEqual([]);
      expect(result.stdout).toContain("drained");
    }, 20_000);
  },
);
