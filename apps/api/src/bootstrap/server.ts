import { StartupFailure } from "@off-r39x/config";
import { emitStartupFailure, guardStreamErrors } from "@off-r39x/observability";

function reportStartupFailure(error: unknown): void {
  emitStartupFailure("API", error instanceof StartupFailure ? error : undefined, process.env);
}

function finish(code: number): void {
  // A closed stdout fails the flush through an error event: it must not reach Node's default handler (OBS-REC-011 6).
  guardStreamErrors(process.stdout);
  const flushDeadline = setTimeout(() => process.exit(code), 2000);
  process.stdout.write("", () => {
    clearTimeout(flushDeadline);
    process.exit(code);
  });
}

// The bootstrap module is loaded here, not by a static import: its modules can throw while they initialize (the route
// registry and /auth/* allowlist checks of api/routes.ts). That is before the environment is validated, so it is a
// startup Security Configuration failure whatever the exception (OBS-REC-011 3, OBS-SEC-014). It is recorded and ends
// the process as a synchronous bootstrap failure does (the catch of start), instead of Node's stack on stderr.
void import("./index.ts").then(start, (error: unknown) => {
  reportStartupFailure(error);
  finish(1);
});

function start({ bootstrap }: typeof import("./index.ts")): void {
  try {
    const runtime = bootstrap(process.env);
    // A listen failure leaves the server, probe and pool behind: record it and end the process (OBS-REC-011 6).
    runtime.listening.catch((error: unknown) => {
      reportStartupFailure(error);
      finish(1);
    });
    let closing = false;
    const shutdown = () => {
      if (closing) return;
      closing = true;
      runtime.beginDrain();
      const deadline = setTimeout(() => {
        if ("closeAllConnections" in runtime.server) runtime.server.closeAllConnections();
        finish(1);
      }, 20000);
      deadline.unref();
      void runtime.close().then(
        () => {
          clearTimeout(deadline);
          finish(0);
        },
        () => {
          clearTimeout(deadline);
          finish(1);
        },
      );
    };
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
  } catch (error) {
    // A StartupFailure is a failed step after the configuration was validated (OBS-REC-011). Anything else is a
    // configuration failure, possibly before the environment is known (OBS-SEC-014): no environment is invented.
    reportStartupFailure(error);
    // A step may have started the rate limit store client or the readiness probe, whose handles would keep the process
    // alive: end it within the same deadline as a listen failure (OBS-REC-011 5).
    finish(1);
  }
}
