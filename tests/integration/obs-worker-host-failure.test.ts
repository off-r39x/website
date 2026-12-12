// PR-B C4 (TC-OBS-REC-010-003, G6): what the Worker host reports when it fails outside item processing (SPEC-160
// v2.11.0 section 22.4 OBS-REC-010 1, 3, 4, 6, SPEC-180 section 17 / INF-RWY-005). Both hosts (Email Worker and
// Reconciliation Worker) run on a real socket with a `report` double: a readiness exception is READINESS_EXCEPTION
// (answered 503), a tick that rejects is TICK_FAILED, a port in use is HEALTH_SERVER_FAILED, a dependency close that
// rejects is SHUTDOWN_FAILED (once per shutdown, never a deadline overrun), and a shutdown that outlives the 15 s
// deadline (a child process, the real process deadline) reports SHUTDOWN_TIMEOUT with the elapsed time. A failed
// drain keeps the 15 s deadline armed (in process with fake timers and, in a child process, with a handle that
// remains): the deadline then reports nothing more and ends the process with 1; a clean drain clears it.
// A listen failure is HEALTH_SERVER_FAILED and then SHUTDOWN_FAILED, in this order (the failed listen starts a stop
// whose server close fails; a characterization of the present behavior). What a report
// holds is a fixed kind (and a duration): never an Error and never a security.fail_closed.triggered equivalent. The
// shutdown and drain behavior itself is the one of TC-FOUNDATION-RUNTIME-022 (unchanged).
// Synthetic data only; ports are ephemeral.
//
// Written before the implementation: the hosts take `failure()` and not `report(...)`, so a host failure calls an
// undefined function (an intended failure; this file does not type-check until `report` exists).
import { spawn } from "node:child_process";
import {
  type ClientRequest,
  createServer,
  type IncomingMessage,
  request,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { TIMEOUTS } from "@off-r39x/reliability";
import { afterEach, describe, expect, it, type MockInstance, vi } from "vitest";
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
/**
 * A readiness request on a real connection (no fetch: its timers are not faked). The returned promise settles when the
 * host has received the request and is waiting on the readiness check.
 */
function inFlightReadiness(port: number, arrived: Promise<void>): Promise<ClientRequest> {
  const client = request({ host: "127.0.0.1", port, path: "/internal/health/ready", agent: false });
  // The connection is cut on purpose (by the test or by the deadline); the client error is expected.
  client.on("error", () => {});
  client.end();
  return arrived.then(() => client);
}
/** A readiness check that announces each call and stays pending until released (never, if not released). */
function gatedReadiness() {
  let arrive: () => void = () => {};
  const arrived = new Promise<void>((resolve) => {
    arrive = resolve;
  });
  const pending: Array<(ready: boolean) => void> = [];
  return {
    arrived,
    checkReadiness: () => {
      arrive();
      return new Promise<boolean>((resolve) => pending.push(resolve));
    },
    release: () => {
      for (const resolve of pending.splice(0)) resolve(true);
    },
  };
}
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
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
let exitSpy: MockInstance<typeof process.exit> | undefined;
afterEach(() => {
  vi.useRealTimers();
  exitSpy?.mockRestore();
  exitSpy = undefined;
  // The host sets process.exitCode on a failed listen; the test process must not inherit it.
  process.exitCode = exitCodeBefore;
});
/**
 * A drain that fails leaves the 15 s deadline armed (SPEC-180 section 17, INF-RWY-005) (it ends the process with exit(1) two seconds after it
 * fires). In process that would call process.exit in the test runner, so those cases fake the timers the host uses
 * (not nextTick / queueMicrotask / performance: server close callbacks arrive on process.nextTick) and spy on exit.
 * Install it before the host starts: the host creates its timers when it starts.
 */
function armDeadlineSpies(): MockInstance<typeof process.exit> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  return exitSpy;
}
/** The deadline of a failed drain: it fires and reports nothing more, then the process is ended with 1. */
function expectDeadlineStillEndsProcess(spy: MockInstance<typeof process.exit>, calls: Report[]) {
  const before = calls.length;
  vi.advanceTimersByTime(TIMEOUTS.reconciliationItemMs);
  // The drain has settled: a deadline that fires after it is not a SHUTDOWN_TIMEOUT.
  expect(calls.some((call) => call.kind === "SHUTDOWN_TIMEOUT")).toBe(false);
  expect(calls).toHaveLength(before);
  expect(process.exitCode).toBe(1);
  expect(spy).not.toHaveBeenCalled();
  vi.advanceTimersByTime(TIMEOUTS.poolAcquireMs);
  expect(spy).toHaveBeenCalledTimes(1);
  expect(spy).toHaveBeenCalledWith(1);
  expect(calls).toHaveLength(before);
}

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

    it("TC-OBS-REC-010-003 (c) a response failure that arrives later as an error event is HEALTH_SERVER_FAILED once per response, and the host keeps serving", async () => {
      const { calls, report } = reports();
      const host = startWorkerHost({
        worker: quietWorker(),
        port: 0,
        checkReadiness: async () => true,
        close: async () => {},
        report,
      });
      // Fault injection: the server-side responses, observed after the host's own request listener. The no-op
      // listener only keeps an unobserved error from crashing the test runner; it records nothing.
      const responses: ServerResponse[] = [];
      host.server.on("request", (_request: IncomingMessage, response: ServerResponse) => {
        responses.push(response);
        response.on("error", () => {});
      });
      const port = await listening(host);
      try {
        expect((await fetch(`http://127.0.0.1:${port}/internal/health/live`)).status).toBe(200);
        expect(calls).toEqual([]);
        // A write failure that the socket reports after the handler returned (OBS-REC-010 table: the health
        // endpoint server fails to respond), twice on the same response: one report.
        const [response] = responses;
        response?.emit("error", new Error("Synthetic write failure"));
        response?.emit("error", new Error("Synthetic write failure"));
        expect(calls).toEqual([{ kind: "HEALTH_SERVER_FAILED" }]);
        expect((await fetch(`http://127.0.0.1:${port}/internal/health/live`)).status).toBe(200);
        expect(calls).toEqual([{ kind: "HEALTH_SERVER_FAILED" }]);
      } finally {
        await host.stop();
      }
      expectOnlyFixedReports(calls);
    });

    it("TC-OBS-REC-010-003 (c) a connection that is cut before the response is finished is HEALTH_SERVER_FAILED once, and the host keeps serving", async () => {
      const { calls, report } = reports();
      const gate = gatedReadiness();
      const host = startWorkerHost({
        worker: quietWorker(),
        port: 0,
        checkReadiness: gate.checkReadiness,
        close: async () => {},
        report,
      });
      const port = await listening(host);
      try {
        // A real connection cut while the host waits on the readiness check: the response closes before it is
        // finished, so the health endpoint server failed to respond (OBS-REC-010 table).
        const client = await inFlightReadiness(port, gate.arrived);
        client.destroy();
        await vi.waitFor(() => expect(calls).toEqual([{ kind: "HEALTH_SERVER_FAILED" }]));
        // The check then completes and the host writes to the closed response: nothing more is reported.
        gate.release();
        await turn();
        expect((await fetch(`http://127.0.0.1:${port}/internal/health/live`)).status).toBe(200);
        expect(calls).toEqual([{ kind: "HEALTH_SERVER_FAILED" }]);
      } finally {
        await host.stop();
      }
      expectOnlyFixedReports(calls);
    });

    it("TC-OBS-REC-010-003 (c) a port that is in use is HEALTH_SERVER_FAILED and then SHUTDOWN_FAILED, exactly these two, the stop rejects, and the deadline stays armed", async () => {
      const spy = armDeadlineSpies();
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
        await vi.waitFor(() => expect(calls).toHaveLength(2));
        // The failed listen starts a stop whose server close fails (the server is not listening): the present behavior, fixed as a characterization.
        await expect(host.stop()).rejects.toThrow("Worker shutdown failed");
        expect(calls).toEqual([{ kind: "HEALTH_SERVER_FAILED" }, { kind: "SHUTDOWN_FAILED" }]);
        expectDeadlineStillEndsProcess(spy, calls);
      } finally {
        await new Promise<void>((resolve) => occupied.close(() => resolve()));
      }
      expect(calls).toEqual([{ kind: "HEALTH_SERVER_FAILED" }, { kind: "SHUTDOWN_FAILED" }]);
      expectOnlyFixedReports(calls);
    });

    it("TC-OBS-REC-010-003 (d) a dependency close that rejects is one SHUTDOWN_FAILED, the stop rejects, and it is not a deadline overrun", async () => {
      const spy = armDeadlineSpies();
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
      // The drain failed: the 15 s deadline stays armed and still ends the process (INF-RWY-005).
      expectDeadlineStillEndsProcess(spy, calls);
    });

    it("TC-OBS-REC-010-003 (d) a worker stop and a dependency close that both reject are still one SHUTDOWN_FAILED per shutdown", async () => {
      const spy = armDeadlineSpies();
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
      expectDeadlineStillEndsProcess(spy, calls);
    });

    it("TC-OBS-REC-010-003 (d) a worker stop that rejects is SHUTDOWN_FAILED at once, even while the dependency close hangs, and the overrun is still SHUTDOWN_TIMEOUT", async () => {
      const spy = armDeadlineSpies();
      const { calls, report } = reports();
      const host = startWorkerHost({
        worker: quietWorker({
          stop: async () => {
            throw new Error("Synthetic worker stop failure");
          },
        }),
        port: 0,
        checkReadiness: async () => true,
        // A dependency close that never settles: the drain cannot finish before the deadline.
        close: () => new Promise<void>(() => {}),
        report,
      });
      await listening(host);
      void host.stop().catch(() => {});
      // setImmediate is not faked: the rejected worker stop and the server close callback have run.
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));
      // The stop already ended with an exception (OBS-REC-010 table): it is reported now, not after the close.
      expect(calls).toEqual([{ kind: "SHUTDOWN_FAILED" }]);
      // The drain has not settled when the deadline fires: that is an overrun (OBS-REC-010 3), and the failure
      // already reported is not reported again.
      vi.advanceTimersByTime(TIMEOUTS.reconciliationItemMs);
      expect(calls.map((call) => call.kind)).toEqual(["SHUTDOWN_FAILED", "SHUTDOWN_TIMEOUT"]);
      expect(process.exitCode).toBe(1);
      expect(spy).not.toHaveBeenCalled();
      vi.advanceTimersByTime(TIMEOUTS.poolAcquireMs);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(1);
      expect(calls.filter((call) => call.kind === "SHUTDOWN_FAILED")).toHaveLength(1);
      expectOnlyFixedReports(calls);
    });

    it("TC-OBS-REC-010-003 (d) a worker stop that rejects while a health response is in flight is SHUTDOWN_FAILED at once, and the server close that outlives the deadline is SHUTDOWN_TIMEOUT", async () => {
      const spy = armDeadlineSpies();
      const { calls, report } = reports();
      const gate = gatedReadiness();
      const host = startWorkerHost({
        worker: quietWorker({
          stop: async () => {
            throw new Error("Synthetic worker stop failure");
          },
        }),
        port: 0,
        // Never released: one health response stays in flight, so the server close cannot finish.
        checkReadiness: gate.checkReadiness,
        close: async () => {},
        report,
      });
      const port = await listening(host);
      await inFlightReadiness(port, gate.arrived);
      void host.stop().catch(() => {});
      await turn();
      await turn();
      expect(calls).toEqual([{ kind: "SHUTDOWN_FAILED" }]);
      // The worker stop failed, but the server close is still running: the shutdown has not finished when the
      // deadline fires, so that is an overrun (OBS-REC-010 3).
      vi.advanceTimersByTime(TIMEOUTS.reconciliationItemMs);
      expect(calls.map((call) => call.kind)).toEqual(["SHUTDOWN_FAILED", "SHUTDOWN_TIMEOUT"]);
      // The deadline cuts the in-flight connection itself: that is not a health server failure.
      await turn();
      await turn();
      expect(calls.map((call) => call.kind)).toEqual(["SHUTDOWN_FAILED", "SHUTDOWN_TIMEOUT"]);
      expect(process.exitCode).toBe(1);
      expect(spy).not.toHaveBeenCalled();
      vi.advanceTimersByTime(TIMEOUTS.poolAcquireMs);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(1);
      expectOnlyFixedReports(calls);
    });

    it("TC-OBS-REC-010-003 (d) a dependency close that the deadline starts and that rejects is SHUTDOWN_FAILED after the SHUTDOWN_TIMEOUT, each once", async () => {
      const spy = armDeadlineSpies();
      const { calls, report } = reports();
      const host = startWorkerHost({
        // A worker stop that never settles: the drain never reaches its own dependency close.
        worker: quietWorker({ stop: () => new Promise<void>(() => {}) }),
        port: 0,
        checkReadiness: async () => true,
        close: async () => {
          throw new Error("Synthetic close failure");
        },
        report,
      });
      await listening(host);
      void host.stop().catch(() => {});
      await turn();
      expect(calls).toEqual([]);
      // The deadline reports the overrun and starts the dependency close itself (OBS-REC-010 3); that close ends
      // with an exception, so the shutdown also failed (OBS-REC-010 table, SHUTDOWN_FAILED).
      vi.advanceTimersByTime(TIMEOUTS.reconciliationItemMs);
      await turn();
      await turn();
      expect(calls.map((call) => call.kind)).toEqual(["SHUTDOWN_TIMEOUT", "SHUTDOWN_FAILED"]);
      expect(process.exitCode).toBe(1);
      expect(spy).not.toHaveBeenCalled();
      vi.advanceTimersByTime(TIMEOUTS.poolAcquireMs);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(1);
      expect(calls.map((call) => call.kind)).toEqual(["SHUTDOWN_TIMEOUT", "SHUTDOWN_FAILED"]);
      expectOnlyFixedReports(calls);
    });

    it("TC-OBS-REC-010-003 (d) a clean shutdown reports nothing and clears the deadline", async () => {
      const spy = armDeadlineSpies();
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
      // The deadline was cleared by the successful drain: nothing fires, nothing ends the process.
      vi.advanceTimersByTime(TIMEOUTS.reconciliationItemMs + TIMEOUTS.poolAcquireMs);
      expect(spy).not.toHaveBeenCalled();
      expect(calls).toEqual([]);
    });
  },
);

