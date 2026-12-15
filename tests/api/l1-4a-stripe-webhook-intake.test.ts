// PR-L1-4a C1 (G4 API, no database): the Stripe Webhook intake boundary, API-WHK-001 (SPEC-070 section 17.1 steps 1-4,
// SPEC-110 section 32 steps 1-7, section 13, SPEC-140 SEC-PAY-005..007 / SEC-PAY-012, SPEC-150 REL-WHK-001 / REL-WHK-003).
// The intake is mounted on a throwaway Hono app with the production request-context middleware (the route is registered
// by PR-L1-4c, not here); the verifier is the real one with real signatures over raw bytes, the Receipt repository is a
// fake that records its input, and the dispatch is a spy that answers 202. Every case asserts what the intake did NOT
// reach (the verifier, the stage 2 hook, the repository, the dispatch) as well as the answer (TST-GEN-002). The clock is
// the Test Clock 2030-01-01T00:00:00Z (only Date is faked). Synthetic data only. Written before the implementation:
// until apps/api/src/api/webhooks/stripe.ts exists every case fails because the module is missing.
//
// Specification decisions of plan 20261212-l1-4a (Open issues), all incorporated by PR #158:
// - W-2 (a 400 WEBHOOK_SIGNATURE_INVALID row in SPEC-110 section 21, a shared envelope for the Webhook, `{}` as the data
//   of a duplicate 200, DATABASE_TEMPORARY_FAILURE 503): SPEC-110 section 21 and section 32 "Response".
// - W-3 (a signed Event of the wrong livemode is a 400 WEBHOOK_SIGNATURE_INVALID with no Receipt): SPEC-110 section 32
//   step 5.
// - W-4 (a duplicate of a RECEIVED Receipt): decided by PR #158 (SPEC-110 section 32 step 9 and section 32.2). The intake
//   tries the takeover; a takeover that updates no row is 503 TEMPORARY_UNAVAILABLE without dispatch, one that updates the
//   row dispatches the same Event (TC-PAY-WHK-008-002). The parallel deliveries on real PostgreSQL 17 are
//   TC-PAY-IDM-003-001 in db/l1-4a-stripe-webhook-intake-db.test.ts.
// - The dispatch gets the Receipt's `updated_at` as the repository read it (microsecond text), the value the
//   finalisation of SPEC-110 section 32 step 16 (PR-L1-4b) puts in its condition.
// - A duplicate of a REVIEW_REQUIRED Receipt is already decided by SPEC-110 section 32.2 (200, a resend alone is not
//   expected to resolve it): 200 and no dispatch (TC-PAY-WHK-008-003, review of PR #157).
// - Stage 2 (the global rule of stripe_webhook) runs after the signature of step 3 and before the checks of step 5
//   (SPEC-110 section 32 "Rate limit", section 24.1, SEC-ABU-030): a correctly signed request that step 5 refuses has
//   already reached the hook and consumed the global counter; an invalid signature never reaches it (TC-SEC-ABU-030-001,
//   review of PR #157).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STRIPE_WEBHOOK_BODY_LIMIT } from "../../apps/api/src/api/webhooks/stripe.ts";
import {
  createFakeReceipts,
  createIntakeRig,
  errorOf,
  SYNTHETIC_REQUEST_ID,
  syntheticReceiptVersion,
} from "../harness/api/stripe-webhook-intake.ts";
import { syntheticSqlstateError } from "../harness/db/fake-pool.ts";
import { FAIL_CLOSED_EVENT } from "../harness/providers/stripe-log-rig.ts";
import {
  checkoutCompletedEvent,
  paddedRaw,
  rawOf,
  sha256Of,
  sign,
  TEST_EVENT_ID,
  TEST_NOW,
  TEST_SESSION_ID,
  WEBHOOK_SECRET_CURRENT,
  WEBHOOK_SECRET_OTHER,
} from "../harness/providers/stripe-webhook-events.ts";

const MIB = 1_048_576;
const header = (raw: string) => ({ "Stripe-Signature": sign(raw) });

beforeEach(() => {
  // Only Date is faked: streams, microtasks and timers keep running (SPEC-170 section 19: a deterministic clock).
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(TEST_NOW * 1000));
});
afterEach(() => {
  vi.useRealTimers();
});

/** A body that is delivered in chunks, never announces its length and records how much of it was read. */
function chunkedBody(totalBytes: number, chunk = 65_536) {
  const state = { pulled: 0, cancelled: false };
  let sent = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        state.pulled += 1;
        const size = Math.min(chunk, totalBytes - sent);
        if (size <= 0) {
          controller.close();
          return;
        }
        sent += size;
        controller.enqueue(new Uint8Array(size).fill(120));
      },
      cancel() {
        state.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { body, state };
}

const expectNothingReached = (
  rig: ReturnType<typeof createIntakeRig>,
  store: ReturnType<typeof createFakeReceipts>,
) => {
  expect(rig.verifyCalls()).toBe(0);
  expect(rig.afterCalls()).toBe(0);
  expect(store.inputs).toHaveLength(0);
  expect(rig.dispatched).toHaveLength(0);
};

