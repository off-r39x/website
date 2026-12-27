// SPEC-110 §26 / §26.1 API-PUB-001..005 / API-PUB-012, §26.2 API-PUB-010..011 and §26.3 API-PUB-006..009 application service. No hono, ApiFailure, routes or
// middleware here (DEV-DEP-001): the route maps these results to HTTP. The service owns the read use
// cases (which store function, what the answer means) and the two pieces of server-made content: the
// Announcement excerpt and the Entry / Goods sales state (the latter is a domain rule).
import {
  evaluatePublicEntryAvailability,
  evaluatePublicKaraokeSalesAvailability,
  evaluatePublicKaraokeSlotAvailability,
  evaluatePublicSaleAvailability,
  type PublicEntryAvailability,
  type PublicKaraokeSalesAvailability,
  type PublicKaraokeSlotAvailability,
  type PublicSaleAvailability,
} from "@off-r39x/domain";

export type PublicEventRecord = {
  publicRef: string;
  name: string;
  summary: string | null;
  startsAt: string | null;
  endsAt: string | null;
  businessTimezone: string;
  venueName: string | null;
  venueDetails: string | null;
  accessInformation: string | null;
  participantNotices: string | null;
};
export type PublicFaqRecord = {
  publicRef: string;
  question: string;
  answer: string;
  sortOrder: number;
};
export type PublicAnnouncementRecord = {
  publicRef: string;
  title: string;
  body: string;
  publishedAt: string | null;
};
export type PublicEntryOfferingRecord = {
  publicRef: string;
  name: string;
  description: string | null;
  unitAmount: string;
  currency: string;
  salesStartsAt: string;
  salesEndsAt: string;
  saleControlState: "ENABLED" | "SUSPENDED";
  purchaseLimit: number;
  hasRemainingCapacity: boolean;
  /** `statement_timestamp() < sales_starts_at`, judged by the database. */
  salesNotStarted: boolean;
  /** `statement_timestamp() >= sales_ends_at`, judged by the database. */
  salesClosed: boolean;
};
export type PublicGoodsRecord = {
  publicRef: string;
  name: string;
  description: string | null;
  unitAmount: string;
  currency: string;
  salesStartsAt: string;
  salesEndsAt: string;
  saleControlState: "ENABLED" | "SUSPENDED";
  purchaseLimit: number;
  /** Over the Goods Inventory row; `null` when the Goods has none (DB-GDS-001 broken, API-PUB-GDS-004). */
  hasRemainingCapacity: boolean | null;
  /** `statement_timestamp() < sales_starts_at`, judged by the database. */
  salesNotStarted: boolean;
  /** `statement_timestamp() >= sales_ends_at`, judged by the database. */
  salesClosed: boolean;
};
export type PublicSponsorLogoRecord = {
  publicRef: string;
  displayName: string;
  imageUrl: string;
  linkUrl: string | null;
  sortOrder: number;
};

/**
 * The Karaoke Sales Configuration as the store returns it (API-PUB-KRK-005). Instants may be the text of a
 * non-finite value and `saleControlState` a value outside the two (a contract-breaking row the service refuses,
 * API-PUB-KRK-006).
 */
export type PublicKaraokeConfigurationRecord = {
  name: string;
  /** bigint as a decimal string (lossless). */
  unitAmount: string;
  currency: string;
  salesStartsAt: string;
  salesEndsAt: string;
  saleControlState: "ENABLED" | "SUSPENDED";
  purchaseLimit: number;
  standardUsageMinutes: number;
  standardMaintenanceMinutes: number;
  /** `statement_timestamp() < sales_starts_at`, judged by the database. */
  salesNotStarted: boolean;
  /** `statement_timestamp() >= sales_ends_at`, judged by the database. */
  salesClosed: boolean;
};
/** One Karaoke Slot as the store returns it. `businessDate` and `hour` are Asia/Tokyo; `null`: no business date. */
export type PublicKaraokeSlotRecord = {
  publicRef: string;
  state: "AVAILABLE" | "HELD" | "SOLD" | "SALES_STOPPED";
  usageStart: string;
  usageEnd: string;
  /** `statement_timestamp() >= usage_end - 30 minutes`, judged by the database. */
  paymentWindowTooShort: boolean;
  businessDate: string | null;
  hour: number | null;
};
type KaraokeCountStatus =
  | { status: "no_configuration" }
  | { status: "multiple_events" }
  | { status: "multiple_configurations" }
  | { status: "unavailable" };

