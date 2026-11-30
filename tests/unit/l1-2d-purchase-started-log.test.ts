// PR-L1-2d (UCR-160-003, SPEC-160 v2.6.0 §25.1): payment.order.purchase_started. (1) TC-OBS-PAY-006-001: the purchase
// primitive startPurchase (apps/api/src/api/services/purchase-start.ts) hands an optional `recordPurchaseStart` notice
// { orderRef, purchaseCauseKey, outcome } exactly once when Transaction A names an Order (created, replay, existing),
// after the store and before the Checkout port, and never for any other result; a throwing recorder changes neither
// the result nor the port call (OBS-PAY-006, OBS-PAY-008, OBS-PAY-009). (2) TC-OBS-PAY-007-001: the pure record builder
// purchaseStartedRecord (apps/api/src/api/purchase-started.ts) and the logger check of packages/observability
// (OBS-PAY-007, OBS-PAY-009, §49). Written before the code: every case fails until the implementation commit.
// Synthetic values only.
import { derivePurchaseCauseKey } from "@off-r39x/application";
import { createLogger, PURCHASE_START_OUTCOMES } from "@off-r39x/observability";
import { describe, expect, it } from "vitest";
import { purchaseStartedRecord } from "../../apps/api/src/api/purchase-started.ts";
import { startPurchase } from "../../apps/api/src/api/services/purchase-start.ts";
import { createCheckoutActivationDouble } from "../harness/api/checkout-activation-double.ts";
import {
  created,
  createRecordingEntryPurchaseStore,
  ENTRY_REF,
  type EntryPurchaseStoreResult,
  ORDER_REF,
  orderSummary,
  PROFILE_REF,
  rejectedFor,
} from "../harness/api/purchase-start-rig.ts";

const KEY_DIGEST = new Uint8Array(32).fill(0x0a);
const REQUEST_DIGEST = new Uint8Array(32).fill(0x0b);
const ITEMS = [{ kind: "ENTRY" as const, offeringRef: ENTRY_REF, quantity: 2 }];
const CAUSE_KEY = derivePurchaseCauseKey({
  principalProfileRef: PROFILE_REF,
  keyDigest: KEY_DIGEST,
  items: [{ kind: "ENTRY", ref: ENTRY_REF, quantity: 2 }],
});
const primitiveInput = {
  operationId: "API-PUR-ENTRY-001" as const,
  principalProfileRef: PROFILE_REF,
  keyDigest: KEY_DIGEST,
  requestDigest: REQUEST_DIGEST,
  items: ITEMS,
};

type Notice = { orderRef: string; purchaseCauseKey: string; outcome: string };

function setup(result: EntryPurchaseStoreResult, recorder?: (notice: Notice) => void) {
  const store = createRecordingEntryPurchaseStore();
  store.respond(result);
  const checkout = createCheckoutActivationDouble();
  const events: string[] = [];
  const notices: Notice[] = [];
  const deps = {
    store: {
      acquireEntryAllocationAndCreateOrder: (
        i: Parameters<typeof store.acquireEntryAllocationAndCreateOrder>[0],
      ) => {
        events.push("store");
        return store.acquireEntryAllocationAndCreateOrder(i);
      },
    },
    checkout: {
      activate: (request: Parameters<typeof checkout.activate>[0]) => {
        events.push("port");
        return checkout.activate(request);
      },
    },
    recordPurchaseStart: (notice: Notice) => {
      events.push("notice");
      notices.push({ ...notice });
      recorder?.(notice);
    },
  };
  return { store, checkout, events, notices, deps };
}

const FOUND = (status: "replay" | "existing"): EntryPurchaseStoreResult => ({
  status,
  order: orderSummary({ state: "AWAITING_PAYMENT" }),
});

