// PR-L1-2e-4 C1 (TC-PAY-CHK-009-302, G1 unit): the creation of a Checkout Session never enables the recovery of an expired Session
// (SPEC-070 §11 "after_expiration.recovery", PAY-CHK-009, PAY-FLR-002, UCR-150-010, SPEC-170 §32 (i)). A recovered Session would be a
// second payable Session for the same Order, which the cancellation of an unpaid Order (API-ORD-002) could not close. The creation
// adapter of PR-L1-3a already satisfies this; the case fixes it so a later parameter cannot break it unnoticed. The Stripe double of
// tests/harness/providers/stripe-double.ts is used as it is; synthetic data only.
import { describe, expect, it } from "vitest";
import {
  createHarness,
  IDEMPOTENCY_KEY,
  validRequest,
} from "../harness/providers/stripe-checkout-support.ts";

/** The names of the top-level fields of a form (`line_items[0][quantity]` is `line_items`). */
const topLevel = (form: Readonly<Record<string, string>>): string[] =>
  [...new Set(Object.keys(form).map((name) => name.split("[")[0] ?? name))].sort();

const EXPECTED_FIELDS = [
  "adaptive_pricing",
  "allowed_payment_method_types",
  "cancel_url",
  "client_reference_id",
  "expires_at",
  "line_items",
  "metadata",
  "mode",
  "success_url",
].sort();

describe("TC-PAY-CHK-009-302 the creation of a Checkout Session does not send after_expiration (SPEC-070 §11, PAY-CHK-009, PAY-FLR-002, UCR-150-010)", () => {
  it("TC-PAY-CHK-009-302 (i) the first request and the same-key replay carry no after_expiration field, and their top-level fields are exactly the specified ones", async () => {
    // The answer of the first request is lost, so the creator sends the same key and params again.
    const harness = createHarness({ sleep: async () => {} });
    harness.double.inject({ point: "accepted_then_response_lost", mode: "reset" }, 1);
    const result = await harness.creator.createCheckoutSession(validRequest());
    expect(result.kind).toBe("SUCCEEDED");
    expect(result.invocations).toBe(2);
    expect(harness.double.requests).toHaveLength(2);
    for (const request of harness.double.requests) {
      expect(request.idempotencyKey).toBe(IDEMPOTENCY_KEY);
      expect(
        Object.keys(request.form).filter((name) => name.startsWith("after_expiration")),
      ).toEqual([]);
      expect(topLevel(request.form)).toEqual(EXPECTED_FIELDS);
      expect(request.rawBody).not.toContain("after_expiration");
      expect(request.rawBody).not.toContain("recovery");
    }
  });

  it("TC-PAY-CHK-009-302 (i) a request that is sent once is the same: no after_expiration, and the fields are the specified ones", async () => {
    const harness = createHarness();
    const result = await harness.creator.createCheckoutSession(validRequest());
    expect(result.kind).toBe("SUCCEEDED");
    expect(harness.double.requests).toHaveLength(1);
    expect(topLevel(harness.double.requests[0]?.form ?? {})).toEqual(EXPECTED_FIELDS);
  });
});