/** Port. Structurally satisfied by the @off-r39x/db adapter; this layer does not import db. */
export interface PublicContentStore {
  readPublicEvent(): Promise<
    | { status: "found"; event: PublicEventRecord }
    | { status: "none" }
    | { status: "multiple" }
    | { status: "unavailable" }
  >;
  listPublishedFaqs(): Promise<
    | { status: "ok"; items: PublicFaqRecord[] }
    | { status: "multiple_events" }
    | { status: "unavailable" }
  >;
  listPublishedAnnouncements(): Promise<
    | { status: "ok"; items: PublicAnnouncementRecord[] }
    | { status: "multiple_events" }
    | { status: "unavailable" }
  >;
  readPublishedAnnouncement(
    announcementRef: string,
  ): Promise<
    | { status: "found"; announcement: PublicAnnouncementRecord }
    | { status: "not_found" }
    | { status: "multiple_events" }
    | { status: "unavailable" }
  >;
  listEntryOfferings(): Promise<
    | { status: "ok"; items: PublicEntryOfferingRecord[] }
    | { status: "multiple_events" }
    | { status: "unavailable" }
  >;
  listPublishedSponsorLogos(): Promise<
    | { status: "ok"; items: PublicSponsorLogoRecord[] }
    | { status: "multiple_events" }
    | { status: "unavailable" }
  >;
  listGoods(): Promise<
    | { status: "ok"; items: PublicGoodsRecord[] }
    | { status: "multiple_events" }
    | { status: "unavailable" }
  >;
  readGoods(
    goodsRef: string,
  ): Promise<
    | { status: "found"; goods: PublicGoodsRecord }
    | { status: "not_found" }
    | { status: "multiple_events" }
    | { status: "unavailable" }
  >;
  readKaraokeSales(): Promise<
    | {
        status: "ok";
        configuration: PublicKaraokeConfigurationRecord;
        saleDates: string[];
        hasInvalidSlot: boolean;
      }
    | KaraokeCountStatus
  >;
  listKaraokeDaySlots(date: string): Promise<
    | {
        status: "ok";
        configuration: PublicKaraokeConfigurationRecord;
        hasUndatableSlot: boolean;
        items: PublicKaraokeSlotRecord[];
      }
    | KaraokeCountStatus
  >;
  readKaraokeSlot(slotRef: string): Promise<
    | {
        status: "found";
        configuration: PublicKaraokeConfigurationRecord;
        slot: PublicKaraokeSlotRecord;
      }
    | { status: "not_found"; configuration: PublicKaraokeConfigurationRecord }
    | KaraokeCountStatus
  >;
}

/**
 * `inconsistent`: the "at most one Event" premise does not hold (API-PUB-READ-002), the route answers
 * 500. `not_found`: no Event (API-PUB-001), or no PUBLISHED Announcement of that ref (API-PUB-004).
 */
export type PublicReadResult<T> =
  | { kind: "ok"; data: T }
  | { kind: "not_found" }
  | { kind: "inconsistent" }
  | { kind: "database_unavailable" }
  /** A row the public contract cannot represent (API-PUB-READ-006): never guessed, skipped or sent. */
  | { kind: "invalid_row" }
  /** The Sponsor Logo image origin allowlist is not configured validly (SPEC-180 §13.2): nothing was read. */
  | { kind: "misconfigured" };

export type AnnouncementSummaryRecord = {
  publicRef: string;
  title: string;
  publishedAt: string | null;
  excerpt: string;
  excerptTruncated: boolean;
};
export type EntryOfferingSaleRecord = PublicEntryOfferingRecord & PublicEntryAvailability;
export type GoodsSaleRecord = Omit<PublicGoodsRecord, "hasRemainingCapacity"> &
  PublicSaleAvailability;