describe("TC-SEC-PAY-005-001 the intake reads at most 1 MiB, verifies the raw bytes only, and refuses a larger or re-serialized body before anything else (SEC-PAY-005, SEC-API-014, PAY-WHK-005, DEV-API-008, API-WHK-001)", () => {
  it("TC-SEC-PAY-005-001 (a) a correctly signed body of exactly 1,048,576 bytes reaches the verifier and the repository once and is dispatched", async () => {
    expect(STRIPE_WEBHOOK_BODY_LIMIT).toBe(MIB);
    const store = createFakeReceipts();
    const rig = createIntakeRig({ receipts: store.repository });
    const raw = paddedRaw(MIB);
    expect(Buffer.byteLength(raw)).toBe(MIB);
    const response = await rig.post(raw, header(raw));
    expect(response.status).toBe(202);
    expect(rig.verifyCalls()).toBe(1);
    expect(store.inputs).toHaveLength(1);
    expect(rig.dispatched).toHaveLength(1);
    // The digest is the SHA-256 of the exact raw bytes that were received (DEV-API-008).
    expect(Buffer.from(store.inputs[0]?.payloadSha256 as Uint8Array).equals(sha256Of(raw))).toBe(
      true,
    );
  });

  it("TC-SEC-PAY-005-001 (b) 1,048,577 bytes is 413 PAYLOAD_TOO_LARGE in the shared envelope (retryable false) and reaches neither the verifier, the stage 2 hook, the repository nor the dispatch", async () => {
    const store = createFakeReceipts();
    const rig = createIntakeRig({
      receipts: store.repository,
      afterVerification: async () => undefined,
    });
    const raw = paddedRaw(MIB + 1);
    const { status, error, text } = await errorOf(await rig.post(raw, header(raw)));
    expect(status).toBe(413);
    expect(error).toEqual({
      code: "PAYLOAD_TOO_LARGE",
      message: expect.any(String),
      request_id: SYNTHETIC_REQUEST_ID,
      retryable: false,
      details: null,
    });
    expect(text).not.toContain(TEST_EVENT_ID);
    expectNothingReached(rig, store);
  });

  it("TC-SEC-PAY-005-001 (c) a chunked body without Content-Length is refused the same way once the accumulated size passes 1 MiB, the reader is cancelled and a stream that never ends is not read to its end", async () => {
    const store = createFakeReceipts();
    const rig = createIntakeRig({ receipts: store.repository });
    const exact = chunkedBody(MIB + 1);
    const refused = await errorOf(
      await rig.post(exact.body, { "Stripe-Signature": sign("synthetic") }),
    );
    expect(refused.status).toBe(413);
    expect(refused.error.code).toBe("PAYLOAD_TOO_LARGE");
    expect(exact.state.cancelled).toBe(true);
    // An unbounded producer: the intake stops reading near the limit (at most a few chunks past it).
    const endless = chunkedBody(Number.MAX_SAFE_INTEGER);
    const stopped = await rig.post(endless.body, { "Stripe-Signature": sign("synthetic") });
    expect(stopped.status).toBe(413);
    expect(endless.state.cancelled).toBe(true);
    expect(endless.state.pulled * 65_536).toBeLessThanOrEqual(MIB + 4 * 65_536);
    expectNothingReached(rig, store);
  });

  it("TC-SEC-PAY-005-001 (d) a Content-Length smaller than the real body does not help: the accumulated size decides", async () => {
    const store = createFakeReceipts();
    const rig = createIntakeRig({ receipts: store.repository });
    const raw = paddedRaw(MIB + 1);
    const lying = await errorOf(await rig.post(raw, { ...header(raw), "Content-Length": "10" }));
    expect(lying.status).toBe(413);
    expect(lying.error.code).toBe("PAYLOAD_TOO_LARGE");
    expectNothingReached(rig, store);
  });

  it("TC-SEC-PAY-005-001 (e) a Content-Length above 1 MiB is refused without reading a single byte of the body", async () => {
    const store = createFakeReceipts();
    const rig = createIntakeRig({ receipts: store.repository });
    const { body, state } = chunkedBody(1024);
    const refused = await errorOf(
      await rig.post(body, {
        "Stripe-Signature": sign("synthetic"),
        "Content-Length": String(MIB + 1),
      }),
    );
    expect(refused.status).toBe(413);
    expect(refused.error.code).toBe("PAYLOAD_TOO_LARGE");
    expect(state.pulled).toBe(0);
    expectNothingReached(rig, store);
  });

  it("TC-SEC-PAY-005-001 (f) the same Event re-serialized (JSON.stringify of the parsed body) with the original signature is 400 WEBHOOK_SIGNATURE_INVALID, while the raw bytes are accepted", async () => {
    const store = createFakeReceipts();
    const rig = createIntakeRig({ receipts: store.repository });
    const raw = rawOf(checkoutCompletedEvent());
    const reserialized = JSON.stringify(JSON.parse(raw));
    expect(reserialized).not.toBe(raw);
    expect(JSON.parse(reserialized)).toEqual(JSON.parse(raw));
    const refused = await errorOf(await rig.post(reserialized, header(raw)));
    expect(refused.status).toBe(400);
    expect(refused.error.code).toBe("WEBHOOK_SIGNATURE_INVALID");
    expect(store.inputs).toHaveLength(0);
    expect(rig.dispatched).toHaveLength(0);
    expect((await rig.post(raw, header(raw))).status).toBe(202);
    expect(store.inputs).toHaveLength(1);
  });
});

