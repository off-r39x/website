// Extensionless on purpose: this module is reached from the package index, which packages without
// allowImportingTsExtensions (providers/resend) type-check through.
import { uuidV5 } from "./uuid-v5";

// SPEC-110 API-IDM-001 / API-IDM-010 / §52 "Purchase start", INV-010-10: the Domain-side convergence key of a purchase
// start (`orders.purchase_cause_key`, SPEC-100 §16). It is a pure function of the verified Profile, the transport key
// digest and the normalized Items, so the same request converges on one Order even when the replay record is gone.
// It carries no Operation ID: an Entry purchase and a later Cart of the same Items converge on the same Order.

/**
 * RFC 9562 v4 UUID generated once. Never change it after release: changing it cuts convergence across deployments.
 */
export const PURCHASE_CAUSE_NAMESPACE = "e1a25960-7616-4bcf-9439-4894494eaa0e";

export interface PurchaseCauseItem {
  readonly kind: "ENTRY";
  readonly ref: string;
  readonly quantity: number;
}

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const byKindAndRef = (a: PurchaseCauseItem, b: PurchaseCauseItem) => {
  const x = a.kind + a.ref;
  const y = b.kind + b.ref;
  return x < y ? -1 : x > y ? 1 : 0;
};

/** UUID v5 of the canonical JSON `{"items":[…],"key_digest":…,"profile_ref":…,"v":1}` (keys in UTF-16 order). */
export function derivePurchaseCauseKey(input: {
  readonly principalProfileRef: string;
  readonly keyDigest: Uint8Array;
  readonly items: readonly PurchaseCauseItem[];
}): string {
  const items = [...input.items]
    .sort(byKindAndRef)
    .map((item) => ({ kind: item.kind, quantity: item.quantity, ref: item.ref }));
  return uuidV5(
    PURCHASE_CAUSE_NAMESPACE,
    JSON.stringify({
      items,
      key_digest: hex(input.keyDigest),
      profile_ref: input.principalProfileRef,
      v: 1,
    }),
  );
}
