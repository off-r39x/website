import { cartPurchaseResponseSchema } from "@off-r39x/api-contract";
import { derivePurchaseCauseKey } from "@off-r39x/application";
import { describe, expect, it } from "vitest";
import {
  type PurchaseStartNotice,
  startCartPurchase,
} from "../../apps/api/src/api/services/purchase-start.ts";
import {
  type CheckoutActivationFailureCode,
  createCheckoutActivationDouble,
  SYNTHETIC_CHECKOUT_URL,
  SYNTHETIC_PAYMENT_DEADLINE,
} from "../harness/api/checkout-activation-double.ts";
import {
  type CartPurchaseStoreResult,
  cartCreated,
  cartRejected,
  createRecordingCartPurchaseStore,
  ENTRY_REF,
  GOODS_REF,
  ORDER_REF,
  orderSummary,
  PROFILE_REF,
  ref,
} from "../harness/api/purchase-start-rig.ts";

// PR-L1-2d-2 C1 (TC-API-004-302, G1): startCartPurchase, the Cart adapter of the purchase primitive (apps/api/src/api/
// services/purchase-start.ts, plan D-5) against a recording CartPurchaseStore and a scripted Checkout port. SPEC-110
// API-PUR-CART-001 (Success, Conflict, Idempotency), §29 steps 2 / 7, API-IDM-006 / 007, PAY-CHK-001, REL-PAY-001 / 002,
// OBS-PAY-006, DI-030-013. The service imports no HTTP or database code. Written before the adapter exists: every case
// fails on the missing export until PR-L1-2d-2 C4. The Entry adapter keeps its tests (TC-API-004-203, unchanged).
// Synthetic values only.

const KEY_DIGEST = new Uint8Array(32).fill(0x0a);
const REQUEST_DIGEST = new Uint8Array(32).fill(0x0b);
const OTHER_ENTRY = ref(0x14);
const OTHER_GOODS = ref(0x15);
type Item = Parameters<typeof startCartPurchase>[1]["items"][number];
const ENTRY_ITEM: Item = { kind: "ENTRY", offeringRef: ENTRY_REF, quantity: 2 };
const GOODS_ITEM: Item = { kind: "GOODS", goodsRef: GOODS_REF, quantity: 3 };

const input = (items: readonly Item[] = [ENTRY_ITEM, GOODS_ITEM]) => ({
  principalProfileRef: PROFILE_REF,
  keyDigest: KEY_DIGEST,
  requestDigest: REQUEST_DIGEST,
  items,
});

function setup(result?: CartPurchaseStoreResult) {
  const store = createRecordingCartPurchaseStore();
  if (result) store.respond(result);
  const checkout = createCheckoutActivationDouble();
  /** The order in which the recorder, the store and the port were reached. */
  const events: string[] = [];
  const notices: PurchaseStartNotice[] = [];
  const deps = {
    store: {
      acquirePurchaseAllocationsAndCreateOrder: (
        i: Parameters<typeof store.acquirePurchaseAllocationsAndCreateOrder>[0],
      ) => {
        events.push("store");
        return store.acquirePurchaseAllocationsAndCreateOrder(i);
      },
    },
    checkout: {
      activate: (request: Parameters<typeof checkout.activate>[0]) => {
        events.push("port");
        return checkout.activate(request);
      },
    },
    recordPurchaseStart: (notice: PurchaseStartNotice) => {
      events.push("record");
      notices.push(notice);
    },
  };
  return { store, checkout, events, notices, deps };
}

const successData = (purpose: string) => ({
  order_ref: ORDER_REF,
  purpose,
  state: "AWAITING_PAYMENT",
  checkout: {
    url: SYNTHETIC_CHECKOUT_URL,
    payment_deadline: SYNTHETIC_PAYMENT_DEADLINE,
    reused: false,
  },
});

