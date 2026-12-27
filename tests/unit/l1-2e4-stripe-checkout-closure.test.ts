// PR-L1-2e-4 C1 (TC-REL-PAY-016-001, TC-REL-PAY-016-002, TC-OBS-PAY-010-201; G1 unit): the Stripe adapter of the CheckoutPaymentCloser
// port (createStripeCheckoutCloser, SPEC-150 REL-PAY-016, SPEC-110 §30 step 3, SPEC-070 §27 (2)-(3), §30, SPEC-150 §8, §9, §11 expire
// row, SPEC-160 OBS-PAY-010 / OBS-PAY-002 / §22, SPEC-170 §17.1 / §32 (a)-(g) / §49). The closure is the production one, with the
// production lookup, on the Stripe closure double (tests/harness/providers/stripe-closure-double.ts) and the recording logger that goes
// through the real createLogger. Time is fake (setTimeout / Date; setImmediate stays real). The expectations come from the plan's
// D-2 tables A (decision) and B (the record of the expire call) and from SPEC-150 REL-PAY-016, not from an implementation. Decisions
// of the user (G-a 2026-12-26): Q-1..Q-5 and Q-7 as recommended (2xx of a wrong shape and a 1xx / 3xx are UNKNOWN_RESULT; only
// ECONNREFUSED / ENOTFOUND / EAI_AGAIN without a status, and an expire that was not sent, are TEMPORARY_FAILURE; a 408 and a 409 that is
// not "in use" are PERMANENT_FAILURE, an unreadable 409 is UNKNOWN_RESULT; the record carries target CHECKOUT_ATTEMPT and no
// provider_idempotency_fp; no reliability.unknown_result.opened), Q-3 (the lookup is reused as it is, so an open Session with a URL that
// is not a Checkout URL is UNRESOLVED), Q-6 (error_code values are the existing ones). Written before the adapter exists: every case
// fails until PR-L1-2e-4 C2 (createStripeCheckoutCloser is not exported). Synthetic data only.
//
// Two harness assumptions the adapter must meet (they follow from the plan, not from a choice of this test):
//  - TC-OBS-PAY-010-201 B16: the clock of `deps.now` is the one invokeStripeWrite reads; the case gives it values that make the first
//    send impossible (the deadline is reached before fetch). Whatever the number of reads before the deadline is taken, the later
//    reads are at or after the deadline, so the invocation is NOT_SENT.
//  - TC-OBS-PAY-010-201 B17: after the expire request reached Stripe the clock of `deps.now` throws on every read. The adapter must
//    still write the record of the call (UNEXPECTED_INTERNAL_ERROR) and answer, so it must not need `deps.now` to log or to answer.
import type { CheckoutPaymentCloser, PaymentLookup } from "@off-r39x/application";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withLogCorrelation } from "../../packages/observability/src/index.ts";
import {
  createStripeCheckoutCloser,
  createStripeLookup,
} from "../../packages/providers/stripe/src/index.ts";
import type { ClosureFault, SessionState } from "../harness/providers/stripe-closure-double.ts";
import {
  ATTEMPT_REF,
  type Closed,
  type ClosureHarness,
  clockJumpingWhen,
  clockThrowingWhen,
  closeRequest,
  createClosureHarness,
  drive,
  EXPIRE_KEY_PREFIX,
  expireKeyOf,
  FAKE_TIMERS,
  ORDER_REF,
  OTHER_ATTEMPT_REF,
  SECRET,
  SESSION_ID,
  scriptedClock,
} from "../harness/providers/stripe-closure-support.ts";
import {
  createStripeLogRig,
  FAIL_CLOSED_EVENT,
  refusingLogger,
  SYNTHETIC_EXECUTION_ID,
  SYNTHETIC_REQUEST_ID,
} from "../harness/providers/stripe-log-rig.ts";

// PR-L1-2e-4 C5 (B17 (2)): the SDK client of the Provider package is the real one in every case of this file except the ones that set
// `sdkOverride.current`; those make `client()` (or the SDK's `expire`) fail with an error that is not a Stripe error, which no transport
// can do (the SDK wraps a transport's error in a StripeConnectionError). Test only; production code gets no seam.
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

const CALL = "payment.checkout.provider_call";
const TIMEOUT = "reliability.timeout.occurred";
const OPEN: SessionState = { status: "open", paymentStatus: "unpaid" };
const CLOSED_STATE = { status: "expired", paymentStatus: "unpaid" } as const;
const PAID_STATE = { status: "complete", paymentStatus: "paid" } as const;

/** The port's answer; a throw would fail the case (the port contract: it never throws). */
async function close(h: ClosureHarness, request = closeRequest()): Promise<Closed> {
  const result = await drive(vi, h.closer.closeUnpaidCheckout(request));
  return result.kind;
}
const sequence = (h: ClosureHarness): string[] =>
  h.double.calls.map((call) => (call.expire ? "POST expire" : call.method));

// ---- the faults of the expire call (plan table B) and of the lookups -------------------------------------------

const stripeError = (
  status: number,
  type?: string,
  code?: string,
): Extract<ClosureFault, { kind: "stripe_error" }> => ({
  kind: "stripe_error",
  status,
  ...(type === undefined ? {} : { type }),
  ...(code === undefined ? {} : { code }),
  message: "Synthetic provider message",
});
const raw = (status: number, body: string, headers?: Record<string, string>): ClosureFault => ({
  kind: "raw",
  status,
  body,
  ...(headers ? { headers } : {}),
});
const mutate = (change: Record<string, unknown>): ClosureFault => ({
  kind: "malformed_success",
  mutate: (body) => ({ ...body, ...change }),
});
const dropped = (field: string): ClosureFault => ({
  kind: "malformed_success",
  mutate: (body) => {
    const { [field]: _removed, ...rest } = body;
    return rest;
  },
});

