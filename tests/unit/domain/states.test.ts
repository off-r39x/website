import type {
  EntryTicketState,
  GoodsHandoffState,
  GoodsItemState,
  KaraokeHoldState,
  KaraokeSlotState,
  KaraokeTicketState,
  NotificationState,
  OrderPurpose,
  OrderState,
  PublicationState,
  ReservationState,
} from "@off-r39x/domain";
import * as domain from "@off-r39x/domain";
import { describe, expect, it } from "vitest";

// Canonical lists: SPEC-030 §8.2, §10-§19 and SPEC-050 §20.
const canonical: Record<string, readonly string[]> = {
  ORDER_STATES: [
    "PREPARED",
    "AWAITING_PAYMENT",
    "CONFIRMED",
    "PAYMENT_FAILED",
    "CANCELED",
    "EXPIRED",
    "REVIEW_REQUIRED",
  ],
  ORDER_PURPOSES: [
    "ENTRY_TICKET_PURCHASE",
    "KARAOKE_PURCHASE",
    "GOODS_PURCHASE",
    "ENTRY_GOODS_PURCHASE",
  ],
  ENTRY_TICKET_STATES: ["VALID", "USED", "CANCELED", "EXPIRED"],
  KARAOKE_SLOT_STATES: ["AVAILABLE", "HELD", "SOLD", "SALES_STOPPED"],
  KARAOKE_HOLD_STATES: ["ACTIVE", "COMMITTED", "RELEASED", "EXPIRED"],
  RESERVATION_STATES: ["CONFIRMED", "CANCELED"],
  KARAOKE_TICKET_STATES: ["VALID", "USED", "CANCELED", "EXPIRED"],
  GOODS_ITEM_STATES: ["PENDING_PAYMENT", "FULFILLABLE", "CANCELED"],
  GOODS_HANDOFF_STATES: ["PENDING", "COMPLETED", "VOID"],
  NOTIFICATION_STATES: ["PENDING", "SENT", "FAILED_RETRYABLE", "CANCELED"],
  PUBLICATION_STATES: ["DRAFT", "PUBLISHED", "ARCHIVED"],
};

