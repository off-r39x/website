import { cartPurchaseRequestSchema, entryPurchaseRequestSchema } from "@off-r39x/api-contract";
import { derivePurchaseCauseKey, PURCHASE_CAUSE_NAMESPACE } from "@off-r39x/application";
import { describe, expect, it } from "vitest";
import { keyDigest, requestDigest } from "../../apps/api/src/api/middleware/idempotency.ts";
import { uuidV5 } from "../../packages/application/src/uuid-v5.ts";

// PR-L1-2d-2 C1 (TC-API-004-303, G1): the purchase cause key with Goods Items and the request digest of the Cart (plan
// D-1; SPEC-110 API-IDM-001, API-IDM-005, API-IDM-010, §52 "Purchase start", INV-010-10, API-PUR-CART-001 Idempotency).
// The cause key function is unchanged except for the type of the Item kind (ENTRY | GOODS); the cases that need only the
// key can already pass at run time, the type is checked by typecheck. The request digest cases need the Cart schema and
// fail until PR-L1-2d-2 C4. The golden values of GOODS and mixed Carts are pinned in C1' (after C4).
// Synthetic values only; no clock, network or database.

const ref = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const PROFILE = ref(0xa3);
const OTHER_PROFILE = ref(0xa4);
const OFFERING_A = ref(0x11);
const OFFERING_B = ref(0x12);
const GOODS_A = ref(0x21);
const GOODS_B = ref(0x22);
const KEY = keyDigest("synthetic-key-0000000001");
const OTHER_KEY = keyDigest("synthetic-key-0000000002");
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const V5 = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type Item = { kind: "ENTRY" | "GOODS"; ref: string; quantity: number };
const entry = (offering: string, quantity: number): Item => ({
  kind: "ENTRY",
  ref: offering,
  quantity,
});
const goods = (goodsRef: string, quantity: number): Item => ({
  kind: "GOODS",
  ref: goodsRef,
  quantity,
});
const derive = (
  overrides: Partial<{ principalProfileRef: string; keyDigest: Uint8Array; items: Item[] }> = {},
) =>
  derivePurchaseCauseKey({
    principalProfileRef: PROFILE,
    keyDigest: KEY,
    items: [entry(OFFERING_A, 2), goods(GOODS_A, 1)],
    ...overrides,
  });

/** The plan's D-1 name: canonical JSON (keys in UTF-16 order, no whitespace), items by (kind, ref). */
const nameOf = (profile: string, digest: Uint8Array, items: Item[]) =>
  JSON.stringify({
    items: [...items]
      .sort((a, b) =>
        a.kind + a.ref < b.kind + b.ref ? -1 : a.kind + a.ref > b.kind + b.ref ? 1 : 0,
      )
      .map((item) => ({ kind: item.kind, quantity: item.quantity, ref: item.ref })),
    key_digest: hex(digest),
    profile_ref: profile,
    v: 1,
  });