/** `changes`: the fault leaves the Session expired at Stripe (the request took its effect before the answer was lost or rewritten). */
const POST_FAULTS: readonly { name: string; fault: ClosureFault; changes: boolean }[] = [
  {
    name: "2xx of another Session id",
    fault: mutate({ id: "cs_test_other00000000000001" }),
    changes: true,
  },
  {
    name: "2xx with an unknown payment_status",
    fault: mutate({ payment_status: "synthetic_unknown" }),
    changes: true,
  },
  { name: "2xx without a status", fault: dropped("status"), changes: true },
  {
    name: "2xx of a valid shape that is complete and paid",
    fault: mutate({ status: "complete", payment_status: "paid" }),
    changes: true,
  },
  {
    name: "2xx of a valid shape that is expired and paid",
    fault: mutate({ status: "expired", payment_status: "paid" }),
    changes: true,
  },
  {
    name: "2xx of a valid shape that is still open",
    fault: mutate({ status: "open" }),
    changes: true,
  },
  { name: "200 with a JSON scalar", fault: { kind: "json_scalar" }, changes: false },
  { name: "200 that is not JSON", fault: raw(200, "<html>synthetic</html>"), changes: false },
  {
    name: "307 with a location",
    fault: raw(307, "", { location: "/v1/checkout/sessions" }),
    changes: false,
  },
  { name: "302", fault: raw(302, "", { location: "/elsewhere" }), changes: false },
  { name: "500", fault: stripeError(500, "api_error"), changes: false },
  { name: "503", fault: stripeError(503, "api_error"), changes: false },
  {
    name: "409 idempotency_key_in_use",
    fault: stripeError(409, "idempotency_error", "idempotency_key_in_use"),
    changes: false,
  },
  { name: "409 with an empty body", fault: raw(409, ""), changes: false },
  {
    name: "409 of another Stripe error",
    fault: stripeError(409, "invalid_request_error"),
    changes: false,
  },
  {
    name: "409 idempotency_error of another code (B6a)",
    fault: stripeError(409, "idempotency_error", "synthetic_other_code"),
    changes: false,
  },
  {
    name: "409 idempotency_error without a code (B6a)",
    fault: stripeError(409, "idempotency_error"),
    changes: false,
  },
  { name: "429", fault: stripeError(429, "rate_limit_error"), changes: false },
  { name: "401", fault: stripeError(401, "authentication_error"), changes: false },
  { name: "403", fault: stripeError(403, "invalid_request_error"), changes: false },
  {
    name: "400 idempotency_error",
    fault: stripeError(400, "idempotency_error", "idempotency_key_reused"),
    changes: false,
  },
  { name: "408", fault: stripeError(408, "api_error"), changes: false },
  {
    name: "400 invalid_request_error (the Session is not open)",
    fault: stripeError(400, "invalid_request_error"),
    changes: false,
  },
  { name: "404", fault: stripeError(404, "invalid_request_error"), changes: false },
  { name: "400 without a type", fault: stripeError(400), changes: false },
  { name: "400 with an HTML body", fault: raw(400, "<html>synthetic</html>"), changes: false },
  { name: "hang until the deadline", fault: { kind: "hang" }, changes: false },
  {
    name: "the answer is lost (reset) after the effect",
    fault: { kind: "lost", mode: "reset" },
    changes: true,
  },
  {
    name: "the answer is lost (hang) after the effect",
    fault: { kind: "lost", mode: "hang" },
    changes: true,
  },
  {
    name: "connection refused",
    fault: { kind: "connection_error", code: "ECONNREFUSED" },
    changes: false,
  },
  {
    name: "connection reset",
    fault: { kind: "connection_error", code: "ECONNRESET" },
    changes: false,
  },
  {
    name: "a connection that fails without a code",
    fault: { kind: "connection_error" },
    changes: false,
  },
  {
    name: "the body is cut off",
    fault: { kind: "stalled_body", status: 200, cutOff: true },
    changes: false,
  },
  {
    name: "a 503 whose body never finishes",
    fault: { kind: "stalled_body", status: 503 },
    changes: false,
  },
];