describe("TC-SEC-PAY-007-001 a missing, wrong or expired signature is 400 WEBHOOK_SIGNATURE_INVALID and nothing else runs: no Receipt, no stage 2, no dispatch (SEC-PAY-007, REL-WHK-001, PAY-WHK-003, PAY-WHK-004, SEC-API-010, API-WHK-001)", () => {
  const raw = rawOf(checkoutCompletedEvent());
  const inputs: [string, () => Record<string, string>][] = [
    ["signed with another secret", () => ({ "Stripe-Signature": sign(raw, WEBHOOK_SECRET_OTHER) })],
    ["no Stripe-Signature header", () => ({})],
    ["a malformed header", () => ({ "Stripe-Signature": "invalid" })],
    ["a header with t= only", () => ({ "Stripe-Signature": `t=${TEST_NOW}` })],
    [
      "outside the tolerance (301 seconds old)",
      () => ({ "Stripe-Signature": sign(raw, WEBHOOK_SECRET_CURRENT, TEST_NOW - 301) }),
    ],
    [
      "another secret with an Authorization: Bearer header (it is not an authentication)",
      () => ({
        "Stripe-Signature": sign(raw, WEBHOOK_SECRET_OTHER),
        Authorization: "Bearer synthetic-token-not-a-secret",
      }),
    ],
  ];

  it.each(inputs)(
    "TC-SEC-PAY-007-001 %s: 400, code WEBHOOK_SIGNATURE_INVALID, retryable false, details null, the request's own request_id, one fail-closed record, and the repository, the stage 2 hook and the dispatch are never called",
    async (_name, headers) => {
      const store = createFakeReceipts();
      const rig = createIntakeRig({
        receipts: store.repository,
        afterVerification: async () => undefined,
      });
      const { status, error, text } = await errorOf(await rig.post(raw, headers()));
      expect(status).toBe(400);
      expect(error).toEqual({
        code: "WEBHOOK_SIGNATURE_INVALID",
        message: expect.any(String),
        request_id: SYNTHETIC_REQUEST_ID,
        retryable: false,
        details: null,
      });
      expect(text).not.toContain(TEST_EVENT_ID);
      expect(rig.verifyCalls()).toBe(1);
      expect(rig.afterCalls()).toBe(0);
      expect(store.inputs).toHaveLength(0);
      expect(rig.dispatched).toHaveLength(0);
      // The verifier writes the one refusal record (the same values as TC-OBS-SEC-010-008); the intake adds none.
      const records = rig.of(FAIL_CLOSED_EVENT);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        control_category: "webhook_signature",
        operation_id: "API-WHK-001",
        request_id: SYNTHETIC_REQUEST_ID,
        level: "WARN",
        result: "REJECTED",
        failure_class: "SECURITY_FAILURE",
        error_code: "WEBHOOK_SIGNATURE_INVALID",
        provider: "STRIPE",
        is_retry: false,
      });
    },
  );

  it("TC-SEC-PAY-007-001 positive control: the same request with the right secret and time is dispatched once, so the refusals above are the signature and nothing else", async () => {
    const store = createFakeReceipts();
    const rig = createIntakeRig({ receipts: store.repository });
    expect((await rig.post(raw, header(raw))).status).toBe(202);
    expect(rig.of(FAIL_CLOSED_EVENT)).toHaveLength(0);
    expect(rig.dispatched).toHaveLength(1);
  });

  it("TC-SEC-PAY-007-001 the tolerance is 300 seconds: 299 and 300 seconds old are accepted, 301 is not", async () => {
    for (const [age, status] of [
      [299, 202],
      [300, 202],
      [301, 400],
    ] as const) {
      const store = createFakeReceipts();
      const rig = createIntakeRig({ receipts: store.repository });
      const response = await rig.post(raw, {
        "Stripe-Signature": sign(raw, WEBHOOK_SECRET_CURRENT, TEST_NOW - age),
      });
      expect(response.status, `${age} seconds`).toBe(status);
    }
  });
});

