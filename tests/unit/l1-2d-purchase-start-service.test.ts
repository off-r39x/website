import { entryPurchaseResponseSchema } from "@off-r39x/api-contract";
import { derivePurchaseCauseKey } from "@off-r39x/application";
import { describe, expect, it } from "vitest";
import {
  entryPurchaseFailureCode,
  startEntryPurchase,
  startPurchase,
} from "../../apps/api/src/api/services/purchase-start.ts";
import {
  type CheckoutActivationFailureCode,
  createCheckoutActivationDouble,
  SYNTHETIC_CHECKOUT_URL,
  SYNTHETIC_PAYMENT_DEADLINE,
} from "../harness/api/checkout-activation-double.ts";
import {
  created,
  createRecordingEntryPurchaseStore,
  ENTRY_REF,
  type EntryPurchaseStoreResult,
  ORDER_REF,
  orderSummary,
  PROFILE_REF,
  type PurchaseReasonName,
  rejectedFor,
} from "../harness/api/purchase-start-rig.ts";
import { PURCHASE_REASONS } from "../harness/purchase-reasons.ts";

// PR-L1-2d C1 (TC-API-004-203, G1): the purchase primitive startPurchase and its Entry adapter startEntryPurchase
// (apps/api/src/api/services/purchase-start.ts, plan D-4, D-6) against a recording EntryPurchaseStore and a scripted
// Checkout port. SPEC-110 API-PUR-ENTRY-001 (Success, Conflict, UCR-110-016), §29 steps 2 / 7, API-IDM-006 / 007,
// PAY-CHK-001, REL-PAY-001 / 002. The service imports no HTTP or database code. Written before the service exists: every
// case fails on the missing module until PR-L1-2d C4. Synthetic values only.

const KEY_DIGEST = new Uint8Array(32).fill(0x0a);
const REQUEST_DIGEST = new Uint8Array(32).fill(0x0b);
const input = (overrides: Record<string, unknown> = {}) => ({
  principalProfileRef: PROFILE_REF,
  keyDigest: KEY_DIGEST,
  requestDigest: REQUEST_DIGEST,
  offeringRef: ENTRY_REF,
  quantity: 2,
  ...overrides,
});
const primitiveInput = (overrides: Record<string, unknown> = {}) => ({
  operationId: "API-PUR-ENTRY-001" as const,
  principalProfileRef: PROFILE_REF,
  keyDigest: KEY_DIGEST,
  requestDigest: REQUEST_DIGEST,
  items: [{ kind: "ENTRY" as const, offeringRef: ENTRY_REF, quantity: 2 }],
  ...overrides,
});

function setup(result?: EntryPurchaseStoreResult) {
  const store = createRecordingEntryPurchaseStore();
  if (result) store.respond(result);
  const checkout = createCheckoutActivationDouble();
  /** The order in which the store and the port were reached. */
  const events: string[] = [];
  const wrappedStore = {
    acquireEntryAllocationAndCreateOrder: (
      i: Parameters<typeof store.acquireEntryAllocationAndCreateOrder>[0],
    ) => {
      events.push("store");
      return store.acquireEntryAllocationAndCreateOrder(i);
    },
  };
  const wrappedCheckout = {
    activate: (request: Parameters<typeof checkout.activate>[0]) => {
      events.push("port");
      return checkout.activate(request);
    },
  };
  return { store, checkout, events, deps: { store: wrappedStore, checkout: wrappedCheckout } };
}

const SUCCESS_DATA = {
  order_ref: ORDER_REF,
  state: "AWAITING_PAYMENT",
  checkout: {
    url: SYNTHETIC_CHECKOUT_URL,
    payment_deadline: SYNTHETIC_PAYMENT_DEADLINE,
    reused: false,
  },
};