describe("TC-REL-PAY-016-001 the decision of the closure (REL-PAY-016, SPEC-150 §8 / §9 / §11, REL-PAY-008, PAY-FLR-002, REL-TMO-003, REL-PAY-014, SPEC-170 §32 (a)-(e), §49)", () => {
  it.each([
    ["complete and paid", PAID_STATE, "PAID"],
    ["expired and unpaid", CLOSED_STATE, "UNPAID_AND_CLOSED"],
  ] as const)(
    "TC-REL-PAY-016-001 (a) the first lookup decides a Session that is %s: %s; the Provider is asked once (GET) and nothing is expired",
    async (_name, state, expected) => {
      const h = createClosureHarness({ seed: state });
      expect(await close(h)).toBe(expected);
      expect(sequence(h)).toEqual(["GET"]);
      expect(h.double.sessionOf(SESSION_ID)).toMatchObject(state);
    },
  );

  it("TC-REL-PAY-016-001 (b) an open Session is expired once and the answer that shows it expired and unpaid is enough: UNPAID_AND_CLOSED after GET, POST expire; the last lookup is not made", async () => {
    const h = createClosureHarness();
    expect(await close(h)).toBe("UNPAID_AND_CLOSED");
    expect(sequence(h)).toEqual(["GET", "POST expire"]);
    expect(h.double.sessionOf(SESSION_ID)).toMatchObject(CLOSED_STATE);
    expect(h.double.expires[0]).toMatchObject({ sessionId: SESSION_ID });
  });

  describe("(c) an expire whose answer does not confirm the closure is followed by one more lookup, which alone decides", () => {
    type Meanwhile = "nothing" | "closed" | "paid";
    const cases = POST_FAULTS.flatMap((entry) =>
      (["nothing", "closed", "paid"] as const).map((meanwhile) => ({ ...entry, meanwhile })),
    );
    it.each(cases)(
      "TC-REL-PAY-016-001 (c) expire fault: $name, Session meanwhile: $meanwhile",
      async ({
        fault,
        changes,
        meanwhile,
      }: {
        fault: ClosureFault;
        changes: boolean;
        meanwhile: Meanwhile;
      }) => {
        const h = createClosureHarness();
        h.double.queue("POST", fault);
        // The state the last lookup finds is set after the expire request was answered (another request or a Webhook closed or paid it).
        h.double.afterCall((info) => {
          if (!info.expire) return;
          if (meanwhile === "closed") h.double.setSession(SESSION_ID, CLOSED_STATE);
          if (meanwhile === "paid") h.double.setSession(SESSION_ID, PAID_STATE);
        });
        const expected: Closed =
          meanwhile === "paid"
            ? "PAID"
            : meanwhile === "closed" || changes
              ? "UNPAID_AND_CLOSED"
              : "UNRESOLVED";
        expect(await close(h)).toBe(expected);
        // GET, one expire, one lookup: the expire is never repeated, whatever it answered.
        expect(sequence(h)).toEqual(["GET", "POST expire", "GET"]);
        expect(h.double.expires).toHaveLength(1);
      },
    );

    const LAST: [string, SessionState | ClosureFault, Closed][] = [
      ["still open", OPEN, "UNRESOLVED"],
      ["complete and unpaid", { status: "complete", paymentStatus: "unpaid" }, "UNRESOLVED"],
      [
        "complete and no_payment_required",
        { status: "complete", paymentStatus: "no_payment_required" },
        "UNRESOLVED",
      ],
      ["expired and paid", { status: "expired", paymentStatus: "paid" }, "UNRESOLVED"],
      [
        "expired and no_payment_required",
        { status: "expired", paymentStatus: "no_payment_required" },
        "UNRESOLVED",
      ],
      ["without a status", { status: null, paymentStatus: "unpaid" }, "UNRESOLVED"],
      ["a 500", stripeError(500, "api_error"), "UNRESOLVED"],
      ["a 401", stripeError(401, "authentication_error"), "UNRESOLVED"],
      ["a hang", { kind: "hang" }, "UNRESOLVED"],
      [
        "an open Session whose URL is not a Checkout URL",
        {
          kind: "state",
          state: { status: "open", paymentStatus: "unpaid", url: "http://checkout.example.test/x" },
        },
        "UNRESOLVED",
      ],
      ["the body of another Session", mutate({ id: "cs_test_other00000000000001" }), "UNRESOLVED"],
    ];
    it.each(LAST)(
      "TC-REL-PAY-016-001 (c) after a refused expire (400, the Session is not open) the last lookup finds %s: %s, and the expire is not repeated",
      async (_name, last, expected) => {
        const h = createClosureHarness();
        h.double.queue("POST", stripeError(400, "invalid_request_error"));
        h.double.queue("GET", { kind: "natural" });
        if ("kind" in last) h.double.queue("GET", last);
        else h.double.queue("GET", { kind: "state", state: last });
        expect(await close(h)).toBe(expected);
        expect(sequence(h)).toEqual(["GET", "POST expire", "GET"]);
      },
    );

    // B2-late (F-4): an answer of a wrong shape that is processed at or after the deadline (by the invocation's clock, without the 10
    // second timer having aborted the call) is one more expire that did not confirm the closure: the last lookup alone decides.
    const LATE_FAULTS: [string, ClosureFault, boolean][] = [
      ["a 2xx of another Session id", mutate({ id: "cs_test_other00000000000001" }), true],
      ["a 200 with a JSON scalar", { kind: "json_scalar" }, false],
    ];
    const LATE_CASES = LATE_FAULTS.flatMap(([name, fault, changes]) =>
      (["nothing", "closed", "paid"] as const).map((meanwhile) => ({
        name,
        fault,
        changes,
        meanwhile,
      })),
    );
    it.each(LATE_CASES)(
      "TC-REL-PAY-016-001 (c) B2-late: $name that is processed after the deadline, Session meanwhile: $meanwhile: GET, one POST expire, GET; the last lookup decides",
      async ({ fault, changes, meanwhile }) => {
        let late = false;
        const h = createClosureHarness({ now: clockJumpingWhen(() => late, 10_000) });
        h.double.queue("POST", fault);
        h.double.afterCall((info) => {
          if (!info.expire) return;
          late = true;
          if (meanwhile === "closed") h.double.setSession(SESSION_ID, CLOSED_STATE);
          if (meanwhile === "paid") h.double.setSession(SESSION_ID, PAID_STATE);
        });
        const expected: Closed =
          meanwhile === "paid"
            ? "PAID"
            : meanwhile === "closed" || changes
              ? "UNPAID_AND_CLOSED"
              : "UNRESOLVED";
        expect(await close(h)).toBe(expected);
        expect(sequence(h)).toEqual(["GET", "POST expire", "GET"]);
        expect(h.double.expires).toHaveLength(1);
      },
    );

    // B17 (2): an exception that is not a Stripe error reaches the invocation before any answer. The expire is not repeated and the
    // last lookup alone decides (the lookups are stubs: the SDK is replaced in this case only, see `sdkOverride`).
    it.each([
      [
        "closed",
        { kind: "FOUND", status: "expired", paymentStatus: "unpaid" },
        "UNPAID_AND_CLOSED",
      ],
      ["paid", { kind: "FOUND", status: "complete", paymentStatus: "paid" }, "PAID"],
      ["still open", { kind: "FOUND", status: "open", paymentStatus: "unpaid" }, "UNRESOLVED"],
      ["unavailable", { kind: "TEMPORARY_FAILURE" }, "UNRESOLVED"],
    ] as const)(
      "TC-REL-PAY-016-001 (c) B17 (2): the expire fails with an error that is not a Stripe error and the last lookup finds the Session %s: %s is decided by the last lookup, one lookup after the expire, the expire is not repeated",
      async (_name, last, expected) => {
        const expire = vi.fn(() => Promise.reject(new Error("synthetic non-stripe failure")));
        sdkOverride.current = () => ({ checkout: { sessions: { expire } } });
        const answers = [
          { kind: "FOUND", id: SESSION_ID, status: "open", paymentStatus: "unpaid", url: null },
          { id: SESSION_ID, ...last },
        ];
        const checkout = vi.fn(async () => answers.shift() as never);
        const h = createClosureHarness();
        const closer = createStripeCheckoutCloser(
          SECRET,
          { checkout } as unknown as PaymentLookup,
          h.rig.logger,
          h.double.asFetch(),
          { now: () => Date.now() },
        );
        const result = await drive(vi, closer.closeUnpaidCheckout(closeRequest()));
        expect(result).toEqual({ kind: expected });
        expect(checkout).toHaveBeenCalledTimes(2);
        expect(expire).toHaveBeenCalledTimes(1);
        expect(h.double.calls).toEqual([]);
      },
    );
  });

  describe("(d) a first lookup that fails or shows a state that is not decided is UNRESOLVED and nothing is expired", () => {
    const FIRST: [string, ClosureFault | SessionState][] = [
      ["a 500", stripeError(500, "api_error")],
      ["a 401", stripeError(401, "authentication_error")],
      ["a 404", stripeError(404, "invalid_request_error")],
      ["a 429", stripeError(429, "rate_limit_error")],
      ["a hang until the deadline", { kind: "hang" }],
      ["a lost connection", { kind: "connection_error", code: "ECONNRESET" }],
      ["the body of another Session", mutate({ id: "cs_test_other00000000000001" })],
      [
        "an open Session whose URL is not a Checkout URL (Q-3)",
        {
          kind: "state",
          state: { status: "open", paymentStatus: "unpaid", url: "http://checkout.example.test/x" },
        },
      ],
      ["a Session that is complete and unpaid", { status: "complete", paymentStatus: "unpaid" }],
      [
        "a Session that is complete and no_payment_required",
        { status: "complete", paymentStatus: "no_payment_required" },
      ],
      ["a Session that is expired and paid", { status: "expired", paymentStatus: "paid" }],
      [
        "a Session that is expired and no_payment_required",
        { status: "expired", paymentStatus: "no_payment_required" },
      ],
      ["a Session without a status", { status: null, paymentStatus: "unpaid" }],
    ];
    it.each(FIRST)(
      "TC-REL-PAY-016-001 (d) the first lookup meets %s: UNRESOLVED after one GET and no expire",
      async (_name, first) => {
        const h = createClosureHarness();
        if ("kind" in first) h.double.queue("GET", first);
        else h.double.setSession(SESSION_ID, first);
        expect(await close(h)).toBe("UNRESOLVED");
        expect(sequence(h)).toEqual(["GET"]);
      },
    );
    it("TC-REL-PAY-016-001 (d) a Session the Provider does not know is UNRESOLVED (the lookup is BLOCKED: 404)", async () => {
      const h = createClosureHarness({ seed: null });
      expect(await close(h)).toBe("UNRESOLVED");
      expect(sequence(h)).toEqual(["GET"]);
    });
  });

  describe("(e) no automatic retry, at most three calls, each call ends at 10 seconds", () => {
    it("TC-REL-PAY-016-001 (e) a closure that never sees an answer: the expire and the last lookup hang, every call is aborted 10000 ms after it started, the closure settles within 30 seconds with three calls and the expire is sent once; no timer retries afterwards", async () => {
      const h = createClosureHarness();
      h.double.queue("POST", { kind: "hang" });
      h.double.queue("GET", { kind: "natural" });
      h.double.queue("GET", { kind: "hang" });
      const startedAt = Date.now();
      expect(await close(h)).toBe("UNRESOLVED");
      const settledAt = Date.now();
      expect(settledAt - startedAt).toBeGreaterThanOrEqual(20_000);
      expect(settledAt - startedAt).toBeLessThanOrEqual(30_000);
      expect(h.transport.calls).toBe(3);
      expect(h.transport.methods).toEqual(["GET", "POST", "GET"]);
      expect(h.double.expires).toHaveLength(1);
      for (const index of [1, 2]) {
        const started = h.transport.startedAtMs[index] ?? Number.NaN;
        const aborted = h.transport.abortedAtMs.get(index) ?? Number.NaN;
        expect(aborted - started, `call ${index}`).toBe(10_000);
      }
      // Nothing is left that would send again (no backoff timer, no retry).
      await vi.runAllTimersAsync();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(h.transport.calls).toBe(3);
    });

    it("TC-REL-PAY-016-001 (e) every redirect of the expire is manual (a 307 is not followed) and the expire carries a stream body, so fetch cannot send it twice: the transport sees one POST", async () => {
      const h = createClosureHarness();
      h.double.queue(
        "POST",
        raw(307, "", { location: `/v1/checkout/sessions/${SESSION_ID}/expire` }),
      );
      await close(h);
      expect(h.transport.methods.filter((method) => method === "POST")).toHaveLength(1);
      expect(h.transport.redirects[1]).toBe("manual");
      expect(h.double.expires).toHaveLength(1);
    });

    it("TC-REL-PAY-016-001 (e) a closure of every kind of result sends at most one expire and at most three calls", async () => {
      for (const { fault } of POST_FAULTS) {
        const h = createClosureHarness();
        h.double.queue("POST", fault);
        await close(h);
        expect(h.transport.calls).toBeLessThanOrEqual(3);
        expect(h.double.expires.length).toBeLessThanOrEqual(1);
      }
    });
  });

  describe("the port contract: it never throws and it does not call the Provider for an input it must not use", () => {
    it.each([
      [
        "an uppercase Attempt ref (a lowercase one is not made of it)",
        { checkoutAttemptRef: "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA" },
      ],
      ["a mixed-case Attempt ref", { checkoutAttemptRef: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaA" }],
      ["an Attempt ref that is not a UUID", { checkoutAttemptRef: "not-a-uuid" }],
      ["an empty Attempt ref", { checkoutAttemptRef: "" }],
      [
        "a Session id that is not a Checkout Session id",
        { checkoutSessionId: "pi_test_synthetic" },
      ],
      ["a Session id that is just the prefix", { checkoutSessionId: "cs_" }],
      ["a Session id with a path character", { checkoutSessionId: "cs_test_a/../b" }],
      ["a Session id with a space", { checkoutSessionId: "cs_test_a b" }],
      ["an empty Session id", { checkoutSessionId: "" }],
    ] as const)(
      "TC-REL-PAY-016-001 (A0) %s: UNRESOLVED, the transport is not called, nothing is logged",
      async (_name, overrides) => {
        const h = createClosureHarness();
        expect(await close(h, closeRequest({ ...overrides }))).toBe("UNRESOLVED");
        expect(h.transport.calls).toBe(0);
        expect(h.rig.calls).toBe(0);
      },
    );

    it("TC-REL-PAY-016-001 the Order ref is not sent to Stripe and is not checked: any value gives the same calls", async () => {
      const h = createClosureHarness();
      expect(await close(h, closeRequest({ orderRef: "not-sent-anywhere" }))).toBe(
        "UNPAID_AND_CLOSED",
      );
      expect(JSON.stringify(h.double.calls)).not.toContain("not-sent-anywhere");
    });

    it("TC-REL-PAY-016-001 a lookup that throws, rejects or answers nothing is UNRESOLVED (no throw), and the Provider is not asked to expire", async () => {
      const h = createClosureHarness();
      for (const lookup of [
        { checkout: () => Promise.reject(new Error("synthetic")) },
        {
          checkout: () => {
            throw new Error("synthetic");
          },
        },
        { checkout: () => Promise.resolve(undefined) },
        { checkout: () => Promise.resolve({ kind: "SOMETHING_ELSE" }) },
      ]) {
        const closer = createStripeCheckoutCloser(
          SECRET,
          lookup as unknown as ReturnType<typeof createStripeLookup>,
          h.rig.logger,
          h.double.asFetch(),
          { now: () => Date.now() },
        );
        expect(await drive(vi, closer.closeUnpaidCheckout(closeRequest()))).toEqual({
          kind: "UNRESOLVED",
        });
      }
      expect(h.double.calls).toEqual([]);
    });

    it("TC-REL-PAY-016-001 a logger that throws or refuses every record changes nothing: the same answer and the same calls (REL-PAY-016 3, OBS-GEN-003)", async () => {
      for (const logger of [createStripeLogRig({ throwAlways: true }).logger, refusingLogger]) {
        const h = createClosureHarness({ logger });
        expect(await close(h)).toBe("UNPAID_AND_CLOSED");
        expect(sequence(h)).toEqual(["GET", "POST expire"]);
        const failing = createClosureHarness({ logger });
        failing.double.queue("POST", stripeError(500, "api_error"));
        expect(await close(failing)).toBe("UNRESOLVED");
        expect(sequence(failing)).toEqual(["GET", "POST expire", "GET"]);
      }
    });

    it("TC-REL-PAY-016-001 repeating the closure of an already closed Session answers UNPAID_AND_CLOSED again with a lookup only (the port's idempotence)", async () => {
      const h = createClosureHarness();
      expect(await close(h)).toBe("UNPAID_AND_CLOSED");
      expect(await close(h)).toBe("UNPAID_AND_CLOSED");
      expect(sequence(h)).toEqual(["GET", "POST expire", "GET"]);
    });
  });
});

describe("TC-REL-PAY-016-002 the Idempotency-Key of the expire is derived from the Checkout Attempt and is always the same (REL-PAY-016 2, REL-GEN-008, SPEC-150 §8 UNKNOWN_RESULT, SPEC-070 §30, SEC-PAY-009, SPEC-170 §32 (f))", () => {
  it("TC-REL-PAY-016-002 (f) the expire is POST /v1/checkout/sessions/{the Session of the request}/expire with the key checkout-expire:<attempt public_ref> and no body; the lookups carry no Idempotency-Key", async () => {
    const h = createClosureHarness();
    expect(await close(h)).toBe("UNPAID_AND_CLOSED");
    const [lookup, expire] = h.double.calls;
    expect(lookup).toMatchObject({
      method: "GET",
      path: `/v1/checkout/sessions/${SESSION_ID}`,
      idempotencyKey: null,
    });
    expect(expire).toMatchObject({
      method: "POST",
      path: `/v1/checkout/sessions/${SESSION_ID}/expire`,
      idempotencyKey: `checkout-expire:${ATTEMPT_REF}`,
      authorization: "test",
    });
    expect(expire?.rawBody).toBe("");
    expect(expireKeyOf(ATTEMPT_REF)).toBe(`${EXPIRE_KEY_PREFIX}${ATTEMPT_REF}`);
  });

  it("TC-REL-PAY-016-002 (f) the same Attempt gives the same key on a second closure of the same Session (a replay: the Provider answers the first answer), and on another closure instance", async () => {
    const h = createClosureHarness();
    expect(await close(h)).toBe("UNPAID_AND_CLOSED");
    // The Session is open again for the double (the stored answer of the key is what a replay of the same key gets).
    h.double.setSession(SESSION_ID, { status: "open", paymentStatus: "unpaid", url: undefined });
    expect(await close(h)).toBe("UNPAID_AND_CLOSED");
    const other = createClosureHarness({ seed: OPEN });
    expect(await close(other)).toBe("UNPAID_AND_CLOSED");
    const keys = [...h.double.expires, ...other.double.expires].map((call) => call.idempotencyKey);
    expect(keys).toEqual(Array(keys.length).fill(`checkout-expire:${ATTEMPT_REF}`));
    expect(h.double.expires.length + other.double.expires.length).toBeGreaterThanOrEqual(2);
  });

  it("TC-REL-PAY-016-002 (f) after a failed expire the key of the next closure of the same Attempt is the same one (a same-key request, never a new key)", async () => {
    const h = createClosureHarness();
    h.double.queue("POST", stripeError(500, "api_error"));
    expect(await close(h)).toBe("UNRESOLVED");
    expect(await close(h)).toBe("UNPAID_AND_CLOSED");
    expect(h.double.expires.map((call) => call.idempotencyKey)).toEqual([
      expireKeyOf(ATTEMPT_REF),
      expireKeyOf(ATTEMPT_REF),
    ]);
  });

  it("TC-REL-PAY-016-002 (f) another Attempt gives another key; the key holds neither the Order ref nor the Session id, and the result carries no key", async () => {
    const a = createClosureHarness();
    const b = createClosureHarness();
    const resultA = await drive(vi, a.closer.closeUnpaidCheckout(closeRequest()));
    const resultB = await drive(
      vi,
      b.closer.closeUnpaidCheckout(closeRequest({ checkoutAttemptRef: OTHER_ATTEMPT_REF })),
    );
    expect(a.double.expires[0]?.idempotencyKey).toBe(`checkout-expire:${ATTEMPT_REF}`);
    expect(b.double.expires[0]?.idempotencyKey).toBe(`checkout-expire:${OTHER_ATTEMPT_REF}`);
    const key = a.double.expires[0]?.idempotencyKey ?? "";
    expect(key).not.toContain(ORDER_REF);
    expect(key).not.toContain(SESSION_ID);
    expect(resultA).toEqual({ kind: "UNPAID_AND_CLOSED" });
    expect(resultB).toEqual({ kind: "UNPAID_AND_CLOSED" });
    // The key is the same for every outcome of the call (an unknown result keeps the key).
    for (const { fault } of POST_FAULTS) {
      const h = createClosureHarness();
      h.double.queue("POST", fault);
      await close(h);
      for (const call of h.double.expires)
        expect(call.idempotencyKey).toBe(expireKeyOf(ATTEMPT_REF));
    }
  });
});

// ---- TC-OBS-PAY-010-201: the record of every call ---------------------------------------------------------------

interface Expected {
  readonly failure_class:
    | "SUCCESS"
    | "TEMPORARY_FAILURE"
    | "PERMANENT_FAILURE"
    | "UNKNOWN_RESULT"
    | null;
  readonly level: "INFO" | "WARN" | "ERROR";
  readonly result: "SUCCESS" | "PENDING" | "FAILED";
  readonly error_code?: string;
  readonly timeout?: true;
}
interface Row {
  readonly row: string;
  readonly name: string;
  readonly arrange: (h: ClosureHarness) => void;
  readonly expected: Expected;
  /** The expire never reached Stripe (no call at the double), but it is one call of the adapter and one record. */
  readonly notSent?: true;
  readonly clock?: (h: ClosureHarness) => () => number;
}
const unknown = (error_code: string, extra: Partial<Expected> = {}): Expected => ({
  failure_class: "UNKNOWN_RESULT",
  level: "WARN",
  result: "PENDING",
  error_code,
  ...extra,
});
const temporary = (error_code: string, extra: Partial<Expected> = {}): Expected => ({
  failure_class: "TEMPORARY_FAILURE",
  level: "WARN",
  result: "FAILED",
  error_code,
  ...extra,
});
const permanent = (error_code: string): Expected => ({
  failure_class: "PERMANENT_FAILURE",
  level: "WARN",
  result: "FAILED",
  error_code,
});
const post =
  (fault: ClosureFault) =>
  (h: ClosureHarness): void =>
    h.double.queue("POST", fault);
/** The clock of the invocation passes the deadline as soon as the expire was answered (the answer is processed late). */
const lateClock = (h: ClosureHarness): (() => number) => {
  let answered = false;
  h.double.afterCall((info) => {
    if (info.expire) answered = true;
  });
  return clockJumpingWhen(() => answered, 10_000);
};
const ROWS: readonly Row[] = [
  {
    row: "B1",
    name: "success (2xx, the same Session, expired and unpaid)",
    arrange: () => {},
    expected: { failure_class: "SUCCESS", level: "INFO", result: "SUCCESS" },
  },
  {
    row: "B2",
    name: "2xx of another Session id",
    arrange: post(mutate({ id: "cs_test_other00000000000001" })),
    expected: unknown("STRIPE_INVALID_RESPONSE"),
  },
  {
    row: "B2",
    name: "2xx with an unknown payment_status",
    arrange: post(mutate({ payment_status: "synthetic_unknown" })),
    expected: unknown("STRIPE_INVALID_RESPONSE"),
  },
  {
    row: "B2",
    name: "2xx without a status",
    arrange: post(dropped("status")),
    expected: unknown("STRIPE_INVALID_RESPONSE"),
  },
  {
    row: "B2",
    name: "200 that is not JSON",
    arrange: post(raw(200, "<html>synthetic</html>")),
    expected: unknown("STRIPE_INVALID_RESPONSE"),
  },
  {
    row: "B2",
    name: "200 with a JSON scalar",
    arrange: post({ kind: "json_scalar" }),
    expected: unknown("STRIPE_INVALID_RESPONSE"),
  },
  {
    row: "B3",
    name: "307 (not followed)",
    arrange: post(raw(307, "", { location: "/v1/checkout/sessions" })),
    expected: unknown("STRIPE_INVALID_RESPONSE"),
  },
  {
    row: "B3",
    name: "302 (not followed)",
    arrange: post(raw(302, "", { location: "/elsewhere" })),
    expected: unknown("STRIPE_INVALID_RESPONSE"),
  },
  {
    row: "B4",
    name: "500",
    arrange: post(stripeError(500, "api_error")),
    expected: unknown("STRIPE_SERVER_ERROR"),
  },
  {
    row: "B4",
    name: "502",
    arrange: post(stripeError(502, "api_error")),
    expected: unknown("STRIPE_SERVER_ERROR"),
  },
  {
    row: "B4",
    name: "503",
    arrange: post(stripeError(503, "api_error")),
    expected: unknown("STRIPE_SERVER_ERROR"),
  },
  {
    row: "B5",
    name: "409 idempotency_error / idempotency_key_in_use (the same key is being processed)",
    arrange: post(stripeError(409, "idempotency_error", "idempotency_key_in_use")),
    expected: unknown("STRIPE_IDEMPOTENCY_IN_USE"),
  },
  {
    row: "B5",
    name: "409 with an empty body (it cannot be told from one that is in use)",
    arrange: post(raw(409, "")),
    expected: unknown("STRIPE_IDEMPOTENCY_IN_USE"),
  },
  {
    row: "B5",
    name: "409 with an HTML body",
    arrange: post(raw(409, "<html>synthetic</html>")),
    expected: unknown("STRIPE_IDEMPOTENCY_IN_USE"),
  },
  {
    row: "B6a",
    name: "409 idempotency_error of another code than idempotency_key_in_use (the user's decision F-2: the mismatch code, as the creation path)",
    arrange: post(stripeError(409, "idempotency_error", "synthetic_other_code")),
    expected: permanent("STRIPE_IDEMPOTENCY_MISMATCH"),
  },
  {
    row: "B6a",
    name: "409 idempotency_error without a code",
    arrange: post(stripeError(409, "idempotency_error")),
    expected: permanent("STRIPE_IDEMPOTENCY_MISMATCH"),
  },
  {
    row: "B6b",
    name: "409 of another Stripe error (not an idempotency_error)",
    arrange: post(stripeError(409, "invalid_request_error")),
    expected: permanent("STRIPE_REQUEST_REJECTED"),
  },
  {
    row: "B6b",
    name: "409 of a Stripe error without a type",
    arrange: post(stripeError(409)),
    expected: permanent("STRIPE_REQUEST_REJECTED"),
  },
  // A 4xx other than 400 and 409 is decided by its status even when its body is an idempotency_error (the status decides first).
  {
    row: "B11",
    name: "404 whose body is an idempotency_error (the status decides)",
    arrange: post(stripeError(404, "idempotency_error", "synthetic_other_code")),
    expected: permanent("STRIPE_REQUEST_REJECTED"),
  },
  {
    row: "B11",
    name: "422 whose body is an idempotency_error (the status decides)",
    arrange: post(stripeError(422, "idempotency_error", "synthetic_other_code")),
    expected: permanent("STRIPE_REQUEST_REJECTED"),
  },
  {
    row: "B8",
    name: "403 whose body is an idempotency_error (the status decides)",
    arrange: post(stripeError(403, "idempotency_error", "synthetic_other_code")),
    expected: permanent("STRIPE_AUTHENTICATION_FAILED"),
  },
  {
    row: "B10",
    name: "408 whose body is an idempotency_error (the status decides)",
    arrange: post(stripeError(408, "idempotency_error", "synthetic_other_code")),
    expected: permanent("STRIPE_REQUEST_TIMEOUT"),
  },
  {
    row: "B7",
    name: "429 whose body is an idempotency_error (the status decides)",
    arrange: post(stripeError(429, "idempotency_error", "synthetic_other_code")),
    expected: temporary("STRIPE_RATE_LIMITED"),
  },
  {
    row: "B11",
    name: "400 idempotency_error idempotency_key_in_use (in progress is a 409 only; a 400 is a rejection)",
    arrange: post(stripeError(400, "idempotency_error", "idempotency_key_in_use")),
    expected: permanent("STRIPE_REQUEST_REJECTED"),
  },
  {
    row: "B7",
    name: "429",
    arrange: post(stripeError(429, "rate_limit_error")),
    expected: temporary("STRIPE_RATE_LIMITED"),
  },
  {
    row: "B8",
    name: "401",
    arrange: post(stripeError(401, "authentication_error")),
    expected: permanent("STRIPE_AUTHENTICATION_FAILED"),
  },
  {
    row: "B8",
    name: "403",
    arrange: post(stripeError(403, "invalid_request_error")),
    expected: permanent("STRIPE_AUTHENTICATION_FAILED"),
  },
  {
    row: "B9",
    name: "400 idempotency_error that is not in use",
    arrange: post(stripeError(400, "idempotency_error", "idempotency_key_reused")),
    expected: permanent("STRIPE_IDEMPOTENCY_MISMATCH"),
  },
  {
    row: "B10",
    name: "408",
    arrange: post(stripeError(408, "api_error")),
    expected: permanent("STRIPE_REQUEST_TIMEOUT"),
  },
  {
    row: "B11",
    name: "400 invalid_request_error (the Session is not open)",
    arrange: post(stripeError(400, "invalid_request_error")),
    expected: permanent("STRIPE_REQUEST_REJECTED"),
  },
  {
    row: "B11",
    name: "404",
    arrange: post(stripeError(404, "invalid_request_error")),
    expected: permanent("STRIPE_REQUEST_REJECTED"),
  },
  {
    row: "B11",
    name: "400 without a type",
    arrange: post(stripeError(400)),
    expected: permanent("STRIPE_REQUEST_REJECTED"),
  },
  {
    row: "B11",
    name: "400 with an HTML body",
    arrange: post(raw(400, "<html>synthetic</html>")),
    expected: permanent("STRIPE_REQUEST_REJECTED"),
  },
  {
    row: "B11",
    name: "400 with an empty body",
    arrange: post(raw(400, "")),
    expected: permanent("STRIPE_REQUEST_REJECTED"),
  },
  {
    row: "B12",
    name: "no answer until the deadline",
    arrange: post({ kind: "hang" }),
    expected: unknown("STRIPE_TIMEOUT", { timeout: true }),
  },
  {
    row: "B12",
    name: "a 2xx that arrives after the deadline",
    arrange: post({ kind: "latency", ms: 10_001 }),
    expected: unknown("STRIPE_TIMEOUT", { timeout: true }),
  },
  // B2-late (F-4): an answer of a wrong shape that is processed at or after the deadline by the invocation's clock (the 10 second
  // timer did not abort the call): the shape decides (STRIPE_INVALID_RESPONSE, UNKNOWN_RESULT) and the deadline is still recorded.
  {
    row: "B2-late",
    name: "a 2xx of another Session id that is processed after the deadline",
    arrange: post(mutate({ id: "cs_test_other00000000000001" })),
    expected: unknown("STRIPE_INVALID_RESPONSE", { timeout: true }),
    clock: lateClock,
  },
  {
    row: "B2-late",
    name: "a 200 with a JSON scalar that is processed after the deadline",
    arrange: post({ kind: "json_scalar" }),
    expected: unknown("STRIPE_INVALID_RESPONSE", { timeout: true }),
    clock: lateClock,
  },
  {
    row: "B12",
    name: "a 2xx of a valid shape that is processed after the deadline (a late success is a timeout, not a success)",
    arrange: () => {},
    expected: unknown("STRIPE_TIMEOUT", { timeout: true }),
    clock: lateClock,
  },
  {
    row: "B13",
    name: "a 503 whose body is not finished at the deadline",
    arrange: post({ kind: "stalled_body", status: 503 }),
    expected: unknown("STRIPE_SERVER_ERROR", { timeout: true }),
  },
  // B13 (PR #181 review): a 4xx whose body is not finished at the deadline is a timeout of the call (REL-PAY-016: timeout is
  // UNKNOWN_RESULT), not the class of its status: the answer was never received whole.
  {
    row: "B13",
    name: "a 429 whose body is not finished at the deadline",
    arrange: post({ kind: "stalled_body", status: 429 }),
    expected: unknown("STRIPE_TIMEOUT", { timeout: true }),
  },
  {
    row: "B13",
    name: "a 400 whose body is not finished at the deadline",
    arrange: post({ kind: "stalled_body", status: 400 }),
    expected: unknown("STRIPE_TIMEOUT", { timeout: true }),
  },
  {
    row: "B13",
    name: "a 401 whose body is not finished at the deadline",
    arrange: post({ kind: "stalled_body", status: 401 }),
    expected: unknown("STRIPE_TIMEOUT", { timeout: true }),
  },
  {
    row: "B13",
    name: "a 409 whose body is not finished at the deadline",
    arrange: post({ kind: "stalled_body", status: 409 }),
    expected: unknown("STRIPE_TIMEOUT", { timeout: true }),
  },
  {
    row: "B14",
    name: "connection refused (nothing was sent)",
    arrange: post({ kind: "connection_error", code: "ECONNREFUSED" }),
    expected: temporary("STRIPE_CONNECTION_ERROR"),
  },
  {
    row: "B14",
    name: "name not found (nothing was sent)",
    arrange: post({ kind: "connection_error", code: "ENOTFOUND" }),
    expected: temporary("STRIPE_CONNECTION_ERROR"),
  },
  {
    row: "B14",
    name: "temporary name resolution failure (nothing was sent)",
    arrange: post({ kind: "connection_error", code: "EAI_AGAIN" }),
    expected: temporary("STRIPE_CONNECTION_ERROR"),
  },
  {
    row: "B15",
    name: "connection reset after the request",
    arrange: post({ kind: "connection_error", code: "ECONNRESET" }),
    expected: unknown("STRIPE_CONNECTION_ERROR"),
  },
  {
    row: "B15",
    name: "broken pipe",
    arrange: post({ kind: "connection_error", code: "EPIPE" }),
    expected: unknown("STRIPE_CONNECTION_ERROR"),
  },
  {
    row: "B15",
    name: "a connection that fails without a code",
    arrange: post({ kind: "connection_error" }),
    expected: unknown("STRIPE_CONNECTION_ERROR"),
  },
  {
    row: "B15",
    name: "the answer is lost after the effect (reset)",
    arrange: post({ kind: "lost", mode: "reset" }),
    expected: unknown("STRIPE_CONNECTION_ERROR"),
  },
  {
    row: "B15",
    name: "the body is cut off in the middle",
    arrange: post({ kind: "stalled_body", status: 200, cutOff: true }),
    expected: unknown("STRIPE_CONNECTION_ERROR"),
  },
  {
    row: "B16",
    name: "the deadline is reached before the request leaves (nothing is sent)",
    arrange: () => {},
    expected: temporary("STRIPE_TIMEOUT", { timeout: true }),
    notSent: true,
    clock: () => scriptedClock([0, 0, 10_000]),
  },
  {
    row: "B17",
    name: "an unexpected exception that is neither a Stripe error nor the deadline",
    arrange: () => {},
    expected: {
      failure_class: null,
      level: "ERROR",
      result: "FAILED",
      error_code: "UNEXPECTED_INTERNAL_ERROR",
    },
    clock: (h) => {
      let sent = false;
      h.double.afterCall((info) => {
        if (info.expire) sent = true;
      });
      return clockThrowingWhen(() => sent);
    },
  },
];

const CORRELATION = {
  request_id: SYNTHETIC_REQUEST_ID,
  operation_id: "API-ORD-002",
  operation_execution_id: SYNTHETIC_EXECUTION_ID,
} as const;

/** The closure of a harness whose clock is the one the row asks for, inside the correlation of an HTTP request. */
async function closeInCorrelation(
  h: ClosureHarness,
  row: Row,
  logger: ClosureHarness["rig"]["logger"] | undefined,
): Promise<Closed> {
  const clock = row.clock?.(h);
  const closer: CheckoutPaymentCloser = createStripeCheckoutCloser(
    SECRET,
    createStripeLookup(SECRET, logger, h.double.asFetch()),
    logger,
    h.double.asFetch(),
    { now: clock ?? (() => Date.now()) },
  );
  const result = await withLogCorrelation(
    () => CORRELATION,
    () => drive(vi, closer.closeUnpaidCheckout(closeRequest())),
  );
  return result.kind;
}

describe("TC-OBS-PAY-010-201 every Provider call of the closure is one payment.checkout.provider_call; the expire is classified by REL-PAY-016 (OBS-PAY-010, OBS-PAY-002, SPEC-160 §15 / §22, SPEC-170 §32 (g))", () => {
  it.each(ROWS)("TC-OBS-PAY-010-201 (g) $row: $name", async (row) => {
    const h = createClosureHarness();
    row.arrange(h);
    const result = await closeInCorrelation(h, row, h.rig.logger);
    expect(["UNPAID_AND_CLOSED", "UNRESOLVED", "PAID"]).toContain(result);
    const calls = h.rig.of(CALL);
    // One record per Provider call, success included: the lookups and the expire (also the one that was never sent).
    expect(calls).toHaveLength(h.double.calls.length + (row.notSent ? 1 : 0));
    expect(calls.length).toBeGreaterThanOrEqual(2);
    const expire = calls[1] ?? {};
    const { error_code, timeout, ...rest } = row.expected;
    expect(expire, row.name).toMatchObject({
      event_name: CALL,
      provider: "STRIPE",
      is_retry: false,
      target_type: "CHECKOUT_ATTEMPT",
      target_ref: ATTEMPT_REF,
      ...CORRELATION,
      ...rest,
      ...(error_code ? { error_code } : {}),
    });
    if (!error_code) expect(expire).not.toHaveProperty("error_code");
    expect(Number.isInteger(expire.duration_ms) && (expire.duration_ms as number) >= 0).toBe(true);
    // Q-4: the key is not logged raw and no fingerprint is added; no attempt number, no cause.
    for (const absent of [
      "provider_idempotency_fp",
      "attempt_number",
      "business_cause_ref",
      "control_category",
    ])
      expect(expire, absent).not.toHaveProperty(absent);
    // The lookups keep their record as it is (OBS-PAY-010: no target).
    for (const lookup of [calls[0], calls[2]].filter((call) => call !== undefined)) {
      expect(lookup).toMatchObject({ provider: "STRIPE", is_retry: false, ...CORRELATION });
      expect(lookup).not.toHaveProperty("target_type");
      expect(lookup).not.toHaveProperty("target_ref");
    }
    // reliability.timeout.occurred only for a deadline of this call, right after its provider_call, same class and duration.
    const timeouts = h.rig.of(TIMEOUT);
    if (timeout) {
      expect(timeouts, row.name).toHaveLength(1);
      expect(timeouts[0]).toMatchObject({
        level: "WARN",
        result: "FAILED",
        provider: "STRIPE",
        is_retry: false,
        failure_class: expire.failure_class,
        duration_ms: expire.duration_ms,
        ...CORRELATION,
      });
      const names = h.rig.records.map((record) => record.event_name);
      expect(names.indexOf(TIMEOUT)).toBe(names.indexOf(CALL, names.indexOf(CALL) + 1) + 1);
    } else expect(timeouts, row.name).toEqual([]);
    // Not a Security Control: nothing is fail-closed, nothing is refused by the schema; no UNKNOWN_RESULT event is opened (Q-7).
    expect(h.rig.of(FAIL_CLOSED_EVENT)).toEqual([]);
    expect(h.rig.violations).toEqual([]);
    expect(h.rig.records.map((record) => record.event_name)).not.toContain(
      "reliability.unknown_result.opened",
    );
    // Nothing of the key, the Session, the Provider's message or body, the Secret or the connection error is logged.
    for (const line of h.rig.lines) {
      for (const secret of [
        SECRET,
        EXPIRE_KEY_PREFIX,
        SESSION_ID,
        "Synthetic provider message",
        "fetch failed",
        "ECONN",
        "checkout.session",
        "<html>",
      ])
        expect(line, `${row.name}: ${secret}`).not.toContain(secret);
    }
  });

  // B17 (2) (F-1): an exception that is neither a Stripe error nor the deadline reaches invokeStripeWrite before any answer (the SDK is
  // replaced in these cases only, see `sdkOverride`; the lookups are stubs because the replaced client would also be theirs). The
  // record is the one of an unexpected internal exception: failure_class null, ERROR, FAILED, UNEXPECTED_INTERNAL_ERROR, no timeout
  // event; and the last lookup is still made once (the same as every other expire that did not confirm the closure).
  const SDK_FAILURES: [string, () => (...args: unknown[]) => unknown][] = [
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
  ];
  it.each(SDK_FAILURES)(
    "TC-OBS-PAY-010-201 (g) B17 (2): %s: one provider_call with failure_class null, ERROR, FAILED, UNEXPECTED_INTERNAL_ERROR, no timeout event, one last lookup",
    async (_name, install) => {
      sdkOverride.current = install();
      const h = createClosureHarness();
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
      };
      const closer = createStripeCheckoutCloser(
        SECRET,
        lookup as unknown as PaymentLookup,
        h.rig.logger,
        h.double.asFetch(),
        { now: () => Date.now() },
      );
      const result = await withLogCorrelation(
        () => CORRELATION,
        () => drive(vi, closer.closeUnpaidCheckout(closeRequest())),
      );
      expect(result).toEqual({ kind: "UNRESOLVED" });
      expect(lookup.checkout).toHaveBeenCalledTimes(2);
      expect(h.double.calls).toEqual([]);
      const calls = h.rig.of(CALL);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        event_name: CALL,
        provider: "STRIPE",
        is_retry: false,
        target_type: "CHECKOUT_ATTEMPT",
        target_ref: ATTEMPT_REF,
        ...CORRELATION,
        failure_class: null,
        level: "ERROR",
        result: "FAILED",
        error_code: "UNEXPECTED_INTERNAL_ERROR",
      });
      expect(h.rig.of(TIMEOUT)).toEqual([]);
      expect(h.rig.of(FAIL_CLOSED_EVENT)).toEqual([]);
      expect(h.rig.violations).toEqual([]);
      for (const line of h.rig.lines)
        for (const forbidden of [
          SECRET,
          EXPIRE_KEY_PREFIX,
          SESSION_ID,
          "synthetic non-stripe failure",
        ])
          expect(line, forbidden).not.toContain(forbidden);
    },
  );

  it("TC-OBS-PAY-010-201 (g) a logger that refuses or throws changes no answer: the same results for every row", async () => {
    for (const row of ROWS) {
      const normal = createClosureHarness();
      row.arrange(normal);
      const expected = await closeInCorrelation(normal, row, normal.rig.logger);
      for (const logger of [refusingLogger, createStripeLogRig({ throwAlways: true }).logger]) {
        const h = createClosureHarness();
        row.arrange(h);
        expect(await closeInCorrelation(h, row, logger), row.name).toBe(expected);
        expect(h.double.calls.length, row.name).toBe(normal.double.calls.length);
      }
    }
  });

  it("TC-OBS-PAY-010-201 (g) outside any correlation the IDs are left out; a closure that is decided by the first lookup writes the one record of that lookup only", async () => {
    const h = createClosureHarness({ seed: CLOSED_STATE });
    expect(await close(h)).toBe("UNPAID_AND_CLOSED");
    expect(h.rig.of(CALL)).toHaveLength(1);
    expect(h.rig.of(CALL)[0]).not.toHaveProperty("target_type");
    expect(h.rig.of(CALL)[0]).not.toHaveProperty("request_id");
    const open = createClosureHarness();
    await close(open);
    expect(open.rig.of(CALL)).toHaveLength(2);
    for (const record of open.rig.of(CALL)) {
      expect(record).not.toHaveProperty("request_id");
      expect(record).not.toHaveProperty("operation_id");
    }
  });
});