describe("TC-API-004-302 startCartPurchase: a created or found Order starts Checkout after the commit (API-IDM-006 / 007, PAY-CHK-001, REL-PAY-001, plan D-5)", () => {
  it("TC-API-004-302 created: the store, the recorder, then the port once with { orderRef, principalProfileRef } only; the result is success 201 with { order_ref, purpose, state, checkout } and the store's purpose", async () => {
    for (const purpose of ["ENTRY_TICKET_PURCHASE", "GOODS_PURCHASE", "ENTRY_GOODS_PURCHASE"]) {
      const s = setup(cartCreated(purpose));
      const result = await startCartPurchase(s.deps, input());
      expect(result, purpose).toEqual({
        kind: "success",
        status: 201,
        data: successData(purpose),
      });
      expect(s.events, purpose).toEqual(["store", "record", "port"]);
      expect(s.checkout.calls, purpose).toEqual([
        { orderRef: ORDER_REF, principalProfileRef: PROFILE_REF },
      ]);
      if (result.kind === "success")
        expect(cartPurchaseResponseSchema.safeParse(result.data).success, purpose).toBe(true);
    }
  });

  it("TC-API-004-302 replay and existing: the port is called once each and the result is success 200 for the same Order", async () => {
    for (const status of ["replay", "existing"] as const) {
      const s = setup({
        status,
        order: orderSummary({ purpose: "GOODS_PURCHASE", state: "AWAITING_PAYMENT" }),
      });
      const result = await startCartPurchase(s.deps, input());
      expect(result, status).toEqual({
        kind: "success",
        status: 200,
        data: successData("GOODS_PURCHASE"),
      });
      expect(s.checkout.calls, status).toEqual([
        { orderRef: ORDER_REF, principalProfileRef: PROFILE_REF },
      ]);
    }
  });

  it("TC-API-004-302 the state in the data is the port's AWAITING_PAYMENT, not the repository's PREPARED, and the data carries no amount, currency or internal ID", async () => {
    const s = setup(cartCreated());
    const result = await startCartPurchase(s.deps, input());
    expect(result.kind).toBe("success");
    if (result.kind !== "success") return;
    expect(Object.keys(result.data as object).sort()).toEqual([
      "checkout",
      "order_ref",
      "purpose",
      "state",
    ]);
    expect((result.data as { state: string }).state).toBe("AWAITING_PAYMENT");
  });

  it("TC-API-004-302 the checkout of the data is the port's: its URL, deadline and reused flag", async () => {
    const s = setup(cartCreated("GOODS_PURCHASE"));
    s.checkout.queue({
      kind: "active",
      checkout: {
        url: "https://checkout.example.com/c/pay/other-session",
        paymentDeadline: "2030-07-01T01:02:03.456Z",
        reused: true,
      },
    });
    const result = await startCartPurchase(s.deps, input());
    expect(result).toEqual({
      kind: "success",
      status: 201,
      data: {
        order_ref: ORDER_REF,
        purpose: "GOODS_PURCHASE",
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

describe("TC-API-004-302 startCartPurchase: what is given to the store (API-IDM-001 / 003 / 005, API-PUR-CART-001 Idempotency, plan D-1, D-5)", () => {
  it("TC-API-004-302 operationId API-PUR-CART-001, the Items in the input order (a Goods Item by goodsRef), the cause key of D-1 and the digests exactly as given", async () => {
    const items: Item[] = [
      { kind: "GOODS", goodsRef: OTHER_GOODS, quantity: 1 },
      ENTRY_ITEM,
      GOODS_ITEM,
      { kind: "ENTRY", offeringRef: OTHER_ENTRY, quantity: 4 },
    ];
    const s = setup(cartCreated());
    await startCartPurchase(s.deps, input(items));
    expect(s.store.calls).toEqual([
      {
        principalProfileRef: PROFILE_REF,
        purchaseCauseKey: derivePurchaseCauseKey({
          principalProfileRef: PROFILE_REF,
          keyDigest: KEY_DIGEST,
          items: [
            { kind: "GOODS", ref: OTHER_GOODS, quantity: 1 },
            { kind: "ENTRY", ref: ENTRY_REF, quantity: 2 },
            { kind: "GOODS", ref: GOODS_REF, quantity: 3 },
            { kind: "ENTRY", ref: OTHER_ENTRY, quantity: 4 },
          ],
        }),
        items: [
          { kind: "GOODS", goodsRef: OTHER_GOODS, quantity: 1 },
          { kind: "ENTRY", offeringRef: ENTRY_REF, quantity: 2 },
          { kind: "GOODS", goodsRef: GOODS_REF, quantity: 3 },
          { kind: "ENTRY", offeringRef: OTHER_ENTRY, quantity: 4 },
        ],
        idempotency: {
          operationId: "API-PUR-CART-001",
          keyDigest: KEY_DIGEST,
          requestDigest: REQUEST_DIGEST,
        },
      },
    ]);
  });

  it("TC-API-004-302 the cause key does not depend on the Item order (the same Cart in another order converges), and depends on the key digest and the Items", async () => {
    const s = setup(cartCreated());
    await startCartPurchase(s.deps, input([ENTRY_ITEM, GOODS_ITEM]));
    await startCartPurchase(s.deps, input([GOODS_ITEM, ENTRY_ITEM]));
    await startCartPurchase(s.deps, { ...input(), keyDigest: new Uint8Array(32).fill(0x0c) });
    await startCartPurchase(s.deps, input([ENTRY_ITEM]));
    const [a, b, c, d] = s.store.calls.map((call) => call.purchaseCauseKey);
    expect(b).toBe(a);
    expect(c).not.toBe(a);
    expect(d).not.toBe(a);
  });

  it("TC-API-004-302 a Cart of one Entry Item and the Entry purchase of the same Item have one cause key, so either converges on the other's Order (the Operation is not part of the key)", async () => {
    const s = setup(cartCreated("ENTRY_TICKET_PURCHASE"));
    await startCartPurchase(s.deps, input([ENTRY_ITEM]));
    expect(s.store.calls[0]?.purchaseCauseKey).toBe(
      derivePurchaseCauseKey({
        principalProfileRef: PROFILE_REF,
        keyDigest: KEY_DIGEST,
        items: [{ kind: "ENTRY", ref: ENTRY_REF, quantity: 2 }],
      }),
    );
  });
});

describe("TC-API-004-302 startCartPurchase: the recorder (SPEC-160 OBS-PAY-006 / 008 / 009)", () => {
  it("TC-API-004-302 created, replay and existing call the recorder once, before the port, with CREATED, REPLAY and CONVERGED, the Order's reference and the cause key the store was given", async () => {
    for (const [status, outcome] of [
      ["created", "CREATED"],
      ["replay", "REPLAY"],
      ["existing", "CONVERGED"],
    ] as const) {
      const s = setup({ status, order: orderSummary() });
      await startCartPurchase(s.deps, input());
      expect(s.notices, status).toEqual([
        {
          orderRef: ORDER_REF,
          purchaseCauseKey: s.store.calls[0]?.purchaseCauseKey,
          outcome,
        },
      ]);
      expect(s.events, status).toEqual(["store", "record", "port"]);
    }
  });

  it("TC-API-004-302 rejected, reused, unavailable and commit_unknown do not call the recorder", async () => {
    const results: CartPurchaseStoreResult[] = [
      cartRejected({ kind: "GOODS", targetRef: GOODS_REF, reasons: ["SOLD_OUT"] }),
      { status: "reused" },
      { status: "unavailable" },
      { status: "commit_unknown" },
    ];
    for (const result of results) {
      const s = setup(result);
      await startCartPurchase(s.deps, input());
      expect(s.notices, result.status).toEqual([]);
    }
  });

  it("TC-API-004-302 a recorder that throws changes neither the result nor the port call (OBS-PAY-008)", async () => {
    const s = setup(cartCreated());
    const deps = {
      ...s.deps,
      recordPurchaseStart: () => {
        throw new Error("synthetic log write failure");
      },
    };
    expect(await startCartPurchase(deps, input())).toEqual({
      kind: "success",
      status: 201,
      data: successData("ENTRY_GOODS_PURCHASE"),
    });
    expect(s.checkout.calls).toHaveLength(1);
  });

  it("TC-API-004-302 no recorder is required (the dependency is optional)", async () => {
    const s = setup(cartCreated());
    const { recordPurchaseStart: _unused, ...deps } = s.deps;
    expect((await startCartPurchase(deps, input())).kind).toBe("success");
  });
});

describe("TC-API-004-302 startCartPurchase: a rejected Cart answers STATE_CONFLICT with every failed Item, in input order, and never reaches the port (API-PUR-CART-001 Conflict, BR-ORD-014, DI-030-013)", () => {
  it("TC-API-004-302 each failed Item becomes { kind, target_ref, reasons } in the store's (input) order; the reasons are passed on unchanged and in order", async () => {
    const failures = [
      {
        kind: "GOODS" as const,
        targetRef: OTHER_GOODS,
        reasons: ["NOT_PUBLIC_OR_NOT_FOUND" as const],
      },
      {
        kind: "ENTRY" as const,
        targetRef: ENTRY_REF,
        reasons: ["SOLD_OUT" as const, "PURCHASE_LIMIT_EXCEEDED" as const],
      },
      { kind: "GOODS" as const, targetRef: GOODS_REF, reasons: ["SALES_STOPPED" as const] },
    ];
    const s = setup(cartRejected(...failures));
    const result = await startCartPurchase(s.deps, input());
    expect(result).toEqual({
      kind: "rejected",
      code: "STATE_CONFLICT",
      details: {
        item_failures: [
          { kind: "GOODS", target_ref: OTHER_GOODS, reasons: ["NOT_PUBLIC_OR_NOT_FOUND"] },
          {
            kind: "ENTRY",
            target_ref: ENTRY_REF,
            reasons: ["SOLD_OUT", "PURCHASE_LIMIT_EXCEEDED"],
          },
          { kind: "GOODS", target_ref: GOODS_REF, reasons: ["SALES_STOPPED"] },
        ],
      },
    });
    expect(s.checkout.calls).toEqual([]);
    expect(s.events).toEqual(["store"]);
  });

  it("TC-API-004-302 the code is STATE_CONFLICT whatever the reasons are (a single SOLD_OUT is not SOLD_OUT, a missing Item is not RESOURCE_NOT_FOUND)", async () => {
    for (const reason of [
      "NOT_PUBLIC_OR_NOT_FOUND",
      "SALES_NOT_STARTED",
      "SALES_CLOSED",
      "SALES_STOPPED",
      "SOLD_OUT",
      "INSUFFICIENT_QUANTITY",
      "PURCHASE_LIMIT_EXCEEDED",
    ] as const) {
      const s = setup(cartRejected({ kind: "GOODS", targetRef: GOODS_REF, reasons: [reason] }));
      const result = await startCartPurchase(s.deps, input());
      expect(result, reason).toMatchObject({ kind: "rejected", code: "STATE_CONFLICT" });
    }
  });

  it("TC-API-004-302 a Purpose a Cart cannot produce (KARAOKE_PURCHASE, whether created, replayed or found) is a defect: the service throws (500) before the port is called, after the recorder was called once for the committed Order (PR #138 review)", async () => {
    for (const result of [
      cartCreated("KARAOKE_PURCHASE"),
      { status: "replay", order: orderSummary({ purpose: "KARAOKE_PURCHASE" }) },
      { status: "existing", order: orderSummary({ purpose: "KARAOKE_PURCHASE" }) },
    ] as CartPurchaseStoreResult[]) {
      const s = setup(result);
      await expect(startCartPurchase(s.deps, input()), result.status).rejects.toThrow();
      expect(s.checkout.calls, result.status).toEqual([]);
      expect(s.events, result.status).toEqual(["store", "record"]);
      expect(s.notices, result.status).toHaveLength(1);
    }
  });

  it("TC-API-004-302 a rejection with no failed Item is a defect: the service throws (500) and the port is not called", async () => {
    const s = setup({ status: "rejected", itemFailures: [] });
    await expect(startCartPurchase(s.deps, input())).rejects.toThrow();
    expect(s.checkout.calls).toEqual([]);
  });
});

describe("TC-API-004-302 startCartPurchase: results that never reach the port (REL-PAY-002, API-IDM-004 / 007, REL-DB-006 / 009, plan D-2)", () => {
  it("TC-API-004-302 reused is rejected IDEMPOTENCY_KEY_REUSED and the port is not called", async () => {
    const s = setup({ status: "reused" });
    expect(await startCartPurchase(s.deps, input())).toEqual({
      kind: "rejected",
      code: "IDEMPOTENCY_KEY_REUSED",
    });
    expect(s.checkout.calls).toEqual([]);
  });

  it("TC-API-004-302 unavailable is temporary DATABASE_TEMPORARY_FAILURE; commit_unknown is commit_unknown with no look-up of its own (the store is called once); neither calls the port", async () => {
    const unavailable = setup({ status: "unavailable" });
    expect(await startCartPurchase(unavailable.deps, input())).toEqual({
      kind: "temporary",
      code: "DATABASE_TEMPORARY_FAILURE",
    });
    expect(unavailable.checkout.calls).toEqual([]);
    const unknown = setup({ status: "commit_unknown" });
    expect(await startCartPurchase(unknown.deps, input())).toEqual({ kind: "commit_unknown" });
    expect(unknown.checkout.calls).toEqual([]);
    expect(unknown.store.calls).toHaveLength(1);
    expect(unknown.events).toEqual(["store"]);
  });

  it("TC-API-004-302 a store that throws (a mixed currency, a 23505) propagates the throw: no 409, no existing Order, no recorder and no port call", async () => {
    for (const error of [
      new Error("An Order has one currency"),
      Object.assign(new Error("synthetic unique violation"), { code: "23505" }),
    ]) {
      const s = setup();
      s.store.throws(error);
      await expect(startCartPurchase(s.deps, input())).rejects.toBe(error);
      expect(s.checkout.calls).toEqual([]);
      expect(s.notices).toEqual([]);
    }
  });
});

describe("TC-API-004-302 startCartPurchase: a failed Checkout keeps the Order and answers by the port's code (SPEC-110 §29 steps 2 / 7, REL-RTY-012; same as the Entry adapter)", () => {
  it("TC-API-004-302 STRIPE_TEMPORARY_FAILURE and DATABASE_TEMPORARY_FAILURE are temporary; STATE_CONFLICT and CONSISTENCY_REVIEW_REQUIRED are rejected with no details; the code is the port's", async () => {
    const cases: [CheckoutActivationFailureCode, "temporary" | "rejected"][] = [
      ["STRIPE_TEMPORARY_FAILURE", "temporary"],
      ["DATABASE_TEMPORARY_FAILURE", "temporary"],
      ["STATE_CONFLICT", "rejected"],
      ["CONSISTENCY_REVIEW_REQUIRED", "rejected"],
    ];
    for (const [code, kind] of cases) {
      const s = setup(cartCreated());
      s.checkout.queue({ kind: "failed", code });
      const result = await startCartPurchase(s.deps, input());
      expect(result, code).toEqual({ kind, code });
      expect(Object.keys(result).sort(), code).toEqual(["code", "kind"]);
      expect(s.store.calls, code).toHaveLength(1);
      expect(s.checkout.calls, code).toHaveLength(1);
    }
  });

  it("TC-API-004-302 a replay of an Order that is terminal gets the port's STATE_CONFLICT with details null (the port outranks the usual success of API-IDM-007)", async () => {
    const s = setup({ status: "replay", order: orderSummary({ state: "CONFIRMED" }) });
    s.checkout.queue({ kind: "failed", code: "STATE_CONFLICT" });
    const result = await startCartPurchase(s.deps, input());
    expect(result).toEqual({ kind: "rejected", code: "STATE_CONFLICT" });
    expect(result).not.toHaveProperty("details");
  });

  it("TC-API-004-302 after a failed Checkout the same request reaches the same Order again and the port again (the retry converges)", async () => {
    const s = setup();
    s.store.queue(cartCreated("GOODS_PURCHASE"), {
      status: "replay",
      order: orderSummary({ purpose: "GOODS_PURCHASE" }),
    });
    s.checkout.queue({ kind: "failed", code: "STRIPE_TEMPORARY_FAILURE" }, { kind: "active" });
    expect(await startCartPurchase(s.deps, input([GOODS_ITEM]))).toEqual({
      kind: "temporary",
      code: "STRIPE_TEMPORARY_FAILURE",
    });
    expect(await startCartPurchase(s.deps, input([GOODS_ITEM]))).toEqual({
      kind: "success",
      status: 200,
      data: successData("GOODS_PURCHASE"),
    });
    expect(s.checkout.calls.map((call) => call.orderRef)).toEqual([ORDER_REF, ORDER_REF]);
    expect(s.store.calls[0]?.purchaseCauseKey).toBe(s.store.calls[1]?.purchaseCauseKey);
  });

  it("TC-API-004-302 a port that throws propagates the throw (not caught, so 500); the store was already called, so the Order stays", async () => {
    const s = setup(cartCreated());
    const error = new Error("synthetic port defect");
    s.checkout.queue({ kind: "throw", error });
    await expect(startCartPurchase(s.deps, input())).rejects.toBe(error);
    expect(s.store.calls).toHaveLength(1);
  });
});
