// PR-L1-3c C1-a (Q2 = A, Q6): re-using an Active Checkout returns the URL of the Session read back from Stripe
// (SPEC-110 section 29 step 3, read-only retrieve), and the Checkout provider_call records carry the correlation of the
// operation that called them (OBS-PAY-010, OBS-GEN-002).
// Written before the implementation: the lookup does not return `url` yet and the creator's provider_call is not
// correlated yet. Synthetic data only; sk_test_ is a placeholder, never a real key.
import { describe, expect, it } from "vitest";
import { withLogCorrelation } from "../../packages/observability/src/index.ts";
import { createStripeLookup } from "../../packages/providers/stripe/src/index.ts";
import { createHarness, validRequest } from "../harness/providers/stripe-checkout-support.ts";
import {
  createStripeLogRig,
  SYNTHETIC_API_KEY,
  SYNTHETIC_EXECUTION_ID,
  SYNTHETIC_REQUEST_ID,
} from "../harness/providers/stripe-log-rig.ts";

const SESSION_ID = "cs_test_synthetic1";
const CHECKOUT_URL = "https://checkout.stripe.com/c/pay/cs_test_synthetic1";
const EVENT = "payment.checkout.provider_call";
const CORRELATION = {
  request_id: SYNTHETIC_REQUEST_ID,
  operation_id: "API-CHK-001",
  operation_execution_id: SYNTHETIC_EXECUTION_ID,
} as const;

function session(extra: Record<string, unknown>): Response {
  return Response.json({
    id: SESSION_ID,
    object: "checkout.session",
    status: "open",
    payment_status: "unpaid",
    url: CHECKOUT_URL,
    ...extra,
  });
}

/** The `url` of a lookup answer, or undefined when the answer has none (it has none before C4-a). */
function urlOf(answer: object): unknown {
  return "url" in answer ? answer.url : undefined;
}

describe("PR-L1-3c createStripeLookup().checkout() url", () => {
  it("TC-OBS-PAY-010-301 an open Session returns its url", async () => {
    const rig = createStripeLogRig();
    const lookup = createStripeLookup(SYNTHETIC_API_KEY, rig.logger, async () => session({}));
    const answer = await lookup.checkout(SESSION_ID);
    expect(answer).toMatchObject({ kind: "FOUND", id: SESSION_ID, status: "open" });
    expect(urlOf(answer)).toBe(CHECKOUT_URL);
    expect(rig.of(EVENT)).toHaveLength(1);
  });

  it("TC-OBS-PAY-010-301 a Session that is not open, or has no url, returns url null (the caller treats it as not usable)", async () => {
    const cases: readonly [string, Record<string, unknown>, string | null][] = [
      ["complete", { status: "complete", payment_status: "paid" }, "complete"],
      ["expired", { status: "expired" }, "expired"],
      ["open without url", { url: null }, "open"],
    ];
    for (const [name, extra, status] of cases) {
      const rig = createStripeLogRig();
      const lookup = createStripeLookup(SYNTHETIC_API_KEY, rig.logger, async () => session(extra));
      const answer = await lookup.checkout(SESSION_ID);
      expect(answer, name).toMatchObject({ kind: "FOUND", id: SESSION_ID, status });
      // `url: null` is an answer; a missing property is not (the Session is still found).
      expect(urlOf(answer), name).toBeNull();
      expect(rig.of(EVENT), name).toHaveLength(1);
    }
  });

  it("TC-OBS-PAY-010-301 an open Session whose url is not a Checkout URL is an invalid response (a temporary failure, one FAILED provider_call), not a Session to re-use", async () => {
    const malformed: readonly string[] = [
      "http://checkout.stripe.test/c/pay/synthetic",
      " https://checkout.stripe.com/c/pay/cs_test_synthetic1",
      "https://checkout.stripe.com/c/pay/cs test",
      "https:checkout.stripe.com/c/pay/cs_test_synthetic1",
      "https://user@checkout.example.com/c/pay/cs_test_synthetic1",
      "javascript:alert(1)",
      "",
    ];
    for (const url of malformed) {
      const rig = createStripeLogRig();
      const lookup = createStripeLookup(SYNTHETIC_API_KEY, rig.logger, async () =>
        session({ url }),
      );
      const answer = await lookup.checkout(SESSION_ID);
      expect(answer, JSON.stringify(url)).toEqual({ kind: "TEMPORARY_FAILURE" });
      const records = rig.of(EVENT);
      expect(records, JSON.stringify(url)).toHaveLength(1);
      expect(records[0], JSON.stringify(url)).toMatchObject({
        result: "FAILED",
        error_code: "STRIPE_INVALID_RESPONSE",
      });
      expect(JSON.stringify(records), JSON.stringify(url)).not.toContain("checkout.stripe");
    }
  });

  it("TC-OBS-PAY-010-301 the lookup provider_call takes the calling operation's correlation and never contains the url", async () => {
    const rig = createStripeLogRig();
    const lookup = createStripeLookup(SYNTHETIC_API_KEY, rig.logger, async () => session({}));
    const answer = await withLogCorrelation(
      () => CORRELATION,
      () => lookup.checkout(SESSION_ID),
    );
    expect(urlOf(answer)).toBe(CHECKOUT_URL);
    const records = rig.of(EVENT);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      ...CORRELATION,
      level: "INFO",
      result: "SUCCESS",
      provider: "STRIPE",
    });
    for (const line of rig.lines) {
      expect(line).not.toContain(CHECKOUT_URL);
      expect(line).not.toContain(SESSION_ID);
      expect(line).not.toContain(SYNTHETIC_API_KEY);
    }
  });
});

describe("PR-L1-3c createCheckoutSession provider_call correlation (Q6 = A)", () => {
  it("TC-OBS-PAY-010-301 the creator's provider_call carries request_id and the calling operation, and no secret or url", async () => {
    const harness = createHarness({ withLogger: true });
    const result = await withLogCorrelation(
      () => CORRELATION,
      () => harness.creator.createCheckoutSession(validRequest()),
    );
    expect(result.kind).toBe("SUCCEEDED");
    const records = harness.logLines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((record) => record.event_name === EVENT);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      ...CORRELATION,
      level: "INFO",
      result: "SUCCESS",
      provider: "STRIPE",
      target_type: "CHECKOUT_ATTEMPT",
    });
    for (const line of harness.logLines) {
      expect(line).not.toContain("checkout.stripe.com");
      expect(line).not.toContain("sk_test_");
    }
  });

  it("TC-OBS-PAY-010-301 outside any correlation the creator's provider_call is written without the three IDs", async () => {
    const harness = createHarness({ withLogger: true });
    const result = await harness.creator.createCheckoutSession(validRequest());
    expect(result.kind).toBe("SUCCEEDED");
    const [record] = harness.logLines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(record).toMatchObject({ event_name: EVENT });
    for (const key of ["request_id", "operation_id", "operation_execution_id"])
      expect(record).not.toHaveProperty(key);
  });
});
