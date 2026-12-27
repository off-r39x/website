// OBS-PAY-010 (SPEC-160 v2.10.0 section 25): a Stripe Checkout Session / Refund lookup is one payment.checkout.provider_call
// / refund.provider_call record per call (success included), never a security.fail_closed.triggered record, carrying the
// correlation of the processing that called it. A log failure never changes the lookup result (section 59 items 62, 74).
import { afterEach, describe, expect, it, vi } from "vitest";
import { withLogCorrelation } from "../../packages/observability/src/index.ts";
import { createStripeLookup } from "../../packages/providers/stripe/src/index.ts";
import {
  createStripeLogRig,
  FAIL_CLOSED_EVENT,
  refusingLogger,
  type Settled,
  type StripeLogger,
  SYNTHETIC_API_KEY,
  SYNTHETIC_EXECUTION_ID,
  SYNTHETIC_REQUEST_ID,
  settle,
} from "../harness/providers/stripe-log-rig.ts";

type Method = "checkout" | "refund";
const EVENT = {
  checkout: "payment.checkout.provider_call",
  refund: "refund.provider_call",
} as const;
const ID = { checkout: "cs_synthetic", refund: "re_synthetic" } as const;
const TIMEOUT_EVENT = "reliability.timeout.occurred";
const MESSAGE = "Synthetic provider error";

const errorResponse = (status: number, type: string): Response =>
  Response.json({ error: { type, message: MESSAGE } }, { status });
const ok = (method: Method, extra: Record<string, unknown> = {}): Response =>
  Response.json(
    method === "checkout"
      ? { id: ID.checkout, status: "complete", payment_status: "paid", ...extra }
      : { id: ID.refund, status: "succeeded", ...extra },
  );

interface Scenario {
  readonly name: string;
  /** `setClock` moves the monotonic clock the late-success case reads (performance.now). */
  readonly transport: (method: Method, setClock: (value: number) => void) => typeof fetch;
  readonly only?: Method;
  readonly fakeTimers?: true;
  readonly lateClock?: true;
  /** The monotonic clock throws on its 2nd read (the start of request()), so a non-Stripe, non-deadline error reaches the catch. */
  readonly unexpected?: true;
  /**
   * The 10 second system deadline (SPEC-150 section 9) was exceeded, so reliability.timeout.occurred follows the
   * provider_call (SPEC-160 section 22). Decided by the deadline only, never by the error_code.
   */
  readonly timedOut?: true;
  readonly expectedTransportCalls?: number;
  readonly expected: {
    readonly kind: "FOUND" | "BLOCKED" | "TEMPORARY_FAILURE";
    readonly level: "INFO" | "WARN" | "ERROR";
    readonly result: "SUCCESS" | "FAILED";
    readonly failure_class: "SUCCESS" | "TEMPORARY_FAILURE" | "PERMANENT_FAILURE" | null;
    readonly error_code?: string;
  };
}
const temp = (error_code: string) =>
  ({
    kind: "TEMPORARY_FAILURE",
    level: "WARN",
    result: "FAILED",
    failure_class: "TEMPORARY_FAILURE",
    error_code,
  }) as const;
const blocked = (error_code: string) =>
  ({
    kind: "BLOCKED",
    level: "WARN",
    result: "FAILED",
    failure_class: "PERMANENT_FAILURE",
    error_code,
  }) as const;
