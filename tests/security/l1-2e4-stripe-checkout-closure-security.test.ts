// PR-L1-2e-4 C1 (TC-OBS-PAY-002-201, G5 security): nothing a secret, an identifier of the Provider or a Provider text reaches a log, a
// result or an error from the Checkout Session closure (SPEC-160 OBS-PAY-001 / OBS-PAY-002 / OBS-PAY-010 / SPEC-160 §11, SPEC-140
// SEC-PAY-009 and the rule that a response or an exception shows no internal information). The closure is the production one on the
// Stripe closure double (tests/harness/providers/stripe-closure-double.ts); every decision of the plan's table A (A0..A9) and every
// kind of answer of table B (B1..B17) is run, and every log line, every result and every thrown text is searched for the Stripe Secret,
// the raw Idempotency-Key, the Session ID, the Provider's message, the body of an answer and the text of a connection error.
// Authorization is also checked at the Provider side: it is the key as a Bearer token and nothing else is stored by the double.
// Written before the adapter exists: every case fails until PR-L1-2e-4 C2. Synthetic data only.
//
// PR-L1-2e-4 C5 (plan F-3): the script set also holds B16 (the expire is not sent: the deadline is reached before the request leaves),
// B17 (1) (an exception of the clock after the expire reached the Provider), B17 (2) (an exception that is not a Stripe error before
// any answer; the SDK client is replaced in that case only, see `sdkOverride`), B6a (a 409 idempotency_error that is not "in use") and
// B2-late (a 2xx of a wrong shape that is processed after the deadline). The same non-output holds in each of them, and a message of
// the replaced SDK client (a synthetic text) is searched for as well.
import type { PaymentLookup } from "@off-r39x/application";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withLogCorrelation } from "../../packages/observability/src/index.ts";
import { createStripeCheckoutCloser } from "../../packages/providers/stripe/src/index.ts";
import type { ClosureFault, SessionState } from "../harness/providers/stripe-closure-double.ts";
import { createStripeClosureDouble } from "../harness/providers/stripe-closure-double.ts";
import {
  ATTEMPT_REF,
  clockJumpingWhen,
  clockThrowingWhen,
  closeRequest,
  closerOn,
  drive,
  EXPIRE_KEY_PREFIX,
  FAKE_TIMERS,
  SECRET,
  SESSION_ID,
  scriptedClock,
} from "../harness/providers/stripe-closure-support.ts";
import {
  createStripeLogRig,
  FAIL_CLOSED_EVENT,
  SYNTHETIC_EXECUTION_ID,
  SYNTHETIC_REQUEST_ID,
} from "../harness/providers/stripe-log-rig.ts";

// The SDK client of the Provider package is the real one unless a case sets `sdkOverride.current` (B17 (2): an error that is not a
// Stripe error, which no transport can raise because the SDK wraps a transport's error). Test only; production code gets no seam.
const sdkOverride = vi.hoisted(() => ({
  current: undefined as ((...args: unknown[]) => unknown) | undefined,
}));
vi.mock("../../packages/providers/stripe/src/client.ts", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../packages/providers/stripe/src/client.ts")>();
  return {
    ...actual,
    client: (...args: Parameters<typeof actual.client>) =>
      sdkOverride.current ? sdkOverride.current(...args) : actual.client(...args),
  };
});

beforeEach(() => {
  vi.useFakeTimers(FAKE_TIMERS);
});
afterEach(() => {
  vi.useRealTimers();
  sdkOverride.current = undefined;
});

const LIVE_SECRET = ["sk", "live", "synthetic"].join("_");
const MESSAGE = "Synthetic provider message";
/** What must never appear in a log line, a result or an exception text. */
const FORBIDDEN = [
  SECRET,
  LIVE_SECRET,
  EXPIRE_KEY_PREFIX,
  SESSION_ID,
  MESSAGE,
  "checkout.session",
  "<html>",
  "fetch failed",
  "ECONNREFUSED",
  "ECONNRESET",
  "Bearer",
  "Authorization",
  "https://checkout.stripe.com",
];

