// OBS-SEC-010 / OBS-SEC-011 / OBS-SEC-012 (SPEC-160 v2.10.0 section 22.2): every refusal of the Stripe Webhook verifier
// is one security.fail_closed.triggered record with control_category=webhook_signature and the Operation the verifier was
// called in; a log failure never changes the verdict (section 59 items 62, 73). The refusal itself (SEC-PAY-005..007,
// SEC-PAY-012) is unchanged. Refusals of a non-bytes input and of a malformed verified event are not covered here: the
// specification gives them no value yet.
import { describe, expect, it } from "vitest";
import { withLogCorrelation } from "../../packages/observability/src/index.ts";
import { createStripeWebhookVerifier } from "../../packages/providers/stripe/src/index.ts";
import {
  createStripeLogRig,
  FAIL_CLOSED_EVENT,
  refusingLogger,
  type StripeLogger,
  SYNTHETIC_API_KEY,
  SYNTHETIC_EXECUTION_ID,
  SYNTHETIC_REQUEST_ID,
  settle,
  signedHeader,
} from "../harness/providers/stripe-log-rig.ts";

const SECRET = "whsec_synthetic";
const eventRaw = (livemode: boolean): string =>
  `{ "id":"evt_synthetic", "object":"event", "type":"synthetic.test", "created":1, "livemode":${livemode}, "data":{"object":{"id":"synthetic"}} }`;
const RAW = eventRaw(false);
const now = () => Math.floor(Date.now() / 1000);

interface Input {
  readonly name: string;
  readonly raw: string;
  readonly signature: string;
  readonly level?: "WARN" | "ERROR";
  readonly error_code?: string;
  readonly accepted?: true;
}
const inputs = (): readonly Input[] => {
  const t = now();
  const invalid = { level: "WARN", error_code: "WEBHOOK_SIGNATURE_INVALID" } as const;
  return [
    { name: "other secret", raw: RAW, signature: signedHeader(RAW, "whsec_other", t), ...invalid },
    { name: "malformed header", raw: RAW, signature: "invalid", ...invalid },
    { name: "no v1 signature", raw: RAW, signature: `t=${t}`, ...invalid },
    { name: "no signature", raw: RAW, signature: undefined as never, ...invalid },
    // An empty v1 value makes the SDK's comparison throw a plain Error, still a signature refusal (review F-5).
    { name: "empty v1 signature", raw: RAW, signature: `t=${t},v1=`, ...invalid },
    { name: "v1 without a value", raw: RAW, signature: `t=${t},v1`, ...invalid },
    {
      name: "empty v1 next to a valid one",
      raw: RAW,
      signature: `${signedHeader(RAW, SECRET, t)},v1=`,
      ...invalid,
    },
    {
      name: "outside the tolerance",
      raw: RAW,
      signature: signedHeader(RAW, SECRET, t - 301),
      ...invalid,
    },
    {
      name: "livemode mismatch",
      raw: eventRaw(true),
      signature: signedHeader(eventRaw(true), SECRET, t),
      level: "ERROR",
      error_code: "STRIPE_MODE_MISMATCH",
    },
    { name: "verified", raw: RAW, signature: signedHeader(RAW, SECRET, t), accepted: true },
  ];
};
const VERIFIED = { id: "evt_synthetic", type: "synthetic.test", created: 1, livemode: false };
const correlation = () => ({
  request_id: SYNTHETIC_REQUEST_ID,
  operation_id: "API-WHK-001",
  operation_execution_id: SYNTHETIC_EXECUTION_ID,
});
const verifierOf = (logger?: StripeLogger) =>
  createStripeWebhookVerifier(SYNTHETIC_API_KEY, SECRET, "test", logger);
const verifyIn = (
  provider: () => Record<string, string | undefined>,
  verifier: ReturnType<typeof verifierOf>,
  input: Input,
) =>
  settle(() =>
    withLogCorrelation(provider, () => verifier.verify(Buffer.from(input.raw), input.signature)),
  );
const verifyOutside = (verifier: ReturnType<typeof verifierOf>, input: Input) =>
  settle(() => verifier.verify(Buffer.from(input.raw), input.signature));