describe("TC-API-004-203 startEntryPurchase: a created or found Order starts Checkout after the commit (API-IDM-006 / 007, PAY-CHK-001, REL-PAY-001)", () => {
  it("TC-API-004-203 created: the store is called, then the port once with { orderRef, principalProfileRef } only, and the result is success 201 in the response contract's shape", async () => {
    const s = setup(created());
    const result = await startEntryPurchase(s.deps, input());
    expect(result).toEqual({ kind: "success", status: 201, data: SUCCESS_DATA });
    expect(s.events).toEqual(["store", "port"]);
    expect(s.checkout.calls).toEqual([{ orderRef: ORDER_REF, principalProfileRef: PROFILE_REF }]);
    if (result.kind === "success")
      expect(entryPurchaseResponseSchema.safeParse(result.data).success).toBe(true);
  });

  it("TC-API-004-203 replay and existing: the port is called once each and the result is success 200 for the same Order", async () => {
    for (const status of ["replay", "existing"] as const) {
      const s = setup({ status, order: orderSummary({ state: "AWAITING_PAYMENT" }) });
      const result = await startEntryPurchase(s.deps, input());
      expect(result, status).toEqual({ kind: "success", status: 200, data: SUCCESS_DATA });
      expect(s.checkout.calls, status).toEqual([
        { orderRef: ORDER_REF, principalProfileRef: PROFILE_REF },
      ]);
    }
  });

  it("TC-API-004-203 the state in the data is the port's AWAITING_PAYMENT, not the repository's PREPARED, and carries no Purpose, no amount and no internal ID", async () => {
    const s = setup(created());
    const result = await startEntryPurchase(s.deps, input());
    expect(result.kind).toBe("success");
    if (result.kind !== "success") return;
    expect(Object.keys(result.data as object).sort()).toEqual(["checkout", "order_ref", "state"]);
    expect((result.data as { state: string }).state).toBe("AWAITING_PAYMENT");
  });

  it("TC-API-004-203 the checkout of the data is the port's: its URL, deadline and reused flag", async () => {
    const s = setup(created());
    s.checkout.queue({
      kind: "active",
      checkout: {
        url: "https://checkout.example.com/c/pay/other-session",
        paymentDeadline: "2030-07-01T01:02:03.456Z",
        reused: true,
      },
    });
    const result = await startEntryPurchase(s.deps, input());
    expect(result).toEqual({
      kind: "success",
      status: 201,
      data: {
        order_ref: ORDER_REF,
        state: "AWAITING_PAYMENT",
        checkout: {
          url: "https://checkout.example.com/c/pay/other-session",
          payment_deadline: "2030-07-01T01:02:03.456Z",
          reused: true,
        },
      },
    });
  });
});

describe("TC-API-004-203 startEntryPurchase: what is given to the store (API-IDM-001 / 003 / 005, plan D-1, D-6)", () => {
  it("TC-API-004-203 one Item, operationId API-PUR-ENTRY-001, the cause key of D-1, and the key and request digests exactly as given", async () => {
    const s = setup(created());
    await startEntryPurchase(s.deps, input({ quantity: 3 }));
    expect(s.store.calls).toEqual([
      {
        principalProfileRef: PROFILE_REF,
        purchaseCauseKey: derivePurchaseCauseKey({
          principalProfileRef: PROFILE_REF,
          keyDigest: KEY_DIGEST,
          items: [{ kind: "ENTRY", ref: ENTRY_REF, quantity: 3 }],
        }),
        items: [{ kind: "ENTRY", offeringRef: ENTRY_REF, quantity: 3 }],
        idempotency: {
          operationId: "API-PUR-ENTRY-001",
          keyDigest: KEY_DIGEST,
          requestDigest: REQUEST_DIGEST,
        },
      },
    ]);
  });

  it("TC-API-004-203 the same request twice gives the same cause key; another key digest gives another one", async () => {
    const s = setup(created());
    await startEntryPurchase(s.deps, input());
    await startEntryPurchase(s.deps, input());
    await startEntryPurchase(s.deps, input({ keyDigest: new Uint8Array(32).fill(0x0c) }));
    const [a, b, c] = s.store.calls.map((call) => call.purchaseCauseKey);
    expect(a).toBe(b);
    expect(c).not.toBe(a);
  });
});