const err = (status: number, type?: string, code?: string): ClosureFault => ({
  kind: "stripe_error",
  status,
  ...(type === undefined ? {} : { type }),
  ...(code === undefined ? {} : { code }),
  message: MESSAGE,
});
const FIRST: [string, ClosureFault | SessionState][] = [
  ["an open Session", { status: "open", paymentStatus: "unpaid" }],
  ["a paid Session", { status: "complete", paymentStatus: "paid" }],
  ["a closed Session", { status: "expired", paymentStatus: "unpaid" }],
  ["a complete, unpaid Session", { status: "complete", paymentStatus: "unpaid" }],
  ["an expired, paid Session", { status: "expired", paymentStatus: "paid" }],
  ["a Session without a status", { status: null, paymentStatus: "unpaid" }],
  ["a 500 of the first lookup", err(500, "api_error")],
  ["a 401 of the first lookup", err(401, "authentication_error")],
  ["a hang of the first lookup", { kind: "hang" }],
  [
    "a bad URL of an open Session",
    {
      kind: "state",
      state: { status: "open", paymentStatus: "unpaid", url: "http://checkout.example.test/x" },
    },
  ],
];
const EXPIRE: [string, ClosureFault][] = [
  ["success", { kind: "natural" }],
  [
    "2xx of another Session",
    { kind: "malformed_success", mutate: (b) => ({ ...b, id: "cs_test_other00000000000001" }) },
  ],
  ["a JSON scalar", { kind: "json_scalar" }],
  ["a 200 that is not JSON", { kind: "raw", status: 200, body: "<html>synthetic</html>" }],
  ["a 307", { kind: "raw", status: 307, body: "", headers: { location: "/elsewhere" } }],
  ["a 500", err(500, "api_error")],
  ["a 409 in use", err(409, "idempotency_error", "idempotency_key_in_use")],
  ["a 409 with an HTML body", { kind: "raw", status: 409, body: "<html>synthetic</html>" }],
  ["a 409 of another error", err(409, "invalid_request_error")],
  [
    "a 409 idempotency error that is not in use (B6a)",
    err(409, "idempotency_error", "synthetic_other_code"),
  ],
  ["a 409 idempotency error without a code (B6a)", err(409, "idempotency_error")],
  ["a 404 idempotency error", err(404, "idempotency_error", "synthetic_other_code")],
  ["a 429", err(429, "rate_limit_error")],
  ["a 401", err(401, "authentication_error")],
  ["a 403", err(403, "invalid_request_error")],
  ["a 400 idempotency error", err(400, "idempotency_error", "idempotency_key_reused")],
  ["a 408", err(408, "api_error")],
  ["a 400 the Session is not open", err(400, "invalid_request_error")],
  ["a 404", err(404, "invalid_request_error")],
  ["a 400 without a type", err(400)],
  ["a hang", { kind: "hang" }],
  ["a late 2xx", { kind: "latency", ms: 10_001 }],
  ["a stalled 503", { kind: "stalled_body", status: 503 }],
  ["a stalled 429", { kind: "stalled_body", status: 429 }],
  ["a stalled 400", { kind: "stalled_body", status: 400 }],
  ["a refused connection", { kind: "connection_error", code: "ECONNREFUSED" }],
  ["a reset connection", { kind: "connection_error", code: "ECONNRESET" }],
  ["a lost answer", { kind: "lost", mode: "reset" }],
  ["a cut body", { kind: "stalled_body", status: 200, cutOff: true }],
];

interface RunOptions {
  /** The monotonic clock of the closure, built with the double (so that it can follow the double's events). */
  readonly now?: (double: ReturnType<typeof createStripeClosureDouble>) => () => number;
  /** A lookup that is not the production one (B17 (2): the SDK client is replaced, so the production lookup could not be used). */
  readonly lookup?: PaymentLookup;
}
async function runAll(
  secret: string,
  arrange: (double: ReturnType<typeof createStripeClosureDouble>) => void,
  request = closeRequest(),
  options: RunOptions = {},
) {
  const double = createStripeClosureDouble();
  double.addSession(SESSION_ID);
  arrange(double);
  const rig = createStripeLogRig();
  const now = options.now?.(double);
  const closer = options.lookup
    ? createStripeCheckoutCloser(secret, options.lookup, rig.logger, double.asFetch(), {
        now: now ?? (() => Date.now()),
      })
    : closerOn(double, rig.logger, { secret, ...(now ? { now } : {}) }).closer;
  let outcome: { value: unknown } | { thrown: string };
  try {
    outcome = {
      value: await withLogCorrelation(
        () => ({
          request_id: SYNTHETIC_REQUEST_ID,
          operation_id: "API-ORD-002",
          operation_execution_id: SYNTHETIC_EXECUTION_ID,
        }),
        () => drive(vi, closer.closeUnpaidCheckout(request)),
      ),
    };
  } catch (error) {
    outcome = { thrown: String(error) };
  }
  return { double, rig, outcome };
}

