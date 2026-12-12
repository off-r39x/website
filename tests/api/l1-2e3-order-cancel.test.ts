import { describe, expect, it } from "vitest";
import {
  ATTEMPT_REF,
  awaitingContext,
  CASE_REF_ENT,
  CASE_REF_GDS,
  completionOf,
  type createRecordingCancellationStore,
  dataOf,
  errorOf,
  expectedClaim,
  foundContext,
  ITEM_KEYS,
  lifecycleOf,
  MISSING_ORDER_REF,
  ORDER_REF,
  OTHER_KEY,
  OTHER_ORDER_REF,
  orderCancelRig,
  PROFILE_REF,
  principalRow,
  releasedResult,
  reviewOf,
  reviewRequiredResult,
  SESSION_ID,
  SUBJECT,
} from "../harness/api/order-cancel-rig.ts";
import { testAuthSubjectRef } from "../harness/rate-limit/api.ts";

// PR-L1-2e-3 C1 (TC-API-IDM-011-003, TC-OBS-REC-005-003, TC-API-003-209; no database): the HTTP contract of API-ORD-002
// (POST /api/v1/self/orders/{order_ref}/cancel, SPEC-110 §30, §18.1, §24.1, §49, §61 Acceptance 46, 47, 51, 57, 58;
// SPEC-150 REL-REC-018 / 019; SPEC-160 §22.1 OBS-REC-004..008) on createApp with a stub Principal source, a recording
// stand-in of the store (tests/harness/api/order-cancel-rig.ts), the scripted Provider port double and the in-memory rate
// limit. The real-PostgreSQL proof of the same table is tests/db/l1-2e3-order-cancel-api.test.ts; this file fixes what the
// route and the service decide from what the store reports, and that they never reach a store function or the port that
// the table forbids (TST-GEN-002). Decisions of the user (G-a 2026-12-12): Q-A=A the Provider adapter is not in this PR (the
// port and its double only; the route is mounted only when the app is given the port), Q-C=A an AWAITING_PAYMENT Order
// without an active Payment Binding is 500 after the step 1 record read, with no record written and no port call, Q-D=A the response carries `Cache-Control:
// no-store, private, max-age=0` and `Pragma: no-cache`. Written before the route exists: the path is 404 until C4 (the
// types of the store are declared in the harness, not imported). TC-API-003-209 covers the store-result
// mapping that has no real-database form (a release result the real store reaches only through a race or a defect). Synthetic data only.

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const EVENT = "consistency_review.lifecycle.changed";
const KEYS = [
  "timestamp",
  "schema_version",
  "service",
  "environment",
  "event_name",
  "level",
  "result",
  "failure_class",
  "review_lifecycle_action",
  "error_code",
  "target_type",
  "target_ref",
  "consistency_review_ref",
  "business_cause_ref",
  "request_id",
  "operation_id",
  "operation_execution_id",
  "actor_type",
  "actor_ref",
  "is_retry",
].sort();
const TABLE = {
  OPEN: { level: "ERROR", result: "SUCCESS", failure_class: "CONSISTENCY_FAILURE" },
  RECURRENCE: { level: "ERROR", result: "SUCCESS", failure_class: "CONSISTENCY_FAILURE" },
  DEDUPE: { level: "ERROR", result: "NOOP", failure_class: "CONSISTENCY_FAILURE" },
} as const;

function canceledOrderRow() {
  return {
    orderRef: ORDER_REF,
    purpose: "ENTRY_GOODS_PURCHASE" as const,
    state: "CANCELED" as const,
    createdAt: "2026-12-01T01:02:03.456Z",
    totalAmount: "7500",
    currency: "JPY",
    lines: [
      {
        lineNo: 1,
        kind: "ENTRY" as const,
        targetRef: "00000000-0000-4000-8000-000000000511",
        name: "synthetic-entry-ticket",
        quantity: 2,
        unitAmount: "3000",
        lineTotalAmount: "6000",
        slot: null,
      },
      {
        lineNo: 2,
        kind: "GOODS" as const,
        targetRef: "00000000-0000-4000-8000-000000000512",
        name: "synthetic-goods",
        quantity: 1,
        unitAmount: "1500",
        lineTotalAmount: "1500",
        slot: null,
      },
    ],
    entryTicketRefs: [],
    goodsItemRefs: [],
    receiptUrl: null,
    reservationRef: null,
  };
}

/** The wire item the Order of `canceledOrderRow()` shows (SPEC-110 §30 Success: the API-ORD-001 item, built from the current state). */
const CANCELED_ITEM = {
  order_ref: ORDER_REF,
  purpose: "ENTRY_GOODS_PURCHASE",
  state: "CANCELED",
  outcome: "TERMINAL_FAILURE",
  created_at: "2026-12-01T01:02:03.456Z",
  total: { amount: "7500", currency: "JPY" },
  items: [
    { kind: "ENTRY", name: "synthetic-entry-ticket", quantity: 2 },
    { kind: "GOODS", name: "synthetic-goods", quantity: 1 },
  ],
};

