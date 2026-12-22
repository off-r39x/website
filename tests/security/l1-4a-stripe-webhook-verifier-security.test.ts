// PR-L1-4a C1 (G5 security, no database): the Stripe Webhook verifier with the current and the previous secret, and the
// rule that the raw body, the signature and the secrets never reach a log or an answer (SPEC-140 SEC-KEY-006 / SEC-KEY-007
// / SEC-PAY-006 / section 46.1, SPEC-180 section 29, SPEC-110 section 32, DEV-API-009, OBS-WHK-001, SEC-PII-007).
// The verifier takes both secrets as an argument ({ current, previous? }); reading the previous secret from the
// environment (UCR proposal W-1) is not tested here because it is not decided. The clock is the Test Clock
// 2030-01-01T00:00:00Z (only Date is faked). Synthetic data only. Written before the implementation: until the verifier
// accepts { current, previous } and returns secretSlot, every verifier case fails.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { withLogCorrelation } from "../../packages/observability/src/index.ts";
import { createStripeWebhookVerifier } from "../../packages/providers/stripe/src/index.ts";
import type * as Intake from "../harness/api/stripe-webhook-intake.ts";
import { syntheticSqlstateError } from "../harness/db/fake-pool.ts";
import {
  createStripeLogRig,
  FAIL_CLOSED_EVENT,
  SYNTHETIC_API_KEY,
  SYNTHETIC_EXECUTION_ID,
  SYNTHETIC_REQUEST_ID,
} from "../harness/providers/stripe-log-rig.ts";
import {
  checkoutCompletedEvent,
  paddedRaw,
  RAW_MARKERS,
  rawOf,
  sign,
  signWithBoth,
  TEST_EVENT_ID,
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
const BOTH = { current: WEBHOOK_SECRET_CURRENT, previous: WEBHOOK_SECRET_PREVIOUS } as const;
const raw = rawOf(checkoutCompletedEvent());
const rigAndVerifier = (secrets: { current: string; previous?: string } = BOTH) => {
  const rig = createStripeLogRig();
  const verifier = createStripeWebhookVerifier(SYNTHETIC_API_KEY, secrets, "test", rig.logger);
  const verify = (signature: string, body: string = raw) =>
    withLogCorrelation(correlation, () => verifier.verify(Buffer.from(body), signature));
  return { rig, verify };
};

describe("TC-SEC-KEY-007-001 the verifier accepts the current or the previous webhook secret during the rotation overlap, and the previous one never relaxes the tolerance or the other checks (SEC-KEY-007, SEC-KEY-006, SEC-PAY-006, SPEC-180 section 29, SPEC-140 section 46.1)", () => {
  it("TC-SEC-KEY-007-001 a request signed with the current secret is verified with secretSlot current, one signed with the previous secret with secretSlot previous, and a header that carries both v1 values is current", async () => {
    const { rig, verify } = rigAndVerifier();
    expect(verify(sign(raw, WEBHOOK_SECRET_CURRENT))).toMatchObject({
      id: TEST_EVENT_ID,
      secretSlot: "current",
    });
    expect(verify(sign(raw, WEBHOOK_SECRET_PREVIOUS))).toMatchObject({
      id: TEST_EVENT_ID,
      secretSlot: "previous",
    });
    expect(
      verify(signWithBoth(raw, WEBHOOK_SECRET_PREVIOUS, WEBHOOK_SECRET_CURRENT)),
    ).toMatchObject({
      secretSlot: "current",
    });
    expect(rig.records).toHaveLength(0);
  });

  it("TC-SEC-KEY-007-001 a third secret is null with exactly one refusal record (WARN WEBHOOK_SIGNATURE_INVALID), whatever the number of secrets the verifier holds", async () => {
    for (const secrets of [BOTH, { current: WEBHOOK_SECRET_CURRENT }]) {
      const { rig, verify } = rigAndVerifier(secrets);
      expect(verify(sign(raw, WEBHOOK_SECRET_OTHER))).toBeNull();
      const records = rig.of(FAIL_CLOSED_EVENT);
      expect(records).toHaveLength(1);
      expect(rig.records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        control_category: "webhook_signature",
        level: "WARN",
        failure_class: "SECURITY_FAILURE",
        error_code: "WEBHOOK_SIGNATURE_INVALID",
      });
    }
  });

  it("TC-SEC-KEY-007-001 a request that fails with the current secret and passes with the previous one is not recorded as a refusal", async () => {
    const { rig, verify } = rigAndVerifier();
    expect(verify(sign(raw, WEBHOOK_SECRET_PREVIOUS))).not.toBeNull();
    expect(rig.of(FAIL_CLOSED_EVENT)).toHaveLength(0);
    expect(rig.records).toHaveLength(0);
  });

  it("TC-SEC-KEY-007-001 the tolerance is the same for both secrets: 299 and 300 seconds old are accepted, 301 is refused (a previous-secret request included)", async () => {
    for (const secret of [WEBHOOK_SECRET_CURRENT, WEBHOOK_SECRET_PREVIOUS]) {
      const { verify } = rigAndVerifier();
      for (const age of [299, 300])
        expect(verify(sign(raw, secret, TEST_NOW - age)), `${secret} ${age}`).not.toBeNull();
      expect(verify(sign(raw, secret, TEST_NOW - 301)), `${secret} 301`).toBeNull();
    }
  });

  it("TC-SEC-KEY-007-001 without a previous secret a request signed with it is null", async () => {
    const { rig, verify } = rigAndVerifier({ current: WEBHOOK_SECRET_CURRENT });
    expect(verify(sign(raw, WEBHOOK_SECRET_PREVIOUS))).toBeNull();
    expect(rig.of(FAIL_CLOSED_EVENT)).toHaveLength(1);
  });

  it("TC-SEC-KEY-007-001 the previous secret still needs the raw bytes and the right Stripe mode: a re-serialized body and a livemode mismatch are refused", async () => {
    const { verify } = rigAndVerifier();
    expect(verify(sign(raw, WEBHOOK_SECRET_PREVIOUS), JSON.stringify(JSON.parse(raw)))).toBeNull();
    const live = rawOf(checkoutCompletedEvent({ livemode: true }));
    const rig = createStripeLogRig();
    const verifier = createStripeWebhookVerifier(SYNTHETIC_API_KEY, BOTH, "test", rig.logger);
    expect(
      withLogCorrelation(correlation, () =>
        verifier.verify(Buffer.from(live), sign(live, WEBHOOK_SECRET_PREVIOUS)),
      ),
    ).toBeNull();
    expect(rig.of(FAIL_CLOSED_EVENT)[0]).toMatchObject({ error_code: "STRIPE_MODE_MISMATCH" });
  });

  it("TC-SEC-KEY-007-001 the factory refuses a current secret that is empty, a previous secret that is an empty string, and a previous secret equal to the current one, and the message names no secret", async () => {
    const bad: [string, { current: string; previous?: string }][] = [
      ["an empty current", { current: "" }],
      ["an empty previous", { current: WEBHOOK_SECRET_CURRENT, previous: "" }],
      [
        "previous equal to current",
        { current: WEBHOOK_SECRET_CURRENT, previous: WEBHOOK_SECRET_CURRENT },
      ],
    ];
    for (const [name, secrets] of bad) {
      let message = "";
      expect(() => {
        try {
          createStripeWebhookVerifier(SYNTHETIC_API_KEY, secrets, "test");
        } catch (error) {
          message = error instanceof Error ? error.message : String(error);
          throw error;
        }
      }, name).toThrow();
      expect(message, name).not.toContain(WEBHOOK_SECRET_CURRENT);
    }
    expect(() =>
      createStripeWebhookVerifier(SYNTHETIC_API_KEY, { current: WEBHOOK_SECRET_CURRENT }, "test"),
    ).not.toThrow();
    expect(() => createStripeWebhookVerifier(SYNTHETIC_API_KEY, BOTH, "test")).not.toThrow();
  });

  it("TC-SEC-KEY-007-001 the verified Event names the slot only and carries no secret", async () => {
    const { verify } = rigAndVerifier();
    const verified = verify(sign(raw, WEBHOOK_SECRET_PREVIOUS));
    const text = JSON.stringify(verified);
    for (const secret of [
      WEBHOOK_SECRET_CURRENT,
      WEBHOOK_SECRET_PREVIOUS,
      WEBHOOK_SECRET_OTHER,
      SYNTHETIC_API_KEY,
    ])
      expect(text).not.toContain(secret);
  });
});

