// The process entry of the Reconciliation Worker (the deployed bundle starts here, scripts/build-backend.mts). Only the
// dependency-free startup module is imported statically: every other module can throw while it initializes (the
// Operation ID table that @off-r39x/observability imports). That is before the environment is validated, so it is a
// startup Security Configuration failure whatever the exception (OBS-REC-011 3, OBS-SEC-014): it is recorded, and
// nothing has started that would keep the process alive. ./main.ts holds the bootstrap the tests import.
import { emitStartupSecurityConfiguration } from "@off-r39x/observability/startup";

type Loaded = readonly [
  typeof import("./main.ts"),
  typeof import("@off-r39x/config"),
  typeof import("@off-r39x/observability"),
];

void Promise.all([
  import("./main.ts"),
  import("@off-r39x/config"),
  import("@off-r39x/observability"),
] as const).then(start, () => {
  emitStartupSecurityConfiguration("RECONCILIATION_WORKER", process.env);
  process.exitCode = 1;
});

function start([
  { bootstrapReconciliationWorker },
  { StartupFailure },
  { emitStartupFailure },
]: Loaded): void {
  try {
    const runtime = bootstrapReconciliationWorker(process.env);
    const stop = () => {
      void runtime.stop().catch(() => {
        process.exitCode = 1;
      });
    };
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  } catch (error) {
    emitStartupFailure(
      "RECONCILIATION_WORKER",
      error instanceof StartupFailure ? error : undefined,
      process.env,
    );
    process.exitCode = 1;
  }
}