describe("TC-API-004-203 startEntryPurchase: results that never reach the port (REL-PAY-002, API-IDM-004 / 007, REL-DB-006 / 009)", () => {
  it("TC-API-004-203 reused is rejected IDEMPOTENCY_KEY_REUSED and the port is not called", async () => {
    const s = setup({ status: "reused" });
    expect(await startEntryPurchase(s.deps, input())).toEqual({
      kind: "rejected",
      code: "IDEMPOTENCY_KEY_REUSED",
    });
    expect(s.checkout.calls).toEqual([]);
  });

  it("TC-API-004-203 unavailable is temporary DATABASE_TEMPORARY_FAILURE, commit_unknown is commit_unknown, and the port is not called", async () => {
    const unavailable = setup({ status: "unavailable" });
    expect(await startEntryPurchase(unavailable.deps, input())).toEqual({
      kind: "temporary",
      code: "DATABASE_TEMPORARY_FAILURE",
    });
    expect(unavailable.checkout.calls).toEqual([]);
    const unknown = setup({ status: "commit_unknown" });
    expect(await startEntryPurchase(unknown.deps, input())).toEqual({ kind: "commit_unknown" });
    expect(unknown.checkout.calls).toEqual([]);
  });

  it("TC-API-004-203 a store that throws propagates the throw (no 409, no existing) and the port is not called", async () => {
    const s = setup();
    const error = Object.assign(new Error("synthetic unique violation"), { code: "23505" });
    s.store.throws(error);
    await expect(startEntryPurchase(s.deps, input())).rejects.toBe(error);
    expect(s.checkout.calls).toEqual([]);
  });
});

describe("TC-API-004-203 startEntryPurchase: a rejected purchase answers by the first reason, with no details and no port call (SPEC-110 API-PUR-ENTRY-001 Conflict, plan D-4)", () => {
  const MAPPING: [PurchaseReasonName, string][] = [
    ["NOT_PUBLIC_OR_NOT_FOUND", "RESOURCE_NOT_FOUND"],
    ["SALES_NOT_STARTED", "STATE_CONFLICT"],
    ["SALES_STOPPED", "STATE_CONFLICT"],
    ["SALES_CLOSED", "BUSINESS_OPPORTUNITY_EXPIRED"],
    ["SOLD_OUT", "SOLD_OUT"],
    ["INSUFFICIENT_QUANTITY", "SOLD_OUT"],
    ["PURCHASE_LIMIT_EXCEEDED", "PURCHASE_LIMIT_EXCEEDED"],
  ];

  it("TC-API-004-203 each applicable reason maps to its code and nothing is attached (no details, no item_failures)", async () => {
    for (const [reason, code] of MAPPING) {
      const s = setup(rejectedFor([reason]));
      const result = await startEntryPurchase(s.deps, input());
      expect(result, reason).toEqual({ kind: "rejected", code });
      expect(Object.keys(result).sort(), reason).toEqual(["code", "kind"]);
      expect(s.checkout.calls, reason).toEqual([]);
    }
  });

  it("TC-API-004-203 several reasons: the first one decides (the reasons come in the ELG order)", async () => {
    const cases: [PurchaseReasonName[], string][] = [
      [["SALES_NOT_STARTED", "SOLD_OUT"], "STATE_CONFLICT"],
      [["SALES_CLOSED", "SALES_STOPPED"], "BUSINESS_OPPORTUNITY_EXPIRED"],
      [["SALES_STOPPED", "SOLD_OUT", "PURCHASE_LIMIT_EXCEEDED"], "STATE_CONFLICT"],
      [["SOLD_OUT", "PURCHASE_LIMIT_EXCEEDED"], "SOLD_OUT"],
      [["INSUFFICIENT_QUANTITY", "PURCHASE_LIMIT_EXCEEDED"], "SOLD_OUT"],
    ];
    for (const [reasons, code] of cases) {
      const s = setup(rejectedFor(reasons));
      expect(await startEntryPurchase(s.deps, input()), reasons.join()).toEqual({
        kind: "rejected",
        code,
      });
    }
  });

  it("TC-API-004-203 every reason of the Operation's vocabulary is covered by the table above or is a Karaoke-only reason that throws", () => {
    const covered = new Set<string>([
      ...MAPPING.map(([reason]) => reason),
      "SLOT_UNAVAILABLE",
      "PAYMENT_WINDOW_TOO_SHORT",
    ]);
    expect([...covered].sort()).toEqual([...PURCHASE_REASONS].sort());
  });

  it("TC-API-004-203 a Karaoke-only reason, an empty reason list, no Item failure or two Item failures cannot occur for an Entry: the service throws (a defect, 500) and the port is not called", async () => {
    const defects: EntryPurchaseStoreResult[] = [
      rejectedFor(["SLOT_UNAVAILABLE"]),
      rejectedFor(["PAYMENT_WINDOW_TOO_SHORT"]),
      rejectedFor([]),
      { status: "rejected", itemFailures: [] },
      {
        status: "rejected",
        itemFailures: [
          { kind: "ENTRY", targetRef: ENTRY_REF, reasons: ["SOLD_OUT"] },
          { kind: "ENTRY", targetRef: ORDER_REF, reasons: ["SOLD_OUT"] },
        ],
      },
    ];
    for (const [index, defect] of defects.entries()) {
      const s = setup(defect);
      await expect(startEntryPurchase(s.deps, input()), String(index)).rejects.toThrow();
      expect(s.checkout.calls, String(index)).toEqual([]);
    }
  });
});