describe("TC-DEV-API-009-001 the raw body, the Stripe-Signature, the secrets and the snapshot values are in no log record and no answer, on the success, refused, too-large, duplicate and database-failure paths (DEV-API-009, OBS-WHK-001, SEC-PII-007)", () => {
  const event = checkoutCompletedEvent();
  const body = rawOf(event);
  // Loaded here, not at the top, so that the verifier cases above do not depend on the intake module (C4a precedes C4b).
  let harness: typeof Intake;
  beforeAll(async () => {
    harness = await import("../harness/api/stripe-webhook-intake.ts");
  });

  /** Everything an observer outside the process can see of one request: every log line and the answer. */
  async function observe(
    run: (
      rig: ReturnType<typeof Intake.createIntakeRig>,
      store: ReturnType<typeof Intake.createFakeReceipts>,
    ) => Promise<Response>,
    prepare: (store: ReturnType<typeof Intake.createFakeReceipts>) => void = () => undefined,
  ) {
    const store = harness.createFakeReceipts();
    prepare(store);
    const rig = harness.createIntakeRig({ secrets: BOTH, receipts: store.repository });
    const response = await run(rig, store);
    return { rig, store, status: response.status, text: await response.text() };
  }

  const forbidden = (signature: string): string[] => [
    body,
    ...RAW_MARKERS,
    signature,
    /v1=([0-9a-f]+)/.exec(signature)?.[1] ?? "no-v1",
    WEBHOOK_SECRET_CURRENT,
    WEBHOOK_SECRET_PREVIOUS,
    WEBHOOK_SECRET_OTHER,
    SYNTHETIC_API_KEY,
    "client_ref_synthetic0001",
    "cus_synthetic0001",
    '"last4"',
  ];

  const paths: [
    string,
    number,
    (signature: string) => Promise<Awaited<ReturnType<typeof observe>>>,
  ][] = [
    [
      "a new Event (created, dispatched)",
      202,
      (signature) => observe((rig) => rig.post(body, { "Stripe-Signature": signature })),
    ],
    [
      "an Event signed with the previous secret",
      202,
      () =>
        observe((rig) =>
          rig.post(body, { "Stripe-Signature": sign(body, WEBHOOK_SECRET_PREVIOUS) }),
        ),
    ],
    [
      "a refused signature",
      400,
      () =>
        observe((rig) => rig.post(body, { "Stripe-Signature": sign(body, WEBHOOK_SECRET_OTHER) })),
    ],
    [
      "a body of the wrong shape with a valid signature",
      400,
      () =>
        observe((rig) =>
          rig.post(`not json ${body}`, { "Stripe-Signature": sign(`not json ${body}`) }),
        ),
    ],
    [
      "a body above 1 MiB",
      413,
      () => {
        const big = paddedRaw(1_048_577);
        return observe((rig) => rig.post(big, { "Stripe-Signature": sign(big) }));
      },
    ],
    [
      "a duplicate of a PROCESSED Receipt",
      200,
      (signature) =>
        observe(
          (rig) => rig.post(body, { "Stripe-Signature": signature }),
          (store) => store.states.set(TEST_EVENT_ID, "PROCESSED"),
        ),
    ],
    [
      "a duplicate of a RECEIVED Receipt updated within 8 seconds (503 TEMPORARY_UNAVAILABLE, SPEC-110 section 32 step 9)",
      503,
      (signature) =>
        observe(
          (rig) => rig.post(body, { "Stripe-Signature": signature }),
          (store) => store.states.set(TEST_EVENT_ID, "RECEIVED"),
        ),
    ],
    [
      "a duplicate of a stale RECEIVED Receipt that this request takes over",
      202,
      (signature) =>
        observe(
          (rig) => rig.post(body, { "Stripe-Signature": signature }),
          (store) => {
            store.states.set(TEST_EVENT_ID, "RECEIVED");
            store.stale.add(TEST_EVENT_ID);
          },
        ),
    ],
    [
      "a database failure with a private marker in the exception",
      503,
      (signature) =>
        observe(
          (rig) => rig.post(body, { "Stripe-Signature": signature }),
          (store) =>
            store.failWith({
              kind: "throw",
              error: syntheticSqlstateError(
                "08006",
                `private ${RAW_MARKERS[0]} ${body.slice(0, 40)}`,
              ),
            }),
        ),
    ],
  ];

  it.each(paths)("TC-DEV-API-009-001 %s", async (_name, expectedStatus, run) => {
    const signature = sign(body);
    const { rig, status, text } = await run(signature);
    expect(status).toBe(expectedStatus);
    const seen = [...rig.lines, text];
    expect(rig.lines.length, "the request produced log records").toBeGreaterThan(0);
    for (const line of seen)
      for (const value of forbidden(signature))
        expect(line, `a log line or answer contains ${value.slice(0, 24)}`).not.toContain(value);
    // The records are JSON objects whose values are not the body: no field is a raw body or a header.
    for (const record of rig.records)
      for (const key of Object.keys(record))
        expect([
          "raw_body",
          "body",
          "signature",
          "stripe_signature",
          "headers",
          "payload",
        ]).not.toContain(key);
  });

  it("TC-DEV-API-009-001 the repository input and the dispatched delivery carry no raw body: the input has the digest and the minimal snapshot only", async () => {
    const { store, rig } = await observe((rig) =>
      rig.post(body, { "Stripe-Signature": sign(body) }),
    );
    expect(store.inputs).toHaveLength(1);
    expect(Object.keys(store.inputs[0] ?? {}).sort()).toEqual([
      "canonicalSnapshot",
      "eventType",
      "livemode",
      "payloadSha256",
      "stripeAccountId",
      "stripeEventId",
      "stripeObjectId",
    ]);
    const handed = JSON.stringify({ input: store.inputs[0], delivery: rig.dispatched[0] });
    for (const value of [body, ...RAW_MARKERS]) expect(handed).not.toContain(value);
  });
});

