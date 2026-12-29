// PR-L1-3a: createCheckoutSession() same-key retry and classification (SPEC-150 §8/§9/§11, REL-PAY-003/004,
// PAY-CHK-008/009). Retry timing follows SPEC-150 §11 (full jitter, `random = () => 0.5`): retry caps 500 / 1000 /
// 2000 / 4000 ms give waits 250 / 500 / 1000 / 2000 ms (OI-1 option B).
import type { CheckoutSessionRequest } from "@off-r39x/application";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createHarness,
  IDEMPOTENCY_KEY,
  invocationStarts,
  observedDeadlinesMs,
  run,
  validRequest,
} from "../harness/providers/stripe-checkout-support.ts";
import type { FaultSpec } from "../harness/providers/stripe-double.ts";

beforeEach(() => {
  vi.useFakeTimers({
    now: 0,
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
});
afterEach(() => {
  vi.useRealTimers();
});

const asRequest = (value: ReturnType<typeof validRequest>): CheckoutSessionRequest => value;
const UNKNOWN_TIMELINE = [0, 250, 750, 1750, 3750];
const BACKOFF_SLEEPS = [250, 500, 1000, 2000];

describe("PR-L1-3a createCheckoutSession same-key creation", () => {
  it("TC-PAY-CHK-008-001 sends the same key and byte-identical params on every invocation even if the caller mutates the request", async () => {
    const request = validRequest();
    const harness = createHarness({
      onSleep: () => {
        // The caller changes its own object while the adapter waits; the adapter must hold a snapshot.
        const first = request.lineItems[0];
        if (first) first.unitAmount = 1;
        request.expiresAt += 999;
      },
    });
    harness.double.inject({ point: "status_5xx", status: 503 }, 1);
    const { result } = await run(vi, harness, asRequest(request));
    expect(result.kind).toBe("SUCCEEDED");
    expect(result.invocations).toBe(2);
    const [first, second] = harness.double.requests;
    expect(harness.double.requests).toHaveLength(2);
    expect(first?.idempotencyKey).toBe(IDEMPOTENCY_KEY);
    expect(second?.idempotencyKey).toBe(IDEMPOTENCY_KEY);
    expect(second?.rawBody).toBe(first?.rawBody);
    expect(first?.form["line_items[0][price_data][unit_amount]"]).toBe("3000");
    expect(second?.form["line_items[0][price_data][unit_amount]"]).toBe("3000");
    expect(second?.form.expires_at).toBe("1700003000");
    expect(harness.double.sessionsCreated).toBe(1);
    expect(harness.double.fired("status_5xx")).toBe(1);
  });

  it("TC-PAY-CHK-009-001 the double creates one Session for two concurrent requests on the same key when the first is delayed", async () => {
    const harness = createHarness();
    harness.double.inject({ point: "latency", ms: 100 }, 1);
    const first = harness.creator.createCheckoutSession(validRequest());
    const second = harness.creator.createCheckoutSession(validRequest());
    for (let pass = 0; pass < 20; pass++) {
      await vi.runAllTimersAsync();
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const [a, b] = await Promise.all([first, second]);
    expect(a.kind).toBe("SUCCEEDED");
    expect(b.kind).toBe("SUCCEEDED");
    if (a.kind === "SUCCEEDED" && b.kind === "SUCCEEDED") expect(a.sessionId).toBe(b.sessionId);
    expect(harness.double.sessionsCreated).toBe(1);
  });

  for (const mode of ["hang", "reset"] as const) {
    it(`TC-PAY-CHK-009-001 recovers a Session whose response was lost (${mode}) by replaying the same key, creating one Session`, async () => {
      const harness = createHarness();
      harness.double.inject({ point: "accepted_then_response_lost", mode }, 1);
      const { result } = await run(vi, harness, validRequest());
      expect(result.kind).toBe("SUCCEEDED");
      if (result.kind !== "SUCCEEDED") return;
      expect(result.invocations).toBe(2);
      expect(harness.double.sessionsCreated).toBe(1);
      expect(result.sessionId).toBe(harness.double.sessions[0]?.id);
      const keys = new Set(harness.double.requests.map((r) => r.idempotencyKey));
      expect([...keys]).toEqual([IDEMPOTENCY_KEY]);
      expect(harness.double.requests[0]?.replayed).toBe(false);
      expect(harness.double.requests[1]?.replayed).toBe(true);
      expect(harness.double.requests[1]?.rawBody).toBe(harness.double.requests[0]?.rawBody);
    });
  }
});

describe("PR-L1-3a createCheckoutSession deadlines", () => {
  for (const [label, fault] of [
    ["abort honored", { point: "stall_before_processing" }],
    ["abort ignored", { point: "abort_ignored" }],
  ] as const) {
    it(`TC-REL-TMO-003-001 ten second deadline per invocation, thirty second budget, never SUCCEEDED when nothing answers (${label})`, async () => {
      const harness = createHarness();
      harness.double.inject(fault, "always");
      const { result, settledAtMs } = await run(vi, harness, validRequest());
      expect(result).toMatchObject({
        kind: "UNKNOWN_RESULT",
        errorCode: "STRIPE_TIMEOUT",
        invocations: 3,
      });
      expect(harness.transport.calls).toBe(3);
      expect(invocationStarts(harness)).toEqual([0, 10250, 20750]);
      expect(observedDeadlinesMs(harness)).toEqual([10000, 10000, 9250]);
      expect(harness.sleeps).toEqual([250, 500]);
      expect(settledAtMs).toBeLessThanOrEqual(30000);
      for (const signal of harness.transport.signals) expect(signal?.aborted).toBe(true);
      expect(new Set(harness.double.requests.map((r) => r.idempotencyKey))).toEqual(
        new Set([IDEMPOTENCY_KEY]),
      );
      expect(harness.double.sessionsCreated).toBe(0);
    });
  }
});

describe("PR-L1-3a createCheckoutSession late success", () => {
  it("TC-REL-TMO-003-002 treats a success body that arrives after the monotonic deadline as possibly reached, then recovers by replay", async () => {
    vi.useRealTimers();
    let clock = 0;
    const harness = createHarness({
      now: () => clock,
      // The response is produced, but only after the monotonic clock passed the ten second deadline.
      beforeTransport: (index) => {
        if (index === 0) clock += 10001;
      },
      sleep: async (ms) => {
        clock += ms;
      },
      random: () => 0.5,
    });
    const result = await harness.creator.createCheckoutSession(validRequest());
    expect(result.kind).toBe("SUCCEEDED");
    expect(result.invocations).toBe(2);
    // The late first answer created the Session; the second invocation only replayed it.
    expect(harness.double.sessionsCreated).toBe(1);
    expect(harness.double.requests[0]?.replayed).toBe(false);
    expect(harness.double.requests[1]?.replayed).toBe(true);
    if (result.kind === "SUCCEEDED") expect(result.sessionId).toBe(harness.double.sessions[0]?.id);
  });
});

describe("PR-L1-3a createCheckoutSession possibly-reached failures", () => {
  const cases = [
    ["timeout_before_send", { point: "timeout_before_send" }, "STRIPE_TIMEOUT", 0],
    [
      "connection_reset_before_processing",
      { point: "connection_reset_before_processing" },
      "STRIPE_CONNECTION_ERROR",
      5,
    ],
    ["status_5xx", { point: "status_5xx", status: 502 }, "STRIPE_SERVER_ERROR", 5],
    ["status_408", { point: "status_408" }, "STRIPE_REQUEST_TIMEOUT", 5],
    ["status_409_in_use", { point: "status_409_in_use" }, "STRIPE_IDEMPOTENCY_IN_USE", 5],
    [
      "503 with JSON but no error field",
      {
        point: "unparseable_error",
        status: 503,
        body: '{"message":"Service Unavailable"}',
        headers: { "content-type": "application/json" },
      },
      "STRIPE_SERVER_ERROR",
      5,
    ],
    [
      "unparseable 503 body",
      { point: "unparseable_error", status: 503, body: "<html>Service Unavailable</html>" },
      "STRIPE_SERVER_ERROR",
      5,
    ],
  ] as const;
  for (const [name, fault, errorCode, recorded] of cases) {
    it(`TC-REL-PAY-003-001 ${name} on every invocation ends UNKNOWN_RESULT (${errorCode}) and never creates a second Session`, async () => {
      const harness = createHarness();
      harness.double.inject(fault, "always");
      const { result } = await run(vi, harness, validRequest());
      expect(result).toMatchObject({ kind: "UNKNOWN_RESULT", errorCode });
      expect(result.invocations).toBeGreaterThanOrEqual(3);
      expect(harness.transport.calls).toBe(result.invocations);
      // timeout_before_send never records (indistinguishable from reaching Stripe: still UNKNOWN_RESULT).
      expect(harness.double.requests).toHaveLength(recorded === 0 ? 0 : result.invocations);
      expect(harness.double.sessionsCreated).toBe(0);
      expect(harness.double.fired(fault.point)).toBe(result.invocations);
      for (const request of harness.double.requests) {
        expect(request.idempotencyKey).toBe(IDEMPOTENCY_KEY);
      }
      expect(new Set(harness.double.requests.map((r) => r.rawBody)).size).toBeLessThanOrEqual(1);
    });
  }
});

describe("PR-L1-3a createCheckoutSession retry schedule", () => {
  it("TC-REL-PAY-003-002 immediate 5xx on every invocation: five invocations at 0 / 250 / 750 / 1750 / 3750 ms (full jitter, random 0.5)", async () => {
    const harness = createHarness();
    harness.double.inject({ point: "status_5xx", status: 503 }, "always");
    const { result } = await run(vi, harness, validRequest());
    expect(result).toMatchObject({
      kind: "UNKNOWN_RESULT",
      errorCode: "STRIPE_SERVER_ERROR",
      invocations: 5,
    });
    expect(invocationStarts(harness)).toEqual(UNKNOWN_TIMELINE);
    expect(harness.sleeps).toEqual(BACKOFF_SLEEPS);
    expect(harness.transport.calls).toBe(5);
  });

  it("TC-REL-PAY-003-002 every invocation times out: 0-10000, 10250-20250, 20750-30000 with a 9250 ms deadline, then no fourth invocation", async () => {
    const harness = createHarness();
    harness.double.inject({ point: "stall_before_processing" }, "always");
    const { result, settledAtMs } = await run(vi, harness, validRequest());
    expect(result).toMatchObject({ kind: "UNKNOWN_RESULT", errorCode: "STRIPE_TIMEOUT" });
    expect(result.invocations).toBe(3);
    expect(invocationStarts(harness)).toEqual([0, 10250, 20750]);
    expect(observedDeadlinesMs(harness)).toEqual([10000, 10000, 9250]);
    expect(settledAtMs).toBe(30000);
    expect(harness.transport.calls).toBe(3);
  });

  it("TC-REL-PAY-003-002 full jitter picks the wait from random: random 0 retries without waiting, random just below 1 waits the cap", async () => {
    const zero = createHarness({ random: () => 0 });
    zero.double.inject({ point: "status_5xx" }, "always");
    await run(vi, zero, validRequest());
    expect(invocationStarts(zero)).toEqual([0, 0, 0, 0, 0]);
    expect(zero.transport.calls).toBe(5);

    const high = createHarness({ random: () => 0.999999 });
    high.double.inject({ point: "status_5xx" }, "always");
    await run(vi, high, validRequest());
    expect(high.sleeps.map((ms) => Math.round(ms))).toEqual([500, 1000, 2000, 4000]);
    expect(high.transport.calls).toBe(5);
  });
});

describe("PR-L1-3a createCheckoutSession rate limiting", () => {
  it("TC-REL-RTY-008-001 429 without Retry-After uses the backoff and ends TEMPORARY_FAILURE after five invocations", async () => {
    const harness = createHarness();
    harness.double.inject({ point: "rate_limited_429" }, "always");
    const { result } = await run(vi, harness, validRequest());
    expect(result).toMatchObject({
      kind: "TEMPORARY_FAILURE",
      errorCode: "STRIPE_RATE_LIMITED",
      invocations: 5,
    });
    expect(invocationStarts(harness)).toEqual(UNKNOWN_TIMELINE);
    expect(harness.double.sessionsCreated).toBe(0);
  });

  it("TC-REL-RTY-008-001 429 with Retry-After 3 waits max(Retry-After, backoff): starts 0 / 3000 / 6000 / 9000 / 12000", async () => {
    const harness = createHarness();
    harness.double.inject({ point: "rate_limited_429", retryAfter: "3" }, "always");
    const { result } = await run(vi, harness, validRequest());
    expect(result).toMatchObject({ kind: "TEMPORARY_FAILURE", invocations: 5 });
    expect(invocationStarts(harness)).toEqual([0, 3000, 6000, 9000, 12000]);
  });

  it("TC-REL-RTY-008-001 the longer of Retry-After 1 and the backoff wins at each retry", async () => {
    const harness = createHarness();
    harness.double.inject({ point: "rate_limited_429", retryAfter: "1" }, "always");
    await run(vi, harness, validRequest());
    expect(invocationStarts(harness)).toEqual([0, 1000, 2000, 3000, 5000]);
  });

  it("TC-REL-RTY-008-001 an HTTP-date Retry-After 3 s after the response Date header waits max(3000, backoff): starts 0 / 3000 / 6000 / 9000 / 12000", async () => {
    const harness = createHarness();
    harness.double.inject(
      {
        point: "rate_limited_429",
        retryAfter: "Wed, 21 Oct 2026 07:28:03 GMT",
        headers: { date: "Wed, 21 Oct 2026 07:28:00 GMT" },
      },
      "always",
    );
    const { result } = await run(vi, harness, validRequest());
    expect(result).toMatchObject({
      kind: "TEMPORARY_FAILURE",
      errorCode: "STRIPE_RATE_LIMITED",
      invocations: 5,
    });
    expect(invocationStarts(harness)).toEqual([0, 3000, 6000, 9000, 12000]);
  });

  for (const [form, retryAfter] of [
    ["an HTTP-date", "Wed, 21 Oct 2026 07:28:25 GMT"],
    ["delta-seconds", "25"],
  ] as const) {
    it(`TC-REL-RTY-008-001 ${form} Retry-After 25 s is counted from the headers, not from the end of a body that took 9 s: the retry starts at 25000`, async () => {
      const harness = createHarness();
      harness.double.inject(
        {
          point: "rate_limited_429",
          retryAfter,
          headers: { date: "Wed, 21 Oct 2026 07:28:00 GMT" },
          bodyDelayMs: 9000,
        },
        1,
      );
      const { result } = await run(vi, harness, validRequest());
      expect(result).toMatchObject({ kind: "SUCCEEDED", invocations: 2 });
      expect(invocationStarts(harness)).toEqual([0, 25000]);
    });
  }

  it("TC-REL-RTY-008-001 without a response Date header an HTTP-date Retry-After is measured against the wall clock when the headers arrived, not after a body that took 9 s: the retry starts at 25000", async () => {
    const harness = createHarness();
    // Fake Date starts at the epoch with the first request, so this date is 25 s after the headers.
    harness.double.inject(
      { point: "rate_limited_429", retryAfter: new Date(25_000).toUTCString(), bodyDelayMs: 9000 },
      1,
    );
    const { result } = await run(vi, harness, validRequest());
    expect(result).toMatchObject({ kind: "SUCCEEDED", invocations: 2 });
    expect(invocationStarts(harness)).toEqual([0, 25000]);
  });

  it("TC-REL-RTY-008-001 without a response Date header an HTTP-date Retry-After is measured against the wall clock; once it has passed, the backoff alone applies", async () => {
    const harness = createHarness();
    // Fake Date starts at the epoch, so this date is 3 s after the first response and in the past afterwards.
    harness.double.inject(
      { point: "rate_limited_429", retryAfter: new Date(3000).toUTCString() },
      "always",
    );
    await run(vi, harness, validRequest());
    expect(invocationStarts(harness)).toEqual([0, 3000, 3500, 4500, 6500]);
  });

  it("TC-REL-RTY-008-001 an HTTP-date Retry-After 40 s ahead exceeds the thirty second budget: one invocation, TEMPORARY_FAILURE", async () => {
    const harness = createHarness();
    harness.double.inject(
      {
        point: "rate_limited_429",
        retryAfter: "Wed, 21 Oct 2026 07:28:40 GMT",
        headers: { date: "Wed, 21 Oct 2026 07:28:00 GMT" },
      },
      "always",
    );
    const { result } = await run(vi, harness, validRequest());
    expect(result).toMatchObject({
      kind: "TEMPORARY_FAILURE",
      errorCode: "STRIPE_RATE_LIMITED",
      invocations: 1,
    });
    expect(harness.transport.calls).toBe(1);
    expect(harness.double.sessionsCreated).toBe(0);
  });

  for (const retryAfter of [
    "Wednesday, 21-Oct-26 07:28:03 GMT",
    "Wed Oct 21 07:28:03 2026",
    " Wed, 21 Oct 2026 07:28:03 GMT ",
  ]) {
    it(`TC-REL-RTY-008-001 every HTTP-date form is accepted (${JSON.stringify(retryAfter)} is 3 s after Date): starts 0 / 3000 / 6000 / 9000 / 12000`, async () => {
      const harness = createHarness();
      harness.double.inject(
        {
          point: "rate_limited_429",
          retryAfter,
          headers: { date: "Wed, 21 Oct 2026 07:28:00 GMT" },
        },
        "always",
      );
      await run(vi, harness, validRequest());
      expect(invocationStarts(harness)).toEqual([0, 3000, 6000, 9000, 12000]);
    });
  }

  it("TC-REL-RTY-008-001 an asctime date with a space-padded day is accepted", async () => {
    const harness = createHarness();
    harness.double.inject(
      {
        point: "rate_limited_429",
        retryAfter: "Thu Oct  1 07:28:03 2026",
        headers: { date: "Thu, 01 Oct 2026 07:28:00 GMT" },
      },
      "always",
    );
    await run(vi, harness, validRequest());
    expect(invocationStarts(harness)).toEqual([0, 3000, 6000, 9000, 12000]);
  });

  it("TC-REL-RTY-008-001 an RFC 850 two-digit year more than 50 years ahead is read as the past century: the backoff alone applies", async () => {
    const harness = createHarness();
    harness.double.inject(
      {
        point: "rate_limited_429",
        // 94 would be 2094 (68 years after 2026), so it is 1994 and already passed.
        retryAfter: "Sunday, 06-Nov-94 08:49:37 GMT",
        headers: { date: "Wed, 21 Oct 2026 07:28:00 GMT" },
      },
      "always",
    );
    await run(vi, harness, validRequest());
    expect(invocationStarts(harness)).toEqual(UNKNOWN_TIMELINE);
  });

  it("TC-REL-RTY-008-001 an RFC 850 Retry-After 40 s ahead exceeds the thirty second budget: one invocation", async () => {
    const harness = createHarness();
    harness.double.inject(
      {
        point: "rate_limited_429",
        retryAfter: "Wednesday, 21-Oct-26 07:28:40 GMT",
        headers: { date: "Wed, 21 Oct 2026 07:28:00 GMT" },
      },
      "always",
    );
    const { result } = await run(vi, harness, validRequest());
    expect(result).toMatchObject({ kind: "TEMPORARY_FAILURE", invocations: 1 });
    expect(harness.transport.calls).toBe(1);
  });

  for (const retryAfter of [
    "soon",
    "-5",
    "1.5",
    "Wed, 21 Oct 2026 07:28:00",
    "Sat, 31 Feb 2026 07:28:40 GMT",
    "Wed Oct 21 25:00:00 2026",
  ]) {
    it(`TC-REL-RTY-008-001 a Retry-After that is neither delta-seconds nor an HTTP-date (${JSON.stringify(retryAfter)}) is ignored`, async () => {
      const harness = createHarness();
      harness.double.inject({ point: "rate_limited_429", retryAfter }, "always");
      await run(vi, harness, validRequest());
      expect(invocationStarts(harness)).toEqual(UNKNOWN_TIMELINE);
    });
  }

  it("TC-REL-RTY-008-001 when the clock read at the top of the loop leaves under 1 ms of budget, no further invocation is sent and the result is TEMPORARY_FAILURE", async () => {
    const budgetMs = 30_000;
    let armed = false;
    let postSleepReads = 0;
    const harness = createHarness({
      withLogger: true,
      onSleep: () => {
        armed = true;
      },
      // After the first sleep: the post-sleep check reads limit - 1 (1 ms left, passes), the loop top reads limit - 0.5.
      now: () => {
        if (!armed) return Date.now();
        postSleepReads += 1;
        return postSleepReads === 1 ? budgetMs - 1 : budgetMs - 0.5;
      },
    });
    harness.double.inject({ point: "rate_limited_429" }, "always");
    const { result } = await run(vi, harness, validRequest());
    expect(postSleepReads).toBe(2);
    expect(result).toMatchObject({ kind: "TEMPORARY_FAILURE", errorCode: "STRIPE_RATE_LIMITED" });
    expect(harness.transport.calls).toBe(result.invocations);
    expect(harness.double.requests).toHaveLength(result.invocations);
    const attempted = harness.logLines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line.event_name === "reliability.retry.attempted");
    expect(attempted).toHaveLength(result.invocations - 1);
    expect(harness.double.sessionsCreated).toBe(0);
  });

  it("TC-REL-RTY-008-001 the retry.attempted log is written only after the retry has been handed to the transport, so a slow log cannot delay the send", async () => {
    let offset = 0;
    const callsWhenLogged: number[] = [];
    const harness = createHarness({
      withLogger: true,
      now: () => Date.now() + offset,
      onLog: (line) => {
        if (!line.includes('"reliability.retry.attempted"')) return;
        callsWhenLogged.push(harness.transport.calls);
        offset += 1500;
      },
    });
    harness.double.inject({ point: "rate_limited_429", retryAfter: "29" }, "always");
    const { result } = await run(vi, harness, validRequest());
    // The retry at 29000 ms (1000 ms left) is sent before its 1500 ms log; no third call starts after the budget.
    expect(callsWhenLogged).toEqual([2]);
    expect(result).toMatchObject({
      kind: "TEMPORARY_FAILURE",
      errorCode: "STRIPE_RATE_LIMITED",
      invocations: 2,
    });
    expect(harness.transport.calls).toBe(2);
  });

  it("TC-REL-RTY-008-001 the budget is checked again right before fetch: when SDK preparation uses it up, nothing is sent and no retry.attempted is logged", async () => {
    let armed = false;
    let reads = 0;
    const harness = createHarness({
      withLogger: true,
      onSleep: () => {
        armed = true;
      },
      // After the 29000 ms wait: the post-sleep check, the loop top and both invocation clocks see 2 ms left;
      // the read right before fetch (the fifth) sees the budget gone, as if the SDK took 3 ms to prepare.
      now: () => {
        if (!armed) return Date.now();
        reads += 1;
        return reads <= 4 ? 29_998 : 30_001;
      },
    });
    harness.double.inject({ point: "rate_limited_429", retryAfter: "29" }, "always");
    const { result } = await run(vi, harness, validRequest());
    expect(result).toMatchObject({
      kind: "TEMPORARY_FAILURE",
      errorCode: "STRIPE_RATE_LIMITED",
      invocations: 1,
    });
    expect(harness.transport.calls).toBe(1);
    expect(harness.double.requests).toHaveLength(1);
    const attempted = harness.logLines.filter((line) =>
      line.includes('"reliability.retry.attempted"'),
    );
    expect(attempted).toEqual([]);
  });

  it("TC-REL-RTY-008-001 the invocation deadline is absolute: a delay between computing it and starting the invocation does not move it past thirty seconds", async () => {
    let armed = false;
    let reads = 0;
    const harness = createHarness({
      withLogger: true,
      onSleep: () => {
        armed = true;
      },
      // After the 29000 ms wait the retry loop sees 2 ms left (post-sleep check, loop top, the clock the deadline is
      // computed from); every later read is 3 ms on, past the thirty second budget.
      now: () => {
        if (!armed) return Date.now();
        reads += 1;
        return reads <= 3 ? 29_998 : 30_001;
      },
    });
    harness.double.inject({ point: "rate_limited_429", retryAfter: "29" }, "always");
    const { result } = await run(vi, harness, validRequest());
    expect(result).toMatchObject({
      kind: "TEMPORARY_FAILURE",
      errorCode: "STRIPE_RATE_LIMITED",
      invocations: 1,
    });
    expect(harness.transport.calls).toBe(1);
    expect(harness.double.requests).toHaveLength(1);
    expect(
      harness.logLines.filter((line) => line.includes('"reliability.retry.attempted"')),
    ).toEqual([]);
  });

  it("TC-REL-RTY-008-001 a 429 whose body stalls after its headers still uses the received Retry-After 40: one invocation, TEMPORARY_FAILURE", async () => {
    const harness = createHarness();
    harness.double.inject(
      { point: "stalled_body", status: 429, headers: { "retry-after": "40" } },
      "always",
    );
    const { result } = await run(vi, harness, validRequest());
    expect(result).toMatchObject({
      kind: "TEMPORARY_FAILURE",
      errorCode: "STRIPE_RATE_LIMITED",
      invocations: 1,
    });
    expect(harness.transport.calls).toBe(1);
  });

  it("TC-REL-RTY-008-001 a 429 with JSON but no error field still uses its status and Retry-After 40: one invocation, TEMPORARY_FAILURE", async () => {
    const harness = createHarness();
    harness.double.inject(
      {
        point: "unparseable_error",
        status: 429,
        body: '{"message":"Too Many Requests"}',
        headers: { "content-type": "application/json", "retry-after": "40" },
      },
      "always",
    );
    const { result } = await run(vi, harness, validRequest());
    expect(result).toMatchObject({
      kind: "TEMPORARY_FAILURE",
      errorCode: "STRIPE_RATE_LIMITED",
      invocations: 1,
    });
    expect(harness.transport.calls).toBe(1);
  });

  it("TC-REL-RTY-008-001 when logging the scheduled retry leaves too little budget for the wait, no sleep starts and the result is TEMPORARY_FAILURE", async () => {
    let offset = 0;
    const harness = createHarness({
      withLogger: true,
      now: () => Date.now() + offset,
      // Retry-After 29 fits the budget when checked (29000 < 30000); writing the scheduled log then takes 2000 ms.
      onLog: (line) => {
        if (line.includes('"reliability.retry.scheduled"')) offset += 2000;
      },
    });
    harness.double.inject({ point: "rate_limited_429", retryAfter: "29" }, "always");
    const { result } = await run(vi, harness, validRequest());
    expect(result).toMatchObject({
      kind: "TEMPORARY_FAILURE",
      errorCode: "STRIPE_RATE_LIMITED",
      invocations: 1,
    });
    expect(harness.sleeps).toEqual([]);
    expect(harness.transport.calls).toBe(1);
  });

  it("TC-REL-RTY-008-001 a 429 whose body is not JSON still uses its status and Retry-After: starts 0 / 3000 / 6000 / 9000 / 12000, TEMPORARY_FAILURE", async () => {
    const harness = createHarness();
    harness.double.inject(
      {
        point: "unparseable_error",
        status: 429,
        body: "Too Many Requests",
        headers: { "retry-after": "3" },
      },
      "always",
    );
    const { result } = await run(vi, harness, validRequest());
    expect(result).toMatchObject({
      kind: "TEMPORARY_FAILURE",
      errorCode: "STRIPE_RATE_LIMITED",
      invocations: 5,
    });
    expect(invocationStarts(harness)).toEqual([0, 3000, 6000, 9000, 12000]);
  });

  it("TC-REL-RTY-008-001 a 429 with an empty body and Retry-After 40 exceeds the thirty second budget: one invocation, TEMPORARY_FAILURE", async () => {
    const harness = createHarness();
    harness.double.inject(
      { point: "unparseable_error", status: 429, body: "", headers: { "retry-after": "40" } },
      "always",
    );
    const { result } = await run(vi, harness, validRequest());
    expect(result).toMatchObject({
      kind: "TEMPORARY_FAILURE",
      errorCode: "STRIPE_RATE_LIMITED",
      invocations: 1,
    });
    expect(harness.transport.calls).toBe(1);
  });

  it("TC-REL-RTY-008-001 a 400 with code rate_limit is NOT_ACCEPTED like a 429: retried, ending TEMPORARY_FAILURE (STRIPE_RATE_LIMITED)", async () => {
    const harness = createHarness();
    harness.double.inject(
      { point: "error_response", status: 400, type: "invalid_request_error", code: "rate_limit" },
      "always",
    );
    const { result } = await run(vi, harness, validRequest());
    expect(result).toMatchObject({
      kind: "TEMPORARY_FAILURE",
      errorCode: "STRIPE_RATE_LIMITED",
      invocations: 5,
    });
    expect(harness.transport.calls).toBe(5);
    expect(invocationStarts(harness)).toEqual(UNKNOWN_TIMELINE);
    expect(harness.double.sessionsCreated).toBe(0);
  });

  for (const retryAfter of ["1000000", " 40 "]) {
    it(`TC-REL-RTY-008-001 Retry-After ${JSON.stringify(retryAfter)} exceeds the thirty second budget: one invocation, TEMPORARY_FAILURE`, async () => {
      const harness = createHarness();
      harness.double.inject({ point: "rate_limited_429", retryAfter }, "always");
      const { result } = await run(vi, harness, validRequest());
      expect(result).toMatchObject({
        kind: "TEMPORARY_FAILURE",
        errorCode: "STRIPE_RATE_LIMITED",
        invocations: 1,
      });
      expect(harness.transport.calls).toBe(1);
      expect(harness.double.requests).toHaveLength(1);
      expect(harness.double.sessionsCreated).toBe(0);
    });
  }

  it("TC-REL-RTY-008-001 a Retry-After beyond the thirty second budget ends the loop after one invocation", async () => {
    const harness = createHarness();
    harness.double.inject({ point: "rate_limited_429", retryAfter: "40" }, "always");
    const { result } = await run(vi, harness, validRequest());
    expect(result).toMatchObject({
      kind: "TEMPORARY_FAILURE",
      errorCode: "STRIPE_RATE_LIMITED",
      invocations: 1,
    });
    expect(harness.transport.calls).toBe(1);
  });
});

describe("PR-L1-3a createCheckoutSession unknown results are never downgraded", () => {
  it("TC-REL-GEN-008-001 a timeout followed by 429 stays UNKNOWN_RESULT, not TEMPORARY_FAILURE", async () => {
    const harness = createHarness();
    harness.double.inject({ point: "stall_before_processing" }, 1);
    harness.double.inject({ point: "rate_limited_429" }, "always");
    const { result } = await run(vi, harness, validRequest());
    expect(result).toMatchObject({
      kind: "UNKNOWN_RESULT",
      errorCode: "STRIPE_RATE_LIMITED",
      invocations: 5,
    });
    expect(harness.double.sessionsCreated).toBe(0);
  });

  it("TC-REL-GEN-008-001 a timeout followed by a definitive 400 stays UNKNOWN_RESULT and stops after two invocations", async () => {
    const harness = createHarness();
    harness.double.inject({ point: "stall_before_processing" }, 1);
    harness.double.inject({ point: "definitive_4xx", status: 400 }, "always");
    const { result } = await run(vi, harness, validRequest());
    expect(result).toMatchObject({
      kind: "UNKNOWN_RESULT",
      errorCode: "STRIPE_REQUEST_REJECTED",
      invocations: 2,
    });
    expect(harness.transport.calls).toBe(2);
  });
});

describe("PR-L1-3a createCheckoutSession definitive failures", () => {
  for (const [status, errorCode] of [
    [400, "STRIPE_REQUEST_REJECTED"],
    [401, "STRIPE_AUTHENTICATION_FAILED"],
    [402, "STRIPE_REQUEST_REJECTED"],
    [403, "STRIPE_AUTHENTICATION_FAILED"],
    [404, "STRIPE_REQUEST_REJECTED"],
  ] as const) {
    it(`TC-REL-RTY-001-001 a first-invocation ${status} is BLOCKED (${errorCode}) and is not retried`, async () => {
      const harness = createHarness();
      harness.double.inject({ point: "definitive_4xx", status }, "always");
      const { result } = await run(vi, harness, validRequest());
      expect(result).toMatchObject({ kind: "BLOCKED", errorCode, invocations: 1 });
      expect(harness.transport.calls).toBe(1);
      expect(harness.sleeps).toEqual([]);
      expect(harness.double.sessionsCreated).toBe(0);
    });
  }

  it("TC-REL-RTY-001-001 the same key already holding a different payload is UNKNOWN_RESULT (STRIPE_IDEMPOTENCY_MISMATCH), not BLOCKED, and is not retried", async () => {
    const harness = createHarness();
    harness.double.seed(IDEMPOTENCY_KEY, {
      mode: "payment",
      "line_items[0][quantity]": "1",
      "line_items[0][price_data][unit_amount]": "100",
      "line_items[0][price_data][currency]": "jpy",
      expires_at: "1700000001",
    });
    const { result } = await run(vi, harness, validRequest());
    expect(result).toMatchObject({
      kind: "UNKNOWN_RESULT",
      errorCode: "STRIPE_IDEMPOTENCY_MISMATCH",
      invocations: 1,
    });
    expect(harness.transport.calls).toBe(1);
    expect(harness.double.sessionsCreated).toBe(1);
    expect(harness.double.requests[0]?.idempotencyKey).toBe(IDEMPOTENCY_KEY);
  });
});

describe("PR-L1-3a createCheckoutSession redirects", () => {
  for (const status of [307, 308] as const) {
    it(`TC-REL-RTY-006-001 a ${status} is not followed (redirect: manual) and, even with a Session-shaped body, is UNKNOWN_RESULT (STRIPE_INVALID_RESPONSE), not SUCCEEDED`, async () => {
      const harness = createHarness();
      harness.double.inject(
        {
          point: "unparseable_error",
          status,
          body: JSON.stringify({
            id: "cs_test_redirected",
            object: "checkout.session",
            mode: "payment",
            status: "open",
            url: "https://checkout.stripe.com/c/pay/cs_test_redirected",
            created: 1_700_000_000,
            expires_at: 1_700_003_000,
            amount_total: 3000,
            currency: "jpy",
            livemode: false,
          }),
          headers: {
            "content-type": "application/json",
            location: "https://elsewhere.example.test/v1/checkout/sessions",
          },
        },
        "always",
      );
      const { result } = await run(vi, harness, validRequest());
      expect(result).toMatchObject({
        kind: "UNKNOWN_RESULT",
        errorCode: "STRIPE_INVALID_RESPONSE",
        invocations: 1,
      });
      expect(harness.transport.calls).toBe(1);
      expect(harness.transport.redirects).toEqual(["manual"]);
    });

    it(`TC-REL-RTY-006-001 a ${status} whose body is an idempotency_key_in_use error is UNKNOWN_RESULT (STRIPE_INVALID_RESPONSE) on the first invocation, not retried as in use`, async () => {
      const harness = createHarness();
      harness.double.inject(
        {
          point: "unparseable_error",
          status,
          body: JSON.stringify({
            error: {
              type: "idempotency_error",
              code: "idempotency_key_in_use",
              message: "Synthetic in use",
            },
          }),
          headers: {
            "content-type": "application/json",
            location: "https://elsewhere.example.test/v1/checkout/sessions",
          },
        },
        "always",
      );
      const { result } = await run(vi, harness, validRequest());
      expect(result).toMatchObject({
        kind: "UNKNOWN_RESULT",
        errorCode: "STRIPE_INVALID_RESPONSE",
        invocations: 1,
      });
      expect(harness.transport.calls).toBe(1);
    });

    for (const cutOff of [false, true]) {
      it(`TC-REL-RTY-006-001 a ${status} whose body ${cutOff ? "is cut off mid-read" : "stalls past the deadline"} is UNKNOWN_RESULT (STRIPE_INVALID_RESPONSE) after one invocation, not re-sent as a ${cutOff ? "connection error" : "timeout"}`, async () => {
        const harness = createHarness({ withLogger: true });
        harness.double.inject(
          {
            point: "stalled_body",
            status,
            headers: { location: "https://elsewhere.example.test/v1/checkout/sessions" },
            cutOff,
          },
          "always",
        );
        const { result } = await run(vi, harness, validRequest());
        expect(result).toMatchObject({
          kind: "UNKNOWN_RESULT",
          errorCode: "STRIPE_INVALID_RESPONSE",
          invocations: 1,
        });
        expect(harness.transport.calls).toBe(1);
        expect(harness.double.requests).toHaveLength(1);
        const timeouts = harness.logLines.filter((line) =>
          line.includes('"reliability.timeout.occurred"'),
        );
        expect(timeouts).toHaveLength(cutOff ? 0 : 1);
      });
    }
  }
});

describe("PR-L1-3a createCheckoutSession invalid success responses", () => {
  const malformed: [string, (body: Record<string, unknown>) => Record<string, unknown>][] = [
    ["id without cs_ prefix", (b) => ({ ...b, id: "xx_test_1" })],
    ["id missing", ({ id: _id, ...rest }) => rest],
    ["id of 256 characters", (b) => ({ ...b, id: `cs_test_${"a".repeat(248)}` })],
    ["http url", (b) => ({ ...b, url: "http://checkout.stripe.com/c/pay/x" })],
    ["url missing", ({ url: _url, ...rest }) => rest],
    ["expires_at missing", ({ expires_at: _e, ...rest }) => rest],
    ["expires_at not an integer", (b) => ({ ...b, expires_at: 1.5 })],
    ["created missing", ({ created: _c, ...rest }) => rest],
    ["created not a number", (b) => ({ ...b, created: "1700000000" })],
    ["amount_total not an integer", (b) => ({ ...b, amount_total: 1.5 })],
    ["amount_total missing", ({ amount_total: _a, ...rest }) => rest],
    ["currency not three letters", (b) => ({ ...b, currency: "jp" })],
    ["livemode missing", ({ livemode: _l, ...rest }) => rest],
    ["url without slashes", (b) => ({ ...b, url: "https:checkout.stripe.com/c/pay/x" })],
    ["url with a leading space", (b) => ({ ...b, url: " https://checkout.stripe.com/c/pay/x" })],
    ["url with a trailing space", (b) => ({ ...b, url: "https://checkout.stripe.com/c/pay/x " })],
    [
      "url with an empty authority",
      (b) => ({ ...b, url: "https:///@checkout.stripe.com/c/pay/x" }),
    ],
    ["url with a backslash", (b) => ({ ...b, url: "https://checkout.stripe.com\\c\\pay" })],
  ];
  for (const [name, mutate] of malformed) {
    it(`TC-REL-GEN-008-002 a 200 with ${name} is UNKNOWN_RESULT (STRIPE_INVALID_RESPONSE) and is not retried`, async () => {
      const harness = createHarness();
      harness.double.inject({ point: "malformed_success", mutate }, "always");
      const { result } = await run(vi, harness, validRequest());
      expect(result).toMatchObject({
        kind: "UNKNOWN_RESULT",
        errorCode: "STRIPE_INVALID_RESPONSE",
        invocations: 1,
      });
      expect(harness.transport.calls).toBe(1);
    });
  }

  for (const [status, body] of [
    [400, "Bad Request"],
    [404, ""],
    [400, "{}"],
  ] as const) {
    it(`TC-REL-GEN-008-002 a ${status} whose body is not a Stripe JSON error is UNKNOWN_RESULT (STRIPE_INVALID_RESPONSE), not BLOCKED, and is not retried`, async () => {
      const harness = createHarness();
      harness.double.inject({ point: "unparseable_error", status, body }, "always");
      const { result } = await run(vi, harness, validRequest());
      expect(result).toMatchObject({
        kind: "UNKNOWN_RESULT",
        errorCode: "STRIPE_INVALID_RESPONSE",
        invocations: 1,
      });
      expect(harness.transport.calls).toBe(1);
    });
  }

  it("TC-REL-GEN-008-002 a 400 whose error is a string (an OAuth-shaped body) is UNKNOWN_RESULT (STRIPE_INVALID_RESPONSE), not BLOCKED, and is not retried", async () => {
    const harness = createHarness();
    harness.double.inject(
      {
        point: "unparseable_error",
        status: 400,
        body: JSON.stringify({ error: "invalid_request_error" }),
        headers: { "content-type": "application/json" },
      },
      "always",
    );
    const { result } = await run(vi, harness, validRequest());
    expect(result).toMatchObject({
      kind: "UNKNOWN_RESULT",
      errorCode: "STRIPE_INVALID_RESPONSE",
      invocations: 1,
    });
    expect(harness.transport.calls).toBe(1);
  });

  it('TC-REL-GEN-008-002 a 200 whose body is {"error":true} (the SDK fails with a plain TypeError) is UNKNOWN_RESULT (STRIPE_INVALID_RESPONSE) and is not retried', async () => {
    const harness = createHarness();
    harness.double.inject(
      {
        point: "unparseable_error",
        status: 200,
        body: '{"error":true}',
        headers: { "content-type": "application/json" },
      },
      "always",
    );
    const { result } = await run(vi, harness, validRequest());
    expect(result).toMatchObject({
      kind: "UNKNOWN_RESULT",
      errorCode: "STRIPE_INVALID_RESPONSE",
      invocations: 1,
    });
    expect(harness.transport.calls).toBe(1);
  });

  for (const [name, error] of [
    [
      "an idempotency_key_in_use error",
      { type: "idempotency_error", code: "idempotency_key_in_use" },
    ],
    ["an invalid_request_error", { type: "invalid_request_error" }],
  ] as const) {
    it(`TC-REL-GEN-008-002 a 200 whose body is ${name} is UNKNOWN_RESULT (STRIPE_INVALID_RESPONSE) on the first invocation, neither retried nor BLOCKED`, async () => {
      const harness = createHarness();
      harness.double.inject(
        {
          point: "unparseable_error",
          status: 200,
          body: JSON.stringify({ error: { ...error, message: "Synthetic error" } }),
          headers: { "content-type": "application/json" },
        },
        "always",
      );
      const { result } = await run(vi, harness, validRequest());
      expect(result).toMatchObject({
        kind: "UNKNOWN_RESULT",
        errorCode: "STRIPE_INVALID_RESPONSE",
        invocations: 1,
      });
      expect(harness.transport.calls).toBe(1);
    });
  }

  for (const body of ["true", "1", '"cs_test_text"', "null"]) {
    it(`TC-REL-GEN-008-002 a 200 whose JSON body is the scalar ${body} is UNKNOWN_RESULT (STRIPE_INVALID_RESPONSE) on the first invocation and never leaves an unhandled rejection`, async () => {
      const rejections: unknown[] = [];
      const onRejection = (reason: unknown) => rejections.push(reason);
      process.on("unhandledRejection", onRejection);
      try {
        const harness = createHarness();
        harness.double.inject(
          {
            point: "unparseable_error",
            status: 200,
            body,
            headers: { "content-type": "application/json" },
          },
          "always",
        );
        const { result } = await run(vi, harness, validRequest());
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(result).toMatchObject({
          kind: "UNKNOWN_RESULT",
          errorCode: "STRIPE_INVALID_RESPONSE",
          invocations: 1,
        });
        expect(harness.transport.calls).toBe(1);
        expect(rejections).toEqual([]);
      } finally {
        process.off("unhandledRejection", onRejection);
      }
    });
  }

  it("TC-REL-GEN-008-002 a 503 whose JSON body is a scalar keeps its status classification (UNKNOWN_RESULT, STRIPE_SERVER_ERROR) without an unhandled rejection", async () => {
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onRejection);
    try {
      const harness = createHarness();
      harness.double.inject(
        {
          point: "unparseable_error",
          status: 503,
          body: "true",
          headers: { "content-type": "application/json" },
        },
        "always",
      );
      const { result } = await run(vi, harness, validRequest());
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(result).toMatchObject({
        kind: "UNKNOWN_RESULT",
        errorCode: "STRIPE_SERVER_ERROR",
        invocations: 5,
      });
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });

  it("TC-REL-GEN-008-002 a 200 whose body is fully received but is not valid JSON is UNKNOWN_RESULT (STRIPE_INVALID_RESPONSE) and is not retried", async () => {
    const harness = createHarness();
    harness.double.inject(
      {
        point: "unparseable_error",
        status: 200,
        body: '{"id":"cs_test_truncated',
        headers: { "content-type": "application/json" },
      },
      "always",
    );
    const { result } = await run(vi, harness, validRequest());
    expect(result).toMatchObject({
      kind: "UNKNOWN_RESULT",
      errorCode: "STRIPE_INVALID_RESPONSE",
      invocations: 1,
    });
    expect(harness.transport.calls).toBe(1);
  });

  it("TC-REL-GEN-008-002 a live-mode Session on a test-mode creator is UNKNOWN_RESULT (STRIPE_MODE_MISMATCH)", async () => {
    const harness = createHarness();
    harness.double.inject(
      { point: "malformed_success", mutate: (b) => ({ ...b, livemode: true }) },
      "always",
    );
    const { result } = await run(vi, harness, validRequest());
    expect(result).toMatchObject({
      kind: "UNKNOWN_RESULT",
      errorCode: "STRIPE_MODE_MISMATCH",
      invocations: 1,
    });
  });

  it("TC-REL-GEN-008-002 a test-mode Session on a live-mode creator is UNKNOWN_RESULT (STRIPE_MODE_MISMATCH)", async () => {
    const harness = createHarness({ expectedMode: "live" });
    const { result } = await run(vi, harness, validRequest());
    expect(result).toMatchObject({
      kind: "UNKNOWN_RESULT",
      errorCode: "STRIPE_MODE_MISMATCH",
      invocations: 1,
    });
  });
});

describe("PR-L1-3a createCheckoutSession has exactly one retry layer", () => {
  for (const [name, fault, errorCode] of [
    [
      "500",
      { point: "status_5xx", status: 500, headers: { "stripe-should-retry": "true" } },
      "STRIPE_SERVER_ERROR",
    ],
    [
      "409",
      { point: "status_409_in_use", headers: { "stripe-should-retry": "true" } },
      "STRIPE_IDEMPOTENCY_IN_USE",
    ],
  ] as const) {
    it(`TC-REL-RTY-006-001 ${name} with Stripe-Should-Retry: true causes no SDK-internal retry: transport calls = invocations = provider_call logs`, async () => {
      const harness = createHarness({ withLogger: true });
      harness.double.inject(fault, "always");
      const { result } = await run(vi, harness, validRequest());
      expect(result).toMatchObject({ kind: "UNKNOWN_RESULT", errorCode, invocations: 5 });
      const calls = harness.logLines
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((line) => line.event_name === "payment.checkout.provider_call");
      expect(harness.transport.calls).toBe(result.invocations);
      expect(harness.double.requests).toHaveLength(result.invocations);
      expect(calls).toHaveLength(result.invocations);
      expect(calls.map((c) => c.attempt_number)).toEqual([1, 2, 3, 4, 5]);
    });
  }

  for (const code of ["ECONNRESET", "EPIPE"] as const) {
    it(`TC-REL-RTY-006-001 a ${code} transport error causes no SDK-internal re-send: transport calls = invocations = provider_call logs`, async () => {
      const harness = createHarness({
        withLogger: true,
        rejectAfterRecord: () => Object.assign(new Error("socket hang up"), { code }),
      });
      const { result } = await run(vi, harness, validRequest());
      expect(result).toMatchObject({
        kind: "UNKNOWN_RESULT",
        errorCode: "STRIPE_CONNECTION_ERROR",
      });
      const calls = harness.logLines
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((line) => line.event_name === "payment.checkout.provider_call");
      expect(harness.transport.calls).toBe(result.invocations);
      expect(harness.double.requests).toHaveLength(result.invocations);
      expect(calls).toHaveLength(result.invocations);
      expect(new Set(harness.double.requests.map((r) => r.idempotencyKey))).toEqual(
        new Set([IDEMPOTENCY_KEY]),
      );
    });
  }
});

describe("PR-L1-3a createCheckoutSession error responses that arrive at the deadline", () => {
  /** The injected clock jumps by the whole invocation deadline just before the (already produced) response. */
  const atDeadline = async (fault: FaultSpec) => {
    vi.useRealTimers();
    let clock = 0;
    const requestedSleeps: number[] = [];
    const harness = createHarness({
      now: () => clock,
      beforeTransport: (index) => {
        if (index === 0) clock += 10000;
      },
      // The harness `sleeps` array only records its own default sleep, so record the injected one here.
      sleep: async (ms) => {
        requestedSleeps.push(ms);
        clock += ms;
      },
    });
    harness.double.inject(fault, "always");
    const result = await harness.creator.createCheckoutSession(validRequest());
    return { harness, result, requestedSleeps };
  };

  it("TC-REL-TMO-003-003 a 400 invalid_request_error that arrives exactly at the deadline is BLOCKED (STRIPE_REQUEST_REJECTED) and is not retried", async () => {
    const { harness, result, requestedSleeps } = await atDeadline({
      point: "error_response",
      status: 400,
      type: "invalid_request_error",
    });
    expect(result).toMatchObject({
      kind: "BLOCKED",
      errorCode: "STRIPE_REQUEST_REJECTED",
      invocations: 1,
    });
    expect(harness.transport.calls).toBe(1);
    expect(harness.double.requests).toHaveLength(1);
    expect(requestedSleeps).toEqual([]);
    expect(harness.double.sessionsCreated).toBe(0);
  });

  it("TC-REL-TMO-003-003 a 400 idempotency_error that arrives exactly at the deadline is UNKNOWN_RESULT (STRIPE_IDEMPOTENCY_MISMATCH) and is not retried", async () => {
    const { harness, result } = await atDeadline({
      point: "error_response",
      status: 400,
      type: "idempotency_error",
    });
    expect(result).toMatchObject({
      kind: "UNKNOWN_RESULT",
      errorCode: "STRIPE_IDEMPOTENCY_MISMATCH",
      invocations: 1,
    });
    expect(harness.transport.calls).toBe(1);
    expect(harness.double.requests).toHaveLength(1);
    expect(harness.double.sessionsCreated).toBe(0);
  });

  for (const [name, fault] of [
    [
      "a 200 whose body is not valid JSON",
      {
        point: "unparseable_error",
        status: 200,
        body: '{"id":"cs_test_truncated',
        headers: { "content-type": "application/json" },
      },
    ],
    [
      'a 200 whose body is {"error":true}',
      {
        point: "unparseable_error",
        status: 200,
        body: '{"error":true}',
        headers: { "content-type": "application/json" },
      },
    ],
    [
      "a 200 Session that fails validation",
      {
        point: "malformed_success",
        mutate: (b: Record<string, unknown>) => ({ ...b, status: "expired" }),
      },
    ],
  ] as const) {
    it(`TC-REL-TMO-003-003 ${name} that arrives at the deadline is UNKNOWN_RESULT (STRIPE_INVALID_RESPONSE), is not retried and logs reliability.timeout.occurred`, async () => {
      let offset = 0;
      const harness = createHarness({
        withLogger: true,
        now: () => Date.now() + offset,
        // The response is complete only once the invocation's ten second deadline has passed.
        beforeTransport: () => {
          offset += 10_000;
        },
      });
      harness.double.inject(fault as FaultSpec, "always");
      const { result } = await run(vi, harness, validRequest());
      expect(result).toMatchObject({
        kind: "UNKNOWN_RESULT",
        errorCode: "STRIPE_INVALID_RESPONSE",
        invocations: 1,
      });
      expect(harness.transport.calls).toBe(1);
      const timeouts = harness.logLines.filter((line) =>
        line.includes('"reliability.timeout.occurred"'),
      );
      expect(timeouts).toHaveLength(1);
    });
  }

  for (const [status, headers, kind, errorCode, invocations] of [
    [429, { "retry-after": "40" }, "TEMPORARY_FAILURE", "STRIPE_RATE_LIMITED", 1],
    [503, {}, "UNKNOWN_RESULT", "STRIPE_SERVER_ERROR", 3],
  ] as const) {
    it(`TC-REL-TMO-003-003 a ${status} whose body stalls past the deadline keeps its status classification (${errorCode}) and still logs reliability.timeout.occurred for each invocation`, async () => {
      const harness = createHarness({ withLogger: true });
      harness.double.inject({ point: "stalled_body", status, headers }, "always");
      const { result } = await run(vi, harness, validRequest());
      expect(result).toMatchObject({ kind, errorCode, invocations });
      const timeouts = harness.logLines.filter((line) =>
        line.includes('"reliability.timeout.occurred"'),
      );
      expect(timeouts).toHaveLength(invocations);
    });
  }

  it("TC-REL-TMO-003-003 a request that gets no response at all is still UNKNOWN_RESULT (STRIPE_TIMEOUT) on every invocation", async () => {
    const harness = createHarness();
    harness.double.inject({ point: "stall_before_processing" }, "always");
    const { result } = await run(vi, harness, validRequest());
    expect(result).toMatchObject({
      kind: "UNKNOWN_RESULT",
      errorCode: "STRIPE_TIMEOUT",
      invocations: 3,
    });
    expect(harness.transport.calls).toBe(3);
  });
});

describe("PR-L1-3a createCheckoutSession classification by Stripe error type and code", () => {
  it("TC-REL-RTY-001-001 a 409 idempotency_error without code idempotency_key_in_use is UNKNOWN_RESULT (STRIPE_IDEMPOTENCY_MISMATCH) and is not retried", async () => {
    const harness = createHarness();
    harness.double.inject(
      {
        point: "error_response",
        status: 409,
        type: "idempotency_error",
        message: "Keys for idempotent requests can only be used with the same parameters",
      },
      "always",
    );
    const { result } = await run(vi, harness, validRequest());
    expect(result).toMatchObject({
      kind: "UNKNOWN_RESULT",
      errorCode: "STRIPE_IDEMPOTENCY_MISMATCH",
      invocations: 1,
    });
    expect(harness.transport.calls).toBe(1);
  });

  it("TC-REL-RTY-001-001 a 409 idempotency_error with code idempotency_key_in_use is retried with the same key, ending UNKNOWN_RESULT (STRIPE_IDEMPOTENCY_IN_USE)", async () => {
    const harness = createHarness();
    harness.double.inject(
      {
        point: "error_response",
        status: 409,
        type: "idempotency_error",
        code: "idempotency_key_in_use",
      },
      "always",
    );
    const { result } = await run(vi, harness, validRequest());
    expect(result).toMatchObject({
      kind: "UNKNOWN_RESULT",
      errorCode: "STRIPE_IDEMPOTENCY_IN_USE",
      invocations: 5,
    });
  });

  for (const [status, body] of [
    [400, '{"error":{}}'],
    [400, '{"error":{"message":"Synthetic message without a type"}}'],
    [404, '{"error":{"type":"unknown_future_error"}}'],
    [401, '{"error":{}}'],
  ] as const) {
    it(`TC-REL-RTY-001-001 a ${status} whose error object has no known Stripe type (${body}) is UNKNOWN_RESULT (STRIPE_INVALID_RESPONSE), not BLOCKED, and is not retried`, async () => {
      const harness = createHarness();
      harness.double.inject(
        {
          point: "unparseable_error",
          status,
          body,
          headers: { "content-type": "application/json" },
        },
        "always",
      );
      const { result } = await run(vi, harness, validRequest());
      expect(result).toMatchObject({
        kind: "UNKNOWN_RESULT",
        errorCode: "STRIPE_INVALID_RESPONSE",
        invocations: 1,
      });
      expect(harness.transport.calls).toBe(1);
    });
  }

  it("TC-REL-RTY-001-001 a 404 with type idempotency_error is UNKNOWN_RESULT (STRIPE_IDEMPOTENCY_MISMATCH) and is not retried", async () => {
    const harness = createHarness();
    harness.double.inject(
      { point: "error_response", status: 404, type: "idempotency_error" },
      "always",
    );
    const { result } = await run(vi, harness, validRequest());
    expect(result).toMatchObject({
      kind: "UNKNOWN_RESULT",
      errorCode: "STRIPE_IDEMPOTENCY_MISMATCH",
      invocations: 1,
    });
    expect(harness.transport.calls).toBe(1);
    expect(harness.double.sessionsCreated).toBe(0);
  });
});

describe("PR-L1-3a createCheckoutSession success responses must be an open payment Checkout Session", () => {
  const cases: [string, (b: Record<string, unknown>) => Record<string, unknown>][] = [
    ["object is not checkout.session", (b) => ({ ...b, object: "payment_intent" })],
    ["object is missing", ({ object: _object, ...rest }) => rest],
    ["mode is setup", (b) => ({ ...b, mode: "setup" })],
    ["mode is missing", ({ mode: _mode, ...rest }) => rest],
    ["status is expired", (b) => ({ ...b, status: "expired" })],
    ["status is complete", (b) => ({ ...b, status: "complete" })],
    ["status is null", (b) => ({ ...b, status: null })],
    [
      "url contains a control character",
      (b) => ({ ...b, url: "https://checkout.stripe.com/c/pay/cs_test_x\u0007y" }),
    ],
    [
      "url contains a newline",
      (b) => ({ ...b, url: "https://checkout.stripe.com/c/pay/cs_test_x\ny" }),
    ],
    [
      "url contains a tab",
      (b) => ({ ...b, url: "https://checkout.stripe.com/c/pay/cs_test_x\ty" }),
    ],
  ];
  for (const [name, mutate] of cases) {
    it(`TC-REL-GEN-008-002 a 200 whose ${name} is UNKNOWN_RESULT (STRIPE_INVALID_RESPONSE) and is not retried`, async () => {
      const harness = createHarness();
      harness.double.inject({ point: "malformed_success", mutate }, "always");
      const { result } = await run(vi, harness, validRequest());
      expect(result).toMatchObject({
        kind: "UNKNOWN_RESULT",
        errorCode: "STRIPE_INVALID_RESPONSE",
        invocations: 1,
      });
      expect(harness.transport.calls).toBe(1);
      expect(harness.double.requests).toHaveLength(1);
    });
  }
});

// REL-PAY-015 item 1 and SPEC-110 section 29 step 9 make "created + 30 minutes <= expires_at" a condition of transaction B, judged on the
// Session as Stripe answered it: a created at or after expires_at is one way of not meeting it. The adapter therefore hands such a Session
// over (it no longer calls it an invalid response), so the original path refuses it as EXPIRY_MISMATCH and the reconciliation records the
// immediate Review CREATED_EXPIRY_WINDOW_MISMATCH instead of an unknown result kept until 30 minutes (PR #175 review 3).
it("TC-REL-GEN-008-002 a 200 whose id is exactly 255 characters, the limit of the repositories, is SUCCEEDED", async () => {
  const id = `cs_test_${"a".repeat(247)}`;
  const harness = createHarness();
  harness.double.inject({ point: "malformed_success", mutate: (b) => ({ ...b, id }) }, "always");
  const { result } = await run(vi, harness, validRequest());
  expect(id).toHaveLength(255);
  expect(result).toMatchObject({ kind: "SUCCEEDED", sessionId: id, invocations: 1 });
});

describe("TC-REL-PAY-015-408 createCheckoutSession hands over a Session whose created is at or after its expires_at, with the values as Stripe answered them (REL-PAY-015 item 1, SPEC-110 section 29 step 9, PR #175 review 3)", () => {
  const cases: [string, (b: Record<string, unknown>) => Record<string, unknown>][] = [
    ["expires_at equals created", (b) => ({ ...b, created: b.expires_at })],
    ["expires_at is before created", (b) => ({ ...b, created: Number(b.expires_at) + 60 })],
  ];
  for (const [name, mutate] of cases) {
    it(`TC-REL-PAY-015-408 a 200 whose ${name} is SUCCEEDED with that created and expires_at, after one invocation`, async () => {
      const harness = createHarness();
      harness.double.inject({ point: "malformed_success", mutate }, "always");
      const request = validRequest();
      const { result } = await run(vi, harness, request);
      const created = mutate({ created: 1, expires_at: request.expiresAt });
      expect(result).toMatchObject({
        kind: "SUCCEEDED",
        createdAt: created.created,
        expiresAt: request.expiresAt,
        invocations: 1,
      });
      expect(harness.transport.calls).toBe(1);
    });
  }
});
