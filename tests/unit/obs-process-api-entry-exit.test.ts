// Review of #162 (TC-OBS-REC-011-006): the API entry (apps/api/src/bootstrap/server.ts) ends the process within a
// deadline after a synchronous startup failure, as it does after an asynchronous listen failure (SPEC-160 v2.12.0
// section 22.5 OBS-REC-011 5).
//
// A synchronous failure can come after the rate limit store adapter and the readiness probe have started (the Redis
// client connects at once and reconnects on a timer, so a failed serve() leaves them behind). Setting
// process.exitCode alone would keep the process alive behind those handles, so the entry must call process.exit(1)
// from the callback of the stdout flush. bootstrap is replaced by a throw, process.exit by a spy, and
// process.stdout.write by a spy that completes at once, so the exit is shown to come from the flush callback and not
// from the 2000ms deadline. The record itself is the subject of TC-OBS-REC-011-001 and TC-OBS-REC-011-004.
//
// Review of #162 (TC-OBS-SEC-014-003): the modules the entry loads can throw while they initialize (apps/api/src/api/
// routes.ts checks the route registry and the /auth/* allowlist at its top level). That happens before the
// environment is validated, so it is a startup Security Configuration failure whatever the exception (OBS-REC-011 3,
// OBS-SEC-014): the entry records it once, without a step, and ends the process the same way. The record is the
// OBS-SEC-014 line of @off-r39x/observability/startup, read from the stdout spy (third review of #162). A static import would
// throw before the entry's own code runs, leaving only Node's stack on stderr. The mock factory of the bootstrap
// module throws to stand in for that initialization. The entry may start the bootstrap asynchronously, so each case
// waits for process.exit. Synthetic data only.
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ failure: undefined as unknown, emit: vi.fn() }));

vi.mock("../../apps/api/src/bootstrap/index.ts", () => ({
  bootstrap: vi.fn(() => {
    throw state.failure;
  }),
}));
const BOOTSTRAP = "../../apps/api/src/bootstrap/index.ts";
vi.mock("@off-r39x/observability", async (get) => {
  const real = await get<typeof import("@off-r39x/observability")>();
  return { ...real, emitStartupFailure: state.emit };
});

const { StartupFailure, SecurityConfigurationError } = await import("@off-r39x/config");

afterEach(() => {
  vi.restoreAllMocks();
  // Each case imports the entry anew: its top level is the code under test.
  vi.resetModules();
  state.emit.mockClear();
  process.exitCode = undefined;
});

function spyExitAndFlush() {
  const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  const write = vi.spyOn(process.stdout, "write").mockImplementation(((
    _chunk: unknown,
    done?: unknown,
  ) => {
    if (typeof done === "function") done();
    return true;
  }) as never);
  return { exit, write };
}

describe("TC-OBS-REC-011-006 the API entry ends the process after a synchronous startup failure (OBS-REC-011 5)", () => {
  it.each([
    [
      "a StartupFailure STARTUP_HTTP_LISTEN",
      () => new StartupFailure("development", "STARTUP_HTTP_LISTEN"),
    ],
    ["a SecurityConfigurationError", () => new SecurityConfigurationError()],
  ])("%s is recorded once and process.exit(1) follows the stdout flush", async (_name, make) => {
    state.failure = make();
    const { exit, write } = spyExitAndFlush();
    await import("../../apps/api/src/bootstrap/server.ts");
    await vi.waitFor(() => expect(exit).toHaveBeenCalled());
    expect(state.emit).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith("", expect.any(Function));
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
  });
});

describe("TC-OBS-SEC-014-003 an exception while the API entry's modules initialize (OBS-REC-011 3, OBS-SEC-014)", () => {
  it("TC-OBS-SEC-014-003 is recorded once as the startup Security Configuration failure, then process.exit(1) follows the stdout flush", async () => {
    // vi.resetModules keeps the module mock of the file's vi.mock, so this case registers a factory that throws.
    // If bootstrap were reached instead, it would throw a StartupFailure and the record would carry that step.
    state.failure = new StartupFailure("development", "STARTUP_HTTP_LISTEN");
    vi.doMock(BOOTSTRAP, () => {
      throw new Error("Synthetic route registry failure invalid-sensitive-value");
    });
    const { exit, write } = spyExitAndFlush();
    // Before the fix the import itself rejects; the assertions below then show that nothing was recorded.
    await import("../../apps/api/src/bootstrap/server.ts").catch(() => undefined);
    await vi.waitFor(() => expect(exit).toHaveBeenCalled());
    // No step: the OBS-SEC-014 line of the dependency-free startup module (the observability package root may be the
    // module that failed to load, TC-OBS-SEC-014-004), not emitStartupFailure.
    expect(state.emit).not.toHaveBeenCalled();
    const lines = write.mock.calls
      .map(([chunk]) => String(chunk))
      .join("")
      .split("\n")
      .filter((line) => line !== "");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] as string)).toMatchObject({
      service: "API",
      event_name: "security.fail_closed.triggered",
      operation_id: "STARTUP.SECURITY_CONFIGURATION",
    });
    expect(lines[0]).not.toContain("invalid-sensitive-value");
    expect(write).toHaveBeenCalledWith("", expect.any(Function));
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
  });
});
