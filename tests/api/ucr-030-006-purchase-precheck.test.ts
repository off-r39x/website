// UCR-030-006 C1 (TC-RLM-004-296, G4 / G5 in process; the real Redis is TC-RLM-004-297): the purchase start pre-check
// (SPEC-110 section 24.1, SPEC-140 SEC-ABU-029, SPEC-170 TST-RLM-004) evaluates Stage 3 only when every target is
// purchasable and the sum of the read unit prices x the requested quantities (BigInt, no currency read) is within 99,999,999
// (SPEC-030 BR-SAL-011); a request above it reaches Transaction A without evaluating or recording Stage 3, and its answer
// is the Transaction's (a status that is mapped to 422 DOMAIN_RULE_VIOLATION with details null, SPEC-110 section 28). The sum
// never decides a response of the pre-check itself: API-PUR-ELG-001 keeps its five-key items and its Reasons.
// `passesPurchaseStartPrecheck(items, requested)` is the pure rule (plan S-3: items are the results of
// evaluateOwnPurchaseEligibility, `requested` are the same requests in the same order, each with its requestedQuantity).
// The stores are recording doubles (tests/harness/api): the real-PostgreSQL proof is TC-API-004-210 / 312. The repository
// status is named `total_over_limit` (plan S-2). Written before the implementation: until the pre-check applies the sum and the
// service maps the status, a request of a total above the limit records Stage 3 and the status is not mapped.
import { describe, expect, it } from "vitest";
import {
  evaluateOwnPurchaseEligibility,
  passesPurchaseStartPrecheck,
} from "../../apps/api/src/api/services/purchase-eligibility.ts";
import {
  createRecordingPurchaseEligibilityStore,
  ELIGIBILITY_PATH,
  ENTRY_REF,
  entryRow,
  GOODS_REF,
  goodsRow,
  KARAOKE_REF,
  karaokeRow,
  requestItem,
  SUBJECT,
} from "../harness/api/purchase-eligibility.ts";
import {
  bearer,
  cartCreated,
  cartRejected,
  created,
  errorOf,
  purchaseStartRig,
  ref,
  WEB,
} from "../harness/api/purchase-start-rig.ts";

const OVER = { status: "total_over_limit" } as never;
const ALLOWED_KEYS = ["kind", "max_purchasable_quantity", "purchasable", "reasons", "target_ref"];
const ALL_MOUNTED = { ENTRY: true, GOODS: true, KARAOKE: true } as const;

type Kind = "ENTRY" | "GOODS" | "KARAOKE";
type Item = Parameters<typeof passesPurchaseStartPrecheck>[0][number];
type Requested = Parameters<typeof passesPurchaseStartPrecheck>[1][number];
const result = (
  kind: Kind,
  targetRef: string,
  unitAmount: string | null,
  purchasable = true,
): Item => ({
  kind,
  targetRef,
  purchasable,
  reasons: purchasable ? [] : ["SALES_STOPPED"],
  maxPurchasableQuantity: purchasable ? 5 : 0,
  unitAmount,
});
const request = (kind: Kind, targetRef: string, requestedQuantity: number): Requested => ({
  kind,
  targetRef,
  requestedQuantity,
});