describe("TC-SEC-PAY-007-003 the stage 2 hook runs after a verified signature, before the checks of step 5 and before the database, and its answer is the intake's answer (SPEC-110 section 24.1 and section 32 Rate limit, SEC-PAY-007, SEC-ABU-030, API-WHK-001, plan Q7)", () => {
  const event = checkoutCompletedEvent();
  const raw = rawOf(event);

  it("TC-SEC-PAY-007-003 the order is the signature, the stage 2 hook, the checks of step 5, the repository, the dispatch, and the hook is called once", async () => {
    const store = createFakeReceipts();
    const rig = createIntakeRig({
      receipts: store.repository,
      afterVerification: async () => undefined,
    });
    expect((await rig.post(raw, header(raw))).status).toBe(202);
    expect(rig.order).toEqual(["verify", "after", "read_event", "resolve", "dispatch"]);
    expect(rig.afterCalls()).toBe(1);
  });

  it("TC-SEC-PAY-007-003 a Response from the hook is returned as it is and the repository and the dispatch are never reached", async () => {
    const store = createFakeReceipts();
    const rig = createIntakeRig({
      receipts: store.repository,
      afterVerification: async () => new Response("limited", { status: 429 }),
    });
    const response = await rig.post(raw, header(raw));
    expect(response.status).toBe(429);
    expect(await response.text()).toBe("limited");
    expect(rig.order).toEqual(["verify", "after"]);
    expect(store.inputs).toHaveLength(0);
    expect(rig.dispatched).toHaveLength(0);
    expect(rig.of(FAIL_CLOSED_EVENT)).toHaveLength(0);
  });
});

describe("TC-SEC-PAY-012-001 a correctly signed Event of the other Stripe mode is refused and leaves no Receipt (SEC-PAY-012, INF-PRV-001, SEC-PAY-011, plan Q2 / W-3 recommended value)", () => {
  const cases: [string, "test" | "live", boolean][] = [
    ["a test-mode verifier and a livemode:true Event", "test", true],
    ["a live-mode verifier and a livemode:false Event", "live", false],
  ];

  it.each(cases)(
    "TC-SEC-PAY-012-001 %s: 400 WEBHOOK_SIGNATURE_INVALID after the stage 2 hook (the signature is valid, so it counts), the repository and the dispatch are not reached, and one STRIPE_MODE_MISMATCH ERROR record is written",
    async (_name, mode, livemode) => {
      const store = createFakeReceipts();
      const rig = createIntakeRig({
        mode,
        receipts: store.repository,
        afterVerification: async () => undefined,
      });
      const raw = rawOf(checkoutCompletedEvent({ livemode }));
      const { status, error } = await errorOf(await rig.post(raw, header(raw)));
      expect(status).toBe(400);
      expect(error).toMatchObject({
        code: "WEBHOOK_SIGNATURE_INVALID",
        retryable: false,
        details: null,
      });
      expect(rig.afterCalls()).toBe(1);
      expect(rig.order).toEqual(["verify", "after", "read_event"]);
      expect(store.inputs).toHaveLength(0);
      expect(rig.dispatched).toHaveLength(0);
      const records = rig.of(FAIL_CLOSED_EVENT);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        control_category: "webhook_signature",
        level: "ERROR",
        result: "REJECTED",
        failure_class: "SECURITY_FAILURE",
        error_code: "STRIPE_MODE_MISMATCH",
      });
    },
  );

  it("TC-SEC-PAY-012-001 positive control: a live-mode verifier accepts a livemode:true Event and records it with livemode true", async () => {
    const store = createFakeReceipts();
    const rig = createIntakeRig({ mode: "live", receipts: store.repository });
    const raw = rawOf(checkoutCompletedEvent({ livemode: true }));
    expect((await rig.post(raw, header(raw))).status).toBe(202);
    expect(store.inputs[0]?.livemode).toBe(true);
  });
});

describe("TC-PAY-WHK-003-001 a correctly signed Event whose top-level account is neither absent nor null is refused, whatever its value: this system does not use Stripe Connect (PAY-WHK-003, PAY-WHK-015, SPEC-070 section 8 / section 17.1 step 3, SPEC-110 section 32 step 5, OBS-SEC-012, UCR-070-003 in PR #158, review of PR #157)", () => {
  const present: [string, unknown][] = [
    ["a well-formed acct_ ID", "acct_synthetic0001"],
    ["another well-formed acct_ ID", "acct_1SyntheticAccount0002"],
    ["an upper-case prefix", "ACCT_synthetic0001"],
    ["a bare prefix", "acct_"],
    ["another object's ID", "cus_synthetic0001"],
    ["an empty string", ""],
    ["a number", 5],
    ["an object", { id: "acct_synthetic0001" }],
    ["an array", ["acct_synthetic0001"]],
    ["an ID longer than 255 characters", `acct_${"x".repeat(300)}`],
  ];

  it.each(present)(
    "TC-PAY-WHK-003-001 %s: 400 WEBHOOK_SIGNATURE_INVALID after the stage 2 hook (the signature is valid, so it counts), the repository and the dispatch are not reached, and one WEBHOOK_EVENT_INVALID ERROR record is written",
    async (_name, account) => {
      const store = createFakeReceipts();
      const rig = createIntakeRig({
        receipts: store.repository,
        afterVerification: async () => undefined,
      });
      const raw = rawOf(checkoutCompletedEvent({ account }));
      const { status, error, text } = await errorOf(await rig.post(raw, header(raw)));
      expect(status).toBe(400);
      expect(error).toMatchObject({
        code: "WEBHOOK_SIGNATURE_INVALID",
        retryable: false,
        details: null,
      });
      expect(text).not.toContain(TEST_EVENT_ID);
      expect(rig.afterCalls()).toBe(1);
      expect(rig.order).toEqual(["verify", "after", "read_event"]);
      expect(store.inputs).toHaveLength(0);
      expect(rig.dispatched).toHaveLength(0);
      const records = rig.of(FAIL_CLOSED_EVENT);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        control_category: "webhook_signature",
        level: "ERROR",
        result: "REJECTED",
        failure_class: "SECURITY_FAILURE",
        error_code: "WEBHOOK_EVENT_INVALID",
      });
    },
  );

  it.each([
    ["no account", {}],
    ["account null", { account: null }],
  ] as const)(
    "TC-PAY-WHK-003-001 positive control, %s: dispatched once and recorded with stripeAccountId null (SPEC-070 section 8: stripe_account_id holds no value)",
    async (_name, overrides) => {
      const store = createFakeReceipts();
      const rig = createIntakeRig({ receipts: store.repository });
      const raw = rawOf(checkoutCompletedEvent({ ...overrides }));
      expect((await rig.post(raw, header(raw))).status).toBe(202);
      expect(store.inputs[0]?.stripeAccountId).toBeNull();
      expect(rig.dispatched).toHaveLength(1);
      expect(rig.of(FAIL_CLOSED_EVENT)).toHaveLength(0);
    },
  );
});

