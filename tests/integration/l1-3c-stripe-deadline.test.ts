// PR-L1-3c C1-a (O-4): the 30 second budget of the Checkout creation is anchored by the caller. `createCheckoutSession`
// takes an absolute `options.deadlineAt` (ms, on the creator's own clock) that `runSameKeyWrite` honours in addition to
// its own `t0 + 30s`, the first invocation included (SPEC-150 section 21.1, REL-PAY-013, REL-TMO-003).
// Written before the implementation: every case that depends on `deadlineAt` fails until the option is read.
// Fake timers drive a virtual clock (Date.now starting at 0); nothing waits in real time. Synthetic data only.
import type { CheckoutSessionRequest, CheckoutSessionResult } from "@off-r39x/application";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createHarness,
  type Harness,
  invocationStarts,
  logRecords,
  observedDeadlinesMs,
  validRequest,
} from "../harness/providers/stripe-checkout-support.ts";

// The port as it will be after C4-a. A creator that declares fewer parameters is assignable to it, so the file
// type-checks today without a cast and fails at run time, because the option is not read yet.
interface DeadlineCreator {
  createCheckoutSession(
    request: CheckoutSessionRequest,
    options?: { readonly deadlineAt?: number },
  ): Promise<CheckoutSessionResult>;
}

beforeEach(() => {
  vi.useFakeTimers({
    now: 0,
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
});
afterEach(() => {
  vi.useRealTimers();
});

/** One creation with `deadlineAt`; every timer is allowed to fire until it settles (as `run()` of the 3a harness). */
async function runUntil(
  harness: Harness,
  deadlineAt: number,
): Promise<{ result: CheckoutSessionResult; settledAtMs: number }> {
  const creator: DeadlineCreator = harness.creator;
  let settledAtMs = -1;
  let done = false;
  const pending = creator
    .createCheckoutSession(validRequest(), { deadlineAt })
    .then((result) => {
      settledAtMs = Date.now();
      return result;
    })
    .finally(() => {
      done = true;
    });
  void pending.catch(() => undefined);
  for (let pass = 0; pass < 200 && !done; pass++) {
    await vi.runAllTimersAsync();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return { result: await pending, settledAtMs };
}

describe("PR-L1-3c createCheckoutSession options.deadlineAt", () => {
  it("TC-REL-TMO-003-301 a deadlineAt already reached before the first invocation sends nothing and writes no provider_call", async () => {
    for (const [now, deadlineAt] of [
      [5_000, 5_000],
      [5_000, 1_000],
      [29_999, 0],
    ] as const) {
      vi.setSystemTime(now);
      const harness = createHarness({ withLogger: true });
      const { result } = await runUntil(harness, deadlineAt);
      expect(result, `now=${now} deadlineAt=${deadlineAt}`).toEqual({
        kind: "TEMPORARY_FAILURE",
        errorCode: "STRIPE_TIMEOUT",
        invocations: 0,
      });
      expect(harness.transport.calls).toBe(0);
      expect(harness.double.requests).toHaveLength(0);
      expect(harness.double.sessionsCreated).toBe(0);
      expect(harness.sleeps).toEqual([]);
      expect(logRecords(harness)).toEqual([]);
    }
  });

  it("TC-REL-TMO-003-301 a deadlineAt before t0 + 30s caps the invocation deadline at deadlineAt - started and starts no invocation at or after it", async () => {
    // Every invocation hangs until its own deadline (the double honours the abort).
    const early = createHarness();
    early.double.inject({ point: "timeout_before_send" }, "always");
    const first = await runUntil(early, 4_000);
    // The first invocation is cut at deadlineAt, not at 10 s.
    expect(invocationStarts(early)).toEqual([0]);
    expect(observedDeadlinesMs(early)).toEqual([4_000]);
    expect(first.result).toMatchObject({ kind: "UNKNOWN_RESULT", invocations: 1 });
    expect(first.settledAtMs).toBeLessThanOrEqual(4_000);

    // 10 s + 250 ms backoff leaves 1750 ms of a 12 s deadlineAt for the second invocation.
    vi.setSystemTime(0);
    const later = createHarness();
    later.double.inject({ point: "timeout_before_send" }, "always");
    const second = await runUntil(later, 12_000);
    expect(invocationStarts(later)).toEqual([0, 10_250]);
    expect(observedDeadlinesMs(later)).toEqual([10_000, 1_750]);
    expect(second.result).toMatchObject({ kind: "UNKNOWN_RESULT", invocations: 2 });
    expect(second.settledAtMs).toBeLessThanOrEqual(12_000);
    for (const start of invocationStarts(later)) expect(start).toBeLessThan(12_000);
  });

  it("TC-REL-TMO-003-301 a same-key 409 in use followed by an exhausted deadlineAt is UNKNOWN_RESULT, never FAILED, and is not re-sent past the deadline", async () => {
    const harness = createHarness();
    harness.double.inject({ point: "status_409_in_use" }, "always");
    const { result } = await runUntil(harness, 1_000);
    expect(result).toMatchObject({
      kind: "UNKNOWN_RESULT",
      errorCode: "STRIPE_IDEMPOTENCY_IN_USE",
      invocations: 3,
    });
    // Without the option the same run reaches 5 invocations (0, 250, 750, 1750, 3750).
    expect(invocationStarts(harness)).toEqual([0, 250, 750]);
    expect(harness.double.requests).toHaveLength(3);
    expect(harness.double.sessionsCreated).toBe(0);
    const keys = new Set(harness.double.requests.map((r) => r.idempotencyKey));
    expect(keys.size).toBe(1);
  });

  it("TC-REL-TMO-003-301 a deadlineAt that is NaN or not finite is refused: nothing is sent (fail closed)", async () => {
    for (const deadlineAt of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const harness = createHarness({ withLogger: true });
      const { result } = await runUntil(harness, deadlineAt);
      expect(result, String(deadlineAt)).toEqual({
        kind: "TEMPORARY_FAILURE",
        errorCode: "STRIPE_TIMEOUT",
        invocations: 0,
      });
      expect(harness.transport.calls).toBe(0);
      expect(harness.double.requests).toHaveLength(0);
      expect(logRecords(harness)).toEqual([]);
    }
  });

  it("TC-REL-TMO-003-301 a deadlineAt after t0 + 30s never extends the 30 second budget of the creation", async () => {
    const harness = createHarness();
    harness.double.inject({ point: "timeout_before_send" }, "always");
    const { result, settledAtMs } = await runUntil(harness, 90_000);
    expect(result).toMatchObject({ kind: "UNKNOWN_RESULT" });
    expect(settledAtMs).toBeLessThanOrEqual(30_000);
    const starts = invocationStarts(harness);
    const deadlines = observedDeadlinesMs(harness);
    starts.forEach((start, index) => {
      expect(start + (deadlines[index] ?? Number.NaN)).toBeLessThanOrEqual(30_000);
    });
  });

  it("TC-REL-TMO-003-301 a deadlineAt in the future does not change a successful first invocation", async () => {
    const harness = createHarness({ withLogger: true });
    const { result } = await runUntil(harness, 20_000);
    expect(result.kind).toBe("SUCCEEDED");
    expect(result.invocations).toBe(1);
    expect(harness.double.sessionsCreated).toBe(1);
    expect(harness.double.requests).toHaveLength(1);
  });
});