/** A rig whose store answers `context` for the Order and whose owner read answers the CANCELED item. */
function rigFor(context = foundContext("PREPARED")) {
  const r = orderCancelRig();
  r.store.respond("context", context);
  return r;
}
/**
 * Nothing is written, released or asked of the port. `recordReads` is how many times the lock-free record read of SPEC-110 §30
 * step 1 ran: 0 where the request stops before it (a refusal before or at the lookup), 1 where the Order was found and a
 * state decision follows (step 1 reads "before the state decision", whatever the State).
 */
const untouched = (r: ReturnType<typeof orderCancelRig>, recordReads = 0) => {
  const store = r.store as ReturnType<typeof createRecordingCancellationStore>;
  expect(store.calls.readRecord, "readRecord").toHaveLength(recordReads);
  expect(store.calls.record, "record").toEqual([]);
  expect(store.calls.release, "release").toEqual([]);
  expect(r.closer.calls, "port").toEqual([]);
};

describe("TC-API-IDM-011-003 the Idempotency-Key and the request are checked after authentication, authorization and the owner-safe lookup, and before any record or release (API-IDM-011, SPEC-110 §30, §61 Acceptance 47, 51)", () => {
  const BAD_KEYS: [string, string | undefined][] = [
    ["missing", undefined],
    ["15 characters", "k".repeat(15)],
    ["129 characters", "k".repeat(129)],
    ["a control character", `synthetic-key-0000\u0007001`],
    ["a non-ASCII character", "synthetic-key-0000000é01"],
  ];
  it.each(BAD_KEYS)(
    "TC-API-IDM-011-003 a key that is %s is 400 VALIDATION_FAILED with details null; no record is read or written, nothing is released and the port is not called",
    async (_name, key) => {
      const r = rigFor();
      const res = await r.cancel(ORDER_REF, { "Idempotency-Key": key });
      expect(res.status).toBe(400);
      const error = await errorOf(res);
      expect(error.code).toBe("VALIDATION_FAILED");
      expect(error.details).toBeNull();
      untouched(r);
    },
  );

  it("TC-API-IDM-011-003 a valid key and a body of {} pass; a body with a member, a non-object body and malformed JSON are 400 before the store is read: VALIDATION_FAILED for a member and a non-object body, MALFORMED_REQUEST for broken JSON (SPEC-110 §21: JSON / syntax)", async () => {
    const cases: [string, string][] = [
      ['{"extra":1}', "VALIDATION_FAILED"],
      ["[]", "VALIDATION_FAILED"],
      ["null", "VALIDATION_FAILED"],
      ["{", "MALFORMED_REQUEST"],
      ["", "MALFORMED_REQUEST"],
    ];
    for (const [body, code] of cases) {
      const r = rigFor();
      const res = await r.cancelRaw(ORDER_REF, body);
      expect(res.status, body).toBe(400);
      expect((await errorOf(res)).code, body).toBe(code);
      expect(r.store.calls.context, body).toEqual([]);
      untouched(r);
    }
  });

  it("TC-API-IDM-011-003 a path that is not a canonical UUID is 400 VALIDATION_FAILED before the lookup (Acceptance 51): nothing is read", async () => {
    for (const path of ["not-a-uuid", "00000000-0000-4000-8000-00000000070", `${ORDER_REF}x`]) {
      const r = rigFor();
      const res = await r.cancel(path);
      expect(res.status, path).toBe(400);
      expect((await errorOf(res)).code, path).toBe("VALIDATION_FAILED");
      expect(r.store.calls.context, path).toEqual([]);
      untouched(r);
    }
  });

  it("TC-API-IDM-011-003 authentication, the Email, the Business Profile and the lookup come first: no token 401, an unverified Email 403 EMAIL_VERIFICATION_REQUIRED, no Profile 403, a missing Order 404 (each with a missing key); the store is not touched for the first three", async () => {
    const noKey = { "Idempotency-Key": undefined };
    const cases: [
      string,
      () => ReturnType<typeof orderCancelRig>,
      Record<string, string | undefined>,
      number,
      string,
    ][] = [
      [
        "no token",
        () => rigFor(),
        { ...noKey, Authorization: undefined },
        401,
        "AUTHENTICATION_REQUIRED",
      ],
      [
        "bad token",
        () => rigFor(),
        { ...noKey, Authorization: "Bearer e30.e30.YmFk" },
        401,
        "AUTHENTICATION_REQUIRED",
      ],
      [
        "unverified Email",
        () => {
          const r = orderCancelRig({ principal: () => principalRow("unverified") });
          r.store.respond("context", foundContext());
          return r;
        },
        noKey,
        403,
        "EMAIL_VERIFICATION_REQUIRED",
      ],
      [
        "no Business Profile",
        () => {
          const r = orderCancelRig({ principal: () => principalRow("no_profile") });
          r.store.respond("context", foundContext());
          return r;
        },
        noKey,
        403,
        "AUTHORIZATION_DENIED",
      ],
    ];
    for (const [name, build, headers, status, code] of cases) {
      const r = build();
      const res = await r.cancel(ORDER_REF, headers);
      expect(res.status, name).toBe(status);
      expect((await errorOf(res)).code, name).toBe(code);
      expect(r.store.calls.context, name).toEqual([]);
      untouched(r);
    }
    const missing = rigFor();
    missing.store.respond("context", { kind: "not_found" });
    const res = await missing.cancel(MISSING_ORDER_REF, noKey);
    expect(res.status).toBe(404);
    expect((await errorOf(res)).code).toBe("RESOURCE_NOT_FOUND");
    untouched(missing);
  });
});