describe("TC-API-004-303 derivePurchaseCauseKey with Goods Items (plan D-1, API-IDM-001, API-IDM-010, INV-010-10)", () => {
  it("TC-API-004-303 the ENTRY-only value of TC-API-004-202 is unchanged (the namespace, v: 1 and the golden do not move)", () => {
    expect(
      derivePurchaseCauseKey({
        principalProfileRef: PROFILE,
        keyDigest: KEY,
        items: [entry(OFFERING_A, 2)],
      }),
    ).toBe("3f67bed4-ee00-5584-94e9-b9a79dc8690a");
    expect(PURCHASE_CAUSE_NAMESPACE).toBe("e1a25960-7616-4bcf-9439-4894494eaa0e");
  });

  it("TC-API-004-303 golden values (C1'): a Goods-only Cart, a mixed Cart and a two-Goods Cart give these exact keys; each was computed independently of the implementation (Python uuid5 over the canonical name) and equals the implementation's value, whatever the order of the Items", () => {
    const goldens: [string, Item[], string][] = [
      ["Goods only", [goods(GOODS_A, 1)], "7a04144a-3dc3-50db-9f7f-6934d0486a6d"],
      ["mixed", [entry(OFFERING_A, 2), goods(GOODS_A, 1)], "77f91405-91ad-5ce3-aa42-150a1c3a20a0"],
      ["two Goods", [goods(GOODS_A, 1), goods(GOODS_B, 3)], "95a9c7bd-8efc-5719-b67e-47b931286d5f"],
    ];
    for (const [label, items, golden] of goldens) {
      expect(derive({ items }), label).toBe(golden);
      expect(derive({ items: [...items].reverse() }), `${label} reversed`).toBe(golden);
    }
  });

  it("TC-API-004-303 a Goods Item and a mixed Cart give a version 5 UUID, the RFC 9562 v5 of the canonical name { items, key_digest, profile_ref, v: 1 } with items by (kind, ref)", () => {
    for (const items of [
      [goods(GOODS_A, 1)],
      [entry(OFFERING_A, 2), goods(GOODS_A, 1)],
      [goods(GOODS_B, 3), entry(OFFERING_B, 1), goods(GOODS_A, 2), entry(OFFERING_A, 4)],
    ]) {
      expect(derive({ items })).toMatch(V5);
      expect(derive({ items })).toBe(uuidV5(PURCHASE_CAUSE_NAMESPACE, nameOf(PROFILE, KEY, items)));
    }
  });

  it("TC-API-004-303 an Entry purchase of one Item and a Cart of the same Entry Item have the same value (the Operation is not in the name), so either converges on the other's Order", () => {
    expect(derive({ items: [entry(OFFERING_A, 2)] })).toBe(
      derivePurchaseCauseKey({
        principalProfileRef: PROFILE,
        keyDigest: KEY,
        items: [entry(OFFERING_A, 2)],
        operationId: "API-PUR-CART-001",
      } as never),
    );
  });

  it("TC-API-004-303 the same UUID as an Entry Offering and as a Goods is two different Items, so the values differ", () => {
    const same = ref(0x77);
    expect(derive({ items: [entry(same, 1)] })).not.toBe(derive({ items: [goods(same, 1)] }));
    expect(derive({ items: [entry(same, 1), goods(same, 1)] })).not.toBe(
      derive({ items: [entry(same, 1)] }),
    );
  });

  it("TC-API-004-303 the order of the Items does not change the value, across kinds too (the repository matches the Items as a set)", () => {
    const forward = [
      entry(OFFERING_A, 2),
      entry(OFFERING_B, 1),
      goods(GOODS_A, 3),
      goods(GOODS_B, 1),
    ];
    const shuffled = [
      goods(GOODS_B, 1),
      entry(OFFERING_B, 1),
      goods(GOODS_A, 3),
      entry(OFFERING_A, 2),
    ];
    expect(derive({ items: shuffled })).toBe(derive({ items: forward }));
  });

  it("TC-API-004-303 a different Profile, key digest, quantity, kind or reference gives a different value", () => {
    const base = derive();
    expect(derive({ principalProfileRef: OTHER_PROFILE })).not.toBe(base);
    expect(derive({ keyDigest: OTHER_KEY })).not.toBe(base);
    expect(derive({ items: [entry(OFFERING_A, 3), goods(GOODS_A, 1)] })).not.toBe(base);
    expect(derive({ items: [entry(OFFERING_A, 2), goods(GOODS_A, 2)] })).not.toBe(base);
    expect(derive({ items: [entry(OFFERING_B, 2), goods(GOODS_A, 1)] })).not.toBe(base);
    expect(derive({ items: [entry(OFFERING_A, 2), goods(GOODS_B, 1)] })).not.toBe(base);
    expect(derive({ items: [entry(OFFERING_A, 2)] })).not.toBe(base);
    expect(derive({ items: [goods(GOODS_A, 1)] })).not.toBe(base);
  });

  it("TC-API-004-303 the same input gives the same value (deterministic, a pure function)", () => {
    expect(derive()).toBe(derive());
    expect(derive({ keyDigest: new Uint8Array(KEY) })).toBe(derive());
  });
});