export const EXCERPT_MAX_CODE_POINTS = 100;

/**
 * API-PUB-003 Excerpt: runs of Unicode White_Space (U+0085 included, U+FEFF not; this is not the
 * JavaScript whitespace class) become one U+0020, the leading and trailing U+0020 are removed, then
 * the first 100 code points are kept. No ellipsis, and the cut text is not trimmed again. `truncated`
 * only when the normalized text had more than 100 code points.
 */
export function makeExcerpt(body: string): { excerpt: string; truncated: boolean } {
  const normalized = body.replace(/\p{White_Space}+/gu, " ").replace(/^ | $/g, "");
  const codePoints = Array.from(normalized);
  if (codePoints.length <= EXCERPT_MAX_CODE_POINTS)
    return { excerpt: normalized, truncated: false };
  return { excerpt: codePoints.slice(0, EXCERPT_MAX_CODE_POINTS).join(""), truncated: true };
}

export async function readPublicEvent(
  store: PublicContentStore,
): Promise<PublicReadResult<PublicEventRecord>> {
  const result = await store.readPublicEvent();
  if (result.status === "found") return { kind: "ok", data: result.event };
  if (result.status === "none") return { kind: "not_found" };
  return result.status === "multiple" ? { kind: "inconsistent" } : { kind: "database_unavailable" };
}

export async function listPublishedFaqs(
  store: PublicContentStore,
): Promise<PublicReadResult<PublicFaqRecord[]>> {
  const result = await store.listPublishedFaqs();
  if (result.status === "ok") return { kind: "ok", data: result.items };
  return result.status === "multiple_events"
    ? { kind: "inconsistent" }
    : { kind: "database_unavailable" };
}

export async function listPublishedAnnouncements(
  store: PublicContentStore,
): Promise<PublicReadResult<AnnouncementSummaryRecord[]>> {
  const result = await store.listPublishedAnnouncements();
  if (result.status === "multiple_events") return { kind: "inconsistent" };
  if (result.status === "unavailable") return { kind: "database_unavailable" };
  return {
    kind: "ok",
    data: result.items.map((item) => {
      const { excerpt, truncated } = makeExcerpt(item.body);
      return {
        publicRef: item.publicRef,
        title: item.title,
        publishedAt: item.publishedAt,
        excerpt,
        excerptTruncated: truncated,
      };
    }),
  };
}

export async function readPublishedAnnouncement(
  store: PublicContentStore,
  announcementRef: string,
): Promise<PublicReadResult<PublicAnnouncementRecord>> {
  const result = await store.readPublishedAnnouncement(announcementRef);
  if (result.status === "found") return { kind: "ok", data: result.announcement };
  if (result.status === "not_found") return { kind: "not_found" };
  return result.status === "multiple_events"
    ? { kind: "inconsistent" }
    : { kind: "database_unavailable" };
}

// An instant the response cannot carry ('infinity', for example) makes the row invalid
// (API-PUB-READ-006, a 503), never a guessed state. The period itself was judged by the database.
const readable = (value: string) => Number.isFinite(Date.parse(value));
const readablePeriod = (item: { salesStartsAt: string; salesEndsAt: string }) =>
  readable(item.salesStartsAt) && readable(item.salesEndsAt);

/** `purchaseRouteMounted`: whether an Entry purchase Operation is registered in this release (UCR-110-004). */
export async function listEntryOfferings(
  store: PublicContentStore,
  options: { purchaseRouteMounted: boolean },
): Promise<PublicReadResult<EntryOfferingSaleRecord[]>> {
  const result = await store.listEntryOfferings();
  if (result.status === "multiple_events") return { kind: "inconsistent" };
  if (result.status === "unavailable") return { kind: "database_unavailable" };
  if (result.items.some((item) => !readablePeriod(item))) return { kind: "invalid_row" };
  return {
    kind: "ok",
    data: result.items.map((item) => ({
      ...item,
      ...evaluatePublicEntryAvailability({
        salesNotStarted: item.salesNotStarted,
        salesClosed: item.salesClosed,
        saleControlState: item.saleControlState,
        hasRemainingCapacity: item.hasRemainingCapacity,
        purchaseRouteMounted: options.purchaseRouteMounted,
      }),
    })),
  };
}