describe("TC-SEC-ABU-030-001 a correctly signed request that the checks of step 5 refuse has already passed stage 2 and consumed the global counter; an invalid signature does not (SEC-ABU-030, SEC-ABU-013, SPEC-110 section 32 Rate limit and section 24.1, SEC-PAY-011, review of PR #157)", () => {
  const refused: [string, string, string][] = [
    ["a body that is not JSON", "{not json", "WEBHOOK_EVENT_INVALID"],
    [
      "JSON that is not a provider event",
      JSON.stringify({ id: TEST_EVENT_ID, object: "list" }),
      "WEBHOOK_EVENT_INVALID",
    ],
    [
      "an Event with a top-level account",
      rawOf(checkoutCompletedEvent({ account: "acct_synthetic0001" })),
      "WEBHOOK_EVENT_INVALID",
    ],
    [
      "an Event of the other Stripe mode",
      rawOf(checkoutCompletedEvent({ livemode: true })),
      "STRIPE_MODE_MISMATCH",
    ],
  ];

  /** A stand-in for the global rule: admits `limit` requests, then answers 429 (PR-L1-4c mounts the real limiter). */
  function globalLimit(limit: number) {
    const state = { consumed: 0 };
    const hook = async () => {
      state.consumed += 1;
      return state.consumed > limit ? new Response("limited", { status: 429 }) : undefined;
    };
    return { state, hook };
  }

  it.each(refused)(
    "TC-SEC-ABU-030-001 %s: the hook runs once before the checks of step 5, then 400 WEBHOOK_SIGNATURE_INVALID with one refusal record and no Receipt",
    async (_name, raw, errorCode) => {
      const store = createFakeReceipts();
      const limit = globalLimit(10);
      const rig = createIntakeRig({ receipts: store.repository, afterVerification: limit.hook });
      const { status, error } = await errorOf(await rig.post(raw, header(raw)));
      expect(status).toBe(400);
      expect(error).toMatchObject({ code: "WEBHOOK_SIGNATURE_INVALID", retryable: false });
      expect(rig.order).toEqual(["verify", "after", "read_event"]);
      expect(limit.state.consumed).toBe(1);
      expect(store.inputs).toHaveLength(0);
      expect(rig.dispatched).toHaveLength(0);
      const records = rig.of(FAIL_CLOSED_EVENT);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ error_code: errorCode });
    },
  );

  it.each(refused)(
    "TC-SEC-ABU-030-001 %s over the global limit: the hook's 429 is the answer, the checks of step 5 are not reached and no refusal record is written",
    async (_name, raw) => {
      const store = createFakeReceipts();
      const limit = globalLimit(0);
      const rig = createIntakeRig({ receipts: store.repository, afterVerification: limit.hook });
      const response = await rig.post(raw, header(raw));
      expect(response.status).toBe(429);
      expect(rig.order).toEqual(["verify", "after"]);
      expect(limit.state.consumed).toBe(1);
      expect(store.inputs).toHaveLength(0);
      expect(rig.of(FAIL_CLOSED_EVENT)).toHaveLength(0);
    },
  );

  it("TC-SEC-ABU-030-001 refused Events count toward the global limit, invalid signatures do not: with a limit of 2, two refused Events and any number of invalid signatures leave the next valid Event at 429", async () => {
    const store = createFakeReceipts();
    const limit = globalLimit(2);
    const rig = createIntakeRig({ receipts: store.repository, afterVerification: limit.hook });
    const answers: number[] = [];
    for (const [, raw] of refused.slice(0, 2)) {
      answers.push((await rig.post(raw, header(raw))).status);
      const bad = rawOf(checkoutCompletedEvent());
      answers.push(
        (await rig.post(bad, { "Stripe-Signature": sign(bad, WEBHOOK_SECRET_OTHER) })).status,
      );
    }
    const valid = rawOf(checkoutCompletedEvent());
    answers.push((await rig.post(valid, header(valid))).status);
    expect(answers).toEqual([400, 400, 400, 400, 429]);
    expect(limit.state.consumed).toBe(3);
    expect(store.inputs).toHaveLength(0);
    expect(rig.dispatched).toHaveLength(0);
  });
});

