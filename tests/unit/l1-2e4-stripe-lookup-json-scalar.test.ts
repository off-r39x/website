// PR-L1-2e-4 C5 (TC-OBS-PAY-010-202, TC-OBS-PAY-010-203; G1 unit): a Stripe lookup (createStripeLookup: checkout(id) and refund(id))
// whose response body is a JSON scalar (`true`, `1`, `"..."`, `null`) settles at once as a TEMPORARY_FAILURE with one provider_call
// record (STRIPE_INVALID_RESPONSE), and it leaves no unhandled rejection. SPEC-160 OBS-PAY-010 (a response whose shape does not match
// is a failure of the lookup recorded by the same event; a lookup is never a Security Control), SPEC-150 section 9 (a read-only lookup
// ends as a temporary failure inside 10 seconds), SPEC-150 REL-GEN-003 (a Provider's bad response is a Provider failure, not the end
// of the process), OBS-PAY-002 (no body or Secret in a log), TST-OBS-001. The plan's user decision U-1 (v1.2): the lookup reads the
// body first and does not hand a scalar to the SDK, whose response handler throws inside a promise callback nobody awaits (an
// unhandled rejection that ends the API process and leaves the lookup waiting for its deadline).
//
// The expectations come from the plan (D-9, TC-OBS-PAY-010-202 / 203) and the specifications, not from an implementation. Real timers:
// a lookup that does not settle by itself would wait its 10 second deadline, so each case is bounded to 5 seconds of its own and the
// case timeout is 15 seconds (before the fix the scalar cases wait the deadline, record STRIPE_TIMEOUT and fail; they also make
// vitest report an unhandled error). JSON `null` is a scalar here, as in the creation path (`inspectBody` of same-key-write.ts,
// TC-REL-GEN-008-002); its record changes from UNEXPECTED_INTERNAL_ERROR / ERROR to STRIPE_INVALID_RESPONSE / WARN (plan O-9).
// Synthetic data only.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStripeLookup } from "../../packages/providers/stripe/src/index.ts";
import {
  createStripeLogRig,
  FAIL_CLOSED_EVENT,
  SYNTHETIC_API_KEY,
} from "../harness/providers/stripe-log-rig.ts";

type Method = "checkout" | "refund";
const EVENT = {
  checkout: "payment.checkout.provider_call",
  refund: "refund.provider_call",
} as const;
const OTHER_EVENT = {
  checkout: "refund.provider_call",
  refund: "payment.checkout.provider_call",
} as const;
const ID = {
  checkout: "cs_test_synthetic0000000001",
  refund: "re_test_synthetic0000000001",
} as const;
const TEXT = { checkout: "cs_test_text", refund: "re_test_text" } as const;
const TIMEOUT_EVENT = "reliability.timeout.occurred";
const MESSAGE = "Synthetic provider message";
const CASE_TIMEOUT_MS = 15_000;
/** A lookup that settles by itself ends far before its own 10 second deadline. */
const SETTLES_WITHIN_MS = 5_000;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const json = (status: number, body: string): Response =>
  new Response(body, { status, headers: { "content-type": "application/json" } });

interface Scalar {
  readonly name: string;
  readonly status: number;
  readonly body: (method: Method) => string;
}
const SCALARS: readonly Scalar[] = [
  { name: "a 200 whose body is true", status: 200, body: () => "true" },
  { name: "a 200 whose body is 1", status: 200, body: () => "1" },
  { name: "a 200 whose body is a string", status: 200, body: (m) => JSON.stringify(TEXT[m]) },
  { name: "a 200 whose body is null", status: 200, body: () => "null" },
  { name: "a 404 whose body is true", status: 404, body: () => "true" },
  { name: "a 503 whose body is true", status: 503, body: () => "true" },
];