describe("TC-API-003-209 API-ORD-002 maps what the store reports to the SPEC-110 §30 table, and reaches only the store functions and the port the row allows (SPEC-110 §30, §18.1; SPEC-070 §27; SPEC-150 REL-PAY-004)", () => {
  const expectItem = async (res: Response) => {
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: Record<string, unknown>;
      meta: { request_id: string };
    };
    expect(body.data).toEqual(CANCELED_ITEM);
    expect(Object.keys(body.data).sort()).toEqual(ITEM_KEYS);
    expect(body.meta.request_id).toBe(res.headers.get("X-Request-Id"));
  };
  const expectFailure = async (res: Response, status: number, code: string) => {
    expect(res.status).toBe(status);
    const error = await errorOf(res);
    expect(error.code).toBe(code);
    expect(error.details).toBeNull();
    return error;
  };

  it("TC-API-003-209 the route is not mounted without the Provider port: POST …/cancel is 404 RESOURCE_NOT_FOUND (Q8-A) and the lookup is never made", async () => {
    const r = orderCancelRig({ omitOrderCancellation: true });
    const res = await r.cancel(ORDER_REF);
    await expectFailure(res, 404, "RESOURCE_NOT_FOUND");
    expect(r.store.calls.context).toEqual([]);
  });

  it("TC-API-003-209 the lookup is made for the verified Profile and the lower-case reference; an upper-case path gives the same lookup and the same request digest", async () => {
    const lettered = "00000000-0000-4000-8000-0000000007ab";
    const r = orderCancelRig({ ownerOrderRef: lettered });
    r.store.respond("context", foundContext("PREPARED", { orderRef: lettered }));
    expect((await r.cancel(lettered.toUpperCase())).status).toBe(200);
    expect(r.store.calls.context).toEqual([{ profileRef: PROFILE_REF, orderRef: lettered }]);
    expect(r.store.calls.readRecord).toEqual([expectedClaim(lettered)]);
  });

  it("TC-API-003-209 a missing or another Profile's Order is 404 RESOURCE_NOT_FOUND with the same body, and writes no Stage 3 counter (API-RLC-006); nothing else is reached", async () => {
    const r = rigFor();
    r.store.respond("context", { kind: "not_found" });
    const first = await r.cancel(ORDER_REF);
    const second = await r.cancel(OTHER_ORDER_REF);
    expect([first.status, second.status]).toEqual([404, 404]);
    const strip = async (res: Response) => {
      const { error } = (await res.json()) as { error: Record<string, unknown> };
      const { request_id: _id, ...rest } = error;
      return rest;
    };
    expect(await strip(first)).toEqual(await strip(second));
    expect(r.resourceCalls()).toEqual([]);
    expect(r.resourceKeys()).toEqual([]);
    untouched(r);
  });

  it("TC-API-003-209 the lookup is before Stage 3, and Stage 3 is evaluated once for an admitted request, before any record or release (SEC-ABU-029)", async () => {
    const r = rigFor();
    expect((await r.cancel(ORDER_REF)).status).toBe(200);
    expect(r.resourceCalls()).toHaveLength(1);
    const names = r.order.filter((entry) => entry.startsWith("store:"));
    const lookup = names.indexOf("store:context");
    const stage3 = names.indexOf("store:resource");
    const release = names.indexOf("store:release");
    expect(lookup).toBeGreaterThanOrEqual(0);
    expect(stage3).toBeGreaterThan(lookup);
    expect(release).toBeGreaterThan(stage3);
  });

  it("TC-API-003-209 the lookup is unavailable: 503 DATABASE_TEMPORARY_FAILURE, nothing else is reached", async () => {
    const r = rigFor({ kind: "unavailable" });
    await expectFailure(await r.cancel(ORDER_REF), 503, "DATABASE_TEMPORARY_FAILURE");
    untouched(r);
  });

  it("TC-API-003-209 KARAOKE_PURCHASE (not decided by §30) is 500 INTERNAL_ERROR: no record is read, nothing is released, the port is not called (plan O-24)", async () => {
    const r = rigFor(foundContext("PREPARED", { purpose: "KARAOKE_PURCHASE" }));
    await expectFailure(await r.cancel(ORDER_REF), 500, "INTERNAL_ERROR");
    untouched(r);
  });

  describe("step 1: the record of the same key is read before any state decision, without a lock", () => {
    const STATES = ["PREPARED", "AWAITING_PAYMENT", "CANCELED", "CONFIRMED", "EXPIRED"] as const;
    it.each(STATES)(
      "TC-API-003-209 %s: a record of another request (digest mismatch) is 409 IDEMPOTENCY_KEY_REUSED whatever the state; nothing is written, the port is not called (Acceptance 57)",
      async (state) => {
        const r = rigFor(state === "AWAITING_PAYMENT" ? awaitingContext() : foundContext(state));
        r.store.respond("readRecord", { status: "reused" });
        await expectFailure(await r.cancel(ORDER_REF), 409, "IDEMPOTENCY_KEY_REUSED");
        expect(r.store.calls.readRecord).toEqual([expectedClaim(ORDER_REF)]);
        untouched(r, 1);
        // The record is read after the lookup and before the first possible write or Provider call.
        expect(r.store.sequence).toEqual(["context", "readRecord"]);
      },
    );

    it("TC-API-003-209 the claim is the key digest and the request digest of {params: {order_ref}, query: {}, body: {}} for the Profile", async () => {
      const r = rigFor();
      await r.cancel(ORDER_REF, { "Idempotency-Key": OTHER_KEY });
      expect(r.store.calls.readRecord).toEqual([expectedClaim(ORDER_REF, OTHER_KEY)]);
    });

    it("TC-API-003-209 the record read is unavailable: 503 DATABASE_TEMPORARY_FAILURE, nothing is written, the port is not called", async () => {
      const r = rigFor(awaitingContext());
      r.store.respond("readRecord", { status: "unavailable" });
      await expectFailure(await r.cancel(ORDER_REF), 503, "DATABASE_TEMPORARY_FAILURE");
      untouched(r, 1);
    });
  });

  describe("CANCELED: the NOOP minimal transaction writes the record and the answer is 200 (API-IDM-004, §30 Idempotency)", () => {
    it.each(["recorded", "replay"] as const)(
      "TC-API-003-209 the minimal transaction answers %s: 200 with the current item built from the Order read after it; the record call carries the claim and the Order reference; nothing is released, the port is not called",
      async (status) => {
        const r = rigFor(foundContext("CANCELED"));
        r.store.respond("record", status === "recorded" ? { status } : { status, result: null });
        await expectItem(await r.cancel(ORDER_REF));
        expect(r.store.calls.record).toEqual([
          { claim: expectedClaim(ORDER_REF), orderRef: ORDER_REF },
        ]);
        expect(r.store.calls.release).toEqual([]);
        expect(r.closer.calls).toEqual([]);
        expect(r.ownerStore.calls).toEqual([{ profileRef: PROFILE_REF, orderRef: ORDER_REF }]);
        // The Order is read after the record is committed (a transaction of its own), outside any transaction.
        const names = r.order.filter((e) => e.startsWith("store:"));
        expect(names.indexOf("store:owner-read")).toBeGreaterThan(names.indexOf("store:record"));
      },
    );
    it("TC-API-003-209 the record is reused: 409 IDEMPOTENCY_KEY_REUSED; commit_unknown and unavailable are 503 DATABASE_TEMPORARY_FAILURE", async () => {
      const reused = rigFor(foundContext("CANCELED"));
      reused.store.respond("record", { status: "reused" });
      await expectFailure(await reused.cancel(ORDER_REF), 409, "IDEMPOTENCY_KEY_REUSED");
      for (const status of ["commit_unknown", "unavailable"] as const) {
        const r = rigFor(foundContext("CANCELED"));
        r.store.respond("record", { status });
        await expectFailure(await r.cancel(ORDER_REF), 503, "DATABASE_TEMPORARY_FAILURE");
        expect(r.store.calls.release).toEqual([]);
        expect(r.closer.calls).toEqual([]);
      }
    });
  });

  describe("states that are not cancelled", () => {
    it.each(["CONFIRMED", "PAYMENT_FAILED", "EXPIRED", "REVIEW_REQUIRED"] as const)(
      "TC-API-003-209 %s is 409 STATE_CONFLICT (details null): no record, no release, no port call",
      async (state) => {
        const r = rigFor(foundContext(state));
        await expectFailure(await r.cancel(ORDER_REF), 409, "STATE_CONFLICT");
        expect(r.store.calls.record).toEqual([]);
        untouched(r, 1);
      },
    );

    const ATTEMPTS: [
      string,
      { ref: string; creationResult: "PENDING" | "SUCCEEDED" | "FAILED" | "UNKNOWN" }[],
    ][] = [
      ["one PENDING Attempt", [{ ref: ATTEMPT_REF, creationResult: "PENDING" }]],
      ["one UNKNOWN Attempt", [{ ref: ATTEMPT_REF, creationResult: "UNKNOWN" }]],
      [
        "one SUCCEEDED Attempt (with or without a Binding)",
        [{ ref: ATTEMPT_REF, creationResult: "SUCCEEDED" }],
      ],
      [
        "a FAILED Attempt next to a PENDING one",
        [
          { ref: ATTEMPT_REF, creationResult: "FAILED" },
          { ref: "00000000-0000-4000-8000-000000000712", creationResult: "PENDING" },
        ],
      ],
    ];
    it.each(ATTEMPTS)(
      "TC-API-003-209 PREPARED with %s is 424 STRIPE_TEMPORARY_FAILURE (retryable): no record, no release, no port call (REL-PAY-004)",
      async (_name, attempts) => {
        const r = rigFor(foundContext("PREPARED", { attempts }));
        const error = await expectFailure(
          await r.cancel(ORDER_REF),
          424,
          "STRIPE_TEMPORARY_FAILURE",
        );
        expect(error.retryable).toBe(true);
        expect(r.store.calls.record).toEqual([]);
        untouched(r, 1);
      },
    );
  });

  describe("PREPARED without a Checkout Session: the release transaction claims the record itself (CLAIM_IN_RELEASE)", () => {
    const FREE: [string, { ref: string; creationResult: "FAILED" }[]][] = [
      ["no Attempt", []],
      [
        "only FAILED Attempts",
        [
          { ref: ATTEMPT_REF, creationResult: "FAILED" },
          { ref: "00000000-0000-4000-8000-000000000712", creationResult: "FAILED" },
        ],
      ],
    ];
    it.each(FREE)(
      "TC-API-003-209 PREPARED with %s: release with CLAIM_IN_RELEASE, NO_CHECKOUT_SESSION, from [PREPARED] to CANCELED for the owner; no separate record, no port call; 200 with the current item",
      async (_name, attempts) => {
        const r = rigFor(foundContext("PREPARED", { attempts }));
        await expectItem(await r.cancel(ORDER_REF));
        const claim = expectedClaim(ORDER_REF);
        expect(r.store.calls.release).toEqual([
          {
            orderRef: ORDER_REF,
            actor: { kind: "CUSTOMER", principalProfileRef: PROFILE_REF },
            to: "CANCELED",
            from: ["PREPARED"],
            paymentCheck: { kind: "NO_CHECKOUT_SESSION" },
            idempotency: {
              kind: "CLAIM_IN_RELEASE",
              operationId: "API-ORD-002",
              keyDigest: claim.keyDigest,
              requestDigest: claim.requestDigest,
            },
          },
        ]);
        expect(r.store.calls.record).toEqual([]);
        expect(r.closer.calls).toEqual([]);
        expect(r.store.sequence).toEqual(["context", "readRecord", "release"]);
      },
    );
  });

  describe("AWAITING_PAYMENT: the record is committed before the Provider is asked, the Provider is asked outside any transaction (SPEC-110 §30 steps 2 and 3)", () => {
    it("TC-API-003-209 UNPAID_AND_CLOSED: record, then the port with the Order reference, the Attempt reference and the Session ID of the active Binding, then a release with RECORDED_BEFORE_PROVIDER and PROVIDER_VERIFIED_UNPAID of that Attempt; 200 with the current item", async () => {
      const r = rigFor(awaitingContext());
      r.closer.fallback({ kind: "UNPAID_AND_CLOSED" });
      await expectItem(await r.cancel(ORDER_REF));
      expect(r.store.calls.record).toEqual([
        { claim: expectedClaim(ORDER_REF), orderRef: ORDER_REF },
      ]);
      expect(r.closer.calls).toEqual([
        { orderRef: ORDER_REF, checkoutAttemptRef: ATTEMPT_REF, checkoutSessionId: SESSION_ID },
      ]);
      expect(r.store.calls.release).toEqual([
        {
          orderRef: ORDER_REF,
          actor: { kind: "CUSTOMER", principalProfileRef: PROFILE_REF },
          to: "CANCELED",
          from: ["AWAITING_PAYMENT"],
          paymentCheck: { kind: "PROVIDER_VERIFIED_UNPAID", checkoutAttemptRef: ATTEMPT_REF },
          idempotency: { kind: "RECORDED_BEFORE_PROVIDER" },
        },
      ]);
      // Stage 1 and the guard also use the rate limit store (`store:check`, `store:admit`), so the order is read from the lookup on.
      const steps = r.order.filter((e) => e.startsWith("store:") || e === "port");
      expect(
        steps.slice(steps.indexOf("store:context")).filter((e) => e !== "store:resource"),
      ).toEqual([
        "store:context",
        "store:read-record",
        "store:record",
        "port",
        "store:release",
        "store:owner-read",
      ]);
    });

    it("TC-API-003-209 a replay at step 1 still records at step 2 (the record may have expired meanwhile) and asks the Provider again", async () => {
      const r = rigFor(awaitingContext());
      r.store.respond("readRecord", { status: "replay" });
      r.store.respond("record", { status: "replay", result: null });
      await expectItem(await r.cancel(ORDER_REF));
      expect(r.store.calls.record).toHaveLength(1);
      expect(r.closer.calls).toHaveLength(1);
    });

    it("TC-API-003-209 PAID is 409 STATE_CONFLICT (details null): the record stays, the Order is not released", async () => {
      const r = rigFor(awaitingContext());
      r.closer.fallback({ kind: "PAID" });
      await expectFailure(await r.cancel(ORDER_REF), 409, "STATE_CONFLICT");
      expect(r.store.calls.record).toHaveLength(1);
      expect(r.closer.calls).toHaveLength(1);
      expect(r.store.calls.release).toEqual([]);
    });

    it("TC-API-003-209 UNRESOLVED is 424 STRIPE_TEMPORARY_FAILURE (retryable): not REVIEW_REQUIRED, not released (PAY-FLR-002)", async () => {
      const r = rigFor(awaitingContext());
      r.closer.fallback({ kind: "UNRESOLVED" });
      const error = await expectFailure(await r.cancel(ORDER_REF), 424, "STRIPE_TEMPORARY_FAILURE");
      expect(error.retryable).toBe(true);
      expect(r.store.calls.record).toHaveLength(1);
      expect(r.store.calls.release).toEqual([]);
    });

    it("TC-API-003-209 a port that throws (a contract violation) is 500 INTERNAL_ERROR: the record stays, nothing is released", async () => {
      const r = rigFor(awaitingContext());
      r.closer.fallback({ kind: "throw" });
      await expectFailure(await r.cancel(ORDER_REF), 500, "INTERNAL_ERROR");
      expect(r.store.calls.record).toHaveLength(1);
      expect(r.store.calls.release).toEqual([]);
    });

    const noBinding = () =>
      rigFor(
        foundContext("AWAITING_PAYMENT", {
          attempts: [{ ref: ATTEMPT_REF, creationResult: "SUCCEEDED" }],
          activeBinding: null,
        }),
      );

    it("TC-API-003-209 without an active Payment Binding (Q-C=A) it is 500 INTERNAL_ERROR after the step 1 record read and before step 2: one record read, no record, no release, no port call (SPEC-110 §30 step 1 reads before every state decision)", async () => {
      const r = noBinding();
      await expectFailure(await r.cancel(ORDER_REF), 500, "INTERNAL_ERROR");
      expect(r.store.calls.record).toEqual([]);
      untouched(r, 1);
      expect(r.store.sequence).toEqual(["context", "readRecord"]);
    });

    it("TC-API-003-209 without an active Payment Binding, a record of another request is 409 IDEMPOTENCY_KEY_REUSED (the second row of the table beats every state row, Acceptance 57); nothing is recorded or released, the port is not called", async () => {
      const r = noBinding();
      r.store.respond("readRecord", { status: "reused" });
      await expectFailure(await r.cancel(ORDER_REF), 409, "IDEMPOTENCY_KEY_REUSED");
      expect(r.store.calls.record).toEqual([]);
      untouched(r, 1);
    });

    it("TC-API-003-209 without an active Payment Binding, an unavailable record read is 503 DATABASE_TEMPORARY_FAILURE; nothing is recorded or released, the port is not called", async () => {
      const r = noBinding();
      r.store.respond("readRecord", { status: "unavailable" });
      await expectFailure(await r.cancel(ORDER_REF), 503, "DATABASE_TEMPORARY_FAILURE");
      expect(r.store.calls.record).toEqual([]);
      untouched(r, 1);
    });

    it("TC-API-003-209 the step 2 record is reused: 409 IDEMPOTENCY_KEY_REUSED, and commit_unknown or unavailable are 503; the port is not called and nothing is released", async () => {
      const reused = rigFor(awaitingContext());
      reused.store.respond("record", { status: "reused" });
      await expectFailure(await reused.cancel(ORDER_REF), 409, "IDEMPOTENCY_KEY_REUSED");
      expect(reused.closer.calls).toEqual([]);
      expect(reused.store.calls.release).toEqual([]);
      for (const status of ["commit_unknown", "unavailable"] as const) {
        const r = rigFor(awaitingContext());
        r.store.respond("record", { status });
        await expectFailure(await r.cancel(ORDER_REF), 503, "DATABASE_TEMPORARY_FAILURE");
        expect(r.closer.calls).toEqual([]);
        expect(r.store.calls.release).toEqual([]);
      }
    });
  });

  describe("the result of the release transaction (steps 4 to 6)", () => {
    const RELEASE_ROWS: [
      string,
      Parameters<ReturnType<typeof rigFor>["store"]["respond"]>[1],
      number,
      string | null,
    ][] = [
      ["released", releasedResult(), 200, null],
      [
        "already_released",
        { status: "already_released", order: { orderRef: ORDER_REF } },
        200,
        null,
      ],
      [
        "state_conflict",
        { status: "state_conflict", order: { orderRef: ORDER_REF } },
        409,
        "STATE_CONFLICT",
      ],
      [
        "payment_check_stale",
        { status: "payment_check_stale", order: { orderRef: ORDER_REF } },
        409,
        "STATE_CONFLICT",
      ],
      ["reused", { status: "reused" }, 409, "IDEMPOTENCY_KEY_REUSED"],
      ["not_found", { status: "not_found" }, 404, "RESOURCE_NOT_FOUND"],
      ["commit_unknown", { status: "commit_unknown" }, 503, "DATABASE_TEMPORARY_FAILURE"],
      ["unavailable", { status: "unavailable" }, 503, "DATABASE_TEMPORARY_FAILURE"],
    ];
    it.each(RELEASE_ROWS)(
      "TC-API-003-209 a PREPARED release that reports %s is %s",
      async (_name, result, status, code) => {
        const r = rigFor();
        r.store.respond("release", result as never);
        const res = await r.cancel(ORDER_REF);
        if (code === null) await expectItem(res);
        else await expectFailure(res, status, code);
        expect(lifecycleOf(r.records)).toEqual([]);
      },
    );

    it("TC-API-003-209 a release that throws (a check after the fact, a COMMITTED Allocation) is 500 INTERNAL_ERROR with no lifecycle line", async () => {
      const r = rigFor();
      r.store.throws("release", new Error("synthetic release defect"));
      await expectFailure(await r.cancel(ORDER_REF), 500, "INTERNAL_ERROR");
      expect(lifecycleOf(r.records)).toEqual([]);
    });

    it("TC-API-003-209 after a release, the Order read that builds the item is unavailable: 503 (the cancel is committed; the same key answers 200 later), and a missing Order is 500", async () => {
      const unavailable = rigFor();
      unavailable.ownerStore.inject("FP.DB.INSIDE_STATEMENT");
      await expectFailure(await unavailable.cancel(ORDER_REF), 503, "DATABASE_TEMPORARY_FAILURE");
      const missing = rigFor();
      missing.ownerStore.set([]);
      await expectFailure(await missing.cancel(ORDER_REF), 500, "INTERNAL_ERROR");
    });

    it("TC-API-003-209 the response carries the item of the Order as it is now: another State, outcome and lines than the one the store reported before the release", async () => {
      const r = rigFor();
      r.ownerStore.set([
        {
          ownerProfileRef: PROFILE_REF,
          order: { ...canceledOrderRow(), state: "CANCELED", totalAmount: "9000" },
          notifications: { kind: "read", rows: [], reservationCanceled: false },
        },
      ]);
      const res = await r.cancel(ORDER_REF);
      expect(res.status).toBe(200);
      expect((await dataOf(res)).total).toEqual({ amount: "9000", currency: "JPY" });
    });
  });
});

