import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import type { Worker } from "@off-r39x/application/worker";
import type { WorkerHostFailure } from "@off-r39x/observability";
import { TIMEOUTS } from "@off-r39x/reliability";

export interface WorkerHostDependencies {
  worker: Worker;
  port: number;
  checkReadiness(): Promise<boolean>;
  close(): Promise<void>;
  /** OBS-REC-010: a fixed kind (and the elapsed time of a shutdown overrun), never an error. */
  report(failure: Exclude<WorkerHostFailure, { kind: "JOB_FAILED" }>): void;
}
/** Platform-only listener. Deployment must not assign a public worker domain. */
export function startWorkerHost(dependencies: WorkerHostDependencies) {
  // A report is observation only: its own failure never changes the host's behavior.
  const report: WorkerHostDependencies["report"] = (failure) => {
    try {
      dependencies.report(failure);
    } catch {
      /* Never serialize raw errors. */
    }
  };
  let stopping = false;
  // Set when the shutdown deadline cuts the connections itself: those are not health server failures.
  let cutByDeadline = false;
  let drain: Promise<void> | undefined;
  const sockets = new Set<Socket>();
  const respond = async (request: IncomingMessage, response: ServerResponse) => {
    response.setHeader("Content-Type", "application/json");
    if (
      request.method !== "GET" ||
      !["/internal/health/live", "/internal/health/ready"].includes(request.url ?? "")
    ) {
      response.writeHead(404).end('{"status":"not_found"}');
      return;
    }
    let ready = !stopping;
    if (request.url === "/internal/health/ready") {
      try {
        ready = ready && (await dependencies.checkReadiness()) && dependencies.worker.ready();
      } catch {
        report({ kind: "READINESS_EXCEPTION" });
        ready = false;
      }
    }
    response
      .writeHead(ready ? 200 : 503)
      .end(ready ? '{"status":"ok"}' : '{"status":"unavailable"}');
  };
  const server = createServer(async (request, response) => {
    // A response that cannot be written is HEALTH_SERVER_FAILED, once per response, whether it
    // fails in the handler, later as an error event, or closes before it finished because the
    // connection was cut or the socket write failed (OBS-REC-010); answer 503 if nothing was sent yet.
    let failed = false;
    const fail = () => {
      if (failed) return;
      failed = true;
      report({ kind: "HEALTH_SERVER_FAILED" });
      try {
        if (!response.headersSent) response.writeHead(503).end('{"status":"unavailable"}');
        else response.destroy();
      } catch {
        /* Best effort. */
      }
    };
    response.on("error", fail);
    response.on("close", () => {
      if (!response.writableFinished && !cutByDeadline) fail();
    });
    try {
      await respond(request, response);
    } catch {
      fail();
    }
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.listen(dependencies.port, "0.0.0.0");
  // Tick errors are sanitized; no completion or last-success metric is fabricated.
  const tick = () => {
    if (!stopping) void dependencies.worker.tick().catch(() => report({ kind: "TICK_FAILED" }));
  };
  const interval = setInterval(tick, TIMEOUTS.reconciliationItemMs);
  server.on("error", () => {
    report({ kind: "HEALTH_SERVER_FAILED" });
    process.exitCode = 1;
    void stop().catch(() => {});
  });
  tick();
  function stop(): Promise<void> {
    if (drain) return drain;
    stopping = true;
    const startedAt = performance.now();
    clearInterval(interval);
    let forced = false;
    let settled = false;
    let dependencyClose: Promise<void> | undefined;
    const closeDependencies = () =>
      (dependencyClose ??= Promise.resolve().then(() => dependencies.close()));
    // One SHUTDOWN_FAILED per shutdown, reported when the first failure is detected, whether the
    // drain or the deadline started the failing step: a later dependency close that hangs must not
    // hold it back until the deadline, and a close the deadline started is not discarded (OBS-REC-010).
    let failed = false;
    const fail = () => {
      if (failed) return;
      failed = true;
      report({ kind: "SHUTDOWN_FAILED" });
    };
    // This is a process deadline, not a Promise.race that abandons live work.
    // Unknown in-flight results remain unknown; no later item may be started.
    const deadline = setTimeout(() => {
      forced = true;
      process.exitCode = 1;
      // Install the terminal action before any best-effort cleanup can fail.
      setTimeout(() => process.exit(1), TIMEOUTS.poolAcquireMs);
      try {
        // A deadline that fires after the drain settled is not an overrun (OBS-REC-010 3).
        if (!settled) {
          report({
            kind: "SHUTDOWN_TIMEOUT",
            durationMs: Math.floor(performance.now() - startedAt),
          });
        }
      } catch {
        /* Never serialize raw shutdown errors. */
      }
      cutByDeadline = true;
      try {
        server.closeAllConnections();
      } catch {
        /* Best effort; hard exit is armed. */
      }
      for (const socket of sockets) {
        try {
          socket.destroy();
        } catch {
          /* Best effort. */
        }
      }
      void closeDependencies().catch(fail);
      // Referenced timer bounds best-effort pool close and log flushing to <=2s.
    }, TIMEOUTS.reconciliationItemMs);
    drain = (async () => {
      const closed = new Promise<void>((resolve, reject) =>
        server.close((error) =>
          error ? reject(new Error("Worker health shutdown failed")) : resolve(),
        ),
      );
      // Each step is followed to its own end: a step that fails early does not settle the drain while
      // another one (such as a server close held by a connection) is still running (OBS-REC-010 3).
      const followed = (step: Promise<void>) => step.then(() => undefined, fail);
      await Promise.all([
        followed(Promise.resolve().then(() => dependencies.worker.stop())),
        followed(closed),
      ]);
      try {
        await closeDependencies();
      } catch {
        fail();
      }
      settled = true;
      // A failed drain keeps the deadline armed so the process still exits (SPEC-180 section 17,
      // INF-RWY-005); a deadline that fires after the drain settled is not an overrun and reports
      // nothing (OBS-REC-010 3).
      if (failed || forced) throw new Error("Worker shutdown failed");
      clearTimeout(deadline);
    })();
    return drain;
  }
  return { server, stop };
}
