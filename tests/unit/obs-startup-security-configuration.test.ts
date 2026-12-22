// PR-B C2 (TC-OBS-SEC-011-003): startup Security Configuration failures (SPEC-160 v2.8.0 section 22.2 OBS-SEC-010 /
// OBS-SEC-011 3, section 9.1 STARTUP.SECURITY_CONFIGURATION, section 59 item 73, SEC-ERR-005, OBS-LOG-002).
//
// (PR-B3: SPEC-160 v2.12.0 section 22.5 OBS-REC-011 and section 22.2 OBS-SEC-014 now also record what happens after
// the validation; this file keeps the configuration side, and the startup step failure of case (d) is checked here.)
// A failure of the configuration validation that stops an API or Worker process at startup is a
// SecurityConfigurationError (message `Invalid server configuration`, no `cause`, no input value) and is recorded as
// security.fail_closed.triggered with control_category security_configuration and operation_id
// STARTUP.SECURITY_CONFIGURATION (STARTUP_SECURITY_CONFIGURATION_RECORD). A failure that is not a configuration
// failure (a defect in createApp's route registry, a service mismatch) is not that error and is not recorded as one:
// it is a StartupFailure (message empty, no cause) that the entry records as process.startup.failed (OBS-REC-011).
// The process entries (server.ts, the two main.ts `catch`) cannot be called without starting a process;
// this case asserts the record and the error class, and the entry wiring is left to review (plan section 7).
// The database package is stubbed for the API (no database); the Worker cases need the real createDatabase to refuse a
// URL with an extra query; startWorkerHost is a double so no socket is opened. Synthetic data only.
//
// Written before the implementation: SecurityConfigurationError, asSecurityConfiguration and
// STARTUP_SECURITY_CONFIGURATION_RECORD are not exported yet (undefined at run time; this file does not type-check
// until they exist: an intended failure).
import {
  asSecurityConfiguration,
  parseServerConfig,
  SecurityConfigurationError,
  StartupFailure,
} from "@off-r39x/config";
import { createDatabase } from "@off-r39x/db";
import {
  createLogger,
  type LogEvent,
  STARTUP_SECURITY_CONFIGURATION_RECORD,
} from "@off-r39x/observability";
import { afterEach, describe, expect, it, vi } from "vitest";
import { serve } from "../../apps/api/node_modules/@hono/node-server";
import { createApp } from "../../apps/api/src/api/app.ts";
import { bootstrap } from "../../apps/api/src/bootstrap/index.ts";
import { startWorkerHost as emailHost } from "../../apps/email-worker/src/bootstrap/host.ts";
import { bootstrapEmailWorker } from "../../apps/email-worker/src/main.ts";
import { startWorkerHost as reconciliationHost } from "../../apps/reconciliation-worker/src/bootstrap/host.ts";
import { bootstrapReconciliationWorker } from "../../apps/reconciliation-worker/src/main.ts";
import { syntheticApiEnv, syntheticWorkerEnv } from "../harness/config/api-env.ts";
import { createMemoryStore } from "../harness/rate-limit/memory-store.ts";

vi.mock("@off-r39x/db", async (get) => {
  const real = await get<typeof import("@off-r39x/db")>();
  return {
    ...real,
    // The API gets a stub; the Workers get the real factory, which refuses a URL with an extra query.
    createDatabase: vi.fn((options: Parameters<typeof real.createDatabase>[0]) =>
      options.service === "api"
        ? { pool: {}, close: vi.fn(async () => {}) }
        : real.createDatabase(options),
    ),
    createPrincipalRepository: vi.fn(() => ({})),
    createCurrentProfileRepository: vi.fn(() => ({})),
    createPublicContentRepository: vi.fn(() => ({})),
    createPurchaseEligibilityRepository: vi.fn(() => ({})),
    checkReadiness: vi.fn(async () => ({ ready: false, failures: [] })),
  };
});
vi.mock("../../apps/api/src/api/app.ts", async (get) => {
  const real = await get<typeof import("../../apps/api/src/api/app.ts")>();
  return { ...real, createApp: vi.fn((dependencies) => real.createApp(dependencies)) };
});
vi.mock("../../apps/api/node_modules/@hono/node-server", async (get) => {
  const real = await get<typeof import("../../apps/api/node_modules/@hono/node-server")>();
  return {
    ...real,
    serve: vi.fn(() => ({
      listening: true,
      close: vi.fn((done?: (error?: Error) => void) => done?.()),
    })),
  };
});
vi.mock("../../apps/email-worker/src/bootstrap/host.ts", () => ({
  startWorkerHost: vi.fn(() => ({ server: {}, stop: async () => {} })),
}));
vi.mock("../../apps/reconciliation-worker/src/bootstrap/host.ts", () => ({
  startWorkerHost: vi.fn(() => ({ server: {}, stop: async () => {} })),
}));