describe("TC-PAY-WHK-008-001 a second delivery of an Event ID that is already PROCESSED or IGNORED does no business work; FAILED_RETRYABLE is handed to the dispatch as the same Event (PAY-WHK-008, OBS-WHK-002, API-WHK-001, SPEC-110 section 32 steps 5-7)", () => {
  const event = checkoutCompletedEvent();
  const raw = rawOf(event);

  it("TC-PAY-WHK-008-001 a new Event ID: the repository gets the Event's own values and the SHA-256 of the raw bytes, and the dispatch gets the verified Event with receipt RECEIVED / created and the updated_at the creation returned", async () => {
    const store = createFakeReceipts();
    const rig = createIntakeRig({ receipts: store.repository });
    const response = await rig.post(raw, header(raw));
    expect(response.status).toBe(202);
    expect(store.inputs).toHaveLength(1);
    const input = store.inputs[0];
    expect(input).toMatchObject({
      stripeEventId: TEST_EVENT_ID,
      eventType: "checkout.session.completed",
      stripeObjectId: TEST_SESSION_ID,
      stripeAccountId: null,
      livemode: false,
    });
    expect(Buffer.from(input?.payloadSha256 as Uint8Array).equals(sha256Of(raw))).toBe(true);
    expect(input?.canonicalSnapshot).toMatchObject({
      event_id: TEST_EVENT_ID,
      event_type: "checkout.session.completed",
      object_id: TEST_SESSION_ID,
    });
    expect(rig.dispatched).toHaveLength(1);
    expect(rig.dispatched[0]?.event.id).toBe(TEST_EVENT_ID);
    expect(rig.dispatched[0]?.receipt).toEqual({
      stripeEventId: TEST_EVENT_ID,
      state: "RECEIVED",
      created: true,
      updatedAt: store.versions.get(TEST_EVENT_ID),
    });
    expect(rig.dispatched[0]?.receipt.updatedAt).toBe(syntheticReceiptVersion(1));
    // A Receipt this request created is not taken over.
    expect(store.takeOverCalls).toEqual([]);
  });

  it.each(["PROCESSED", "IGNORED"] as const)(
    "TC-PAY-WHK-008-001 an existing %s Receipt: 200 with the shared success envelope and an empty data object, and the dispatch is never called",
    async (state) => {
      const store = createFakeReceipts({ [TEST_EVENT_ID]: state });
      const rig = createIntakeRig({ receipts: store.repository });
      const response = await rig.post(raw, header(raw));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        data: {},
        meta: { request_id: SYNTHETIC_REQUEST_ID },
      });
      expect(store.inputs).toHaveLength(1);
      expect(rig.dispatched).toHaveLength(0);
    },
  );

  it("TC-PAY-WHK-008-001 an existing FAILED_RETRYABLE Receipt: the same Event is dispatched again with receipt FAILED_RETRYABLE / created false and the updated_at the read returned, and the dispatch's response is the answer", async () => {
    const store = createFakeReceipts({ [TEST_EVENT_ID]: "FAILED_RETRYABLE" });
    const rig = createIntakeRig({ receipts: store.repository });
    const response = await rig.post(raw, header(raw));
    expect(response.status).toBe(202);
    expect(rig.dispatched).toHaveLength(1);
    expect(rig.dispatched[0]?.event.id).toBe(TEST_EVENT_ID);
    expect(rig.dispatched[0]?.receipt).toEqual({
      stripeEventId: TEST_EVENT_ID,
      state: "FAILED_RETRYABLE",
      created: false,
      updatedAt: store.versions.get(TEST_EVENT_ID),
    });
    expect(rig.dispatched[0]?.receipt.updatedAt).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/,
    );
    expect(store.takeOverCalls).toEqual([]);
  });

  it("TC-PAY-WHK-008-001 two deliveries in a row: the first is dispatched, and once the Receipt is PROCESSED the second is a 200 that does not dispatch again", async () => {
    const store = createFakeReceipts();
    const rig = createIntakeRig({ receipts: store.repository });
    expect((await rig.post(raw, header(raw))).status).toBe(202);
    store.states.set(TEST_EVENT_ID, "PROCESSED");
    expect((await rig.post(raw, header(raw))).status).toBe(200);
    expect(rig.dispatched).toHaveLength(1);
  });
});