describe("TC-DEV-TS-010-002 canonical state constants", () => {
  for (const [name, expected] of Object.entries(canonical)) {
    it(`${name} equals the canonical set without duplicates`, () => {
      const actual = (domain as Record<string, unknown>)[name];
      expect(Array.isArray(actual)).toBe(true);
      const list = actual as readonly string[];
      expect(new Set(list).size).toBe(list.length);
      expect([...list].sort()).toEqual([...expected].sort());
    });
  }

  it("exports only the documented constants, assertNever and the SPEC-030 9.2 display-name policy", () => {
    // PR-L2-1a adds the display-name normalization (SPEC-030 section 9.2); PR-L2-3 adds the public Entry
    // sales state (SPEC-110 section 26.1 API-PUB-005): evaluatePublicEntryAvailability at runtime, plus the
    // types PublicEntryUnavailableReason, PublicEntryAvailability and PublicEntryAvailabilityInput. PR-L1-2a
    // adds the purchase eligibility (SPEC-110 API-PUR-ELG-001: PURCHASE_REASONS, evaluatePurchaseEligibility)
    // and the Order Purpose (BR-ORD-013: deriveOrderPurpose). PR-GK-4 adds the public sales state under the
    // name used for Goods too (SPEC-110 section 26.2 API-PUB-GDS-003): evaluatePublicSaleAvailability.
    // PR-L1-3b adds the Checkout Session timing (SPEC-070 section 11, SPEC-150 section 21.1):
    // CHECKOUT_SESSION_LIFETIME_SECONDS, CHECKOUT_EXPIRES_AT_MARGIN_SECONDS, CHECKOUT_PROVIDER_CALL_BUDGET_MS and
    // checkoutSessionExpiresAt.
    // UCR-030-005 / UCR-030-006 add the sale name and amount limit rules (SPEC-030 BR-SAL-010 and BR-SAL-011):
    // isSaleName, normalizeSaleName, SALE_AMOUNT_LIMIT, isWithinSaleAmountLimit and saleTotal.
    // PR-GK-5 adds the public Karaoke sales and Slot states (SPEC-110 section 26.3 API-PUB-KRK-003 / 004,
    // UCR-110-029): evaluatePublicKaraokeSalesAvailability and evaluatePublicKaraokeSlotAvailability.
    // PR-L2-5-0 adds the Publication State transition table (SPEC-030 section 8.2): PUBLICATION_TRANSITIONS,
    // isAllowedPublicationTransition and publicationSourcesOf (plus the types PublicationTransition and PublicationSourceOf).
    // Revised for PR-L2-6 (SPEC-110 section 48.1): the pure rules of an administrator's change of a sales setting,
    // isCapacityAtLeastReserved (SPEC-030 BR-SAL-008) and isCurrencyChangeAllowed (SPEC-030 BR-SAL-009), join the
    // exports. These expectations changed by the specification, not by the implementation.
    // PR-L2-5d-3 adds the Sponsor Logo publication actions (SPEC-110 §47.1, SPEC-030 section 8.2):
    // SPONSOR_LOGO_PUBLICATION_ACTIONS and sponsorLogoPublicationTargetOf.
    // UCR-030-008 adds the Event name rule (SPEC-030 BR-EVT-006): isSingleLineEventName.
    expect(Object.keys(domain).sort()).toEqual(
      [
        ...Object.keys(canonical),
        "assertNever",
        "CHECKOUT_EXPIRES_AT_MARGIN_SECONDS",
        "CHECKOUT_PROVIDER_CALL_BUDGET_MS",
        "CHECKOUT_SESSION_LIFETIME_SECONDS",
        "checkoutSessionExpiresAt",
        "deriveOrderPurpose",
        "DISPLAY_NAME_MAX_CODE_POINTS",
        "evaluatePublicEntryAvailability",
        "evaluatePublicKaraokeSalesAvailability",
        "evaluatePublicKaraokeSlotAvailability",
        "evaluatePublicSaleAvailability",
        "evaluatePurchaseEligibility",
        "isAllowedPublicationTransition",
        "isCapacityAtLeastReserved",
        "isCurrencyChangeAllowed",
        "isSaleName",
        "isSingleLineEventName",
        "isWithinSaleAmountLimit",
        "normalizeDisplayName",
        "normalizeSaleName",
        "PUBLICATION_TRANSITIONS",
        "publicationSourcesOf",
        "PURCHASE_REASONS",
        "SALE_AMOUNT_LIMIT",
        "saleTotal",
        "SPONSOR_LOGO_PUBLICATION_ACTIONS",
        "sponsorLogoPublicationTargetOf",
      ].sort(),
    );
  });

  it("derived union types accept canonical values (compile-time)", () => {
    const order: OrderState = "REVIEW_REQUIRED";
    const purpose: OrderPurpose = "ENTRY_GOODS_PURCHASE";
    const entry: EntryTicketState = "USED";
    const slot: KaraokeSlotState = "SALES_STOPPED";
    const hold: KaraokeHoldState = "ACTIVE";
    const reservation: ReservationState = "CONFIRMED";
    const karaokeTicket: KaraokeTicketState = "EXPIRED";
    const item: GoodsItemState = "PENDING_PAYMENT";
    const handoff: GoodsHandoffState = "VOID";
    const notification: NotificationState = "FAILED_RETRYABLE";
    const publication: PublicationState = "ARCHIVED";
    expect([
      order,
      purpose,
      entry,
      slot,
      hold,
      reservation,
      karaokeTicket,
      item,
      handoff,
      notification,
      publication,
    ]).toHaveLength(11);
  });
});

describe("TC-DEV-TS-010-001 assertNever", () => {
  it("throws an Error whose message contains 'Unexpected value'", () => {
    const call = () => domain.assertNever("BOGUS" as never);
    expect(call).toThrow(Error);
    expect(call).toThrow(/Unexpected value/);
  });

  it("makes an exhaustive switch fail closed on an unknown runtime value", () => {
    const label = (state: OrderState): string => {
      switch (state) {
        case "PREPARED":
        case "AWAITING_PAYMENT":
        case "CONFIRMED":
        case "PAYMENT_FAILED":
        case "CANCELED":
        case "EXPIRED":
        case "REVIEW_REQUIRED":
          return state;
        default:
          return domain.assertNever(state);
      }
    };
    expect(label("CONFIRMED")).toBe("CONFIRMED");
    expect(() => label("SOMETHING_NEW" as OrderState)).toThrow(/Unexpected value/);
  });
});