describe("TC-API-004-203 startEntryPurchase: a failed Checkout keeps the Order and answers by the port's code (SPEC-110 §29 steps 2 / 7, REL-RTY-012)", () => {
  it("TC-API-004-203 STRIPE_TEMPORARY_FAILURE and DATABASE_TEMPORARY_FAILURE are temporary; STATE_CONFLICT and CONSISTENCY_REVIEW_REQUIRED are rejected; the code is the port's", async () => {
    const cases: [CheckoutActivationFailureCode, "temporary" | "rejected"][] = [
      ["STRIPE_TEMPORARY_FAILURE", "temporary"],
      ["DATABASE_TEMPORARY_FAILURE", "temporary"],
      ["STATE_CONFLICT", "rejected"],
      ["CONSISTENCY_REVIEW_REQUIRED", "rejected"],
    ];
    for (const [code, kind] of cases) {
      const s = setup(created());
      s.checkout.queue({ kind: "failed", code });
      expect(await startEntryPurchase(s.deps, input()), code).toEqual({ kind, code });
      // The store was reached exactly once: the Order is not created again or undone by the failure.
      expect(s.store.calls, code).toHaveLength(1);
      expect(s.checkout.calls, code).toHaveLength(1);
    }
  });

  it("TC-API-004-203 a replay of an Order that is terminal gets the port's STATE_CONFLICT (the port outranks the usual success of API-IDM-007)", async () => {
    const s = setup({ status: "replay", order: orderSummary({ state: "CONFIRMED" }) });
    s.checkout.queue({ kind: "failed", code: "STATE_CONFLICT" });
    expect(await startEntryPurchase(s.deps, input())).toEqual({
      kind: "rejected",
      code: "STATE_CONFLICT",
    });
  });

  it("TC-API-004-203 after a failed Checkout the same request reaches the same Order again and the port again (the retry converges)", async () => {
    const s = setup();
    s.store.queue(created(), { status: "replay", order: orderSummary() });
    s.checkout.queue({ kind: "failed", code: "STRIPE_TEMPORARY_FAILURE" }, { kind: "active" });
    expect(await startEntryPurchase(s.deps, input())).toEqual({
      kind: "temporary",
      code: "STRIPE_TEMPORARY_FAILURE",
    });
    expect(await startEntryPurchase(s.deps, input())).toEqual({
      kind: "success",
      status: 200,
      data: SUCCESS_DATA,
    });
    expect(s.checkout.calls.map((call) => call.orderRef)).toEqual([ORDER_REF, ORDER_REF]);
    expect(s.store.calls.map((call) => call.purchaseCauseKey)[0]).toBe(
      s.store.calls.map((call) => call.purchaseCauseKey)[1],
    );
  });

  it("TC-API-004-203 a port that throws propagates the throw (not caught, so 500); the store was already called, so the Order stays", async () => {
    const s = setup(created());
    const error = new Error("synthetic port defect");
    s.checkout.queue({ kind: "throw", error });
    await expect(startEntryPurchase(s.deps, input())).rejects.toBe(error);
    expect(s.store.calls).toHaveLength(1);
  });
});