describe("TC-RLM-004-296 passesPurchaseStartPrecheck: every target purchasable and the BigInt sum of unit price x quantity at most 99,999,999 (SEC-ABU-029, BR-SAL-011)", () => {
  it("TC-RLM-004-296 a total within the limit, up to exactly 99,999,999, is true; one unit more is false", () => {
    const one = [result("ENTRY", ENTRY_REF, "33333333")];
    expect(passesPurchaseStartPrecheck(one, [request("ENTRY", ENTRY_REF, 3)])).toBe(true);
    expect(passesPurchaseStartPrecheck(one, [request("ENTRY", ENTRY_REF, 4)])).toBe(false);
    const two = [result("ENTRY", ENTRY_REF, "50000000"), result("GOODS", GOODS_REF, "49999999")];
    const asked = [request("ENTRY", ENTRY_REF, 1), request("GOODS", GOODS_REF, 1)];
    expect(passesPurchaseStartPrecheck(two, asked)).toBe(true);
    const over = [result("ENTRY", ENTRY_REF, "50000000"), result("GOODS", GOODS_REF, "50000000")];
    expect(passesPurchaseStartPrecheck(over, asked)).toBe(false);
  });

  it("TC-RLM-004-296 the sum is of all lines of every kind (two products at 50,000,000 are over the limit), and a price of 0 is within it at any quantity", () => {
    const items = [
      result("ENTRY", ENTRY_REF, "50000000"),
      result("ENTRY", ref(0x21), "50000000"),
      result("GOODS", GOODS_REF, "1"),
    ];
    const asked = [
      request("ENTRY", ENTRY_REF, 1),
      request("ENTRY", ref(0x21), 1),
      request("GOODS", GOODS_REF, 1),
    ];
    expect(passesPurchaseStartPrecheck(items, asked)).toBe(false);
    expect(
      passesPurchaseStartPrecheck(
        [result("ENTRY", ENTRY_REF, "0")],
        [request("ENTRY", ENTRY_REF, 2147483647)],
      ),
    ).toBe(true);
  });

  it("TC-RLM-004-296 a sum beyond 2^53 is exact: 99,999,999 x 2,147,483,647 is over the limit and so is 50 such lines (no Number rounding hides it)", () => {
    expect(
      passesPurchaseStartPrecheck(
        [result("ENTRY", ENTRY_REF, "99999999")],
        [request("ENTRY", ENTRY_REF, 2147483647)],
      ),
    ).toBe(false);
    const refs = Array.from({ length: 50 }, (_, i) => ref(0x100 + i));
    expect(
      passesPurchaseStartPrecheck(
        refs.map((r) => result("ENTRY", r, "99999999")),
        refs.map((r) => request("ENTRY", r, 2147483647)),
      ),
    ).toBe(false);
    // A unit price beyond the safe integers is a decimal string and stays exact.
    expect(
      passesPurchaseStartPrecheck(
        [result("ENTRY", ENTRY_REF, "9223372036854775807")],
        [request("ENTRY", ENTRY_REF, 1)],
      ),
    ).toBe(false);
  });

  it("TC-RLM-004-296 one target that is not purchasable is false whatever the total is (the pre-check keeps its all-purchasable rule)", () => {
    const items = [result("ENTRY", ENTRY_REF, "1000"), result("GOODS", GOODS_REF, "1000", false)];
    expect(
      passesPurchaseStartPrecheck(items, [
        request("ENTRY", ENTRY_REF, 1),
        request("GOODS", GOODS_REF, 1),
      ]),
    ).toBe(false);
    // A target with no row (null price, not purchasable) and a Karaoke (null price, not purchasable) do not throw.
    expect(
      passesPurchaseStartPrecheck(
        [result("ENTRY", ENTRY_REF, null, false), result("KARAOKE", KARAOKE_REF, null, false)],
        [request("ENTRY", ENTRY_REF, 1), request("KARAOKE", KARAOKE_REF, 1)],
      ),
    ).toBe(false);
  });

  it("TC-RLM-004-296 a purchasable target without a unit price is an inconsistency: it throws (a 500), it is not read as 0", () => {
    expect(typeof passesPurchaseStartPrecheck).toBe("function");
    expect(() =>
      passesPurchaseStartPrecheck(
        [result("ENTRY", ENTRY_REF, null, true)],
        [request("ENTRY", ENTRY_REF, 1)],
      ),
    ).toThrow();
  });

  it("TC-RLM-004-296 evaluateOwnPurchaseEligibility carries the read unit price of an Entry and a Goods as a decimal string; a Karaoke and a missing target have null", async () => {
    const store = createRecordingPurchaseEligibilityStore({
      entries: [entryRow({ unitAmount: "50000000" })],
      goods: [goodsRow({ unitAmount: "9007199254740993" })],
      karaoke: [karaokeRow()],
    });
    const out = await evaluateOwnPurchaseEligibility(
      store,
      SUBJECT,
      [
        { kind: "ENTRY", targetRef: ENTRY_REF, requestedQuantity: 1 },
        { kind: "GOODS", targetRef: GOODS_REF, requestedQuantity: 1 },
        { kind: "KARAOKE", targetRef: KARAOKE_REF, requestedQuantity: 1 },
        { kind: "ENTRY", targetRef: ref(0x1f), requestedQuantity: 1 },
      ],
      { ENTRY: true, GOODS: true, KARAOKE: false },
    );
    expect(out.kind).toBe("ok");
    if (out.kind !== "ok") return;
    expect(out.items.map((item) => (item as Item).unitAmount)).toEqual([
      "50000000",
      "9007199254740993",
      null,
      null,
    ]);
    expect(out.items.map((item) => item.targetRef)).toEqual([
      ENTRY_REF,
      GOODS_REF,
      KARAOKE_REF,
      ref(0x1f),
    ]);
  });
});