const SCENARIOS: readonly Scenario[] = [
  {
    name: "success",
    transport: (method) => async () => ok(method),
    expected: { kind: "FOUND", level: "INFO", result: "SUCCESS", failure_class: "SUCCESS" },
  },
  {
    name: "other id in the body",
    transport: (method) => async () =>
      method === "checkout"
        ? Response.json({ id: "cs_other", status: "complete", payment_status: "paid" })
        : Response.json({ id: "re_other", status: "succeeded" }),
    expected: temp("STRIPE_INVALID_RESPONSE"),
  },
  {
    name: "unknown status",
    transport: (method) => async () => ok(method, { status: "synthetic_unknown" }),
    expected: temp("STRIPE_INVALID_RESPONSE"),
  },
  {
    name: "unknown payment_status",
    only: "checkout",
    transport: () => async () => ok("checkout", { payment_status: "synthetic_unknown" }),
    expected: temp("STRIPE_INVALID_RESPONSE"),
  },
  {
    name: "status 404",
    transport: () => async () => errorResponse(404, "invalid_request_error"),
    expected: blocked("STRIPE_REQUEST_REJECTED"),
  },
  {
    name: "status 401",
    transport: () => async () => errorResponse(401, "authentication_error"),
    expected: blocked("STRIPE_AUTHENTICATION_FAILED"),
  },
  {
    name: "status 403",
    transport: () => async () => errorResponse(403, "invalid_request_error"),
    expected: blocked("STRIPE_AUTHENTICATION_FAILED"),
  },
  {
    name: "status 429",
    transport: () => async () => errorResponse(429, "rate_limit_error"),
    expected: temp("STRIPE_RATE_LIMITED"),
  },
  {
    name: "status 503",
    transport: () => async () => errorResponse(503, "api_error"),
    expected: temp("STRIPE_SERVER_ERROR"),
  },
  {
    name: "status 408",
    transport: () => async () => errorResponse(408, "api_error"),
    expected: temp("STRIPE_REQUEST_TIMEOUT"),
  },
  {
    name: "status 409",
    transport: () => async () => errorResponse(409, "idempotency_error"),
    expected: temp("STRIPE_IDEMPOTENCY_IN_USE"),
  },
  {
    name: "connection error",
    transport: () => async () => {
      throw new TypeError("fetch failed");
    },
    expected: temp("STRIPE_CONNECTION_ERROR"),
  },
  {
    // A received 200 whose body is not JSON is an invalid response, not a connection failure (review F-6).
    name: "invalid JSON body",
    transport: () => async () =>
      new Response("synthetic-not-json", {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    expected: temp("STRIPE_INVALID_RESPONSE"),
  },
  {
    name: "deadline",
    fakeTimers: true,
    timedOut: true,
    transport: () => () => new Promise<Response>(() => {}),
    expected: temp("STRIPE_TIMEOUT"),
  },
  {
    name: "late success",
    lateClock: true,
    timedOut: true,
    transport: (method, setClock) => async () => {
      setClock(10_001);
      return ok(method);
    },
    expected: temp("STRIPE_TIMEOUT"),
  },
  {
    // A failure that settles after the deadline keeps its own class and error_code, and the deadline is still
    // recorded (review F-7; same as the create path's timedOut).
    name: "late failure",
    lateClock: true,
    timedOut: true,
    transport: (_method, setClock) => async () => {
      setClock(10_001);
      return errorResponse(503, "api_error");
    },
    expected: temp("STRIPE_SERVER_ERROR"),
  },
  {
    name: "late rejection",
    lateClock: true,
    timedOut: true,
    transport: (_method, setClock) => async () => {
      setClock(10_001);
      return errorResponse(404, "invalid_request_error");
    },
    expected: blocked("STRIPE_REQUEST_REJECTED"),
  },
  {
    // An ETIMEDOUT before the 10 second deadline is a temporary lookup failure (SPEC-150 section 9) but not the
    // system-side deadline: no reliability.timeout.occurred (SPEC-160 section 22; PR #149 review F-8).
    name: "SDK timeout before the deadline",
    lateClock: true,
    transport: (_method, setClock) => async () => {
      setClock(9_999);
      throw Object.assign(new Error("synthetic"), { code: "ETIMEDOUT" });
    },
    expected: temp("STRIPE_TIMEOUT"),
  },
  {
    // The SDK's own timeout is the same 10 seconds; settling at the deadline is the deadline.
    name: "SDK timeout at the deadline",
    lateClock: true,
    timedOut: true,
    transport: (_method, setClock) => async () => {
      setClock(10_000);
      throw Object.assign(new Error("synthetic"), { code: "ETIMEDOUT" });
    },
    expected: temp("STRIPE_TIMEOUT"),
  },
  {
    name: "unexpected exception",
    unexpected: true,
    transport: () => async () => ok("checkout"),
    expectedTransportCalls: 0,
    expected: {
      kind: "TEMPORARY_FAILURE",
      level: "ERROR",
      result: "FAILED",
      failure_class: null,
      error_code: "UNEXPECTED_INTERNAL_ERROR",
    },
  },
];
const applicable = (method: Method) =>
  SCENARIOS.filter((scenario) => scenario.only === undefined || scenario.only === method);

interface Outcome {
  readonly settled: Settled<unknown>;
  readonly transportCalls: number;
}
async function execute(
  scenario: Scenario,
  method: Method,
  logger: StripeLogger | undefined,
  wrap: <T>(run: () => Promise<T>) => Promise<T> = (run) => run(),
  id: string = ID[method],
): Promise<Outcome> {
  let clock = 0;
  let reads = 0;
  const spy = scenario.lateClock
    ? vi.spyOn(performance, "now").mockImplementation(() => clock)
    : scenario.unexpected
      ? vi.spyOn(performance, "now").mockImplementation(() => {
          reads += 1;
          if (reads === 2) throw new Error("synthetic clock failure");
          return 0;
        })
      : undefined;
  if (scenario.fakeTimers) vi.useFakeTimers();
  try {
    const transport = vi.fn(
      scenario.transport(method, (value) => {
        clock = value;
      }),
    );
    const lookup = createStripeLookup(SYNTHETIC_API_KEY, logger, transport);
    const pending = settle(() => wrap(() => lookup[method](id)));
    if (scenario.fakeTimers) await vi.advanceTimersByTimeAsync(10_001);
    return { settled: await pending, transportCalls: transport.mock.calls.length };
  } finally {
    vi.useRealTimers();
    spy?.mockRestore();
  }
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const expectedValue = (scenario: Scenario, method: Method) =>
  scenario.expected.kind === "FOUND"
    ? method === "checkout"
      ? { kind: "FOUND", id: ID.checkout, status: "complete", paymentStatus: "paid", url: null }
      : { kind: "FOUND", id: ID.refund, status: "succeeded" }
    : { kind: scenario.expected.kind };

const ABSENT = [
  "error_code",
  "control_category",
  "target_type",
  "target_ref",
  "provider_object_ref",
  "business_cause_ref",
  "attempt_number",
] as const;

async function checkScenario(method: Method, scenario: Scenario): Promise<void> {
  const rig = createStripeLogRig({
    service: "RECONCILIATION_WORKER",
    actor_type: "SCHEDULED_RECONCILIATION",
  });
  const outcome = await execute(scenario, method, rig.logger);
  const label = `${method} / ${scenario.name}`;
  // The lookup answers as before, and calls the transport once (no retry).
  expect(outcome.settled, label).toEqual({ value: expectedValue(scenario, method) });
  expect(outcome.transportCalls, label).toBe(scenario.expectedTransportCalls ?? 1);
  // Exactly one provider_call per call; never the fail-closed event.
  expect(rig.of(FAIL_CLOSED_EVENT), label).toEqual([]);
  expect(rig.violations, label).toEqual([]);
  const calls = rig.of(EVENT[method]);
  expect(calls, label).toHaveLength(1);
  const record = calls[0] ?? {};
  const { error_code, ...rest } = scenario.expected;
  expect(record, label).toMatchObject({
    event_name: EVENT[method],
    level: rest.level,
    result: rest.result,
    failure_class: rest.failure_class,
    provider: "STRIPE",
    is_retry: false,
    ...(error_code ? { error_code } : {}),
  });
  const duration = record.duration_ms;
  expect(Number.isInteger(duration) && (duration as number) >= 0, label).toBe(true);
  for (const key of ABSENT) {
    if (key === "error_code" && error_code) continue;
    expect(record, `${label}: ${key}`).not.toHaveProperty(key);
  }
  // Only an exceeded deadline adds the timeout event, after the provider_call, with the same duration.
  const timeouts = rig.of(TIMEOUT_EVENT);
  if (scenario.timedOut) {
    expect(timeouts, label).toHaveLength(1);
    expect(timeouts[0], label).toMatchObject({
      level: "WARN",
      result: "FAILED",
      failure_class: "TEMPORARY_FAILURE",
      provider: "STRIPE",
      is_retry: false,
      duration_ms: duration,
    });
    expect(
      rig.records.map((r) => r.event_name),
      label,
    ).toEqual([EVENT[method], TIMEOUT_EVENT]);
  } else {
    expect(timeouts, label).toEqual([]);
    expect(rig.records, label).toHaveLength(1);
  }
  // No secret, provider message or transport error text reaches a log.
  for (const line of rig.lines) {
    expect(line, label).not.toContain(SYNTHETIC_API_KEY);
    expect(line, label).not.toContain(MESSAGE);
    expect(line, label).not.toContain("fetch failed");
  }
}

describe("Stripe lookup provider_call records (OBS-PAY-010)", () => {
  it("TC-OBS-PAY-010-001 records a Checkout Session lookup once per call as payment.checkout.provider_call [OBS-PAY-010]", async () => {
    for (const scenario of applicable("checkout")) await checkScenario("checkout", scenario);
    // An id that is not a Checkout Session id never reaches Stripe: no call, no record.
    const rig = createStripeLogRig();
    const blockedScenario = SCENARIOS[0] as Scenario;
    const outcome = await execute(
      blockedScenario,
      "checkout",
      rig.logger,
      undefined,
      "../../emails",
    );
    expect(outcome.settled).toEqual({ value: { kind: "BLOCKED" } });
    expect(outcome.transportCalls).toBe(0);
    expect(rig.calls).toBe(0);
  });

  it("TC-OBS-PAY-010-002 records a Refund lookup once per call as refund.provider_call [OBS-PAY-010]", async () => {
    for (const scenario of applicable("refund")) await checkScenario("refund", scenario);
    const rig = createStripeLogRig();
    const outcome = await execute(
      SCENARIOS[0] as Scenario,
      "refund",
      rig.logger,
      undefined,
      "../x",
    );
    expect(outcome.settled).toEqual({ value: { kind: "BLOCKED" } });
    expect(outcome.transportCalls).toBe(0);
    expect(rig.calls).toBe(0);
    // A Checkout Session lookup and a Refund lookup never use each other's event name.
    const both = createStripeLogRig();
    await execute(SCENARIOS[0] as Scenario, "checkout", both.logger);
    await execute(SCENARIOS[0] as Scenario, "refund", both.logger);
    expect(both.records.map((r) => r.event_name)).toEqual([EVENT.checkout, EVENT.refund]);
  });

  it("TC-OBS-PAY-010-003 takes request_id and the Operation with its execution from the calling correlation [OBS-PAY-010] [OBS-GEN-002]", async () => {
    const success = SCENARIOS[0] as Scenario;
    const failure = SCENARIOS.find((s) => s.name === "status 503") as Scenario;
    const deadline = SCENARIOS.find((s) => s.name === "deadline") as Scenario;
    const operation = {
      operation_id: "RECON.CHECKOUT.UNKNOWN",
      operation_execution_id: SYNTHETIC_EXECUTION_ID,
    };
    const inCorrelation =
      (provider: () => Record<string, string | undefined>) =>
      <T>(run: () => Promise<T>) =>
        withLogCorrelation(provider, run);
    const ids = ["operation_id", "operation_execution_id", "request_id"] as const;

    // (a) a reconciliation item: the Operation and its execution, no request_id.
    for (const scenario of [success, failure, deadline]) {
      for (const method of ["checkout", "refund"] as const) {
        const rig = createStripeLogRig({
          service: "RECONCILIATION_WORKER",
          actor_type: "SCHEDULED_RECONCILIATION",
        });
        await execute(
          scenario,
          method,
          rig.logger,
          inCorrelation(() => operation),
        );
        const records = [...rig.of(EVENT[method]), ...rig.of(TIMEOUT_EVENT)];
        expect(records.length, scenario.name).toBe(scenario === deadline ? 2 : 1);
        for (const record of records) {
          expect(record).toMatchObject(operation);
          expect(record).not.toHaveProperty("request_id");
        }
        expect(rig.violations).toEqual([]);
      }
    }
    // (b) an HTTP request's correlation: all three IDs.
    const full = createStripeLogRig();
    await execute(
      success,
      "checkout",
      full.logger,
      inCorrelation(() => ({
        request_id: SYNTHETIC_REQUEST_ID,
        operation_id: "API-WHK-001",
        operation_execution_id: SYNTHETIC_EXECUTION_ID,
      })),
    );
    expect(full.of(EVENT.checkout)).toHaveLength(1);
    expect(full.of(EVENT.checkout)[0]).toMatchObject({
      request_id: SYNTHETIC_REQUEST_ID,
      operation_id: "API-WHK-001",
      operation_execution_id: SYNTHETIC_EXECUTION_ID,
    });
    // (c) outside every correlation: the record is written without the three IDs.
    const outside = createStripeLogRig();
    await execute(success, "refund", outside.logger);
    expect(outside.of(EVENT.refund)).toHaveLength(1);
    for (const key of ids) expect(outside.of(EVENT.refund)[0]).not.toHaveProperty(key);
    // (d) a correlation provider that throws: the same, and the lookup answer is unchanged.
    const broken = createStripeLogRig();
    const outcome = await execute(
      failure,
      "checkout",
      broken.logger,
      inCorrelation(() => {
        throw new Error("synthetic provider failure");
      }),
    );
    expect(outcome.settled).toEqual({ value: { kind: "TEMPORARY_FAILURE" } });
    expect(broken.of(EVENT.checkout)).toHaveLength(1);
    for (const key of ids) expect(broken.of(EVENT.checkout)[0]).not.toHaveProperty(key);
    expect(broken.violations).toEqual([]);
  });

  it("TC-OBS-PAY-010-004 never changes the lookup answer when the logger fails [OBS-GEN-003] [OBS-PAY-010]", async () => {
    const names = ["success", "other id in the body", "status 404", "status 503", "deadline"];
    for (const method of ["checkout", "refund"] as const) {
      for (const name of names) {
        const scenario = SCENARIOS.find((s) => s.name === name) as Scenario;
        const baseline = await execute(scenario, method, undefined);
        expect(baseline.settled, `${method} / ${name}`).toEqual({
          value: expectedValue(scenario, method),
        });
        const loggers: [string, StripeLogger][] = [
          ["throwAlways", createStripeLogRig({ throwAlways: true }).logger],
          ["Invalid log record", refusingLogger],
        ];
        for (const [kind, logger] of loggers) {
          const outcome = await execute(scenario, method, logger);
          expect(outcome.settled, `${method} / ${name} / ${kind}`).toEqual(baseline.settled);
          expect(outcome.transportCalls, `${method} / ${name} / ${kind}`).toBe(
            baseline.transportCalls,
          );
        }
      }
    }
  });
});