describe.each(["email", "reconciliation"] as const)(
  "TC-OBS-REC-010-003 (e) %s Worker shutdown deadline in a child process (INF-RWY-005)",
  (service) => {
    async function run(mode: "ignored" | "cooperative" | "failed-close") {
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
        const { code, signal } = await new Promise<{
          code: number | null;
          signal: NodeJS.Signals | null;
        }>((resolve, reject) => {
          child.once("error", reject);
          child.once("close", (exitCode, exitSignal) =>
            resolve({ code: exitCode, signal: exitSignal }),
          );
        });
        return {
          code,
          signal,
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
      // Node timers start and fire on the event loop's cached millisecond clock, while the host measures the elapsed
      // time with performance.now() and floors it; the reported duration can fall a few ms short of the 15 s
      // deadline, so the lower bound allows 10 ms.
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

    it("TC-OBS-REC-010-003 (g) a dependency close that rejects while a handle remains reports SHUTDOWN_FAILED only and the deadline ends the process with 1", async () => {
      const result = await run("failed-close");
      // Ended by the process deadline (exit code 1), not killed by the watchdog (SIGKILL, exit code null).
      expect(result.signal).toBeNull();
      expect(result.code).toBe(1);
      expect(result.elapsed).toBeGreaterThanOrEqual(15_000);
      expect(result.elapsed).toBeLessThan(19_000);
      expect(result.reports).toEqual(["report:SHUTDOWN_FAILED"]);
      expect(result.stdout).toContain("dependency-close");
      expect(result.stdout).not.toContain("drained");
      expect(result.stderr).toBe("");
      expect(result.stdout).not.toContain("security.fail_closed");
    }, 20_000);
  },
);