describe("TC-API-004-303 the request digest of a Cart (API-IDM-005, plan D-1: the Items keep their input order)", () => {
  const digestOfBody = (body: unknown) => {
    const parsed = cartPurchaseRequestSchema.parse(body);
    return hex(requestDigest({ params: {}, query: {}, body: parsed }));
  };
  const e = (offering: string, quantity = 1) => ({
    kind: "ENTRY",
    offering_ref: offering,
    quantity,
  });
  const g = (goodsRef: string, quantity = 1) => ({
    kind: "GOODS",
    goods_ref: goodsRef,
    quantity,
  });

  it("TC-API-004-303 the digest is 32 bytes (SHA-256) and is the same for the same Cart sent twice", () => {
    const body = { items: [e(OFFERING_A, 2), g(GOODS_A, 1)] };
    expect(
      requestDigest({ params: {}, query: {}, body: cartPurchaseRequestSchema.parse(body) }),
    ).toHaveLength(32);
    expect(digestOfBody(body)).toBe(digestOfBody({ items: [e(OFFERING_A, 2), g(GOODS_A, 1)] }));
  });

  it("TC-API-004-303 the same Items in another order are another request (line_no and item_failures follow the input order): another digest", () => {
    expect(digestOfBody({ items: [e(OFFERING_A, 2), g(GOODS_A, 1)] })).not.toBe(
      digestOfBody({ items: [g(GOODS_A, 1), e(OFFERING_A, 2)] }),
    );
    expect(digestOfBody({ items: [e(OFFERING_A), e(OFFERING_B)] })).not.toBe(
      digestOfBody({ items: [e(OFFERING_B), e(OFFERING_A)] }),
    );
  });

  it("TC-API-004-303 an upper-case and a lower-case reference give the same digest (one request), and the key order inside an Item does not matter", () => {
    // A reference with the letters a-f, so that upper-casing changes it (the others have none).
    const lettered = ref(0xabcdef);
    expect(lettered.toUpperCase()).not.toBe(lettered);
    expect(digestOfBody({ items: [e(lettered.toUpperCase()), g(lettered.toUpperCase(), 2)] })).toBe(
      digestOfBody({ items: [e(lettered), g(lettered, 2)] }),
    );
    expect(
      digestOfBody({ items: [{ quantity: 2, offering_ref: OFFERING_A, kind: "ENTRY" }] }),
    ).toBe(digestOfBody({ items: [e(OFFERING_A, 2)] }));
  });

  it("TC-API-004-303 another quantity, kind or reference is another digest", () => {
    const base = digestOfBody({ items: [e(OFFERING_A, 2), g(GOODS_A, 1)] });
    expect(digestOfBody({ items: [e(OFFERING_A, 3), g(GOODS_A, 1)] })).not.toBe(base);
    expect(digestOfBody({ items: [e(OFFERING_A, 2), g(GOODS_A, 2)] })).not.toBe(base);
    expect(digestOfBody({ items: [e(OFFERING_B, 2), g(GOODS_A, 1)] })).not.toBe(base);
    expect(digestOfBody({ items: [e(OFFERING_A, 2), g(GOODS_B, 1)] })).not.toBe(base);
    expect(digestOfBody({ items: [e(OFFERING_A, 2)] })).not.toBe(base);
  });

  it("TC-API-004-303 the Entry body and a Cart of the same Item are different requests: another digest (and so another Operation's record)", () => {
    const entryBody = entryPurchaseRequestSchema.parse({ offering_ref: OFFERING_A, quantity: 2 });
    expect(hex(requestDigest({ params: {}, query: {}, body: entryBody }))).not.toBe(
      digestOfBody({ items: [e(OFFERING_A, 2)] }),
    );
  });
});
