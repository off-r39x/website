// PR-L1-4c-1 (G5 security, no database): signature_secret_slot on the refusals the Stripe Webhook verifier writes after
// the signature verified (SPEC-160 OBS-WHK-005, OBS-SEC-012 items 2 to 4 and the livemode mismatch, OBS-WHK-001,
// SPEC-180 §30.2). CURRENT when the current secret verified the request, PREVIOUS when the previous one did; a request
// whose signature was not verified carries no slot. Every record goes through the real log schema. Synthetic data only.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withLogCorrelation } from "../../packages/observability/src/index.ts";
import { createStripeWebhookVerifier } from "../../packages/providers/stripe/src/index.ts";
import {
  createStripeLogRig,
  FAIL_CLOSED_EVENT,
  SYNTHETIC_API_KEY,
  SYNTHETIC_EXECUTION_ID,
  SYNTHETIC_REQUEST_ID,
} from "../harness/providers/stripe-log-rig.ts";
import {
  checkoutCompletedEvent,
  rawOf,
  sign,
  signWithBoth,
  TEST_NOW,
  WEBHOOK_SECRET_CURRENT,
  WEBHOOK_SECRET_OTHER,
  WEBHOOK_SECRET_PREVIOUS,
} from "../harness/providers/stripe-webhook-events.ts";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(TEST_NOW * 1000));
});
afterEach(() => {
  vi.useRealTimers();
});

const correlation = () => ({
  request_id: SYNTHETIC_REQUEST_ID,
  operation_id: "API-WHK-001",
  operation_execution_id: SYNTHETIC_EXECUTION_ID,
});

const AFTER_VERIFICATION = [
  {
    name: "a body that is not JSON",
    raw: "synthetic body, not JSON",
    code: "WEBHOOK_EVENT_INVALID",
  },
  {
    name: "a value that is not a provider event",
    raw: rawOf(checkoutCompletedEvent({ object: "other" })),
    code: "WEBHOOK_EVENT_INVALID",
  },
  {
    name: "an Event with an account",
    raw: rawOf(checkoutCompletedEvent({ account: "acct_synthetic0001" })),
    code: "WEBHOOK_EVENT_INVALID",
  },
  {
    name: "a livemode mismatch",
    raw: rawOf(checkoutCompletedEvent({ livemode: true })),
    code: "STRIPE_MODE_MISMATCH",
  },
] as const;

const SLOTS = [
  { slot: "CURRENT", secret: WEBHOOK_SECRET_CURRENT },
  { slot: "PREVIOUS", secret: WEBHOOK_SECRET_PREVIOUS },
] as const;

function verifyOnce(body: unknown, signature: string) {
  const rig = createStripeLogRig();
  const verifier = createStripeWebhookVerifier(
    SYNTHETIC_API_KEY,
    { current: WEBHOOK_SECRET_CURRENT, previous: WEBHOOK_SECRET_PREVIOUS },
    "test",
    rig.logger,
  );
  const result = withLogCorrelation(correlation, () => verifier.verify(body as never, signature));
  return { rig, result };
}

function expectNoSecretInLogs(lines: readonly string[], signature: string, label: string): void {
  const hexes = [...signature.matchAll(/v1=([0-9a-f]+)/g)].map((match) => match[1] as string);
  for (const line of lines)
    for (const forbidden of [
      ...hexes,
      WEBHOOK_SECRET_CURRENT,
      WEBHOOK_SECRET_PREVIOUS,
      WEBHOOK_SECRET_OTHER,
      "buyer@example.com",
      "acct_synthetic0001",
    ])
      expect(line, label).not.toContain(forbidden);
}

describe("TC-OBS-WHK-005-001 a refusal after signature verification carries signature_secret_slot, one that never verified does not (OBS-WHK-005, OBS-SEC-012, OBS-WHK-001)", () => {
  it.each(SLOTS)(
    "TC-OBS-WHK-005-001 every refusal after verification with the $slot secret carries signature_secret_slot $slot",
    ({ slot, secret }) => {
      for (const { name, raw, code } of AFTER_VERIFICATION) {
        const signature = sign(raw, secret);
        const { rig, result } = verifyOnce(Buffer.from(raw), signature);
        expect(result, name).toBeNull();
        expect(rig.records, name).toHaveLength(1);
        expect(rig.of(FAIL_CLOSED_EVENT)[0], name).toMatchObject({
          control_category: "webhook_signature",
          error_code: code,
          signature_secret_slot: slot,
        });
        expectNoSecretInLogs(rig.lines, signature, name);
      }
    },
  );

  it("TC-OBS-WHK-005-001 a header that verifies with both secrets is CURRENT", () => {
    for (const { name, raw } of AFTER_VERIFICATION) {
      const { rig } = verifyOnce(
        Buffer.from(raw),
        signWithBoth(raw, WEBHOOK_SECRET_PREVIOUS, WEBHOOK_SECRET_CURRENT),
      );
      expect(rig.of(FAIL_CLOSED_EVENT)[0], name).toMatchObject({
        signature_secret_slot: "CURRENT",
      });
    }
  });

  it("TC-OBS-WHK-005-001 a request whose signature did not verify carries no slot, even when its body is one that would be refused after verification", () => {
    for (const { name, raw } of AFTER_VERIFICATION) {
      const refusals: [string, unknown, string][] = [
        ["another secret", Buffer.from(raw), sign(raw, WEBHOOK_SECRET_OTHER)],
        [
          "outside the tolerance",
          Buffer.from(raw),
          sign(raw, WEBHOOK_SECRET_PREVIOUS, TEST_NOW - 301),
        ],
        ["a malformed header", Buffer.from(raw), "invalid"],
        // The input is not raw bytes: the signature was never evaluated (OBS-SEC-012 item 1).
        ["an input that is not bytes", raw, sign(raw, WEBHOOK_SECRET_CURRENT)],
      ];
      for (const [kind, body, signature] of refusals) {
        const label = `${name} / ${kind}`;
        const { rig, result } = verifyOnce(body, signature);
        expect(result, label).toBeNull();
        expect(rig.of(FAIL_CLOSED_EVENT), label).toHaveLength(1);
        expect(rig.of(FAIL_CLOSED_EVENT)[0], label).not.toHaveProperty("signature_secret_slot");
        expectNoSecretInLogs(rig.lines, signature, label);
      }
    }
  });
});
