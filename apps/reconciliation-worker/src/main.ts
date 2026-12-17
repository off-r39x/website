import { pathToFileURL } from "node:url";
import { createWorker } from "@off-r39x/application/worker";
import {
  asSecurityConfiguration,
  getBuildMigrationSetHash,
  parseServerConfig,
  type ServerConfig,
  StartupFailure,
  startupStep,
} from "@off-r39x/config";
import {
  checkReadiness,
  createDatabase,
  type DatabaseOptions,
  validateDatabaseOptions,
} from "@off-r39x/db";
import {
  createLogger,
  emitStartupFailure,
  type WorkerHostFailure,
  workerHostFailureRecord,
} from "@off-r39x/observability";
import { createResendLookup } from "@off-r39x/provider-resend";
import { createStripeLookup } from "@off-r39x/provider-stripe";
import { systemClock } from "@off-r39x/reliability";
import { createAdvisoryLock } from "./bootstrap/advisory-lock.ts";
import { startWorkerHost, type WorkerHostDependencies } from "./bootstrap/host.ts";

export function bootstrapReconciliationWorker(env: Readonly<Record<string, string | undefined>>) {
  const config = parseServerConfig("reconciliation-worker", env);
  // OBS-REC-011: after the configuration is validated, any other throw is a startup failure.
  return startupStep(config.environment, "UNEXPECTED_INTERNAL_ERROR", () =>
    assembleReconciliationWorker(config),
  );
}

function assembleReconciliationWorker(config: ServerConfig) {
  const migrationSetHash = getBuildMigrationSetHash();
  if (config.service !== "reconciliation-worker") throw new Error("Worker configuration mismatch");
  // Translate validated verify-full URL syntax into DB factory's explicit TLS contract.
  const logger = createLogger({
    service: "RECONCILIATION_WORKER",
    environment: config.environment,
    actor_type: "SCHEDULED_RECONCILIATION",
  });
  const databaseUrl = new URL(config.database.connectionString);
  databaseUrl.searchParams.delete("sslmode");
  // OBS-SEC-011 3: the URL and role checks are the configuration; building the pool and the client is a startup step.
  const databaseOptions: DatabaseOptions = {
    connectionString: databaseUrl.toString(),
    environment: config.environment,
    service: "reconciliation-worker",
    logger,
  };
  asSecurityConfiguration(() => validateDatabaseOptions(databaseOptions));
  const database = startupStep(config.environment, "STARTUP_DATABASE_CLIENT", () =>
    createDatabase(databaseOptions),
  );

  // OBS-REC-010: a Worker host failure is never security.fail_closed.triggered; the record is built in one place.
  const emit = (failure: WorkerHostFailure) => {
    try {
      logger.log(workerHostFailureRecord(failure));
    } catch {
      /* Logging is not Worker authority. */
    }
  };
  const providers = startupStep(config.environment, "STARTUP_PROVIDER_ADAPTER", () => ({
    email: createResendLookup(config.resend.apiKey, fetch, logger),
    payment: createStripeLookup(config.stripe.secretKey, logger),
  }));
  const locks = createAdvisoryLock(database.pool);
  const worker = startupStep(config.environment, "STARTUP_WORKER_JOBS", () =>
    createWorker(systemClock, [], (job) => emit({ kind: "JOB_FAILED", ...job })),
  );
  const hostDependencies: WorkerHostDependencies = {
    worker,
    port: config.http.port,
    checkReadiness: async () =>
      (
        await checkReadiness(database.pool, {
          environment: config.environment,
          ...(migrationSetHash ? { migrationSetHash } : {}),
          expectedEnvironmentMarker: config.database.expectedEnvironmentMarker,
          environmentMarkerSetting: config.database.environmentMarkerSetting,
          metadata: config.database.metadata,
          ...(config.database.directoryMapping
            ? { directoryMapping: config.database.directoryMapping }
            : {}),
        })
      ).ready,
    close: database.close,
    report: emit,
  };
  const host = startupStep(config.environment, "STARTUP_WORKER_HOST", () =>
    startWorkerHost(hostDependencies),
  );
  // Empty registry has no invented operation keys, side effects or success metrics.
  return { ...host, providers, worker, locks };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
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
