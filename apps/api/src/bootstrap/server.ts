import { StartupFailure } from "@off-r39x/config";
import { emitStartupFailure } from "@off-r39x/observability";
import { bootstrap } from "./index.ts";

function reportStartupFailure(error: unknown): void {
  emitStartupFailure("API", error instanceof StartupFailure ? error : undefined, process.env);
}

function finish(code: number): void {
  const flushDeadline = setTimeout(() => process.exit(code), 2000);
  process.stdout.write("", () => {
    clearTimeout(flushDeadline);
    process.exit(code);
  });
}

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
  process.exitCode = 1;
}