/**
 * API-PUB-012 / SEC-WEB-026: every image origin must be in the environment allowlist (`imageOrigins`,
 * normalised exact HTTPS origins; `undefined` is an absent or invalid setting). One row outside it fails
 * the whole Operation (`invalid_row`), never a skipped row or an empty success. `link_url` is not matched.
 */
export async function listPublishedSponsorLogos(
  store: PublicContentStore,
  options: { imageOrigins: readonly string[] | undefined },
): Promise<PublicReadResult<PublicSponsorLogoRecord[]>> {
  const { imageOrigins } = options;
  if (imageOrigins === undefined) return { kind: "misconfigured" };
  const result = await store.listPublishedSponsorLogos();
  if (result.status === "multiple_events") return { kind: "inconsistent" };
  if (result.status === "unavailable") return { kind: "database_unavailable" };
  const allowed = (imageUrl: string) => {
    try {
      return imageOrigins.includes(new URL(imageUrl).origin);
    } catch {
      return false;
    }
  };
  if (result.items.some((item) => !allowed(item.imageUrl))) return { kind: "invalid_row" };
  return { kind: "ok", data: result.items };
}

// API-PUB-GDS-003 / 004: the sales state of each Goods, or `invalid_row` for the whole Operation when a
// Goods has no Inventory row or an instant the response cannot carry (never a guessed state, never a
// skipped row). The capacity flag does not leave the service.
function goodsSales(
  items: readonly PublicGoodsRecord[],
  purchaseRouteMounted: boolean,
): GoodsSaleRecord[] | undefined {
  const sales: GoodsSaleRecord[] = [];
  for (const { hasRemainingCapacity, ...item } of items) {
    if (hasRemainingCapacity === null || !readablePeriod(item)) return undefined;
    sales.push({
      ...item,
      ...evaluatePublicSaleAvailability({
        salesNotStarted: item.salesNotStarted,
        salesClosed: item.salesClosed,
        saleControlState: item.saleControlState,
        hasRemainingCapacity,
        purchaseRouteMounted,
      }),
    });
  }
  return sales;
}

/**
 * API-PUB-010. `purchaseRouteMounted`: whether a Goods purchase Operation (API-PUR-GDS-001 /
 * API-PUR-CART-001) is registered in this release (UCR-110-004).
 */
export async function listGoods(
  store: PublicContentStore,
  options: { purchaseRouteMounted: boolean },
): Promise<PublicReadResult<GoodsSaleRecord[]>> {
  const result = await store.listGoods();
  if (result.status === "multiple_events") return { kind: "inconsistent" };
  if (result.status === "unavailable") return { kind: "database_unavailable" };
  const data = goodsSales(result.items, options.purchaseRouteMounted);
  return data ? { kind: "ok", data } : { kind: "invalid_row" };
}

/** API-PUB-011. `not_found`: no Goods of that ref in the current Event (or no Event). */
export async function readGoods(
  store: PublicContentStore,
  goodsRef: string,
  options: { purchaseRouteMounted: boolean },
): Promise<PublicReadResult<GoodsSaleRecord>> {
  const result = await store.readGoods(goodsRef);
  if (result.status === "not_found") return { kind: "not_found" };
  if (result.status === "multiple_events") return { kind: "inconsistent" };
  if (result.status === "unavailable") return { kind: "database_unavailable" };
  const [data] = goodsSales([result.goods], options.purchaseRouteMounted) ?? [];
  return data ? { kind: "ok", data } : { kind: "invalid_row" };
}

// ---- API-PUB-006..009 (SPEC-110 §26.3, UCR-110-029) ----------------------------------------------------------

