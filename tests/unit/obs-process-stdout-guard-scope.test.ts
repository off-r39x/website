// Review of #162 (TC-OBS-REC-011-007): only the startup failure path guards stdout's stream errors (SPEC-160 v2.12.0
// section 22.5 OBS-REC-011 5, 6, section 22.2 OBS-SEC-014, section 52).
//
// A write to a closed stdout fails through the stream's error event. On the startup failure path the process exits
// right after the record, so the guard only keeps Node's default handler (a stack on stderr) away from that exit. On
// the ordinary path the logger's default sink must not install it: a process that keeps serving with an unavailable
// log sink would have to count the failure (section 52, r39x_observability_export_failures_total), which this
// release does not do. So createLogger's default sink adds no error listener to stdout, and emitStartupFailure's
// default sink adds exactly one.
//
// Each case imports @off-r39x/observability anew (vi.resetModules), so its once-per-stream memory starts empty and
// an earlier guard of another module instance cannot hide a listener this one adds. process.stdout.write is
// replaced by a spy, and the listeners a case adds are removed after it. Synthetic data only.
import { afterEach, describe, expect, it, vi } from "vitest";

let listenersBefore: ((...args: unknown[]) => void)[] = [];

async function freshObservability() {
  vi.resetModules();
  return import("@off-r39x/observability");
}
function silenceStdout() {
  return vi.spyOn(process.stdout, "write").mockImplementation((() => true) as never);
}
function added(): number {
  return process.stdout.listenerCount("error") - listenersBefore.length;
}

afterEach(() => {
  for (const listener of process.stdout.listeners("error"))
    if (!listenersBefore.includes(listener as (...args: unknown[]) => void))
      process.stdout.off("error", listener as (...args: unknown[]) => void);
  vi.restoreAllMocks();
});

describe("TC-OBS-REC-011-007 only the startup failure path guards stdout (OBS-REC-011 5, 6, SPEC-160 section 52)", () => {
  it("TC-OBS-REC-011-007 (a) the logger's default sink writes to stdout and adds no error listener", async () => {
    const { createLogger } = await freshObservability();
    listenersBefore = process.stdout.listeners("error") as typeof listenersBefore;
    const write = silenceStdout();
    createLogger({ service: "API", environment: "development", actor_type: "GUEST" }).log({
      event_name: "process.startup.failed",
      level: "ERROR",
      result: "FAILED",
      is_retry: false,
      failure_class: null,
      operation_id: null,
      operation_execution_id: null,
      request_id: null,
      error_code: "STARTUP_HTTP_LISTEN",
      actor_ref: null,
    });
    expect(write).toHaveBeenCalledTimes(1);
    expect(added()).toBe(0);
  });

  it.each([
    [
      "a step (process.startup.failed)",
      { environment: "development", errorCode: "STARTUP_HTTP_LISTEN" } as const,
    ],
    ["no step (the OBS-SEC-014 line)", undefined],
  ])(
    "TC-OBS-REC-011-007 (b) emitStartupFailure with %s writes one line and guards stdout once",
    async (_name, step) => {
      const { emitStartupFailure } = await freshObservability();
      listenersBefore = process.stdout.listeners("error") as typeof listenersBefore;
      const write = silenceStdout();
      emitStartupFailure("API", step, {
        APP_ENV: "development",
        EXPECTED_OBSERVABILITY_ENV: "development",
      });
      emitStartupFailure("API", step, {
        APP_ENV: "development",
        EXPECTED_OBSERVABILITY_ENV: "development",
      });
      expect(write).toHaveBeenCalledTimes(2);
      expect(added()).toBe(1);
    },
  );
});