describe("TC-RLM-004-296 an Entry purchase whose read total is above the limit skips Stage 3 and answers the Transaction's 422; a total within it records Stage 3 first (API-PUR-ENTRY-001, SEC-ABU-029)", () => {
  const body = (quantity: number) => ({ offering_ref: ENTRY_REF, quantity });

  it("TC-RLM-004-296 unit 50,000,000 x 2: the pre-check reads, Stage 3 is neither evaluated nor recorded, the Transaction is reached once; its total_over_limit is 422 DOMAIN_RULE_VIOLATION with details null; no Checkout, no purchase_started record", async () => {
    const r = purchaseStartRig({
      eligibility: createRecordingPurchaseEligibilityStore({
        entries: [entryRow({ unitAmount: "50000000", purchaseLimit: 5 })],
      }),
    });
    r.entryStore.respond(OVER);
    const res = await r.post(body(2));
    expect(res.status).toBe(422);
    expect(await errorOf(res)).toMatchObject({
      code: "DOMAIN_RULE_VIOLATION",
      retryable: false,
      details: null,
    });
    expect(r.eligibility.calls).toHaveLength(1);
    expect(r.resourceCalls()).toEqual([]);
    expect(r.resourceKeys()).toEqual([]);
    expect(r.order).not.toContain("store:resource");
    expect(r.entryStore.calls).toHaveLength(1);
    expect(r.checkout.calls).toEqual([]);
    expect(
      r.records.filter((record) => record.event_name === "payment.order.purchase_started"),
    ).toEqual([]);
    expect(r.order.indexOf("eligibility")).toBeLessThan(r.order.indexOf("repository"));
  });

  it("TC-RLM-004-296 a total of exactly 99,999,999 is within the limit: Stage 3 is evaluated and recorded, then the Transaction's created is a 201", async () => {
    const r = purchaseStartRig({
      eligibility: createRecordingPurchaseEligibilityStore({
        entries: [entryRow({ unitAmount: "33333333", purchaseLimit: 5 })],
      }),
    });
    r.entryStore.respond(created());
    const res = await r.post(body(3));
    expect(res.status).toBe(201);
    expect(r.resourceCalls()).toHaveLength(1);
    expect(r.resourceKeys()).toHaveLength(1);
    expect(r.order.indexOf("store:resource")).toBeLessThan(r.order.indexOf("repository"));
  });

  it("TC-RLM-004-296 a read total of 100,000,000 (one unit above) skips Stage 3", async () => {
    const r = purchaseStartRig({
      eligibility: createRecordingPurchaseEligibilityStore({
        entries: [entryRow({ unitAmount: "25000000", purchaseLimit: 5 })],
      }),
    });
    r.entryStore.respond(OVER);
    expect((await r.post(body(4))).status).toBe(422);
    expect(r.resourceKeys()).toEqual([]);
    const within = purchaseStartRig({
      eligibility: createRecordingPurchaseEligibilityStore({
        entries: [entryRow({ unitAmount: "24999999", purchaseLimit: 5 })],
      }),
    });
    within.entryStore.respond(created());
    expect((await within.post(body(4))).status).toBe(201);
    expect(within.resourceKeys()).toHaveLength(1);
  });

  it("TC-RLM-004-296 the price changed between the pre-check and the Transaction: the pre-check total is within the limit (Stage 3 stays recorded), the Transaction's total_over_limit is still 422 and starts no Checkout", async () => {
    const r = purchaseStartRig({
      eligibility: createRecordingPurchaseEligibilityStore({
        entries: [entryRow({ unitAmount: "1000", purchaseLimit: 5 })],
      }),
    });
    r.entryStore.respond(OVER);
    const res = await r.post(body(2));
    expect(res.status).toBe(422);
    expect(await errorOf(res)).toMatchObject({ code: "DOMAIN_RULE_VIOLATION", details: null });
    expect(r.resourceCalls()).toHaveLength(1);
    expect(r.resourceKeys()).toHaveLength(1);
    expect(r.entryStore.calls).toHaveLength(1);
    expect(r.checkout.calls).toEqual([]);
  });

  it("TC-RLM-004-296 a target that is not purchasable with a total above the limit does not evaluate Stage 3 either, and the Transaction's rejection (409) is the answer, not 422", async () => {
    const r = purchaseStartRig({
      eligibility: createRecordingPurchaseEligibilityStore({
        entries: [entryRow({ unitAmount: "50000000", saleControlState: "SUSPENDED" })],
      }),
    });
    r.entryStore.respond({
      status: "rejected",
      itemFailures: [{ kind: "ENTRY", targetRef: ENTRY_REF, reasons: ["SALES_STOPPED"] }],
    });
    const res = await r.post(body(2));
    expect(res.status).toBe(409);
    expect(r.resourceCalls()).toEqual([]);
  });
});