export type KaraokeSalesRecord = {
  name: string;
  unitAmount: string;
  currency: string;
  salesStartsAt: string;
  salesEndsAt: string;
  purchaseLimit: number;
  standardUsageMinutes: number;
  standardMaintenanceMinutes: number;
  saleDates: string[];
} & PublicKaraokeSalesAvailability;
export type KaraokeSlotSaleRecord = {
  publicRef: string;
  usageStart: string;
  usageEnd: string;
} & PublicKaraokeSlotAvailability;
export type KaraokeSlotDetailRecord = KaraokeSlotSaleRecord & {
  unitAmount: string;
  currency: string;
  purchaseLimit: number;
};
export type KaraokeBucketRecord = { hour: number; totalCount: number; availableCount: number };

const KARAOKE_SLOT_STATES: readonly string[] = ["AVAILABLE", "HELD", "SOLD", "SALES_STOPPED"];
const KARAOKE_CONTROL_STATES: readonly string[] = ["ENABLED", "SUSPENDED"];

// API-PUB-KRK-006 (last sentence): the configuration values the judgement reads must be representable
// (finite instants, a listed Sale Control State) for every Operation, with or without a Slot.
const configurationReadable = (configuration: PublicKaraokeConfigurationRecord) =>
  readablePeriod(configuration) && KARAOKE_CONTROL_STATES.includes(configuration.saleControlState);
// A Slot the response can carry: a listed state, finite instants and a business date and hour (API-PUB-KRK-002).
const slotReadable = (slot: PublicKaraokeSlotRecord) =>
  KARAOKE_SLOT_STATES.includes(slot.state) &&
  readable(slot.usageStart) &&
  readable(slot.usageEnd) &&
  slot.businessDate !== null &&
  slot.hour !== null;

const karaokeSlotSale = (
  configuration: PublicKaraokeConfigurationRecord,
  slot: PublicKaraokeSlotRecord,
  purchaseRouteMounted: boolean,
): KaraokeSlotSaleRecord => ({
  publicRef: slot.publicRef,
  usageStart: slot.usageStart,
  usageEnd: slot.usageEnd,
  ...evaluatePublicKaraokeSlotAvailability({
    slotState: slot.state,
    paymentWindowTooShort: slot.paymentWindowTooShort,
    salesNotStarted: configuration.salesNotStarted,
    salesClosed: configuration.salesClosed,
    saleControlState: configuration.saleControlState,
    purchaseRouteMounted,
  }),
});

/**
 * The shared evaluation of API-PUB-007 / 008: the store status, then the configuration values, then a Slot
 * without a business date anywhere in the Event, then the Slots of the day (API-PUB-KRK-001, 006, A-1 / A-2).
 * No Event or no configuration is an empty day (`configuration: undefined`).
 */
async function karaokeDay(
  store: PublicContentStore,
  date: string,
): Promise<
  PublicReadResult<{
    configuration: PublicKaraokeConfigurationRecord | undefined;
    rows: PublicKaraokeSlotRecord[];
  }>
> {
  const result = await store.listKaraokeDaySlots(date);
  if (result.status === "no_configuration")
    return { kind: "ok", data: { configuration: undefined, rows: [] } };
  if (result.status === "multiple_events" || result.status === "multiple_configurations")
    return { kind: "inconsistent" };
  if (result.status === "unavailable") return { kind: "database_unavailable" };
  if (!configurationReadable(result.configuration)) return { kind: "invalid_row" };
  if (result.hasUndatableSlot || !result.items.every(slotReadable)) return { kind: "invalid_row" };
  return { kind: "ok", data: { configuration: result.configuration, rows: result.items } };
}

/**
 * API-PUB-006. `purchaseRouteMounted`: whether the Karaoke purchase Operation (API-PUR-KRK-001) is registered
 * in this release (UCR-110-004). No Event or no configuration is `not_found`.
 */
