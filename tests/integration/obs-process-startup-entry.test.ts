// PR-B3 T2 (TC-OBS-REC-011-004, TC-OBS-SEC-014-002): the three process entries record a startup failure on stdout,
// in the shape of SPEC-160 v2.12.0 (section 22.5 OBS-REC-011 1 to 7, section 22.2 OBS-SEC-014 1 to 5, section 15,
// section 19.2, section 59 item 76, OBS-LOG-002).
//
// Each entry (apps/api/src/bootstrap/server.ts and the two Workers' entry.ts) is bundled by esbuild into a temporary
// directory (the options of scripts/build-backend.mts; Node's type stripping cannot load the workspace sources) and
// started as a child process with `node --disable-warning=DEP0169 <bundle>` (the url.parse deprecation notice of a
// dependency is runtime output, not the entry's, and would otherwise make the empty-stderr assertion about the runtime) and an environment of the operating system's variables and a synthetic configuration only. No database and no Redis is contacted: the cases fail before any connection is
// needed (a configuration failure) or at the HTTP listen of a port the test occupies. The readiness probe starts
// before the listen, so the listen cases point the rate limit store at a stand-in this test owns (a local TCP server
// that drops every connection), never at a Redis that may run where the suite runs (review of #162). The test asserts the exit code,
// the structured stdout lines and an empty stderr (the API used to write its startup record to stderr, a Worker with an
// invalid APP_ENV wrote nothing, and a listen failure printed a stack and EADDRINUSE).
// Synthetic data only: the environment values are reserved-domain placeholders and the invalid value is
// `invalid-sensitive-value`, which must not appear in any output.
//
// Written before the implementation: the entries do not emit process.startup.failed and do not write the
// OBS-SEC-014 line yet, so the assertions below fail. They do not depend on a Windows-specific port behavior beyond
// "a second listen on an occupied port fails".
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { syntheticApiEnv, syntheticWorkerEnv } from "../harness/config/api-env.ts";
import { type BackendBundle, bundleBackendEntries } from "../harness/process/backend-bundle.ts";
import { parseJsonLines } from "../harness/process/json-lines.ts";

const ENTRIES = {
  API: {
    path: (bundle: BackendBundle) => bundle.api,
    actorType: "GUEST",
    env: (overrides: Record<string, string | undefined>) => syntheticApiEnv(overrides),
  },
  EMAIL_WORKER: {
    path: (bundle: BackendBundle) => bundle.emailWorker,
    actorType: "SYSTEM_WORKER",
    env: (overrides: Record<string, string | undefined>) =>
      syntheticWorkerEnv("email-worker", overrides),
  },
  RECONCILIATION_WORKER: {
    path: (bundle: BackendBundle) => bundle.reconciliationWorker,
    actorType: "SCHEDULED_RECONCILIATION",
    env: (overrides: Record<string, string | undefined>) =>
      syntheticWorkerEnv("reconciliation-worker", overrides),
  },
} as const;
type Service = keyof typeof ENTRIES;

let bundle: BackendBundle;
beforeAll(async () => {
  bundle = await bundleBackendEntries();
}, 60_000);
afterAll(async () => {
  await bundle?.dispose();
});

const STARTUP_LINE_KEYS = [
  "actor_ref",
  "actor_type",
  "control_category",
  "environment",
  "event_name",
  "failure_class",
  "is_retry",
  "level",
  "operation_id",
  "result",
  "schema_version",
  "service",
  "timestamp",
];
const SECRET_LIKE = "invalid-sensitive-value";
const DEVELOPMENT = {
  APP_ENV: "development",
  EXPECTED_OBSERVABILITY_ENV: "development",
  EXPECTED_DATABASE_ENV_MARKER: "development",
};

interface Outcome {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  records: Record<string, unknown>[];
}

/**
 * The operating system's variables a child process needs to start (case-insensitive: Windows spells `Path`). Nothing
 * else of the runner's environment is passed on: not its TEST_*, VITEST* or NODE_OPTIONS, not a configuration
 * variable such as MIGRATION_DATABASE_URL (review of #162), and not the CLAUDECODE variables the Stripe SDK answers
 * with a line on stderr.
 */
const OS_VARIABLES: ReadonlySet<string> = new Set([
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "WINDIR",
  "COMSPEC",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HOME",
  "USERPROFILE",
  "LANG",
  "LC_ALL",
  "TZ",
]);