describe("TC-SEC-PAY-005-002 step 5 reads the bytes whose signature verified: changing the caller's array after verifySignature changes nothing that readEvent returns (SEC-PAY-005, SEC-PAY-007, SPEC-110 section 32 steps 3-5)", () => {
  // The intake hands the verifier a Node.js Buffer (Buffer.concat), whose slice() is a view on the same memory, so a
  // private copy must not rely on slice(). Each case flips one byte of the Event ID in the caller's array, or wipes it.
  const signedSetup = () => {
    const rig = createStripeLogRig();
    const verifier = createStripeWebhookVerifier(SYNTHETIC_API_KEY, BOTH, "test", rig.logger);
    return { rig, verifier };
  };
  const otherId = `${TEST_EVENT_ID.slice(0, -1)}9`;
  const tamperId = (bytes: Uint8Array) => {
    const at = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).indexOf(TEST_EVENT_ID);
    expect(at, "the Event ID is in the body").toBeGreaterThanOrEqual(0);
    bytes[at + TEST_EVENT_ID.length - 1] = "9".charCodeAt(0);
  };
  const cases: ReadonlyArray<readonly [string, () => Uint8Array]> = [
    ["a Buffer", () => Buffer.from(raw)],
    [
      "a Buffer from Buffer.concat, as the intake builds it",
      () => Buffer.concat([Buffer.from(raw.slice(0, 10)), Buffer.from(raw.slice(10))]),
    ],
    [
      "a Uint8Array view on a larger ArrayBuffer",
      () => {
        const encoded = new TextEncoder().encode(raw);
        const backing = new Uint8Array(encoded.length + 16);
        backing.set(encoded, 8);
        return backing.subarray(8, 8 + encoded.length);
      },
    ],
  ];

  it.each(cases)(
    "TC-SEC-PAY-005-002 %s changed after verifySignature still reads the verified Event ID",
    (_name, make) => {
      const { rig, verifier } = signedSetup();
      const bytes = make();
      const signed = withLogCorrelation(correlation, () =>
        verifier.verifySignature(bytes, sign(raw)),
      );
      expect(signed?.secretSlot).toBe("current");
      tamperId(bytes);
      expect(new TextDecoder().decode(bytes)).toContain(otherId);
      const event = withLogCorrelation(correlation, () => signed?.readEvent());
      expect(event?.id).toBe(TEST_EVENT_ID);
      expect(rig.records.filter((r) => r.event_name === FAIL_CLOSED_EVENT)).toHaveLength(0);
    },
  );

  it.each(cases)(
    "TC-SEC-PAY-005-002 %s wiped after verifySignature is still read as the verified Event, not refused",
    (_name, make) => {
      const { rig, verifier } = signedSetup();
      const bytes = make();
      const signed = withLogCorrelation(correlation, () =>
        verifier.verifySignature(bytes, sign(raw)),
      );
      expect(signed).not.toBeNull();
      bytes.fill(0x20);
      const event = withLogCorrelation(correlation, () => signed?.readEvent());
      expect(event?.id).toBe(TEST_EVENT_ID);
      expect(rig.records.filter((r) => r.event_name === FAIL_CLOSED_EVENT)).toHaveLength(0);
    },
  );

  it("TC-SEC-PAY-005-002 the bytes changed before verifySignature are what is verified: a changed Event ID is refused", () => {
    const { rig, verifier } = signedSetup();
    const bytes = Buffer.from(raw);
    tamperId(bytes);
    const signed = withLogCorrelation(correlation, () =>
      verifier.verifySignature(bytes, sign(raw)),
    );
    expect(signed).toBeNull();
    expect(rig.records.filter((r) => r.event_name === FAIL_CLOSED_EVENT)).toHaveLength(1);
  });
});