function expectClean(
  label: string,
  run: Awaited<ReturnType<typeof runAll>>,
  secret: string,
  extraForbidden: readonly string[] = [],
) {
  // The adapter never throws; its result is one of the three kinds and carries nothing else.
  expect("thrown" in run.outcome, `${label}: threw`).toBe(false);
  const value = "value" in run.outcome ? run.outcome.value : undefined;
  expect(["UNPAID_AND_CLOSED", "PAID", "UNRESOLVED"], label).toContain(
    (value as { kind?: string } | undefined)?.kind,
  );
  expect(Object.keys(value as object), label).toEqual(["kind"]);
  const haystacks = [...run.rig.lines, JSON.stringify(value)];
  for (const text of haystacks)
    for (const forbidden of [...FORBIDDEN, ...extraForbidden, secret])
      expect(text, `${label}: ${forbidden}`).not.toContain(forbidden);
  // A Provider call is not a Security Control (OBS-PAY-010); the schema refused nothing.
  expect(run.rig.of(FAIL_CLOSED_EVENT), label).toEqual([]);
  expect(run.rig.violations, label).toEqual([]);
  // The Provider side saw the key only as a Bearer token of the right kind and the Idempotency-Key only on the expire.
  for (const call of run.double.calls) {
    expect(call.authorization, label).toBe(secret === LIVE_SECRET ? "live" : "test");
    if (!call.expire) expect(call.idempotencyKey, label).toBeNull();
  }
}

