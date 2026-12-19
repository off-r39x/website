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
// Synthetic data only.
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ failure: undefined as unknown, emit: vi.fn() }));

vi.mock("../../apps/api/src/bootstrap/index.ts", () => ({
  bootstrap: vi.fn(() => {
    throw state.failure;
  }),
}));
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

describe("TC-OBS-REC-011-006 the API entry ends the process after a synchronous startup failure (OBS-REC-011 5)", () => {
  it.each([
    [
      "a StartupFailure STARTUP_HTTP_LISTEN",
      () => new StartupFailure("development", "STARTUP_HTTP_LISTEN"),
    ],
    ["a SecurityConfigurationError", () => new SecurityConfigurationError()],
  ])("%s is recorded once and process.exit(1) follows the stdout flush", async (_name, make) => {
    state.failure = make();
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const write = vi.spyOn(process.stdout, "write").mockImplementation(((
      _chunk: unknown,
      done?: unknown,
    ) => {
      if (typeof done === "function") done();
      return true;
    }) as never);
    await import("../../apps/api/src/bootstrap/server.ts");
    expect(state.emit).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith("", expect.any(Function));
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
  });
});