afterEach(() => {
  vi.mocked(createApp).mockClear();
  vi.mocked(createDatabase).mockClear();
  vi.mocked(serve).mockClear();
  vi.mocked(emailHost).mockClear();
  vi.mocked(reconciliationHost).mockClear();
});

const SECRET_LIKE = "invalid-sensitive-value";

function attempt<T>(run: () => T): { value?: T; failure?: unknown } {
  try {
    return { value: run() };
  } catch (failure) {
    return { failure };
  }
}
/** The error is the configuration error: the class, the fixed message, no cause, no own property, no input value. */
function expectSecurityConfigurationError(failure: unknown, inputs: readonly string[] = []): void {
  expect(SecurityConfigurationError, "exported by @off-r39x/config").toBeTypeOf("function");
  expect(failure).toBeInstanceOf(SecurityConfigurationError);
  const error = failure as Error;
  expect(error).toBeInstanceOf(Error);
  expect(error.message).toBe("Invalid server configuration");
  expect("cause" in error).toBe(false);
  expect(Object.keys(error)).toEqual([]);
  expect(JSON.stringify(error)).toBe("{}");
  expect(String(error)).toBe("Error: Invalid server configuration");
  for (const input of inputs) {
    expect(error.stack ?? "").not.toContain(input);
    expect(JSON.stringify(error)).not.toContain(input);
  }
}

