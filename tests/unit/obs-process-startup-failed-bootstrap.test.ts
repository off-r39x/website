// PR-B3 T2 (TC-OBS-REC-011-002, TC-OBS-REC-011-003): a startup failure after the configuration validation is
// classified by step (SPEC-160 v2.12.0 section 22.5 OBS-REC-011 2, 3, 6, 7, 9, section 22.2 OBS-SEC-011 3, section 59
// item 76, OBS-LOG-002).
//
// startupStep(environment, errorCode, build) returns build()'s value, or throws a StartupFailure that holds only the
// validated environment and the STARTUP_* code (no message, no cause, no stack of the original). A configuration
// failure (SecurityConfigurationError) and a StartupFailure pass through as the same instance. The API bootstrap wraps
// six steps, the two Workers three, and everything else after parseServerConfig is UNEXPECTED_INTERNAL_ERROR. The
// bootstrap functions record nothing (the entry does), and the API HTTP listen failure is reported through
// `runtime.listening` (a StartupFailure STARTUP_HTTP_LISTEN), never as an unhandled `error` event.
// Every collaborator delegates to the real one by default; a case replaces one call with a throw that carries a
// synthetic message and value, which must not appear in the failure. Synthetic data only.
//
// Written before the implementation: startupStep, StartupFailure and the `listening` promise do not exist yet, so at
// run time the imports are undefined and the assertions below fail (this file does not type-check until they exist:
// an intended failure).
import { EventEmitter } from "node:events";
import { createWorker } from "@off-r39x/application/worker";
import { createTokenVerifier } from "@off-r39x/auth";
import * as config from "@off-r39x/config";
import { createDatabase, createPrincipalRepository } from "@off-r39x/db";
import { createRedisRateLimitStore } from "@off-r39x/rate-limit-redis";
import { createRateLimiter } from "@off-r39x/security";
import { afterEach, describe, expect, it, type Mock, vi } from "vitest";
import { serve } from "../../apps/api/node_modules/@hono/node-server";
import { createApp } from "../../apps/api/src/api/app.ts";
import { startReadinessProbe } from "../../apps/api/src/api/readiness-probe.ts";
import { bootstrap } from "../../apps/api/src/bootstrap/index.ts";
import { startWorkerHost as emailHost } from "../../apps/email-worker/src/bootstrap/host.ts";
import { bootstrapEmailWorker } from "../../apps/email-worker/src/main.ts";
import { startWorkerHost as reconciliationHost } from "../../apps/reconciliation-worker/src/bootstrap/host.ts";
import { bootstrapReconciliationWorker } from "../../apps/reconciliation-worker/src/main.ts";
import {
  createResendLookup,
  createResendSender,
} from "../../packages/providers/resend/src/index.ts";
import { createStripeLookup } from "../../packages/providers/stripe/src/index.ts";
import { syntheticApiEnv, syntheticWorkerEnv } from "../harness/config/api-env.ts";
import { createMemoryStore } from "../harness/rate-limit/memory-store.ts";

const captured = vi.hoisted(() => ({ lines: [] as string[], realDatabase: false }));

