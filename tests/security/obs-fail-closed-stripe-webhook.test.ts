// OBS-SEC-010 / OBS-SEC-011 / OBS-SEC-012 (SPEC-160 v2.11.0 section 22.2): every refusal of the Stripe Webhook verifier
// is one security.fail_closed.triggered record with control_category=webhook_signature and the Operation the verifier was
// called in; a log failure never changes the verdict (section 59 items 62, 73). That covers a signature or livemode
// refusal (TC-OBS-SEC-010-008) and, written every time, a non-bytes input, a correctly signed payload that is not JSON
// and a correctly signed value that is not a provider event (TC-OBS-SEC-010-010, OBS-SEC-012 items 1 to 3); a broken
// body with an invalid signature is a signature refusal (TC-OBS-SEC-010-011). The refusals (SEC-PAY-005..007,
// SEC-PAY-012) are unchanged except one: the Event ID must be a string, so a correctly signed event whose id is an array
// (accepted before, as its string form matched) is now refused as a value that is not a provider event.
// PR-L1-4c-1: a refusal after the signature verified also carries signature_secret_slot (OBS-WHK-005); the verifier
// here holds only the current secret.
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
const BASE_EVENT = {
  id: "evt_synthetic",
  object: "event",
  type: "synthetic.test",
  created: 1,
  livemode: false,
  data: { object: { id: "synthetic" } },
};
const now = () => Math.floor(Date.now() / 1000);

interface Input {
  readonly name: string;
  readonly raw: string;
  /** A value passed to verify instead of the bytes of raw (a non-bytes input). */
  readonly body?: unknown;
  readonly signature: string;
  readonly level?: "WARN" | "ERROR";
  readonly error_code?: string;
  readonly failure_class?: "SECURITY_FAILURE" | null;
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
const everyTimeInputs = (): readonly Input[] => {
  const t = now();
  const base = {
    id: "evt_synthetic",
    object: "event",
    type: "synthetic.test",
    created: 1,
    livemode: false,
    data: { object: { id: "synthetic" } },
  };
  const without = (key: keyof typeof base): string => {
    const { [key]: _omitted, ...rest } = base;
    return JSON.stringify(rest);
  };
  const withValue = (changes: Record<string, unknown>): string =>
    JSON.stringify({ ...base, ...changes });
  const signed = (name: string, raw: string, fields: Partial<Input>): Input => ({
    name,
    raw,
    signature: signedHeader(raw, SECRET, t),
    ...fields,
  });
  const notBytes = {
    level: "ERROR",
    failure_class: null,
    error_code: "UNEXPECTED_INTERNAL_ERROR",
  } as const;
  const malformed = {
    level: "ERROR",
    failure_class: "SECURITY_FAILURE",
    error_code: "WEBHOOK_EVENT_INVALID",
  } as const;
  const bytes: [string, unknown][] = [
    ["R1 string", RAW],
    ["R1 ArrayBuffer", new TextEncoder().encode(RAW).buffer],
    ["R1 undefined", undefined],
    ["R1 null", null],
  ];
  const r3: [string, string][] = [
    ["R3 JSON null", "null"],
    ["R3 JSON number", "1"],
    ["R3 JSON string", '"text"'],
    ["R3 JSON array", "[]"],
    ["R3 no object", without("object")],
    ["R3 other object", withValue({ object: "other" })],
    ["R3 id without evt_", withValue({ id: "synthetic" })],
    ["R3 object id", withValue({ id: { toString: 1 } })],
    ["R3 array id", withValue({ id: ["evt_synthetic"] })],
    ["R3 no id", without("id")],
    ["R3 number id", withValue({ id: 1 })],
    ["R3 null id", withValue({ id: null })],
    ["R3 no type", without("type")],
    ["R3 uppercase type", withValue({ type: "Synthetic.Test" })],
    ["R3 negative created", withValue({ created: -1 })],
    ["R3 fractional created", withValue({ created: 1.5 })],
    ["R3 no livemode", without("livemode")],
    ["R3 string livemode", withValue({ livemode: "true" })],
    ["R3 no data", without("data")],
    ["R3 no data.object", withValue({ data: {} })],
    ["R3 array data.object", withValue({ data: { object: [] } })],
    ["R3 string data.object", withValue({ data: { object: "text" } })],
  ];
  return [
    ...bytes.map(
      ([name, body]): Input => ({
        name,
        raw: RAW,
        body,
        signature: signedHeader(RAW, SECRET, t),
        ...notBytes,
      }),
    ),
    signed("R2 not json", "not json", malformed),
    signed("R2 truncated json", '{"id":"evt_synthetic"', malformed),
    ...r3.map(([name, raw]) => signed(name, raw, malformed)),
  ];
};
const bodyOf = (input: Input): unknown =>
  Object.hasOwn(input, "body") ? input.body : Buffer.from(input.raw);
// PR-L1-4a: a verified Event also carries account, objectId, snapshot and secretSlot; the refusal records are unchanged.
const VERIFIED = {
  id: "evt_synthetic",
  type: "synthetic.test",
  created: 1,
  livemode: false,
  account: null,
  objectId: null,
  snapshot: {
    event_id: "evt_synthetic",
    event_type: "synthetic.test",
    event_created: 1,
    livemode: false,
  },
  secretSlot: "current",
};
const correlation = () => ({
  request_id: SYNTHETIC_REQUEST_ID,
  operation_id: "API-WHK-001",
  operation_execution_id: SYNTHETIC_EXECUTION_ID,
});
const verifierOf = (logger?: StripeLogger) =>
  createStripeWebhookVerifier(SYNTHETIC_API_KEY, { current: SECRET }, "test", logger);
const verifyIn = (
  provider: () => Record<string, string | undefined>,
  verifier: ReturnType<typeof verifierOf>,
  input: Input,
) =>
  settle(() =>
    withLogCorrelation(provider, () => verifier.verify(bodyOf(input) as never, input.signature)),
  );
const verifyOutside = (verifier: ReturnType<typeof verifierOf>, input: Input) =>
  settle(() => verifier.verify(bodyOf(input) as never, input.signature));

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
      if (input.error_code === "STRIPE_MODE_MISMATCH")
        expect(records[0], input.name).toHaveProperty("signature_secret_slot", "CURRENT");
      else expect(records[0], input.name).not.toHaveProperty("signature_secret_slot");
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