describe("TC-OBS-SEC-011-003 startup Security Configuration failure (OBS-SEC-010, OBS-SEC-011, SEC-ERR-005)", () => {
  it("TC-OBS-SEC-011-003 (a) the startup record is the section 9.1 record and the logger accepts it", () => {
    expect(
      STARTUP_SECURITY_CONFIGURATION_RECORD,
      "exported by @off-r39x/observability",
    ).toBeDefined();
    expect(STARTUP_SECURITY_CONFIGURATION_RECORD).toEqual({
      event_name: "security.fail_closed.triggered",
      level: "ERROR",
      result: "FAILED",
      is_retry: false,
      failure_class: "SECURITY_FAILURE",
      control_category: "security_configuration",
      operation_id: "STARTUP.SECURITY_CONFIGURATION",
    });
    expect(Object.isFrozen(STARTUP_SECURITY_CONFIGURATION_RECORD)).toBe(true);
    const lines: string[] = [];
    const logger = createLogger(
      { service: "EMAIL_WORKER", environment: "test", actor_type: "SYSTEM_WORKER" },
      (line) => {
        lines.push(line);
      },
    );
    logger.log(STARTUP_SECURITY_CONFIGURATION_RECORD as LogEvent);
    expect(lines).toHaveLength(1);
    const written = JSON.parse(lines[0] as string) as Record<string, unknown>;
    // Plan Q5 A: no error_code; the startup record is not an operation execution and not a request.
    for (const key of ["error_code", "operation_execution_id", "request_id"])
      expect(written, key).not.toHaveProperty(key);
  });

  it("TC-OBS-SEC-011-003 (b) a configuration that parseServerConfig refuses is a SecurityConfigurationError with no cause and no input", () => {
    for (const service of ["api", "email-worker", "reconciliation-worker"] as const) {
      const { failure } = attempt(() => parseServerConfig(service, { APP_ENV: SECRET_LIKE }));
      expectSecurityConfigurationError(failure, [SECRET_LIKE]);
    }
    const { failure } = attempt(() =>
      parseServerConfig("api", syntheticApiEnv({ PORT: SECRET_LIKE })),
    );
    expectSecurityConfigurationError(failure, [SECRET_LIKE]);
  });

  it("TC-OBS-SEC-011-003 (b) an unknown service is refused with the same error", () => {
    const { failure } = attempt(() => parseServerConfig("web" as never, syntheticApiEnv()));
    expectSecurityConfigurationError(failure);
  });

  it("TC-OBS-SEC-011-003 (c) the API bootstrap refuses an invalid environment, a database URL option and an auth proxy URL with the configuration error", async () => {
    const cases: Record<string, Record<string, string | undefined>> = {
      "an invalid environment value": { APP_ENV: SECRET_LIKE },
      "a missing required value": { LIST_CURSOR_HMAC_KEY: undefined },
    };
    const databaseUrl = new URL(syntheticApiEnv().DATABASE_URL as string);
    databaseUrl.searchParams.set("application_name", "synthetic-option");
    cases["a database URL with an option besides sslmode=verify-full"] = {
      DATABASE_URL: databaseUrl.href,
    };
    cases["an auth base URL with a trailing slash"] = {
      NEON_AUTH_BASE_URL: "https://neon.example.test/auth/",
    };
    cases["an auth base URL with a query"] = {
      NEON_AUTH_BASE_URL: "https://neon.example.test/auth?synthetic=1",
    };
    for (const [name, overrides] of Object.entries(cases)) {
      const { failure } = attempt(() =>
        bootstrap(syntheticApiEnv(overrides), { rateLimitStore: createMemoryStore() }),
      );
      try {
        expectSecurityConfigurationError(failure, [SECRET_LIKE, "synthetic-option"]);
      } catch (error) {
        throw new Error(`${name}: ${(error as Error).message}`);
      }
      // No server was started (nothing was left running by a half-built process).
      expect(serve, name).not.toHaveBeenCalled();
    }
  });

  it("TC-OBS-SEC-011-003 (d) a defect that is not a configuration failure is not a SecurityConfigurationError", async () => {
    expect(SecurityConfigurationError, "exported by @off-r39x/config").toBeTypeOf("function");
    expect(StartupFailure, "exported by @off-r39x/config").toBeTypeOf("function");
    vi.mocked(createApp).mockImplementationOnce(() => {
      throw new Error("Synthetic defect");
    });
    const { failure } = attempt(() =>
      bootstrap(syntheticApiEnv(), { rateLimitStore: createMemoryStore() }),
    );
    // SPEC-160 v2.12.0 section 22.5 OBS-REC-011 2 and OBS-SEC-011 3: a StartupFailure (the validated environment and
    // STARTUP_HTTP_APP), not a SecurityConfigurationError, with no message, no cause and nothing of the original.
    expect(failure).toBeInstanceOf(StartupFailure);
    expect(failure).not.toBeInstanceOf(SecurityConfigurationError);
    const error = failure as Error & { environment?: string; errorCode?: string };
    expect(error.environment).toBe("test");
    expect(error.errorCode).toBe("STARTUP_HTTP_APP");
    expect(error.message).toBe("");
    expect("cause" in error).toBe(false);
    expect(error.stack ?? "").not.toContain("Synthetic defect");
    expect(JSON.stringify(error)).not.toContain("Synthetic defect");
    expect(serve).not.toHaveBeenCalled();
  });

  it("TC-OBS-SEC-011-003 (e) the Email Worker bootstrap refuses an invalid environment and a database URL option without starting its host", () => {
    const databaseUrl = new URL(syntheticWorkerEnv("email-worker").DATABASE_URL as string);
    databaseUrl.searchParams.set("application_name", "synthetic-option");
    for (const overrides of [
      { APP_ENV: SECRET_LIKE },
      { DATABASE_URL: databaseUrl.href },
      { DATABASE_URL: undefined },
    ]) {
      const { failure } = attempt(() =>
        bootstrapEmailWorker(syntheticWorkerEnv("email-worker", overrides)),
      );
      expectSecurityConfigurationError(failure, [SECRET_LIKE, "synthetic-option"]);
      expect(emailHost).not.toHaveBeenCalled();
    }
  });

  it("TC-OBS-SEC-011-003 (e) the Reconciliation Worker bootstrap refuses an invalid environment and a database URL option without starting its host", () => {
    const databaseUrl = new URL(syntheticWorkerEnv("reconciliation-worker").DATABASE_URL as string);
    databaseUrl.searchParams.set("application_name", "synthetic-option");
    for (const overrides of [
      { APP_ENV: SECRET_LIKE },
      { DATABASE_URL: databaseUrl.href },
      { DATABASE_URL: undefined },
    ]) {
      const { failure } = attempt(() =>
        bootstrapReconciliationWorker(syntheticWorkerEnv("reconciliation-worker", overrides)),
      );
      expectSecurityConfigurationError(failure, [SECRET_LIKE, "synthetic-option"]);
      expect(reconciliationHost).not.toHaveBeenCalled();
    }
  });

  it("TC-OBS-SEC-011-003 (f) asSecurityConfiguration returns the value and wraps every throw, a string and a non-Error included", () => {
    expect(asSecurityConfiguration, "exported by @off-r39x/config").toBeTypeOf("function");
    expect(asSecurityConfiguration(() => 7)).toBe(7);
    for (const thrown of [
      new Error(`Synthetic ${SECRET_LIKE}`),
      new TypeError(SECRET_LIKE),
      SECRET_LIKE,
      { password: SECRET_LIKE },
      null,
      undefined,
    ]) {
      const { failure } = attempt(() =>
        asSecurityConfiguration(() => {
          throw thrown;
        }),
      );
      expectSecurityConfigurationError(failure, [SECRET_LIKE, "Synthetic"]);
    }
  });
});