export async function readKaraokeSales(
  store: PublicContentStore,
  options: { purchaseRouteMounted: boolean },
): Promise<PublicReadResult<KaraokeSalesRecord>> {
  const result = await store.readKaraokeSales();
  if (result.status === "no_configuration") return { kind: "not_found" };
  if (result.status === "multiple_events" || result.status === "multiple_configurations")
    return { kind: "inconsistent" };
  if (result.status === "unavailable") return { kind: "database_unavailable" };
  const { configuration } = result;
  if (!configurationReadable(configuration) || result.hasInvalidSlot)
    return { kind: "invalid_row" };
  return {
    kind: "ok",
    data: {
      name: configuration.name,
      unitAmount: configuration.unitAmount,
      currency: configuration.currency,
      salesStartsAt: configuration.salesStartsAt,
      salesEndsAt: configuration.salesEndsAt,
      purchaseLimit: configuration.purchaseLimit,
      standardUsageMinutes: configuration.standardUsageMinutes,
      standardMaintenanceMinutes: configuration.standardMaintenanceMinutes,
      saleDates: result.saleDates,
      ...evaluatePublicKaraokeSalesAvailability({
        salesNotStarted: configuration.salesNotStarted,
        salesClosed: configuration.salesClosed,
        saleControlState: configuration.saleControlState,
        purchaseRouteMounted: options.purchaseRouteMounted,
      }),
    },
  };
}

/**
 * API-PUB-007: the Slots of the business date counted per Asia/Tokyo hour, only hours that have a Slot,
 * ascending. `availableCount` is the number of Slots API-PUB-KRK-004 makes AVAILABLE (KRK-AVL-004).
 */
export async function listKaraokeBuckets(
  store: PublicContentStore,
  date: string,
  options: { purchaseRouteMounted: boolean },
): Promise<PublicReadResult<KaraokeBucketRecord[]>> {
  const day = await karaokeDay(store, date);
  if (day.kind !== "ok") return day;
  const { configuration, rows } = day.data;
  const counts = new Map<number, KaraokeBucketRecord>();
  for (const slot of rows) {
    if (configuration === undefined || slot.hour === null) return { kind: "invalid_row" };
    const bucket = counts.get(slot.hour) ?? { hour: slot.hour, totalCount: 0, availableCount: 0 };
    bucket.totalCount += 1;
    if (
      karaokeSlotSale(configuration, slot, options.purchaseRouteMounted).availability ===
      "AVAILABLE"
    )
      bucket.availableCount += 1;
    counts.set(slot.hour, bucket);
  }
  return { kind: "ok", data: [...counts.values()].sort((a, b) => a.hour - b.hour) };
}

/** API-PUB-008: every Slot of the business date, in the store's order (`usage_start ASC, public_ref ASC`). */
export async function listKaraokeSlots(
  store: PublicContentStore,
  date: string,
  options: { purchaseRouteMounted: boolean },
): Promise<PublicReadResult<KaraokeSlotSaleRecord[]>> {
  const day = await karaokeDay(store, date);
  if (day.kind !== "ok") return day;
  const { configuration, rows } = day.data;
  if (configuration === undefined) return { kind: "ok", data: [] };
  return {
    kind: "ok",
    data: rows.map((slot) => karaokeSlotSale(configuration, slot, options.purchaseRouteMounted)),
  };
}

/**
 * API-PUB-009. `not_found`: no Event, no configuration, or no Slot of that ref in the Event; the configuration
 * values are validated first, also for a ref that does not exist (A-1).
 */
export async function readKaraokeSlot(
  store: PublicContentStore,
  slotRef: string,
  options: { purchaseRouteMounted: boolean },
): Promise<PublicReadResult<KaraokeSlotDetailRecord>> {
  const result = await store.readKaraokeSlot(slotRef);
  if (result.status === "no_configuration") return { kind: "not_found" };
  if (result.status === "multiple_events" || result.status === "multiple_configurations")
    return { kind: "inconsistent" };
  if (result.status === "unavailable") return { kind: "database_unavailable" };
  const { configuration } = result;
  if (!configurationReadable(configuration)) return { kind: "invalid_row" };
  if (result.status === "not_found") return { kind: "not_found" };
  if (!slotReadable(result.slot)) return { kind: "invalid_row" };
  return {
    kind: "ok",
    data: {
      ...karaokeSlotSale(configuration, result.slot, options.purchaseRouteMounted),
      unitAmount: configuration.unitAmount,
      currency: configuration.currency,
      purchaseLimit: configuration.purchaseLimit,
    },
  };
}