describe("TC-OBS-REC-005-003 API-ORD-002 writes consistency_review.lifecycle.changed for a committed counter-shortage Case (OBS-REC-004, OBS-REC-005, OBS-REC-006, OBS-REC-007, OBS-REC-008, OBS-COR-010, TST-OBS-001, SPEC-110 §49)", () => {
  const shortage = (reviews = [reviewOf()]) => {
    const r = rigFor();
    r.store.respond("release", reviewRequiredResult(reviews));
    return r;
  };
  async function expectFixed409(res: Response): Promise<string> {
    expect(res.status).toBe(409);
    expect(res.headers.get("Cache-Control")).toBe("no-store, private, max-age=0");
    expect(res.headers.get("Pragma")).toBe("no-cache");
    const raw = await res.text();
    const body = JSON.parse(raw) as { data?: unknown; error: Record<string, unknown> };
    expect(body.data).toBeUndefined();
    expect(Object.keys(body.error).sort()).toEqual([
      "code",
      "details",
      "message",
      "request_id",
      "retryable",
    ]);
    expect(body.error.code).toBe("CONSISTENCY_REVIEW_REQUIRED");
    expect(body.error.retryable).toBe(false);
    expect(body.error.details).toBeNull();
    expect(body.error.request_id).toBe(res.headers.get("X-Request-Id"));
    // The Case, the reason and the action stay out of the response (SPEC-110 §49).
    for (const value of [
      CASE_REF_ENT,
      CASE_REF_GDS,
      "COUNTER_INCONSISTENT",
      "r150:",
      "epoch",
      "OPEN",
      "RECURRENCE",
      "DEDUPE",
      "NOOP",
      "lifecycle",
    ])
      expect(raw, value).not.toContain(value);
    return String(body.error.message);
  }

  const ACTIONS: [string, ReturnType<typeof reviewOf>, "OPEN" | "RECURRENCE" | "DEDUPE"][] = [
    ["opened epoch 1", reviewOf({ status: "opened", epoch: 1 }), "OPEN"],
    [
      "opened epoch 2",
      reviewOf({ status: "opened", epoch: 2, caseRef: CASE_REF_GDS }),
      "RECURRENCE",
    ],
    ["opened epoch 3", reviewOf({ status: "opened", epoch: 3 }), "RECURRENCE"],
    ["existing, unresolved", reviewOf({ status: "existing", resolved: false }), "DEDUPE"],
    ["existing, resolved", reviewOf({ status: "existing", resolved: true }), "DEDUPE"],
    ["existing, epoch 2", reviewOf({ status: "existing", epoch: 2 }), "DEDUPE"],
  ];
  it.each(ACTIONS)(
    "TC-OBS-REC-005-003 the store reports a Case %s: 409 CONSISTENCY_REVIEW_REQUIRED and exactly one lifecycle line (%s) with the OBS-REC-006 / OBS-REC-008 fields, written before http.request.completed",
    async (_name, review, action) => {
      const r = shortage([review]);
      const res = await r.cancel(ORDER_REF);
      await expectFixed409(res);
      const lines = lifecycleOf(r.records);
      expect(lines).toHaveLength(1);
      const line = lines[0] as Record<string, unknown>;
      expect(Object.keys(line).sort()).toEqual(KEYS);
      const completed = completionOf(r.records);
      expect(completed).toHaveLength(1);
      expect(line).toMatchObject({
        service: "API",
        environment: "test",
        event_name: EVENT,
        ...TABLE[action],
        review_lifecycle_action: action,
        error_code: review.reasonCode,
        target_type: "CONSISTENCY_REVIEW",
        target_ref: review.caseRef,
        consistency_review_ref: review.caseRef,
        business_cause_ref: null,
        request_id: res.headers.get("X-Request-Id"),
        operation_id: "API-ORD-002",
        // The Business Profile's public_ref, not the auth-subject fingerprint (SPEC-160 §19.1, OBS-COR-010).
        actor_type: "AUTHENTICATED_USER",
        actor_ref: PROFILE_REF,
        is_retry: false,
      });
      expect(line.actor_ref).not.toBe(testAuthSubjectRef(SUBJECT));
      expect(String(line.operation_execution_id)).toMatch(UUID_V4);
      expect(line.operation_execution_id).toBe(completed[0]?.operation_execution_id);
      const written = JSON.stringify(line);
      for (const forbidden of ["r150:", "dedupe", "epoch", "resolved", SESSION_ID, SUBJECT])
        expect(written, forbidden).not.toContain(forbidden);
      expect(r.order.indexOf(`log:${EVENT}`)).toBeLessThan(
        r.order.indexOf("log:http.request.completed"),
      );
    },
  );

  it("TC-OBS-REC-005-003 a composite Order with two short counters writes two lines, the Entry Case first and the Goods Case second, and one 409; the message is the same as for one Case", async () => {
    const one = shortage();
    const oneMessage = await expectFixed409(await one.cancel(ORDER_REF));
    const two = shortage([
      reviewOf(),
      reviewOf({
        reasonCode: "GDS_INVENTORY_COUNTER_INCONSISTENT",
        caseRef: CASE_REF_GDS,
        status: "existing",
      }),
    ]);
    const twoMessage = await expectFixed409(await two.cancel(ORDER_REF));
    expect(twoMessage).toBe(oneMessage);
    const lines = lifecycleOf(two.records);
    expect(
      lines.map((line) => [line.error_code, line.target_ref, line.review_lifecycle_action]),
    ).toEqual([
      ["ENT_OFFERING_COUNTER_INCONSISTENT", CASE_REF_ENT, "OPEN"],
      ["GDS_INVENTORY_COUNTER_INCONSISTENT", CASE_REF_GDS, "DEDUPE"],
    ]);
  });

  it("TC-OBS-REC-005-003 the same 409 for an AWAITING_PAYMENT Order after the Provider confirmed the Session closed; the step 2 record was written first and the line follows the release", async () => {
    const r = rigFor(awaitingContext());
    r.store.respond("release", reviewRequiredResult());
    await expectFixed409(await r.cancel(ORDER_REF));
    expect(r.store.calls.record).toHaveLength(1);
    expect(lifecycleOf(r.records)).toHaveLength(1);
    const steps = r.order.filter(
      (e) => e === "store:record" || e === "port" || e === "store:release" || e === `log:${EVENT}`,
    );
    expect(steps).toEqual(["store:record", "port", "store:release", `log:${EVENT}`]);
  });

  it.each([
    ["commit_unknown", { status: "commit_unknown" }],
    ["unavailable", { status: "unavailable" }],
    ["state_conflict", { status: "state_conflict", order: { orderRef: ORDER_REF } }],
    ["released", releasedResult()],
  ] as const)(
    "TC-OBS-REC-005-003 a release that reports %s writes no lifecycle line (OBS-REC-007, OBS-REC-009)",
    async (_name, result) => {
      const r = rigFor();
      r.store.respond("release", result as never);
      await r.cancel(ORDER_REF);
      expect(lifecycleOf(r.records)).toEqual([]);
    },
  );

  it("TC-OBS-REC-005-003 a logger that throws on the lifecycle event: the answer stays the same 409 and the event was attempted once per Case", async () => {
    const r = orderCancelRig({ logThrowsFor: EVENT });
    r.store.respond("context", foundContext());
    r.store.respond("release", reviewRequiredResult());
    await expectFixed409(await r.cancel(ORDER_REF));
    expect(r.order.filter((e) => e === `log-failed:${EVENT}`)).toHaveLength(1);
    expect(lifecycleOf(r.records)).toEqual([]);
    expect(completionOf(r.records)).toHaveLength(1);
  });

  it("TC-OBS-REC-005-003 a key digest mismatch (409 IDEMPOTENCY_KEY_REUSED) and the step 2 record failures write no lifecycle line", async () => {
    const reused = rigFor();
    reused.store.respond("readRecord", { status: "reused" });
    expect((await reused.cancel(ORDER_REF)).status).toBe(409);
    expect(lifecycleOf(reused.records)).toEqual([]);
    const stale = rigFor();
    stale.store.respond("release", {
      status: "payment_check_stale",
      order: { orderRef: ORDER_REF },
    });
    expect((await stale.cancel(ORDER_REF)).status).toBe(409);
    expect(lifecycleOf(stale.records)).toEqual([]);
  });
});