/** Runs one lookup with the unhandled-rejection listener of the case on and the recording logger of the real log schema. */
async function lookupOnce(method: Method, respond: () => Response) {
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => rejections.push(reason);
  process.on("unhandledRejection", onRejection);
  try {
    const rig = createStripeLogRig();
    const transport = vi.fn(async () => respond());
    const lookup = createStripeLookup(SYNTHETIC_API_KEY, rig.logger, transport as typeof fetch);
    const startedAt = Date.now();
    const result = await lookup[method](ID[method]);
    const elapsed = Date.now() - startedAt;
    // One turn of the event loop: an unhandled rejection is reported after the microtasks of the response were run.
    await new Promise<void>((resolve) => setImmediate(resolve));
    return { rig, result, elapsed, calls: transport.mock.calls.length, rejections };
  } finally {
    process.off("unhandledRejection", onRejection);
  }
}

/** The cases of one lookup; the caller opens the `describe` whose title names the Test Case ID (the validator reads it there). */
function defineCases(testCaseId: string, method: Method): void {
  it.each(SCALARS)(
    `${testCaseId} $name: TEMPORARY_FAILURE with one STRIPE_INVALID_RESPONSE record, one transport call, no unhandled rejection, no wait for the deadline, no timeout event`,
    async ({ status, body }) => {
      const run = await lookupOnce(method, () => json(status, body(method)));
      expect(run.result).toEqual({ kind: "TEMPORARY_FAILURE" });
      expect(run.calls).toBe(1);
      expect(run.rejections).toEqual([]);
      expect(run.elapsed).toBeLessThan(SETTLES_WITHIN_MS);
      // Exactly one record of the lookup; it is a failure of a lookup, never a Security Control or a deadline.
      const calls = run.rig.of(EVENT[method]);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        event_name: EVENT[method],
        provider: "STRIPE",
        is_retry: false,
        level: "WARN",
        result: "FAILED",
        failure_class: "TEMPORARY_FAILURE",
        error_code: "STRIPE_INVALID_RESPONSE",
      });
      const duration = calls[0]?.duration_ms;
      expect(Number.isInteger(duration) && (duration as number) < 10_000).toBe(true);
      expect(calls[0]).not.toHaveProperty("target_type");
      expect(calls[0]).not.toHaveProperty("target_ref");
      expect(run.rig.of(OTHER_EVENT[method])).toEqual([]);
      expect(run.rig.of(TIMEOUT_EVENT)).toEqual([]);
      expect(run.rig.of(FAIL_CLOSED_EVENT)).toEqual([]);
      expect(run.rig.violations).toEqual([]);
      expect(run.rig.records).toHaveLength(1);
      // Nothing of the body or the Secret is logged.
      for (const line of run.rig.lines) {
        expect(line).not.toContain(TEXT[method]);
        expect(line).not.toContain(SYNTHETIC_API_KEY);
      }
    },
    CASE_TIMEOUT_MS,
  );

  it(
    `${testCaseId} a scalar is settled the same way twice in a row (the lookup keeps no state of the first one) and a logger that throws changes nothing`,
    async () => {
      for (const _ of [1, 2]) {
        const run = await lookupOnce(method, () => json(200, "true"));
        expect(run.result).toEqual({ kind: "TEMPORARY_FAILURE" });
        expect(run.rejections).toEqual([]);
        expect(run.rig.of(EVENT[method])).toHaveLength(1);
      }
      const rejections: unknown[] = [];
      const onRejection = (reason: unknown) => rejections.push(reason);
      process.on("unhandledRejection", onRejection);
      try {
        const broken = createStripeLogRig({ throwAlways: true });
        const lookup = createStripeLookup(SYNTHETIC_API_KEY, broken.logger, (async () =>
          json(200, "1")) as typeof fetch);
        expect(await lookup[method](ID[method])).toEqual({ kind: "TEMPORARY_FAILURE" });
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(rejections).toEqual([]);
      } finally {
        process.off("unhandledRejection", onRejection);
      }
    },
    CASE_TIMEOUT_MS,
  );

  // Regression controls of the plan's D-9 table: a body that is cut or stalled keeps its own result and record (the fix reads the
  // body first and must not change how a failure of the body is classified).
  it(
    `${testCaseId} a body cut after its first chunk (ECONNRESET) is TEMPORARY_FAILURE STRIPE_CONNECTION_ERROR with one transport call, no timeout event, no unhandled rejection`,
    async () => {
      const rejections: unknown[] = [];
      const onRejection = (reason: unknown) => rejections.push(reason);
      process.on("unhandledRejection", onRejection);
      try {
        const rig = createStripeLogRig();
        let pulls = 0;
        const transport = vi.fn(async () => {
          const body = new ReadableStream<Uint8Array>({
            pull(controller) {
              pulls += 1;
              if (pulls === 1) {
                controller.enqueue(new TextEncoder().encode('{"id":'));
                return;
              }
              controller.error(Object.assign(new Error("synthetic reset"), { code: "ECONNRESET" }));
            },
          });
          return new Response(body, {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        });
        const lookup = createStripeLookup(SYNTHETIC_API_KEY, rig.logger, transport as typeof fetch);
        expect(await lookup[method](ID[method])).toEqual({ kind: "TEMPORARY_FAILURE" });
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(transport).toHaveBeenCalledTimes(1);
        expect(rejections).toEqual([]);
        const calls = rig.of(EVENT[method]);
        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({
          level: "WARN",
          result: "FAILED",
          failure_class: "TEMPORARY_FAILURE",
          error_code: "STRIPE_CONNECTION_ERROR",
        });
        expect(rig.of(TIMEOUT_EVENT)).toEqual([]);
        expect(rig.of(FAIL_CLOSED_EVENT)).toEqual([]);
        expect(rig.violations).toEqual([]);
        for (const line of rig.lines) expect(line).not.toContain(SYNTHETIC_API_KEY);
      } finally {
        process.off("unhandledRejection", onRejection);
      }
    },
    CASE_TIMEOUT_MS,
  );

  it(
    `${testCaseId} a body that never ends is TEMPORARY_FAILURE STRIPE_TIMEOUT at the 10 second deadline with exactly one reliability.timeout.occurred`,
    async () => {
      const rejections: unknown[] = [];
      const onRejection = (reason: unknown) => rejections.push(reason);
      process.on("unhandledRejection", onRejection);
      vi.useFakeTimers();
      try {
        const rig = createStripeLogRig();
        const transport = vi.fn(async (_input: unknown, init?: RequestInit) => {
          const signal = init?.signal;
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              const fail = () =>
                controller.error(
                  Object.assign(new Error("synthetic abort"), { name: "AbortError" }),
                );
              if (signal?.aborted) fail();
              else signal?.addEventListener("abort", fail, { once: true });
            },
          });
          return new Response(body, {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        });
        const lookup = createStripeLookup(SYNTHETIC_API_KEY, rig.logger, transport as typeof fetch);
        const pending = lookup[method](ID[method]);
        await vi.advanceTimersByTimeAsync(10_001);
        expect(await pending).toEqual({ kind: "TEMPORARY_FAILURE" });
        vi.useRealTimers();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(rejections).toEqual([]);
        const calls = rig.of(EVENT[method]);
        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({
          level: "WARN",
          result: "FAILED",
          failure_class: "TEMPORARY_FAILURE",
          error_code: "STRIPE_TIMEOUT",
        });
        expect(rig.of(TIMEOUT_EVENT)).toHaveLength(1);
        expect(rig.of(FAIL_CLOSED_EVENT)).toEqual([]);
        expect(rig.violations).toEqual([]);
        for (const line of rig.lines) expect(line).not.toContain(SYNTHETIC_API_KEY);
      } finally {
        process.off("unhandledRejection", onRejection);
      }
    },
    CASE_TIMEOUT_MS,
  );

  // The same lookup for everything that is not a scalar keeps its result and its record (a control for the fix).
  it(`${testCaseId} a body that is a valid object is FOUND with one SUCCESS record, as before`, async () => {
    const run = await lookupOnce(method, () =>
      json(
        200,
        JSON.stringify(
          method === "checkout"
            ? { id: ID.checkout, status: "complete", payment_status: "paid" }
            : { id: ID.refund, status: "succeeded" },
        ),
      ),
    );
    expect(run.result).toEqual(
      method === "checkout"
        ? { kind: "FOUND", id: ID.checkout, status: "complete", paymentStatus: "paid", url: null }
        : { kind: "FOUND", id: ID.refund, status: "succeeded" },
    );
    expect(run.rejections).toEqual([]);
    expect(run.rig.of(EVENT[method])).toHaveLength(1);
    expect(run.rig.of(EVENT[method])[0]).toMatchObject({
      level: "INFO",
      result: "SUCCESS",
      failure_class: "SUCCESS",
    });
    expect(run.rig.records).toHaveLength(1);
  });

  it(`${testCaseId} a 200 whose body is not JSON is TEMPORARY_FAILURE STRIPE_INVALID_RESPONSE, as before (it is not a scalar)`, async () => {
    const run = await lookupOnce(method, () => json(200, "not json"));
    expect(run.result).toEqual({ kind: "TEMPORARY_FAILURE" });
    expect(run.rejections).toEqual([]);
    expect(run.rig.of(EVENT[method])).toHaveLength(1);
    expect(run.rig.of(EVENT[method])[0]).toMatchObject({
      level: "WARN",
      result: "FAILED",
      failure_class: "TEMPORARY_FAILURE",
      error_code: "STRIPE_INVALID_RESPONSE",
    });
    expect(run.rig.of(TIMEOUT_EVENT)).toEqual([]);
  });

  it(`${testCaseId} a 404 whose body is a Stripe error object is BLOCKED STRIPE_REQUEST_REJECTED, and a 503 is TEMPORARY_FAILURE STRIPE_SERVER_ERROR, as before`, async () => {
    const refused = await lookupOnce(method, () =>
      json(404, JSON.stringify({ error: { type: "invalid_request_error", message: MESSAGE } })),
    );
    expect(refused.result).toEqual({ kind: "BLOCKED" });
    expect(refused.rejections).toEqual([]);
    expect(refused.rig.of(EVENT[method])[0]).toMatchObject({
      level: "WARN",
      result: "FAILED",
      failure_class: "PERMANENT_FAILURE",
      error_code: "STRIPE_REQUEST_REJECTED",
    });
    const unavailable = await lookupOnce(method, () =>
      json(503, JSON.stringify({ error: { type: "api_error", message: MESSAGE } })),
    );
    expect(unavailable.result).toEqual({ kind: "TEMPORARY_FAILURE" });
    expect(unavailable.rig.of(EVENT[method])[0]).toMatchObject({
      failure_class: "TEMPORARY_FAILURE",
      error_code: "STRIPE_SERVER_ERROR",
    });
    for (const run of [refused, unavailable])
      for (const line of run.rig.lines) expect(line).not.toContain(MESSAGE);
  });
}

describe("TC-OBS-PAY-010-202 a Checkout Session lookup whose body is a JSON scalar is a temporary failure at once and leaves no unhandled rejection (OBS-PAY-010, SPEC-150 section 9, REL-GEN-003, OBS-PAY-002)", () => {
  defineCases("TC-OBS-PAY-010-202", "checkout");
});
describe("TC-OBS-PAY-010-203 a Refund lookup whose body is a JSON scalar is a temporary failure at once and leaves no unhandled rejection (OBS-PAY-010, SPEC-150 section 9, REL-GEN-003, OBS-PAY-002)", () => {
  defineCases("TC-OBS-PAY-010-203", "refund");
});