describe("TC-OBS-PAY-006-001 startPurchase notifies the purchase start once, after Transaction A and before the Checkout port (OBS-PAY-006, OBS-PAY-008, OBS-PAY-009)", () => {
  it.each([
    ["created", "CREATED", created()],
    ["replay", "REPLAY", FOUND("replay")],
    ["existing", "CONVERGED", FOUND("existing")],
  ] as const)(
    "the store reports %s: one notice { orderRef, purchaseCauseKey, outcome %s } between the store and the port",
    async (_status, outcome, result) => {
      const s = setup(result);
      const started = await startPurchase(s.deps, primitiveInput);
      expect(started.kind).toBe("started");
      expect(s.events).toEqual(["store", "notice", "port"]);
      expect(s.notices).toEqual([{ orderRef: ORDER_REF, purchaseCauseKey: CAUSE_KEY, outcome }]);
      // The notice names the cause key the store was given (the Order's purchase_cause_key, OBS-PAY-007).
      expect(s.store.calls[0]?.purchaseCauseKey).toBe(CAUSE_KEY);
    },
  );

  it("the notice is sent even when the port then fails or throws (it precedes every later step)", async () => {
    const failed = setup(created());
    failed.checkout.queue({ kind: "failed", code: "STRIPE_TEMPORARY_FAILURE" });
    expect(await startPurchase(failed.deps, primitiveInput)).toEqual({
      kind: "checkout_failed",
      code: "STRIPE_TEMPORARY_FAILURE",
    });
    expect(failed.events).toEqual(["store", "notice", "port"]);

    const thrown = setup(FOUND("existing"));
    thrown.checkout.queue({ kind: "throw" });
    await expect(startPurchase(thrown.deps, primitiveInput)).rejects.toThrow();
    expect(thrown.events).toEqual(["store", "notice", "port"]);
    expect(thrown.notices.map((n) => n.outcome)).toEqual(["CONVERGED"]);
  });

  it.each([
    ["rejected", rejectedFor(["SOLD_OUT"])],
    ["reused", { status: "reused" }],
    ["unavailable", { status: "unavailable" }],
    ["commit_unknown", { status: "commit_unknown" }],
  ] as [string, EntryPurchaseStoreResult][])(
    "the store reports %s: no notice and no port call",
    async (_status, result) => {
      const s = setup(result);
      await startPurchase(s.deps, primitiveInput);
      expect(s.notices).toEqual([]);
      expect(s.events).toEqual(["store"]);
    },
  );

  it("a store that throws (a 23505 included) sends no notice", async () => {
    const s = setup(created());
    s.store.throws(Object.assign(new Error("synthetic"), { code: "23505" }));
    await expect(startPurchase(s.deps, primitiveInput)).rejects.toThrow();
    expect(s.notices).toEqual([]);
  });

  it("a recorder that throws changes neither the result nor the port call (OBS-PAY-008)", async () => {
    const quiet = setup(created());
    const loud = setup(created(), () => {
      throw new Error("synthetic log write failure");
    });
    const expected = await startPurchase(quiet.deps, primitiveInput);
    expect(await startPurchase(loud.deps, primitiveInput)).toEqual(expected);
    expect(loud.events).toEqual(["store", "notice", "port"]);
    expect(loud.checkout.calls).toEqual(quiet.checkout.calls);
  });

  it("without a recorder the primitive behaves as before", async () => {
    const s = setup(created());
    const { recordPurchaseStart: _omitted, ...deps } = s.deps;
    expect((await startPurchase(deps, primitiveInput)).kind).toBe("started");
    expect(s.events).toEqual(["store", "port"]);
  });
});

const REQUEST_ID = "00000000-0000-4000-8000-0000000003e1";
/** Has the letters a-f, so that upper-casing changes it. */
const LETTERED_REF = "00000000-0000-4000-8000-000000abcdef";
const EXECUTION_ID = "00000000-0000-4000-8000-0000000003e2";
const recordInput = (outcome: (typeof PURCHASE_START_OUTCOMES)[number]) => ({
  orderRef: ORDER_REF,
  purchaseCauseKey: CAUSE_KEY,
  outcome,
  requestId: REQUEST_ID,
  operationId: "API-PUR-ENTRY-001",
  operationExecutionId: EXECUTION_ID,
  actorType: "AUTHENTICATED_USER" as const,
  actorRef: PROFILE_REF,
});

function capture() {
  const lines: Record<string, unknown>[] = [];
  const logger = createLogger(
    { service: "API", environment: "test", actor_type: "GUEST" },
    (line) => {
      lines.push(JSON.parse(line) as Record<string, unknown>);
    },
  );
  return { logger, lines };
}