describe("TC-RLM-004-296 a Cart whose read total is above the limit skips Stage 3 and answers the Transaction's 422 with details null (API-PUR-CART-001, SEC-ABU-029, TST-RLM-004)", () => {
  const cartBody = (entryQuantity: number, goodsQuantity: number) => ({
    items: [
      { kind: "ENTRY", offering_ref: ENTRY_REF, quantity: entryQuantity },
      { kind: "GOODS", goods_ref: GOODS_REF, quantity: goodsQuantity },
    ],
  });

  it("TC-RLM-004-296 an Entry of 50,000,000 and a Goods of 50,000,000: Stage 3 is neither evaluated nor recorded; the Cart store's total_over_limit is 422 (no item_failures); no Checkout", async () => {
    const r = purchaseStartRig({
      eligibility: createRecordingPurchaseEligibilityStore({
        entries: [entryRow({ unitAmount: "50000000", purchaseLimit: 5 })],
        goods: [goodsRow({ unitAmount: "50000000", purchaseLimit: 5 })],
      }),
    });
    r.cartStore.respond(OVER);
    const res = await r.postCart(cartBody(1, 1));
    expect(res.status).toBe(422);
    const text = await res.text();
    expect(JSON.parse(text).error).toMatchObject({
      code: "DOMAIN_RULE_VIOLATION",
      retryable: false,
      details: null,
    });
    expect(text).not.toContain("item_failures");
    expect(r.resourceCalls()).toEqual([]);
    expect(r.resourceKeys()).toEqual([]);
    expect(r.cartStore.calls).toHaveLength(1);
    expect(r.checkout.calls).toEqual([]);
  });

  it("TC-RLM-004-296 the currency is not read: a Cart over the limit skips Stage 3 whatever the currencies are (the pre-check rows carry none) and a mixed-currency defect of the Transaction is the 500", async () => {
    const r = purchaseStartRig({
      eligibility: createRecordingPurchaseEligibilityStore({
        entries: [entryRow({ unitAmount: "50000000", purchaseLimit: 5 })],
        goods: [goodsRow({ unitAmount: "50000000", purchaseLimit: 5 })],
      }),
    });
    r.cartStore.throws(new Error("An Order has one currency"));
    const res = await r.postCart(cartBody(1, 1));
    expect(res.status).toBe(500);
    expect(r.resourceCalls()).toEqual([]);
    expect(r.resourceKeys()).toEqual([]);
    expect(r.checkout.calls).toEqual([]);
  });

  it("TC-RLM-004-296 exactly 99,999,999 in a Cart (50,000,000 + 49,999,999) is evaluated and recorded for both resources, then created is 201", async () => {
    const r = purchaseStartRig({
      eligibility: createRecordingPurchaseEligibilityStore({
        entries: [entryRow({ unitAmount: "50000000", purchaseLimit: 5 })],
        goods: [goodsRow({ unitAmount: "49999999", purchaseLimit: 5 })],
      }),
    });
    r.cartStore.respond(cartCreated());
    const res = await r.postCart(cartBody(1, 1));
    expect(res.status).toBe(201);
    expect(r.resourceCalls()).toHaveLength(1);
    expect(r.resourceKeys()).toHaveLength(2);
  });

  it("TC-RLM-004-296 a Cart with one target that is not purchasable skips Stage 3 whatever the total, and its 409 item_failures is unchanged", async () => {
    const r = purchaseStartRig({
      eligibility: createRecordingPurchaseEligibilityStore({
        entries: [entryRow({ unitAmount: "1000", purchaseLimit: 5 })],
        goods: [goodsRow({ unitAmount: "1000", saleControlState: "SUSPENDED", purchaseLimit: 5 })],
      }),
    });
    r.cartStore.respond(
      cartRejected({ kind: "GOODS", targetRef: GOODS_REF, reasons: ["SALES_STOPPED"] }),
    );
    const res = await r.postCart(cartBody(1, 1));
    expect(res.status).toBe(409);
    expect(r.resourceCalls()).toEqual([]);
  });

  it("TC-RLM-004-296 a quantity of 2,147,483,647 at a unit price of 1,000 is over the limit (an exact product): Stage 3 is skipped", async () => {
    const r = purchaseStartRig({
      eligibility: createRecordingPurchaseEligibilityStore({
        entries: [
          entryRow({ unitAmount: "1000", purchaseLimit: 2147483647, salesCapacity: 2147483647 }),
        ],
        goods: [],
      }),
    });
    r.cartStore.respond(OVER);
    const res = await r.postCart({
      items: [{ kind: "ENTRY", offering_ref: ENTRY_REF, quantity: 2147483647 }],
    });
    expect(res.status).toBe(422);
    expect(r.resourceKeys()).toEqual([]);
  });
});