vi.mock("@off-r39x/config", async (get) => {
  const real = await get<typeof import("@off-r39x/config")>();
  return {
    ...real,
    parseServerConfig: vi.fn((...args: Parameters<typeof real.parseServerConfig>) =>
      real.parseServerConfig(...args),
    ),
  };
});
vi.mock("@off-r39x/db", async (get) => {
  const real = await get<typeof import("@off-r39x/db")>();
  return {
    ...real,
    // A stub unless a case needs the real factory (it refuses a URL with an extra query).
    createDatabase: vi.fn((options: Parameters<typeof real.createDatabase>[0]) =>
      captured.realDatabase && options.service !== "api"
        ? real.createDatabase(options)
        : { pool: {}, close: vi.fn(async () => {}) },
    ),
    createPrincipalRepository: vi.fn(() => ({})),
    createCurrentProfileRepository: vi.fn(() => ({})),
    createPublicContentRepository: vi.fn(() => ({})),
    createPurchaseEligibilityRepository: vi.fn(() => ({})),
    createOwnerOrderReadRepository: vi.fn(() => ({})),
    checkReadiness: vi.fn(async () => ({ ready: true, failures: [] })),
  };
});
vi.mock("@off-r39x/auth", async (get) => {
  const real = await get<typeof import("@off-r39x/auth")>();
  return {
    ...real,
    createTokenVerifier: vi.fn((...a: Parameters<typeof real.createTokenVerifier>) =>
      real.createTokenVerifier(...a),
    ),
  };
});
vi.mock("@off-r39x/rate-limit-redis", async (get) => {
  const real = await get<typeof import("@off-r39x/rate-limit-redis")>();
  return {
    ...real,
    createRedisRateLimitStore: vi.fn((...a: Parameters<typeof real.createRedisRateLimitStore>) =>
      real.createRedisRateLimitStore(...a),
    ),
  };
});
vi.mock("@off-r39x/security", async (get) => {
  const real = await get<typeof import("@off-r39x/security")>();
  return {
    ...real,
    createRateLimiter: vi.fn((...a: Parameters<typeof real.createRateLimiter>) =>
      real.createRateLimiter(...a),
    ),
  };
});
vi.mock("@off-r39x/application/worker", async (get) => {
  const real = await get<typeof import("@off-r39x/application/worker")>();
  return {
    ...real,
    createWorker: vi.fn((...a: Parameters<typeof real.createWorker>) => real.createWorker(...a)),
  };
});
vi.mock("../../packages/providers/resend/src/index.ts", async (get) => {
  const real = await get<typeof import("../../packages/providers/resend/src/index.ts")>();
  return {
    ...real,
    createResendSender: vi.fn((...a: Parameters<typeof real.createResendSender>) =>
      real.createResendSender(...a),
    ),
    createResendLookup: vi.fn((...a: Parameters<typeof real.createResendLookup>) =>
      real.createResendLookup(...a),
    ),
  };
});
vi.mock("../../packages/providers/stripe/src/index.ts", async (get) => {
  const real = await get<typeof import("../../packages/providers/stripe/src/index.ts")>();
  return {
    ...real,
    createStripeLookup: vi.fn((...a: Parameters<typeof real.createStripeLookup>) =>
      real.createStripeLookup(...a),
    ),
  };
});
vi.mock("../../apps/api/src/api/app.ts", async (get) => {
  const real = await get<typeof import("../../apps/api/src/api/app.ts")>();
  return { ...real, createApp: vi.fn((dependencies) => real.createApp(dependencies)) };
});
vi.mock("../../apps/api/src/api/readiness-probe.ts", async (get) => {
  const real = await get<typeof import("../../apps/api/src/api/readiness-probe.ts")>();
  return { ...real, startReadinessProbe: vi.fn((options) => real.startReadinessProbe(options)) };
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
// The schema is the real one; only the sink (stdout by default) is replaced, to see that nothing is recorded here.
vi.mock("@off-r39x/observability", async (get) => {
  const real = await get<typeof import("@off-r39x/observability")>();
  return {
    ...real,
    createLogger: vi.fn(
      (
        context: Parameters<typeof real.createLogger>[0],
        sink?: Parameters<typeof real.createLogger>[1],
      ) =>
        real.createLogger(
          context,
          sink ??
            ((line) => {
              captured.lines.push(line);
            }),
        ),
    ),
  };
});

// The mocked module throws on a missing export; the actual module answers undefined until the implementation exists.
const actualConfig = await vi.importActual<Record<string, unknown>>("@off-r39x/config");
const StartupFailure = actualConfig.StartupFailure as new (
  environment: string,
  errorCode: string,
) => Error;
const startupStep = actualConfig.startupStep as <T>(
  environment: string,
  errorCode: string,
  build: () => T,
) => T;
const SecurityConfigurationError = actualConfig.SecurityConfigurationError as new () => Error;
const STARTUP_ERROR_CODES = actualConfig.STARTUP_ERROR_CODES as readonly string[];

const SECRET_LIKE = "invalid-sensitive-value";
const SYNTHETIC = `Synthetic failure ${SECRET_LIKE}`;
// A validated environment other than "test", so that the failure is shown to carry the validated value.
const DEVELOPMENT = {
  APP_ENV: "development",
  EXPECTED_OBSERVABILITY_ENV: "development",
  EXPECTED_DATABASE_ENV_MARKER: "development",
};
const apiEnv = (extra: Record<string, string | undefined> = {}) =>
  syntheticApiEnv({ ...DEVELOPMENT, ...extra });
const workerEnv = (
  service: "email-worker" | "reconciliation-worker",
  extra: Record<string, string | undefined> = {},
) => syntheticWorkerEnv(service, { ...DEVELOPMENT, ...extra });

afterEach(() => {
  captured.lines.length = 0;
  captured.realDatabase = false;
  for (const mock of [
    vi.mocked(config.parseServerConfig),
    vi.mocked(createTokenVerifier),
    vi.mocked(createRedisRateLimitStore),
    vi.mocked(createRateLimiter),
    vi.mocked(createApp),
    vi.mocked(startReadinessProbe),
    vi.mocked(serve),
    vi.mocked(createPrincipalRepository),
    // mockReset restores the stub given to vi.fn (Vitest 3); a Once implementation never outlives its case.
    vi.mocked(createDatabase),
    vi.mocked(createResendSender),
    vi.mocked(createResendLookup),
    vi.mocked(createStripeLookup),
    vi.mocked(createWorker),
    vi.mocked(emailHost),
    vi.mocked(reconciliationHost),
  ])
    mock.mockReset();
});

function attempt<T>(run: () => T): { value?: T; failure?: unknown } {
  try {
    return { value: run() };
  } catch (failure) {
    return { failure };
  }
}
function throwing(): never {
  throw new Error(SYNTHETIC);
}
/** The failure is a StartupFailure with the validated environment and the code, and nothing of the original. */
function expectStartupFailure(
  failure: unknown,
  errorCode: string,
  environment = "development",
): void {
  expect(StartupFailure, "exported by @off-r39x/config").toBeTypeOf("function");
  expect(failure).toBeInstanceOf(StartupFailure);
  expect(failure).not.toBeInstanceOf(SecurityConfigurationError);
  const error = failure as Error & { environment: string; errorCode: string };
  expect(error).toBeInstanceOf(Error);
  expect(error.errorCode).toBe(errorCode);
  expect(error.environment).toBe(environment);
  expect(error.message).toBe("");
  expect("cause" in error).toBe(false);
  expect(Object.keys(error)).toEqual(["environment", "errorCode"]);
  for (const text of [error.stack ?? "", JSON.stringify(error), String(error)]) {
    expect(text).not.toContain("Synthetic");
    expect(text).not.toContain(SECRET_LIKE);
  }
}
function expectNothingRecorded(): void {
  for (const line of captured.lines) {
    const record = JSON.parse(line) as Record<string, unknown>;
    expect(record.event_name).not.toBe("process.startup.failed");
    expect(record.operation_id).not.toBe("STARTUP.SECURITY_CONFIGURATION");
  }
}

describe("TC-OBS-REC-011-002 (a) startupStep", () => {
  it("returns the value and exports the ten codes", () => {
    expect(startupStep, "exported by @off-r39x/config").toBeTypeOf("function");
    expect(startupStep("test", "STARTUP_HTTP_APP", () => 7)).toBe(7);
    expect(STARTUP_ERROR_CODES).toHaveLength(10);
  });

  it.each([
    ["an Error", () => new Error(SYNTHETIC)],
    ["a TypeError", () => new TypeError(SYNTHETIC)],
    ["a string", () => SYNTHETIC],
    ["an object", () => ({ password: SECRET_LIKE })],
    ["null", () => null],
  ])(
    "turns a thrown %s into a StartupFailure with only the environment and the code",
    (_name, make) => {
      const { failure } = attempt(() =>
        startupStep("development", "STARTUP_TOKEN_VERIFIER", () => {
          throw make();
        }),
      );
      expectStartupFailure(failure, "STARTUP_TOKEN_VERIFIER");
    },
  );

  it("rethrows a SecurityConfigurationError and a StartupFailure as the same instance", () => {
    const security = new SecurityConfigurationError();
    expect(
      attempt(() =>
        startupStep("test", "STARTUP_HTTP_APP", () => {
          throw security;
        }),
      ).failure,
    ).toBe(security);
    const inner = new StartupFailure("test", "STARTUP_RATE_LIMITER");
    expect(
      attempt(() =>
        startupStep("test", "UNEXPECTED_INTERNAL_ERROR", () => {
          throw inner;
        }),
      ).failure,
    ).toBe(inner);
  });
});

describe("TC-OBS-REC-011-002 (b) API bootstrap steps", () => {
  const withMemoryStore = { rateLimitStore: createMemoryStore() };
  it.each([
    [
      "createTokenVerifier",
      "STARTUP_TOKEN_VERIFIER",
      () => vi.mocked(createTokenVerifier).mockImplementationOnce(throwing),
    ],
    [
      "createRateLimiter",
      "STARTUP_RATE_LIMITER",
      () => vi.mocked(createRateLimiter).mockImplementationOnce(throwing),
    ],
    ["createApp", "STARTUP_HTTP_APP", () => vi.mocked(createApp).mockImplementationOnce(throwing)],
    [
      "startReadinessProbe",
      "STARTUP_READINESS_PROBE",
      () => vi.mocked(startReadinessProbe).mockImplementationOnce(throwing),
    ],
    [
      "createPrincipalRepository",
      "UNEXPECTED_INTERNAL_ERROR",
      () => vi.mocked(createPrincipalRepository).mockImplementationOnce(throwing),
    ],
  ])(
    "%s that throws is a StartupFailure %s with the validated environment",
    (_name, code, arrange) => {
      arrange();
      const { failure } = attempt(() => bootstrap(apiEnv(), withMemoryStore));
      expectStartupFailure(failure, code);
      expect(serve).not.toHaveBeenCalled();
      expectNothingRecorded();
    },
  );

  it("createRedisRateLimitStore that throws (no rateLimitStore override) is STARTUP_RATE_LIMIT_STORE_ADAPTER", () => {
    vi.mocked(createRedisRateLimitStore).mockImplementationOnce(throwing);
    const { failure } = attempt(() => bootstrap(apiEnv()));
    expectStartupFailure(failure, "STARTUP_RATE_LIMIT_STORE_ADAPTER");
    expect(serve).not.toHaveBeenCalled();
    expectNothingRecorded();
  });

  it("a synchronous throw of serve is STARTUP_HTTP_LISTEN", () => {
    vi.mocked(serve).mockImplementationOnce(throwing);
    const { failure } = attempt(() => bootstrap(apiEnv(), withMemoryStore));
    expectStartupFailure(failure, "STARTUP_HTTP_LISTEN");
    expectNothingRecorded();
  });

  it("a service mismatch after the validation is UNEXPECTED_INTERNAL_ERROR with the validated environment", () => {
    const real = config.parseServerConfig;
    vi.mocked(config.parseServerConfig).mockImplementationOnce(((service: "api", env: never) => ({
      ...real(service, env),
      service: "email-worker",
    })) as never);
    const { failure } = attempt(() => bootstrap(apiEnv(), withMemoryStore));
    expectStartupFailure(failure, "UNEXPECTED_INTERNAL_ERROR");
    expect(serve).not.toHaveBeenCalled();
  });
});

describe.each([
  {
    name: "Email Worker",
    service: "email-worker" as const,
    boot: bootstrapEmailWorker,
    host: emailHost,
    adapters: [["createResendSender", () => vi.mocked(createResendSender)]] as const,
  },
  {
    name: "Reconciliation Worker",
    service: "reconciliation-worker" as const,
    boot: bootstrapReconciliationWorker,
    host: reconciliationHost,
    adapters: [
      ["createResendLookup", () => vi.mocked(createResendLookup)],
      ["createStripeLookup", () => vi.mocked(createStripeLookup)],
    ] as const,
  },
])("TC-OBS-REC-011-002 (c) $name bootstrap steps", (worker) => {
  it("each provider adapter that throws is STARTUP_PROVIDER_ADAPTER and the host is not started", () => {
    for (const [, mock] of worker.adapters) {
      mock().mockImplementationOnce(throwing);
      const { failure } = attempt(() => worker.boot(workerEnv(worker.service)));
      expectStartupFailure(failure, "STARTUP_PROVIDER_ADAPTER");
      expect(worker.host).not.toHaveBeenCalled();
      mock().mockReset();
    }
    expectNothingRecorded();
  });

  it("createWorker that throws is STARTUP_WORKER_JOBS and the host is not started", () => {
    vi.mocked(createWorker).mockImplementationOnce(throwing);
    const { failure } = attempt(() => worker.boot(workerEnv(worker.service)));
    expectStartupFailure(failure, "STARTUP_WORKER_JOBS");
    expect(worker.host).not.toHaveBeenCalled();
    expectNothingRecorded();
  });

  it("startWorkerHost that throws is STARTUP_WORKER_HOST", () => {
    (worker.host as unknown as Mock).mockImplementationOnce(throwing);
    const { failure } = attempt(() => worker.boot(workerEnv(worker.service)));
    expectStartupFailure(failure, "STARTUP_WORKER_HOST");
    expectNothingRecorded();
  });
});

// Review of #162: the URL and role checks are the configuration (OBS-SEC-011 3); building the pool and the Drizzle
// client after them is a startup step (OBS-REC-011 2), never STARTUP.SECURITY_CONFIGURATION.
describe("TC-OBS-REC-011-002 (e) the database client after the configuration checks", () => {
  it("API: createDatabase that throws is STARTUP_DATABASE_CLIENT and nothing is served", () => {
    vi.mocked(createDatabase).mockImplementationOnce(throwing);
    const { failure } = attempt(() => bootstrap(apiEnv(), { rateLimitStore: createMemoryStore() }));
    expectStartupFailure(failure, "STARTUP_DATABASE_CLIENT");
    expect(serve).not.toHaveBeenCalled();
    expectNothingRecorded();
  });
  it.each([
    ["email-worker", bootstrapEmailWorker, emailHost],
    ["reconciliation-worker", bootstrapReconciliationWorker, reconciliationHost],
  ] as const)(
    "%s: createDatabase that throws is STARTUP_DATABASE_CLIENT and the host is not started",
    (service, boot, host) => {
      vi.mocked(createDatabase).mockImplementationOnce(throwing);
      const { failure } = attempt(() => boot(workerEnv(service)));
      expectStartupFailure(failure, "STARTUP_DATABASE_CLIENT");
      expect(host).not.toHaveBeenCalled();
      expectNothingRecorded();
    },
  );
});

describe("TC-OBS-REC-011-002 (c) Reconciliation Worker service mismatch", () => {
  it("a service mismatch after the validation is UNEXPECTED_INTERNAL_ERROR and the host is not started", () => {
    const real = config.parseServerConfig;
    vi.mocked(config.parseServerConfig).mockImplementationOnce(((service: "api", env: never) => ({
      ...real(service, env),
      service: "api",
    })) as never);
    const { failure } = attempt(() =>
      bootstrapReconciliationWorker(workerEnv("reconciliation-worker")),
    );
    expectStartupFailure(failure, "UNEXPECTED_INTERNAL_ERROR");
    expect(reconciliationHost).not.toHaveBeenCalled();
  });
});

describe("TC-OBS-REC-011-002 (d) configuration failures stay SecurityConfigurationError", () => {
  function expectConfiguration(failure: unknown): void {
    expect(failure).toBeInstanceOf(SecurityConfigurationError);
    expect(failure).not.toBeInstanceOf(StartupFailure);
    expect((failure as Error).message).toBe("Invalid server configuration");
  }
  it("API: an invalid APP_ENV, a database URL with an option and an auth base URL with a trailing slash", () => {
    const databaseUrl = new URL(syntheticApiEnv().DATABASE_URL as string);
    databaseUrl.searchParams.set("application_name", "synthetic-option");
    for (const overrides of [
      { APP_ENV: SECRET_LIKE },
      { DATABASE_URL: databaseUrl.href },
      { NEON_AUTH_BASE_URL: "https://neon.example.test/auth/" },
    ])
      expectConfiguration(
        attempt(() =>
          bootstrap(syntheticApiEnv(overrides), { rateLimitStore: createMemoryStore() }),
        ).failure,
      );
    expect(serve).not.toHaveBeenCalled();
    expectNothingRecorded();
  });
  it("both Workers: an invalid APP_ENV and a database URL with an option", () => {
    captured.realDatabase = true;
    for (const [service, boot, host] of [
      ["email-worker", bootstrapEmailWorker, emailHost],
      ["reconciliation-worker", bootstrapReconciliationWorker, reconciliationHost],
    ] as const) {
      const databaseUrl = new URL(syntheticWorkerEnv(service).DATABASE_URL as string);
      databaseUrl.searchParams.set("application_name", "synthetic-option");
      for (const overrides of [{ APP_ENV: SECRET_LIKE }, { DATABASE_URL: databaseUrl.href }])
        expectConfiguration(attempt(() => boot(syntheticWorkerEnv(service, overrides))).failure);
      expect(host).not.toHaveBeenCalled();
    }
    expectNothingRecorded();
  });
});

describe("TC-OBS-REC-011-003 API HTTP listen failure through runtime.listening (OBS-REC-011 6, 9)", () => {
  function fakeServer(listening: boolean) {
    const server = Object.assign(new EventEmitter(), {
      listening,
      close: vi.fn((done?: (error?: Error) => void) => done?.()),
    });
    vi.mocked(serve).mockImplementationOnce((() => server) as never);
    return server;
  }
  const start = () =>
    bootstrap(apiEnv(), { rateLimitStore: createMemoryStore() }) as ReturnType<typeof bootstrap> & {
      listening: Promise<void>;
    };

  it("(a) an error before listening rejects runtime.listening with a StartupFailure STARTUP_HTTP_LISTEN and does not throw from emit", async () => {
    const server = fakeServer(false);
    const runtime = start();
    try {
      expect(runtime.listening, "bootstrap returns listening").toBeInstanceOf(Promise);
      expect(() =>
        server.emit("error", new Error(`Synthetic EADDRINUSE ${SECRET_LIKE}`)),
      ).not.toThrow();
      const failure = await runtime.listening.then(
        () => undefined,
        (error: unknown) => error,
      );
      expectStartupFailure(failure, "STARTUP_HTTP_LISTEN");
    } finally {
      await runtime.close();
    }
    expectNothingRecorded();
  });

  it("(b) a listening event resolves runtime.listening and removes the error listener", async () => {
    const before = new EventEmitter().listenerCount("error");
    const server = fakeServer(false);
    const runtime = start();
    try {
      server.emit("listening");
      await expect(runtime.listening).resolves.toBeUndefined();
      expect(server.listenerCount("error")).toBe(before);
    } finally {
      await runtime.close();
    }
  });

  it("(c) a server that already listens resolves runtime.listening and gets no listener", async () => {
    const server = fakeServer(true);
    const runtime = start();
    try {
      await expect(runtime.listening).resolves.toBeUndefined();
      expect(server.listenerCount("error")).toBe(0);
    } finally {
      await runtime.close();
    }
  });

  it("(d) a rejected runtime.listening nobody awaits is not an unhandled rejection", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const server = fakeServer(false);
    const runtime = start();
    try {
      server.emit("error", new Error(SYNTHETIC));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
      await runtime.close();
    }
  });
});