describe("TC-PAY-WHK-008-002 a second delivery of a RECEIVED Receipt starts no business work unless its takeover updates the row: 503 TEMPORARY_UNAVAILABLE without dispatch, or the same Event dispatched once by the request that took it over (SPEC-110 section 32 step 9 / section 32.2, PAY-WHK-008, PAY-IDM-003, API-WHK-001)", () => {
  const raw = rawOf(checkoutCompletedEvent());

  it("TC-PAY-WHK-008-002 a RECEIVED Receipt updated within the last 8 seconds (the takeover updates no row): 503 TEMPORARY_UNAVAILABLE (retryable true, details null, nothing of the Event in the answer), the takeover was tried once after the resolve, the dispatch is not called and the Receipt is left as it is", async () => {
    const store = createFakeReceipts({ [TEST_EVENT_ID]: "RECEIVED" });
    const before = store.versions.get(TEST_EVENT_ID);
    const rig = createIntakeRig({ receipts: store.repository });
    const { status, error, text } = await errorOf(await rig.post(raw, header(raw)));
    expect(status).toBe(503);
    expect(error).toEqual({
      code: "TEMPORARY_UNAVAILABLE",
      message: expect.any(String),
      request_id: SYNTHETIC_REQUEST_ID,
      retryable: true,
      details: null,
    });
    expect(text).not.toContain(TEST_EVENT_ID);
    expect(store.inputs).toHaveLength(1);
    expect(store.takeOverCalls).toEqual([TEST_EVENT_ID]);
    expect(rig.order).toEqual(["verify", "read_event", "resolve", "take_over"]);
    expect(rig.dispatched).toHaveLength(0);
    expect(store.states.get(TEST_EVENT_ID)).toBe("RECEIVED");
    expect(store.versions.get(TEST_EVENT_ID)).toBe(before);
  });

  it("TC-PAY-WHK-008-002 a RECEIVED Receipt last updated more than 8 seconds ago (the takeover updates the row): the same Event is dispatched once with receipt RECEIVED / created false and the updated_at the takeover wrote, and the dispatch's response is the answer", async () => {
    const store = createFakeReceipts({ [TEST_EVENT_ID]: "RECEIVED" });
    store.stale.add(TEST_EVENT_ID);
    const before = store.versions.get(TEST_EVENT_ID);
    const rig = createIntakeRig({ receipts: store.repository });
    const response = await rig.post(raw, header(raw));
    expect(response.status).toBe(202);
    expect(rig.order).toEqual(["verify", "read_event", "resolve", "take_over", "dispatch"]);
    expect(rig.dispatched).toHaveLength(1);
    expect(rig.dispatched[0]?.event.id).toBe(TEST_EVENT_ID);
    const after = store.versions.get(TEST_EVENT_ID);
    expect(after).not.toBe(before);
    expect(rig.dispatched[0]?.receipt).toEqual({
      stripeEventId: TEST_EVENT_ID,
      state: "RECEIVED",
      created: false,
      updatedAt: after,
    });
    // The takeover does not change the state (SPEC-110 section 32 step 9).
    expect(store.states.get(TEST_EVENT_ID)).toBe("RECEIVED");
  });

  it("TC-PAY-WHK-008-002 two later deliveries of a stale RECEIVED Receipt: only the first takes it over and is dispatched; the second finds the row just updated and is 503 TEMPORARY_UNAVAILABLE without dispatch", async () => {
    const store = createFakeReceipts({ [TEST_EVENT_ID]: "RECEIVED" });
    store.stale.add(TEST_EVENT_ID);
    const rig = createIntakeRig({ receipts: store.repository });
    expect((await rig.post(raw, header(raw))).status).toBe(202);
    const { status, error } = await errorOf(await rig.post(raw, header(raw)));
    expect(status).toBe(503);
    expect(error.code).toBe("TEMPORARY_UNAVAILABLE");
    expect(store.takeOverCalls).toEqual([TEST_EVENT_ID, TEST_EVENT_ID]);
    expect(rig.dispatched).toHaveLength(1);
  });

  it.each(["PROCESSED", "IGNORED", "FAILED_RETRYABLE", "REVIEW_REQUIRED"] as const)(
    "TC-PAY-WHK-008-002 an existing %s Receipt is never taken over, even when it is old",
    async (state) => {
      const store = createFakeReceipts({ [TEST_EVENT_ID]: state });
      store.stale.add(TEST_EVENT_ID);
      const rig = createIntakeRig({ receipts: store.repository });
      await rig.post(raw, header(raw));
      expect(store.takeOverCalls).toEqual([]);
    },
  );
});

describe("TC-PAY-WHK-008-003 a second delivery of a REVIEW_REQUIRED Receipt is a 200 that does no business work, so a resend alone does not try to resolve it (SPEC-110 section 32.2, PAY-WHK-008, API-WHK-001)", () => {
  const raw = rawOf(checkoutCompletedEvent());

  it("TC-PAY-WHK-008-003 an existing REVIEW_REQUIRED Receipt: 200 with the shared success envelope and an empty data object, the dispatch is not called, and the state is left as it is", async () => {
    const store = createFakeReceipts({ [TEST_EVENT_ID]: "REVIEW_REQUIRED" });
    const rig = createIntakeRig({ receipts: store.repository });
    const response = await rig.post(raw, header(raw));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      data: {},
      meta: { request_id: SYNTHETIC_REQUEST_ID },
    });
    expect(store.inputs).toHaveLength(1);
    expect(rig.dispatched).toHaveLength(0);
    expect(store.states.get(TEST_EVENT_ID)).toBe("REVIEW_REQUIRED");
  });
});