describe("TC-API-004-203 startPurchase, the primitive shared with the Cart (API-PUR-CART-001 Compatibility, plan D-6)", () => {
  it("TC-API-004-203 started: created is true for a new Order and false for a replay or an existing one; the checkout is the port's, in camelCase", async () => {
    for (const [status, createdFlag] of [
      ["created", true],
      ["replay", false],
      ["existing", false],
    ] as const) {
      const s = setup({ status, order: orderSummary() });
      expect(await startPurchase(s.deps, primitiveInput()), status).toEqual({
        kind: "started",
        created: createdFlag,
        orderRef: ORDER_REF,
        orderState: "AWAITING_PAYMENT",
        checkout: {
          url: SYNTHETIC_CHECKOUT_URL,
          paymentDeadline: SYNTHETIC_PAYMENT_DEADLINE,
          reused: false,
        },
      });
    }
  });

  it("TC-API-004-203 the Operation ID of the input reaches the store (API-PUR-CART-001 may use the primitive), the Items are passed on, and the cause key ignores the Operation", async () => {
    const entryStore = setup(created());
    const cartStore = setup(created());
    await startPurchase(entryStore.deps, primitiveInput());
    await startPurchase(cartStore.deps, primitiveInput({ operationId: "API-PUR-CART-001" }));
    expect(entryStore.store.calls[0]?.idempotency.operationId).toBe("API-PUR-ENTRY-001");
    expect(cartStore.store.calls[0]?.idempotency.operationId).toBe("API-PUR-CART-001");
    expect(cartStore.store.calls[0]?.items).toEqual([
      { kind: "ENTRY", offeringRef: ENTRY_REF, quantity: 2 },
    ]);
    expect(cartStore.store.calls[0]?.purchaseCauseKey).toBe(
      entryStore.store.calls[0]?.purchaseCauseKey,
    );
  });

  it("TC-API-004-203 rejected passes the Item failures on unchanged; reused, database_unavailable and commit_unknown are their own outcomes; none calls the port", async () => {
    const failures = [
      { kind: "ENTRY" as const, targetRef: ENTRY_REF, reasons: ["SOLD_OUT" as const] },
    ];
    const rejected = setup({ status: "rejected", itemFailures: failures });
    expect(await startPurchase(rejected.deps, primitiveInput())).toEqual({
      kind: "rejected",
      itemFailures: failures,
    });
    const reused = setup({ status: "reused" });
    expect(await startPurchase(reused.deps, primitiveInput())).toEqual({ kind: "reused" });
    const unavailable = setup({ status: "unavailable" });
    expect(await startPurchase(unavailable.deps, primitiveInput())).toEqual({
      kind: "database_unavailable",
    });
    const unknown = setup({ status: "commit_unknown" });
    expect(await startPurchase(unknown.deps, primitiveInput())).toEqual({ kind: "commit_unknown" });
    for (const s of [rejected, reused, unavailable, unknown]) expect(s.checkout.calls).toEqual([]);
  });

  it("TC-API-004-203 checkout_failed carries the port's code and the Order of the store is kept", async () => {
    const s = setup(created());
    s.checkout.queue({ kind: "failed", code: "CONSISTENCY_REVIEW_REQUIRED" });
    expect(await startPurchase(s.deps, primitiveInput())).toEqual({
      kind: "checkout_failed",
      code: "CONSISTENCY_REVIEW_REQUIRED",
    });
  });
});

describe("TC-API-004-203 entryPurchaseFailureCode (plan D-4, a pure function)", () => {
  it("TC-API-004-203 maps the first reason of the list and throws for a reason an Entry cannot have, or for no reason", () => {
    expect(entryPurchaseFailureCode(["NOT_PUBLIC_OR_NOT_FOUND"])).toBe("RESOURCE_NOT_FOUND");
    expect(entryPurchaseFailureCode(["SALES_NOT_STARTED", "SOLD_OUT"])).toBe("STATE_CONFLICT");
    expect(entryPurchaseFailureCode(["SALES_STOPPED"])).toBe("STATE_CONFLICT");
    expect(entryPurchaseFailureCode(["SALES_CLOSED"])).toBe("BUSINESS_OPPORTUNITY_EXPIRED");
    expect(entryPurchaseFailureCode(["SOLD_OUT", "PURCHASE_LIMIT_EXCEEDED"])).toBe("SOLD_OUT");
    expect(entryPurchaseFailureCode(["INSUFFICIENT_QUANTITY"])).toBe("SOLD_OUT");
    expect(entryPurchaseFailureCode(["PURCHASE_LIMIT_EXCEEDED"])).toBe("PURCHASE_LIMIT_EXCEEDED");
    expect(() => entryPurchaseFailureCode(["SLOT_UNAVAILABLE"])).toThrow();
    expect(() => entryPurchaseFailureCode(["PAYMENT_WINDOW_TOO_SHORT"])).toThrow();
    expect(() => entryPurchaseFailureCode([])).toThrow();
  });
});