describe("Stripe Webhook verifier fail-closed records", () => {
  it("TC-OBS-SEC-010-008 records each refusal once as webhook_signature with the calling Operation [OBS-SEC-010] [OBS-SEC-011]", async () => {
    for (const input of inputs()) {
      const rig = createStripeLogRig();
      const settled = await verifyIn(correlation, verifierOf(rig.logger), input);
      if (input.accepted) {
        // A verified event is returned as before and writes nothing.
        expect(settled, input.name).toEqual({ value: VERIFIED });
        expect(rig.calls, input.name).toBe(0);
        continue;
      }
      expect(settled, input.name).toEqual({ value: null });
      const records = rig.of(FAIL_CLOSED_EVENT);
      expect(records, input.name).toHaveLength(1);
      expect(rig.records, input.name).toHaveLength(1);
      expect(records[0], input.name).toMatchObject({
        control_category: "webhook_signature",
        operation_id: "API-WHK-001",
        operation_execution_id: SYNTHETIC_EXECUTION_ID,
        request_id: SYNTHETIC_REQUEST_ID,
        level: input.level,
        result: "REJECTED",
        failure_class: "SECURITY_FAILURE",
        error_code: input.error_code,
        provider: "STRIPE",
        is_retry: false,
      });
      for (const key of ["provider_event_ref", "actor_ref", "target_ref"])
        expect(records[0], `${input.name}: ${key}`).not.toHaveProperty(key);
      expect(rig.violations, input.name).toEqual([]);
      // Neither the signature, the secrets, the raw body nor the event reach a log.
      const header = typeof input.signature === "string" ? input.signature : "";
      const hex = header.split("v1=")[1]?.split(",")[0] || "synthetic-no-signature";
      for (const line of rig.lines)
        for (const forbidden of [
          hex,
          SECRET,
          SYNTHETIC_API_KEY,
          input.raw.trim(),
          "evt_synthetic",
          "synthetic.test",
          "whsec_other",
        ])
          expect(line, `${input.name}: ${forbidden}`).not.toContain(forbidden);
    }
    // A livemode mismatch is a configuration mismatch after a valid signature: written every time, never aggregated.
    const rig = createStripeLogRig();
    const verifier = verifierOf(rig.logger);
    const mismatch = inputs().find((i) => i.name === "livemode mismatch") as Input;
    for (let i = 0; i < 25; i++)
      expect(await verifyIn(correlation, verifier, mismatch)).toEqual({ value: null });
    expect(rig.of(FAIL_CLOSED_EVENT)).toHaveLength(25);
    expect(
      rig
        .of(FAIL_CLOSED_EVENT)
        .every((r) => r.level === "ERROR" && r.error_code === "STRIPE_MODE_MISMATCH"),
    ).toBe(true);
  });

  it("TC-OBS-SEC-010-009 writes nothing without an Operation and never changes the verdict when the logger fails [OBS-GEN-003] [OBS-SEC-011]", async () => {
    const all = inputs();
    const refused = all.filter((i) => !i.accepted);
    const baseline = new Map<string, unknown>();
    for (const input of all) baseline.set(input.name, await verifyOutside(verifierOf(), input));
    expect(baseline.get("verified")).toEqual({ value: VERIFIED });
    for (const input of refused)
      expect(baseline.get(input.name), input.name).toEqual({ value: null });

    // (a) outside every correlation and (b) a request_id without an Operation: the logger is not called.
    const requestOnly = () => ({ request_id: SYNTHETIC_REQUEST_ID });
    const outside = createStripeLogRig();
    const partial = createStripeLogRig();
    for (const input of refused) {
      expect(await verifyOutside(verifierOf(outside.logger), input), input.name).toEqual({
        value: null,
      });
      expect(await verifyIn(requestOnly, verifierOf(partial.logger), input), input.name).toEqual({
        value: null,
      });
    }
    expect(outside.calls).toBe(0);
    expect(partial.calls).toBe(0);

    // (c) a failing logger changes no verdict, with the Operation present.
    const failing: [string, StripeLogger][] = [
      ["throwAlways", createStripeLogRig({ throwAlways: true }).logger],
      ["Invalid log record", refusingLogger],
    ];
    for (const [kind, logger] of failing)
      for (const input of all)
        expect(
          await verifyIn(correlation, verifierOf(logger), input),
          `${kind} / ${input.name}`,
        ).toEqual(baseline.get(input.name));

    // (d) no fail-closed record without its control or Operation reached a logger.
    expect(outside.violations).toEqual([]);
    expect(partial.violations).toEqual([]);
    const required = createStripeLogRig();
    for (const input of all) await verifyIn(correlation, verifierOf(required.logger), input);
    expect(required.violations).toEqual([]);
    expect(required.of(FAIL_CLOSED_EVENT)).toHaveLength(refused.length);

    // (e) the verdict does not depend on the logger being present.
    for (const input of all)
      expect(await verifyIn(correlation, verifierOf(required.logger), input), input.name).toEqual(
        baseline.get(input.name),
      );
  });
});
