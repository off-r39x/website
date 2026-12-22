// The record of a startup Security Configuration failure (SPEC-160 §22.2 OBS-SEC-014), on its own. It imports nothing:
// a process entry loads it statically and everything else dynamically, so an exception while those modules initialize
// (the Operation ID table this package's root imports, the route registry checks of the API) is still recorded
// (OBS-REC-011 3: a failure before the environment is validated is a configuration failure, whatever the exception).

/** SPEC-160 §19.2 (OBS-COR-012): the actor_type of each process's own events (actor_ref is always null). */
export const PROCESS_ACTOR_TYPES = Object.freeze({
  API: "GUEST",
  EMAIL_WORKER: "SYSTEM_WORKER",
  RECONCILIATION_WORKER: "SCHEDULED_RECONCILIATION",
} as const);
export type ProcessService = keyof typeof PROCESS_ACTOR_TYPES;

/** SPEC-160 §22.2: a process that cannot start because its configuration is invalid (no error_code, no execution id). */
export const STARTUP_SECURITY_CONFIGURATION_RECORD = Object.freeze({
  event_name: "security.fail_closed.triggered",
  level: "ERROR",
  result: "FAILED",
  is_retry: false,
  failure_class: "SECURITY_FAILURE",
  control_category: "security_configuration",
  operation_id: "STARTUP.SECURITY_CONFIGURATION",
} as const);

const guardedStreams = new WeakSet<NodeJS.WritableStream>();
/**
 * A write to a closed pipe (EPIPE) fails through the stream's `error` event, outside any try/catch. One listener per
 * stream keeps that failure from Node's default handler (a stack on stderr and a crash, OBS-REC-011 5 and 6): a log
 * that cannot be written is lost, as a throwing sink is. Only for a process that is about to exit (a startup failure
 * record, the exit flush): a process that keeps serving with an unavailable log sink must count the failure
 * (SPEC-160 §52), so the logger's default sink does not install it.
 */
export function guardStreamErrors(stream: NodeJS.WritableStream = process.stdout): void {
  if (guardedStreams.has(stream)) return;
  guardedStreams.add(stream);
  stream.on("error", () => {});
}

/** A sink of one JSON line (the logger's LogSink). */
export type StartupLineSink = (jsonLine: string) => void | Promise<void>;
/** The startup failure record's default sink: the process exits after it, so stdout's stream errors are guarded. */
export function exitingStdoutSink(line: string): void {
  guardStreamErrors(process.stdout);
  process.stdout.write(`${line}\n`);
}

const ENVIRONMENTS = ["production", "staging", "development", "test"] as const;
/**
 * SPEC-160 §22.2 OBS-SEC-014: the one-line record of a configuration failure. It does not go through the logger
 * (environment is null unless APP_ENV and EXPECTED_OBSERVABILITY_ENV are the same valid value) and reads nothing else.
 */
export function startupSecurityConfigurationLine(
  service: ProcessService,
  env: Readonly<Record<string, string | undefined>>,
): string {
  const appEnv = env.APP_ENV;
  const environment =
    appEnv !== undefined &&
    appEnv === env.EXPECTED_OBSERVABILITY_ENV &&
    (ENVIRONMENTS as readonly string[]).includes(appEnv)
      ? appEnv
      : null;
  return JSON.stringify({
    timestamp: new Date().toISOString(),
    schema_version: 1,
    service,
    environment,
    actor_type: PROCESS_ACTOR_TYPES[service],
    actor_ref: null,
    ...STARTUP_SECURITY_CONFIGURATION_RECORD,
  });
}

/** Records the startup Security Configuration failure of one process. Never throws: a log failure does not change the exit code. */
export function emitStartupSecurityConfiguration(
  service: ProcessService,
  env: Readonly<Record<string, string | undefined>>,
  sink: StartupLineSink = exitingStdoutSink,
): void {
  try {
    const result = sink(startupSecurityConfigurationLine(service, env));
    if (result) void Promise.resolve(result).catch(() => {});
  } catch {
    /* Logging is not business authority. */
  }
}