describe("TC-OBS-PAY-007-001 the payment.order.purchase_started record and its logger check (OBS-PAY-007, OBS-PAY-009, §49)", () => {
  it("every purchase start Operation with a Transaction A is accepted, and STAFF and ADMINISTRATOR actors too", () => {
    for (const operationId of [
      "API-PUR-CART-001",
      "API-PUR-ENTRY-001",
      "API-PUR-GDS-001",
      "API-PUR-KRK-001",
    ])
      for (const actorType of ["AUTHENTICATED_USER", "STAFF", "ADMINISTRATOR"] as const) {
        const { logger, lines } = capture();
        logger.log(purchaseStartedRecord({ ...recordInput("CREATED"), operationId, actorType }));
        expect(lines, `${operationId} ${actorType}`).toHaveLength(1);
      }
  });

  it("the outcomes are exactly CREATED, REPLAY and CONVERGED", () => {
    expect([...PURCHASE_START_OUTCOMES]).toEqual(["CREATED", "REPLAY", "CONVERGED"]);
  });

  it.each(["CREATED", "REPLAY", "CONVERGED"] as const)(
    "%s: the builder gives exactly the OBS-PAY-007 fields, and the logger writes them as they are",
    (outcome) => {
      const record = purchaseStartedRecord(recordInput(outcome));
      expect(record).toEqual({
        event_name: "payment.order.purchase_started",
        level: "INFO",
        result: "SUCCESS",
        failure_class: "SUCCESS",
        purchase_start_outcome: outcome,
        target_type: "ORDER",
        target_ref: ORDER_REF,
        business_cause_ref: CAUSE_KEY,
        request_id: REQUEST_ID,
        operation_id: "API-PUR-ENTRY-001",
        operation_execution_id: EXECUTION_ID,
        actor_type: "AUTHENTICATED_USER",
        actor_ref: PROFILE_REF,
        is_retry: false,
      });
      const { logger, lines } = capture();
      logger.log(record);
      expect(lines).toHaveLength(1);
      expect(Object.keys(lines[0] ?? {}).sort()).toEqual(
        ["timestamp", "schema_version", "service", "environment", ...Object.keys(record)].sort(),
      );
    },
  );

  it("purchase_start_outcome on any other event is refused (§49: the field belongs to this event only)", () => {
    const { logger, lines } = capture();
    expect(() =>
      logger.log({
        event_name: "http.request.completed",
        level: "INFO",
        result: "SUCCESS",
        is_retry: false,
        request_id: REQUEST_ID,
        http_method: "POST",
        http_route: "/api/v1/self/purchases/entry",
        http_status: 201,
        purchase_start_outcome: "CREATED",
      } as Parameters<typeof logger.log>[0]),
    ).toThrow();
    expect(lines).toEqual([]);
  });

  it("a purchase_started record that breaks OBS-PAY-007 is refused and nothing is written", () => {
    const base = purchaseStartedRecord(recordInput("CREATED")) as Record<string, unknown>;
    const { purchase_start_outcome: _o, ...noOutcome } = base;
    const { business_cause_ref: _b, ...noCause } = base;
    const { request_id: _r, ...noRequest } = base;
    const broken: [string, Record<string, unknown>][] = [
      ["no outcome", noOutcome],
      ["an unknown outcome", { ...base, purchase_start_outcome: "NEW" }],
      ["level WARN", { ...base, level: "WARN" }],
      ["result NOOP", { ...base, result: "NOOP" }],
      ["failure_class null", { ...base, failure_class: null }],
      ["target_type CHECKOUT_ATTEMPT", { ...base, target_type: "CHECKOUT_ATTEMPT" }],
      ["no target_ref", { ...base, target_ref: null }],
      ["no business_cause_ref", noCause],
      ["a business_cause_ref that is not a UUID", { ...base, business_cause_ref: "cause-1" }],
      ["no request_id", noRequest],
      ["is_retry true", { ...base, is_retry: true, attempt_number: 2 }],
      ["an error_code", { ...base, error_code: "STRIPE_TEMPORARY_FAILURE" }],
      ["a duration", { ...base, duration_ms: 12 }],
      [
        "a transport idempotency fingerprint",
        { ...base, transport_idempotency_fp: "0".repeat(32) },
      ],
      ["a provider", { ...base, provider: "STRIPE" }],
      ["a provider object", { ...base, provider_object_ref: "cs_test_synthetic" }],
      ["an HTTP status", { ...base, http_status: 201 }],
      ["a Consistency Review", { ...base, consistency_review_ref: REQUEST_ID }],
      ["an attempt number alone", { ...base, attempt_number: 1 }],
      ["a recovery execution", { ...base, recovery_execution_id: REQUEST_ID }],
      ["a query name", { ...base, query_name: "entry_purchase" }],
      ["an HTTP method", { ...base, http_method: "POST" }],
      ["an upper-case cause key", { ...base, business_cause_ref: CAUSE_KEY.toUpperCase() }],
      ["an internal ID as target_ref", { ...base, target_ref: "123" }],
      ["an upper-case target_ref", { ...base, target_ref: LETTERED_REF.toUpperCase() }],
      ["an internal ID as actor_ref", { ...base, actor_ref: "123" }],
      ["a fingerprint as actor_ref", { ...base, actor_ref: "0123456789abcdef0123456789abcdef" }],
      ["no operation_id", { ...base, operation_id: null, operation_execution_id: null }],
      ["no operation_execution_id", { ...base, operation_execution_id: null }],
      ["API-PUR-ELG-001 (no Transaction A)", { ...base, operation_id: "API-PUR-ELG-001" }],
      ["another Operation", { ...base, operation_id: "API-AUTH-003" }],
      [
        "no actor (the logger's GUEST)",
        (({ actor_type: _t, actor_ref: _r, ...rest }) => rest)(base),
      ],
      ["a GUEST actor", { ...base, actor_type: "GUEST", actor_ref: null }],
      ["a worker actor", { ...base, actor_type: "SYSTEM_WORKER" }],
      ["no actor reference", { ...base, actor_ref: null }],
    ];
    for (const [label, record] of broken) {
      const { logger, lines } = capture();
      expect(() => logger.log(record as Parameters<typeof logger.log>[0]), label).toThrow();
      expect(lines, label).toEqual([]);
    }
  });
});
