import { entryPurchaseRequestSchema } from "@off-r39x/api-contract";
import { derivePurchaseCauseKey, PURCHASE_CAUSE_NAMESPACE } from "@off-r39x/application";
import { describe, expect, it } from "vitest";
import { keyDigest, requestDigest } from "../../apps/api/src/api/middleware/idempotency.ts";
import { uuidV5 } from "../../packages/application/src/uuid-v5.ts";

// PR-L1-2d C1 (TC-API-004-202, G1): the purchase cause key (plan D-1; SPEC-110 API-IDM-001, API-IDM-010, §52 "Purchase
// start", INV-010-10) and the request digest of the Entry purchase (API-IDM-005, plan D-9). Written before
// packages/application/src/purchase-cause.ts exists, so every case fails on the missing export until PR-L1-2d C4.
// `PURCHASE_CAUSE_NAMESPACE` is a constant the coder generates once (a v4 UUID, never changed after release); this file
// therefore reads it from the export and checks that the key is the RFC 9562 v5 UUID of the plan's canonical name. The
// golden of one fixed value is added in C4, once the namespace exists (plan D-1). Synthetic values only; no clock,
// network or database.

const ref = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const PROFILE = ref(0xa3);
const OTHER_PROFILE = ref(0xa4);
const OFFERING_A = ref(0x11);
const OFFERING_B = ref(0x12);
const KEY = keyDigest("synthetic-key-0000000001");
const OTHER_KEY = keyDigest("synthetic-key-0000000002");
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const V5 = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type Item = { kind: "ENTRY"; ref: string; quantity: number };
const entry = (offering: string, quantity: number): Item => ({
  kind: "ENTRY",
  ref: offering,
  quantity,
});
const derive = (
  overrides: Partial<{ principalProfileRef: string; keyDigest: Uint8Array; items: Item[] }> = {},
) =>
  derivePurchaseCauseKey({
    principalProfileRef: PROFILE,
    keyDigest: KEY,
    items: [entry(OFFERING_A, 2)],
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

describe("TC-API-004-202 derivePurchaseCauseKey (plan D-1, API-IDM-001, API-IDM-010, INV-010-10)", () => {
  it("TC-API-004-202 PURCHASE_CAUSE_NAMESPACE is a lower-case canonical UUID of version 4 (generated once, never changed after release)", () => {
    expect(PURCHASE_CAUSE_NAMESPACE).toMatch(V4);
  });

  it("TC-API-004-202 the key is a version 5 UUID: lower case, canonical, version and variant digits", () => {
    expect(derive()).toMatch(V5);
  });

  it("TC-API-004-202 the same input gives the same value (deterministic, a pure function)", () => {
    expect(derive()).toBe(derive());
    expect(derive({ keyDigest: new Uint8Array(KEY) })).toBe(derive());
  });

  it("TC-API-004-202 the key is the RFC 9562 v5 UUID of the canonical name { items, key_digest, profile_ref, v: 1 } under the namespace", () => {
    const items = [entry(OFFERING_A, 2)];
    expect(derive({ items })).toBe(uuidV5(PURCHASE_CAUSE_NAMESPACE, nameOf(PROFILE, KEY, items)));
    const two = [entry(OFFERING_B, 1), entry(OFFERING_A, 3)];
    expect(derive({ items: two })).toBe(
      uuidV5(PURCHASE_CAUSE_NAMESPACE, nameOf(PROFILE, KEY, two)),
    );
  });

  it("TC-API-004-202 golden: one fixed input gives one fixed value, so a change of the namespace or the canonical name is noticed (never change it after release)", () => {
    expect(derive()).toBe("3f67bed4-ee00-5584-94e9-b9a79dc8690a");
    expect(PURCHASE_CAUSE_NAMESPACE).toBe("e1a25960-7616-4bcf-9439-4894494eaa0e");
  });

  it("TC-API-004-202 a different Profile, key digest, quantity or Offering gives a different value", () => {
    const base = derive();
    expect(derive({ principalProfileRef: OTHER_PROFILE })).not.toBe(base);
    expect(derive({ keyDigest: OTHER_KEY })).not.toBe(base);
    expect(derive({ items: [entry(OFFERING_A, 3)] })).not.toBe(base);
    expect(derive({ items: [entry(OFFERING_B, 2)] })).not.toBe(base);
    expect(derive({ items: [entry(OFFERING_A, 2), entry(OFFERING_B, 1)] })).not.toBe(base);
  });

  it("TC-API-004-202 the order of the items does not change the value (the repository matches the Items as a set)", () => {
    const forward = [entry(OFFERING_A, 2), entry(OFFERING_B, 1)];
    const reverse = [entry(OFFERING_B, 1), entry(OFFERING_A, 2)];
    expect(derive({ items: reverse })).toBe(derive({ items: forward }));
  });

  it("TC-API-004-202 the Operation ID is not part of the name, so an Entry purchase and a later Cart of the same Items converge on one Order", () => {
    // The function has no Operation input at all; an Operation ID smuggled in as an extra property must change nothing.
    const withOperation = derivePurchaseCauseKey({
      principalProfileRef: PROFILE,
      keyDigest: KEY,
      items: [entry(OFFERING_A, 2)],
      operationId: "API-PUR-CART-001",
    } as never);
    expect(withOperation).toBe(derive());
  });
});

describe("TC-API-004-202 the request digest of an Entry purchase (API-IDM-005, plan D-9)", () => {
  const digestOfBody = (body: unknown) => {
    const parsed = entryPurchaseRequestSchema.parse(body);
    return hex(requestDigest({ params: {}, query: {}, body: parsed }));
  };

  it("TC-API-004-202 an upper-case and a lower-case offering_ref give the same digest (they are one request)", () => {
    // A reference with the letters a-f, so that upper-casing changes it (OFFERING_A has none).
    const lettered = ref(0xabcdef);
    expect(lettered.toUpperCase()).not.toBe(lettered);
    expect(digestOfBody({ offering_ref: lettered.toUpperCase(), quantity: 2 })).toBe(
      digestOfBody({ offering_ref: lettered, quantity: 2 }),
    );
    expect(digestOfBody({ offering_ref: lettered, quantity: 2 })).not.toBe(
      digestOfBody({ offering_ref: OFFERING_A, quantity: 2 }),
    );
  });

  it("TC-API-004-202 a different quantity or Offering gives a different digest, and the key order of the body does not matter", () => {
    const base = digestOfBody({ offering_ref: OFFERING_A, quantity: 2 });
    expect(digestOfBody({ offering_ref: OFFERING_A, quantity: 3 })).not.toBe(base);
    expect(digestOfBody({ offering_ref: OFFERING_B, quantity: 2 })).not.toBe(base);
    expect(digestOfBody({ quantity: 2, offering_ref: OFFERING_A })).toBe(base);
  });

  it("TC-API-004-202 the digest is 32 bytes (SHA-256)", () => {
    const digest = requestDigest({
      params: {},
      query: {},
      body: { offering_ref: OFFERING_A, quantity: 2 },
    });
    expect(digest).toHaveLength(32);
  });
});
