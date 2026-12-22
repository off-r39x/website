import { SecurityConfigurationError } from "@off-r39x/config";
import { STARTUP_SECURITY_CONFIGURATION_RECORD } from "@off-r39x/observability";
import { bootstrap } from "./index.ts";

function finish(code: number): void {
  const flushDeadline = setTimeout(() => process.exit(code), 2000);
  process.stdout.write("", () => {
    clearTimeout(flushDeadline);
    process.exit(code);
  });
}

try {
  const runtime = bootstrap(process.env);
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
  // Configuration may be invalid: do not invent an environment identity. Only a configuration failure is a
  // Security Configuration event; a defect exits with code 1 and nothing else (OBS-SEC-011).
  if (error instanceof SecurityConfigurationError)
    process.stderr.write(
      `${JSON.stringify({ ...STARTUP_SECURITY_CONFIGURATION_RECORD, service: "API" })}\n`,
    );
  process.exitCode = 1;
}