describe("TC-OBS-PAY-002-201 the closure leaks no Secret, key, Session ID or Provider text (OBS-PAY-001, OBS-PAY-002, OBS-PAY-010, SPEC-160 §11, SEC-PAY-009)", () => {
  it.each(FIRST)("TC-OBS-PAY-002-201 decision of the first lookup: %s", async (name, first) => {
    const run = await runAll(SECRET, (double) => {
      if ("kind" in first) double.queue("GET", first);
      else double.setSession(SESSION_ID, first);
    });
    expectClean(name, run, SECRET);
  });

  it.each(EXPIRE)("TC-OBS-PAY-002-201 answer of the expire: %s", async (name, fault) => {
    const run = await runAll(SECRET, (double) => double.queue("POST", fault));
    expectClean(name, run, SECRET);
    // The target of the record is the Attempt: the only identifier of the Provider call that may be logged (a public_ref).
    const expire = run.rig.of("payment.checkout.provider_call")[1];
    expect(expire, name).toMatchObject({
      target_type: "CHECKOUT_ATTEMPT",
      target_ref: ATTEMPT_REF,
    });
  });

  it.each(EXPIRE)(
    "TC-OBS-PAY-002-201 answer of the last lookup after the expire: %s",
    async (name, fault) => {
      const run = await runAll(SECRET, (double) => {
        double.queue("POST", {
          kind: "stripe_error",
          status: 500,
          type: "api_error",
          message: MESSAGE,
        });
        double.queue("GET", { kind: "natural" });
        double.queue("GET", fault);
      });
      expectClean(name, run, SECRET);
    },
  );

  // ---- B16, B17 and B2-late (F-3): the rows that were not in the script set ---------------------------------------------------

  const expireRecord = (run: Awaited<ReturnType<typeof runAll>>) =>
    run.rig.of("payment.checkout.provider_call")[1];

  it("TC-OBS-PAY-002-201 B16: the deadline is reached before the expire leaves (nothing is sent): the closure ends with the last lookup, the record names the Attempt only, and nothing leaks", async () => {
    const run = await runAll(SECRET, () => {}, closeRequest(), {
      now: () => scriptedClock([0, 0, 10_000]),
    });
    expectClean("B16", run, SECRET);
    expect(run.double.expires).toHaveLength(0);
    expect(expireRecord(run)).toMatchObject({
      target_type: "CHECKOUT_ATTEMPT",
      target_ref: ATTEMPT_REF,
      failure_class: "TEMPORARY_FAILURE",
      error_code: "STRIPE_TIMEOUT",
    });
    expect(run.rig.of("reliability.timeout.occurred")).toHaveLength(1);
  });

  it("TC-OBS-PAY-002-201 B17 (1): the clock throws after the expire reached the Provider: the closure still answers, the record is an unexpected internal error and carries no exception text", async () => {
    const run = await runAll(SECRET, () => {}, closeRequest(), {
      now: (double) => {
        let sent = false;
        double.afterCall((info) => {
          if (info.expire) sent = true;
        });
        return clockThrowingWhen(() => sent);
      },
    });
    expectClean("B17 (1)", run, SECRET, ["synthetic clock failure"]);
    expect(expireRecord(run)).toMatchObject({
      target_type: "CHECKOUT_ATTEMPT",
      target_ref: ATTEMPT_REF,
      failure_class: null,
      level: "ERROR",
      error_code: "UNEXPECTED_INTERNAL_ERROR",
    });
  });

  it.each([
    [
      "the expire of the SDK rejects with an Error that is not a Stripe error",
      () => () => ({
        checkout: {
          sessions: { expire: () => Promise.reject(new Error("synthetic non-stripe failure")) },
        },
      }),
    ],
    [
      "building the SDK client throws",
      () => () => {
        throw new Error("synthetic non-stripe failure");
      },
    ],
  ] as const)(
    "TC-OBS-PAY-002-201 B17 (2): %s: the closure answers without the exception text, the Secret, the key or the Session ID in a log line",
    async (_name, install) => {
      sdkOverride.current = install();
      const lookup = {
        checkout: vi
          .fn()
          .mockResolvedValueOnce({
            kind: "FOUND",
            id: SESSION_ID,
            status: "open",
            paymentStatus: "unpaid",
            url: null,
          })
          .mockResolvedValueOnce({ kind: "TEMPORARY_FAILURE" }),
      } as unknown as PaymentLookup;
      const run = await runAll(SECRET, () => {}, closeRequest(), { lookup });
      expectClean("B17 (2)", run, SECRET, ["synthetic non-stripe failure"]);
      expect(run.double.calls).toEqual([]);
      expect(run.rig.of("payment.checkout.provider_call")).toHaveLength(1);
      expect(expireRecord(run)).toBeUndefined();
      expect(run.rig.of("payment.checkout.provider_call")[0]).toMatchObject({
        target_type: "CHECKOUT_ATTEMPT",
        target_ref: ATTEMPT_REF,
        failure_class: null,
        level: "ERROR",
        error_code: "UNEXPECTED_INTERNAL_ERROR",
      });
    },
  );

  it.each([
    [
      "a 2xx of another Session",
      {
        kind: "malformed_success",
        mutate: (b: Record<string, unknown>) => ({ ...b, id: "cs_test_other00000000000001" }),
      } satisfies ClosureFault,
    ],
    ["a 200 with a JSON scalar", { kind: "json_scalar" } satisfies ClosureFault],
  ])(
    "TC-OBS-PAY-002-201 B2-late: %s that is processed after the deadline: one record of UNKNOWN_RESULT with one timeout event, and no body or Session ID in a log line",
    async (name, fault) => {
      let late = false;
      const run = await runAll(SECRET, (double) => double.queue("POST", fault), closeRequest(), {
        now: (double) => {
          double.afterCall((info) => {
            if (info.expire) late = true;
          });
          return clockJumpingWhen(() => late, 10_000);
        },
      });
      expectClean(name, run, SECRET);
      expect(expireRecord(run)).toMatchObject({
        target_type: "CHECKOUT_ATTEMPT",
        target_ref: ATTEMPT_REF,
        failure_class: "UNKNOWN_RESULT",
        error_code: "STRIPE_INVALID_RESPONSE",
      });
      expect(run.rig.of("reliability.timeout.occurred")).toHaveLength(1);
    },
  );

  it("TC-OBS-PAY-002-201 a live-mode Secret given by mistake is never logged or returned; the Provider sees it only as a live Bearer token", async () => {
    for (const [, fault] of EXPIRE.slice(0, 8)) {
      const run = await runAll(LIVE_SECRET, (double) => double.queue("POST", fault));
      expectClean("live key", run, LIVE_SECRET);
    }
  });

  it.each([
    ["an uppercase Attempt ref", { checkoutAttemptRef: "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA" }],
    ["an Attempt ref that is not a UUID", { checkoutAttemptRef: "secret-looking-value" }],
    ["a Session id with a path", { checkoutSessionId: "cs_test_a/../../v1/charges" }],
    ["a Session id that is not a Session id", { checkoutSessionId: "sk_test_synthetic" }],
  ])(
    "TC-OBS-PAY-002-201 a request the adapter does not use (%s) is UNRESOLVED with no call and no log line, so its value is never logged or sent",
    async (_name, overrides) => {
      const run = await runAll(SECRET, () => {}, closeRequest(overrides));
      expect(run.double.calls).toEqual([]);
      expect(run.rig.calls).toBe(0);
      expect("value" in run.outcome && run.outcome.value).toEqual({ kind: "UNRESOLVED" });
    },
  );

  it("TC-OBS-PAY-002-201 the Session ID of a request is used only in the path and only the one of the Binding is sent (SEC-PAY-009): it is never in a query, a body or a header, and the Order ref is not sent", async () => {
    const run = await runAll(SECRET, () => {});
    for (const call of run.double.calls) {
      expect(call.path.startsWith(`/v1/checkout/sessions/${SESSION_ID}`)).toBe(true);
      expect(call.rawBody).not.toContain(SESSION_ID);
      expect(call.rawBody).not.toContain(closeRequest().orderRef);
    }
  });
});
