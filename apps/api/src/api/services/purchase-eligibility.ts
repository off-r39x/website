// SPEC-110 §28 API-PUR-ELG-001 application service: the own purchase eligibility of a list of items. No hono,
// ApiFailure, routes or middleware here (DEV-DEP-001): the route maps these results to HTTP. The judgement is
// packages/domain's evaluatePurchaseEligibility; this file only reads the facts once and keeps the input order.
import {
  evaluatePurchaseEligibility,
  isWithinSaleAmountLimit,
  type KaraokeSlotState,
  type PurchaseReason,
  saleTotal,
} from "@off-r39x/domain";

type SaleControlState = "ENABLED" | "SUSPENDED";
type Sale = { salesNotStarted: boolean; salesClosed: boolean; saleControlState: SaleControlState };
export type PurchaseKind = "ENTRY" | "GOODS" | "KARAOKE";

/** The port, declared structurally (the repository in packages/db satisfies it). Rows exist only for found targets. */
export type PurchaseEligibilityStore = {
  readPurchaseTargets(input: {
    authSubject: string;
    entryRefs: readonly string[];
    goodsRefs: readonly string[];
    karaokeRefs: readonly string[];
  }): Promise<
    | {
        status: "ok";
        entries: readonly (Sale & {
          publicRef: string;
          salesCapacity: number;
          heldQuantity: number;
          committedQuantity: number;
          purchaseLimit: number;
          ownHeldQuantity: number;
          ownCommittedQuantity: number;
          /** The current unit price, a decimal string. Internal: it never reaches the API-PUR-ELG-001 response. */
          unitAmount: string;
        })[];
        goods: readonly (Sale & {
          publicRef: string;
          purchaseLimit: number;
          ownHeldQuantity: number;
          ownCommittedQuantity: number;
          /** The current unit price, a decimal string (see the Entry row). */
          unitAmount: string;
          /** null: no Inventory row (DB-GDS-001 violated), so nothing can be judged. */
          inventory: {
            saleableCapacity: number;
            heldQuantity: number;
            committedQuantity: number;
          } | null;
        })[];
        karaoke: readonly (Sale & {
          publicRef: string;
          slotState: KaraokeSlotState;
          paymentWindowTooShort: boolean;
          purchaseLimit: number;
          ownActiveHoldCount: number;
          ownConfirmedReservationCount: number;
        })[];
      }
    | { status: "profile_missing" }
    | { status: "unavailable" }
  >;
};

export type EligibilityItem = { kind: PurchaseKind; targetRef: string; requestedQuantity: number };
export type EligibilityResultItem = {
  kind: PurchaseKind;
  targetRef: string;
  purchasable: boolean;
  reasons: PurchaseReason[];
  maxPurchasableQuantity: number;
  /**
   * Internal, for the purchase start pre-check total only (SEC-ABU-029, BR-SAL-011): the read unit price as a decimal
   * string; null for a target that was not found and for a Karaoke. The API-PUR-ELG-001 response does not carry it.
   */
  unitAmount: string | null;
};
export type OwnPurchaseEligibilityResult =
  | { kind: "ok"; items: EligibilityResultItem[] }
  | { kind: "profile_missing" | "database_unavailable" | "undeterminable" };

/**
 * The eligibility of `items` (refs lower-case canonical, unique per kind) for the Profile of the verified
 * `authSubject`, in input order, from one store read. `mounted` says per kind whether a purchase Operation is
 * registered (UCR-110-004). `profile_missing` and `database_unavailable` come from the store; a Goods without
 * an Inventory row (DB-GDS-001 violated) makes the whole result `undeterminable` (never a partial or purchasable result).
 * L1-2d's purchase start pre-check (SEC-ABU-029) can reuse this: the items are purchasable when every
 * result item is. A store that throws is not caught here (the route answers 500).
 */
export async function evaluateOwnPurchaseEligibility(
  store: PurchaseEligibilityStore,
  authSubject: string,
  items: readonly EligibilityItem[],
  mounted: Readonly<Record<PurchaseKind, boolean>>,
): Promise<OwnPurchaseEligibilityResult> {
  const refsOf = (kind: PurchaseKind) =>
    items.filter((item) => item.kind === kind).map((item) => item.targetRef);
  const read = await store.readPurchaseTargets({
    authSubject,
    entryRefs: refsOf("ENTRY"),
    goodsRefs: refsOf("GOODS"),
    karaokeRefs: refsOf("KARAOKE"),
  });
  if (read.status === "unavailable") return { kind: "database_unavailable" };
  if (read.status === "profile_missing") return { kind: "profile_missing" };
  const entries = new Map(read.entries.map((row) => [row.publicRef, row]));
  const goods = new Map(read.goods.map((row) => [row.publicRef, row]));
  const karaoke = new Map(read.karaoke.map((row) => [row.publicRef, row]));
  const results: EligibilityResultItem[] = [];
  for (const { kind, targetRef, requestedQuantity } of items) {
    const purchaseRouteMounted = mounted[kind];
    let judged: ReturnType<typeof evaluatePurchaseEligibility>;
    let unitAmount: string | null = null;
    if (kind === "KARAOKE") {
      const row = karaoke.get(targetRef);
      judged = evaluatePurchaseEligibility({
        kind,
        requestedQuantity,
        target: row ? { ...row, purchaseRouteMounted } : null,
      });
    } else if (kind === "GOODS") {
      const row = goods.get(targetRef);
      if (row && !row.inventory) return { kind: "undeterminable" };
      unitAmount = row?.unitAmount ?? null;
      judged = evaluatePurchaseEligibility({
        kind,
        requestedQuantity,
        target: row?.inventory
          ? {
              ...row,
              capacity: row.inventory.saleableCapacity,
              heldQuantity: row.inventory.heldQuantity,
              committedQuantity: row.inventory.committedQuantity,
              purchaseRouteMounted,
            }
          : null,
      });
    } else {
      const row = entries.get(targetRef);
      unitAmount = row?.unitAmount ?? null;
      judged = evaluatePurchaseEligibility({
        kind,
        requestedQuantity,
        target: row ? { ...row, capacity: row.salesCapacity, purchaseRouteMounted } : null,
      });
    }
    results.push({ kind, targetRef, ...judged, unitAmount });
  }
  return { kind: "ok", items: results };
}

/**
 * SEC-ABU-029 / SPEC-110 section 24.1: Stage 3 is evaluated only when every target is purchasable and the sum of the
 * read unit price x the requested quantity (BigInt; the currency is not read) is at most 99,999,999 (BR-SAL-011).
 * A larger total reaches Transaction A, which answers 422, without Stage 3 being evaluated or recorded. The sum never
 * decides a response here. `requested` is in the order of `items` (one request per result item). A purchasable
 * target without a unit price is an inconsistency and throws (the route answers 500), never a price of 0.
 */
export function passesPurchaseStartPrecheck(
  items: readonly EligibilityResultItem[],
  requested: readonly EligibilityItem[],
): boolean {
  if (!items.every((item) => item.purchasable)) return false;
  const lines = items.map((item, index) => {
    const asked = requested[index];
    if (asked === undefined || item.unitAmount === null)
      throw new Error("A purchasable target has no unit price");
    return { unitAmount: BigInt(item.unitAmount), quantity: BigInt(asked.requestedQuantity) };
  });
  return isWithinSaleAmountLimit(saleTotal(lines));
}
