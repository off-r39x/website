// PR-B3 T1 (TC-OBS-SEC-014-001): the startup Security Configuration record of the three processes (SPEC-160 v2.12.0
// section 22.2 OBS-SEC-014 1 to 5, OBS-SEC-011 3, section 15 required fields, section 19.2, section 9.1
// STARTUP.SECURITY_CONFIGURATION, section 59 item 76, OBS-LOG-002).
//
// startupSecurityConfigurationLine(service, env) builds one JSON line without the logger (the logger cannot hold an
// environment of null, and the line is needed when APP_ENV is invalid). environment is APP_ENV only when APP_ENV and
// EXPECTED_OBSERVABILITY_ENV are both exactly one of the four values and equal; otherwise null (never guessed,
// never completed). No value of the environment, no exception text, no Secret reaches the line. emitStartupFailure with
// no step writes exactly this line to the sink and swallows a failing sink. Synthetic data only.
//
// Written before the implementation: startupSecurityConfigurationLine, emitStartupFailure and PROCESS_ACTOR_TYPES
// are not exported yet, so at run time the imports are undefined and the assertions below fail (this file does not
// type-check until they exist: an intended failure).
import { emitStartupFailure, startupSecurityConfigurationLine } from "@off-r39x/observability";
import { describe, expect, it } from "vitest";

const SECRET_LIKE = "invalid-sensitive-value";
const PROCESSES = [
  ["API", "GUEST"],
  ["EMAIL_WORKER", "SYSTEM_WORKER"],
  ["RECONCILIATION_WORKER", "SCHEDULED_RECONCILIATION"],
] as const;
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
const FOUR = ["production", "staging", "development", "test"] as const;

function line(service: (typeof PROCESSES)[number][0], env: Record<string, string | undefined>) {
  expect(startupSecurityConfigurationLine, "exported by @off-r39x/observability").toBeTypeOf(
    "function",
  );
  const text = startupSecurityConfigurationLine(service, env);
  expect(text).not.toContain("\n");
  return { text, record: JSON.parse(text) as Record<string, unknown> };
}

describe("TC-OBS-SEC-014-001 startup Security Configuration line (OBS-SEC-014, OBS-SEC-011, section 15, section 19.2)", () => {
  it.each(PROCESSES)(
    "TC-OBS-SEC-014-001 (a) %s: one JSON line with every section 15 required field and the OBS-SEC-014 values",
    (service, actorType) => {
      const { record } = line(service, {
        APP_ENV: "staging",
        EXPECTED_OBSERVABILITY_ENV: "staging",
      });
      // OBS-SEC-014: exactly these 13 keys, no more.
      expect(Object.keys(record).sort()).toEqual(STARTUP_LINE_KEYS);
      expect(record).toMatchObject({
        schema_version: 1,
        service,
        environment: "staging",
        actor_type: actorType,
        actor_ref: null,
        event_name: "security.fail_closed.triggered",
        level: "ERROR",
        result: "FAILED",
        is_retry: false,
        failure_class: "SECURITY_FAILURE",
        control_category: "security_configuration",
        operation_id: "STARTUP.SECURITY_CONFIGURATION",
      });
      expect(record.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      for (const key of ["error_code", "operation_execution_id", "request_id"])
        expect(record, key).not.toHaveProperty(key);
      for (const key of ["message", "stack", "cause"]) expect(record, key).not.toHaveProperty(key);
    },
  );

  it.each(FOUR)(
    "TC-OBS-SEC-014-001 (b) APP_ENV and EXPECTED_OBSERVABILITY_ENV both %s give that environment",
    (value) => {
      expect(
        line("API", { APP_ENV: value, EXPECTED_OBSERVABILITY_ENV: value }).record.environment,
      ).toBe(value);
    },
  );

  it.each([
    ["APP_ENV missing", { EXPECTED_OBSERVABILITY_ENV: "test" }],
    ["EXPECTED_OBSERVABILITY_ENV missing", { APP_ENV: "test" }],
    ["both missing", {}],
    [
      "a mismatch (test / development)",
      { APP_ENV: "test", EXPECTED_OBSERVABILITY_ENV: "development" },
    ],
    ["an upper-case value", { APP_ENV: "TEST", EXPECTED_OBSERVABILITY_ENV: "TEST" }],
    ["a leading space", { APP_ENV: " test", EXPECTED_OBSERVABILITY_ENV: " test" }],
    ["a trailing space on one side", { APP_ENV: "test", EXPECTED_OBSERVABILITY_ENV: "test " }],
    ["an unknown value on both", { APP_ENV: SECRET_LIKE, EXPECTED_OBSERVABILITY_ENV: SECRET_LIKE }],
    ["an unknown APP_ENV", { APP_ENV: SECRET_LIKE, EXPECTED_OBSERVABILITY_ENV: "test" }],
    ["an empty value on both", { APP_ENV: "", EXPECTED_OBSERVABILITY_ENV: "" }],
  ])("TC-OBS-SEC-014-001 (b) %s gives environment null (the key is present)", (_name, env) => {
    for (const [service] of PROCESSES) {
      const { record } = line(service, env);
      expect("environment" in record).toBe(true);
      expect(record.environment).toBeNull();
    }
  });

  it("TC-OBS-SEC-014-001 (c) no value of the environment reaches the line", () => {
    const { text } = line("API", {
      APP_ENV: SECRET_LIKE,
      EXPECTED_OBSERVABILITY_ENV: "test",
      SYNTHETIC_SETTING: `synthetic-${SECRET_LIKE}-setting`,
      STRIPE_SECRET_KEY: `synthetic-${SECRET_LIKE}`,
    });
    expect(text).not.toContain(SECRET_LIKE);
    expect(text).not.toContain("-setting");
    expect(text).not.toContain("synthetic-");
  });

  it.each(PROCESSES)(
    "TC-OBS-SEC-014-001 (d) %s: emitStartupFailure without a step gives the sink this one line and swallows a failing sink",
    (service) => {
      const env = { APP_ENV: "test", EXPECTED_OBSERVABILITY_ENV: "test" };
      const lines: string[] = [];
      emitStartupFailure(service, undefined, env, (text) => {
        lines.push(text);
      });
      expect(lines).toHaveLength(1);
      const expected = JSON.parse(line(service, env).text) as Record<string, unknown>;
      const written = JSON.parse(lines[0] as string) as Record<string, unknown>;
      expect({ ...written, timestamp: null }).toEqual({ ...expected, timestamp: null });
      expect(() =>
        emitStartupFailure(service, undefined, env, () => {
          throw new Error(`Synthetic ${SECRET_LIKE}`);
        }),
      ).not.toThrow();
      expect(() =>
        emitStartupFailure(service, undefined, env, async () => {
          throw new Error(`Synthetic ${SECRET_LIKE}`);
        }),
      ).not.toThrow();
    },
  );
});