  it("TC-OBS-SEC-010-010 records a non-bytes input and a malformed verified event every time as webhook_signature [OBS-SEC-012] [OBS-SEC-010]", async () => {
    const cases = everyTimeInputs();
    expect(cases.length).toBeGreaterThan(0);
    for (const input of cases) {
      const rig = createStripeLogRig();
      const settled = await verifyIn(correlation, verifierOf(rig.logger), input);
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
        error_code: input.error_code,
        provider: "STRIPE",
        is_retry: false,
      });
      // failure_class is an item with the value null for a non-bytes input, never an omitted item.
      expect(records[0], input.name).toHaveProperty("failure_class", input.failure_class);
      // A non-bytes input was never verified; the others were, with the current secret (OBS-WHK-005).
      if (input.error_code === "WEBHOOK_EVENT_INVALID")
        expect(records[0], input.name).toHaveProperty("signature_secret_slot", "CURRENT");
      else expect(records[0], input.name).not.toHaveProperty("signature_secret_slot");
      // A livemode that is not a boolean is a malformed event, not a livemode mismatch.
      expect(records[0], input.name).not.toHaveProperty("error_code", "STRIPE_MODE_MISMATCH");
      for (const key of ["provider_event_ref", "actor_ref", "target_ref"])
        expect(records[0], `${input.name}: ${key}`).not.toHaveProperty(key);
      expect(rig.violations, input.name).toEqual([]);
      const hex = input.signature.split("v1=")[1]?.split(",")[0] ?? "synthetic-no-signature";
      const raw = input.raw.trim();
      for (const line of rig.lines)
        for (const forbidden of [
          hex,
          SECRET,
          SYNTHETIC_API_KEY,
          "evt_synthetic",
          "synthetic.test",
          // A short raw body such as 1 or [] equals other values of the record by chance.
          ...(raw.length >= 8 ? [raw] : []),
        ])
          expect(line, `${input.name}: ${forbidden}`).not.toContain(forbidden);
    }
    // Written every time, never aggregated: 25 repetitions of one case of each kind write 25 records.
    for (const name of ["R1 string", "R2 not json", "R3 string livemode"]) {
      const input = cases.find((i) => i.name === name) as Input;
      const rig = createStripeLogRig();
      const verifier = verifierOf(rig.logger);
      for (let i = 0; i < 25; i++)
        expect(await verifyIn(correlation, verifier, input), name).toEqual({ value: null });
      expect(rig.of(FAIL_CLOSED_EVENT), name).toHaveLength(25);
      expect(
        rig
          .of(FAIL_CLOSED_EVENT)
          .every((r) => r.level === "ERROR" && r.error_code === input.error_code),
        name,
      ).toBe(true);
    }
  });

  it("TC-OBS-SEC-010-011 records a broken body with an invalid signature as a signature refusal, not as a malformed event [OBS-SEC-012] [OBS-SEC-010]", async () => {
    // The signature is checked before the body is read: a body that is not JSON or not a provider event, signed with
    // a wrong secret or carrying a tampered v1, is WARN WEBHOOK_SIGNATURE_INVALID (section 22.2), never ERROR WEBHOOK_EVENT_INVALID.
    const t = now();
    const bodies: [string, string][] = [
      ["not json", "not json"],
      ["truncated json", '{"id":"evt_synthetic"'],
      ["object other", JSON.stringify({ ...BASE_EVENT, object: "other" })],
      ["array id", JSON.stringify({ ...BASE_EVENT, id: ["evt_synthetic"] })],
      ["string livemode", JSON.stringify({ ...BASE_EVENT, livemode: "true" })],
    ];
    const signatures: [string, (raw: string) => string][] = [
      ["other secret", (raw) => signedHeader(raw, "whsec_other", t)],
      [
        "tampered v1",
        (raw) =>
          signedHeader(raw, SECRET, t).replace(/v1=(.)/, (_m, c) => `v1=${c === "0" ? "1" : "0"}`),
      ],
      ["no v1", () => `t=${t}`],
    ];
    for (const [bodyName, raw] of bodies)
      for (const [signatureName, sign] of signatures) {
        const name = `${bodyName} / ${signatureName}`;
        const signature = sign(raw);
        const rig = createStripeLogRig();
        const settled = await verifyIn(correlation, verifierOf(rig.logger), {
          name,
          raw,
          signature,
        });
        expect(settled, name).toEqual({ value: null });
        const records = rig.of(FAIL_CLOSED_EVENT);
        expect(records, name).toHaveLength(1);
        expect(rig.records, name).toHaveLength(1);
        expect(records[0], name).toMatchObject({
          control_category: "webhook_signature",
          operation_id: "API-WHK-001",
          operation_execution_id: SYNTHETIC_EXECUTION_ID,
          request_id: SYNTHETIC_REQUEST_ID,
          level: "WARN",
          result: "REJECTED",
          failure_class: "SECURITY_FAILURE",
          error_code: "WEBHOOK_SIGNATURE_INVALID",
          provider: "STRIPE",
          is_retry: false,
        });
        for (const key of [
          "provider_event_ref",
          "actor_ref",
          "target_ref",
          "signature_secret_slot",
        ])
          expect(records[0], `${name}: ${key}`).not.toHaveProperty(key);
        expect(rig.violations, name).toEqual([]);
        const hex = signature.split("v1=")[1]?.split(",")[0] || "synthetic-no-signature";
        for (const line of rig.lines)
          for (const forbidden of [
            hex,
            SECRET,
            "whsec_other",
            SYNTHETIC_API_KEY,
            "evt_synthetic",
            raw,
          ])
            expect(line, `${name}: ${forbidden}`).not.toContain(forbidden);
      }
  });

  it("TC-OBS-SEC-010-009 writes nothing without an Operation and never changes the verdict when the logger fails [OBS-GEN-003] [OBS-SEC-011]", async () => {
    const all = [...inputs(), ...everyTimeInputs()];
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