/**
 * Starts an entry with the operating system's variables and the entry's synthetic configuration only. With
 * `closedStdout`, the read end of the child's stdout is destroyed at once, so its writes fail with EPIPE.
 */
function run(
  service: Service,
  overrides: Record<string, string | undefined>,
  options: { closedStdout?: boolean } = {},
): Promise<Outcome> {
  const entry = ENTRIES[service];
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(process.env))
    if (OS_VARIABLES.has(key.toUpperCase())) env[key] = value;
  for (const [key, value] of Object.entries(entry.env(overrides))) env[key] = value;
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--disable-warning=DEP0169", entry.path(bundle)], {
      env: env as NodeJS.ProcessEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    if (options.closedStdout) child.stdout.destroy();
    else
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
      });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    const watchdog = setTimeout(() => child.kill("SIGKILL"), 20_000);
    child.once("error", (error) => {
      clearTimeout(watchdog);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(watchdog);
      // Every non-empty stdout line must be one JSON object; any other line fails the case (review of #162).
      let records: Record<string, unknown>[];
      try {
        records = parseJsonLines(stdout);
      } catch (error) {
        reject(error);
        return;
      }
      resolve({ code, signal, stdout, stderr, records });
    });
  });
}
const named = (outcome: Outcome, name: string) =>
  outcome.records.filter((record) => record.event_name === name);

describe.each(Object.keys(ENTRIES) as Service[])(
  "TC-OBS-SEC-014-002 %s entry records a startup Security Configuration failure (OBS-SEC-014)",
  (service) => {
    const expectOneStartupLine = (outcome: Outcome, environment: string | null) => {
      expect(outcome.signal).toBeNull();
      expect(outcome.code).toBe(1);
      const lines = named(outcome, "security.fail_closed.triggered");
      expect(lines).toHaveLength(1);
      const record = lines[0] as Record<string, unknown>;
      // OBS-SEC-014: exactly these 13 keys, no more.
      expect(Object.keys(record).sort()).toEqual(STARTUP_LINE_KEYS);
      expect(record).toMatchObject({
        schema_version: 1,
        service,
        environment,
        actor_type: ENTRIES[service].actorType,
        actor_ref: null,
        level: "ERROR",
        result: "FAILED",
        is_retry: false,
        failure_class: "SECURITY_FAILURE",
        control_category: "security_configuration",
        operation_id: "STARTUP.SECURITY_CONFIGURATION",
      });
      expect("environment" in record).toBe(true);
      expect(record.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      for (const key of ["error_code", "operation_execution_id", "message", "stack", "cause"])
        expect(record, key).not.toHaveProperty(key);
      expect(named(outcome, "process.startup.failed")).toEqual([]);
      // S-5 / OBS-SEC-014 4: nothing on stderr, and no environment value anywhere.
      expect(outcome.stderr).toBe("");
      expect(outcome.stdout).not.toContain(SECRET_LIKE);
      expect(outcome.stdout).not.toContain("db.example.test");
    };

    it("TC-OBS-SEC-014-002 (a) an invalid APP_ENV is one line with environment null, exit code 1, empty stderr", async () => {
      expectOneStartupLine(await run(service, { APP_ENV: SECRET_LIKE }), null);
    }, 30_000);

    it("TC-OBS-SEC-014-002 (b) a valid environment with another invalid setting (a database URL option) is one line with that environment", async () => {
      const url = new URL(ENTRIES[service].env({}).DATABASE_URL as string);
      url.searchParams.set("application_name", "synthetic-option");
      const outcome = await run(service, { ...DEVELOPMENT, DATABASE_URL: url.href });
      expectOneStartupLine(outcome, "development");
      expect(outcome.stdout).not.toContain("synthetic-option");
    }, 30_000);
  },
);

/** Listens on an ephemeral port of `host`; every connection is dropped at once. */
async function listenOn(host: string, servers: Server[]): Promise<number> {
  const server = createServer((socket) => socket.destroy());
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  expect(port).toBeGreaterThan(0);
  return port;
}
/** An API environment whose HTTP port is occupied and whose rate limit store is this test's stand-in. */
async function listenFailureEnv(servers: Server[]): Promise<Record<string, string>> {
  const occupiedPort = await listenOn("0.0.0.0", servers);
  const storePort = await listenOn("127.0.0.1", servers);
  return {
    ...DEVELOPMENT,
    PORT: String(occupiedPort),
    RATE_LIMIT_REDIS_URL: `redis://127.0.0.1:${storePort}`,
  };
}

describe("TC-OBS-REC-011-004 API HTTP listen failure (OBS-REC-011 1 to 7)", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    for (const server of servers.splice(0))
      await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("TC-OBS-REC-011-004 an occupied port is one process.startup.failed STARTUP_HTTP_LISTEN, exit code 1, empty stderr, no stack", async () => {
    const outcome = await run("API", await listenFailureEnv(servers));
    expect(outcome.signal).toBeNull();
    expect(outcome.code).toBe(1);
    const failed = named(outcome, "process.startup.failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      schema_version: 1,
      service: "API",
      environment: "development",
      actor_type: "GUEST",
      actor_ref: null,
      level: "ERROR",
      result: "FAILED",
      is_retry: false,
      failure_class: null,
      operation_id: null,
      operation_execution_id: null,
      request_id: null,
      error_code: "STARTUP_HTTP_LISTEN",
    });
    expect(failed[0]).not.toHaveProperty("control_category");
    // OBS-REC-011 3 / 7: not a Security Configuration failure.
    expect(
      named(outcome, "security.fail_closed.triggered").filter(
        (r) => r.operation_id === "STARTUP.SECURITY_CONFIGURATION",
      ),
    ).toEqual([]);
    // OBS-REC-011 2, 6: no stack, no EADDRINUSE, no exception text, no Secret value, nothing on stderr.
    expect(outcome.stderr).toBe("");
    for (const text of [outcome.stdout, outcome.stderr]) {
      expect(text).not.toContain("EADDRINUSE");
      expect(text).not.toContain("Synthetic");
      expect(text).not.toMatch(/^\s+at /m);
      expect(text).not.toContain(SECRET_LIKE);
    }
    for (const value of Object.values(syntheticApiEnv()))
      if (value && value.length >= 12) expect(outcome.stdout).not.toContain(value);
  }, 40_000);

  // Review of #162: the child gets the operating system's variables and the synthetic configuration only. A
  // configuration variable of the runner (here a migration URL, which the API refuses) must not turn the listen case
  // into a configuration failure.
  it("TC-OBS-REC-011-004 (b) a configuration variable of the runner's environment does not reach the child", async () => {
    const saved = process.env.MIGRATION_DATABASE_URL;
    process.env.MIGRATION_DATABASE_URL =
      "postgresql://app_migrator@migration.example.test:5432/r39x?sslmode=verify-full";
    try {
      const outcome = await run("API", await listenFailureEnv(servers));
      expect(outcome.code).toBe(1);
      expect(named(outcome, "process.startup.failed").map((r) => r.error_code)).toEqual([
        "STARTUP_HTTP_LISTEN",
      ]);
      expect(named(outcome, "security.fail_closed.triggered")).toEqual([]);
      expect(outcome.stdout).not.toContain("migration.example.test");
    } finally {
      if (saved === undefined) delete process.env.MIGRATION_DATABASE_URL;
      else process.env.MIGRATION_DATABASE_URL = saved;
    }
  }, 40_000);
});

