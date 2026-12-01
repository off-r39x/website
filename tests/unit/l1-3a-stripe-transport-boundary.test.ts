// PR-L1-3a: the SDK re-sends once on a top-level ECONNRESET/EPIPE error code even with maxNetworkRetries 0
// (stripe 23 RequestSender._shouldRetry). The transport boundary in packages/providers/stripe must hide that code on
// every path so the same-key loop stays the only retry layer (REL-RTY-006).
import { describe, expect, it, vi } from "vitest";
import {
  createStripeCheckoutCreator,
  createStripeLookup,
} from "../../packages/providers/stripe/src/index.ts";
import { validRequest } from "../harness/providers/stripe-checkout-support.ts";

const SECRET = "sk_test_synthetic";
const networkError = (code: string) => Object.assign(new Error("socket hang up"), { code });

describe("PR-L1-3a transport boundary", () => {
  for (const code of ["ECONNRESET", "EPIPE"] as const) {
    it(`TC-REL-RTY-006-003 lookup checkout(id) sends one request when the transport rejects with ${code}`, async () => {
      const transport = vi.fn(async () => {
        throw networkError(code);
      }) as unknown as typeof fetch;
      const result = await createStripeLookup(SECRET, undefined, transport).checkout(
        "cs_synthetic",
      );
      expect(result).toEqual({ kind: "TEMPORARY_FAILURE" });
      expect(transport).toHaveBeenCalledTimes(1);
    });

    it(`TC-REL-RTY-006-003 lookup refund(id) sends one request when the transport rejects with ${code}`, async () => {
      const transport = vi.fn(async () => {
        throw networkError(code);
      }) as unknown as typeof fetch;
      const result = await createStripeLookup(SECRET, undefined, transport).refund("re_synthetic");
      expect(result).toEqual({ kind: "TEMPORARY_FAILURE" });
      expect(transport).toHaveBeenCalledTimes(1);
    });
  }

  const creatorFor = (transport: typeof fetch) =>
    createStripeCheckoutCreator(SECRET, "test", undefined, transport, {
      now: () => Date.now(),
      sleep: async () => {},
      random: () => 0.5,
    });

  for (const code of ["ECONNRESET", "EPIPE"] as const) {
    it(`TC-REL-RTY-006-003 a transport that throws ${code} synchronously (no Promise) causes no SDK re-send: calls = invocations, STRIPE_CONNECTION_ERROR`, async () => {
      const transport = vi.fn(() => {
        throw networkError(code);
      }) as unknown as typeof fetch;
      const result = await creatorFor(transport).createCheckoutSession(validRequest());
      expect(result).toMatchObject({
        kind: "UNKNOWN_RESULT",
        errorCode: "STRIPE_CONNECTION_ERROR",
      });
      expect(transport).toHaveBeenCalledTimes(result.invocations);
    });
  }

  it("TC-REL-RTY-006-003 a transport that rejects with an AbortError is still reported as POSSIBLY_REACHED / STRIPE_TIMEOUT", async () => {
    const transport = vi.fn(async () => {
      throw Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
    }) as unknown as typeof fetch;
    const result = await creatorFor(transport).createCheckoutSession(validRequest());
    expect(result).toMatchObject({ kind: "UNKNOWN_RESULT", errorCode: "STRIPE_TIMEOUT" });
    expect(transport).toHaveBeenCalledTimes(result.invocations);
  });
});
