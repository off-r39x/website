// Review of #162, third round (TC-OBS-SEC-014-004): an exception while any of the three process entries loads its
// modules is recorded as the startup Security Configuration failure (SPEC-160 v2.12.0 section 22.5 OBS-REC-011 3,
// section 22.2 OBS-SEC-014 1 to 5, section 59 item 76).
//
// @off-r39x/observability imports the Operation ID table (@off-r39x/security/operations), which checks at its top level
// that no Operation ID is assigned to two rate limit classes. An entry that imports the observability package
// statically throws there before its own code runs: no OBS-SEC-014 line, only Node's stack on stderr. The cases
// replace that table with a module whose initialization throws, import an entry, and expect exactly one stdout line:
// the OBS-SEC-014 record of that process, with the environment of APP_ENV and EXPECTED_OBSERVABILITY_ENV and nothing
// of the exception. process.exit is a spy and process.stdout.write a spy that completes at once.
//
// The record of that failure must not depend on what can fail: each entry imports statically only the dependency-free
// startup module of the observability package, which itself imports nothing. The deployed bundles are built from these
// entries (scripts/build-backend.mts and the integration harness). Synthetic data only.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SECRET_LIKE = "invalid-sensitive-value";

const ENTRIES = {
  API: {
    source: "apps/api/src/bootstrap/server.ts",
    bundle: "apps/api/server",
    actorType: "GUEST",
    load: () => import("../../apps/api/src/bootstrap/server.ts"),
  },
  EMAIL_WORKER: {
    source: "apps/email-worker/src/entry.ts",
    bundle: "workers/email-worker",
    actorType: "SYSTEM_WORKER",
    load: () => import("../../apps/email-worker/src/entry.ts"),
  },
  RECONCILIATION_WORKER: {
    source: "apps/reconciliation-worker/src/entry.ts",
    bundle: "workers/reconciliation-worker",
    actorType: "SCHEDULED_RECONCILIATION",
    load: () => import("../../apps/reconciliation-worker/src/entry.ts"),
  },
} as const;
type Service = keyof typeof ENTRIES;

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

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.doUnmock("@off-r39x/security/operations");
  // Each case imports an entry anew: its top level is the code under test.
  vi.resetModules();
  process.exitCode = undefined;
});

function captureStdout() {
  const chunks: string[] = [];
  const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown, done?: unknown) => {
    chunks.push(String(chunk));
    if (typeof done === "function") done();
    return true;
  }) as never);
  return {
    exit,
    lines: () =>
      chunks
        .join("")
        .split("\n")
        .filter((line) => line !== ""),
  };
}

/** The value-importing module specifiers of a source file (type-only imports are erased and load nothing). */
function staticImports(path: string): string[] {
  const source = readFileSync(join(ROOT, path), "utf8");
  return [...source.matchAll(/^import\s+(?!type\s)[^;]*?from\s+"([^"]+)";/gms)].map(
    (match) => match[1] as string,
  );
}

describe.each(Object.keys(ENTRIES) as Service[])(
  "TC-OBS-SEC-014-004 %s entry records an exception while its modules load (OBS-REC-011 3, OBS-SEC-014)",
  (service) => {
    const entry = ENTRIES[service];

    it("TC-OBS-SEC-014-004 a throwing Operation ID table is one OBS-SEC-014 line on stdout and exit code 1", async () => {
      vi.stubEnv("APP_ENV", "development");
      vi.stubEnv("EXPECTED_OBSERVABILITY_ENV", "development");
      vi.doMock("@off-r39x/security/operations", () => {
        throw new Error(`Synthetic Operation ID assigned twice ${SECRET_LIKE}`);
      });
      const { exit, lines } = captureStdout();
      // Before the fix the import itself rejects (a static import throws first); nothing is written then.
      await entry.load().catch(() => undefined);
      await vi.waitFor(() => expect(lines()).toHaveLength(1));
      const record = JSON.parse(lines()[0] as string) as Record<string, unknown>;
      expect(Object.keys(record).sort()).toEqual(STARTUP_LINE_KEYS);
      expect(record).toMatchObject({
        schema_version: 1,
        service,
        environment: "development",
        actor_type: entry.actorType,
        actor_ref: null,
        event_name: "security.fail_closed.triggered",
        level: "ERROR",
        result: "FAILED",
        is_retry: false,
        failure_class: "SECURITY_FAILURE",
        control_category: "security_configuration",
        operation_id: "STARTUP.SECURITY_CONFIGURATION",
      });
      expect(lines().join("\n")).not.toContain(SECRET_LIKE);
      // The API ends the process from the flush callback (OBS-REC-011 5); a Worker has started nothing to stop.
      if (service === "API") {
        await vi.waitFor(() => expect(exit).toHaveBeenCalled());
        expect(exit).toHaveBeenCalledTimes(1);
        expect(exit).toHaveBeenCalledWith(1);
      } else {
        await vi.waitFor(() => expect(process.exitCode).toBe(1));
        expect(exit).not.toHaveBeenCalled();
      }
    });

    it("TC-OBS-SEC-014-004 the entry statically imports only the dependency-free startup module", () => {
      expect(staticImports(entry.source)).toEqual(["@off-r39x/observability/startup"]);
      // The deployed bundle and the integration harness's bundle start from this entry.
      for (const build of ["scripts/build-backend.mts", "tests/harness/process/backend-bundle.ts"])
        expect(readFileSync(join(ROOT, build), "utf8")).toContain(
          `"${entry.bundle}": "${entry.source}"`,
        );
    });
  },
);

describe("TC-OBS-SEC-014-004 the startup module of the observability package", () => {
  it("TC-OBS-SEC-014-004 imports nothing, so the record of a load failure cannot fail to load", () => {
    expect(staticImports("packages/observability/src/startup.ts")).toEqual([]);
    const manifest = JSON.parse(
      readFileSync(join(ROOT, "packages/observability/package.json"), "utf8"),
    ) as { exports: Record<string, unknown> };
    expect(manifest.exports["./startup"]).toEqual({
      browser: null,
      default: "./src/startup.ts",
    });
  });
});
