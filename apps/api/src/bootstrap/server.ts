// Only the dependency-free startup module is imported statically: every other module can throw while it initializes
// (the route registry and /auth/* allowlist checks of api/routes.ts, the Operation ID table that
// @off-r39x/observability imports). That is before the environment is validated, so it is a startup Security
// Configuration failure whatever the exception (OBS-REC-011 3, OBS-SEC-014). It is recorded and ends the process as a
// synchronous bootstrap failure does (the catch of start), instead of Node's stack on stderr.
import {
  emitStartupSecurityConfiguration,
  guardStreamErrors,
} from "@off-r39x/observability/startup";

type Loaded = readonly [
  typeof import("./index.ts"),
  typeof import("@off-r39x/config"),
  typeof import("@off-r39x/observability"),
];

function finish(code: number): void {
  // A closed stdout fails the flush through an error event: it must not reach Node's default handler (OBS-REC-011 6).
  guardStreamErrors(process.stdout);
  const flushDeadline = setTimeout(() => process.exit(code), 2000);
  process.stdout.write("", () => {
    clearTimeout(flushDeadline);
    process.exit(code);
  });
}

void Promise.all([
  import("./index.ts"),
  import("@off-r39x/config"),
  import("@off-r39x/observability"),
] as const).then(start, () => {
  emitStartupSecurityConfiguration("API", process.env);
  finish(1);
});

function start([{ bootstrap }, { StartupFailure }, { emitStartupFailure }]: Loaded): void {
  const reportStartupFailure = (error: unknown) =>
    emitStartupFailure("API", error instanceof StartupFailure ? error : undefined, process.env);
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
