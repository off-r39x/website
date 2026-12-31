import { describe, expect, it } from "vitest";
import { parseServerConfig, SecurityConfigurationError } from "../../packages/config/src/index.ts";
import {
  syntheticApiEnv,
  syntheticWorkerEnv,
  type WorkerService,
} from "../harness/config/api-env.ts";

// PR-L1-4c-1 (G1): STRIPE_WEBHOOK_SECRET_PREVIOUS (SPEC-180 §30.2 INF-PRV-005, §26; SPEC-140 SEC-KEY-006 /
// SEC-KEY-007). Only the API reads it; unset or empty is "no rotation overlap"; the same value as the current secret is a
// startup security configuration failure; a value is never echoed. The value shape check is the one of the current
// secret. The parsed field is `webhooks.stripePrevious`, next to `webhooks.stripe`. Synthetic values only; none has the
// form of a real secret.

type Env = Record<string, string | undefined>;
const CURRENT = "synthetic-webhook-current-marker";
const PREVIOUS = "synthetic-webhook-previous-marker";

const parseApi = (overrides: Env) => {
  const config = parseServerConfig(
    "api",
    syntheticApiEnv({ STRIPE_WEBHOOK_SECRET: CURRENT, ...overrides }),
  );
  if (config.service !== "api") throw new Error("expected the API configuration");
  return config;
};
const failureOf = (run: () => unknown): Error => {
  try {
    run();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected a configuration failure");
};

describe("TC-INF-PRV-005-001 the API reads STRIPE_WEBHOOK_SECRET_PREVIOUS as an optional rotation overlap (INF-PRV-005, SEC-KEY-006, SEC-KEY-007)", () => {
  it.each([
    ["unset", undefined],
    ["an empty string", ""],
  ])("TC-INF-PRV-005-001 %s means there is no previous secret", (_name, value) => {
    const config = parseApi({ STRIPE_WEBHOOK_SECRET_PREVIOUS: value });
    expect(config.webhooks.stripe).toBe(CURRENT);
    expect((config.webhooks as { stripePrevious?: string }).stripePrevious).toBeUndefined();
  });

  it("TC-INF-PRV-005-001 a different value is read as the previous secret and leaves the current one", () => {
    const config = parseApi({ STRIPE_WEBHOOK_SECRET_PREVIOUS: PREVIOUS });
    expect(config.webhooks.stripe).toBe(CURRENT);
    expect((config.webhooks as { stripePrevious?: string }).stripePrevious).toBe(PREVIOUS);
    expect(Object.isFrozen(config.webhooks)).toBe(true);
  });

  it("TC-INF-PRV-005-001 the same value as the current secret is a startup failure that echoes no value", () => {
    const failure = failureOf(() => parseApi({ STRIPE_WEBHOOK_SECRET_PREVIOUS: CURRENT }));
    expect(failure).toBeInstanceOf(SecurityConfigurationError);
    expect(failure.message).toBe("Invalid server configuration");
    expect(failure.cause).toBeUndefined();
    expect(`${failure.message}\n${failure.stack}\n${JSON.stringify({ ...failure })}`).not.toContain(
      CURRENT,
    );
  });

  it("TC-INF-PRV-005-001 the shape check is the one of the current secret: 4096 characters are read, 4097 are a startup failure that echoes nothing", () => {
    for (const name of ["STRIPE_WEBHOOK_SECRET", "STRIPE_WEBHOOK_SECRET_PREVIOUS"]) {
      expect(() => parseApi({ [name]: "a".repeat(4096) }), name).not.toThrow();
      const failure = failureOf(() => parseApi({ [name]: "b".repeat(4097) }));
      expect(failure, name).toBeInstanceOf(SecurityConfigurationError);
      expect(failure.message, name).toBe("Invalid server configuration");
    }
  });

  it.each([
    ["unset", undefined],
    ["an empty string", ""],
  ])(
    "TC-INF-PRV-005-001 a previous secret does not stand in for a current secret that is %s",
    (_name, value) => {
      expect(() =>
        parseApi({ STRIPE_WEBHOOK_SECRET: value, STRIPE_WEBHOOK_SECRET_PREVIOUS: PREVIOUS }),
      ).toThrow(SecurityConfigurationError);
    },
  );
});

describe("TC-SEC-KEY-006-003 the workers may not hold STRIPE_WEBHOOK_SECRET_PREVIOUS (SEC-KEY-006, INF-PRV-005, SPEC-180 §26)", () => {
  it.each(["email-worker", "reconciliation-worker"] as const satisfies readonly WorkerService[])(
    "TC-SEC-KEY-006-003 %s starts without it and fails to start with it, echoing no value",
    (service) => {
      expect(() => parseServerConfig(service, syntheticWorkerEnv(service))).not.toThrow();
      const failure = failureOf(() =>
        parseServerConfig(
          service,
          syntheticWorkerEnv(service, { STRIPE_WEBHOOK_SECRET_PREVIOUS: PREVIOUS }),
        ),
      );
      expect(failure).toBeInstanceOf(SecurityConfigurationError);
      expect(
        `${failure.message}\n${failure.stack}\n${JSON.stringify({ ...failure })}`,
      ).not.toContain(PREVIOUS);
    },
  );
});