describe("TC-RLM-004-296 the eligibility Operation is unchanged: the sum never decides its answer (API-PUR-ELG-001)", () => {
  it("TC-RLM-004-296 items whose total is above the limit are still purchasable with the same five keys and no Reason; the unit price and the limit are not in the response", async () => {
    const store = createRecordingPurchaseEligibilityStore({
      entries: [entryRow({ unitAmount: "99999999", purchaseLimit: 5, salesCapacity: 100 })],
      goods: [goodsRow({ unitAmount: "99999999", purchaseLimit: 5 })],
    });
    // The purchase routes are mounted in this rig, so a purchasable target has no Reason at all.
    const r = purchaseStartRig({ eligibility: store });
    const res = await r.send(ELIGIBILITY_PATH, {
      method: "POST",
      headers: { ...bearer, Origin: WEB, "Content-Type": "application/json" },
      body: JSON.stringify({
        items: [requestItem("ENTRY", ENTRY_REF, 2), requestItem("GOODS", GOODS_REF, 3)],
      }),
    });
    const text = await res.text();
    expect(res.status).toBe(200);
    const items = (JSON.parse(text) as { data: { items: Record<string, unknown>[] } }).data.items;
    expect(items).toHaveLength(2);
    for (const entry of items) {
      expect(Object.keys(entry).sort()).toEqual(ALLOWED_KEYS);
      expect(entry.purchasable).toBe(true);
      expect(entry.reasons).toEqual([]);
    }
    for (const word of ["99999999", "unit_amount", "unitAmount", "price", "total", "limit"])
      expect(text, word).not.toContain(word);
  });

  it("TC-RLM-004-296 the service result of a non-purchasable target keeps its Reasons: the sum adds no Reason of its own", async () => {
    const store = createRecordingPurchaseEligibilityStore({
      entries: [entryRow({ unitAmount: "99999999", saleControlState: "SUSPENDED" })],
    });
    const out = await evaluateOwnPurchaseEligibility(
      store,
      SUBJECT,
      [{ kind: "ENTRY", targetRef: ENTRY_REF, requestedQuantity: 1 }],
      ALL_MOUNTED,
    );
    expect(out.kind).toBe("ok");
    if (out.kind !== "ok") return;
    expect(out.items[0]?.reasons).toEqual(["SALES_STOPPED"]);
  });
});