// Review of #162: a write to a closed stdout fails through the stream's error event, outside any try/catch. It must
// neither reach Node's default handler (a stack on stderr, OBS-REC-011 6) nor change the exit code (OBS-REC-011 5).
describe("TC-OBS-REC-011-005 a startup record written to a closed stdout (OBS-REC-011 5, 6, OBS-SEC-014)", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    for (const server of servers.splice(0))
      await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  // (a) fixes the behavior rather than reproducing a defect: before the guard it already passed, because the flush
  // callback ended the process before the error event fired. (b) failed before the guard.
  it("TC-OBS-REC-011-005 (a) the API listen failure exits with code 1 and an empty stderr", async () => {
    const outcome = await run("API", await listenFailureEnv(servers), { closedStdout: true });
    expect(outcome.signal).toBeNull();
    expect(outcome.code).toBe(1);
    expect(outcome.stderr).toBe("");
  }, 40_000);

  it.each(Object.keys(ENTRIES) as Service[])(
    "TC-OBS-REC-011-005 (b) the %s Security Configuration line exits with code 1 and an empty stderr",
    async (service) => {
      const outcome = await run(service, { APP_ENV: SECRET_LIKE }, { closedStdout: true });
      expect(outcome.signal).toBeNull();
      expect(outcome.code).toBe(1);
      expect(outcome.stderr).toBe("");
    },
    30_000,
  );
});