describe("TC-REL-WHK-003-001 a Receipt that cannot be saved because of a database failure is a 5xx that Stripe retries, and nothing is dispatched (REL-WHK-003, REL-DB-006, SPEC-110 section 50; the real PostgreSQL faults are in db/l1-4a-stripe-webhook-intake-db.test.ts)", () => {
  const raw = rawOf(checkoutCompletedEvent());
  const SECRET_MARKER = "synthetic-private-marker-l14a";

  it.each([
    [
      "a connection failure (SQLSTATE 08006)",
      { kind: "throw", error: syntheticSqlstateError("08006", SECRET_MARKER) },
    ],
    [
      "a statement timeout (SQLSTATE 57014)",
      { kind: "throw", error: syntheticSqlstateError("57014", SECRET_MARKER) },
    ],
    ["an unknown COMMIT outcome", { kind: "commit_unknown" }],
  ] as const)(
    "TC-REL-WHK-003-001 %s: 503 DATABASE_TEMPORARY_FAILURE (retryable true) and the dispatch is not called",
    async (_name, failure) => {
      const store = createFakeReceipts();
      store.failWith(failure);
      const rig = createIntakeRig({ receipts: store.repository });
      const { status, error, text } = await errorOf(await rig.post(raw, header(raw)));
      expect(status).toBe(503);
      expect(error).toEqual({
        code: "DATABASE_TEMPORARY_FAILURE",
        message: expect.any(String),
        request_id: SYNTHETIC_REQUEST_ID,
        retryable: true,
        details: null,
      });
      expect(text).not.toContain(SECRET_MARKER);
      expect(rig.dispatched).toHaveLength(0);
      // The verifier's refusal record is not written: the signature was fine.
      expect(rig.of(FAIL_CLOSED_EVENT)).toHaveLength(0);
    },
  );

  it.each([
    [
      "a connection failure (SQLSTATE 08006)",
      { kind: "throw", error: syntheticSqlstateError("08006", SECRET_MARKER) },
    ],
    [
      "a statement timeout (SQLSTATE 57014)",
      { kind: "throw", error: syntheticSqlstateError("57014", SECRET_MARKER) },
    ],
    ["an unknown COMMIT outcome", { kind: "commit_unknown" }],
  ] as const)(
    "TC-REL-WHK-003-001 the takeover of a stale RECEIVED Receipt fails with %s: 503 DATABASE_TEMPORARY_FAILURE (retryable true) and the dispatch is not called",
    async (_name, failure) => {
      const store = createFakeReceipts({ [TEST_EVENT_ID]: "RECEIVED" });
      store.stale.add(TEST_EVENT_ID);
      store.failTakeOverWith(failure);
      const rig = createIntakeRig({ receipts: store.repository });
      const { status, error, text } = await errorOf(await rig.post(raw, header(raw)));
      expect(status).toBe(503);
      expect(error).toEqual({
        code: "DATABASE_TEMPORARY_FAILURE",
        message: expect.any(String),
        request_id: SYNTHETIC_REQUEST_ID,
        retryable: true,
        details: null,
      });
      expect(text).not.toContain(SECRET_MARKER);
      expect(store.takeOverCalls).toEqual([TEST_EVENT_ID]);
      expect(rig.dispatched).toHaveLength(0);
    },
  );

  it("TC-REL-WHK-003-001 a takeover that throws something other than a database failure is 500 INTERNAL_ERROR with nothing of it in the answer, and the dispatch is not called", async () => {
    const store = createFakeReceipts({ [TEST_EVENT_ID]: "RECEIVED" });
    store.stale.add(TEST_EVENT_ID);
    store.failTakeOverWith({ kind: "throw", error: new Error(SECRET_MARKER) });
    const rig = createIntakeRig({ receipts: store.repository });
    const { status, error, text } = await errorOf(await rig.post(raw, header(raw)));
    expect(status).toBe(500);
    expect(error.code).toBe("INTERNAL_ERROR");
    expect(text).not.toContain(SECRET_MARKER);
    expect(rig.dispatched).toHaveLength(0);
  });

  it("TC-REL-WHK-003-001 an exception that is not a database failure is 500 INTERNAL_ERROR with nothing of it in the answer, and the dispatch is not called", async () => {
    const store = createFakeReceipts();
    store.failWith({ kind: "throw", error: new Error(SECRET_MARKER) });
    const rig = createIntakeRig({ receipts: store.repository });
    const { status, error, text } = await errorOf(await rig.post(raw, header(raw)));
    expect(status).toBe(500);
    expect(error.code).toBe("INTERNAL_ERROR");
    expect(text).not.toContain(SECRET_MARKER);
    expect(rig.dispatched).toHaveLength(0);
  });
});
